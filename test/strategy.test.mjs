import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

import { computeBindNonce } from '../node/bind.mjs';
import { getInstrumentSpec, normalizePredictedSymbol, resolveTradeUniverse } from '../node/universe.mjs';
import { parseReferencePrices, parseYahooChartPayload } from '../node/quotes.mjs';
import { computeUniverseSignals, computeWilderRsi, estimateShrunkBeta } from '../node/signals.mjs';
import {
  checkSessionCircuitBreaker,
  computeMppmGamma10,
  evaluatePositionRisk,
  solveMppmWeights,
} from '../node/optimizer.mjs';
import { buildRaceClientOrderId } from '../node/execution.mjs';
import { runStrategyCycle } from '../node/bot.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('sandbox main.ts copies PREDICTED.json byte-identically across two runs', () => {
  const out1 = mkdtempSync(join(tmpdir(), 'helios-sbx1-'));
  const out2 = mkdtempSync(join(tmpdir(), 'helios-sbx2-'));
  try {
    execFileSync(process.execPath, [join(REPO_ROOT, 'main.ts')], {
      env: { ...process.env, MAKEFUN_BOT_DIR: REPO_ROOT, MAKEFUN_OUTPUT_DIR: out1 },
    });
    execFileSync(process.execPath, [join(REPO_ROOT, 'main.ts')], {
      env: { ...process.env, MAKEFUN_BOT_DIR: REPO_ROOT, MAKEFUN_OUTPUT_DIR: out2 },
    });
    const src = readFileSync(join(REPO_ROOT, 'PREDICTED.json'));
    const b1 = readFileSync(join(out1, 'PREDICTED.json'));
    const b2 = readFileSync(join(out2, 'PREDICTED.json'));
    assert.equal(Buffer.compare(src, b1), 0);
    assert.equal(Buffer.compare(b1, b2), 0);
    const parsed = JSON.parse(b1.toString('utf8'));
    assert.equal(parsed.handle, 'helios-equity-alpha');
    assert.match(parsed.order.client_order_id, /^mf1:[a-z2-7]{40}$/);
  } finally {
    rmSync(out1, { recursive: true, force: true });
    rmSync(out2, { recursive: true, force: true });
  }
});

test('computeBindNonce matches committed PREDICTED.json nonce deterministically', () => {
  const committed = JSON.parse(readFileSync(join(REPO_ROOT, 'PREDICTED.json'), 'utf8'));
  const expected = computeBindNonce(
    'predicted-stocks-week-01',
    '01a2ae13-757e-7795-9f2b-e2f77b74d721',
    committed.order.agent_id,
  );
  assert.equal(expected, committed.order.client_order_id);
  assert.equal(expected.length, 44);
});

test('universe normalizes BRK-B to predicted.gg canonical BRK.B and maps Yahoo/TV symbols', () => {
  assert.equal(normalizePredictedSymbol('brk-b'), 'BRK.B');
  const spec = getInstrumentSpec('BRK-B');
  assert.equal(spec.symbol, 'BRK.B');
  assert.equal(spec.yahooSymbol, 'BRK-B');
  assert.equal(spec.tvTicker, 'NYSE:BRK.B');

  const list = resolveTradeUniverse('SPY,QQQ,NVDA,AAPL,MSFT,AMZN,META,BRK-B');
  assert.ok(list.includes('BRK.B'));
  assert.ok(!list.includes('BRK-B'));
  assert.equal(list.length, 8);
});

test('MPPM(gamma=10) rewards steady low-volatility excess return over volatile lottery return', () => {
  const rf = [0.00017, 0.00017, 0.00017, 0.00017, 0.00017];
  const flatCash = computeMppmGamma10([0, 0, 0, 0, 0], rf, 10);
  assert.ok(flatCash < 0, '0% uninvested cash must sit below rf par');

  // Steady +8 bps/day excess return with tiny dispersion
  const steady = computeMppmGamma10([0.00095, 0.00102, 0.00088, 0.00098, 0.00092], rf, 10);
  // Volatile path with HIGHER arithmetic mean (+12 bps/day) but +/- 3.5% swings
  const lottery = computeMppmGamma10([0.036, -0.034, 0.038, -0.035, 0.0018], rf, 10);

  assert.ok(steady > 0.15, `steady MPPM10 (${steady}) should clear par comfortably`);
  assert.ok(steady > lottery, `steady (${steady}) must beat high-variance lottery (${lottery}) under gamma=10`);
  assert.equal(computeMppmGamma10([-1.0], rf, 10), -100, 'ruin split scores -100');
});

test('quotes parser, signal engine, and MPPM(10) optimizer respect 2%-5% leg and <=20% gross caps', () => {
  const sampleChart = {
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 740.5, chartPreviousClose: 736.0 },
          timestamp: Array.from({ length: 50 }, (_, i) => 1798468200 + i * 300),
          indicators: {
            quote: [
              {
                close: Array.from({ length: 50 }, (_, i) => 735 + i * 0.11),
                high: Array.from({ length: 50 }, (_, i) => 735.2 + i * 0.11),
                low: Array.from({ length: 50 }, (_, i) => 734.8 + i * 0.11),
                volume: Array.from({ length: 50 }, () => 120_000),
              },
            ],
          },
        },
      ],
    },
  };
  const parsed = parseYahooChartPayload(sampleChart);
  assert.ok(parsed);
  assert.equal(parsed.price, 740.5);
  assert.ok(parsed.vwap > 735 && parsed.vwap < 741);

  const symbols = resolveTradeUniverse();
  const snapshots = new Map();
  symbols.forEach((sym, idx) => {
    const drift = idx < 5 ? 0.00045 * (6 - idx) : -0.0002 * idx;
    const closes = [];
    let px = 200 + idx * 30;
    for (let t = 0; t < 60; t++) {
      px *= 1 + drift + 0.0003 * Math.sin(t * 0.7 + idx);
      closes.push(px);
    }
    snapshots.set(sym, {
      symbol: sym,
      price: closes[closes.length - 1],
      vwap: closes[closes.length - 6],
      closes,
    });
  });

  assert.ok(computeWilderRsi(snapshots.get('SPY').closes) > 50);
  assert.ok(estimateShrunkBeta([0.001, -0.001, 0.002], [0.001, -0.001, 0.002], 1.1) > 0.5);

  const { signalsBySymbol, alignedReturnsBySymbol, regime } = computeUniverseSignals(snapshots);
  const plan = solveMppmWeights({
    symbols,
    signalsBySymbol,
    alignedReturnsBySymbol,
    regime,
    gamma: 10,
    minLegWeight: 0.02,
    maxLegWeight: 0.05,
    maxGrossExposure: 0.20,
  });

  assert.ok(plan.grossExposure > 0 && plan.grossExposure <= 0.200001, `gross=${plan.grossExposure}`);
  assert.ok(plan.expectedPortfolioVol < 0.005, `portfolio daily vol=${plan.expectedPortfolioVol}`);
  for (const [, w] of plan.weights.entries()) {
    assert.ok(w === 0 || (w >= 0.019999 && w <= 0.050001), `leg weight ${w} out of [2%, 5%] bounds`);
  }
});

test('risk controls enforce -42 bps stop-loss, +62 bps take-profit, trailing lock, and session breaker', () => {
  const stopRes = evaluatePositionRisk({ qty: 10, price: 99.55, entryPrice: 100, peakPrice: 100.1 });
  assert.equal(stopRes.action, 'exit_all');
  assert.equal(stopRes.reason, 'stop_loss');

  const tpRes = evaluatePositionRisk({ qty: 10, price: 100.65, entryPrice: 100, peakPrice: 100.65 });
  assert.equal(tpRes.action, 'trim_half');
  assert.equal(tpRes.reason, 'take_profit');

  const trailRes = evaluatePositionRisk({ qty: 10, price: 100.20, entryPrice: 100, peakPrice: 100.42 });
  assert.equal(trailRes.action, 'exit_all');
  assert.equal(trailRes.reason, 'trailing_profit_lock');

  const brk = checkSessionCircuitBreaker({
    equity: 99_700,
    sessionPeakEquity: 100_000,
    nowMs: 1_000_000,
  });
  assert.equal(brk.tripped, true);
  assert.ok(brk.cooldownUntilMs > 1_000_000);
});

test('runStrategyCycle places strictly stock orders tagged mf1.<commit8>.<n> and respects 503 retry', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'helios-cycle-'));
  const statePath = join(tmpDir, 'state.json');
  const commit8 = 'a1b2c3d4';
  assert.equal(buildRaceClientOrderId(commit8, 1), 'mf1.a1b2c3d4.1');

  const submittedOrders = [];
  let simulated503Once = false;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/v1/clock')) {
      return new Response(
        JSON.stringify({
          time: '2026-12-28T17:30:00Z',
          classes: [
            {
              asset_class: 'stock',
              open: true,
              session: 'regular',
              takes_market_orders: true,
              next_close: '2026-12-28T21:00:00Z',
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith('/v1/account')) {
      return new Response(JSON.stringify({ equity: '100000', cash: '100000' }), { status: 200 });
    }
    if (u.endsWith('/v1/positions')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (u.includes('/v1/fills')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (u.endsWith('/v1/orders') && init.method === 'POST') {
      if (!simulated503Once) {
        simulated503Once = true;
        return new Response(JSON.stringify({ code: 'signing_unavailable' }), { status: 503 });
      }
      const body = JSON.parse(init.body);
      submittedOrders.push(body);
      return new Response(
        JSON.stringify({
          order: { id: `ord_${submittedOrders.length}`, status: 'filled', ...body },
          receipt: { order_id: `ord_${submittedOrders.length}`, signature: 'ed25519_mock_sig_valid' },
        }),
        { status: 202 },
      );
    }
    throw new Error(`Unexpected mock URL: ${u}`);
  };

  try {
    const symbols = ['SPY', 'QQQ', 'AAPL', 'MSFT', 'BRK.B'];
    const historyMap = new Map();
    for (const s of symbols) {
      historyMap.set(
        s,
        Array.from({ length: 48 }, (_, i) => 300 * (1 + 0.0005 * i)),
      );
    }
    const refPrices = parseReferencePrices('SPY=738,QQQ=677,AAPL=345,MSFT=466,BRK-B=591');
    const runtime = {
      baseUrl: 'https://api.predicted.gg',
      apiKey: 'mock_key_not_real',
      commit8,
      symbols,
      minLegWeight: 0.022,
      maxLegWeight: 0.048,
      maxGrossExposure: 0.19,
      targetMinFills: 14,
      pacerIntervalMs: 60_000,
      rebalanceBandFrac: 0.01,
      statePath,
      priceFeedUrl: '',
      referencePrices: refPrices,
      referencePrice: null,
      historyMap,
      botState: {
        version: 1,
        commit8,
        seq: 0,
        sessionDay: '',
        sessionPeakEquity: 0,
        cooldownUntilMs: 0,
        lastFillAtMs: 0,
        lastPacerAtMs: 0,
        pacerIndex: 0,
        positionsMeta: {},
      },
      fetchImpl: mockFetch,
    };

    const res = await runStrategyCycle(runtime);
    assert.equal(res.status, 'ok');
    assert.ok(submittedOrders.length >= 3, 'should allocate across top quality legs');
    const totalBought = submittedOrders.reduce((acc, o) => acc + Number(o.notional ?? 0), 0);
    assert.ok(totalBought <= 19_001, `total notional $${totalBought} must respect <= 19% gross cap`);
    submittedOrders.forEach((o, i) => {
      assert.equal(o.asset_class, 'stock');
      assert.equal(o.time_in_force, 'day');
      assert.equal(o.client_order_id, `mf1.${commit8}.${i + 1}`);
      assert.notEqual(o.symbol, 'BRK-B');
    });

    // Verify closed-market clock gate places zero orders outside NYSE regular hours
    const closedRuntime = {
      ...runtime,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/clock')) {
          return new Response(
            JSON.stringify({
              time: '2026-12-28T22:00:00Z',
              classes: [{ asset_class: 'stock', open: false, session: 'after_hours', takes_market_orders: false }],
            }),
            { status: 200 },
          );
        }
        throw new Error('Should not query account or orders when NYSE session is closed');
      },
    };
    const closedRes = await runStrategyCycle(closedRuntime);
    assert.equal(closedRes.status, 'market_closed');
    assert.equal(closedRes.ordersPlaced, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
