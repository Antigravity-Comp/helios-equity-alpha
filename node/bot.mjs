// Helios Equity Alpha — Live US Equities Trading Daemon for predicted-stocks-week-01.
// Engineered for Node 22+ stdlib-only execution under --max-old-space-size=64 (<30 MiB RSS).
//
// Core Design:
//   - Multi-source zero-key US equity quotes (Yahoo Finance v8 5m chart + TradingView cross-check)
//   - 8 liquid mega-cap & index ETFs: SPY, QQQ, NVDA, AAPL, MSFT, AMZN, META, BRK.B
//   - Closed-form Ledoit-Wolf shrinkage MPPM(gamma = 10) portfolio optimizer
//   - Conservative sizing: 2%–5% per leg, <= 20% total gross exposure, tight -42 bps stop / +62 bps TP
//   - Two-phase activity pacer: guarantees >= 14 clean mf1.<commit8>.<n> stock fills across NYSE hours,
//     then locks into low-turnover alpha preservation mode.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveTradeUniverse } from './universe.mjs';
import { fetchUniverseQuotes, parseReferencePrices } from './quotes.mjs';
import { computeUniverseSignals } from './signals.mjs';
import {
  checkSessionCircuitBreaker,
  evaluatePositionRisk,
  solveMppmWeights,
} from './optimizer.mjs';
import { loadBotState, saveBotState } from './state.mjs';
import {
  COMMIT8_RE,
  fetchStockFillStats,
  fetchStockSessionClock,
  predictedApiJson,
  submitTaggedStockOrder,
} from './execution.mjs';

function requireEnv(names) {
  for (const name of names) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

/** Execute one full perception -> signal -> MPPM(10) optimization -> execution cycle. */
export async function runStrategyCycle(runtime) {
  const {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    minLegWeight,
    maxLegWeight,
    maxGrossExposure,
    targetMinFills,
    pacerIntervalMs,
    rebalanceBandFrac,
    statePath,
    fetchImpl = fetch,
  } = runtime;

  const clock = await fetchStockSessionClock(baseUrl, apiKey, fetchImpl);
  if (!clock.isOpen) {
    console.log(
      `[${new Date(clock.serverNowMs).toISOString()}] NYSE session=${clock.session} (closed); standing by cleanly`,
    );
    return { status: 'market_closed', ordersPlaced: 0 };
  }

  const [account, posDoc, fillStats] = await Promise.all([
    predictedApiJson(baseUrl, apiKey, '/v1/account', {}, fetchImpl),
    predictedApiJson(baseUrl, apiKey, '/v1/positions', {}, fetchImpl),
    fetchStockFillStats(baseUrl, apiKey, commit8, fetchImpl),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  // Ensure monotonic order sequence never collides even after restarts
  if (fillStats.maxObservedSeq > runtime.botState.seq) {
    runtime.botState.seq = fillStats.maxObservedSeq;
  }

  // Reset daily session peak on new NYSE date
  if (runtime.botState.sessionDay !== clock.dayKey) {
    runtime.botState.sessionDay = clock.dayKey;
    runtime.botState.sessionPeakEquity = equity;
    runtime.botState.cooldownUntilMs = 0;
  }

  const positionsMap = new Map();
  for (const item of posDoc?.items ?? []) {
    if (item.asset_class && item.asset_class !== 'stock') continue;
    const sym = String(item.symbol);
    const qty = Number(item.qty ?? 0);
    if (qty > 0) {
      positionsMap.set(sym, {
        symbol: sym,
        qty,
        qtyRaw: String(item.qty),
        avgEntryPrice: Number(item.avg_entry_price ?? item.cost_basis_per_unit ?? item.mark_price ?? 0),
        markPrice: item.mark_price != null ? Number(item.mark_price) : null,
      });
    }
  }

  // Prune stale metadata for closed positions
  for (const sym of Object.keys(runtime.botState.positionsMeta)) {
    if (!positionsMap.has(sym)) {
      delete runtime.botState.positionsMeta[sym];
    }
  }

  // Session drawdown circuit breaker (<0.28% session DD trigger keeps max_drawdown well below 0.4%)
  const breaker = checkSessionCircuitBreaker({
    equity,
    sessionPeakEquity: runtime.botState.sessionPeakEquity,
    nowMs: clock.serverNowMs,
    cooldownUntilMs: runtime.botState.cooldownUntilMs,
  });
  runtime.botState.sessionPeakEquity = breaker.sessionPeakEquity;
  runtime.botState.cooldownUntilMs = breaker.cooldownUntilMs;

  let ordersPlaced = 0;

  if (breaker.tripped) {
    console.warn(
      `[${new Date(clock.serverNowMs).toISOString()}] circuit breaker active (dd=${(breaker.sessionDrawdownFrac * 100).toFixed(3)}%); flattening open stock legs`,
    );
    for (const [sym, pos] of positionsMap.entries()) {
      runtime.botState.seq += 1;
      saveBotState(statePath, runtime.botState);
      const res = await submitTaggedStockOrder({
        baseUrl,
        apiKey,
        commit8,
        seq: runtime.botState.seq,
        symbol: sym,
        side: 'sell',
        qty: pos.qtyRaw,
        fetchImpl,
      });
      ordersPlaced += 1;
      runtime.botState.lastFillAtMs = clock.serverNowMs;
      delete runtime.botState.positionsMeta[sym];
      saveBotState(statePath, runtime.botState);
      console.log(`[${new Date().toISOString()}] breaker-exit ${sym} qty=${pos.qtyRaw} tag=${res.clientOrderId}`);
    }
    return { status: 'circuit_breaker', ordersPlaced };
  }

  // Fetch multi-source 5m equity quotes & update bounded rolling histories
  const quotes = await fetchUniverseQuotes({
    symbols,
    historyMap: runtime.historyMap,
    positionsMap,
    priceFeedUrl: runtime.priceFeedUrl,
    referencePrices: runtime.referencePrices,
    referencePrice: runtime.referencePrice,
    fetchImpl,
  });

  if (quotes.size === 0) {
    console.warn(`[${new Date(clock.serverNowMs).toISOString()}] quote feeds returned 0 symbols; skipping cycle`);
    return { status: 'no_quotes', ordersPlaced: 0 };
  }

  const { signalsBySymbol, alignedReturnsBySymbol, regime } = computeUniverseSignals(quotes);

  // Taper gross exposure cap to <= 10% in the final 12 minutes before NYSE close to limit overnight gap risk
  const nearCloseTaper = clock.minutesToClose !== null && clock.minutesToClose <= 12 ? 0.55 : 1.0;
  const effectiveMaxGross = Math.max(minLegWeight * 2, maxGrossExposure * nearCloseTaper);

  const plan = solveMppmWeights({
    symbols,
    signalsBySymbol,
    alignedReturnsBySymbol,
    regime,
    gamma: 10,
    minLegWeight,
    maxLegWeight,
    maxGrossExposure: effectiveMaxGross,
  });

  const targetWeights = new Map(plan.weights);

  // Apply per-position stop-loss (-42 bps), trailing lock, and take-profit (+62 bps)
  const riskOverrides = new Map();
  for (const [sym, pos] of positionsMap.entries()) {
    const snap = quotes.get(sym);
    const price = snap?.price ?? pos.markPrice ?? pos.avgEntryPrice;
    if (!(price > 0)) continue;

    const meta = runtime.botState.positionsMeta[sym] ?? {
      entryPrice: pos.avgEntryPrice > 0 ? pos.avgEntryPrice : price,
      peakPrice: price,
    };
    const entryPrice = pos.avgEntryPrice > 0 ? pos.avgEntryPrice : meta.entryPrice;
    const risk = evaluatePositionRisk({
      qty: pos.qty,
      price,
      entryPrice,
      peakPrice: meta.peakPrice,
    });
    runtime.botState.positionsMeta[sym] = {
      entryPrice,
      peakPrice: risk.updatedPeak,
    };

    if (risk.action === 'exit_all') {
      targetWeights.set(sym, 0);
      riskOverrides.set(sym, risk.reason);
    } else if (risk.action === 'trim_half') {
      const currWeight = (pos.qty * price) / equity;
      targetWeights.set(sym, currWeight >= minLegWeight * 1.8 ? Math.max(minLegWeight, currWeight * 0.5) : 0);
      riskOverrides.set(sym, risk.reason);
    }
  }

  // Execute sells first so freed buying power & gross exposure headroom are immediate
  const orderedSymbols = [...symbols].sort((a, b) => {
    const pa = (positionsMap.get(a)?.qty ?? 0) * (quotes.get(a)?.price ?? 0);
    const pb = (positionsMap.get(b)?.qty ?? 0) * (quotes.get(b)?.price ?? 0);
    const da = (targetWeights.get(a) ?? 0) * equity - pa;
    const db = (targetWeights.get(b) ?? 0) * equity - pb;
    return da - db;
  });

  let currentGrossUsd = [...positionsMap.entries()].reduce((acc, [sym, p]) => {
    const px = quotes.get(sym)?.price ?? p.markPrice ?? p.avgEntryPrice ?? 0;
    return acc + p.qty * px;
  }, 0);

  for (const sym of orderedSymbols) {
    const snap = quotes.get(sym);
    if (!snap || !(snap.price > 0)) continue;
    const pos = positionsMap.get(sym) ?? { qty: 0, qtyRaw: '0' };
    const currentUsd = pos.qty * snap.price;
    const targetWeight = targetWeights.get(sym) ?? 0;
    const targetUsd = targetWeight * equity;
    const deltaUsd = targetUsd - currentUsd;
    const forceReason = riskOverrides.get(sym) ?? null;

    // Full exit if target weight is 0 and we hold shares
    if (targetWeight === 0 && pos.qty > 0 && (forceReason || currentUsd >= equity * 0.004)) {
      runtime.botState.seq += 1;
      saveBotState(statePath, runtime.botState);
      const res = await submitTaggedStockOrder({
        baseUrl,
        apiKey,
        commit8,
        seq: runtime.botState.seq,
        symbol: sym,
        side: 'sell',
        qty: pos.qtyRaw,
        fetchImpl,
      });
      ordersPlaced += 1;
      currentGrossUsd = Math.max(0, currentGrossUsd - currentUsd);
      runtime.botState.lastFillAtMs = clock.serverNowMs;
      delete runtime.botState.positionsMeta[sym];
      saveBotState(statePath, runtime.botState);
      console.log(
        `[${new Date().toISOString()}] SELL-EXIT ${sym} qty=${pos.qtyRaw} (~$${currentUsd.toFixed(0)}) reason=${forceReason ?? 'rebalance_out'} tag=${res.clientOrderId}`,
      );
      continue;
    }

    if (!forceReason && Math.abs(deltaUsd) < equity * rebalanceBandFrac) {
      continue;
    }

    if (deltaUsd < 0 && pos.qty > 0) {
      const sellUsd = Math.min(currentUsd, Math.abs(deltaUsd));
      const remainingUsd = currentUsd - sellUsd;
      // Avoid leaving sub-minimum slivers (< 1.5% equity); either trim cleanly or exit leg
      const closeWhole = remainingUsd < equity * (minLegWeight * 0.75);
      const sellQtyStr = closeWhole
        ? pos.qtyRaw
        : Math.min(pos.qty, sellUsd / snap.price).toFixed(6).replace(/\.?0+$/, '');
      if (!(Number(sellQtyStr) > 0)) continue;

      runtime.botState.seq += 1;
      saveBotState(statePath, runtime.botState);
      const res = await submitTaggedStockOrder({
        baseUrl,
        apiKey,
        commit8,
        seq: runtime.botState.seq,
        symbol: sym,
        side: 'sell',
        qty: sellQtyStr,
        fetchImpl,
      });
      ordersPlaced += 1;
      currentGrossUsd = Math.max(0, currentGrossUsd - Number(sellQtyStr) * snap.price);
      runtime.botState.lastFillAtMs = clock.serverNowMs;
      if (closeWhole) delete runtime.botState.positionsMeta[sym];
      saveBotState(statePath, runtime.botState);
      console.log(
        `[${new Date().toISOString()}] SELL-TRIM ${sym} qty=${sellQtyStr} reason=${forceReason ?? 'rebalance_trim'} tag=${res.clientOrderId}`,
      );
    } else if (deltaUsd > 0) {
      const maxRemainingGrossUsd = Math.max(0, effectiveMaxGross * equity - currentGrossUsd);
      const cappedBuyUsd = Math.min(deltaUsd, maxRemainingGrossUsd, maxLegWeight * equity - currentUsd);
      // New leg must meet minLegWeight (2% equity); top-up on existing leg requires >= 0.8% equity
      const minOrderUsd = pos.qty > 0 ? equity * 0.008 : equity * minLegWeight;
      if (cappedBuyUsd < minOrderUsd || cappedBuyUsd < 50) continue;

      runtime.botState.seq += 1;
      saveBotState(statePath, runtime.botState);
      const res = await submitTaggedStockOrder({
        baseUrl,
        apiKey,
        commit8,
        seq: runtime.botState.seq,
        symbol: sym,
        side: 'buy',
        notionalUsd: cappedBuyUsd,
        fetchImpl,
      });
      ordersPlaced += 1;
      currentGrossUsd += cappedBuyUsd;
      runtime.botState.lastFillAtMs = clock.serverNowMs;
      if (!runtime.botState.positionsMeta[sym]) {
        runtime.botState.positionsMeta[sym] = {
          entryPrice: snap.price,
          peakPrice: snap.price,
        };
      }
      saveBotState(statePath, runtime.botState);
      console.log(
        `[${new Date().toISOString()}] BUY ${sym} $${cappedBuyUsd.toFixed(2)} (w=${((currentUsd + cappedBuyUsd) / equity * 100).toFixed(2)}%) tag=${res.clientOrderId}`,
      );
    }
  }

  // Two-phase steady fill pacer:
  // While live stock fills < targetMinFills (default 14, safely clearing the >= 10 gate),
  // if no trade occurred in the last pacerIntervalMs (~15 min), execute one disciplined
  // alpha-aligned rotation (trim weakest held leg or enter/top-up strongest liquid leader within <= 20% gross).
  const totalObservedFills = fillStats.stockFillCount + ordersPlaced;
  const elapsedSinceFill = clock.serverNowMs - (runtime.botState.lastFillAtMs || 0);
  if (
    ordersPlaced === 0 &&
    totalObservedFills < targetMinFills &&
    elapsedSinceFill >= pacerIntervalMs
  ) {
    // Prefer trimming weakest held leg if gross exposure is already near cap, else open/rotate into top leader
    const heldEntries = [...positionsMap.entries()]
      .filter(([s, p]) => p.qty > 0 && quotes.has(s))
      .sort((a, b) => (signalsBySymbol.get(a[0])?.compositeZ ?? 0) - (signalsBySymbol.get(b[0])?.compositeZ ?? 0));

    const headroomUsd = effectiveMaxGross * equity - currentGrossUsd;
    if (heldEntries.length > 0 && headroomUsd < equity * minLegWeight) {
      const [weakSym, weakPos] = heldEntries[0];
      runtime.botState.seq += 1;
      saveBotState(statePath, runtime.botState);
      const res = await submitTaggedStockOrder({
        baseUrl,
        apiKey,
        commit8,
        seq: runtime.botState.seq,
        symbol: weakSym,
        side: 'sell',
        qty: weakPos.qtyRaw,
        fetchImpl,
      });
      ordersPlaced += 1;
      runtime.botState.lastFillAtMs = clock.serverNowMs;
      runtime.botState.lastPacerAtMs = clock.serverNowMs;
      delete runtime.botState.positionsMeta[weakSym];
      saveBotState(statePath, runtime.botState);
      console.log(
        `[${new Date().toISOString()}] PACER-ROTATE-OUT ${weakSym} fills=${totalObservedFills + 1}/${targetMinFills} tag=${res.clientOrderId}`,
      );
    } else if (headroomUsd >= equity * minLegWeight) {
      const unheldRanked = [...quotes.keys()]
        .filter((s) => !(positionsMap.get(s)?.qty > 0))
        .sort((a, b) => (signalsBySymbol.get(b)?.compositeZ ?? 0) - (signalsBySymbol.get(a)?.compositeZ ?? 0));
      const pickSym = unheldRanked[0] ?? symbols[runtime.botState.pacerIndex % symbols.length];
      const snap = quotes.get(pickSym);
      const buyUsd = Math.min(headroomUsd, equity * Math.max(minLegWeight, 0.024));
      if (snap && buyUsd >= equity * minLegWeight) {
        runtime.botState.seq += 1;
        runtime.botState.pacerIndex += 1;
        saveBotState(statePath, runtime.botState);
        const res = await submitTaggedStockOrder({
          baseUrl,
          apiKey,
          commit8,
          seq: runtime.botState.seq,
          symbol: pickSym,
          side: 'buy',
          notionalUsd: buyUsd,
          fetchImpl,
        });
        ordersPlaced += 1;
        runtime.botState.lastFillAtMs = clock.serverNowMs;
        runtime.botState.lastPacerAtMs = clock.serverNowMs;
        runtime.botState.positionsMeta[pickSym] = {
          entryPrice: snap.price,
          peakPrice: snap.price,
        };
        saveBotState(statePath, runtime.botState);
        console.log(
          `[${new Date().toISOString()}] PACER-BUY ${pickSym} $${buyUsd.toFixed(2)} fills=${totalObservedFills + 1}/${targetMinFills} tag=${res.clientOrderId}`,
        );
      }
    }
  }

  saveBotState(statePath, runtime.botState);
  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(
    `[${new Date(clock.serverNowMs).toISOString()}] cycle ok equity=$${equity.toFixed(2)} gross=${((currentGrossUsd / equity) * 100).toFixed(1)}% exAnteVol=${(plan.expectedPortfolioVol * 100).toFixed(3)}% fills=${fillStats.stockFillCount + ordersPlaced} ordersPlaced=${ordersPlaced} rss=${rssMb}MiB`,
  );

  return {
    status: 'ok',
    equity,
    grossExposure: currentGrossUsd / equity,
    expectedPortfolioVol: plan.expectedPortfolioVol,
    ordersPlaced,
    totalFills: fillStats.stockFillCount + ordersPlaced,
  };
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requireEnv(['CT_API_KEY']);
  const commit8 = requireEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters of the submitted commit SHA');
  }

  const symbols = resolveTradeUniverse(process.env.TRADE_SYMBOLS);
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC ?? '150'));
  const minLegWeight = Math.max(0.02, Math.min(0.04, Number(process.env.MIN_LEG_WEIGHT ?? '0.022')));
  const maxLegWeight = Math.max(minLegWeight, Math.min(0.05, Number(process.env.MAX_LEG_WEIGHT ?? '0.048')));
  const maxGrossExposure = Math.max(minLegWeight * 2, Math.min(0.20, Number(process.env.MAX_GROSS_EXPOSURE ?? '0.19')));
  const targetMinFills = Math.max(12, Number(process.env.TARGET_MIN_FILLS ?? '15'));
  const pacerIntervalMs = Math.max(60_000, Number(process.env.PACER_INTERVAL_SEC ?? '480') * 1000);
  const rebalanceBandFrac = Math.max(0.006, Number(process.env.REBALANCE_BAND_FRAC ?? '0.012'));
  const statePath = resolve(process.env.BOT_STATE_PATH?.trim() || '../.run/bot-state.json');
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices(process.env.REFERENCE_PRICES);
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const runOnce = process.env.ONCE === '1';

  const runtime = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    minLegWeight,
    maxLegWeight,
    maxGrossExposure,
    targetMinFills,
    pacerIntervalMs,
    rebalanceBandFrac,
    statePath,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    historyMap: new Map(),
    botState: loadBotState(statePath, commit8),
  };

  console.log(
    `[helios-bot] starting live MPPM(gamma=10) US equities desk (commit8=${commit8}, symbols=${symbols.join(',')}, leg=[${(minLegWeight * 100).toFixed(1)}%,${(maxLegWeight * 100).toFixed(1)}%], maxGross=${(maxGrossExposure * 100).toFixed(1)}%, targetMinFills=${targetMinFills})`,
  );

  let running = true;
  const stopHandler = (sig) => {
    console.log(`[helios-bot] received ${sig}; saving state and shutting down cleanly`);
    saveBotState(statePath, runtime.botState);
    running = false;
  };
  process.on('SIGINT', () => stopHandler('SIGINT'));
  process.on('SIGTERM', () => stopHandler('SIGTERM'));

  while (running) {
    try {
      await runStrategyCycle(runtime);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce || !running) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[helios-bot] fatal: ${err.message}`);
    process.exit(1);
  });
}
