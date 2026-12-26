/**
 * Persistent Subagent Slot Pool for Codex multi-agent orchestration.
 *
 * Design invariants:
 * 1. Combines trusted NativeTasks records with read-only Codex state_5.sqlite
 *    metadata (matching parent_thread_id and workspace).
 * 2. Never recommends auto-spawning a replacement when an existing workstream
 *    child uses a different model/executor: returns `report_model_switch_unavailable`
 *    (or `wait_existing_child` if still running), honoring the no-silent-switch
 *    and no-auto-replacement rules.
 * 3. Protects single-writer (`worker`) and single-desktop (`computer-use`)
 *    slots when busy (`wait_existing_child`), including existing explorers.
 * 4. Never treats historical completed SQLite rows as live unclosed agents.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { hashThread, normalizePathForMatch, resolveStateDir, writeJsonAtomic } from './plugin-state.mjs';
export { normalizePathForMatch } from './plugin-state.mjs';
import { DatabaseSync } from 'node:sqlite';
import { currentModelDatabasePath } from './native-current-model.mjs';
import {
  AUTHORITY_FENCE_MAX_IDS,
  NativeTasks,
  registryReadLocation,
  authorityFencePath,
  clearAuthorityFence,
  fenceChildAuthorities,
  readAuthorityFence,
} from './native-state.mjs';

export {
  AUTHORITY_FENCE_MAX_IDS,
  authorityFencePath,
  clearAuthorityFence,
  fenceChildAuthorities,
  readAuthorityFence,
};

/**
 * Tri-state availability of native subagent continuation tools
 * (`send_input` / `followup_task` / `resume_agent`), adapted from oh-my-codex.
 */
export function getResumeToolAvailability(availableTools, { unsupportedEvidence = false } = {}) {
  if (unsupportedEvidence) return 'unavailable';
  if (!Array.isArray(availableTools)) return 'unknown';
  const found = availableTools.some((tool) => {
    const name = typeof tool === 'string' ? tool : (tool?.name || tool?.tool_name || tool?.toolName || '');
    return /(?:^|[._:/-])?(?:send_input|followup_task|resume_agent)$/i.test(String(name).trim());
  });
  return found ? 'available' : 'unknown';
}

export const VALID_SLOTS = new Set(['worker', 'explorer', 'computer-use']);
const TERMINAL_BAD_STATUSES = new Set(['error', 'failed', 'closed', 'context_exhausted']);
const IDLE_STATUSES = new Set(['idle', 'completed', 'complete', 'interrupted']);
const DEFAULT_HOT_TTL_SEC = 300;
const ROLE_LANES = {
  worker: new Set(['worker', 'router_worker', 'tester', 'router_tester']),
  explorer: new Set(['explorer', 'router_explorer', 'reviewer', 'router_reviewer']),
  'computer-use': new Set(['computer-use', 'router_computer_use', 'worker', 'default']),
};

function registeredRoleMatches(existingRole, requestedRole, slot) {
  if (!requestedRole) return true;
  if (existingRole === requestedRole) return true;
  const roles = ROLE_LANES[slot];
  return Boolean(roles?.has(String(existingRole || '').toLowerCase())
    && roles.has(String(requestedRole).toLowerCase()));
}

export function sanitizeSlotTag(value) {
  const raw = String(value || 'default')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (raw || 'default').slice(0, 32);
}

export function canonicalSlotTaskName(slot, modelOrExecutor = 'default') {
  const prefix = slot === 'computer-use'
    ? 'pool_cu'
    : slot === 'explorer'
      ? 'pool_explorer'
      : 'pool_worker';
  return `${prefix}_${sanitizeSlotTag(modelOrExecutor)}`;
}

// Gateway agent_type selects the provider. Its functional duty comes from
// the stable task name (or an explicit slot in the owned registry).
export function gatewaySelectorForRole(role) {
  if (role === 'native_deepseek') return 'deepseek';
  return typeof role === 'string' ? /^native_api_([a-f0-9]{24})$/.exec(role)?.[1] : undefined;
}

export function inferSlot({ explicitSlot = null, agentRole = null, model = null, taskName = null } = {}) {
  if (explicitSlot && VALID_SLOTS.has(explicitSlot)) return explicitSlot;
  const role = String(agentRole || '').toLowerCase();
  const name = String(taskName || '').toLowerCase();
  const mdl = String(model || '').toLowerCase();
  if (name.endsWith('_computer_use') || role === 'router_computer_use' || role === 'computer-use'
      || /(?:^|\/)pool_cu(?:_|$)/.test(name)) return 'computer-use';
  if ((!role || gatewaySelectorForRole(role)) && /^workstream_[a-z0-9_]+_explorer$/.test(name)) return 'explorer';
  if (role === 'explorer' || role === 'reviewer' || role === 'router_explorer' || role === 'router_reviewer' || name.includes('pool_explorer')) return 'explorer';
  if (ROLE_LANES.worker.has(role) || name.endsWith('_worker') || name.includes('pool_worker')) return 'worker';
  // Legacy desktop registrations may have neither a slot nor a stable name.
  if (mdl.includes('terra')) return 'computer-use';
  return 'worker';
}

export function normalizeReasoningEffort(value) {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z][a-z0-9_-]{0,31}$/.test(effort) ? effort : null;
}

export function readSqliteChildren({
  parentThreadId,
  env = process.env,
  dbPath = currentModelDatabasePath(env),
  Database = DatabaseSync,
  limit = 80,
  checkLegacyPaths = false,
  childThreadId = null,
  registeredIds = [],
  inventory = {},
} = {}) {
  if (!parentThreadId || !dbPath || !existsSync(dbPath)) return [];
  let db;
  try {
    db = new Database(dbPath, { readOnly: true, timeout: 150 });
    const cols = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
    if (!cols.has('id') || !cols.has('source') || !cols.has('updated_at')) return [];
    const archivedClause = cols.has('archived') ? 'AND (archived IS NULL OR archived = 0)' : '';
    const hasEdges = cols.has('rollout_path') && cols.has('agent_path') && cols.has('agent_role') &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get();
    const selectCols = [
      'id',
      'model',
      'updated_at',
      'created_at',
      cols.has('agent_role') ? 'agent_role' : 'NULL AS agent_role',
      cols.has('agent_path') ? 'agent_path' : 'NULL AS agent_path',
      cols.has('model_provider') ? 'model_provider' : 'NULL AS model_provider',
      cols.has('reasoning_effort') ? 'reasoning_effort' : 'NULL AS reasoning_effort',
      cols.has('tokens_used') ? 'tokens_used' : '0 AS tokens_used',
      cols.has('cwd') ? 'cwd' : 'NULL AS cwd',
      cols.has('history_mode') ? 'history_mode' : 'NULL AS history_mode',
      checkLegacyPaths && hasEdges ? `(SELECT count(*) FROM threads other
        WHERE other.agent_path = threads.agent_path AND CASE WHEN json_valid(other.source)
          THEN json_extract(other.source,'$.subagent.thread_spawn.parent_thread_id') END =
          json_extract(threads.source,'$.subagent.thread_spawn.parent_thread_id')) AS path_count`
        : 'NULL AS path_count',
      hasEdges ? `CASE WHEN EXISTS (
        SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id = threads.id
        AND e.parent_thread_id = json_extract(threads.source,'$.subagent.thread_spawn.parent_thread_id')
        AND e.status = 'open')
        AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id = threads.id
          AND e.parent_thread_id IS NOT json_extract(threads.source,'$.subagent.thread_spawn.parent_thread_id'))
        AND agent_path = json_extract(source,'$.subagent.thread_spawn.agent_path')
        AND agent_role IS json_extract(source,'$.subagent.thread_spawn.agent_role')
        THEN rollout_path END AS verified_rollout` : 'NULL AS verified_rollout',
    ].join(', ');
    const rows = db.prepare(
      `SELECT ${selectCols} FROM threads
       WHERE CASE WHEN json_valid(source) THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END = ?
       ${childThreadId ? 'AND id = ?' : ''} ${archivedClause} ORDER BY updated_at DESC LIMIT ?`,
    ).all(parentThreadId, ...(childThreadId ? [childThreadId] : []), limit);
    // Recent history can bury an established worker under many short-lived
    // children. Look up missing registrations by ID, with the same parent filter.
    if (!childThreadId && rows.length === limit && registeredIds.length) {
      const recent = new Set(rows.map(row=>row.id));
      const missing = registeredIds.filter(id=>!recent.has(id));
      if (missing.length) rows.push(...db.prepare(
        `SELECT ${selectCols} FROM threads WHERE id IN (SELECT value FROM json_each(?))
         AND CASE WHEN json_valid(source) THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END = ?
         ${archivedClause}`).all(JSON.stringify(missing),parentThreadId));
    }
    inventory.available = true;
    return rows.map((row) => ({
      child_thread_id: String(row.id),
      model: typeof row.model === 'string' ? row.model.trim() : null,
      reasoning_effort: row.verified_rollout ? normalizeReasoningEffort(row.reasoning_effort) : null,
      agent_role: typeof row.agent_role === 'string' ? row.agent_role.trim() : null,
      agent_path: typeof row.agent_path === 'string' ? row.agent_path.trim() : null,
      provider_id: typeof row.model_provider === 'string' ? row.model_provider.trim() : null,
      tokens_used: Number(row.tokens_used || 0),
      updated_at_ms: Number(row.updated_at || 0) * 1000,
      created_at_ms: Number(row.created_at || 0) * 1000,
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
      verified_rollout: row.verified_rollout,
      history_mode: row.history_mode,
      path_count: row.path_count,
      identity_unconfirmed: Boolean(hasEdges && !row.verified_rollout),
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// Use the host's per-child projection, not message counts, wait results or
// registration calls. A snapshot is evidence only. It cannot grant ownership,
// authorize a new child, finish a task or release a writer lease.
export function readTurnObservations(rows, dbPath, Database = DatabaseSync) {
  const result = new Map();
  const verified = rows.filter(row => row.verified_rollout && row.agent_path);
  if (!verified.length) return result;
  const file = path.join(path.dirname(dbPath), 'thread_history_1.sqlite');
  if (!existsSync(file)) return result;
  let db;
  try {
    db = new Database(file, {readOnly:true, timeout:150});
    db.exec('BEGIN');
    const query = db.prepare(`SELECT turn_id, status, completed_at, rollout_ordinal,
      count(*) OVER () AS total,
      count(*) FILTER (WHERE status='completed' AND completed_at IS NOT NULL) OVER () AS completed,
      count(*) FILTER (WHERE status='interrupted' AND completed_at IS NOT NULL) OVER () AS interrupted,
      (SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id=?) AS indexed
      FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`);
    // A paginated host may intentionally discard the original JSONL. Require a
    // complete local projection for the exact latest turn, including its items.
    let paginated;
    try {
      paginated = db.prepare(`SELECT 1 FROM thread_turns t
        JOIN thread_history_projection_state p ON p.thread_id=t.thread_id
        WHERE t.thread_id=? AND t.turn_id=? AND t.status IN ('completed','interrupted')
        AND t.started_at > 0 AND t.completed_at >= t.started_at
        AND t.started_at >= ? AND t.completed_at <= ?
        AND (t.completed_at = ? OR (p.next_rollout_ordinal > t.rollout_end_ordinal + 1
          AND p.next_rollout_byte_offset > t.rollout_end_byte_offset))
        AND t.rollout_ordinal >= 0 AND t.rollout_end_ordinal >= t.rollout_ordinal
        AND t.rollout_byte_offset >= 0 AND t.rollout_end_byte_offset > t.rollout_byte_offset
        AND p.next_rollout_ordinal > t.rollout_end_ordinal
        AND p.next_rollout_byte_offset >= t.rollout_end_byte_offset
        AND length(p.items_revision)>0 AND p.items_revision_byte_offset=p.next_rollout_byte_offset
        AND NOT EXISTS (SELECT 1 FROM thread_turns n WHERE n.thread_id=t.thread_id
          AND n.turn_id<>t.turn_id AND (n.rollout_ordinal>=t.rollout_ordinal OR n.started_at>t.started_at))
        AND EXISTS (SELECT 1 FROM thread_items i WHERE i.thread_id=t.thread_id AND i.turn_id=t.turn_id)`);
    } catch { /* file-backed hosts can lack these columns */ }
    for (const child of verified) {
      const row = query.get(child.child_thread_id, child.child_thread_id);
      if (!row?.turn_id) continue;
      let evidence = 'unconfirmed';
      try {
        const file = statSync(child.verified_rollout);
        if (file.isFile() && file.size > 0 && file.size === row.indexed) evidence = 'rollout_file';
      } catch (error) {
        if (error.code === 'ENOENT' && child.history_mode === 'paginated'
            && paginated?.get(child.child_thread_id, row.turn_id, child.created_at_ms/1000,
              child.updated_at_ms/1000, child.updated_at_ms/1000)) evidence = 'paginated_index';
      }
      result.set(child.child_thread_id, {
        agent_path: child.agent_path, model: child.model, reasoning_effort: child.reasoning_effort,
        agent_role:child.agent_role, provider_id:child.provider_id, workspace:child.cwd,
        total: row.total, completed: row.completed,
        interrupted: row.interrupted, last_turn_id: row.turn_id, last_turn_status: row.status,
        turn_evidence:evidence, completed_at:row.completed_at,
        verified_end: evidence !== 'unconfirmed' && row.completed_at != null && ['completed','interrupted'].includes(row.status),
      });
    }
  } catch {
    // Older hosts have no compatible projection. Keep registration evidence separate.
    result.clear();
  } finally {
    db?.close();
  }
  return result;
}

async function turnObservations({rows, dbPath, Database, stateDir, parentThreadId, fromSnapshot, publish}) {
  const owner = hashThread(parentThreadId);
  const file = path.join(resolveStateDir(stateDir), 'native-observations', owner + '.json');
  if (fromSnapshot) {
    try {
      const value = JSON.parse(await readFile(file, 'utf8'));
      if (value.owner === owner && value.version === 1 && Number.isFinite(value.observed_at_ms)) {
        return {source:'host_snapshot', at:value.observed_at_ms, turns:new Map(value.turns)};
      }
    } catch { /* no prior host observation */ }
    return {turns:new Map()};
  }
  const turns = readTurnObservations(rows, dbPath, Database);
  const at = Date.now();
  if (publish && turns.size) {
    await writeJsonAtomic(file, {version:1, owner, observed_at_ms:at, turns:[...turns]}).catch(() => {});
  }
  return {source:'host_index', at, turns};
}

function observedCounts(entry, observations) {
  const turn = observations.turns.get(entry.child_thread_id);
  const registration = entry.turn_count;
  if (!turn || turn.model !== entry.model || turn.agent_path !== (entry.agent_path || '/root/' + entry.task_name)
      || typeof turn.last_turn_id !== 'string' || !turn.last_turn_id || typeof turn.last_turn_status !== 'string'
      || ![turn.total,turn.completed,turn.interrupted].every(n => Number.isSafeInteger(n) && n >= 0)
      || turn.total < turn.completed + turn.interrupted) {
    return {turn_source: registration == null ? 'unknown' : 'registry', registration_count:registration};
  }
  return {
    registration_count:registration, turn_count:turn.total, turn_source:observations.source,
    turn_observed_at_ms:observations.at, completed_turns:turn.completed, interrupted_turns:turn.interrupted,
    last_turn_id:turn.last_turn_id, last_turn_status:turn.last_turn_status,
    turn_evidence:turn.turn_evidence,
    host_turn_unconfirmed:turn.verified_end !== true || !['completed','interrupted'].includes(turn.last_turn_status),
  };
}

function turnFields(entry) {
  const {turn_count, registration_count, turn_source, turn_observed_at_ms, completed_turns, interrupted_turns,
    last_turn_id, last_turn_status, turn_evidence, host_turn_unconfirmed} = entry;
  return {turn_count, registration_count, turn_source, turn_observed_at_ms, completed_turns, interrupted_turns,
    last_turn_id, last_turn_status, turn_evidence, host_turn_unconfirmed};
}

function parseIsoMs(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function projectForWorkspace(workspace, projectWorkspaces) {
  return Object.entries(projectWorkspaces).find(([, directories]) => directories.includes(workspace));
}

export function normalizeWorkstream(value) {
  return typeof value === 'string' && /^workstream_[a-z0-9_]{1,48}$/.test(value) ? value : null;
}

const NATIVE_EXECUTORS = new Set(['native', 'luna', 'same']);

// An old display path is not an ID. Even a unique match is only a repair
// candidate until the host parent explicitly reconciles under both locks.
export function legacyWorkerMatches(task, child) {
  if (!task || !child?.verified_rollout || child.path_count !== 1 ||
      child.provider_id !== 'openai' || child.agent_role !== 'worker' ||
      /_(?:computer_use|explorer)$/.test(child.agent_path) || /terra/i.test(child.model) ||
      !/^\/root\/workstream_[a-z0-9_]{1,109}$/.test(child.agent_path) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(child.child_thread_id) ||
      !task.model || child.model !== task.model || !task.task_nonce ||
      !(child.created_at_ms > 0 && Date.parse(task.created_at) >= child.created_at_ms) ||
      task.binding || task.native_explorer || task.native_computer_use || task.writer_registration != null ||
      task.reopen_authority_revoked || task.status !== 'completed' ||
      (task.slot && task.slot !== 'worker') || (task.task_name && '/root/'+task.task_name !== child.agent_path) ||
      !normalizePathForMatch(task.workspace) || normalizePathForMatch(task.workspace) !== normalizePathForMatch(child.cwd)) return false;
  return task.child_thread_id === child.agent_path || task.child_thread_id === child.child_thread_id;
}

function matchesExecutorAndModel(entry, {executor, model, profileId}) {
  return entry.model === model && entry.profile_id === (profileId ?? null)
    && (entry.executor === executor || (NATIVE_EXECUTORS.has(executor) && NATIVE_EXECUTORS.has(entry.executor)));
}

export async function inspectSlotPool({
  parentThreadId,
  workspace = null,
  projectWorkspaces = {},
  stateDir = undefined,
  env = process.env,
  dbPath = currentModelDatabasePath(env),
  Database = DatabaseSync,
  now = Date.now(),
  hotTtlSec = DEFAULT_HOT_TTL_SEC,
  includeSqlite = true,
  collisionTarget = null,
  publishObservations = false,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  // A packaged shell may read its own host's existing registry. Only the
  // read path changes. Never initialize a registry or redirect writer leases.
  const location = registryReadLocation(stateDir, env);
  const redirectedRegistry = location.redirected;
  stateDir = location.stateDir;
  let ownedTasks = null;
  if (parentThreadId && (!redirectedRegistry || stateDir)) {
    ownedTasks = await new NativeTasks({stateDir}).owned(parentThreadId, {requireExisting:redirectedRegistry}).catch(() => null);
  }
  const inventory = {};
  const sqliteRows = includeSqlite && parentThreadId
    ? readSqliteChildren({ parentThreadId, env, dbPath, Database, inventory,
        registeredIds:ownedTasks?.map(t=>t.child_thread_id),
        checkLegacyPaths:ownedTasks?.some(t => typeof t.child_thread_id === 'string' && t.child_thread_id.startsWith('/root/')) })
    : [];
  const observations = includeSqlite && parentThreadId && ownedTasks !== null
    ? await turnObservations({rows:sqliteRows, dbPath, Database, stateDir, parentThreadId,
        fromSnapshot:redirectedRegistry && !inventory.available, publish:publishObservations && !redirectedRegistry})
    : {turns:new Map()};

  const merged = new Map();
  const fence = readAuthorityFence(stateDir);

  for (const task of ownedTasks ?? []) {
    const legacyPath = typeof task.child_thread_id === 'string' && task.child_thread_id.startsWith('/root/') ? task.child_thread_id : null;
    const alias = legacyPath && fence.ok && !fence.ids.has(legacyPath) && sqliteRows.find(row =>
      legacyWorkerMatches(task,row) && !fence.ids.has(row.child_thread_id) &&
      !ownedTasks.some(other => other !== task && (other.child_thread_id === row.child_thread_id ||
        other.task_nonce === task.task_nonce || other.task_name === legacyPath.slice(6))));
    const id = alias?.child_thread_id || task.child_thread_id;
    const updatedMs = parseIsoMs(task.last_used_at || task.updated_at || task.created_at);
    merged.set(id, {
      child_thread_id: id,
      task_nonce: task.task_nonce || null,
      writer_registration:task.writer_registration,
      task_name: task.task_name || legacyPath?.slice(6) || null,
      ...(legacyPath ? {legacy_child_key:legacyPath, requires_identity_reconciliation:true} : {}),
      lane_id: task.lane_id || null,
      scope: task.scope || null,
      handoff_summary: task.handoff_summary || null,
      reopen_authority_revoked: task.reopen_authority_revoked === true,
      reopen_authority_conflict_reason: task.reopen_authority_conflict_reason || null,
      agent_path: task.native_computer_use?.agent_path || task.native_explorer?.agent_path || null,
      model: task.binding?.model || task.model || null,
      executor: task.binding?.executor || (task.model ? 'native' : null),
      profile_id: task.binding?.profileId || null,
      role: task.binding?.role || task.native_computer_use?.agent_role || (task.native_explorer ? 'explorer' : null),
      provider_id: task.binding?.providerId || task.native_computer_use?.provider_id || task.native_explorer?.provider_id || null,
      slot: inferSlot({
        explicitSlot: task.slot,
        agentRole: task.binding?.role,
        model: task.binding?.model || task.model,
        taskName: task.task_name,
      }),
      slot_explicit: Boolean(legacyPath) || VALID_SLOTS.has(task.slot) || ['worker', 'explorer', 'computer-use'].includes(task.binding?.role),
      status: task.status || 'unknown',
      turn_count: Number(task.turn_count || 1),
      tokens_used: 0,
      updated_at_ms: updatedMs,
      workspace: task.workspace || null,
      source: 'native_tasks',
    });
  }

  for (const row of sqliteRows) {
    const existing = merged.get(row.child_thread_id);
    const derivedName = row.agent_path ? row.agent_path.replace(/^\/root\//, '') : null;
    if (existing) {
      existing.host_identity_unconfirmed = row.identity_unconfirmed || Boolean(row.verified_rollout && (
        (existing.model && row.model !== existing.model) ||
        (existing.provider_id && row.provider_id !== existing.provider_id) ||
        (existing.task_name && derivedName !== existing.task_name)
      ));
      if (existing.host_identity_unconfirmed) continue;
      if (row.verified_rollout) {
        existing.host_workspace = row.cwd;
        existing.paginated = row.history_mode === 'paginated';
      }
      existing.reasoning_effort = row.reasoning_effort;
      existing.agent_path = row.agent_path || existing.agent_path;
      existing.role = existing.role || row.agent_role;
      existing.provider_id = existing.provider_id || row.provider_id;
      existing.task_name = existing.task_name || derivedName;
      existing.tokens_used = row.tokens_used;
      existing.updated_at_ms = Math.max(existing.updated_at_ms, row.updated_at_ms);
      if (!existing.slot_explicit && row.agent_role) {
        existing.slot = inferSlot({ agentRole: row.agent_role, model: existing.model, taskName: existing.task_name });
      }
      if (row.agent_role && Object.values(ROLE_LANES).some(roles => roles.has(row.agent_role.toLowerCase()))) {
        existing.slot_explicit = true;
      }
      existing.source = 'merged';
    } else {
      merged.set(row.child_thread_id, {
        child_thread_id: row.child_thread_id,
        task_nonce: null,
        task_name: derivedName,
        agent_path: row.agent_path,
        model: row.model,
        reasoning_effort: row.reasoning_effort,
        executor: null,
        profile_id: null,
        role: row.agent_role,
        provider_id: row.provider_id,
        slot: inferSlot({ agentRole: row.agent_role, model: row.model, taskName: derivedName }),
        status: 'historical',
        turn_count: null,
        tokens_used: row.tokens_used,
        updated_at_ms: row.updated_at_ms,
        workspace: row.cwd,
        source: 'sqlite',
      });
    }
  }

  const requestedWorkspace = normalizePathForMatch(workspace);
  const projectDirectories = new Set(projectForWorkspace(requestedWorkspace, projectWorkspaces)?.[1] ?? []);
  const sameProject = (entryWorkspace) => {
    const normalized = normalizePathForMatch(entryWorkspace);
    return Boolean(normalized && (normalized === requestedWorkspace || projectDirectories.has(normalized)));
  };
  const entries = [];
  for (const entry of merged.values()) {
    if (!sameProject(entry.workspace)) continue;
    Object.assign(entry, observedCounts(entry, observations));
    // Metadata from a shell snapshot can propose a target, never authorize a dispatch.
    const observation = observations.turns.get(entry.child_thread_id);
    if (entry.last_turn_id && observation && sameProject(observation.workspace)) {
      entry.observed_role = observation.agent_role;
      entry.observed_provider = observation.provider_id;
      entry.observed_path = observation.agent_path;
    }
    if (entry.host_workspace && !sameProject(entry.host_workspace)) delete entry.host_workspace;
    if (entry.paginated && entry.turn_source !== 'host_index') entry.host_turn_unconfirmed = true;
    if (entry.turn_source === 'host_snapshot') {
      entry.reasoning_effort = normalizeReasoningEffort(observations.turns.get(entry.child_thread_id)?.reasoning_effort);
    }
    const idleSeconds = entry.updated_at_ms > 0
      ? Math.max(0, Math.round((nowMs - entry.updated_at_ms) / 1000))
      : null;
    const isBusy = entry.status === 'running';
    const isTerminalBad = TERMINAL_BAD_STATUSES.has(entry.status);
    const cacheHot = idleSeconds !== null && idleSeconds <= hotTtlSec;
    const authorityFenced = !fence.ok || fence.ids.has(entry.child_thread_id);
    const authorityRevoked = entry.reopen_authority_revoked === true;
    const reusable = entry.source !== 'sqlite'
      && Boolean(entry.task_nonce && entry.model && entry.executor)
      && !authorityFenced
      && !authorityRevoked
      && !isBusy
      && !entry.requires_identity_reconciliation
      && !entry.host_identity_unconfirmed
      && !entry.host_turn_unconfirmed
      && !isTerminalBad
      && IDLE_STATUSES.has(entry.status);

    entries.push({
      ...entry,
      idle_seconds: idleSeconds,
      busy: isBusy,
      cache_hot: cacheHot,
      authority_fenced: authorityFenced,
      reusable,
      retire_reason: authorityFenced
        ? 'authority_fenced'
        : authorityRevoked
          ? 'authority_revoked'
          : isTerminalBad
            ? `status:${entry.status}`
            : entry.requires_identity_reconciliation ? 'legacy_identity_unconfirmed'
            : entry.host_identity_unconfirmed ? 'host_identity_unconfirmed'
            : entry.host_turn_unconfirmed ? 'host_turn_unconfirmed'
            : null,
    });
  }

  entries.sort((a, b) => (b.updated_at_ms || 0) - (a.updated_at_ms || 0));

  // Native paths belong to the parent. Reuse still requires the same project and slot.
  const collision = collisionTarget && [...merged.values()].find(entry =>
    entry.source !== 'sqlite' && entry.task_name === collisionTarget.workstream && (
      !sameProject(entry.workspace)
      || entry.slot !== collisionTarget.slot
      || (entry.role && !registeredRoleMatches(entry.role, collisionTarget.role, entry.slot))
    ));
  return {
    total: entries.length,
    registry_ok: ownedTasks !== null,
    host_inventory_unavailable: Boolean(redirectedRegistry && includeSqlite && !inventory.available),
    ...(collisionTarget ? {parentPathCollision: collision || null} : {}),
    authority_fence_ok: fence.ok,
    reusable_count: entries.filter((e) => e.reusable).length,
    busy_count: entries.filter((e) => e.busy).length,
    entries,
  };
}

// CLI input is a comparison aid, never a grant. Do not persist it, rewrite
// host_turn_unconfirmed, or pass it into dispatch, board or lease decisions.
export function compareHostTurn(roster, receipt) {
  const {thread,turns} = receipt ?? {};
  const entries = roster.entries.filter(e => e.child_thread_id === thread?.id);
  const entry = entries[0];
  if (entries.length !== 1 || entry.source !== 'merged' || entry.turn_source !== 'host_index' ||
      entry.state !== 'confirm_latest_turn' || entry.last_turn_status !== 'inProgress' ||
      !['idle','notLoaded'].includes(thread?.status?.type) ||
      !Array.isArray(turns) || turns.length !== 1 || !turns[0]?.id ||
      turns[0].id !== entry.last_turn_id || !['interrupted','completed'].includes(turns[0].status) ||
      (thread.model && thread.model !== entry.model) ||
      !entry.host_workspace || (thread.cwd && normalizePathForMatch(thread.cwd) !== normalizePathForMatch(entry.host_workspace))) {
    throw new Error('Latest native turn and registered child could not be matched');
  }
  return {child_thread_id:thread.id, turn_id:entry.last_turn_id,
    projected_status:entry.last_turn_status, reported_status:turns[0].status,
    resolution:'host_reported_'+turns[0].status, advisory_only:true, requires_host_confirmation:true};
}

export async function inspectWorkstreamRoster(options = {}) {
  const { parentThreadId, workspace } = options;
  if (!parentThreadId) return { status: 'identity_unconfirmed', entries: [] };
  if (!normalizePathForMatch(workspace)) return { status: 'workspace_unconfirmed', entries: [] };

  const pool = await inspectSlotPool(options);
  return {
    status: pool.registry_ok ? 'ok' : 'registry_unavailable',
    host_inventory_unavailable: pool.host_inventory_unavailable,
    entries: pool.entries.filter(entry => normalizeWorkstream(entry.task_name)).map(entry => ({
      workstream: entry.task_name,
      workspace: entry.workspace,
      child_thread_id: entry.child_thread_id,
      slot: entry.slot,
      role: entry.role,
      model: entry.model,
      reasoning_effort: entry.reasoning_effort ?? null,
      provider_id: entry.provider_id ?? null,
      scope: entry.scope ?? null,
      handoff_summary: entry.handoff_summary ?? null,
      observed_at_ms: entry.updated_at_ms || null,
      source: entry.source,
      ...turnFields(entry),
      recorded_status: entry.source === 'sqlite' ? null : entry.status,
      ...(entry.host_turn_unconfirmed && entry.host_workspace ? {host_workspace:entry.host_workspace} : {}),
      ...(entry.legacy_child_key ? {legacy_child_key:entry.legacy_child_key} : {}),
      state: entry.source === 'sqlite' ? 'unknown'
        : entry.authority_fenced || entry.reopen_authority_revoked ? 'unavailable'
        : entry.busy ? 'recorded_running'
        : entry.requires_identity_reconciliation ? 'reconcile_legacy_identity'
        : entry.host_turn_unconfirmed ? 'confirm_latest_turn'
        : entry.retire_reason ? 'unavailable'
        : entry.reusable ? 'reuse_candidate' : 'unknown',
      requires_host_confirmation: true,
    })),
  };
}

function rankReuseCandidates(list) {
  return [...list].sort((a, b) => {
    if (a.cache_hot !== b.cache_hot) return a.cache_hot ? -1 : 1;
    const aPool = String(a.task_name || '').startsWith('pool_') ? 1 : 0;
    const bPool = String(b.task_name || '').startsWith('pool_') ? 1 : 0;
    if (aPool !== bPool && a.cache_hot === b.cache_hot) return bPool - aPool;
    return (b.updated_at_ms || 0) - (a.updated_at_ms || 0);
  });
}

// A correlation key, not an authorization token. The command hook recomputes
// it from live evidence after the parent has acquired any necessary writer lease.
export function originalBindingKey(entry, parent, {dispatch = false} = {}) {
  if (!entry || !entry.slot_explicit || !['worker','explorer'].includes(entry.slot)
      || !NATIVE_EXECUTORS.has(entry.executor) || entry.profile_id || !entry.task_nonce
      || !entry.task_name || !entry.model || !entry.last_turn_id || entry.retire_reason
      || !['completed','interrupted'].includes(entry.last_turn_status)
      || entry.observed_provider !== 'openai' || (entry.provider_id && entry.provider_id !== 'openai')
      || !ROLE_LANES[entry.slot].has(entry.observed_role)
      || (entry.role && !registeredRoleMatches(entry.role,entry.observed_role,entry.slot))
      || entry.observed_path !== '/root/' + entry.task_name
      || !['host_index','host_snapshot'].includes(entry.turn_source)
      || (dispatch && (entry.source !== 'merged' || entry.turn_source !== 'host_index'))
      || !(entry.reusable || (dispatch && entry.slot === 'worker' && entry.busy))) return null;
  return hashThread(JSON.stringify([parent,entry.child_thread_id,entry.task_nonce,entry.workspace,
    entry.task_name,entry.slot,entry.observed_role,entry.model,entry.last_turn_id]));
}

export async function resolveSlotAllocation({
  parentThreadId,
  workspace = null,
  projectWorkspaces = {},
  workstream = null,
  slot = 'worker',
  role = null,
  executor = null,
  model = null,
  reasoning_effort: rawEffort = null,
  reasoningEffort = rawEffort,
  preferredEffort = null,
  profileId = null,
  continueOriginal = null,
  stateDir = undefined,
  env = process.env,
  dbPath = currentModelDatabasePath(env),
  Database = DatabaseSync,
  now = Date.now(),
  hotTtlSec = DEFAULT_HOT_TTL_SEC,
  includeSqlite = true,
} = {}) {
  const normalizedSlot = VALID_SLOTS.has(slot) ? slot : 'worker';
  const workspaceKey = normalizePathForMatch(workspace);
  const project = projectForWorkspace(workspaceKey, projectWorkspaces)?.[0];
  const workspaceProject = workspaceKey && sanitizeSlotTag(path.basename(workspaceKey) || 'project');
  const projectTaskName = workspaceProject
    ? 'workstream_' + (project || workspaceProject) + '_' + normalizedSlot.replace('-', '_')
    : null;
  const key = normalizeWorkstream(workstream);
  const effort = normalizeReasoningEffort(reasoningEffort);
  if (reasoningEffort != null && !effort) throw new Error('Invalid reasoning_effort');
  const base = {
    slot: normalizedSlot,
    ...(effort ? {requested_reasoning_effort:effort} : {}),
    ...(preferredEffort ? {preferred_reasoning_effort:normalizeReasoningEffort(preferredEffort)} : {}),
    ...(project ? { project_id: project } : {}),
    model,
    recommended_task_name: projectTaskName || key || canonicalSlotTaskName(normalizedSlot, model || executor || 'default'),
    reuse_child_thread_id: null,
    reuse_agent_path: null,
    reuse_task_nonce: null,
  };
  if (!parentThreadId || !workspaceKey) {
    return {...base, action: 'no_recommendation', reason: !parentThreadId ? 'no_parent_thread_id' : 'workspace_unconfirmed'};
  }

  const requestedRole = typeof role === 'string' && role.trim() ? role.trim() : null;
  const pool = await inspectSlotPool({
    parentThreadId, workspace, projectWorkspaces, stateDir, env, dbPath, Database, now, hotTtlSec, includeSqlite,
    collisionTarget: key ? {workstream: key, slot: normalizedSlot, role: requestedRole} : null,
  });
  if (!pool.registry_ok) {
    return {...base, action: 'report_existing_child_unconfirmed', reason: 'registry_unavailable'};
  }
  const pathCollision = pool.parentPathCollision;
  if (pathCollision) {
    return {...base, action: 'report_parent_path_collision', reason: 'native_task_path_already_owned',
      existing_child_thread_id: pathCollision.child_thread_id, existing_agent_path: pathCollision.agent_path,
      existing_workspace: pathCollision.workspace, existing_slot: pathCollision.slot, existing_role: pathCollision.role,
      existing_model: pathCollision.model};
  }
  const candidates = pool.entries.filter(entry => entry.source !== 'sqlite' && entry.slot === normalizedSlot);
  // Keep the original binding. A different effort never makes a slot vacant.
  function effortConflict(entry) {
    if (!effort || (entry.retire_reason && entry.retire_reason !== 'host_turn_unconfirmed')
        || !matchesExecutorAndModel(entry, {executor,model,profileId})) return null;
    const actual = entry.turn_source === 'host_snapshot' ? null : entry.reasoning_effort;
    if (actual === effort) return null;
    return {...base, ...turnFields(entry), existing_child_thread_id:entry.child_thread_id, existing_agent_path:entry.agent_path,
      existing_model:entry.model, existing_reasoning_effort:actual ?? null, reuse_workstream:entry.task_name,
      requires_host_confirmation:true, busy:entry.busy,
      action:actual ? 'report_effort_switch_unavailable' : 'report_existing_child_unconfirmed',
      reason:actual ? 'reasoning_effort_mismatch_no_inplace_switch' : 'reasoning_effort_unconfirmed'};
  }
  function modelConflict(entry, cross = false) {
    const conflict = {...base, ...turnFields(entry), requires_host_confirmation:true,
      action:'report_model_switch_unavailable', existing_child_thread_id:entry.child_thread_id,
      existing_agent_path:entry.agent_path || entry.observed_path, existing_model:entry.model,
      reuse_workstream:entry.task_name, ...(cross ? {cross_workstream_reuse:true} : {}),
      reason:cross ? 'chat_pool_model_mismatch_no_inplace_switch' : 'model_mismatch_no_inplace_switch'};
    const binding = originalBindingKey(entry,parentThreadId);
    if (!binding || !key || !NATIVE_EXECUTORS.has(executor) || profileId || model === entry.model
        || !registeredRoleMatches(entry.observed_role,requestedRole,normalizedSlot)
        || (effort && (entry.turn_source !== 'host_index' || effort !== entry.reasoning_effort))
        || pool.entries.some(other => other !== entry && (other.task_name === entry.task_name ||
          (other.slot === entry.slot && other.busy)))) return conflict;
    if (continueOriginal !== entry.child_thread_id) {
      return {...conflict, original_binding_option:{flag:'--continue-original', child_thread_id:entry.child_thread_id,
        model:entry.model, requires_live_check:true}};
    }
    return {...conflict, action:'followup_task',reason:'explicit_original_binding',
      requested_model:model, model:entry.model, model_changed:false, binding_key:binding,
      existing_reasoning_effort:entry.reasoning_effort, recommended_task_name:entry.task_name,
      reuse_child_thread_id:entry.child_thread_id, reuse_agent_path:entry.observed_path,
      reuse_workspace:entry.workspace, reuse_task_nonce:entry.task_nonce};
  }
  const sameWorkstream = key ? candidates.filter(entry => entry.task_name === key) : [];
  const busySameWorkstream = sameWorkstream.find(entry => entry.busy);
  if (busySameWorkstream) {
    return effortConflict(busySameWorkstream) ?? {...base, action: 'wait_existing_child', existing_child_thread_id: busySameWorkstream.child_thread_id,
      existing_agent_path: busySameWorkstream.agent_path, existing_model: busySameWorkstream.model,
      same_workstream: true, reason: 'existing_child_busy'};
  }

  // Keep affinity even if a tracked child is no longer eligible for automatic reuse.
  const [existing] = rankReuseCandidates(sameWorkstream);
  if (!existing) {
    // A provider change can preclude reuse but cannot vacate an occupied slot.
    const occupiedLane = candidates.filter(entry => entry.slot_explicit === true);
    const compatibleLane = occupiedLane.filter(entry =>
      !entry.role || registeredRoleMatches(entry.role, requestedRole, normalizedSlot));
    const busyOtherWorkstream = occupiedLane.find(entry => entry.busy);
    if (busyOtherWorkstream) {
      return effortConflict(busyOtherWorkstream) ?? {...base, action: 'wait_existing_child', existing_child_thread_id: busyOtherWorkstream.child_thread_id,
        existing_agent_path: busyOtherWorkstream.agent_path, existing_model: busyOtherWorkstream.model,
        reuse_workstream: busyOtherWorkstream.task_name,
        same_workstream: false, cross_workstream_reuse: true, reason: 'existing_child_busy'};
    }
    const reusableLane = rankReuseCandidates(compatibleLane.filter(entry => entry.reusable
      && model && executor && matchesExecutorAndModel(entry, {executor, model, profileId})));
    const reusable = reusableLane.find(entry => entry.task_name === projectTaskName) || reusableLane[0];
    if (reusable) {
      return effortConflict(reusable) ?? {
        ...base,
        existing_reasoning_effort: reusable.reasoning_effort ?? null,
        recommended_task_name: reusable.task_name || base.recommended_task_name,
        action: 'followup_task',
        requires_host_confirmation: true,
        reuse_child_thread_id: reusable.child_thread_id,
        reuse_agent_path: reusable.agent_path,
        reuse_workspace: reusable.workspace,
        reuse_task_nonce: reusable.task_nonce,
        reuse_workstream: reusable.task_name,
        existing_child_thread_id: reusable.child_thread_id,
        existing_model: reusable.model,
        idle_seconds: reusable.idle_seconds,
        cache_hot: reusable.cache_hot,
        ...turnFields(reusable),
        cross_workstream_reuse: true,
        reason: reusable.cache_hot ? 'chat_pool_hot_slot_available' : 'chat_pool_warm_slot_available',
      };
    }
    const incompatibleExisting = occupiedLane.find(entry => !entry.authority_fenced
      && !entry.reopen_authority_revoked
      && !TERMINAL_BAD_STATUSES.has(entry.status)
      && entry.model && entry.executor
      && model && executor
      && !matchesExecutorAndModel(entry, {executor, model, profileId}));
    if (incompatibleExisting) return modelConflict(incompatibleExisting,true);
    // A partial legacy record cannot displace a known binding or justify a new child.
    const unknownBinding = occupiedLane.find(entry => !entry.authority_fenced && !entry.reopen_authority_revoked
      && !TERMINAL_BAD_STATUSES.has(entry.status) && (!model || !executor || !entry.model || !entry.executor || !entry.task_nonce));
    if (unknownBinding) {
      return {...base, action:'report_existing_child_unconfirmed',
        reason:unknownBinding.task_nonce ? 'executor_identity_unconfirmed' : 'task_nonce_unconfirmed',
        existing_child_thread_id:unknownBinding.child_thread_id, existing_agent_path:unknownBinding.agent_path,
        reuse_workstream:unknownBinding.task_name, requires_host_confirmation:true};
    }
    const uncertain = occupiedLane.find(entry => !TERMINAL_BAD_STATUSES.has(entry.status));
    if (uncertain) return effortConflict(uncertain) ?? {...base, action:'report_existing_child_unconfirmed', reason:uncertain.retire_reason || 'role_or_status_unconfirmed',
      existing_child_thread_id:uncertain.child_thread_id, existing_agent_path:uncertain.agent_path,
      requires_host_confirmation:true, ...turnFields(uncertain)};
    const historical = pool.entries.find(entry => entry.source === 'sqlite' && entry.slot === normalizedSlot
      && (entry.task_name === key || entry.task_name === projectTaskName));
    if (historical) {
      return {...base, action: 'report_existing_child_unconfirmed', reason: 'historical_workstream_unconfirmed',
        existing_child_thread_id: historical.child_thread_id, existing_agent_path: historical.agent_path};
    }
    if (!key && !projectTaskName) return {...base, action: 'no_recommendation', reason: 'workstream_unconfirmed'};
    if (pool.host_inventory_unavailable) return {...base, action:'report_existing_child_unconfirmed', reason:'host_inventory_unavailable'};
    return {...base, action: 'spawn_agent', reason: 'no_existing_workstream_child'};
  }
  const existingInfo = {
    ...base,
    ...turnFields(existing),
    requires_host_confirmation: true,
    existing_child_thread_id: existing.child_thread_id,
    existing_agent_path: existing.agent_path,
    existing_model: existing.model,
  };
  if (existing.authority_fenced || existing.reopen_authority_revoked) {
    return {...existingInfo, action: 'report_existing_child_unconfirmed', reason: existing.retire_reason || 'authority_fenced'};
  }
  if (!model || !executor || !existing.model || !existing.executor) {
    return {...existingInfo, action: 'report_existing_child_unconfirmed', reason: 'executor_identity_unconfirmed'};
  }
  if (!matchesExecutorAndModel(existing, {executor, model, profileId})) {
    return modelConflict(existing);
  }
  const conflict = effortConflict(existing);
  if (conflict) return conflict;
  if (!existing.reusable) {
    return {...existingInfo, action: 'report_existing_child_unconfirmed', reason: existing.retire_reason || 'existing_child_not_reusable'};
  }
  return {
    ...base,
    existing_reasoning_effort: existing.reasoning_effort ?? null,
    action: 'followup_task',
    requires_host_confirmation: true,
    reuse_child_thread_id: existing.child_thread_id,
    recommended_task_name: existing.task_name || base.recommended_task_name,
    reuse_agent_path: existing.agent_path,
    reuse_workspace: existing.workspace,
    reuse_task_nonce: existing.task_nonce,
    idle_seconds: existing.idle_seconds,
    cache_hot: existing.cache_hot,
    ...turnFields(existing),
    reason: existing.cache_hot ? 'hot_slot_available' : 'warm_slot_available',
  };
}

function formatIdleShort(seconds) {
  if (seconds === null || seconds === undefined) return '?';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.round(seconds / 60)}m`;
}

function formatHandoffSnippet(summary) {
  if (typeof summary !== 'string' || !summary.trim()) return '';
  const clean = summary.replace(/\s+/g, ' ').trim();
  return clean.length > 56 ? `${clean.slice(0, 53)}...` : clean;
}

export async function buildSubagentResumeLedger({
  publishObservations = false,
  parentThreadId,
  workspace = null,
  projectWorkspaces = {},
  stateDir = undefined,
  env = process.env,
  dbPath = currentModelDatabasePath(env),
  Database = DatabaseSync,
  now = Date.now(),
  includeSqlite = true,
  availableTools = null,
  unsupportedEvidence = false,
} = {}) {
  const pool = await inspectSlotPool({
    publishObservations,
    parentThreadId,
    workspace,
    projectWorkspaces,
    stateDir,
    env,
    dbPath,
    Database,
    now,
    includeSqlite,
  });
  const resumeTargets = pool.entries.filter((e) => e.reusable);
  const fencedOrRevoked = pool.entries.filter((e) => e.retire_reason === 'authority_fenced' || e.retire_reason === 'authority_revoked');
  return {
    authority_fence_ok: pool.authority_fence_ok,
    resume_tool_availability: getResumeToolAvailability(availableTools, { unsupportedEvidence }),
    resume_targets: resumeTargets,
    fenced_or_revoked: fencedOrRevoked,
    busy_targets: pool.entries.filter((e) => e.busy),
    total: pool.total,
  };
}

export async function formatPoolSummaryForHook({
  computerUseOff = false,
  publishObservations = false,
  parentThreadId,
  workspace = null,
  projectWorkspaces = {},
  stateDir = undefined,
  env = process.env,
  dbPath = currentModelDatabasePath(env),
  Database = DatabaseSync,
  now = Date.now(),
  includeSqlite = true,
  availableTools = null,
  unsupportedEvidence = false,
} = {}) {
  if (!parentThreadId) return '';
  const ledger = await buildSubagentResumeLedger({
    publishObservations,
    parentThreadId,
    workspace,
    projectWorkspaces,
    stateDir,
    env,
    dbPath,
    Database,
    now,
    includeSqlite,
    availableTools,
    unsupportedEvidence,
  });

  if (!ledger.authority_fence_ok) {
    return '警告：子代理复用权威围栏异常（fail-closed），本轮不自动推荐历史子代理复用。';
  }
  if (ledger.resume_tool_availability === 'unavailable') {
    return '';
  }

  const bestBySlot = new Map();
  for (const entry of ledger.resume_targets) {
    if (computerUseOff && entry.slot === 'computer-use') continue;
    if (!normalizeWorkstream(entry.task_name)) continue;
    if (!bestBySlot.has(entry.slot)) {
      bestBySlot.set(entry.slot, entry);
    }
  }

  if (bestBySlot.size === 0) return '';

  const items = [];
  for (const slotName of ['worker', 'explorer', 'computer-use']) {
    const e = bestBySlot.get(slotName);
    if (!e) continue;
    const handle = e.agent_path || e.task_name || e.child_thread_id.slice(0, 12);
    const modelTag = (e.model || 'unknown') + (e.reasoning_effort ? '/' + e.reasoning_effort : '');
    const heat = e.cache_hot ? '热' : '暖';
    const handoff = formatHandoffSnippet(e.handoff_summary);
    const detail = handoff ? `${modelTag},${heat}${formatIdleShort(e.idle_seconds)};交接:${handoff}` : `${modelTag},${heat}${formatIdleShort(e.idle_seconds)}`;
    items.push(`${slotName}=${e.task_name} → ${handle}(${detail})`);
  }
  if (items.length === 0) return '';
  return `当前工作区的续用候选：${items.join(' | ')}。用宿主确认目标空闲且可续用后，同模型同工作线且符合明确指定的推理强度时优先 followup_task；模型改变且宿主不支持原地切模型时告知主会话，不自动新建或沿用旧模型。`;
}
