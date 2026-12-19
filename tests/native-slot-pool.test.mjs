import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  canonicalSlotTaskName,
  formatPoolSummaryForHook,
  inferSlot,
  inspectSlotPool,
  inspectWorkstreamRoster,
  normalizePathForMatch,
  resolveSlotAllocation,
} from '../scripts/native-slot-pool.mjs';
import { NativeTasks } from '../scripts/native-state.mjs';
import { decideRoute } from '../scripts/route.mjs';
import { handleHook, isSpawnAgentTool } from '../scripts/route-hook.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(path.join(os.tmpdir(), 'slot-pool-test-'));

// Strictly isolate every host env var so the test never reads or locks real user state.
const priorEnv = {
  CODEX_HOME: process.env.CODEX_HOME,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  SOL_LUNA_PLUGIN_STATE: process.env.SOL_LUNA_PLUGIN_STATE,
  SOL_LUNA_NATIVE_INSTALL_JOURNAL: process.env.SOL_LUNA_NATIVE_INSTALL_JOURNAL,
};
process.env.CODEX_HOME = path.join(root, 'isolated-codex-home');
process.env.LOCALAPPDATA = path.join(root, 'isolated-local');
process.env.SOL_LUNA_PLUGIN_STATE = path.join(root, 'isolated-plugin-state');
delete process.env.SOL_LUNA_NATIVE_INSTALL_JOURNAL;
mkdirSync(process.env.CODEX_HOME, { recursive: true });
writeFileSync(
  path.join(process.env.CODEX_HOME, 'models_cache.json'),
  JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna', supported_reasoning_levels: ['low', 'medium', 'high'] },
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'] },
    ],
  }),
  'utf8',
);

const restoreEnv = () => {
  for (const [k, v] of Object.entries(priorEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

let checks = 0;
const equal = (a, b, msg) => { assert.equal(a, b, msg); checks += 1; };
const ok = (v, msg) => { assert.ok(v, msg); checks += 1; };

try {
  const wsA = path.join(root, 'workspace-a');
  const wsB = path.join(root, 'workspace-b');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });

  // 1. Canonical task_name naming & slot inference
  equal(canonicalSlotTaskName('worker', 'gpt-6-luna'), 'pool_worker_gpt_6_luna', 'worker slot name is lowercase snake_case');
  equal(canonicalSlotTaskName('explorer', 'gpt-6.2-sol'), 'pool_explorer_gpt_6_2_sol', 'explorer slot name normalizes dots/hyphens');
  equal(canonicalSlotTaskName('computer-use', 'gpt-6.1-terra'), 'pool_cu_gpt_6_1_terra', 'computer-use slot uses pool_cu prefix');
  equal(inferSlot({ agentRole: 'explorer', model: 'gpt-6.2-sol' }), 'explorer', 'explorer role maps to explorer slot');
  equal(inferSlot({ model: 'gpt-6.1-terra' }), 'computer-use', 'terra model maps to computer-use slot');
  equal(inferSlot({ taskName: 'workstream_ict_explorer' }), 'explorer', 'stable explorer name with omitted agent_type');
  equal(inferSlot({ taskName: 'workstream_ict_explorer', agentRole:'worker' }), 'worker', 'an explicit contradictory role cannot be disguised');
  equal(inferSlot({ taskName: 'workstream_ict_explorer', explicitSlot:'computer-use' }), 'computer-use', 'explicit slot takes priority');
  equal(isSpawnAgentTool('spawn_agent'), true, 'matches spawn_agent');
  equal(isSpawnAgentTool('collaborationspawn_agent'), true, 'matches Multi-Agent v2 flattened tool name');
  equal(isSpawnAgentTool('collaboration.spawn_agent'), true, 'matches namespaced spawn_agent');
  equal(isSpawnAgentTool('followup_task'), false, 'does not match followup_task');

  // 2. Synthetic isolated state_5.sqlite + NativeTasks
  const stateDir = path.join(root, 'plugin-state');
  const dbPath = path.join(root, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      source TEXT,
      model TEXT,
      agent_role TEXT,
      agent_path TEXT,
      tokens_used INTEGER,
      created_at INTEGER,
      updated_at INTEGER,
      archived INTEGER DEFAULT 0,
      cwd TEXT
    );
  `);

  const parentId = 'parent-pool-001';
  const nowSec = Math.floor(Date.now() / 1000);
  const insert = db.prepare(`INSERT INTO threads (id, source, model, agent_role, agent_path, tokens_used, created_at, updated_at, archived, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);
  const srcJson = JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parentId } } }, null, 2);

  // Recent SQLite-only explorer on wsA (60s ago)
  insert.run('child-exp-hot', srcJson, 'gpt-6-luna', 'explorer', '/root/workstream_old_inventory', 500000, nowSec - 120, nowSec - 60, wsA);
  // Warm worker on wsA (10m ago)
  insert.run('child-wrk-warm', srcJson, 'gpt-6-luna', 'worker', '/root/pool_worker_gpt_6_luna', 900000, nowSec - 900, nowSec - 600, wsA);
  // Historical expired row on wsA (3 hours ago) - must NOT emit fake close_agent nag
  insert.run('child-wrk-expired', srcJson, 'gpt-6-luna', 'worker', '/root/old_one_shot_fix', 200000, nowSec - 12000, nowSec - 10800, wsA);
  // Different parent must NOT leak
  insert.run('child-other-parent', JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: 'other-parent' } } }), 'gpt-6-luna', 'worker', '/root/other', 1000, nowSec - 10, nowSec - 10, wsA);
  for (const [id, source] of [['malformed', '{'], ['unrelated-field', JSON.stringify({ metadata: { parent_thread_id: parentId } })]]) {
    insert.run(id, source, 'gpt-6-luna', 'worker', '/root/other', 1000, nowSec, nowSec, wsA);
  }
  db.close();

  const tasks = new NativeTasks({ stateDir });
  await tasks.begin({
    parentThreadId: parentId,
    childThreadId: 'child-wrk-warm',
    model: 'gpt-6-luna',
    workspace: wsA,
    taskNonce: 'nonce-worker-warm-01',
    slot: 'worker',
    taskName: 'workstream_release',
  });
  await tasks.finish({ parentThreadId: parentId, childThreadId: 'child-wrk-warm', status: 'completed' });

  // 3. Inspect pool & workspace scoping
  const poolA = await inspectSlotPool({ parentThreadId: parentId, workspace: wsA, stateDir, dbPath, now: nowSec * 1000 });
  equal(poolA.total, 3, 'merges sqlite + native-tasks for parent on wsA');
  equal(poolA.reusable_count, 1, 'only the registered worker is a reuse candidate');

  const rosterOptions = { parentThreadId: parentId, workspace: wsA, stateDir, dbPath, now: nowSec * 1000 };
  const roster = await inspectWorkstreamRoster(rosterOptions);
  equal(roster.status, 'ok', 'parent and workspace produce a scoped roster');
  const listed = Object.fromEntries(roster.entries.map(entry => [entry.workstream, entry]));
  assert.deepEqual(Object.keys(listed).sort(), ['workstream_old_inventory', 'workstream_release'], 'only scoped stable workstreams are listed');
  equal(listed.workstream_release.child_thread_id, 'child-wrk-warm', 'the roster points to the original child');
  equal(listed.workstream_release.state, 'reuse_candidate', 'a completed registered binding is a candidate');
  equal(listed.workstream_release.requires_host_confirmation, true, 'a roster candidate remains subject to native confirmation');
  equal(listed.workstream_old_inventory.state, 'unknown', 'SQLite history does not prove a lifecycle state');
  equal(listed.workstream_old_inventory.recorded_status, null, 'unregistered history has no recorded run status');
  ok(!JSON.stringify(roster).includes('nonce-worker-warm-01'), 'the roster does not expose lease nonces');
  equal((await inspectWorkstreamRoster({ ...rosterOptions, workspace: wsB })).entries.length, 0, 'another workspace has no matching workstream');
  equal((await inspectWorkstreamRoster({ ...rosterOptions, parentThreadId: null })).status, 'identity_unconfirmed', 'missing parent is not an empty success');
  equal((await inspectWorkstreamRoster({ ...rosterOptions, workspace: 'relative-path' })).status, 'workspace_unconfirmed', 'relative paths cannot establish scope');

  const brokenStateDir = path.join(root, 'corrupt-roster-state');
  mkdirSync(brokenStateDir);
  writeFileSync(path.join(brokenStateDir, 'native-tasks.json'), '{');
  equal((await inspectWorkstreamRoster({ ...rosterOptions, stateDir: brokenStateDir })).status,
    'registry_unavailable', 'an unreadable router registry is distinct from an empty registry');
  equal((await resolveSlotAllocation({ ...rosterOptions, stateDir: brokenStateDir, workstream: 'workstream_release' })).reason,
    'registry_unavailable', 'an unreadable registry cannot produce a spawn recommendation');

  const poolB = await inspectSlotPool({ parentThreadId: parentId, workspace: wsB, stateDir, dbPath, now: nowSec * 1000 });
  equal(poolB.total, 0, 'workspace isolation prevents cross-workspace child leakage');

  // 4. Exact-match reuse on wsA
  const expAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsA,
    slot: 'explorer',
    workstream: 'workstream_inventory',
    executor: 'native',
    model: 'gpt-6-luna',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(expAlloc.action, 'spawn_agent', 'SQLite-only history cannot make the new workstream look occupied');
  equal(expAlloc.reuse_child_thread_id, null, 'SQLite-only history is never a follow-up target');
  const historicalMatch = await resolveSlotAllocation({
    parentThreadId: parentId, workspace: wsA, slot: 'explorer', workstream: 'workstream_old_inventory',
    executor: 'native', model: 'gpt-6.2-sol', stateDir, dbPath, now: nowSec * 1000,
  });
  equal(historicalMatch.action, 'report_existing_child_unconfirmed', 'same-key historical row requires host confirmation');
  equal(historicalMatch.reuse_child_thread_id, null, 'historical affinity does not provide an actionable child handle');

  const wrkAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsA,
    slot: 'worker',
    workstream: 'workstream_release',
    executor: 'native',
    model: 'gpt-6-luna',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(wrkAlloc.action, 'followup_task', 'allocates followup_task for warm worker on wsA');
  equal(wrkAlloc.reuse_child_thread_id, 'child-wrk-warm', 'reuses registered worker slot');
  equal(wrkAlloc.reuse_task_nonce, 'nonce-worker-warm-01', 'preserves original task_nonce');

  await tasks.begin({parentThreadId: parentId, childThreadId: 'child-wrk-unrelated-busy', model: 'gpt-6-luna',
    workspace: wsA, taskNonce: 'nonce-worker-other-01', slot: 'worker', taskName: 'workstream_other'});
  const exactReuseBeforeUnrelatedBusy = await resolveSlotAllocation({
    parentThreadId: parentId, workspace: wsA, slot: 'worker', workstream: 'workstream_release',
    executor: 'native', model: 'gpt-6-luna', stateDir, dbPath, now: nowSec * 1000,
  });
  equal(exactReuseBeforeUnrelatedBusy.action, 'followup_task', 'an unrelated busy worker cannot hide an exact idle workstream match');
  equal(exactReuseBeforeUnrelatedBusy.reuse_child_thread_id, 'child-wrk-warm', 'exact workstream affinity wins over unrelated busy worker ordering');
  await tasks.finish({parentThreadId: parentId, childThreadId: 'child-wrk-unrelated-busy', status: 'completed'});

  // 5. CRITICAL INVARIANT: model mismatch on SAME workspace+slot must NOT auto-spawn a replacement or continue on old model!
  const diffModelAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsA,
    slot: 'worker',
    workstream: 'workstream_release',
    executor: 'native',
    model: 'gpt-6.2-sol',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(diffModelAlloc.action, 'report_model_switch_unavailable', 'model change on existing workstream reports no in-place switch instead of auto-spawning');
  equal(diffModelAlloc.existing_child_thread_id, 'child-wrk-warm', 'identifies existing workstream child');
  equal(diffModelAlloc.existing_model, 'gpt-6-luna', 'identifies existing child model');
  equal(diffModelAlloc.reuse_child_thread_id, null, 'refuses to continue on old model');

  // 6. A workstream's reuse scope is per-workspace, but its native task path
  // remains parent-wide and cannot be recreated in a second workspace.
  const otherWsAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsB,
    workstream: 'workstream_release',
    slot: 'worker',
    executor: 'native',
    model: 'gpt-6.2-sol',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(otherWsAlloc.action, 'report_parent_path_collision', 'same parent task_name cannot be reused as a native path in another workspace');
  equal(otherWsAlloc.recommended_task_name, 'workstream_workspace_b_worker', 'unmapped workspace uses its stable role name');

  // 7. Single-writer busy check vs parallel explorer allowance
  await tasks.begin({
    parentThreadId: parentId,
    childThreadId: 'child-wrk-warm',
    model: 'gpt-6-luna',
    workspace: wsA,
    taskNonce: 'nonce-worker-warm-01',
    slot: 'worker',
    taskName: 'workstream_release',
  });
  const busyWorkerAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsA,
    slot: 'worker',
    executor: 'native',
    model: 'gpt-6-luna',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(busyWorkerAlloc.action, 'wait_existing_child', 'busy single-writer slot returns wait_existing_child instead of concurrent spawn');
  const agedRoster = await inspectWorkstreamRoster({...rosterOptions, now: (nowSec + 7200) * 1000});
  equal(agedRoster.entries.find(entry => entry.workstream === 'workstream_release').state,
    'recorded_running', 'a cache timeout does not retire a running child');
  await tasks.finish({ parentThreadId: parentId, childThreadId: 'child-wrk-warm', status: 'completed' });

  // Busy explorer allows parallel read-only explorer spawn when no idle explorer exists
  await tasks.begin({
    parentThreadId: parentId,
    childThreadId: 'child-exp-busy',
    model: 'gpt-6-luna',
    workspace: wsB,
    taskNonce: 'nonce-exp-busy-01',
    slot: 'explorer',
    taskName: 'pool_explorer_gpt_6_luna',
  });
  const busyExplorerAlloc = await resolveSlotAllocation({
    parentThreadId: parentId,
    workspace: wsB,
    slot: 'explorer',
    workstream: 'workstream_other_explorer',
    executor: 'native',
    model: 'gpt-6-luna',
    stateDir,
    dbPath,
    now: nowSec * 1000,
  });
  equal(busyExplorerAlloc.action, 'wait_existing_child', 'a busy explorer lane is waited on for a new label');
  equal(busyExplorerAlloc.reason, 'existing_child_busy', 'records the active equivalent explorer lane');
  await tasks.finish({ parentThreadId: parentId, childThreadId: 'child-exp-busy', status: 'completed' });

  // 8. decideRoute --slot --workspace integration
  const routeRes = await decideRoute({
    slot: 'worker',
    workspace: wsA,
    workstream: 'workstream_release',
    currentModelThreadId: parentId,
    poolStateDir: stateDir,
    includeSqlite: false,
    routerSettings: {
      schemaVersion: 1,
      enabled: true,
      mode: 'fixed',
      fixedExecutor: 'native:gpt-6-luna',
      computerUseExecutor: 'inherit',
      schedule: { peak: 'luna', valley: 'deepseek' },
      profiles: {},
    },
    readNativeModels: async () => [{ value: 'gpt-6-luna', title: 'Luna', reasoningEfforts: ['medium'] }],
    at: new Date(nowSec * 1000),
  });
  equal(routeRes.slot_allocation.action, 'followup_task', 'decideRoute attaches slot_allocation when slot+workspace match');
  equal(routeRes.slot_allocation.reuse_child_thread_id, 'child-wrk-warm', 'decideRoute points to reusable worker child');

  const routeCli = path.join(repoRoot, 'scripts/route.mjs');
  const sessionEnv = {...process.env, CODEX_SESSION_ID: parentId, SOL_LUNA_PLUGIN_STATE: stateDir};
  delete sessionEnv.CODEX_THREAD_ID;
  const inspectCli = (env, args) => JSON.parse(execFileSync(process.execPath,
    [routeCli, '--json', '--workspace', wsA, ...args], {env, encoding: 'utf8', windowsHide: true}));
  const slotArgs = ['--slot', 'worker', '--workstream', 'workstream_release', '--executor', 'native:gpt-6-luna'];
  equal(inspectCli(sessionEnv, slotArgs).slot_allocation.reuse_child_thread_id, 'child-wrk-warm',
    'the slot CLI recognizes CODEX_SESSION_ID when CODEX_THREAD_ID is absent');
  equal(inspectCli(sessionEnv, ['--roster']).entries.some(entry => entry.child_thread_id === 'child-wrk-warm'), true,
    'roster and slot agree on the session-only owner');
  const privateEnv = {...sessionEnv, LOCALAPPDATA: path.join(root, 'AC', '#!sandbox.fixture')};
  delete privateEnv.SOL_LUNA_PLUGIN_STATE;
  equal(inspectCli(privateEnv, ['--roster']).status, 'registry_unavailable', 'a sandbox-private default is not a confirmed empty host registry');
  equal(inspectCli(privateEnv, slotArgs).slot_allocation.reason, 'registry_unavailable', 'a sandbox-private registry cannot recommend spawning');

  // 9. Hook summary does NOT emit bogus close_agent nag for historical completed rows
  const summaryText = await formatPoolSummaryForHook({ parentThreadId: parentId, workspace: wsA, stateDir, dbPath, now: nowSec * 1000 });
  ok(summaryText.includes('workstream_release'), 'hook summary names warm worker slot');
  ok(!summaryText.includes('workstream_old_inventory'), 'hook summary excludes recently updated historical explorer');
  ok(!summaryText.includes('close_agent'), 'hook summary does not falsely treat historical SQLite rows as unclosed live agents');

  // 10. route-hook PreToolUse guard: reuse, model mismatch, and strict mode
  const hookStateDir = path.join(root, 'hook-state');
  const overrideStateDir = path.join(root, 'override-state');
  const settings = {
    schemaVersion: 1,
    enabled: true,
    mode: 'fixed',
    fixedExecutor: 'native:gpt-6-luna',
    computerUseExecutor: 'inherit',
    schedule: { peak: 'luna', valley: 'deepseek' },
    profiles: {},
  };

  const guardSoft = await handleHook({
    input: {
      session_id: parentId,
      thread_id: parentId,
      cwd: wsA,
      hook_event_name: 'PreToolUse',
      tool_name: 'collaborationspawn_agent',
      tool_input: { task_name: 'workstream_release', agent_type: 'worker', model: 'gpt-6-luna' },
      model: 'gpt-6.2-sol',
    },
    now: new Date(nowSec * 1000),
    hookStateDir,
    overrideStateDir,
    routerSettings: settings,
    poolStateDir: stateDir,
    includeSqlite: false,
  });
  equal(guardSoft.reason, 'same_workstream_reuse_required', 'PreToolUse identifies a redundant spawn for an existing workstream');
  const previousLocal = process.env.LOCALAPPDATA;
  const previousState = process.env.SOL_LUNA_PLUGIN_STATE;
  try {
    process.env.LOCALAPPDATA = privateEnv.LOCALAPPDATA;
    delete process.env.SOL_LUNA_PLUGIN_STATE;
    const unconfirmed = await handleHook({
      input: {session_id: parentId, cwd: wsA, hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent',
        tool_input: {task_name: 'workstream_release', agent_type: 'worker', model: 'gpt-6-luna'}},
      hookStateDir, overrideStateDir, routerSettings: settings, includeSqlite: false,
    });
    equal(unconfirmed.reason, 'registry_unavailable', 'the hook explains the unavailable registry');
    equal(unconfirmed.output.hookSpecificOutput.permissionDecision, 'deny', 'an unknown host registry cannot admit a same-workstream spawn');
  } finally {
    process.env.LOCALAPPDATA = previousLocal;
    process.env.SOL_LUNA_PLUGIN_STATE = previousState;
  }
  ok(guardSoft.output.hookSpecificOutput.additionalContext.includes('followup_task'), 'steers parent to followup_task');
  equal(guardSoft.output.hookSpecificOutput.permissionDecision, 'deny', 'same-workstream duplicate spawn is denied even when the ordinary pool guard is advisory');

  const guardModelMismatch = await handleHook({
    input: {
      session_id: parentId,
      thread_id: parentId,
      cwd: wsA,
      hook_event_name: 'PreToolUse',
      tool_name: 'spawn_agent',
      tool_input: { task_name: 'workstream_release', agent_type: 'worker', model: 'gpt-6.2-sol' },
      model: 'gpt-6.2-sol',
    },
    now: new Date(nowSec * 1000),
    hookStateDir,
    overrideStateDir,
    routerSettings: settings,
    poolStateDir: stateDir,
    includeSqlite: false,
  });
  equal(guardModelMismatch.reason, 'model_mismatch_no_inplace_switch', 'PreToolUse catches model mismatch without allowing replacement spawn');
  equal(guardModelMismatch.output.hookSpecificOutput.permissionDecision, 'deny', 'model mismatch blocks replacement spawn even when the ordinary pool guard is advisory');
  ok(guardModelMismatch.output.hookSpecificOutput.permissionDecisionReason.includes('不要自动替换'), 'model mismatch keeps the explicit existing binding and blocks automatic replacement');

  await tasks.begin({parentThreadId: parentId, childThreadId: 'child-wrk-warm', model: 'gpt-6-luna',
    workspace: wsA, taskNonce: 'nonce-worker-warm-01', slot: 'worker', taskName: 'workstream_release'});
  const busyMismatch = await handleHook({
    input: {session_id: parentId, thread_id: parentId, cwd: wsA, hook_event_name: 'PreToolUse',
      tool_name: 'collaborationspawn_agent',
      tool_input: {task_name: 'workstream_release', agent_type: 'worker', model: 'gpt-6.2-sol'}, model: 'gpt-6.2-sol'},
    now: new Date(nowSec * 1000), hookStateDir, overrideStateDir, routerSettings: settings,
    poolStateDir: stateDir, includeSqlite: false,
  });
  equal(busyMismatch.reason, 'single_concurrency_slot_busy', 'actual v2 spawn alias is matched for a busy same-workstream model change');
  equal(busyMismatch.slotAllocation.same_workstream, true, 'busy decision identifies exact workstream affinity');
  equal(busyMismatch.output.hookSpecificOutput.permissionDecision, 'deny', 'busy same-workstream replacement is denied');
  ok(busyMismatch.output.hookSpecificOutput.permissionDecisionReason.includes('Codex followup_task 不支持原地换模型'), 'busy model-change denial explains the unsupported follow-up switch');
  await tasks.finish({parentThreadId: parentId, childThreadId: 'child-wrk-warm', status: 'completed'});

  const commonPool = {parentThreadId: parentId, workspace: wsA, workstream: 'workstream_release',
    stateDir, dbPath, executor: 'native', model: 'gpt-6-luna', now: nowSec * 1000};
  equal(wrkAlloc.requires_host_confirmation, true, 'parent must verify host state before following up');
  const independent = await resolveSlotAllocation({...commonPool, workstream: 'workstream_unrelated'});
  equal(independent.action, 'followup_task', 'a compatible idle chat-wide worker is reused across labels');
  equal(independent.cross_workstream_reuse, true, 'reuse records that the requested label differs');
  equal(independent.reuse_workstream, 'workstream_release', 'reuse retains the original workstream');
  equal(independent.recommended_task_name, 'workstream_release', 'a cross-label reuse recommendation retains the original workstream');
  const projectWorkspaces = {pointer: [wsA, wsB].map(normalizePathForMatch)};
  const moved = {...commonPool, projectWorkspaces, workspace: wsB, workstream: 'workstream_pointer_v100', role: 'worker'};
  const movedAllocation = await resolveSlotAllocation(moved);
  equal(movedAllocation.action, 'followup_task', 'different registered directories in the same project reuse by role');
  equal(movedAllocation.reuse_child_thread_id, independent.reuse_child_thread_id, 'a directory move preserves the original child ID');
  equal(movedAllocation.reuse_workspace, wsA, 'the original registration and writer scope stay intact');
  equal(movedAllocation.recommended_task_name, 'workstream_release', 'existing legacy paths are kept');
  equal((await resolveSlotAllocation({...moved, projectWorkspaces: {}})).action, 'spawn_agent', 'unmapped directories stay separate');
  equal((await resolveSlotAllocation({...moved, parentThreadId: 'other-parent'})).action, 'spawn_agent', 'project aliases do not cross parent chats');
  equal((await resolveSlotAllocation({...moved, parentThreadId: 'other-parent', slot: 'explorer', role: 'explorer'})).recommended_task_name,
    'workstream_pointer_explorer', 'a different responsibility gets its own stable name');
  equal((await resolveSlotAllocation({...moved, model: 'gpt-6.2-sol'})).action,
    'report_model_switch_unavailable', 'project aliases cannot launch replacement models');
  const firstProjectHook = await handleHook({
    input: {session_id: 'new-project-parent', thread_id: 'new-project-parent', cwd: wsB,
      hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent', model: 'gpt-6.2-sol',
      tool_input: {task_name: 'workstream_pointer_v100', agent_type: 'worker', model: 'gpt-6-luna'}},
    now: new Date(nowSec * 1000), hookStateDir, overrideStateDir,
    routerSettings: {...settings, projectWorkspaces}, poolStateDir: stateDir, includeSqlite: false,
  });
  equal(firstProjectHook.reason, 'stable_project_task_name_required', 'first spawn uses a stable project and role name');
  const inferredExplorerHook = () => handleHook({
    input:{session_id:'inferred-explorer',cwd:wsA,hook_event_name:'PreToolUse',tool_name:'collaborationspawn_agent',
      tool_input:{task_name:'workstream_pointer_explorer', model:'gpt-6-luna'}},
    now:new Date(nowSec*1000),hookStateDir,overrideStateDir,routerSettings:{...settings,projectWorkspaces},
    poolStateDir:stateDir,includeSqlite:false,
  });
  equal((await inferredExplorerHook()).reason,'explorer_role_required','do not create a default child with an explorer name');
  await tasks.begin({parentThreadId:'inferred-explorer',childThreadId:'child-read-only',workspace:wsB,
    taskName:'workstream_pointer_explorer',slot:'explorer',model:'gpt-6-luna',taskNonce:'read-only-stable'});
  await tasks.finish({parentThreadId:'inferred-explorer',childThreadId:'child-read-only'});
  const repeatExplorer = await inferredExplorerHook();
  equal(repeatExplorer.reason,'same_workstream_reuse_required','omitted role on duplicate points to existing explorer');
  equal(repeatExplorer.slotAllocation.reuse_child_thread_id,'child-read-only','same explorer across aliases');
  ok(!repeatExplorer.output.hookSpecificOutput.additionalContext.includes('已运行 1 轮'),'registration is not a host count');
  equal(firstProjectHook.output.hookSpecificOutput.permissionDecision, 'deny', 'a mapped project rejects first spawn with a versioned name');
  const otherRole = await resolveSlotAllocation({...commonPool, slot: 'explorer', role: 'explorer', workstream: 'workstream_other_role'});
  equal(otherRole.action, 'spawn_agent', 'a worker registration is not reused as an explorer');
  await tasks.begin({parentThreadId: 'parent-inferred-slot', childThreadId: 'child-inferred-slot', workspace: wsA,
    taskName: 'workstream_inferred_slot', taskNonce: 'nonce-inferred-slot'});
  await tasks.finish({parentThreadId: 'parent-inferred-slot', childThreadId: 'child-inferred-slot', status: 'completed'});
  const inferredSlotOnly = await resolveSlotAllocation({...commonPool, parentThreadId: 'parent-inferred-slot', workstream: 'workstream_new_inferred'});
  equal(inferredSlotOnly.action, 'spawn_agent', 'inferred default worker slot is not sufficient for cross-label reuse');
  const noKey = await resolveSlotAllocation({...commonPool, workstream: undefined});
  equal(noKey.action, 'followup_task', 'a missing label still prefers a compatible existing chat child');
  for (const workspace of [null, 'relative-path']) {
    const uncertain = await resolveSlotAllocation({...commonPool, workspace});
    equal(uncertain.action, 'no_recommendation', 'an unconfirmed cwd never chooses a child');
    equal(uncertain.reason, 'workspace_unconfirmed', 'workspace failure remains explicit');
  }
  const longTask = {parentThreadId: 'parent-long-lived', childThreadId: 'child-long-lived',
    workspace: wsA, model: 'gpt-6.1-terra', slot: 'computer-use',
    taskName: 'workstream_pointer_computer_use', taskNonce: 'nonce-long-lived'};
  for (let turn = 0; turn < 24; turn += 1) {
    await tasks.begin(longTask);
    await tasks.finish({...longTask, status: 'completed'});
  }
  const longSource = JSON.stringify({subagent: {thread_spawn: {parent_thread_id: longTask.parentThreadId}}});
  const longDb = new DatabaseSync(dbPath);
  longDb.prepare("INSERT INTO threads (id, source, model, agent_role, agent_path, tokens_used, created_at, updated_at, archived, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)")
    .run(longTask.childThreadId, longSource, longTask.model, 'computer-use',
    '/root/' + longTask.taskName, 190_000_000, nowSec, nowSec, wsA);
  longDb.close();
  const longRoute = {...commonPool, parentThreadId: longTask.parentThreadId, slot: longTask.slot,
    workspace: wsB, projectWorkspaces, model: longTask.model};
  equal(inferSlot({agentRole:'worker', taskName:'workstream_pointer_computer_use', model:'gpt-6-luna'}),
    'computer-use', 'the stable desktop name works independently of the model name');
  const oldName = await resolveSlotAllocation({...longRoute, workstream: longTask.taskName});
  equal(oldName.turn_count, 24, 'the completed runs are recorded for reporting');
  equal(oldName.action, 'followup_task', 'neither cumulative turns nor historical tokens end original Terra reuse');
  const newName = await resolveSlotAllocation({...longRoute, workstream: 'workstream_pointer_v101'});
  equal(newName.reuse_child_thread_id, longTask.childThreadId, 'many runs and a new label still route to the original child');
  const coldRoute = {...longRoute, now: nowSec * 1000 + 14 * 60 * 60 * 1000};
  const legacyDesktop = await resolveSlotAllocation({...coldRoute, includeSqlite:false, workstream:'workstream_pointer_v102'});
  equal(legacyDesktop.reuse_child_thread_id, longTask.childThreadId, 'desktop record without SQLite role metadata is still reused');
  const cold = await resolveSlotAllocation({...coldRoute, workstream: 'workstream_pointer_v102'});
  equal(cold.action, 'followup_task', 'fourteen idle hours do not block reuse');
  equal(cold.reuse_child_thread_id, longTask.childThreadId, 'cold reuse across project directories retains the original child');
  equal(cold.cache_hot, false, 'idle duration is retained for ranking');
  await tasks.finish({...longTask, status: 'context_exhausted'});
  const exhausted = await resolveSlotAllocation({...longRoute, workstream: longTask.taskName});
  equal(exhausted.reason, 'status:context_exhausted', 'an actual exhausted context still prevents reuse');
  const retiredMismatch = await resolveSlotAllocation({...longRoute, workstream: longTask.taskName, model: 'gpt-6.2-sol'});
  equal(retiredMismatch.action, 'report_model_switch_unavailable', 'a retired child still binds its workstream across model changes');
  const unknownRequestedModel = await resolveSlotAllocation({...commonPool, model: null});
  equal(unknownRequestedModel.reason, 'executor_identity_unconfirmed', 'an unknown model is not a wildcard');
  await tasks.begin({parentThreadId: parentId, childThreadId: 'child-unknown-model', workspace: wsA,
    taskName: 'workstream_unknown', slot: 'worker', taskNonce: 'nonce-worker-unknown'});
  await tasks.finish({parentThreadId: parentId, childThreadId: 'child-unknown-model', status: 'completed'});
  const unknownChildModel = await resolveSlotAllocation({...commonPool, workstream: 'workstream_unknown'});
  equal(unknownChildModel.reason, 'executor_identity_unconfirmed', 'a child with unknown model cannot be auto-reused');
  const guardedHook = (cwd, task_name, model) => handleHook({
    input: {session_id: parentId, thread_id: parentId, cwd, hook_event_name: 'PreToolUse',
      tool_name: 'spawn_agent', tool_input: {task_name, agent_type: 'worker', model}},
    now: new Date(nowSec * 1000), hookStateDir, overrideStateDir, routerSettings: settings,
    poolStateDir: stateDir, includeSqlite: false,
  });
  const missingCwdHook = await guardedHook(undefined, 'workstream_release', 'gpt-6.2-sol');
  equal(missingCwdHook.output?.hookSpecificOutput?.permissionDecision, undefined, 'strict mode never denies without cwd');
  const independentHook = await guardedHook(wsA, 'workstream_unrelated', 'gpt-6.2-sol');
  equal(independentHook.output?.hookSpecificOutput?.permissionDecision, 'deny', 'a new label cannot silently replace a different-model chat lane');
  ok(independentHook.output?.hookSpecificOutput?.permissionDecisionReason.includes('followup_task'), 'model mismatch explains the native follow-up limitation');
  const awaitingHost = await guardedHook(wsA, 'workstream_release', 'gpt-6-luna');
  equal(awaitingHost.output?.hookSpecificOutput?.permissionDecision, 'deny', 'an exact registered workstream blocks duplicate spawn while the parent separately confirms follow-up eligibility');

  // Native task paths are parent-wide even when the router's reuse key is
  // workspace/role scoped. Only the owned registry is authoritative here.
  const roleCollision = await resolveSlotAllocation({...commonPool, slot: 'explorer', role: 'explorer'});
  equal(roleCollision.action, 'report_parent_path_collision', 'a same-parent task_name cannot be recreated under another role');
  equal(roleCollision.existing_child_thread_id, 'child-wrk-warm', 'path collision identifies the authoritative native child');
  await tasks.begin({parentThreadId: parentId, childThreadId: 'child-collision-ws', model: 'gpt-6-luna',
    workspace: wsB, taskNonce: 'nonce-collision-ws', slot: 'worker', taskName: 'workstream_collision'});
  const workspaceCollision = await resolveSlotAllocation({...commonPool, workstream: 'workstream_collision'});
  equal(workspaceCollision.action, 'report_parent_path_collision', 'same-parent path collisions are detected across workspaces');
  equal(workspaceCollision.existing_workspace, wsB, 'collision result identifies the original workspace');
  await tasks.begin({parentThreadId: 'other-parent', childThreadId: 'child-other-parent-registry', model: 'gpt-6-luna',
    workspace: wsA, taskNonce: 'nonce-other-parent-registry', slot: 'worker', taskName: 'workstream_other_parent'});
  const otherParent = await resolveSlotAllocation({...commonPool, workstream: 'workstream_other_parent'});
  equal(otherParent.action, 'followup_task', 'another parent’s child does not leak; this parent reuses its own compatible worker');
  equal(otherParent.reuse_child_thread_id, 'child-wrk-warm', 'chat-pool reuse targets only the current parent child');
  await tasks.finish({parentThreadId: parentId, childThreadId: 'child-collision-ws', status: 'completed'});
  const sqliteOnly = await resolveSlotAllocation({...commonPool, workspace: wsB, workstream: 'workstream_old_inventory'});
  equal(sqliteOnly.action, 'followup_task', 'authoritative current-parent child can be reused beside advisory SQLite history');
  equal(sqliteOnly.reuse_child_thread_id, 'child-collision-ws', 'historical SQLite-only row is never selected as the follow-up target');
  const collisionHook = await handleHook({
    input: {session_id: parentId, thread_id: parentId, cwd: wsA, hook_event_name: 'PreToolUse',
      tool_name: 'collaborationspawn_agent',
      tool_input: {task_name: 'workstream_collision', agent_type: 'worker', model: 'gpt-6-luna'}},
    now: new Date(nowSec * 1000), hookStateDir, overrideStateDir, routerSettings: settings,
    poolStateDir: stateDir, includeSqlite: false,
  });
  equal(collisionHook.reason, 'native_task_path_already_owned', 'hook surfaces the authoritative parent-wide path collision');
  equal(collisionHook.output.hookSpecificOutput.permissionDecision, 'deny', 'hook denies a cross-workspace path collision before native creation');

  const beforeHistoryHome = process.env.CODEX_HOME;
  try {
    writeFileSync(path.join(root, 'models_cache.json'), readFileSync(path.join(beforeHistoryHome, 'models_cache.json')));
    process.env.CODEX_HOME = root;
    const historyHook = await handleHook({
      input: {session_id: parentId, cwd: wsA, hook_event_name: 'PreToolUse',
        tool_name: 'collaborationspawn_agent', tool_input: {
          task_name: 'workstream_old_inventory', agent_type: 'explorer', model: 'gpt-6-luna'}},
      now: new Date(nowSec * 1000), hookStateDir, overrideStateDir,
      routerSettings: settings, poolStateDir: stateDir,
    });
    equal(historyHook.slotAllocation.reason, 'historical_workstream_unconfirmed', 'exact host history requires registration');
    equal(historyHook.output.hookSpecificOutput.permissionDecision, 'deny', 'history prevents a duplicate without authorizing follow-up');
  } finally {
    process.env.CODEX_HOME = beforeHistoryHome;
  }

  const budgetSettings = {...settings, newChildBudget: 1};
  const budgetHook = (toolUseId, workstream) => handleHook({
    input: {session_id: 'budget-parent', thread_id: 'budget-parent', cwd: wsA,
      hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent', tool_use_id: toolUseId,
      tool_input: {task_name: workstream, agent_type: 'worker', model: 'gpt-6-luna'}},
    now: new Date(nowSec * 1000), hookStateDir: path.join(root, 'budget-hook-state'),
    overrideStateDir, routerSettings: budgetSettings, poolStateDir: stateDir, includeSqlite: false,
  });
  const budgetAccepted = await budgetHook('host-call-1', 'workstream_workspace_a_worker');
  equal(budgetAccepted.reason, 'new_child_budget_admitted', 'PreToolUse reserves a fresh child before host creation');
  equal(budgetAccepted.newChildBudgetAction, 'admitted', 'budget result exposes the admitted action');
  const budgetRetry = await budgetHook('host-call-1', 'workstream_workspace_a_worker');
  equal(budgetRetry.reason, 'new_child_budget_admitted', 'same host tool_use_id is idempotent');
  const budgetDenied = await budgetHook('host-call-2', 'workstream_workspace_a_worker');
  equal(budgetDenied.reason, 'new_child_budget_exhausted', 'a unique request past the cumulative cap is denied');
  equal(budgetDenied.output.hookSpecificOutput.permissionDecision, 'deny', 'cap denial happens in PreToolUse');
  ok(budgetDenied.output.hookSpecificOutput.permissionDecisionReason.includes('count=1/1'), 'budget denial reports an ASCII count');

  // 11. native-state CLI --git-audit end-to-end (fully isolated env)
  const gitRepo = path.join(root, 'repo');
  mkdirSync(gitRepo, { recursive: true });
  execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  writeFileSync(path.join(gitRepo, 'keep.txt'), 'v1\n', 'utf8');
  writeFileSync(path.join(gitRepo, 'edit.txt'), 'before\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: gitRepo, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'ignore', windowsHide: true, timeout: 15_000 });
  writeFileSync(path.join(gitRepo, 'keep.txt'), 'dirty-before\n', 'utf8');

  const cliPath = path.join(repoRoot, 'scripts', 'native-state.mjs');
  const cliEnv = {
    ...process.env,
    CODEX_THREAD_ID: parentId,
    CODEX_HOME: path.join(root, 'cli-codex-home'),
    LOCALAPPDATA: path.join(root, 'cli-local'),
    SOL_LUNA_PLUGIN_STATE: stateDir,
  };
  delete cliEnv.SOL_LUNA_NATIVE_INSTALL_JOURNAL;

  const r1 = spawnSync(process.execPath, [cliPath, 'reserve', '--workspace', gitRepo, '--task-nonce', 'git-audit-nonce-01', '--git-audit', '--state-dir', stateDir], { encoding: 'utf8', env: cliEnv, windowsHide: true, timeout: 15_000 });
  equal(r1.status, 0, 'reserve --git-audit succeeds');
  equal(JSON.parse(r1.stdout).git_audit_recorded, true, 'records pre-task git fingerprint map');

  const r2 = spawnSync(process.execPath, [cliPath, 'bind', '--workspace', gitRepo, '--task-nonce', 'git-audit-nonce-01', '--child', 'child-git-01', '--model', 'gpt-6-luna', '--slot', 'worker', '--task-name', 'pool_worker_gpt_6_luna', '--state-dir', stateDir], { encoding: 'utf8', env: cliEnv, windowsHide: true, timeout: 15_000 });
  equal(r2.status, 0, 'bind with --slot and --task-name succeeds');
  equal(JSON.parse(r2.stdout).task.slot, 'worker', 'persists slot metadata');

  writeFileSync(path.join(gitRepo, 'edit.txt'), 'after\n', 'utf8');
  const r3 = spawnSync(process.execPath, [cliPath, 'finish', '--workspace', gitRepo, '--task-nonce', 'git-audit-nonce-01', '--child', 'child-git-01', '--state-dir', stateDir], { encoding: 'utf8', env: cliEnv, windowsHide: true, timeout: 15_000 });
  equal(r3.status, 0, 'finish computes git delta audit');
  const fin = JSON.parse(r3.stdout);
  equal(fin.git_audit.is_git_repo, true, 'git_audit detects git repo');
  equal(fin.git_audit.changed_files.length, 1, 'reports only the newly modified file');
  equal(fin.git_audit.changed_files[0].path, 'edit.txt', 'excludes pre-existing dirty keep.txt');

  const poolCli = spawnSync(process.execPath, [cliPath, 'pool', '--workspace', wsA,
    '--workstream', 'workstream_release', '--slot', 'worker', '--model', 'gpt-6-luna',
    '--executor', 'native', '--state-dir', stateDir], {
    encoding: 'utf8', env: cliEnv, windowsHide: true, timeout: 15_000,
  });
  equal(poolCli.status, 0, 'pool CLI accepts an explicit workstream');
  equal(JSON.parse(poolCli.stdout).allocation.reuse_child_thread_id, 'child-wrk-warm',
    'pool CLI preserves workstream affinity when allocating');

  console.log(`PASS ${checks} native-slot-pool assertions`);
} finally {
  restoreEnv();
  rmSync(root, { recursive: true, force: true });
}
