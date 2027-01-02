// api/suno.js — Vercel Serverless Function untuk tab Suno.
// Server yang mengambil data lagu publik Suno (tanpa login/cookie),
// supaya judul asli tampil dan link pendek suno.com/s/... bisa dicoba
// diselesaikan. Browser tidak bisa melakukannya karena CORS Suno.
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

async function fetchTimeout(url, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    return await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

async function resolveShort(code) {
  const res = await fetchTimeout('https://suno.com/s/' + encodeURIComponent(code), {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    redirect: 'follow'
  });
  const finalUrl = res.url || '';
  const inUrl = finalUrl.match(new RegExp('/song/(' + UUID.source + ')'));
  if (inUrl) return inUrl[1].toLowerCase();
  // Jangan menebak UUID dari isi halaman: halaman tujuan bisa halaman
  // utama berisi lagu lain. Hanya alamat akhir /song/... yang dipercaya.
  return '';
}

module.exports = async (req, res) => {
  try {
    const raw = String((req.query && req.query.url) || '').trim();
    if (!raw) return res.status(400).json({ error: 'Link kosong.' });

    let id = '';
    const song = raw.match(new RegExp('suno\\.com/song/(' + UUID.source + ')'));
    const bare = raw.match(new RegExp('^(' + UUID.source + ')$'));
    const short = raw.match(/suno\.com\/s\/([A-Za-z0-9_-]+)/);
    if (song) id = song[1].toLowerCase();
    else if (bare) id = bare[1].toLowerCase();
    else if (short) id = await resolveShort(short[1]);
    else return res.status(400).json({ error: 'Bukan link lagu Suno.' });
    if (!id) return res.status(404).json({ error: 'Link pendek tidak bisa diselesaikan. Pakai link lengkap suno.com/song/... ya.' });

    const clipRes = await fetchTimeout('https://studio-api.prod.suno.com/api/clip/' + id, {
      headers: { 'User-Agent': UA, Accept: 'application/json' }
    });
    if (!clipRes.ok) return res.status(404).json({ error: 'Lagu tidak ditemukan atau privat.' });
    const clip = await clipRes.json();

    let audio = '';
    if (Array.isArray(clip.media_urls)) {
      for (const item of clip.media_urls) {
        const cand = typeof item === 'string' ? item : item && item.url;
        if (cand && !cand.includes('/forbidden')) { audio = cand; break; }
      }
    }
    if (!audio && clip.audio_url && !clip.audio_url.includes('/forbidden')) audio = clip.audio_url;
    if (!audio) audio = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip/' + id + '.m4a';

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({
      id: id,
      title: clip.title || ('Lagu Suno ' + id.slice(0, 8)),
      cover: clip.image_large_url || clip.image_url || ('https://cdn2.suno.ai/image_' + id + '.jpeg'),
      audio: audio,
      duration: (clip.metadata && clip.metadata.duration) || 0
    });
  } catch (e) {
    return res.status(500).json({ error: 'Server gagal mengambil lagu. Coba lagi ya.' });
  }
};
