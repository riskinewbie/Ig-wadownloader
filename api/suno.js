// api/suno.js — Vercel Serverless Function untuk tab Suno.
//
// Dua mode:
// 1. Metadata:  GET /api/suno?url=<link suno.com/s/... atau /song/...>
//    Mengembalikan judul, artis, cover, dan durasi lagu publik.
//    Link pendek diselesaikan di server (browser kena CORS Suno).
// 2. Audio:     GET /api/suno?audio=<uuid lagu>
//    Mengembalikan berkas M4A yang SUDAH didekripsi dan bisa diputar.
//    Audio mentah dari CDN Suno masih terenkripsi (tidak bisa diputar
//    pemutar HP dan gagal di-decode WebAudio), jadi dekripsi dilakukan
//    di server memakai kunci yang memang diberikan Suno ke pemutar web
//    publiknya. Frontend lalu mengubah M4A ini ke MP3 di browser.
//
// Hanya lagu publik yang dilayani. Tanpa login/cookie pengguna.
// Logika dekripsi diadaptasi dari tas33n/suno-downloader (lisensi MIT):
// https://github.com/tas33n/suno-downloader

const { createHash, createDecipheriv } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
const UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';

// ---- Rate limit sederhana (in-memory, per instance) ----
const rateBuckets = new Map();
function checkRateLimit(ip, max, windowMs) {
  const now = Date.now();
  const cutoff = now - windowMs;
  const hits = (rateBuckets.get(ip) || []).filter((t) => t > cutoff);
  if (hits.length >= max) {
    rateBuckets.set(ip, hits);
    return Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 10000) {
    for (const [key, value] of rateBuckets) {
      if (!value.length || value[value.length - 1] <= cutoff) rateBuckets.delete(key);
      if (rateBuckets.size <= 10000) break;
    }
  }
  return 0;
}
function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown';
}

async function resolveShort(code) {
  const res = await fetch('https://suno.com/s/' + encodeURIComponent(code), {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(8000)
  });
  const finalUrl = res.url || '';
  const inUrl = finalUrl.match(new RegExp('/song/(' + UUID.source + ')'));
  if (inUrl) return inUrl[1].toLowerCase();
  // Jangan menebak UUID dari isi halaman: halaman tujuan bisa halaman
  // utama berisi lagu lain. Hanya alamat akhir /song/... yang dipercaya.
  return '';
}

async function resolveId(raw) {
  const song = raw.match(new RegExp('suno\\.com/song/(' + UUID.source + ')'));
  if (song) return song[1].toLowerCase();
  const bare = raw.match(new RegExp('^(' + UUID.source + ')$'));
  if (bare) return bare[1].toLowerCase();
  const short = raw.match(/suno\.com\/s\/([A-Za-z0-9_-]+)/);
  if (short) return resolveShort(short[1]);
  return null; // bukan link Suno
}

async function fetchClip(id) {
  const clipRes = await fetch('https://studio-api.prod.suno.com/api/clip/' + id, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000)
  });
  if (!clipRes.ok) return null;
  const clip = await clipRes.json();
  // is_public false tapi link share tetap bisa dibuka siapa pun yang
  // punya link-nya (unlisted), jadi jangan ditolak hanya karena itu.
  if (!clip || clip.is_trashed) return null;
  return clip;
}

function safeName(title) {
  return (title || 'lagu-suno').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'lagu-suno';
}

// Kunci audio dibungkus (wrapped) oleh Suno; buka bungkusnya memakai
// token tamu dari respons rights, sama seperti pemutar web publik Suno.
function unwrapRights(rights, id) {
  if (!rights || !['glt', 'key', 'iv'].every((k) => typeof rights[k] === 'string' && rights[k])) {
    throw new Error('rights tidak lengkap');
  }
  const wrappingKey = createHash('sha256').update(rights.glt).digest();
  const unwrap = (value) => {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.length < 28) throw new Error('kunci audio tidak lengkap');
    const cipher = createDecipheriv('aes-256-gcm', wrappingKey, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  };
  const key = unwrap(rights.key);
  const iv = unwrap(rights.iv);
  if (![16, 24, 32].includes(key.length) || iv.length !== 16) throw new Error('kunci audio tidak valid');
  return { key, iv };
}

async function sendAudio(req, res, id) {
  const clip = await fetchClip(id);
  if (!clip) return res.status(404).json({ error: 'Lagu tidak ditemukan atau privat.' });

  const rightsRes = await fetch('https://suno.com/a/api/mango/rights', {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: 'https://suno.com',
      Referer: 'https://suno.com/'
    },
    body: JSON.stringify({ content_params: { content_id: id, content_type: 'clip' } }),
    signal: AbortSignal.timeout(8000)
  });
  if (!rightsRes.ok) return res.status(502).json({ error: 'Suno menolak permintaan audio. Coba lagi ya.' });
  const { key, iv } = unwrapRights(await rightsRes.json(), id);

  const audioRes = await fetch('https://d2lwuy8qc234o3.cloudfront.net/1/clip/' + id + '.m4a', {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(30000)
  });
  if (!audioRes.ok || !audioRes.body) return res.status(502).json({ error: 'Audio tidak bisa diambil dari Suno.' });

  res.setHeader('Content-Type', 'audio/mp4');
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="' + safeName(clip.title) + '.m4a"; filename*=UTF-8\'\'' +
      encodeURIComponent(safeName(clip.title) + '.m4a')
  );
  // Lagu publik yang sama menghasilkan berkas yang sama; biar CDN yang
  // menanggung unduhan berikutnya.
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
  const total = Number(audioRes.headers.get('content-length')) || 0;
  if (total) res.setHeader('Content-Length', String(total));

  const decipher = createDecipheriv('aes-' + key.length * 8 + '-ctr', key, iv);
  await pipeline(Readable.fromWeb(audioRes.body), decipher, res);
  return undefined;
}

module.exports = async (req, res) => {
  try {
    const query = req.query || {};
    const audioId = String(query.audio || '').trim().toLowerCase();

    // Mode audio: ?audio=<uuid>
    if (audioId) {
      if (!new RegExp('^' + UUID.source + '$').test(audioId)) {
        return res.status(400).json({ error: 'ID lagu tidak valid.' });
      }
      const retry = checkRateLimit('audio:' + clientIp(req), 30, 600000);
      if (retry) {
        res.setHeader('Retry-After', String(retry));
        return res.status(429).json({ error: 'Terlalu banyak unduhan. Tunggu sebentar ya.' });
      }
      return await sendAudio(req, res, audioId);
    }

    // Mode metadata: ?url=<link>
    const raw = String(query.url || '').trim();
    if (!raw) return res.status(400).json({ error: 'Link kosong.' });
    if (raw.length > 2048) return res.status(400).json({ error: 'Link kepanjangan.' });
    const retry = checkRateLimit('meta:' + clientIp(req), 60, 600000);
    if (retry) {
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({ error: 'Terlalu banyak permintaan. Tunggu sebentar ya.' });
    }

    const id = await resolveId(raw);
    if (id === null) return res.status(400).json({ error: 'Bukan link lagu Suno.' });
    if (!id) return res.status(404).json({ error: 'Link pendek tidak bisa diselesaikan. Pakai link lengkap suno.com/song/... ya.' });

    const clip = await fetchClip(id);
    if (!clip) return res.status(404).json({ error: 'Lagu tidak ditemukan atau privat.' });

    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({
      id: id,
      title: clip.title || ('Lagu Suno ' + id.slice(0, 8)),
      artist: clip.display_name || clip.handle || '',
      cover: clip.image_large_url || clip.image_url || ('https://cdn2.suno.ai/image_' + id + '.jpeg'),
      // Audio selalu lewat endpoint ini supaya yang sampai ke browser
      // sudah terdekripsi dan bisa diputar / dikonversi ke MP3.
      audio: '/api/suno?audio=' + id,
      duration: (clip.metadata && clip.metadata.duration) || 0
    });
  } catch (e) {
    if (res.headersSent) {
      try { res.end(); } catch (_) { /* abaikan */ }
      return undefined;
    }
    return res.status(500).json({ error: 'Server gagal mengambil lagu. Coba lagi ya.' });
  }
};
