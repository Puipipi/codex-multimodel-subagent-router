import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { childBudgetPath, reserveChildBudget } from '../scripts/native-child-budget.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'native-child-budget-'));
try {
  const options = { parentThreadId: 'parent-A', budget: 2, stateDir: root };
  const disabled = await reserveChildBudget({...options, budget: null, toolUseId: 'disabled'});
  assert.equal(disabled.disabled, true, 'unset budget is a no-op');
  await assert.rejects(() => readFile(childBudgetPath('parent-A', root)), {code: 'ENOENT'}, 'disabled budget performs no writes');

  const callIds = Array.from({length: 12}, (_, i) => `call-${i}`);
  const concurrent = await Promise.all(callIds.map(toolUseId =>
    reserveChildBudget({...options, toolUseId})));
  assert.equal(concurrent.filter(result => result.allowed && !result.duplicate).length, 2, 'atomic race admits exactly the configured number');
  assert.equal(concurrent.filter(result => result.exhausted).length, 10, 'remaining racing calls are rejected');

  const admittedId = callIds[concurrent.findIndex(result => result.allowed)];
  const repeat = await reserveChildBudget({...options, toolUseId: admittedId});
  assert.equal(repeat.allowed, true, 'duplicate host tool use remains idempotently admitted');
  assert.equal(repeat.duplicate, true, 'duplicate host tool use is recognized');
  assert.equal(repeat.count, 2, 'duplicate does not increment cumulative count');
  const rejected = await reserveChildBudget({...options, toolUseId: 'after-cap'});
  assert.equal(rejected.allowed, false, 'fresh request after cap is rejected');
  assert.equal(rejected.count, 2, 'rejection does not increment count');

  const otherParent = await reserveChildBudget({parentThreadId: 'parent-B', toolUseId: 'call-0', budget: 1, stateDir: root});
  assert.equal(otherParent.allowed, true, 'each parent has an independent counter');
  const reopened = await reserveChildBudget({...options, toolUseId: 'after-reopen'});
  assert.equal(reopened.exhausted, true, 'counter persists across module/process reopen');

  const zero = await reserveChildBudget({parentThreadId: 'parent-zero', toolUseId: 'zero-call', budget: 0, stateDir: root});
  assert.equal(zero.exhausted, true, 'zero budget rejects the first fresh request');

  const corruptPath = childBudgetPath('parent-corrupt', root);
  await import('node:fs/promises').then(({mkdir, writeFile}) => mkdir(path.dirname(corruptPath), {recursive: true})
    .then(() => writeFile(corruptPath, '{broken', 'utf8')));
  await assert.rejects(() => reserveChildBudget({parentThreadId: 'parent-corrupt', toolUseId: 'call', budget: 1, stateDir: root}), /JSON|Unexpected/, 'corrupt ledger fails closed');

  console.log('PASS native child budget assertions: 13');
} finally {
  await rm(root, {recursive: true, force: true});
}
