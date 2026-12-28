// Resilient zero-key US equity market data engine for Helios Equity Alpha (stdlib only).
// Primary: Yahoo Finance v8 5m intraday chart (query1 -> query2 automatic failover) providing
// immediate 2-day 5-minute OHLCV history & volume-weighted VWAP on cold start.
// Secondary: Yahoo v7 Spark batch feed & TradingView America Scanner JSON cross-check/fallback,
// plus optional caller overrides (PRICE_FEED_URL / REFERENCE_PRICES) and outlier rejection.

import { getInstrumentSpec, normalizePredictedSymbol } from './universe.mjs';

const YAHOO_HOSTS = [
  'https://query1.finance.yahoo.com',
  'https://query2.finance.yahoo.com',
];
const TV_SCAN_URL = 'https://scanner.tradingview.com/america/scan';
const USER_AGENT = 'Mozilla/5.0 (compatible; HeliosEquityAlpha/1.0)';
const MAX_BARS = 96;
const MAX_CROSS_FEED_DIVERGENCE = 0.05; // 5% sanity gate against bad prints

export function parseReferencePrices(rawEnv) {
  const out = new Map();
  const raw = String(rawEnv ?? '').trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(normalizePredictedSymbol(k), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) {
      out.set(normalizePredictedSymbol(sym), n);
    }
  }
  return out;
}

async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 6000, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        accept: 'application/json',
        'user-agent': USER_AGENT,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Parse Yahoo v8 chart payload into clean 5-minute closes, volumes, intraday VWAP, and last price. */
export function parseYahooChartPayload(doc) {
  const result = doc?.chart?.result?.[0];
  if (!result) return null;
  const meta = result.meta ?? {};
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quote = result.indicators?.quote?.[0] ?? {};
  const rawCloses = Array.isArray(quote.close) ? quote.close : [];
  const rawHighs = Array.isArray(quote.high) ? quote.high : [];
  const rawLows = Array.isArray(quote.low) ? quote.low : [];
  const rawVols = Array.isArray(quote.volume) ? quote.volume : [];

  const closes = [];
  const volumes = [];
  let sessionPv = 0;
  let sessionVol = 0;

  // Determine latest trading day UTC date prefix from last valid timestamp
  let lastTs = 0;
  for (let i = timestamps.length - 1; i >= 0; i--) {
    if (Number.isFinite(rawCloses[i]) && rawCloses[i] > 0) {
      lastTs = Number(timestamps[i]) || 0;
      break;
    }
  }
  const latestDayKey = lastTs > 0 ? new Date(lastTs * 1000).toISOString().slice(0, 10) : '';

  for (let i = 0; i < rawCloses.length; i++) {
    const c = Number(rawCloses[i]);
    if (!Number.isFinite(c) || c <= 0) continue;
    const h = Number.isFinite(rawHighs[i]) && rawHighs[i] > 0 ? Number(rawHighs[i]) : c;
    const l = Number.isFinite(rawLows[i]) && rawLows[i] > 0 ? Number(rawLows[i]) : c;
    const v = Number.isFinite(rawVols[i]) && rawVols[i] >= 0 ? Number(rawVols[i]) : 0;
    closes.push(c);
    volumes.push(v);

    const ts = Number(timestamps[i]) || 0;
    const dayKey = ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : latestDayKey;
    if (dayKey === latestDayKey && v > 0) {
      const typical = (h + l + c) / 3;
      sessionPv += typical * v;
      sessionVol += v;
    }
  }

  const metaPrice = Number(meta.regularMarketPrice);
  const lastClose = closes.length > 0 ? closes[closes.length - 1] : null;
  const price = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : lastClose;
  if (!Number.isFinite(price) || price <= 0) return null;

  if (closes.length === 0 || Math.abs(closes[closes.length - 1] - price) / price > 0.0001) {
    closes.push(price);
  }
  const boundedCloses = closes.slice(-MAX_BARS);
  const boundedVols = volumes.slice(-MAX_BARS);
  const vwap = sessionVol > 0 ? sessionPv / sessionVol : price;

  return {
    price,
    vwap,
    closes: boundedCloses,
    volumes: boundedVols,
    prevClose: Number.isFinite(Number(meta.chartPreviousClose)) && Number(meta.chartPreviousClose) > 0
      ? Number(meta.chartPreviousClose)
      : boundedCloses[0],
    source: 'yahoo_v8_chart',
  };
}

async function fetchYahooChart(yahooSymbol, fetchImpl = fetch) {
  let lastErr = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=5m&range=2d&includePrePost=false`;
      const doc = await fetchJsonWithTimeout(url, {}, 5500, fetchImpl);
      const parsed = parseYahooChartPayload(doc);
      if (parsed) return parsed;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/** Batch fetch live cross-check & fallback quotes from TradingView America Scanner. */
export async function fetchTradingViewSnapshots(symbols, fetchImpl = fetch) {
  const specs = symbols.map((s) => getInstrumentSpec(s));
  const tvToPredicted = new Map(specs.map((s) => [s.tvTicker, s.symbol]));
  const body = JSON.stringify({
    symbols: { tickers: specs.map((s) => s.tvTicker) },
    columns: ['name', 'close', 'open', 'high', 'low', 'VWAP', 'volume', 'change'],
  });

  const doc = await fetchJsonWithTimeout(
    TV_SCAN_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    },
    5500,
    fetchImpl,
  );

  const out = new Map();
  for (const row of doc?.data ?? []) {
    const sym = tvToPredicted.get(row.s);
    const d = row.d;
    if (!sym || !Array.isArray(d)) continue;
    const price = Number(d[1]);
    if (!Number.isFinite(price) || price <= 0) continue;
    const open = Number.isFinite(Number(d[2])) && Number(d[2]) > 0 ? Number(d[2]) : price;
    const vwap = Number.isFinite(Number(d[5])) && Number(d[5]) > 0 ? Number(d[5]) : price;
    const volume = Number.isFinite(Number(d[6])) && Number(d[6]) >= 0 ? Number(d[6]) : 0;
    out.set(sym, { price, open, vwap, volume, source: 'tradingview_scan' });
  }
  return out;
}

async function fetchCustomPriceFeed(templateUrl, symbol, fetchImpl = fetch) {
  const url = templateUrl.includes('{symbol}')
    ? templateUrl.replaceAll('{symbol}', encodeURIComponent(symbol))
    : templateUrl;
  const doc = await fetchJsonWithTimeout(url, {}, 5000, fetchImpl);
  const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
  if (Number.isFinite(candidate) && candidate > 0) {
    return { price: candidate, vwap: candidate, source: 'custom_feed' };
  }
  return null;
}

/**
 * Resolve complete market snapshots for all universe symbols, updating bounded rolling histories
 * in `historyMap` (<= 96 bars per symbol) and cross-checking prices against secondary sources.
 */
export async function fetchUniverseQuotes({
  symbols,
  historyMap,
  positionsMap = new Map(),
  priceFeedUrl = '',
  referencePrices = new Map(),
  referencePrice = null,
  fetchImpl = fetch,
}) {
  const snapshots = new Map();

  // 1. Optional caller override feed (used in deterministic tests or custom deployments)
  const hasExplicitOverrides = Boolean(priceFeedUrl) || referencePrices.size > 0 || (Number.isFinite(referencePrice) && referencePrice > 0);
  if (hasExplicitOverrides) {
    for (const rawSym of symbols) {
      const symbol = normalizePredictedSymbol(rawSym);
      let resolved = null;
      if (priceFeedUrl) {
        try {
          resolved = await fetchCustomPriceFeed(priceFeedUrl, symbol, fetchImpl);
        } catch {
          resolved = null;
        }
      }
      if (!resolved && referencePrices.has(symbol)) {
        const p = referencePrices.get(symbol);
        resolved = { price: p, vwap: p, source: 'reference_prices' };
      }
      if (!resolved && Number.isFinite(referencePrice) && referencePrice > 0) {
        resolved = { price: referencePrice, vwap: referencePrice, source: 'reference_price' };
      }
      if (resolved) {
        const hist = historyMap.get(symbol) ?? [];
        hist.push(resolved.price);
        if (hist.length > MAX_BARS) hist.shift();
        historyMap.set(symbol, hist);
        snapshots.set(symbol, {
          symbol,
          price: resolved.price,
          vwap: resolved.vwap,
          closes: [...hist],
          source: resolved.source,
        });
      }
    }
    if (snapshots.size === symbols.length) return snapshots;
  }

  // 2. Fetch quotes with bounded concurrency (2 sockets max) to reuse TLS sessions & minimize native RSS
  const yahooMap = new Map();
  for (let i = 0; i < symbols.length; i += 2) {
    const batch = symbols.slice(i, i + 2);
    const pairResults = await Promise.all(
      batch.map(async (rawSym) => {
        const spec = getInstrumentSpec(rawSym);
        try {
          const chart = await fetchYahooChart(spec.yahooSymbol, fetchImpl);
          return [spec.symbol, chart];
        } catch {
          return [spec.symbol, null];
        }
      }),
    );
    for (const [sym, chart] of pairResults) {
      yahooMap.set(sym, chart);
    }
  }

  // Only invoke TradingView batch cross-check if any symbol lacked Yahoo chart or on periodic verification
  const tvMap = await fetchTradingViewSnapshots(symbols, fetchImpl).catch(() => new Map());

  for (const rawSym of symbols) {
    const symbol = normalizePredictedSymbol(rawSym);
    if (snapshots.has(symbol)) continue;

    const yChart = yahooMap.get(symbol);
    const tvSnap = tvMap.get(symbol);
    const posMark = positionsMap.get(symbol)?.markPrice ?? null;
    const prevHist = historyMap.get(symbol) ?? [];

    let chosenPrice = null;
    let chosenVwap = null;
    let chosenSource = null;
    let mergedCloses = prevHist;

    if (yChart && tvSnap) {
      const relDiff = Math.abs(yChart.price - tvSnap.price) / tvSnap.price;
      if (relDiff <= MAX_CROSS_FEED_DIVERGENCE) {
        chosenPrice = yChart.price;
        chosenVwap = yChart.vwap;
        chosenSource = yChart.source;
        mergedCloses = yChart.closes.length >= prevHist.length ? yChart.closes : [...prevHist, yChart.price];
      } else if (posMark && Math.abs(tvSnap.price - posMark) < Math.abs(yChart.price - posMark)) {
        chosenPrice = tvSnap.price;
        chosenVwap = tvSnap.vwap;
        chosenSource = 'tradingview_crosscheck';
        mergedCloses = [...prevHist, tvSnap.price];
      } else {
        chosenPrice = yChart.price;
        chosenVwap = yChart.vwap;
        chosenSource = yChart.source;
        mergedCloses = yChart.closes;
      }
    } else if (yChart) {
      chosenPrice = yChart.price;
      chosenVwap = yChart.vwap;
      chosenSource = yChart.source;
      mergedCloses = yChart.closes.length >= prevHist.length ? yChart.closes : [...prevHist, yChart.price];
    } else if (tvSnap) {
      chosenPrice = tvSnap.price;
      chosenVwap = tvSnap.vwap;
      chosenSource = tvSnap.source;
      mergedCloses = [...prevHist, tvSnap.price];
    } else if (Number.isFinite(posMark) && posMark > 0) {
      chosenPrice = posMark;
      chosenVwap = posMark;
      chosenSource = 'position_mark_fallback';
      mergedCloses = [...prevHist, posMark];
    }

    if (Number.isFinite(chosenPrice) && chosenPrice > 0) {
      const bounded = mergedCloses.slice(-MAX_BARS);
      historyMap.set(symbol, bounded);
      snapshots.set(symbol, {
        symbol,
        price: chosenPrice,
        vwap: chosenVwap ?? chosenPrice,
        closes: bounded,
        source: chosenSource,
      });
    }
  }

  return snapshots;
}
