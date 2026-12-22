// api/ig-proxy.js
// Serverless function (Vercel) — perantara antara frontend dan RapidAPI.
// Mendukung multiple API keys secara otomatis (failover / rotasi saat kuota habis).

const RAPIDAPI_HOST = "instagram-downloader-scraper-reels-igtv-posts-stories.p.rapidapi.com";

export default async function handler(req, res) {
  // Hanya izinkan GET
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { url } = req.query;
  if (!url || typeof url !== "string") {
    return res.status(400).json({ error: "Parameter 'url' wajib diisi" });
  }

  // Validasi dasar: hanya izinkan link Instagram
  if (!/^https?:\/\/(www\.)?instagram\.com\//i.test(url)) {
    return res.status(400).json({ error: "URL harus link Instagram yang valid" });
  }

  // Kumpulkan semua API key yang tersedia dari environment variables.
  // Bisa menggunakan RAPIDAPI_KEY, RAPIDAPI_KEY_1, RAPIDAPI_KEY_2, RAPIDAPI_KEY_3, dst.,
  // atau dipisahkan koma dalam satu variabel RAPIDAPI_KEYS.
  const apiKeys = [];

  if (process.env.RAPIDAPI_KEYS) {
    process.env.RAPIDAPI_KEYS.split(',').forEach(k => {
      const trimmed = k.trim();
      if (trimmed) apiKeys.push(trimmed);
    });
  }

  // Cek juga variabel individual RAPIDAPI_KEY, RAPIDAPI_KEY_1, RAPIDAPI_KEY_2, dll.
  if (process.env.RAPIDAPI_KEY) apiKeys.push(process.env.RAPIDAPI_KEY.trim());
  for (let i = 1; i <= 10; i++) {
    const keyVal = process.env[`RAPIDAPI_KEY_${i}`];
    if (keyVal && keyVal.trim()) {
      apiKeys.push(keyVal.trim());
    }
  }

  // Hilangkan duplikat jika ada
  const uniqueKeys = [...new Set(apiKeys.filter(Boolean))];

  if (uniqueKeys.length === 0) {
    return res.status(500).json({ error: "Server belum dikonfigurasi (Tidak ada RAPIDAPI_KEY yang ditemukan)" });
  }

  const endpoint = `https://${RAPIDAPI_HOST}/scraper?url=${encodeURIComponent(url)}`;
  let lastErrorData = null;
  let lastStatus = 502;

  // Coba satu per satu key secara berurutan (Failover / Rotasi)
  for (let i = 0; i < uniqueKeys.length; i++) {
    const apiKey = uniqueKeys[i];
    try {
      const rapidRes = await fetch(endpoint, {
        method: "GET",
        headers: {
          "x-rapidapi-key": apiKey,
          "x-rapidapi-host": RAPIDAPI_HOST,
        },
      });

      const data = await rapidRes.json();

      // Jika berhasil (status 200), langsung kembalikan hasilnya
      if (rapidRes.ok) {
        res.setHeader("Cache-Control", "s-maxage=60, stale-while-revalidate=300");
        return res.status(200).json(data);
      }

      // Jika status 401, 403, atau 429 (biasanya masalah kuota habis / unauthenticated / rate limit),
      // catat error-nya dan lanjutkan ke key berikutnya.
      lastErrorData = data;
      lastStatus = rapidRes.status;

      if ([401, 403, 429].includes(rapidRes.status)) {
        console.warn(`API Key ke-${i + 1} habis/limit (status ${rapidRes.status}), beralih ke key berikutnya...`);
        continue;
      } else {
        // Untuk error lain (misal 400 Bad Request karena link salah), langsung return saja
        return res.status(rapidRes.status).json(data);
      }
    } catch (err) {
      lastErrorData = { error: "Gagal menghubungi layanan scraper", detail: err.message };
      lastStatus = 502;
    }
  }

  // Jika semua key sudah dicoba dan gagal/habis kuotanya
  return res.status(lastStatus).json({
    error: "Semua API Key RapidAPI gagal atau telah mencapai batas kuota harian/bulanan.",
    detail: lastErrorData
  });
}
