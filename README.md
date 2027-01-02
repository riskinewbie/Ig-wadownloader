# Ig-wadownloader

Website downloader serbaguna (Instagram, YouTube & WhatsApp Status) dengan tampilan modern dan mode interaktif (hacker/game mode).

## 🚀 Fitur Utama
- **Instagram Downloader**: Mengunduh foto, video, Reels, dan Stories menggunakan RapidAPI proxy backend dengan dukungan **Multi API Key / Failover Otomatis** (`api/ig-proxy.js`).
- **YouTube Scraper**: Mengunduh video dan audio YouTube menggunakan `yt-dlp` (`api/yt-scrape.py`).
- **Suno Downloader**: Tempel link lagu Suno (link pendek `suno.com/s/...` maupun lengkap `suno.com/song/...`), lihat judul/artis/durasi/cover, putar lewat embed, lalu unduh MP3 atau cover. Endpoint `api/suno.js` menyelesaikan link pendek, mengambil metadata, dan mendekripsi audio di server (audio mentah CDN Suno masih terenkripsi dan tidak bisa diputar); konversi ke MP3 dilakukan di browser (WebAudio + lamejs), dengan M4A terdekripsi sebagai cadangan. Hanya untuk lagu yang bisa dibuka lewat link-nya. Logika dekripsi diadaptasi dari [tas33n/suno-downloader](https://github.com/tas33n/suno-downloader) (lisensi MIT).
- **WhatsApp Status Downloader**: Mengambil foto/video status yang sudah pernah ditonton dari folder `.Statuses` (`Android/media/com.whatsapp/WhatsApp/Media/.Statuses`) langsung di browser, tanpa unggah ke server. Di Chrome/Edge desktop izin folder tersimpan (IndexedDB) sehingga status ter-load otomatis; di HP Android/iOS browser tidak mendukung penyimpanan izin folder, jadi folder/file dipilih manual tiap kali (ada tombol **Pilih file status manual** kalau folder `.Statuses` tidak muncul di file picker).
- **Antarmuka Responsif & Kustom**: Dilengkapi tema kustom dan mode interaktif.

---

## 🛠️ Konfigurasi & Deployment di Vercel

Project ini sudah dikonfigurasi untuk berjalan di platform **Vercel** menggunakan file `vercel.json` yang mendukung layanan serverless Node.js dan Python (Flask/yt-dlp) secara bersamaan.

### Multi API Key RapidAPI (Failover Otomatis):
Sistem proxy Instagram sekarang mendukung beberapa API Key sekaligus. Jika key pertama habis kuotanya (status 401, 403, atau 429), sistem akan otomatis beralih ke key berikutnya sehingga downloader tetap bisa digunakan!

Anda bisa menambahkan key di Vercel (Project Settings -> Environment Variables) dengan salah satu cara berikut:
1. **Beberapa variabel terpisah**: `RAPIDAPI_KEY`, `RAPIDAPI_KEY_1`, `RAPIDAPI_KEY_2`, `RAPIDAPI_KEY_3`, dst.
2. **Satu variabel dipisah koma**: `RAPIDAPI_KEYS=key_pertama,key_kedua,key_ketiga`

### Dependensi Python:
Dependensi untuk backend YouTube scraper terdaftar di `requirements.txt`:
```txt
flask==3.0.3
yt-dlp
```
Vercel akan otomatis menginstal dependensi ini saat proses build.

---

### Keamanan & Penghemat Kuota API:
Endpoint `/api/ig-proxy` dan `/api/yt-scrape` dilindungi supaya kuota API tidak cepat habis oleh request sampah/bot:
- **Rate limit per IP**: default 30 request / 10 menit. Bisa diatur lewat env `RATE_LIMIT_MAX` dan `RATE_LIMIT_WINDOW_SECONDS`. Hitungannya disimpan di memori instance serverless, jadi ini penahan dasar — untuk batas global yang ketat pakai Vercel WAF atau Upstash Redis.
- **Validasi URL ketat** sebelum memanggil layanan luar: link yang bukan konten IG/YouTube langsung ditolak tanpa memotong kuota.
- **Cache CDN 1 jam** untuk hasil Instagram: link yang sama tidak memanggil RapidAPI lagi.
- Request browser dari origin lain ditolak, dan detail error internal tidak diteruskan ke pengguna.
- Contoh variabel lingkungan ada di `.env.example`. Jangan pernah commit API key asli ke repo.

---

## 📦 Pengembangan Lokal (Local Development)
1. Install dependensi Python:
   ```bash
   pip install -r requirements.txt
   ```
2. Jalankan Flask server atau Vercel CLI (`vercel dev`) untuk mencoba endpoint lokal.
