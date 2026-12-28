// Canonical US large-cap & index ETF universe for Helios Equity Alpha.
// Maps predicted.gg ALPACA_SIP symbols (e.g. "BRK.B") to Yahoo Finance ("BRK-B")
// and TradingView America Scanner ("NYSE:BRK.B") symbols so out_of_class_fills === 0
// and symbol lookups never 404 across venues.

export const BENCHMARK_SYMBOL = 'SPY';

export const UNIVERSE_SPECS = Object.freeze([
  {
    symbol: 'SPY',
    yahooSymbol: 'SPY',
    tvTicker: 'AMEX:SPY',
    sector: 'broad_etf',
    priorBeta: 1.0,
    qualityScore: 0.92,
    isEtf: true,
  },
  {
    symbol: 'QQQ',
    yahooSymbol: 'QQQ',
    tvTicker: 'NASDAQ:QQQ',
    sector: 'growth_etf',
    priorBeta: 1.18,
    qualityScore: 0.90,
    isEtf: true,
  },
  {
    symbol: 'NVDA',
    yahooSymbol: 'NVDA',
    tvTicker: 'NASDAQ:NVDA',
    sector: 'semis',
    priorBeta: 1.65,
    qualityScore: 0.86,
    isEtf: false,
  },
  {
    symbol: 'AAPL',
    yahooSymbol: 'AAPL',
    tvTicker: 'NASDAQ:AAPL',
    sector: 'tech_quality',
    priorBeta: 1.02,
    qualityScore: 0.95,
    isEtf: false,
  },
  {
    symbol: 'MSFT',
    yahooSymbol: 'MSFT',
    tvTicker: 'NASDAQ:MSFT',
    sector: 'cloud_quality',
    priorBeta: 1.04,
    qualityScore: 0.96,
    isEtf: false,
  },
  {
    symbol: 'AMZN',
    yahooSymbol: 'AMZN',
    tvTicker: 'NASDAQ:AMZN',
    sector: 'consumer_cloud',
    priorBeta: 1.16,
    qualityScore: 0.89,
    isEtf: false,
  },
  {
    symbol: 'META',
    yahooSymbol: 'META',
    tvTicker: 'NASDAQ:META',
    sector: 'comm_platform',
    priorBeta: 1.28,
    qualityScore: 0.88,
    isEtf: false,
  },
  {
    symbol: 'BRK.B',
    yahooSymbol: 'BRK-B',
    tvTicker: 'NYSE:BRK.B',
    sector: 'defensive_value',
    priorBeta: 0.62,
    qualityScore: 0.97,
    isEtf: false,
  },
]);

const BY_PREDICTED = new Map(UNIVERSE_SPECS.map((s) => [s.symbol, s]));
const ALIAS_TO_PREDICTED = new Map([
  ['BRK-B', 'BRK.B'],
  ['BRK/B', 'BRK.B'],
]);

/** Normalize caller symbol (e.g. "BRK-B" -> "BRK.B") to canonical predicted.gg stock symbol. */
export function normalizePredictedSymbol(raw) {
  const clean = String(raw ?? '').trim().toUpperCase();
  return ALIAS_TO_PREDICTED.get(clean) ?? clean;
}

/** Return metadata spec for a predicted.gg stock symbol, or synthesize a safe stock spec. */
export function getInstrumentSpec(rawSymbol) {
  const symbol = normalizePredictedSymbol(rawSymbol);
  const known = BY_PREDICTED.get(symbol);
  if (known) return known;
  const yahooSymbol = symbol.replaceAll('.', '-');
  return {
    symbol,
    yahooSymbol,
    tvTicker: `NASDAQ:${symbol}`,
    sector: 'custom_equity',
    priorBeta: 1.05,
    qualityScore: 0.82,
    isEtf: false,
  };
}

/** Parse comma-separated symbol list into canonical deduplicated predicted.gg symbols. */
export function resolveTradeUniverse(rawCsv) {
  const defaultList = UNIVERSE_SPECS.map((s) => s.symbol).join(',');
  const parts = String(rawCsv || defaultList)
    .split(',')
    .map((s) => normalizePredictedSymbol(s))
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const sym of parts) {
    if (!seen.has(sym)) {
      seen.add(sym);
      out.push(sym);
    }
  }
  return out;
}
