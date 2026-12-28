// Deterministic bind-by-receipt CLI for predicted-stocks-week-01 (Node 22+, zero dependencies).
// Places one far-below-touch resting BTC-USD limit buy ($1, qty 0.0001, tif gtc) carrying
// mf1:<40-char lowercase RFC 4648 base32> so bind succeeds 24/7 while out_of_class_fills stays 0.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const RFC4648_LOWER = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeBase32LowerUnpadded(buf) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of buf) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += RFC4648_LOWER[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += RFC4648_LOWER[(acc << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(competitionSlug, makefunAccountId, predictedAgentId) {
  const canonical = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${predictedAgentId}`;
  const digest = createHash('sha256').update(canonical, 'utf8').digest();
  return `mf1:${encodeBase32LowerUnpadded(digest).slice(0, 40)}`;
}

function requireEnv(keys) {
  for (const k of keys) {
    const v = process.env[k]?.trim();
    if (v) return v;
  }
  throw new Error(`Missing required environment variable (${keys.join(' | ')})`);
}

async function runBind() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requireEnv(['CT_API_KEY']);
  const accountId = requireEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requireEnv(['PREDICTED_AGENT_ID']);
  const handle = requireEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const clientOrderId = computeBindNonce(slug, accountId, agentId);
  const body = {
    client_order_id: clientOrderId,
    symbol: process.env.BIND_SYMBOL?.trim() || 'BTC-USD',
    asset_class: process.env.BIND_ASSET_CLASS?.trim() || 'crypto',
    side: 'buy',
    type: 'limit',
    qty: process.env.BIND_QTY?.trim() || '0.0001',
    limit_price: process.env.BIND_LIMIT_PRICE?.trim() || '1',
    time_in_force: process.env.BIND_TIME_IN_FORCE?.trim() || 'gtc',
  };

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST /v1/orders failed (${res.status}): ${text.slice(0, 320)}`);
  }
  const parsed = JSON.parse(text);
  if (!parsed?.order || !parsed?.receipt?.signature) {
    throw new Error('Bind response missing order or signed receipt');
  }

  const receiptDoc = {
    handle,
    order: parsed.order,
    receipt: parsed.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(receiptDoc, null, 2)}\n`, 'utf8');
  console.log(`[helios-bind] wrote PREDICTED.json for @${handle} (${clientOrderId}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBind().catch((err) => {
    console.error(`[helios-bind] error: ${err.message}`);
    process.exit(1);
  });
}
