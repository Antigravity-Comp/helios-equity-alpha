// Crash-safe atomic local state persistence for Helios Equity Alpha (stdlib only).
// Persists monotonic mf1.<commit8>.<seq> counter, per-symbol entry/peak prices,
// session equity high-water mark, and fill-pacer timestamps outside git (.run/bot-state.json).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export function createDefaultBotState(commit8) {
  return {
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
  };
}

export function loadBotState(statePath, commit8) {
  const fallback = createDefaultBotState(commit8);
  if (!statePath || !existsSync(statePath)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return fallback;
    const prevSeq = Number.isInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
    // If commit8 changed across a new deployment, reset per-commit seq to 0 cleanly
    const sameCommit = String(raw.commit8 ?? '').toLowerCase() === commit8.toLowerCase();
    return {
      version: 1,
      commit8,
      seq: sameCommit ? prevSeq : 0,
      sessionDay: typeof raw.sessionDay === 'string' ? raw.sessionDay : '',
      sessionPeakEquity: Number.isFinite(raw.sessionPeakEquity) ? raw.sessionPeakEquity : 0,
      cooldownUntilMs: Number.isFinite(raw.cooldownUntilMs) ? raw.cooldownUntilMs : 0,
      lastFillAtMs: Number.isFinite(raw.lastFillAtMs) ? raw.lastFillAtMs : 0,
      lastPacerAtMs: Number.isFinite(raw.lastPacerAtMs) ? raw.lastPacerAtMs : 0,
      pacerIndex: Number.isInteger(raw.pacerIndex) && raw.pacerIndex >= 0 ? raw.pacerIndex : 0,
      positionsMeta: raw.positionsMeta && typeof raw.positionsMeta === 'object' ? raw.positionsMeta : {},
    };
  } catch {
    return fallback;
  }
}

export function saveBotState(statePath, stateObj) {
  if (!statePath) return;
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(stateObj, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, statePath);
}
