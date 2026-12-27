# api/yt-scrape.py
# Serverless function (Vercel) — ambil info format video YouTube via yt-dlp.
#
# Keamanan:
# - Rate limit per IP (default 30 request / 10 menit, env RATE_LIMIT_MAX dan
#   RATE_LIMIT_WINDOW_SECONDS). Hitungannya di memori instance serverless,
#   jadi ini penahan dasar, bukan batas global yang ketat.
# - Request dari origin lain ditolak (kalau header Origin/Referer ada).
# - URL divalidasi ketat (host + bentuk link video) sebelum yt-dlp jalan.
# - Detail error yt-dlp tidak diteruskan ke pengguna, hanya dicatat di log.

import os
import threading
import time
from urllib.parse import urlparse, parse_qs

import yt_dlp
from flask import Flask, jsonify, request

app = Flask(__name__)

MAX_URL_LENGTH = 2048
YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
}

# ---- Rate limit sederhana (in-memory, per instance) ----
_rate_lock = threading.Lock()
_rate_buckets = {}  # ip -> list timestamp (detik)


def _rate_limit_config():
    try:
        max_hits = int(os.environ.get("RATE_LIMIT_MAX", "30"))
    except ValueError:
        max_hits = 30
    try:
        window = int(os.environ.get("RATE_LIMIT_WINDOW_SECONDS", "600"))
    except ValueError:
        window = 600
    return (max_hits if max_hits > 0 else 30, window if window > 0 else 600)


def _client_ip():
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded.strip():
        return forwarded.split(",")[0].strip()
    return request.headers.get("X-Real-IP") or request.remote_addr or "unknown"


def _check_rate_limit(ip):
    """Mengembalikan (allowed, retry_after_seconds)."""
    max_hits, window = _rate_limit_config()
    now = time.time()
    cutoff = now - window
    with _rate_lock:
        hits = [t for t in _rate_buckets.get(ip, []) if t > cutoff]
        if len(hits) >= max_hits:
            _rate_buckets[ip] = hits
            return False, max(1, int(hits[0] + window - now) + 1)
        hits.append(now)
        _rate_buckets[ip] = hits
        if len(_rate_buckets) > 10000:
            for key in list(_rate_buckets):
                if not _rate_buckets[key] or _rate_buckets[key][-1] <= cutoff:
                    del _rate_buckets[key]
                if len(_rate_buckets) <= 10000:
                    break
    return True, 0


def _is_foreign_origin():
    host = request.headers.get("Host")
    if not host:
        return False
    for header in ("Origin", "Referer"):
        value = request.headers.get(header)
        if not value:
            continue
        try:
            return urlparse(value).netloc != host
        except ValueError:
            return True
    return False


def normalize_youtube_url(raw):
    """URL bersih link video YouTube, atau None kalau tidak valid.

    Menerima watch?v=, youtu.be/, /shorts/, /live/, /embed/.
    Parameter pelacak (si, feature, utm_*) dibuang.
    """
    if not isinstance(raw, str) or len(raw) > MAX_URL_LENGTH:
        return None
    try:
        parsed = urlparse(raw.strip())
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    if parsed.hostname not in YOUTUBE_HOSTS:
        return None

    video_id = None
    if parsed.hostname == "youtu.be":
        parts = [p for p in parsed.path.split("/") if p]
        if len(parts) == 1:
            video_id = parts[0]
    elif parsed.path == "/watch":
        values = parse_qs(parsed.query).get("v") or []
        if values:
            video_id = values[0]
    else:
        parts = [p for p in parsed.path.split("/") if p]
        if len(parts) == 2 and parts[0] in ("shorts", "live", "embed", "v"):
            video_id = parts[1]

    if not video_id or not all(c.isalnum() or c in "-_" for c in video_id):
        return None
    return f"https://www.youtube.com/watch?v={video_id}"


@app.after_request
def _security_headers(response):
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.route("/api/yt-scrape", methods=["GET"])
def scrape():
    if _is_foreign_origin():
        return jsonify({"error": "Request ditolak"}), 403

    allowed, retry_after = _check_rate_limit(_client_ip())
    if not allowed:
        response = jsonify(
            {"error": "Terlalu banyak permintaan. Coba lagi beberapa menit lagi."}
        )
        response.status_code = 429
        response.headers["Retry-After"] = str(retry_after)
        return response

    url = normalize_youtube_url(request.args.get("url", ""))
    if not url:
        return jsonify({"error": "URL harus link video YouTube yang valid"}), 400

    # Coba beberapa client YouTube bergantian. Client Android biasanya
    # lolos pemeriksaan bot dari IP server cloud; client lain jadi cadangan
    # kalau format dari client pertama kosong/ditolak.
    client_attempts = [
        ["android_vr"],
        ["android", "web"],
        ["android_sdkless"],
        ["ios"],
        ["tv"],
        ["web_safari"],
    ]
    info = None
    errors = []
    for clients in client_attempts:
        ydl_opts = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "noplaylist": True,
            "socket_timeout": 15,
            "retries": 1,
            "extractor_args": {
                "youtube": {
                    "player_client": clients,
                }
            },
        }
        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                candidate = ydl.extract_info(url, download=False)
            formats = candidate.get("formats", []) if candidate else []
            usable = [
                f for f in formats
                if f.get("url") and f.get("acodec") != "none"
            ]
            if usable:
                if info is None:
                    info = candidate
                else:
                    # Gabungkan format antar-client: satu client bisa memberi
                    # video progresif, client lain memberi audio saja.
                    known = {(f.get("format_id"), f.get("url")) for f in info.get("formats", [])}
                    info["formats"] = info.get("formats", []) + [
                        f for f in formats if (f.get("format_id"), f.get("url")) not in known
                    ]
                merged = info.get("formats", [])
                has_video = any(
                    f.get("url") and f.get("acodec") != "none" and f.get("vcodec") != "none"
                    for f in merged
                )
                has_audio = any(
                    f.get("url") and f.get("acodec") != "none" and f.get("vcodec") == "none"
                    for f in merged
                )
                if has_video and has_audio:
                    break
                # Sudah dapat video tapi belum audio (atau sebaliknya):
                # lanjut coba client berikutnya, maksimal tetap dibatasi
                # daftar attempt di atas.
                continue
            errors.append(yt_dlp.utils.DownloadError("No usable formats"))
        except yt_dlp.utils.DownloadError as exc:
            errors.append(exc)
            message = str(exc).lower()
            # Video memang tidak tersedia: client lain tidak akan membantu.
            if info is None and any(text in message for text in (
                "video unavailable", "this video is unavailable",
                "private video", "video is private", "removed by the uploader",
                "account associated with this video has been terminated",
            )):
                break

    if info is None:
        message = " ".join(str(e) for e in errors).lower()
        app.logger.warning("yt-scrape: gagal untuk %s: %s", url, errors[-1] if errors else None)
        if any(text in message for text in (
            "video unavailable", "this video is unavailable",
            "private video", "video is private", "removed by the uploader",
            "account associated with this video has been terminated",
        )):
            return jsonify({
                "error": "Video ini tidak tersedia untuk diambil. Link-nya mungkin benar, tapi videonya bisa saja private, sudah dihapus, atau hanya bisa dibuka dari akun/wilayah tertentu."
            }), 404
        if "sign in to confirm" in message or "not a bot" in message:
            return jsonify({
                "error": "YouTube sedang membatasi server kami. Coba lagi beberapa menit lagi."
            }), 503
        if "age" in message and ("confirm" in message or "restricted" in message):
            return jsonify({
                "error": "Video ini dibatasi usia, jadi tidak bisa diambil tanpa login YouTube."
            }), 403
        if "live event will begin" in message or "premieres in" in message:
            return jsonify({
                "error": "Video ini belum mulai (live/premiere), coba lagi setelah tayang."
            }), 400
        return jsonify({
            "error": "Gagal mengambil video dari YouTube. Coba lagi sebentar lagi, atau coba link video lain."
        }), 502

    formats = info.get("formats", [])

    # Format "progresif" = video + audio jadi 1 file (paling gampang buat
    # didownload langsung, walau kualitas maksimalnya biasanya cuma 720p —
    # ini batasan dari YouTube sendiri, bukan batasan kode kita).
    progressive = [
        f
        for f in formats
        if f.get("acodec") != "none" and f.get("vcodec") != "none" and f.get("url")
    ]
    progressive.sort(key=lambda f: f.get("height") or 0, reverse=True)

    video_options = []
    seen_heights = set()
    for f in progressive:
        h = f.get("height")
        if h in seen_heights:
            continue
        seen_heights.add(h)
        video_options.append(
            {
                "quality": f"{h}p" if h else (f.get("format_note") or "?"),
                "ext": f.get("ext"),
                "url": f.get("url"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
            }
        )

    # Audio-only (buat opsi "download audio saja")
    audio_only = [
        f
        for f in formats
        if f.get("acodec") != "none" and f.get("vcodec") == "none" and f.get("url")
    ]
    audio_only.sort(key=lambda f: f.get("abr") or 0, reverse=True)
    best_audio = audio_only[0] if audio_only else None

    return jsonify(
        {
            "title": info.get("title", ""),
            "thumbnail": info.get("thumbnail", ""),
            "duration": info.get("duration", 0),
            "video_options": video_options,
            "audio_option": (
                {
                    "ext": best_audio.get("ext"),
                    "url": best_audio.get("url"),
                    "filesize": best_audio.get("filesize")
                    or best_audio.get("filesize_approx"),
                }
                if best_audio
                else None
            ),
        }
    )
