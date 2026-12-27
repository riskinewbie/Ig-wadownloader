// api/ig-proxy.js
// Serverless function (Vercel) — perantara antara frontend dan RapidAPI.
// Mendukung multiple API keys secara otomatis (failover / rotasi saat kuota habis).
//
// Penghemat kuota & keamanan:
// - Rate limit per IP (default 30 request / 10 menit, bisa diatur lewat
//   env RATE_LIMIT_MAX dan RATE_LIMIT_WINDOW_SECONDS). Catatan: hitungannya
//   disimpan di memori instance serverless, jadi ini penahan dasar, bukan
//   batas global yang ketat. Untuk batas global pakai Vercel WAF / Upstash.
// - Request dari origin lain ditolak (kalau header Origin/Referer ada).
// - URL divalidasi ketat sebelum memanggil RapidAPI, supaya request sampah
//   tidak ikut memotong kuota.
// - Hasil di-cache CDN 1 jam per URL, link yang sama tidak memanggil API lagi.
// - Detail error upstream tidak diteruskan ke pengguna.

const RAPIDAPI_HOST = "instagram-downloader-scraper-reels-igtv-posts-stories.p.rapidapi.com";
const MAX_URL_LENGTH = 2048;
const UPSTREAM_TIMEOUT_MS = 15000;

// ---- Rate limit sederhana (in-memory, per instance) ----
const rateBuckets = new Map(); // ip -> array timestamp (ms)

function rateLimitConfig() {
  const max = parseInt(process.env.RATE_LIMIT_MAX || "30", 10);
  const windowSeconds = parseInt(process.env.RATE_LIMIT_WINDOW_SECONDS || "600", 10);
  return {
    max: Number.isFinite(max) && max > 0 ? max : 30,
    windowMs: (Number.isFinite(windowSeconds) && windowSeconds > 0 ? windowSeconds : 600) * 1000,
  };
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
}

// Mengembalikan { allowed, retryAfterSeconds }
function checkRateLimit(ip) {
  const { max, windowMs } = rateLimitConfig();
  const now = Date.now();
  const cutoff = now - windowMs;
  const hits = (rateBuckets.get(ip) || []).filter((t) => t > cutoff);
  if (hits.length >= max) {
    rateBuckets.set(ip, hits);
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)) };
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  // Cegah Map tumbuh tanpa batas di instance yang hidup lama.
  if (rateBuckets.size > 10000) {
    for (const [key, value] of rateBuckets) {
      if (!value.length || value[value.length - 1] <= cutoff) rateBuckets.delete(key);
      if (rateBuckets.size <= 10000) break;
    }
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

// Tolak request browser dari situs lain. Request tanpa Origin/Referer
// (mis. curl) tetap lolos di sini, tapi tetap kena rate limit di atas.
function isForeignOrigin(req) {
  const host = req.headers.host;
  if (!host) return false;
  for (const header of ["origin", "referer"]) {
    const value = req.headers[header];
    if (!value) continue;
    try {
      return new URL(value).host !== host;
    } catch {
      return true;
    }
  }
  return false;
}

// Hanya terima link konten Instagram (post/reel/tv/story/share),
// bukan halaman profil/home. Mengembalikan URL bersih tanpa parameter
// pelacak (igsh, utm_*, dll.) supaya cache CDN lebih efektif,
// atau null kalau tidak valid.
function normalizeInstagramUrl(raw) {
  if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH) return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (!["instagram.com", "www.instagram.com", "m.instagram.com"].includes(parsed.hostname)) return null;
  const path = parsed.pathname;
  const contentPath =
    /^\/(p|reel|reels|tv|stories)\/[^/]+\/?$/.test(path) ||
    /^\/stories\/[^/]+\/[^/]+\/?$/.test(path) ||
    /^\/share\/(p|reel|reels)\/[^/]+\/?$/.test(path) ||
    /^\/[^/]+\/(p|reel|reels|tv)\/[^/]+\/?$/.test(path);
  if (!contentPath) return null;
  return `https://www.instagram.com${path}`;
}

function collectApiKeys() {
  const keys = [];
  if (process.env.RAPIDAPI_KEYS) {
    process.env.RAPIDAPI_KEYS.split(",").forEach((k) => {
      const trimmed = k.trim();
      if (trimmed) keys.push(trimmed);
    });
  }
  if (process.env.RAPIDAPI_KEY) keys.push(process.env.RAPIDAPI_KEY.trim());
  for (let i = 1; i <= 10; i++) {
    const value = process.env[`RAPIDAPI_KEY_${i}`];
    if (value && value.trim()) keys.push(value.trim());
  }
  return [...new Set(keys.filter(Boolean))];
}

export default async function handler(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (isForeignOrigin(req)) {
    return res.status(403).json({ error: "Request ditolak" });
  }

  const limit = checkRateLimit(clientIp(req));
  if (!limit.allowed) {
    res.setHeader("Retry-After", String(limit.retryAfterSeconds));
    return res.status(429).json({
      error: "Terlalu banyak permintaan. Coba lagi beberapa menit lagi.",
    });
  }

  const cleanUrl = normalizeInstagramUrl(req.query?.url);
  if (!cleanUrl) {
    return res.status(400).json({
      error: "URL harus link post, reel, atau story Instagram yang valid",
    });
  }

  const apiKeys = collectApiKeys();
  if (apiKeys.length === 0) {
    console.error("ig-proxy: tidak ada RAPIDAPI_KEY yang dikonfigurasi");
    return res.status(500).json({ error: "Server belum dikonfigurasi" });
  }

  const endpoint = `https://${RAPIDAPI_HOST}/scraper?url=${encodeURIComponent(cleanUrl)}`;
  let lastStatus = 502;

  for (let i = 0; i < apiKeys.length; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const rapidRes = await fetch(endpoint, {
        method: "GET",
        headers: {
          "x-rapidapi-key": apiKeys[i],
          "x-rapidapi-host": RAPIDAPI_HOST,
        },
        signal: controller.signal,
      });
      const text = await rapidRes.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }

      if (rapidRes.ok && data) {
        // Cache 1 jam di CDN: link yang sama tidak memotong kuota lagi.
        res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=3600");
        return res.status(200).json(data);
      }

      lastStatus = rapidRes.status;
      console.warn(`ig-proxy: API key ke-${i + 1} gagal (status ${rapidRes.status})`);
      // 401/403/429 biasanya kuota habis / rate limit: coba key berikutnya.
      // Error lain (link salah, konten privat, dll.) tidak akan sembuh
      // dengan ganti key, jadi berhenti supaya kuota key lain tidak ikut habis.
      if (![401, 403, 429].includes(rapidRes.status)) {
        return res
          .status(rapidRes.status >= 400 && rapidRes.status < 500 ? rapidRes.status : 502)
          .json({ error: "Gagal mengambil media. Pastikan link-nya publik dan benar." });
      }
    } catch (err) {
      lastStatus = 502;
      console.warn(`ig-proxy: API key ke-${i + 1} error jaringan/timeout: ${err.name}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return res.status(lastStatus === 429 ? 429 : 502).json({
    error: "Semua API key sedang habis kuota atau layanan scraper sedang bermasalah. Coba lagi nanti.",
  });
}
