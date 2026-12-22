# api/ig-scrape.py
import os
import subprocess
import tempfile
import uuid
from flask import Flask, request, jsonify

app = Flask(__name__)

@app.route('/api/ig-scrape', methods=['GET'])
def ig_scrape():
    url = request.args.get('url')
    if not url:
        return jsonify({"error": "Parameter 'url' wajib diisi"}), 400

    # Validasi URL Instagram sederhana
    if "instagram.com" not in url:
        return jsonify({"error": "URL harus link Instagram yang valid"}), 400

    # Buat direktori sementara untuk hasil download instaloader
    tmp_dir = tempfile.mkdtemp(prefix="insta_")

    try:
        # Menjalankan instaloader untuk mengambil postingan/reels/foto tanpa login
        # Menggunakan --no-metadata-json agar cepat dan hanya mengambil file media
        cmd = [
            "instaloader",
            "--dirname-pattern", tmp_dir,
            "--no-metadata-json",
            "--no-compress-json",
            "--no-captions",
            "--no-video-thumbnails",
            url
        ]

        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)

        if result.returncode != 0:
            return jsonify({
                "error": "Gagal mengambil data Instagram",
                "detail": result.stderr.strip() or "Mungkin link privat atau diblokir rate-limit Instagram."
            }), 500

        # Cari file media (.jpg, .mp4) di dalam direktori sementara
        media_files = []
        for root, dirs, files in os.walk(tmp_dir):
            for file in files:
                if file.lower().endswith(('.mp4', '.jpg', '.jpeg', '.png')):
                    media_files.append(os.path.join(root, file))

        if not media_files:
            return jsonify({"error": "Tidak ada media yang ditemukan pada link tersebut."}), 404

        # Ambil file pertama atau semua file (untuk carousel/multiple photos)
        # Untuk kesederhanaan, kita ambil path file relatif atau url download-nya
        # Catatan: Di Vercel serverless, file lokal /tmp bersifat sementara.
        # Idealnya file di-upload ke storage external atau dikembalikan direct link jika memungkinkan.

        # Contoh kembalian (mengembalikan nama file atau info sukses)
        return jsonify({
            "success": True,
            "message": "Berhasil mengambil media Instagram via Instaloader",
            "files_found": len(media_files),
            "note": "Karena menggunakan serverless, pastikan file diproses atau di-host dengan benar."
        }), 200

    except subprocess.TimeoutExpired:
        return jsonify({"error": "Proses terlalu lama (timeout) saat menghubungi Instagram."}), 504
    except Exception as e:
        return jsonify({"error": "Terjadi kesalahan pada server", "detail": str(e)}), 500
    finally:
        # Bersihkan direktori temp jika diperlukan (opsional agar tidak menumpuk)
        pass

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5000)
