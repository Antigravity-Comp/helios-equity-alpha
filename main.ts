// Offline deterministic sandbox entrypoint for predicted-stocks-week-01 (Node 22, zero dependencies).
// Validates the committed bind-by-receipt payload at /bot/PREDICTED.json and writes a byte-identical
// copy to /output/PREDICTED.json with no network calls and env_secrets: false.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface BindReceiptFile {
  handle?: unknown;
  order?: {
    id?: unknown;
    client_order_id?: unknown;
    agent_id?: unknown;
  };
  receipt?: {
    agent_id?: unknown;
    order_id?: unknown;
    client_order_id?: unknown;
    signature?: unknown;
  };
}

const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const MAX_BIND_BYTES = 16_384;

export function stageBindReceipt(botDir: string, outputDir: string): void {
  const srcPath = join(botDir, 'PREDICTED.json');
  const dstPath = join(outputDir, 'PREDICTED.json');

  const rawBytes = readFileSync(srcPath);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json size ${rawBytes.byteLength} violates [1, ${MAX_BIND_BYTES}] byte guardrail`);
  }

  const parsed = JSON.parse(rawBytes.toString('utf8')) as BindReceiptFile;
  if (typeof parsed.handle !== 'string' || parsed.handle.trim().length === 0) {
    throw new Error('PREDICTED.json missing required agent handle');
  }
  const nonce = parsed.order?.client_order_id;
  if (typeof nonce !== 'string' || !BIND_NONCE_RE.test(nonce)) {
    throw new Error('PREDICTED.json order.client_order_id does not match ^mf1:[a-z2-7]{40}$');
  }
  if (parsed.receipt?.client_order_id !== nonce) {
    throw new Error('PREDICTED.json receipt.client_order_id mismatch');
  }
  if (typeof parsed.order?.id !== 'string' || !parsed.order.id.startsWith('ord_')) {
    throw new Error('PREDICTED.json missing canonical order.id (ord_...)');
  }
  if (parsed.receipt?.order_id !== parsed.order.id) {
    throw new Error('PREDICTED.json receipt.order_id does not match order.id');
  }
  if (typeof parsed.receipt?.signature !== 'string' || parsed.receipt.signature.length < 16) {
    throw new Error('PREDICTED.json missing valid receipt.signature');
  }

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(dstPath, rawBytes);
}

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

try {
  stageBindReceipt(botDir, outputDir);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[helios-sandbox] failed to stage PREDICTED.json: ${message}`);
  process.exit(1);
}
