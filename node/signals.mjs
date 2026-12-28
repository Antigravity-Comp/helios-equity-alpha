// Quantitative intraday signal engine for Helios Equity Alpha.
// Combines three orthogonal, low-turnover alpha sleeves over 5-minute US equity bars:
//   1. Volatility-normalized multi-horizon quality momentum (30m / 90m / 210m EWMA trend)
//   2. Beta-adjusted residual relative strength vs SPY + short-horizon pullback timing
//   3. Cross-ETF growth/defensive regime dispersion (QQQ vs SPY & BRK.B quality rotation)
// All expected returns are expressed in daily units matched to MPPM(gamma = 10) covariance scaling.

import { BENCHMARK_SYMBOL, getInstrumentSpec } from './universe.mjs';

const BARS_PER_NYSE_DAY = 78; // 6.5 hours * 12 five-minute bars/hour
const EPS = 1e-9;

export function computeLogReturns(closes) {
  const out = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (prev > 0 && curr > 0) {
      out.push(Math.log(curr / prev));
    }
  }
  return out;
}

/** Exponentially weighted per-bar volatility with a conservative structural floor. */
export function computeEwmaBarVol(returns, halflifeBars = 16) {
  if (returns.length < 2) return 0.0012; // ~1.05% daily vol floor
  const alpha = 1 - Math.exp(-Math.LN2 / Math.max(2, halflifeBars));
  let mean = returns[0];
  let varEst = Math.max(returns[0] * returns[0], 1e-8);
  for (let i = 1; i < returns.length; i++) {
    const r = returns[i];
    const diff = r - mean;
    mean += alpha * diff;
    varEst = (1 - alpha) * varEst + alpha * diff * diff;
  }
  return Math.max(0.00035, Math.sqrt(varEst));
}

/** Wilder RSI(14) in [0, 100] to prevent chasing exhausted intraday spikes. */
export function computeWilderRsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  const start = Math.max(1, closes.length - period * 3);
  let avgGain = 0;
  let avgLoss = 0;
  let count = 0;
  for (let i = start; i < closes.length; i++) {
    const delta = closes[i] - closes[i - 1];
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    if (count < period) {
      avgGain += gain / period;
      avgLoss += loss / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    count++;
  }
  if (avgLoss < EPS) return avgGain < EPS ? 50 : 85;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Shrinkage intraday beta against SPY benchmark returns, clamped to [0.35, 2.10]. */
export function estimateShrunkBeta(assetReturns, benchReturns, priorBeta = 1.0) {
  const n = Math.min(assetReturns.length, benchReturns.length);
  if (n < 10) return priorBeta;
  const aSlice = assetReturns.slice(-n);
  const bSlice = benchReturns.slice(-n);
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += aSlice[i];
    meanB += bSlice[i];
  }
  meanA /= n;
  meanB /= n;

  let cov = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    const da = aSlice[i] - meanA;
    const db = bSlice[i] - meanB;
    cov += da * db;
    varB += db * db;
  }
  if (varB < 1e-10) return priorBeta;
  const sampleBeta = cov / varB;
  const shrinkWeight = Math.min(0.65, n / 72);
  const blended = shrinkWeight * sampleBeta + (1 - shrinkWeight) * priorBeta;
  return Math.max(0.35, Math.min(2.10, blended));
}

function windowReturn(closes, lookbackBars) {
  if (closes.length < 2) return 0;
  const idx = Math.max(0, closes.length - 1 - lookbackBars);
  const base = closes[idx];
  const last = closes[closes.length - 1];
  return base > 0 ? (last - base) / base : 0;
}

function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

/**
 * Compute cross-sectional and time-series alpha forecasts across all universe snapshots.
 * Returns { signalsBySymbol, alignedReturnsBySymbol, regime }.
 */
export function computeUniverseSignals(snapshotsMap) {
  const spySnap = snapshotsMap.get(BENCHMARK_SYMBOL);
  const spyReturns = spySnap ? computeLogReturns(spySnap.closes) : [];
  const spyBarVol = computeEwmaBarVol(spyReturns, 16);
  const spyDailyVol = spyBarVol * Math.sqrt(BARS_PER_NYSE_DAY);

  // Market regime diagnostics from SPY + QQQ
  const qqqSnap = snapshotsMap.get('QQQ');
  const spyTrend18 = spySnap ? windowReturn(spySnap.closes, 18) : 0;
  const spyTrend42 = spySnap ? windowReturn(spySnap.closes, 42) : 0;
  const qqqTrend18 = qqqSnap ? windowReturn(qqqSnap.closes, 18) : spyTrend18;
  const growthVsBroadZ = (qqqTrend18 - 1.15 * spyTrend18) / Math.max(0.0015, spyBarVol * Math.sqrt(18));

  const marketMomZ = clamp(
    0.55 * (spyTrend18 / Math.max(0.001, spyBarVol * Math.sqrt(18))) +
      0.45 * (spyTrend42 / Math.max(0.0015, spyBarVol * Math.sqrt(42))),
    -3.0,
    3.0,
  );
  // High-vol or sharp-downtrend regime damper protects MPPM(gamma=10) left tail
  const highVolDamper = spyDailyVol > 0.016 ? clamp(0.016 / spyDailyVol, 0.45, 1.0) : 1.0;
  const trendDamper = marketMomZ < -1.1 ? 0.50 : marketMomZ < -0.45 ? 0.75 : 1.0;
  const regimeScale = highVolDamper * trendDamper;

  const rawRecords = [];
  const alignedReturnsBySymbol = new Map();

  for (const [symbol, snap] of snapshotsMap.entries()) {
    const spec = getInstrumentSpec(symbol);
    const closes = snap.closes ?? [snap.price];
    const rets = computeLogReturns(closes);
    alignedReturnsBySymbol.set(symbol, rets);

    const barVol = computeEwmaBarVol(rets, 16);
    const dailyVol = Math.max(0.0045, barVol * Math.sqrt(BARS_PER_NYSE_DAY));
    const beta = symbol === BENCHMARK_SYMBOL
      ? 1.0
      : estimateShrunkBeta(rets, spyReturns, spec.priorBeta);

    // 1. Volatility-normalized multi-horizon momentum z-score
    const r6 = windowReturn(closes, 6);
    const r18 = windowReturn(closes, 18);
    const r42 = windowReturn(closes, 42);
    const z6 = r6 / Math.max(0.0008, barVol * Math.sqrt(Math.min(6, Math.max(1, rets.length))));
    const z18 = r18 / Math.max(0.0012, barVol * Math.sqrt(Math.min(18, Math.max(1, rets.length))));
    const z42 = r42 / Math.max(0.0018, barVol * Math.sqrt(Math.min(42, Math.max(1, rets.length))));
    const momZ = clamp(0.28 * z6 + 0.44 * z18 + 0.28 * z42, -2.8, 2.8);

    // 2. Beta-adjusted residual alpha + short-term pullback entry bonus
    const spyR18 = spySnap ? windowReturn(spySnap.closes, 18) : 0;
    const spyR3 = spySnap ? windowReturn(spySnap.closes, 3) : 0;
    const r3 = windowReturn(closes, 3);
    const residual18 = r18 - beta * spyR18;
    const residualZ = clamp(residual18 / Math.max(0.0012, barVol * Math.sqrt(18)), -2.5, 2.5);
    const shortResid3 = r3 - beta * spyR3;
    // Mild 15m pullback inside a positive medium-term trend improves fill price without dominating trend
    const pullbackBonus = momZ > 0.15 && shortResid3 < 0 && shortResid3 > -2.2 * barVol
      ? clamp(-shortResid3 / (2.5 * barVol), 0, 1.0)
      : 0;

    // 3. Intraday VWAP structure & Wilder RSI exhaustion filter
    const vwapDiff = snap.vwap > 0 ? (snap.price - snap.vwap) / snap.vwap : 0;
    const vwapZ = clamp(vwapDiff / Math.max(0.0015, dailyVol * 0.35), -1.5, 1.5);
    const vwapConfirm = vwapZ > 0 ? Math.min(0.45, vwapZ * 0.32) : Math.max(-0.40, vwapZ * 0.28);

    const rsi = computeWilderRsi(closes, 14);
    const rsiPenalty = rsi > 74 ? -0.45 * ((rsi - 74) / 16) : rsi < 32 && momZ > -0.4 ? 0.20 * ((32 - rsi) / 16) : 0;

    // 4. Cross-ETF & quality defensive tilt when macro growth dispersion or volatility shifts
    let crossEtfTilt = 0;
    if (symbol === 'BRK.B') {
      crossEtfTilt = marketMomZ < 0 || spyDailyVol > 0.012 ? 0.55 : 0.25;
    } else if (symbol === 'QQQ') {
      crossEtfTilt = growthVsBroadZ > 1.6 ? -0.25 : growthVsBroadZ > 0.2 ? 0.25 : -0.10;
    } else if (symbol === 'SPY') {
      crossEtfTilt = marketMomZ > -0.2 ? 0.24 : 0.05;
    }

    // Quality risk-premium baseline ensures calm low-vol upward drift beats daily rf hurdle
    const qualityCarryZ = (spec.qualityScore - 0.80) * 1.65;

    const rawCompositeZ =
      0.36 * momZ +
      0.28 * residualZ +
      0.14 * vwapConfirm +
      0.10 * qualityCarryZ +
      0.08 * crossEtfTilt +
      0.12 * pullbackBonus +
      rsiPenalty;

    rawRecords.push({
      symbol,
      price: snap.price,
      vwap: snap.vwap,
      barCount: closes.length,
      dailyVol,
      beta,
      rsi,
      momZ,
      residualZ,
      rawCompositeZ,
      qualityScore: spec.qualityScore,
    });
  }

  // Cross-sectional demeaning boost so relative leaders stand out even in flat tape
  const meanZ = rawRecords.length > 0
    ? rawRecords.reduce((acc, r) => acc + r.rawCompositeZ, 0) / rawRecords.length
    : 0;

  const signalsBySymbol = new Map();
  for (const rec of rawRecords) {
    const crossSectionalRankZ = rec.rawCompositeZ - 0.55 * meanZ;
    const finalZ = clamp(0.65 * rec.rawCompositeZ + 0.35 * crossSectionalRankZ, -2.5, 2.5);
    // Convert information-ratio-scaled z-score into conservative daily expected excess return mu_d
    // Capped around +/- 38 bps/day so covariance optimizer stays well-behaved under gamma=10.
    const expectedDailyExcess = clamp(finalZ * 0.16 * rec.dailyVol * regimeScale + 0.00022 * rec.qualityScore, -0.0038, 0.0038);

    signalsBySymbol.set(rec.symbol, {
      ...rec,
      compositeZ: finalZ,
      expectedDailyExcess,
    });
  }

  return {
    signalsBySymbol,
    alignedReturnsBySymbol,
    regime: {
      spyDailyVol,
      marketMomZ,
      growthVsBroadZ,
      regimeScale,
    },
  };
}
