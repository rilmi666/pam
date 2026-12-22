/**
 * Cloudflare Worker Cron Trigger (Gratis, jalan tiap 1 menit)
 * Menembak endpoint /api/scan Vercel agar alert Telegram tetap aktif 24/7.
 */
export default {
  async scheduled(event, env, ctx) {
    const baseUrl = env.VERCEL_SCAN_URL;
    const cronSecret = env.CRON_SECRET || "";
    const url = new URL(baseUrl);
    if (!url.searchParams.has("notify")) url.searchParams.set("notify", "1");
    if (cronSecret) url.searchParams.set("key", cronSecret);

    ctx.waitUntil(
      fetch(url.toString(), {
        method: "GET",
        headers: { "User-Agent": "Cloudflare-Cron-PumpIgnitionHunter/1.0" },
      })
        .then(async (res) => {
          const text = await res.text();
          console.log(`[CRON] status=${res.status} body=${text.slice(0, 300)}`);
        })
        .catch((err) => {
          console.error(`[CRON ERROR] ${err.message}`);
        })
    );
  },
};
