import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadRouterSettings, packagedLocalAppData } from "./native-api-settings.mjs";
import { currentModelDatabasePath } from "./native-current-model.mjs";
import {
  canonicalWorkspace, normalizePathForMatch, hashThread, resolveStateDir, withFileLock, writeJsonAtomic,
} from "./plugin-state.mjs";

export const AUTHORITY_FENCE_MAX_IDS = 512;
const FINISHED_STATUSES = new Set(["idle", "completed", "complete", "interrupted", "closed", "error", "failed", "context_exhausted"]);

export function authorityFencePath(stateDir) {
  return path.join(resolveStateDir(stateDir), "subagent-authority-fence.json");
}

/**
 * Durable fail-closed authority fence (adapted from Yeachan-Heo/oh-my-codex).
 * Any malformed or unreadable fence denies all reopen authority until cleared.
 */
export function readAuthorityFence(stateDir) {
  const file = authorityFencePath(stateDir);
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed?.ids)) return { ok: false, ids: new Set() };
    const clean = parsed.ids.filter((id) => typeof id === "string" && id.trim().length > 0);
    if (clean.length !== parsed.ids.length) return { ok: false, ids: new Set() };
    return { ok: true, ids: new Set(clean.map((id) => id.trim())) };
  } catch (error) {
    if (error.code === "ENOENT") return { ok: true, ids: new Set() };
    return { ok: false, ids: new Set() };
  }
}

export async function fenceChildAuthorities(childThreadIds, { stateDir, reason = "identity_untrusted" } = {}) {
  const ids = [...new Set((Array.isArray(childThreadIds) ? childThreadIds : []).map((v) => String(v || "").trim()).filter(Boolean))];
  if (!ids.length) return { ok: true, fenced: [] };
  const file = authorityFencePath(stateDir);
  const lock = `${file}.lock`;
  return withFileLock(lock, async () => {
    const existing = readAuthorityFence(stateDir);
    if (!existing.ok) return { ok: true, globalDenial: true, fenced: ids };
    const merged = [...new Set([...existing.ids, ...ids])].sort();
    if (merged.length > AUTHORITY_FENCE_MAX_IDS) {
      await writeJsonAtomic(file, { ids: "all", reason: "fence_capacity_exceeded", fenced_at: new Date().toISOString() });
      return { ok: true, globalDenial: true, fenced: merged };
    }
    await writeJsonAtomic(file, { ids: merged, reason: String(reason), fenced_at: new Date().toISOString() });
    return { ok: true, globalDenial: false, fenced: merged };
  });
}

export async function clearAuthorityFence(childThreadIds, { stateDir } = {}) {
  const file = authorityFencePath(stateDir);
  if (!existsSync(file)) return { cleared: false };
  const drop = new Set((Array.isArray(childThreadIds) ? childThreadIds : []).map((v) => String(v || "").trim()).filter(Boolean));
  if (!drop.size) return { cleared: false };
  const lock = `${file}.lock`;
  return withFileLock(lock, async () => {
    const existing = readAuthorityFence(stateDir);
    if (!existing.ok) return { cleared: false, globalDenialPreserved: true };
    const remaining = [...existing.ids].filter((id) => !drop.has(id)).sort();
    if (remaining.length === existing.ids.size) return { cleared: false };
    if (!remaining.length) {
      await unlink(file);
      return { cleared: true, remaining: [] };
    }
    await writeJsonAtomic(file, { ids: remaining, reason: "partial_clear", fenced_at: new Date().toISOString() });
    return { cleared: true, remaining };
  });
}

function assertReopenAuthorityAllowed(stateDir, childRecord, childThreadId, fence = readAuthorityFence(stateDir)) {
  if (childRecord?.reopen_authority_revoked === true) {
    throw new Error("This child's reopen authority has been revoked; follow-up is denied");
  }
  if (!fence.ok) {
    throw new Error("Subagent authority fence is unreadable or globally closed; follow-up is denied");
  }
  if (fence.ids.has(childThreadId)) {
    throw new Error("This child is blocked by the subagent authority fence; follow-up is denied");
  }
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function childId(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("childThreadId must be a non-empty string");
  return value.trim();
}

function parentId(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("parentThreadId must be a non-empty string");
  return value.trim();
}

function nonce(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{8,200}$/.test(value)) throw new Error("taskNonce must be a safe non-empty identifier");
  return value;
}

function normalizeBinding(binding) {
  if (binding === null || binding === undefined) return null;
  if (typeof binding !== "object" || Array.isArray(binding)) throw new Error("child executor binding must be an object");
  const executor = binding.executor;
  if (!["luna", "deepseek", "api"].includes(executor)) throw new Error("child executor binding must be luna, deepseek, or api");
  const model = typeof binding.model === "string" && binding.model.trim() ? binding.model.trim() : null;
  if (!model) throw new Error("child executor binding requires an exact model");
  if (executor === "api") {
    const profileId = binding.profileId;
    if (typeof profileId !== "string" || !/^[a-f0-9]{24}$/.test(profileId)) throw new Error("API child binding requires a 24-character lowercase profile id");
    if (binding.role !== `native_api_${profileId}`) throw new Error("API child role must match its immutable profile id");
    if (binding.providerId !== `api-native-${profileId}`) throw new Error("API child provider must match its immutable profile id");
    return { executor, profileId, model, role: binding.role, providerId: binding.providerId };
  }
  if (executor === "deepseek") {
    if (binding.role !== undefined && binding.role !== "native_deepseek") throw new Error("DeepSeek child role must be native_deepseek");
    return { executor, profileId: null, model, role: "native_deepseek", providerId: null };
  }
  if (binding.profileId !== undefined && binding.profileId !== null) throw new Error("Luna child binding cannot carry an API profile");
  return { executor, profileId: null, model, role: null, providerId: null };
}

function sameBinding(left, right) {
  return JSON.stringify(normalizeBinding(left)) === JSON.stringify(normalizeBinding(right));
}

async function sameWorkspace(original, requested) {
  const key = normalizePathForMatch(original);
  if (key && key === normalizePathForMatch(requested)) return true;
  // Accept filesystem aliases of the same directory. A project mapping alone
  // never transfers a writer lease to another checkout.
  return await canonicalWorkspace(original) === await canonicalWorkspace(requested);
}

function assertFollowupTargetAuthority(stateDir, owner, target, tasks) {
  const exact = Object.hasOwn(tasks, target) ? tasks[target] : null;
  if (exact && exact.owner !== owner) throw new Error("This child thread belongs to another parent chat");
  const matching = exact ? [exact] : Object.values(tasks).filter(task =>
    task.owner === owner && task.task_name && (target === task.task_name || target === `/root/${task.task_name}`));
  const fence = readAuthorityFence(stateDir);
  assertReopenAuthorityAllowed(stateDir, null, target, fence);
  for (const task of matching) {
    assertReopenAuthorityAllowed(stateDir, task, task.child_thread_id, fence);
  }
  return matching;
}

// Only the known Windows Codex package layout can identify a host registry.
// An explicit isolated root always wins, including in CLI fixture tests.
export function registryReadLocation(stateDir, env = process.env) {
  if (stateDir || env.SOL_LUNA_PLUGIN_STATE || !/[\\/]AC[\\/]#!sandbox\.[^\\/]+(?:[\\/]|$)/i.test(env.LOCALAPPDATA ?? '')) {
    return {stateDir:stateDir || env.SOL_LUNA_PLUGIN_STATE, redirected:false};
  }
  const local = packagedLocalAppData(env);
  return {stateDir:local && path.join(local, "sol-luna-deepseek-router", "plugin"), redirected:true};
}

export class NativeTasks {
  constructor({ stateDir } = {}) {
    this.stateDir = resolveStateDir(stateDir);
    this.file = path.join(this.stateDir, "native-tasks.json");
    this.lock = path.join(this.stateDir, "native-tasks.lock");
  }

  async _read({requireExisting = false} = {}) {
    if (requireExisting && !(await lstat(this.file)).isFile()) throw new Error("Native task registry is not a regular file");
    const value = await readJson(this.file);
    if (requireExisting && !value) throw new Error("Native task registry unavailable");
    if (!value) return { version: 1, tasks: {}, dispatches: {} };
    if (!value.tasks || typeof value.tasks !== "object" || Array.isArray(value.tasks)) {
      throw new Error("Native task state is corrupt; refusing to act");
    }
    if (value.dispatches !== undefined && (!value.dispatches || typeof value.dispatches !== 'object' || Array.isArray(value.dispatches))) {
      throw new Error("Native dispatch reservation state is corrupt; refusing to act");
    }
    value.dispatches ??= {};
    return value;
  }

  async _mutate(operation, beforeCommit) {
    return withFileLock(this.lock, async () => {
      const data = await this._read();
      const result = await operation(data);
      data.version = 1;
      data.updated_at = new Date().toISOString();
      if (beforeCommit) await beforeCommit(result);
      await writeJsonAtomic(this.file, data);
      return result;
    });
  }

  async begin({ parentThreadId, childThreadId, model, workspace = null, taskNonce = null, binding = null, slot = null, taskName = null, laneId = null, scope = null, handoffSummary = null }, {publishWriter} = {}) {
    const parent = parentId(parentThreadId);
    const child = childId(childThreadId);
    if (child.startsWith("/root/")) throw new Error("Use the native child thread ID, not its agent path");
    const task = taskNonce === null || taskNonce === undefined ? null : nonce(taskNonce);
    const normalizedBinding = normalizeBinding(binding);
    const normalizedSlot = typeof slot === "string" && ["worker", "explorer", "computer-use"].includes(slot.trim()) ? slot.trim() : null;
    const normalizedTaskName = typeof taskName === "string" && /^[a-z0-9_]{1,120}$/.test(taskName.trim()) ? taskName.trim() : null;
    const normalizedLaneId = typeof laneId === "string" && laneId.trim() ? laneId.trim().slice(0, 80) : null;
    const normalizedScope = typeof scope === "string" && scope.trim() ? scope.trim().slice(0, 120) : null;
    const normalizedHandoff = typeof handoffSummary === "string" && handoffSummary.trim()
      ? handoffSummary.replace(/\s+/g, " ").trim().slice(0, 240)
      : null;
    return this._mutate(async (data) => {
      const existing = data.tasks[child];
      if (existing && existing.owner !== hashThread(parent)) {
        throw new Error("This child thread belongs to another parent chat");
      }
      if (existing?.native_explorer || existing?.native_computer_use) throw new Error("A registered native explorer or desktop child cannot be rebound through a writer or gateway");
      if (existing?.writer_registration != null || (publishWriter && existing && !FINISHED_STATUSES.has(existing.status))) {
        throw new Error("An active writer must finish with its workspace lease before rebinding");
      }
      if (existing) {
        assertReopenAuthorityAllowed(this.stateDir, existing, child);
      } else {
        const fence = readAuthorityFence(this.stateDir);
        if (fence.ok && fence.ids.has(child)) {
          throw new Error("This child is blocked by the subagent authority fence; registration is denied");
        }
      }
      const immutable = existing?.binding ? normalizeBinding(existing.binding) : null;
      if (immutable && normalizedBinding && !sameBinding(immutable, normalizedBinding)) {
        throw new Error("This child's executor/profile binding is immutable and cannot be changed");
      }
      if (!immutable && normalizedBinding && existing?.model && existing.model !== normalizedBinding.model) {
        throw new Error("This child already has a different model; a late executor binding cannot change it");
      }
      const bound = immutable || normalizedBinding;
      if (immutable && typeof model === "string" && model !== immutable.model) {
        throw new Error("This child's model binding is immutable and cannot be changed");
      }
      if (existing?.task_nonce && task && existing.task_nonce !== task) {
        throw new Error("This child's task nonce cannot be changed");
      }
      if (existing?.model && model != null && existing.model !== model) {
        throw new Error("This child's model cannot be changed on follow-up");
      }
      if ((existing?.slot && normalizedSlot && existing.slot !== normalizedSlot)
          || (existing?.task_name && normalizedTaskName && existing.task_name !== normalizedTaskName)) {
        throw new Error("This child's slot and workstream cannot be changed on follow-up");
      }
      if (existing?.workspace && workspace != null && !await sameWorkspace(existing.workspace, workspace)) {
        throw new Error("This child's registered workspace cannot be changed on follow-up");
      }
      const owner = hashThread(parent);
      if (Object.values(data.tasks).some(row => row.child_thread_id !== child && row.owner === owner &&
          ((task && row.task_nonce === task) || (normalizedTaskName?.startsWith("workstream_") && row.task_name === normalizedTaskName)))) {
        throw new Error("This native workstream or task nonce is already bound to another child");
      }
      const gatewayBinding = bound && ['api', 'deepseek'].includes(bound.executor) ? bound : null;
      let gatewayReservation = null;
      if (gatewayBinding) {
        gatewayReservation = task ? data.dispatches[task] : null;
        if (!gatewayReservation) throw new Error('gateway child binding requires a matching pending dispatch intent');
        if (gatewayReservation.owner !== hashThread(parent) || gatewayReservation.executor !== gatewayBinding.executor
            || (gatewayBinding.executor === 'api' && gatewayReservation.profile_id !== gatewayBinding.profileId)
            || gatewayReservation.model !== gatewayBinding.model) {
          throw new Error('gateway dispatch intent does not match the child binding');
        }
        const reuseChildId = gatewayReservation.reuse_child_id || null;
        if (reuseChildId && reuseChildId !== child) throw new Error('gateway dispatch intent is linked to a different existing child');
        if (existing && !reuseChildId) throw new Error('an existing gateway child requires a fresh follow-up intent linked to that child');
        if (reuseChildId && !existing) throw new Error('follow-up intent references a child that is not registered to this parent');
        if (Object.values(data.tasks).some(record => record.task_nonce === task && record.child_thread_id !== child)) {
          throw new Error('gateway dispatch task nonce is already bound to a different child');
        }
      }
      if (task && !gatewayBinding && data.dispatches[task]) {
        throw new Error('a pending gateway dispatch nonce cannot be consumed by a non-gateway child');
      }
      const at = new Date().toISOString();
      const effectiveSlot = normalizedSlot || existing?.slot || null;
      const effectiveTaskName = normalizedTaskName || existing?.task_name || null;
      const effectiveLaneId = normalizedLaneId || existing?.lane_id || null;
      const effectiveScope = normalizedScope || existing?.scope || null;
      const effectiveHandoff = normalizedHandoff || existing?.handoff_summary || null;
      const registration = (Number(existing?.turn_count) || 0) + 1;
      data.tasks[child] = {
        child_thread_id: child,
        owner,
        task_nonce: existing?.task_nonce || task,
        model: bound ? bound.model : (typeof model === "string" ? model : existing?.model ?? null),
        ...(bound ? { binding: bound } : {}),
        ...(effectiveSlot ? { slot: effectiveSlot } : {}),
        ...(effectiveTaskName ? { task_name: effectiveTaskName } : {}),
        ...(effectiveLaneId ? { lane_id: effectiveLaneId } : {}),
        ...(effectiveScope ? { scope: effectiveScope } : {}),
        ...(effectiveHandoff ? { handoff_summary: effectiveHandoff } : {}),
        ...(existing?.reopen_authority_revoked ? {
          reopen_authority_revoked: true,
          ...(existing.reopen_authority_conflict_reason ? { reopen_authority_conflict_reason: existing.reopen_authority_conflict_reason } : {}),
        } : {}),
        turn_count: registration,
        ...(publishWriter ? {writer_registration: registration} : {}),
        workspace: existing?.workspace ?? workspace,
        status: "running",
        created_at: existing?.created_at ?? at,
        updated_at: at,
        last_used_at: at,
      };
      if (gatewayReservation) delete data.dispatches[task];
      return { ...data.tasks[child], owner: undefined };
    }, publishWriter);
  }

  async registerNativeRole({ parentThreadId, childThreadId, workspace, taskName, taskNonce, model, slot = "explorer" }) {
    const isDesktop = slot === "computer-use";
    if (!isDesktop && slot !== "explorer") throw new Error("Native role registration supports explorer or computer-use");
    const recordKey = isDesktop ? "native_computer_use" : "native_explorer";
    const allowedRoles = isDesktop ? ["worker", "default", "computer-use", "router_computer_use", null] : ["explorer"];
    if (isDesktop && !taskName?.endsWith("_computer_use") && model !== "gpt-6.1-terra") {
      throw new Error("Desktop registration requires a project computer_use workstream or a legacy Terra identity");
    }
    const parent = parentId(parentThreadId);
    const child = childId(childThreadId);
    const task = nonce(taskNonce);
    if (!/^workstream_[a-z0-9_]{1,48}$/.test(taskName || "")) throw new Error("Native role registration requires a stable workstream task name");
    if (typeof model !== "string" || !model.trim()) throw new Error("Native role registration requires the exact model");
    const requestedWorkspace = await canonicalWorkspace(workspace);
    const owner = hashThread(parent);
    const agentPath = `/root/${taskName}`;
    const { DatabaseSync } = await import("node:sqlite");

    return this._mutate(async (data) => {
      const existing = data.tasks[child];
      assertReopenAuthorityAllowed(this.stateDir, existing, child);
      if (existing && (existing.owner !== owner || !existing[recordKey])) {
        throw new Error("This child already has an incompatible registration");
      }
      if (data.dispatches[task] || Object.values(data.tasks).some(row =>
        row.child_thread_id !== child && (row.task_nonce === task ||
          (row.owner === owner && row.task_name === taskName)))) {
        throw new Error("This task nonce or native workstream is already bound or reserved");
      }
      let database;
      let metadata;
      try {
        database = new DatabaseSync(currentModelDatabasePath(), { readOnly: true, timeout: 200 });
        metadata = database.prepare(`
          SELECT child.model, child.model_provider, child.cwd, child.source, child.agent_role,
                 parent.model_provider AS parent_provider
          FROM thread_spawn_edges edge
          JOIN threads child ON child.id = edge.child_thread_id
          JOIN threads parent ON parent.id = edge.parent_thread_id
          WHERE edge.parent_thread_id = ? AND edge.child_thread_id = ? AND edge.status = 'open'
            AND child.archived = 0 AND child.agent_path = ?
        `).get(parent, child, agentPath);
      } catch {
        throw new Error("Codex could not verify native child ownership and identity in its local thread metadata");
      } finally {
        database?.close();
      }
      const provider = metadata?.model_provider;
      if (!metadata || !allowedRoles.includes(metadata.agent_role) || metadata.model !== model || !provider || provider !== metadata.parent_provider ||
          /^(?:api-native-|deepseek-native|native[-_]deepseek)/i.test(provider)) {
        throw new Error("No matching native child with the requested role, model and parent provider");
      }
      let spawnSource;
      try { spawnSource = JSON.parse(metadata.source)?.subagent?.thread_spawn; }
      catch { throw new Error("Codex child source metadata is invalid"); }
      if (spawnSource?.parent_thread_id !== parent || (spawnSource?.agent_role ?? null) !== metadata.agent_role ||
          spawnSource?.agent_path !== agentPath) {
        throw new Error("Codex child source does not match the requested parent, workstream or workspace");
      }
      // Only these non-writer registrations accept trusted project aliases.
      // Persist the host cwd and preserve the original nonce and lease scope.
      const hostWorkspace = await canonicalWorkspace(metadata.cwd);
      if (hostWorkspace !== requestedWorkspace) {
        const {projectWorkspaces} = await loadRouterSettings();
        if (!Object.values(projectWorkspaces).some(dirs =>
          dirs.includes(hostWorkspace) && dirs.includes(requestedWorkspace))) {
          throw new Error("Codex child workspace is outside the requested project mapping");
        }
      }
      if (existing) {
        if (existing.task_nonce !== task || existing.task_name !== taskName ||
            existing.model !== model || existing.workspace !== hostWorkspace ||
            existing.slot !== slot || existing[recordKey].provider_id !== provider) {
          throw new Error("Native child identity cannot be rebound");
        }
        return { ...existing, owner: undefined };
      }
      const at = new Date().toISOString();
      const registered = {
        child_thread_id: child,
        owner,
        task_nonce: task,
        task_name: taskName,
        [recordKey]: { provider_id: provider, agent_path: agentPath, ...(isDesktop ? { agent_role: metadata.agent_role } : {}) },
        model,
        slot,
        turn_count: 1,
        workspace: hostWorkspace,
        status: "running",
        created_at: at,
        updated_at: at,
        last_used_at: at,
      };
      data.tasks[child] = registered;
      return { ...registered, owner: undefined };
    });
  }

  async reserveDispatch({parentThreadId, taskNonce, executor, profileId = null, model, reuseChildThreadId = null}) {
    const owner = hashThread(parentId(parentThreadId));
    const task = nonce(taskNonce);
    if (!['api', 'deepseek'].includes(executor)) throw new Error('only gateway-backed executors can reserve dispatch');
    if (executor === 'api' && !/^[a-f0-9]{24}$/.test(profileId || '')) throw new Error('API dispatch reservation requires a profile id');
    if (executor === 'deepseek' && profileId !== null) throw new Error('DeepSeek dispatch reservation cannot have an API profile');
    if (typeof model !== 'string' || !model.trim()) throw new Error('dispatch reservation requires an exact model');
    const reuseChild = reuseChildThreadId === null ? null : childId(reuseChildThreadId);
    return this._mutate(data => {
      const existing = data.dispatches[task];
      if (existing) throw new Error('dispatch task nonce already has a pending intent; duplicate gates cannot share it');
      const nonceRecords = Object.values(data.tasks).filter(record => record.task_nonce === task);
      if (reuseChild) {
        const child = data.tasks[reuseChild];
        if (!child || child.child_thread_id !== reuseChild || child.owner !== owner || (child.task_nonce && child.task_nonce !== task)) {
          throw new Error('follow-up intent requires the exact existing child, owner, and task nonce');
        }
        assertReopenAuthorityAllowed(this.stateDir, child, reuseChild);
        if (nonceRecords.some(record => record.child_thread_id !== reuseChild)) {
          throw new Error('task nonce is already bound to a different child');
        }
        const prior = child.binding ? normalizeBinding(child.binding) : null;
        if (prior && (prior.executor !== executor || prior.profileId !== profileId || prior.model !== model.trim())) {
          throw new Error('follow-up intent does not match the existing child executor binding');
        }
        if (!prior && child.model !== model.trim()) throw new Error('follow-up intent does not match the existing child model');
        if (Object.values(data.dispatches).some(intent => intent.reuse_child_id === reuseChild)) {
          throw new Error('this child already has a pending follow-up intent');
        }
      } else if (nonceRecords.length) {
        throw new Error('dispatch task nonce is already bound; follow-up must name the existing child');
      }
      const reservation = {owner, task_nonce: task, executor, profile_id: profileId, model: model.trim(),
        ...(reuseChild ? {reuse_child_id: reuseChild} : {}), state: 'pending', created_at: new Date().toISOString()};
      data.dispatches[task] = reservation;
      return {...reservation, owner: undefined};
    });
  }

  async cancelDispatch({parentThreadId, taskNonce}) {
    const owner = hashThread(parentId(parentThreadId));
    const task = nonce(taskNonce);
    return this._mutate(data => {
      const existing = data.dispatches[task];
      if (!existing) return {cancelled: false, missing: true};
      if (existing.owner !== owner) throw new Error('dispatch reservation belongs to another parent chat');
      const activeChildren = Object.values(data.tasks).filter(record => record.task_nonce === task
        && !['idle', 'completed', 'error', 'interrupted', 'context_exhausted', 'closed'].includes(record.status));
      if (activeChildren.length && (!existing.reuse_child_id
          || activeChildren.some(record => record.child_thread_id !== existing.reuse_child_id))) {
        throw new Error('dispatch reservation is already bound to an active child; refusing cancellation');
      }
      delete data.dispatches[task];
      return {cancelled: true};
    });
  }

  async finish({ parentThreadId, childThreadId, status = "completed", handoffSummary = null, scope = null, writer = null }) {
    const parent = parentId(parentThreadId);
    const child = childId(childThreadId);
    if (!FINISHED_STATUSES.has(status)) {
      throw new Error("A terminal task status is required to finish a child");
    }
    const normalizedHandoff = typeof handoffSummary === "string" && handoffSummary.trim()
      ? handoffSummary.replace(/\s+/g, " ").trim().slice(0, 240)
      : null;
    const normalizedScope = typeof scope === "string" && scope.trim()
      ? scope.trim().slice(0, 120)
      : null;
    return this._mutate(async (data) => {
      const existing = data.tasks[child];
      if (!existing || existing.owner !== hashThread(parent)) throw new Error("This child thread belongs to another parent chat");
      if (writer && (existing.child_thread_id !== child || existing.task_nonce !== writer.task_nonce ||
          existing.status !== "running" || existing.writer_registration !== writer.registration ||
          existing.turn_count !== writer.registration ||
          !existing.workspace || !await sameWorkspace(existing.workspace, writer.workspace))) {
        throw new Error("Writer registration does not match the lease");
      }
      if (existing.writer_registration != null && existing.writer_registration !== writer?.registration) {
        throw new Error("An active writer requires finish with the matching workspace lease");
      }
      delete existing.writer_registration;
      const wasFinished = FINISHED_STATUSES.has(existing.status);
      existing.status = status;
      existing.updated_at = new Date().toISOString();
      if (normalizedHandoff) existing.handoff_summary = normalizedHandoff;
      if (normalizedScope) existing.scope = normalizedScope;
      // A duplicate receipt for the previous run cannot consume a new dispatch.
      if (!wasFinished) {
        for (const [task, intent] of Object.entries(data.dispatches)) {
          if (intent?.owner === existing.owner && intent.reuse_child_id === child) delete data.dispatches[task];
        }
      }
      return { ...existing, owner: undefined };
    });
  }

  async revokeReopenAuthority({ parentThreadId, childThreadId, reason = "identity_untrusted" }) {
    const parent = parentId(parentThreadId);
    const child = childId(childThreadId);
    const normalizedReason = String(reason || "identity_untrusted").slice(0, 120);
    const updated = await this._mutate((data) => {
      const existing = data.tasks[child];
      if (!existing || existing.owner !== hashThread(parent)) throw new Error("This child thread belongs to another parent chat");
      existing.reopen_authority_revoked = true;
      existing.reopen_authority_conflict_reason = normalizedReason;
      existing.updated_at = new Date().toISOString();
      for (const [task, intent] of Object.entries(data.dispatches)) {
        if (intent?.owner === existing.owner && intent.reuse_child_id === child) {
          delete data.dispatches[task];
        }
      }
      return { ...existing, owner: undefined };
    });
    await fenceChildAuthorities([child], { stateDir: this.stateDir, reason: normalizedReason });
    return updated;
  }

  async assertOwner(childThreadId, parentThreadId) {
    const data = await this._read();
    const task = data.tasks[childId(childThreadId)];
    if (!task || task.owner !== hashThread(parentId(parentThreadId))) throw new Error("This child thread belongs to another parent chat");
    return { ...task, owner: undefined };
  }

  async checkFollowupTarget(parentThreadId, target) {
    const owner = hashThread(parentId(parentThreadId));
    const { tasks } = await this._read();
    assertFollowupTargetAuthority(this.stateDir, owner, target, tasks);
  }

  // Hook callers need both checks for a follow-up event. Read the task
  // registry once so target authority and current-thread child detection use
  // the same authoritative snapshot.
  async checkFollowupTargetAndChild(parentThreadId, target, currentThreadId, {computerUseOff = false} = {}) {
    const owner = hashThread(parentId(parentThreadId));
    const child = childId(currentThreadId);
    const { tasks } = await this._read();
    const matches = assertFollowupTargetAuthority(this.stateDir, owner, target, tasks);
    if (computerUseOff) {
      const {inferSlot} = await import('./native-slot-pool.mjs');
      if (inferSlot({taskName: target}) === 'computer-use' || matches.some(task => inferSlot({
        explicitSlot: task.slot, taskName: task.task_name, model: task.binding?.model ?? task.model,
      }) === 'computer-use')) {
        throw Object.assign(new Error('Computer-use dispatch disabled'), {code: 'COMPUTER_USE_DISABLED'});
      }
    }
    const current = tasks[child];
    return Boolean(current && current.child_thread_id === child);
  }

  async owned(parentThreadId, options) {
    const owner = hashThread(parentId(parentThreadId));
    const data = await this._read(options);
    return Object.values(data.tasks)
      .filter((task) => task.owner === owner)
      .map((task) => ({ ...task, owner: undefined }));
  }

  async binding({ parentThreadId, childThreadId }) {
    const task = await this.assertOwner(childThreadId, parentThreadId);
    return task.binding ? normalizeBinding(task.binding) : null;
  }

  async hasChild(childThreadId) {
    const child = childId(childThreadId);
    const data = await this._read();
    const task = data.tasks[child];
    return Boolean(task && task.child_thread_id === child);
  }

  async list() {
    const data = await this._read();
    return Object.values(data.tasks).map(task => ({...task, owner: undefined}));
  }

  async hasActiveGatewayExecutions() {
    const data = await this._read();
    if (Object.values(data.dispatches).some(dispatch => ['api', 'deepseek'].includes(dispatch?.executor))) return true;
    return Object.values(data.tasks).some(task => {
      const executor = task.binding?.executor;
      const legacyDeepseek = !executor && typeof task.model === 'string' && /deepseek/i.test(task.model);
      const gatewayExecutor = executor === 'deepseek' || executor === 'api' || legacyDeepseek;
      return gatewayExecutor && !FINISHED_STATUSES.has(task.status);
    });
  }
}

export class NativeWriterLease {
  constructor({ stateDir } = {}) {
    this.stateDir = resolveStateDir(stateDir);
    this.directory = path.join(this.stateDir, "native-leases");
  }

  async _paths(workspace) {
    const canonical = await canonicalWorkspace(workspace);
    const key = createHash("sha256").update(canonical).digest("hex");
    return {
      canonical,
      lease: path.join(this.directory, `${key}.json`),
      guard: path.join(this.directory, `${key}.guard`),
    };
  }

  async reserve({ workspace, parentThreadId, taskNonce = randomUUID() }) {
    const owner = hashThread(parentId(parentThreadId));
    const task = nonce(taskNonce);
    const paths = await this._paths(workspace);
    return withFileLock(paths.guard, async () => {
      const existing = await readJson(paths.lease);
      const at = new Date().toISOString();
      const lease = {
        version: 2,
        workspace: paths.canonical,
        owner,
        task_nonce: task,
        state: "reserved",
        child_thread_id: null,
        created_at: at,
        updated_at: at,
      };
      if (existing) {
        const conflict = () => new Error(`Workspace is already reserved by another native task in ${paths.canonical}; original completed registration not confirmed`);
        if (existing.version !== 2 || existing.owner !== owner || existing.workspace !== paths.canonical) throw conflict();
        if (existing.task_nonce === task) {
          if (existing.state === "active" && !Object.hasOwn(existing,"registration")) {
            throw new Error("Legacy writer is already bound. Verify the original completed child with reconcile-legacy before reserving again");
          }
          return { ...existing, owner: undefined };
        }
        // A legacy bind could publish an active lease before rejecting a changed
        // nonce. Only the original completed worker can reclaim that exact case.
        if (existing.state !== "active" || !existing.child_thread_id || !existing.task_nonce ||
            Object.hasOwn(existing, "registration")) throw conflict();
        const registry = new NativeTasks({stateDir:this.stateDir});
        return withFileLock(registry.lock, async () => {
          const {tasks, dispatches} = await registry._read({requireExisting:true});
          const child = existing.child_thread_id;
          const row = tasks[child];
          const collisions = new Set([task, nonce(existing.task_nonce)]);
          if (!row || row.child_thread_id !== child || row.owner !== owner || row.slot !== "worker" ||
              row.task_nonce !== task || row.status !== "completed" || row.writer_registration != null ||
              row.native_explorer || row.native_computer_use || row.reopen_authority_revoked ||
              !row.workspace || !await sameWorkspace(row.workspace, paths.canonical) ||
              Object.entries(dispatches).some(([key, intent]) => collisions.has(key) || intent?.reuse_child_id === child) ||
              Object.values(tasks).some(other => other !== row && collisions.has(other.task_nonce))) throw conflict();
          assertReopenAuthorityAllowed(this.stateDir, row, child);
          await writeJsonAtomic(paths.lease, lease);
          return { ...lease, owner:undefined, recovered_conflicting_binding:true };
        });
      }
      await writeJsonAtomic(paths.lease, lease);
      return { ...lease, owner: undefined };
    });
  }

  // Explicit parent repair only. Never run on a hook, roster read or board poll.
  // The old worker's authority cannot move to a new nonce, model or worktree.
  async reconcileLegacy({workspace, parentThreadId, childThreadId}) {
    const parent = parentId(parentThreadId);
    const owner = hashThread(parent);
    const id = childId(childThreadId);
    const paths = await this._paths(workspace);
    const registry = new NativeTasks({stateDir:this.stateDir});
    const {readSqliteChildren, readTurnObservations, legacyWorkerMatches} = await import("./native-slot-pool.mjs");
    return withFileLock(paths.guard, () => withFileLock(registry.lock, async () => {
      const data = await registry._read({requireExisting:true});
      const {tasks,dispatches} = data;
      const lease = await readJson(paths.lease);
      const dbPath = currentModelDatabasePath();
      const [child] = readSqliteChildren({parentThreadId:parent,dbPath,checkLegacyPaths:true,childThreadId:id});
      const alias = child?.agent_path;
      if (!alias || (Object.hasOwn(tasks,id) && Object.hasOwn(tasks,alias))) {
        throw new Error("Missing or conflicting native worker identity");
      }
      const key = Object.hasOwn(tasks,id) ? id : alias;
      const row = tasks[key];
      if (!legacyWorkerMatches(row,child) || row.owner !== owner || row.child_thread_id !== key ||
          await canonicalWorkspace(row.workspace) !== paths.canonical ||
          await canonicalWorkspace(child.cwd) !== paths.canonical) {
        throw new Error("Unique completed native worker registration not confirmed");
      }
      const task = nonce(row.task_nonce);
      const name = alias.slice(6);
      if (Object.values(tasks).some(t => t !== row && (t.task_nonce === task ||
          [id,alias].includes(t.child_thread_id) || (t.owner === owner && t.task_name === name))) ||
          Object.entries(dispatches).some(([k,d]) => k === task || [id,alias].includes(d?.reuse_child_id))) {
        throw new Error("Registration collision or pending dispatch");
      }
      const turn = readTurnObservations([child],dbPath).get(id);
      if (!turn?.verified_end || turn.last_turn_status !== "completed" ||
          !Number.isSafeInteger(turn.completed_at) || turn.completed_at <= 0 ||
          !(Date.parse(row.updated_at) >= turn.completed_at * 1000) ||
          !Number.isSafeInteger(row.turn_count) || row.turn_count < 1 || turn.total < row.turn_count) {
        throw new Error("No verified completed latest host turn for this worker");
      }
      if (lease) {
        const updated = Date.parse(lease.updated_at);
        if (key !== id || lease.version !== 2 || lease.state !== "active" || lease.owner !== owner ||
            lease.child_thread_id !== id || lease.task_nonce !== task || lease.workspace !== paths.canonical ||
            Object.hasOwn(lease,"registration") || !(Date.parse(lease.created_at) <= updated) ||
            !(updated <= Date.parse(row.updated_at)) || !(updated <= turn.completed_at * 1000 + 999) ||
            !(await lstat(paths.lease)).isFile()) throw new Error("Cannot retire this writer lease");
      }
      const fence = readAuthorityFence(this.stateDir);
      for (const target of [parent,alias,id]) assertReopenAuthorityAllowed(this.stateDir,row,target,fence);
      const changed = key !== id || !row.task_name || !row.slot;
      if (changed) {
        delete tasks[key];
        tasks[id] = {...row,child_thread_id:id,task_name:name,slot:"worker"};
        data.updated_at = new Date().toISOString();
        await writeJsonAtomic(registry.file,data);
      }
      // Commit the registry first. On interruption the original lease remains
      // blocking, and a second invocation must pass every check again.
      if (lease) await unlink(paths.lease);
      return {child_thread_id:id,task_name:name,registration_updated:changed,
        retired_legacy_lease:Boolean(lease),confirmed_turn_id:turn.last_turn_id};
    }));
  }

  // Lock order for both operations: workspace lease, then native registry.
  async _withWriter({ workspace, parentThreadId, taskNonce, childThreadId }, operation) {
    const owner = hashThread(parentId(parentThreadId));
    const task = nonce(taskNonce);
    const child = childId(childThreadId);
    const paths = await this._paths(workspace);
    return withFileLock(paths.guard, async () => {
      const existing = await readJson(paths.lease);
      if (!existing || existing.version !== 2 || existing.owner !== owner || existing.task_nonce !== task || existing.workspace !== paths.canonical) {
        throw new Error("The workspace reservation changed before the native child was bound; refusing to continue");
      }
      if (existing.child_thread_id && existing.child_thread_id !== child) {
        throw new Error("This writer reservation is already bound to another child");
      }
      return operation(paths, existing, child);
    });
  }

  async bind(identity, registration = null) {
    if (childId(identity.childThreadId).startsWith("/root/")) throw new Error("Use the native child thread ID, not its agent path");
    return this._withWriter(identity, async (paths, existing, child) => {
      if (!registration && existing.state === "active" && existing.child_thread_id === child) {
        return { ...existing, owner:undefined };
      }
      if (existing.state !== "reserved" || existing.child_thread_id !== null || Object.hasOwn(existing,"registration")) {
        throw new Error("This writer is already bound or its reservation is invalid");
      }
      const next = { ...existing, child_thread_id:child, state:"active", updated_at:new Date().toISOString() };
      if (!registration) {
        await writeJsonAtomic(paths.lease, next);
        return { ...next, owner:undefined };
      }
      // Both locks cover validation, publication and registry commit. The
      // workspace guard remains held during rollback if either write fails.
      const publishWriter = async record => {
        const number = record.writer_registration;
        if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid writer registration");
        next.registration = number;
        await writeJsonAtomic(paths.lease, next);
      };
      try {
        const task = await new NativeTasks({stateDir:this.stateDir}).begin({
          ...registration, parentThreadId:identity.parentThreadId, childThreadId:child,
          workspace:paths.canonical, taskNonce:existing.task_nonce,
        }, {publishWriter});
        return {task, writer:{ ...next, owner:undefined }};
      } catch (error) {
        const current = await readJson(paths.lease);
        if (isDeepStrictEqual(current, existing) || isDeepStrictEqual(current, next)) await unlink(paths.lease);
        throw error;
      }
    });
  }

  async finish(identity, receipt = {}) {
    return this._withWriter(identity, async (paths, existing, child) => {
      if (existing.state !== "active" || existing.child_thread_id !== child) {
        throw new Error("Only the active writer can finish this reservation");
      }
      // Nonces are deliberately stable. A later binding of the same child
      // requires its own receipt to distinguish old unversioned callbacks.
      if (!Number.isSafeInteger(existing.registration) || existing.registration < 1 ||
          ((existing.registration > 1 || receipt.registration !== undefined)
           && String(existing.registration) !== String(receipt.registration))) {
        throw new Error("Use --registration with writer.registration from the matching bind receipt");
      }
      const task = await new NativeTasks({stateDir:this.stateDir}).finish({
        ...receipt, parentThreadId:identity.parentThreadId, childThreadId:child, writer:existing,
      });
      await unlink(paths.lease);
      return {task, released:true};
    });
  }

  async release({ workspace, parentThreadId, taskNonce }) {
    const owner = hashThread(parentId(parentThreadId));
    const task = nonce(taskNonce);
    const paths = await this._paths(workspace);
    return withFileLock(paths.guard, async () => {
      const existing = await readJson(paths.lease);
      if (!existing || existing.version !== 2 || existing.workspace !== paths.canonical ||
          existing.owner !== owner || existing.task_nonce !== task || Object.hasOwn(existing, "registration")) return false;
      await unlink(paths.lease).catch((error) => { if (error.code !== "ENOENT") throw error; });
      return true;
    });
  }

  async confirmsWriter(parent, entry) {
    if (entry.status !== "running" || !Number.isSafeInteger(entry.writer_registration)) return false;
    const paths = await this._paths(entry.workspace);
    const lease = await readJson(paths.lease);
    return lease?.version === 2 && lease.state === "active" && lease.workspace === paths.canonical
      && lease.owner === hashThread(parentId(parent)) && lease.registration === entry.writer_registration
      && lease.child_thread_id === entry.child_thread_id && lease.task_nonce === entry.task_nonce;
  }

  async get(workspace) {
    const paths = await this._paths(workspace);
    const value = await readJson(paths.lease);
    return value ? { ...value, owner: undefined } : null;
  }
}

function trustedParent() {
  const value = process.env.CODEX_THREAD_ID?.trim() || process.env.CODEX_SESSION_ID?.trim();
  if (!value) throw new Error("CODEX_THREAD_ID or CODEX_SESSION_ID is required; ownership must come from the trusted Codex environment, not an arbitrary --parent argument");
  return value;
}

async function main(argv) {
  if (argv.includes("--parent")) {
    throw new Error("--parent is not accepted; ownership comes only from the trusted CODEX_THREAD_ID environment");
  }
  const command = argv[0];
  const get = (name) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const stateDir = get("state-dir");
  const workspace = get("workspace");
  const taskNonce = get("task-nonce");
  const taskNonceAt = argv.indexOf("--task-nonce");
  if (taskNonceAt >= 0 && (argv[taskNonceAt + 1] === undefined || argv[taskNonceAt + 1].startsWith("--"))) {
    throw new Error("--task-nonce must be followed by a safe non-empty value, not another flag");
  }
  const parent = trustedParent();
  const location = registryReadLocation(stateDir);
  if (location.redirected && !["who", "binding", "pool"].includes(command)) {
    throw new Error("Use the original Codex host context for this update. Refusing to create a private sandbox registry or lease.");
  }
  if (command === "reconcile-legacy") {
    const result = await new NativeWriterLease({stateDir}).reconcileLegacy({
      workspace,parentThreadId:parent,childThreadId:get("child"),
    });
    process.stdout.write(JSON.stringify(result)+"\n");
    return;
  }
  if (command === "reserve") {
    const resolvedNonce = taskNonce || randomUUID();
    const lease = await new NativeWriterLease({ stateDir }).reserve({ workspace, parentThreadId: parent, taskNonce: resolvedNonce });
    let gitAuditRecorded = false;
    if (argv.includes("--git-audit") && workspace) {
      const { getGitStatusMap } = await import("./git-audit.mjs");
      const beforeMap = getGitStatusMap(workspace);
      if (beforeMap) {
        const auditPath = path.join(resolveStateDir(stateDir), "git-audits", `${createHash("sha256").update(resolvedNonce).digest("hex")}.json`);
        await writeJsonAtomic(auditPath, { workspace, task_nonce: resolvedNonce, before_map: beforeMap, created_at: new Date().toISOString() });
        gitAuditRecorded = true;
      }
    }
    process.stdout.write(`${JSON.stringify({ parent, writer: lease, ...(gitAuditRecorded ? { git_audit_recorded: true } : {}) })}\n`);
    return;
  }
  if (command === "bind") {
    const child = get("child");
    const bindingValues = {
      executor: get("executor"),
      profileId: get("profile-id"),
      role: get("role"),
      providerId: get("provider-id"),
      model: get("model"),
    };
    const hasBinding = ["executor", "profile-id", "role", "provider-id"].some((name) => bindingValues[name] !== undefined);
    const {task, writer} = await new NativeWriterLease({ stateDir }).bind({
      workspace, parentThreadId: parent, taskNonce, childThreadId: child,
    }, {
      model: get("model"),
      slot: get("slot"),
      taskName: get("task-name"),
      binding: hasBinding ? bindingValues : null,
    });
    process.stdout.write(`${JSON.stringify({ task, writer })}\n`);
    return;
  }
  if (command === "record-native") {
    const task = await new NativeTasks({ stateDir }).registerNativeRole({ parentThreadId: parent, slot: get("slot"),
      childThreadId: get("child"), workspace, taskNonce, taskName: get("task-name"), model: get("model") });
    process.stdout.write(`${JSON.stringify({ task })}\n`);
    return;
  }
  if (command === "record") {
    const executor = get("executor") || "api";
    if (!new Set(["api", "deepseek"]).has(executor)) throw new Error("record is only for a gateway-backed read-only child binding");
    const child = get("child");
    const profileId = executor === "api" ? get("profile-id") : null;
    const model = get("model");
    const task = await new NativeTasks({ stateDir }).begin({
      parentThreadId: parent,
      childThreadId: child,
      model,
      workspace,
      taskNonce,
      slot: get("slot") || "explorer",
      taskName: get("task-name"),
      binding: executor === "api"
        ? {executor, profileId, role: get("role"), providerId: get("provider-id"), model}
        : {executor, role: "native_deepseek", model},
    });
    process.stdout.write(`${JSON.stringify({ task })}\n`);
    return;
  }
  if (command === "complete") {
    const child = get("child");
    const task = await new NativeTasks({ stateDir }).finish({
      parentThreadId: parent,
      childThreadId: child,
      status: get("status") || "completed",
      handoffSummary: get("handoff-summary"),
      scope: get("scope"),
    });
    const {finalizePendingDisable} = await import("./native-execution-lifecycle.mjs");
    const cleanup = await finalizePendingDisable({stateDir});
    process.stdout.write(`${JSON.stringify({ task, ...(cleanup.stopped === false && cleanup.skipped !== true && cleanup.deferred !== true ? {cleanup} : {}) })}\n`);
    return;
  }
  if (command === "finish") {
    const child = get("child");
    const {task, released} = await new NativeWriterLease({ stateDir }).finish({
      workspace, parentThreadId: parent, taskNonce, childThreadId: child,
    }, {
      registration: get("registration"),
      status: get("status") || "completed",
      handoffSummary: get("handoff-summary"),
      scope: get("scope"),
    });
    let gitAudit = null;
    if (workspace && taskNonce) {
      const auditPath = path.join(resolveStateDir(stateDir), "git-audits", `${createHash("sha256").update(taskNonce).digest("hex")}.json`);
      const prior = await readJson(auditPath).catch(() => null);
      if (prior?.before_map) {
        const { computeGitDelta } = await import("./git-audit.mjs");
        gitAudit = computeGitDelta(workspace, prior.before_map);
        await unlink(auditPath).catch(() => {});
      }
    }
    const {finalizePendingDisable} = await import("./native-execution-lifecycle.mjs");
    const cleanup = await finalizePendingDisable({stateDir});
    process.stdout.write(`${JSON.stringify({ task, released, ...(gitAudit ? { git_audit: gitAudit } : {}), ...(cleanup.stopped === false && cleanup.skipped !== true && cleanup.deferred !== true ? {cleanup} : {}) })}\n`);
    return;
  }
  if (command === "pool") {
    const { inspectSlotPool, resolveSlotAllocation } = await import("./native-slot-pool.mjs");
    const slot = get("slot");
    const model = get("model");
    const executor = get("executor");
    const profileId = get("profile-id");
    const {projectWorkspaces} = await loadRouterSettings();
    const pool = await inspectSlotPool({ parentThreadId: parent, workspace, stateDir, projectWorkspaces });
    const allocation = slot
      ? await resolveSlotAllocation({ parentThreadId: parent, workspace, projectWorkspaces, workstream: get("workstream"), slot, model, executor, profileId, stateDir })
      : null;
    process.stdout.write(`${JSON.stringify({ pool, ...(allocation ? { allocation } : {}) })}\n`);
    return;
  }
  if (command === "dispatch-cancel") {
    const task = await new NativeTasks({stateDir}).cancelDispatch({parentThreadId: parent, taskNonce});
    const {finalizePendingDisable} = await import("./native-execution-lifecycle.mjs");
    const cleanup = await finalizePendingDisable({stateDir});
    process.stdout.write(`${JSON.stringify({task, ...(cleanup.stopped === false && cleanup.skipped !== true && cleanup.deferred !== true ? {cleanup} : {})})}\n`);
    return;
  }
  if (command === "who" || command === "binding") {
    if (location.redirected && !location.stateDir) throw new Error("Host registry unavailable");
    const tasks = new NativeTasks({stateDir:location.stateDir});
    const result = command === "who"
      ? {owned:await tasks.owned(parent, {requireExisting:location.redirected})}
      : {binding:await tasks.binding({parentThreadId:parent, childThreadId:get("child")})};
    process.stdout.write(JSON.stringify(result) + "\n");
    return;
  }
  throw new Error("usage: native-state.mjs <reserve|bind|finish|record|record-native|complete|dispatch-cancel|who|binding> --workspace PATH [--slot SLOT] [--task-name NAME] [--task-nonce ID] [--child ID] [--registration NUMBER] [--model MODEL] [--executor NAME --profile-id ID --role ROLE --provider-id ID] [--state-dir PATH]");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
