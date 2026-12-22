/**
 * Pump Ignition Hunter — /api/scan
 * Standalone Binance USD-M Perpetual Pre-Pump & Short Squeeze Detector.
 *
 * Fitur utama:
 * 1. Closed-candle baseline (tidak terdistorsi candle yang sedang meledak)
 * 2. Hybrid Volume Pace: menangkap ledakan volume sejak awal candle (≥45s) via proyeksi pace,
 *    tetap dikawal syarat minimal raw volume supaya bebas false alarm detik pertama
 * 3. Dead-Flat Base / Kompresi Range sebelum breakout
 * 4. Taker Buy Dominance % (dari klines[10]) -> bedakan akumulasi vs distribusi jual
 * 5. Funding Rate massal (1 call /fapi/v1/premiumIndex) -> deteksi Short Squeeze
 * 6. Enrichment Open Interest Change % (/futures/data/openInterestHist) untuk hits & top radar
 * 7. Anti-spam cooldown Telegram (Upstash Redis REST jika diset, fallback memory cache)
 * 8. Ignition Score (0-100) untuk prioritas sinyal terbaik
 */

const FAPI_BASE = "https://fapi.binance.com";
const DEFAULT_APP_URL = "https://w666.vercel.app";

function buildWebChartUrl(symbol, interval) {
  const base = (process.env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, "");
  return `${base}/?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(interval)}`;
}
const ALLOWED_INTERVALS = new Set(["1m", "5m", "15m", "30m", "1h"]);
const INTERVAL_SEC_MAP = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "30m": 1800,
  "1h": 3600,
};
const OI_PERIOD_MAP = {
  "1m": "5m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
};

// Fallback anti-spam in-memory jika Upstash Redis belum dikonfigurasi
const memoryCooldown = new Map();

function parseBool(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  return val === "1" || val === "true" || val === true;
}

function parseNum(val, fallback, minVal, maxVal) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(maxVal, Math.max(minVal, n));
}

function formatWibTime(ms) {
  return new Date(ms).toLocaleTimeString("id-ID", {
    timeZone: "Asia/Jakarta",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatPrice(p) {
  if (!Number.isFinite(p)) return "-";
  if (p >= 1000) return p.toFixed(2);
  if (p >= 10) return p.toFixed(4);
  if (p >= 1) return p.toFixed(5);
  return p.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

function formatUsd(n) {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${Math.round(n)}`;
}

async function fetchJson(url, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function runInBatches(items, batchSize, worker) {
  const out = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const res = await Promise.allSettled(chunk.map(worker));
    out.push(...res);
  }
  return out;
}

async function checkAndSetCooldown(key, ttlSec) {
  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL || "";
  const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN || "";

  if (upstashUrl && upstashToken) {
    try {
      const clean = upstashUrl.replace(/\/+$/, "");
      const res = await fetch(
        `${clean}/set/${encodeURIComponent(key)}/1/EX/${ttlSec}/NX`,
        { headers: { Authorization: `Bearer ${upstashToken}` } }
      );
      if (res.ok) {
        const data = await res.json();
        return data.result === "OK";
      }
    } catch (_) {
      // fallback ke memory cache
    }
  }

  const now = Date.now();
  const exp = memoryCooldown.get(key) || 0;
  if (now < exp) return false;
  memoryCooldown.set(key, now + ttlSec * 1000);
  if (memoryCooldown.size > 500) {
    for (const [k, v] of memoryCooldown.entries()) {
      if (now >= v) memoryCooldown.delete(k);
    }
  }
  return true;
}

async function sendTelegram(botToken, chatId, html, buttonText = "", buttonUrl = "") {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (buttonText && buttonUrl) {
    payload.reply_markup = {
      inline_keyboard: [[{ text: buttonText, url: buttonUrl }]],
    };
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.ok;
}

export function calcIgnitionScore(m) {
  let score = 0;
  // 1) Volume spike efektif (pakai max antara raw & pace yang tervalidasi, maks 35)
  const effectiveVol = Number.isFinite(m.paceRatio)
    ? Math.max(m.volRatio, Math.min(m.paceRatio, 64))
    : m.volRatio;
  score += Math.min(35, (Math.log2(Math.max(1, effectiveVol)) / Math.log2(32)) * 35);
  // 2) Taker buy dominance (maks 20)
  if (m.takerBuyPct >= 50) {
    score += Math.min(20, ((m.takerBuyPct - 50) / 30) * 20);
  }
  // 3) Kompresi base sebelumnya (maks 15)
  score += Math.max(0, 1 - m.baseRangePct / 8) * 15;
  // 4) Potensi short squeeze dari funding negatif (maks 15)
  if (m.fundingPct < 0) {
    score += Math.min(15, (Math.abs(m.fundingPct) / 0.05) * 15);
  }
  // 5) Open Interest surge (maks 15 jika sudah di-enrich)
  if (Number.isFinite(m.oiChangePct) && m.oiChangePct > 0) {
    score += Math.min(15, (m.oiChangePct / 8) * 15);
  }
  return Math.round(Math.min(100, score));
}

export function evaluateSymbol(symbol, klines, meta, cfg, nowMs = Date.now()) {
  if (!Array.isArray(klines) || klines.length < cfg.lookback + 1) {
    return { hit: null, radar: null };
  }

  // Ambil murni candle CLOSED untuk baseline (bebas distorsi candle berjalan)
  const closed = klines.slice(0, -1).slice(-cfg.lookback);
  const curr = klines[klines.length - 1];

  const openTimeMs = Number(curr[0]);
  const openP = Number(curr[1]);
  const highP = Number(curr[2]);
  const lowP = Number(curr[3]);
  const closeP = Number(curr[4]);
  const quoteVol = Number(curr[7]);
  const takerBuyQuoteVol = Number(curr[10]);

  if (openP <= 0 || closeP <= 0 || quoteVol <= 0) {
    return { hit: null, radar: null };
  }

  const avgVol =
    closed.reduce((sum, k) => sum + Number(k[7] || 0), 0) / closed.length;
  if (avgVol <= 0) return { hit: null, radar: null };

  let prevHigh = -Infinity;
  let prevLow = Infinity;
  for (const k of closed) {
    const h = Number(k[2]);
    const l = Number(k[3]);
    if (h > prevHigh) prevHigh = h;
    if (l < prevLow) prevLow = l;
  }
  if (!Number.isFinite(prevHigh) || !Number.isFinite(prevLow) || prevLow <= 0) {
    return { hit: null, radar: null };
  }

  // Hitung durasi berjalan candle saat ini & Volume Pace (proyeksi ke 1 candle penuh)
  const intervalSec = INTERVAL_SEC_MAP[cfg.interval] || 300;
  const elapsedSec = Math.min(intervalSec, Math.max(1, (nowMs - openTimeMs) / 1000));
  const minPaceSec = Math.min(intervalSec, cfg.minElapsedSec ?? 45);
  const volRatio = quoteVol / avgVol;
  const paceReady = elapsedSec >= minPaceSec;
  const paceRatio = paceReady ? volRatio * (intervalSec / elapsedSec) : null;

  const baseRangePct = ((prevHigh - prevLow) / prevLow) * 100;
  const movePct = ((closeP - openP) / openP) * 100;
  const highMovePct = ((highP - openP) / openP) * 100;
  const upperWickPct = highP > closeP ? ((highP - closeP) / highP) * 100 : 0;
  const takerBuyPct = (takerBuyQuoteVol / quoteVol) * 100;
  const breakout = closeP > prevHigh;
  const fundingPct = meta.fundingPct ?? 0;
  const vol24h = meta.vol24h ?? 0;

  // Trigger volume:
  // - Mode hybrid (default): lolos jika RAW >= minVolRatio ATAU (candle ≥ minElapsedSec & RAW >= minRawFloor & PACE >= minVolRatio)
  // - Mode raw: hanya RAW >= minVolRatio
  const volTriggerRaw = volRatio >= cfg.minVolRatio;
  const volTriggerPace =
    cfg.useHybridPace !== false &&
    paceReady &&
    volRatio >= (cfg.minRawFloor ?? 3.0) &&
    paceRatio !== null &&
    paceRatio >= cfg.minVolRatio;

  const triggerSource = volTriggerRaw
    ? "RAW"
    : volTriggerPace
    ? "PACE"
    : null;

  const baseItem = {
    symbol,
    interval: cfg.interval,
    openTimeMs,
    openTime: formatWibTime(openTimeMs),
    elapsedSec: Math.round(elapsedSec),
    intervalSec,
    open: openP,
    high: highP,
    low: lowP,
    close: closeP,
    prevHigh,
    prevLow,
    baseRangePct,
    quoteVol,
    avgVol,
    volRatio,
    paceRatio,
    paceReady,
    triggerSource,
    movePct,
    highMovePct,
    upperWickPct,
    takerBuyPct,
    fundingPct,
    vol24h,
    breakout,
    oiChangePct: null,
    oiValueUsd: null,
    score: 0,
  };
  baseItem.score = calcIgnitionScore(baseItem);

  const isModeSqueeze = cfg.mode === "squeeze";
  const passesBase =
    (volTriggerRaw || volTriggerPace) &&
    quoteVol >= cfg.minCurrQuoteVol &&
    movePct >= cfg.minMovePct &&
    movePct <= cfg.maxMovePct &&
    baseRangePct <= cfg.maxBaseRangePct &&
    takerBuyPct >= cfg.minTakerBuyPct &&
    (!cfg.requireBreakout || breakout) &&
    fundingPct <= cfg.maxFundingPct;

  const passes = isModeSqueeze
    ? passesBase && fundingPct <= -0.01
    : passesBase;

  return {
    hit: passes ? baseItem : null,
    radar: baseItem,
  };
}

async function enrichOpenInterest(items, interval) {
  const period = OI_PERIOD_MAP[interval] || "5m";
  await runInBatches(items, 10, async (item) => {
    try {
      const hist = await fetchJson(
        `${FAPI_BASE}/futures/data/openInterestHist?symbol=${item.symbol}&period=${period}&limit=4`,
        2200
      );
      if (Array.isArray(hist) && hist.length >= 2) {
        const first = Number(hist[0].sumOpenInterestValue || 0);
        const last = Number(hist[hist.length - 1].sumOpenInterestValue || 0);
        if (first > 0 && last > 0) {
          item.oiChangePct = ((last - first) / first) * 100;
          item.oiValueUsd = last;
          item.score = calcIgnitionScore(item);
        }
      }
    } catch (_) {
      // Abaikan jika endpoint OI timeout/kosong untuk pair tertentu
    }
  });
}

export function formatAlertHtml(hit, cfg) {
  const coin = hit.symbol.replace(/USDT$/i, "");
  const tf = cfg.interval;
  const shortTime = hit.openTime.slice(0, 5);
  const squeezeTag = hit.fundingPct <= -0.01 ? " 🔥 <i>Squeeze</i>" : "";
  const breakTag = hit.breakout ? " • Breakout ✅" : "";
  const srcTag = hit.triggerSource === "PACE" ? " • ⚡<i>Early Pace</i>" : "";
  const distWarn =
    hit.takerBuyPct < 52 || hit.upperWickPct >= 3.0
      ? `\n⚠️ <i>Hati-hati pucuk / distribusi (wick atas ${hit.upperWickPct.toFixed(1)}%)</i>`
      : "";

  const paceTxt = Number.isFinite(hit.paceRatio)
    ? ` | Pace <b>${hit.paceRatio.toFixed(1)}×</b> (${hit.elapsedSec}s/${hit.intervalSec}s)`
    : "";

  const oiLine = Number.isFinite(hit.oiChangePct)
    ? `🧲 OI Δ: <b>${hit.oiChangePct >= 0 ? "+" : ""}${hit.oiChangePct.toFixed(2)}%</b> (${formatUsd(hit.oiValueUsd)})`
    : `🧲 OI Δ: <i>n/a</i>`;

  return [
    `🚨 <b>IGNITION ${tf}: ${coin}</b>${squeezeTag}${srcTag}`,
    `🕒 ${shortTime} WIB • Score: <b>${hit.score}/100</b>${breakTag}`,
    `📈 Move: <b>+${hit.movePct.toFixed(2)}%</b> (${formatPrice(hit.open)} → ${formatPrice(hit.close)})`,
    `💥 Vol Raw: <b>${hit.volRatio.toFixed(1)}×</b> (${formatUsd(hit.quoteVol)} vs avg ${formatUsd(hit.avgVol)})${paceTxt}`,
    `🟢 Taker Buy: <b>${hit.takerBuyPct.toFixed(1)}%</b>`,
    `📦 Base (${cfg.lookback}c): <b>${hit.baseRangePct.toFixed(2)}%</b> • Vol 24h: ${formatUsd(hit.vol24h)}`,
    `💸 Funding: <b>${hit.fundingPct >= 0 ? "+" : ""}${hit.fundingPct.toFixed(4)}%</b>`,
    oiLine + distWarn,
    ``,
    `<a href="${buildWebChartUrl(hit.symbol, tf)}">Buka ${coin} di web</a>`,
  ].join("\n");
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  const q = req.query || {};

  const wantNotify = parseBool(q.notify, false);
  const cronSecret = process.env.CRON_SECRET || "";
  if (wantNotify && cronSecret && q.key !== cronSecret) {
    return res.status(401).json({ ok: false, error: "Invalid CRON_SECRET key" });
  }

  const rawInterval = String(q.interval ?? "5m").toLowerCase();
  const interval = ALLOWED_INTERVALS.has(rawInterval) ? rawInterval : "5m";
  const mode = String(q.mode ?? "ignition").toLowerCase();

  const rawTopN = Number(q.topN ?? 0);
  const topN = Number.isFinite(rawTopN) && rawTopN > 0 ? Math.min(600, Math.round(rawTopN)) : 0;

  const cfg = {
    mode,
    interval,
    lookback: Math.round(parseNum(q.lookback ?? 20, 20, 10, 60)),
    minVolRatio: parseNum(q.minVolRatio ?? 8.0, 8.0, 2.0, 200.0),
    useHybridPace: parseBool(q.useHybridPace, true),
    minRawFloor: parseNum(q.minRawFloor ?? 3.0, 3.0, 0.5, 50.0),
    minElapsedSec: Math.round(parseNum(q.minElapsedSec ?? 45, 45, 10, 300)),
    minCurrQuoteVol: parseNum(q.minCurrQuoteVol ?? 100_000, 100_000, 0, 100_000_000),
    minMovePct: parseNum(q.minMovePct ?? 0.8, 0.8, 0.1, 30.0),
    maxMovePct: parseNum(q.maxMovePct ?? 15.0, 15.0, 1.0, 100.0),
    maxBaseRangePct: parseNum(q.maxBaseRangePct ?? 5.0, 5.0, 0.5, 40.0),
    minTakerBuyPct: parseNum(q.minTakerBuyPct ?? 55.0, 55.0, 0, 100),
    requireBreakout: parseBool(q.requireBreakout, true),
    maxFundingPct: parseNum(q.maxFundingPct ?? 0.05, 0.05, -2.0, 2.0),
    minOiChangePct: parseNum(q.minOiChangePct ?? -100, -100, -100, 500),
    minVol24h: parseNum(q.minVol24h ?? 1_000_000, 1_000_000, 0, 500_000_000),
    maxVol24h: parseNum(q.maxVol24h ?? 120_000_000, 120_000_000, 0, 50_000_000_000),
    cooldownMin: Math.round(parseNum(q.cooldownMin ?? 15, 15, 1, 240)),
    topN,
  };

  try {
    const [info, tickers, premiums] = await Promise.all([
      fetchJson(`${FAPI_BASE}/fapi/v1/exchangeInfo`, 3500),
      fetchJson(`${FAPI_BASE}/fapi/v1/ticker/24hr`, 3500),
      fetchJson(`${FAPI_BASE}/fapi/v1/premiumIndex`, 3500),
    ]);

    const fundingMap = new Map();
    if (Array.isArray(premiums)) {
      for (const p of premiums) {
        fundingMap.set(p.symbol, Number(p.lastFundingRate || 0) * 100);
      }
    }

    const activeSet = new Set(
      (info.symbols || [])
        .filter(
          (s) =>
            s.contractType === "PERPETUAL" &&
            s.quoteAsset === "USDT" &&
            s.status === "TRADING"
        )
        .map((s) => s.symbol)
    );

    const metaMap = new Map();
    let candidates = (tickers || [])
      .filter((t) => {
        const qv = Number(t.quoteVolume || 0);
        const ok =
          activeSet.has(t.symbol) &&
          qv >= cfg.minVol24h &&
          (cfg.maxVol24h <= 0 || qv <= cfg.maxVol24h);
        if (ok) {
          metaMap.set(t.symbol, {
            vol24h: qv,
            fundingPct: fundingMap.get(t.symbol) ?? 0,
          });
        }
        return ok;
      })
      .sort(
        (a, b) =>
          Number(b.priceChangePercent || 0) - Number(a.priceChangePercent || 0)
      )
      .map((t) => t.symbol);

    if (cfg.topN > 0) {
      candidates = candidates.slice(0, cfg.topN);
    }

    const nowMs = Date.now();
    const results = await runInBatches(candidates, 80, (symbol) =>
      fetchJson(
        `${FAPI_BASE}/fapi/v1/klines?symbol=${symbol}&interval=${cfg.interval}&limit=${cfg.lookback + 1}`,
        2800
      ).then((klines) =>
        evaluateSymbol(symbol, klines, metaMap.get(symbol) || {}, cfg, nowMs)
      )
    );

    let hits = [];
    const radarAll = [];
    let failedCount = 0;

    for (const r of results) {
      if (r.status !== "fulfilled") {
        failedCount++;
        continue;
      }
      if (r.value.hit) hits.push(r.value.hit);
      if (r.value.radar) radarAll.push(r.value.radar);
    }

    // Urutkan radar berdasarkan paceRatio (jika sudah ready) atau raw volRatio
    const sortVolKey = (x) =>
      cfg.useHybridPace && Number.isFinite(x.paceRatio)
        ? Math.max(x.volRatio, x.paceRatio)
        : x.volRatio;

    const radar = radarAll
      .filter((x) => x.movePct > 0)
      .sort((a, b) => sortVolKey(b) - sortVolKey(a))
      .slice(0, 15);

    const enrichTargets = [];
    const seen = new Set();
    for (const it of [...hits.slice(0, 10), ...radar.slice(0, 10)]) {
      if (!seen.has(it.symbol)) {
        seen.add(it.symbol);
        enrichTargets.push(it);
      }
    }
    if (enrichTargets.length > 0) {
      await enrichOpenInterest(enrichTargets, cfg.interval);
    }

    if (cfg.minOiChangePct > -100) {
      hits = hits.filter(
        (h) => Number.isFinite(h.oiChangePct) && h.oiChangePct >= cfg.minOiChangePct
      );
    }

    hits.sort((a, b) => b.score - a.score || sortVolKey(b) - sortVolKey(a));
    radar.sort((a, b) => sortVolKey(b) - sortVolKey(a));

    let telegramSent = 0;
    let skippedCooldown = 0;
    const botToken = process.env.TELEGRAM_BOT_TOKEN || "";
    const chatId = process.env.TELEGRAM_CHAT_ID || "";

    if (wantNotify && botToken && chatId && hits.length > 0) {
      for (const hit of hits.slice(0, 5)) {
        const cooldownKey = `pih:${cfg.interval}:${hit.symbol}`;
        const allowed = await checkAndSetCooldown(cooldownKey, cfg.cooldownMin * 60);
        if (!allowed) {
          skippedCooldown++;
          continue;
        }
        const coin = hit.symbol.replace(/USDT$/i, "");
        const webUrl = buildWebChartUrl(hit.symbol, cfg.interval);
        const ok = await sendTelegram(
          botToken,
          chatId,
          formatAlertHtml(hit, cfg),
          `Buka ${coin} di web`,
          webUrl
        );
        if (ok) telegramSent++;
      }
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({
      ok: true,
      appUrl: (process.env.APP_URL || DEFAULT_APP_URL).replace(/\/+$/, ""),
      mode: cfg.mode,
      interval: cfg.interval,
      scannedAt: formatWibTime(Date.now()),
      durationMs: Date.now() - startedAt,
      scannedCount: candidates.length,
      failedCount,
      config: cfg,
      hits,
      radar,
      telegramSent,
      skippedCooldown,
      telegramConfigured: Boolean(botToken && chatId),
      redisCooldownConfigured: Boolean(
        process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
      ),
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message || "Scan failed",
      durationMs: Date.now() - startedAt,
    });
  }
}
