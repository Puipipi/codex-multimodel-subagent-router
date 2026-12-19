import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hashThread, resolveStateDir, withFileLock, writeJsonAtomic } from './plugin-state.mjs';

function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function childBudgetPath(parentThreadId, stateDir) {
  return path.join(resolveStateDir(stateDir), 'child-budgets', `${hashThread(parentThreadId)}.json`);
}

async function readLedger(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.admitted) || !value.admitted.every(id => /^[a-f0-9]{64}$/.test(id))) {
      throw new Error('child budget ledger is malformed');
    }
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, admitted: [] };
    throw error;
  }
}

/**
 * Reserve one cumulative fresh-child admission for a parent chat. Reservations
 * are never released: the setting caps creations, not simultaneous activity.
 * Only a hash of the host tool_use_id is retained for retry idempotency.
 */
export async function reserveChildBudget({ parentThreadId, toolUseId, budget, stateDir } = {}) {
  if (budget === null || budget === undefined) return { allowed: true, disabled: true, count: null };
  if (!Number.isInteger(budget) || budget < 0 || budget > 1000) throw new Error('invalid newChildBudget');
  if (typeof parentThreadId !== 'string' || !parentThreadId.trim()) throw new Error('parentThreadId is required');
  if (typeof toolUseId !== 'string' || !toolUseId.trim()) throw new Error('toolUseId is required');
  const file = childBudgetPath(parentThreadId.trim(), stateDir);
  const lock = `${file}.lock`;
  return withFileLock(lock, async () => {
    const ledger = await readLedger(file);
    const request = digest(toolUseId.trim());
    if (ledger.admitted.includes(request)) return { allowed: true, duplicate: true, count: ledger.admitted.length, budget };
    if (ledger.admitted.length >= budget) return { allowed: false, exhausted: true, count: ledger.admitted.length, budget };
    const admitted = [...ledger.admitted, request];
    await writeJsonAtomic(file, { version: 1, admitted, updated_at: new Date().toISOString() });
    return { allowed: true, duplicate: false, count: admitted.length, budget };
  }, { timeoutMs: 1500 });
}
