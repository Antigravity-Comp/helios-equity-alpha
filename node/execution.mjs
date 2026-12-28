// Venue execution & hard-gate compliance layer for predicted.gg US equities (stdlib only).
// Enforces:
//   1. Asset class purity: every live race order strictly carries asset_class = "stock" and tif = "day"
//   2. Repo-to-tape attribution: every order carries client_order_id = "mf1.<commit8>.<seq>"
//   3. Idempotent retry on transient 503 / network glitches using identical client_order_id + body
//   4. NYSE session clock verification via GET /v1/clock to prevent 422 session_closed errors

export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const ORDER_TAG_RE = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;
export const STOCK_ASSET_CLASS = 'stock';
export const STOCK_TIME_IN_FORCE = 'day';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildRaceClientOrderId(commit8, seq) {
  const norm = String(commit8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(norm)) {
    throw new Error(`Invalid RACE_COMMIT8 "${commit8}": expected 8 lowercase hex chars`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`Invalid order sequence number ${seq}: expected positive integer`);
  }
  const tag = `mf1.${norm}.${seq}`;
  if (!ORDER_TAG_RE.test(tag)) {
    throw new Error(`Constructed order tag ${tag} failed pattern check`);
  }
  return tag;
}

export async function predictedApiJson(baseUrl, apiKey, path, init = {}, fetchImpl = fetch) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = `${cleanBase}${path}`;
  const maxAttempts = init.idempotentRetry ? 3 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const headers = {
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      };
      const res = await fetchImpl(url, {
        method: init.method ?? 'GET',
        body: init.body,
        headers,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (res.status === 503 && attempt < maxAttempts) {
        const retryAfterSec = Number(res.headers?.get?.('retry-after') ?? 1);
        await sleep(Math.min(3000, Math.max(600, retryAfterSec * 800)));
        continue;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 320)}`);
        err.status = res.status;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    } catch (err) {
      if (attempt < maxAttempts && (err.name === 'AbortError' || !err.status || err.status >= 500)) {
        await sleep(750 * attempt);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Exhausted retries for ${path}`);
}

/** Query GET /v1/clock and return NYSE regular session state + minutes remaining before close. */
export async function fetchStockSessionClock(baseUrl, apiKey, fetchImpl = fetch) {
  const clock = await predictedApiJson(baseUrl, apiKey, '/v1/clock', {}, fetchImpl);
  const serverNowMs = clock.time ? Date.parse(clock.time) : Date.now();
  const stockClass = (clock.classes ?? []).find((c) => c.asset_class === STOCK_ASSET_CLASS);
  if (!stockClass) {
    return {
      isOpen: false,
      session: 'unknown',
      takesMarketOrders: false,
      minutesToClose: null,
      serverNowMs,
      dayKey: new Date(serverNowMs).toISOString().slice(0, 10),
    };
  }
  const nextCloseMs = stockClass.next_close ? Date.parse(stockClass.next_close) : null;
  const minutesToClose = nextCloseMs && Number.isFinite(nextCloseMs)
    ? Math.max(0, (nextCloseMs - serverNowMs) / 60_000)
    : null;
  const isRegularOpen = Boolean(stockClass.open) && stockClass.session === 'regular' && stockClass.takes_market_orders !== false;
  return {
    isOpen: isRegularOpen,
    session: stockClass.session ?? 'closed',
    takesMarketOrders: Boolean(stockClass.takes_market_orders),
    minutesToClose,
    serverNowMs,
    dayKey: new Date(serverNowMs).toISOString().slice(0, 10),
  };
}

/** Read current stock fills count on predicted.gg so the fill pacer knows exact live window_fills. */
export async function fetchStockFillStats(baseUrl, apiKey, commit8, fetchImpl = fetch) {
  try {
    const fillsDoc = await predictedApiJson(baseUrl, apiKey, '/v1/fills?limit=100', {}, fetchImpl);
    const items = Array.isArray(fillsDoc?.items) ? fillsDoc.items : [];
    const stockFills = items.filter((f) => f.asset_class === STOCK_ASSET_CLASS);
    let maxObservedSeq = 0;
    const prefix = `mf1.${commit8.toLowerCase()}.`;
    for (const f of items) {
      const cid = String(f.client_order_id ?? '');
      if (cid.startsWith(prefix)) {
        const tail = Number(cid.slice(prefix.length));
        if (Number.isInteger(tail) && tail > maxObservedSeq) maxObservedSeq = tail;
      }
    }
    return { stockFillCount: stockFills.length, maxObservedSeq };
  } catch {
    return { stockFillCount: 0, maxObservedSeq: 0 };
  }
}

/**
 * Submit a single guarded stock market order to predicted.gg.
 * Hard-fails locally before network I/O if asset_class !== "stock" or tag format is invalid.
 */
export async function submitTaggedStockOrder({
  baseUrl,
  apiKey,
  commit8,
  seq,
  symbol,
  side,
  notionalUsd = null,
  qty = null,
  fetchImpl = fetch,
}) {
  const clientOrderId = buildRaceClientOrderId(commit8, seq);
  if (side !== 'buy' && side !== 'sell') {
    throw new Error(`Invalid order side "${side}"`);
  }
  const cleanSym = String(symbol ?? '').trim().toUpperCase();
  if (!cleanSym || cleanSym.includes('-USD') || cleanSym.includes('PERP')) {
    throw new Error(`Refusing non-stock symbol "${cleanSym}" in stock strategy`);
  }

  const orderRequest = {
    client_order_id: clientOrderId,
    symbol: cleanSym,
    asset_class: STOCK_ASSET_CLASS,
    side,
    type: 'market',
    time_in_force: STOCK_TIME_IN_FORCE,
  };

  if (notionalUsd !== null) {
    const n = Number(notionalUsd);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error(`Order notional $${notionalUsd} below $1 minimum`);
    }
    orderRequest.notional = n.toFixed(2);
  } else if (qty !== null) {
    const qStr = typeof qty === 'string' ? qty : Number(qty).toFixed(6).replace(/\.?0+$/, '');
    if (!qStr || !(Number(qStr) > 0)) {
      throw new Error(`Invalid order qty "${qty}"`);
    }
    orderRequest.qty = qStr;
  } else {
    throw new Error('Exactly one of notionalUsd or qty must be provided');
  }

  // Final immutable purity guard
  if (orderRequest.asset_class !== 'stock' || !ORDER_TAG_RE.test(orderRequest.client_order_id)) {
    throw new Error('Purity guard tripped on outgoing order');
  }

  const accepted = await predictedApiJson(
    baseUrl,
    apiKey,
    '/v1/orders',
    {
      method: 'POST',
      body: JSON.stringify(orderRequest),
      idempotentRetry: true,
    },
    fetchImpl,
  );

  return {
    clientOrderId,
    orderRequest,
    order: accepted.order ?? null,
    receipt: accepted.receipt ?? null,
  };
}
