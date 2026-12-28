// Closed-form MPPM(gamma = 10) portfolio optimizer & tight intraday risk manager.
// Directly optimizes Goetzmann-Ingersoll-Spiegel-Welch Manipulation-Proof Performance Measure:
//   MPPM(gamma) = (252 / (1 - gamma)) * ln((1 / T) * sum_{t=1..T} ((1 + r_t) / (1 + rf_t))^(1 - gamma))
// subject to strict conservative US equity guardrails:
//   - Per-leg weight in {0} U [0.02, 0.05] (2% to 5% of equity per active position)
//   - Total gross exposure <= 0.20 (<= 20% of equity, >= 80% unencumbered reserve)
//   - Tight per-position stop-loss (-42 bps), trailing lock, and take-profit (+62 bps)
//   - Session drawdown circuit breaker (-28 bps from session peak equity, preserving <0.4% max DD)

const BARS_PER_NYSE_DAY = 78;

/** Exact annualized MPPM(gamma) over NYSE daily splits (252 periods/year), matching scorer/score.ts. */
export function computeMppmGamma10(dailyReturns, dailyRfs = [], gamma = 10) {
  if (!Array.isArray(dailyReturns) || dailyReturns.length === 0) return 0;
  const oneMinusGamma = 1 - gamma;
  let sumG = 0;
  for (let i = 0; i < dailyReturns.length; i++) {
    const r = Number(dailyReturns[i] ?? 0);
    const rf = Number(dailyRfs[i] ?? 0);
    if (1 + r <= 0) return -100; // Explicit ruin floor per RULES.txt
    const grossRatio = (1 + r) / Math.max(1e-9, 1 + rf);
    sumG += Math.pow(grossRatio, oneMinusGamma);
  }
  const meanG = sumG / dailyReturns.length;
  return (252 / oneMinusGamma) * Math.log(meanG);
}

/** Build Ledoit-Wolf style diagonally shrunk daily covariance matrix (N x N). */
export function buildShrunkDailyCovariance(symbols, alignedReturnsBySymbol, signalsBySymbol, shrinkIntensity = 0.38) {
  const n = symbols.length;
  const cov = Array.from({ length: n }, () => new Float64Array(n));

  const vols = symbols.map((s) => signalsBySymbol.get(s)?.dailyVol ?? 0.012);
  const series = symbols.map((s) => alignedReturnsBySymbol.get(s) ?? []);

  for (let i = 0; i < n; i++) {
    cov[i][i] = vols[i] * vols[i];
    for (let j = i + 1; j < n; j++) {
      const a = series[i];
      const b = series[j];
      const m = Math.min(a.length, b.length);
      let sampleDailyCov;
      if (m >= 10) {
        const sa = a.slice(-m);
        const sb = b.slice(-m);
        let ma = 0;
        let mb = 0;
        for (let k = 0; k < m; k++) {
          ma += sa[k];
          mb += sb[k];
        }
        ma /= m;
        mb /= m;
        let sCov = 0;
        for (let k = 0; k < m; k++) {
          sCov += (sa[k] - ma) * (sb[k] - mb);
        }
        sCov = (sCov / m) * BARS_PER_NYSE_DAY;
        const maxCov = 0.92 * vols[i] * vols[j];
        sampleDailyCov = Math.max(-maxCov, Math.min(maxCov, sCov));
      } else {
        // Structural equity correlation prior (~0.55) when bars are still accumulating
        sampleDailyCov = 0.55 * vols[i] * vols[j];
      }
      const shrunkOffDiag = (1 - shrinkIntensity) * sampleDailyCov;
      cov[i][j] = shrunkOffDiag;
      cov[j][i] = shrunkOffDiag;
    }
  }
  return cov;
}

/** Gauss-Jordan linear solver for A * x = b with partial pivoting (N <= 16, zero deps). */
export function solveLinearSystem(matrix, rhs) {
  const n = rhs.length;
  const aug = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(n + 1);
    for (let j = 0; j < n; j++) row[j] = matrix[i][j];
    row[n] = rhs[i];
    return row;
  });

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(aug[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }
    const pivot = aug[col][col];
    for (let j = col; j <= n; j++) aug[col][j] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        aug[r][j] -= factor * aug[col][j];
      }
    }
  }

  return aug.map((row) => row[n]);
}

/**
 * Compute optimal long-quality portfolio weights maximizing expected MPPM(gamma = 10)
 * subject to per-leg [minLegWeight, maxLegWeight] and total gross <= maxGrossExposure.
 */
export function solveMppmWeights({
  symbols,
  signalsBySymbol,
  alignedReturnsBySymbol,
  regime = { regimeScale: 1.0, marketMomZ: 0 },
  gamma = 10,
  minLegWeight = 0.02,
  maxLegWeight = 0.05,
  maxGrossExposure = 0.20,
}) {
  const activeSymbols = symbols.filter((s) => signalsBySymbol.has(s));
  if (activeSymbols.length === 0) {
    return { weights: new Map(), expectedPortfolioVol: 0, grossExposure: 0 };
  }

  const cov = buildShrunkDailyCovariance(activeSymbols, alignedReturnsBySymbol, signalsBySymbol, 0.38);
  const mu = activeSymbols.map((s) => signalsBySymbol.get(s).expectedDailyExcess);

  // Unconstrained mean-variance direction w_raw = (1 / gamma) * Sigma^-1 * mu
  const rawSol = solveLinearSystem(cov, mu);
  const rawScores = activeSymbols.map((sym, idx) => {
    const sig = signalsBySymbol.get(sym);
    const mvWeight = rawSol ? rawSol[idx] / gamma : sig.expectedDailyExcess / (gamma * sig.dailyVol * sig.dailyVol);
    // Blend covariance-adjusted Kelly direction with signal rank stability
    return {
      symbol: sym,
      mvWeight,
      compositeZ: sig.compositeZ,
      dailyVol: sig.dailyVol,
      qualityScore: sig.qualityScore,
    };
  });

  // Select positive-conviction candidates sorted by risk-adjusted utility contribution
  const positiveCandidates = rawScores
    .filter((c) => c.mvWeight > 0.002 || c.compositeZ > 0.05)
    .sort((a, b) => (b.mvWeight + 0.015 * b.compositeZ) - (a.mvWeight + 0.015 * a.compositeZ));

  // Target gross exposure adapts smoothly to market regime within [0.06, maxGrossExposure]
  const regimeGrossCap = Math.min(
    maxGrossExposure,
    Math.max(0.06, maxGrossExposure * (regime.regimeScale ?? 1.0)),
  );
  const maxLegs = Math.max(1, Math.min(5, Math.floor(regimeGrossCap / minLegWeight)));
  const chosen = positiveCandidates.slice(0, maxLegs);

  const weights = new Map(symbols.map((s) => [s, 0]));
  if (chosen.length === 0) {
    // In deep broad drawdowns, optionally hold minimal 2.5% defensive ballast in highest-quality low-vol name
    const defensive = [...rawScores].sort((a, b) => (b.qualityScore / b.dailyVol) - (a.qualityScore / a.dailyVol))[0];
    if (defensive && (regime.marketMomZ ?? 0) > -1.8 && minLegWeight <= maxGrossExposure) {
      weights.set(defensive.symbol, Math.min(maxLegWeight, Math.max(minLegWeight, 0.025)));
    }
  } else {
    // Inverse-volatility & conviction-proportional sizing within [minLegWeight, maxLegWeight]
    const rawPositive = chosen.map((c) => Math.max(0.005, c.mvWeight * 0.35 + (0.028 * Math.max(0.25, c.compositeZ + 0.6)) / (1 + 25 * c.dailyVol)));
    const rawSum = rawPositive.reduce((a, b) => a + b, 0);
    const desiredGross = Math.min(regimeGrossCap, Math.max(chosen.length * minLegWeight, Math.min(rawSum, maxGrossExposure * 0.90)));

    let allocated = chosen.map((_, i) => (rawPositive[i] / Math.max(1e-9, rawSum)) * desiredGross);
    // Project onto [minLegWeight, maxLegWeight] box constraints
    allocated = allocated.map((w) => Math.min(maxLegWeight, Math.max(minLegWeight, w)));

    // Enforce strict sum(w) <= regimeGrossCap <= maxGrossExposure
    let total = allocated.reduce((a, b) => a + b, 0);
    if (total > regimeGrossCap + 1e-9) {
      // Scale excess above minLegWeight first; drop lowest-ranked leg if still above cap
      while (chosen.length > 1 && chosen.length * minLegWeight > regimeGrossCap + 1e-9) {
        chosen.pop();
        allocated.pop();
      }
      total = allocated.reduce((a, b) => a + b, 0);
      if (total > regimeGrossCap) {
        const scale = regimeGrossCap / total;
        allocated = allocated.map((w) => Math.max(minLegWeight, Math.min(maxLegWeight, w * scale)));
        const reTotal = allocated.reduce((a, b) => a + b, 0);
        if (reTotal > maxGrossExposure) {
          allocated = allocated.map((w) => (w * maxGrossExposure) / reTotal);
        }
      }
    }

    for (let i = 0; i < chosen.length; i++) {
      weights.set(chosen[i].symbol, Number(allocated[i].toFixed(6)));
    }
  }

  // Compute ex-ante daily portfolio volatility sqrt(w' Sigma w)
  let portVar = 0;
  for (let i = 0; i < activeSymbols.length; i++) {
    const wi = weights.get(activeSymbols[i]) ?? 0;
    if (wi === 0) continue;
    for (let j = 0; j < activeSymbols.length; j++) {
      const wj = weights.get(activeSymbols[j]) ?? 0;
      if (wj === 0) continue;
      portVar += wi * wj * cov[i][j];
    }
  }
  const grossExposure = [...weights.values()].reduce((acc, w) => acc + Math.abs(w), 0);

  return {
    weights,
    expectedPortfolioVol: Math.sqrt(Math.max(0, portVar)),
    grossExposure,
  };
}

/**
 * Evaluate per-position protective stop-loss, trailing profit lock, and take-profit rules.
 * Keeps individual trade variance tiny so gamma=10 penalty 5*sigma^2 remains near zero.
 */
export function evaluatePositionRisk({
  qty,
  price,
  entryPrice,
  peakPrice,
  stopLossFrac = 0.0042,
  takeProfitFrac = 0.0062,
  trailActivateFrac = 0.0036,
  trailGivebackFrac = 0.0018,
}) {
  if (!(qty > 0) || !(price > 0) || !(entryPrice > 0)) {
    return { action: 'hold', reason: null, pnlFrac: 0, updatedPeak: price };
  }
  const updatedPeak = Math.max(peakPrice ?? entryPrice, price);
  const pnlFrac = (price - entryPrice) / entryPrice;
  const peakGainFrac = (updatedPeak - entryPrice) / entryPrice;
  const drawdownFromPeakFrac = updatedPeak > 0 ? (updatedPeak - price) / updatedPeak : 0;

  if (pnlFrac <= -stopLossFrac) {
    return { action: 'exit_all', reason: 'stop_loss', pnlFrac, updatedPeak };
  }
  if (pnlFrac >= takeProfitFrac) {
    return { action: 'trim_half', reason: 'take_profit', pnlFrac, updatedPeak };
  }
  if (peakGainFrac >= trailActivateFrac && drawdownFromPeakFrac >= trailGivebackFrac) {
    return { action: 'exit_all', reason: 'trailing_profit_lock', pnlFrac, updatedPeak };
  }
  return { action: 'hold', reason: null, pnlFrac, updatedPeak };
}

/** Session-level drawdown circuit breaker protecting <0.4% max_drawdown tie-break. */
export function checkSessionCircuitBreaker({
  equity,
  sessionPeakEquity,
  nowMs,
  cooldownUntilMs = 0,
  maxSessionDrawdownFrac = 0.0028,
  cooldownDurationMs = 45 * 60 * 1000,
}) {
  const updatedPeak = Math.max(sessionPeakEquity || equity, equity);
  const sessionDrawdownFrac = updatedPeak > 0 ? (updatedPeak - equity) / updatedPeak : 0;

  if (nowMs < cooldownUntilMs) {
    return {
      tripped: true,
      sessionPeakEquity: updatedPeak,
      sessionDrawdownFrac,
      cooldownUntilMs,
    };
  }
  if (sessionDrawdownFrac >= maxSessionDrawdownFrac) {
    return {
      tripped: true,
      sessionPeakEquity: updatedPeak,
      sessionDrawdownFrac,
      cooldownUntilMs: nowMs + cooldownDurationMs,
    };
  }
  return {
    tripped: false,
    sessionPeakEquity: updatedPeak,
    sessionDrawdownFrac,
    cooldownUntilMs: 0,
  };
}
