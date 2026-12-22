# Pump Ignition Hunter (Binance USD-M Futures)

Scanner standalone dari nol untuk menangkap koin *low/mid-cap* yang tiba-tiba meledak dari fase *dead flat* (seperti MIRA), lengkap dengan alert **Telegram otomatis** via **Vercel Serverless + Cloudflare Cron**.

## Fitur Utama
- **Closed-Candle Baseline:** Rata-rata volume & *high/low* base dihitung dari candle yang sudah tutup (`slice(0, -1)`).
- **Volume Spike + Dead-Flat Base:** Deteksi ledakan volume (`>= 8×`) setelah range sideways sempit (`<= 5%`).
- **Taker Buy Dominance %:** Membedakan *aggressive buy ignition* dari distribusi jual (`klines[10]`).
- **Funding Rate Massal (`/fapi/v1/premiumIndex`):** 1 request untuk semua pair, otomatis menandai `🔥 Squeeze` jika funding negatif.
- **Open Interest Surge (`OI Δ%`):** Otomatis memeriksa perubahan OI khusus untuk kandidat sinyal & 10 radar teratas agar tetap ngebut (< 10 detik).
- **Anti-Spam Cooldown:** Support **Upstash Redis REST** (opsional, gratis) + fallback memory cache supaya tidak spam tiap menit.
- **4 Preset Siap Pakai di PWA:** *Early Ignition 5m*, *Short Squeeze*, *Scalp Breakout 1m*, dan *OI Surge*.

## Cara Deploy Cepat
1. **Upload ke GitHub & Deploy ke Vercel**
   - Push seluruh isi folder ini (kecuali `cloudflare/` jika tidak perlu).
   - Tambahkan **Environment Variables** di Vercel:
     - `TELEGRAM_BOT_TOKEN`
     - `TELEGRAM_CHAT_ID`
     - `CRON_SECRET`
     - *(Opsional)* `UPSTASH_REDIS_REST_URL` & `UPSTASH_REDIS_REST_TOKEN` untuk cooldown persisten.
2. **Aktifkan Cron Gratis di Cloudflare Worker**
   - Buka folder `cloudflare/`, ganti `VERCEL_SCAN_URL` di `wrangler.toml`.
   - Jalankan `npx wrangler secret put CRON_SECRET` lalu `npx wrangler deploy`.
