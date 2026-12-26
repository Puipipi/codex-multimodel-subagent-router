#!/usr/bin/env node
/**
 * Codex hook adapter for the Sol/Luna/DeepSeek peak-valley router.
 *
 * The hook is deliberately small and local:
 * - It imports `decideRoute` from route.mjs; it never spawns a child process,
 *   calls a model, or touches the network.
 * - It evaluates the published schedule at hook time. There is no timer, so an
 *   idle chat is never woken and no stale backlog is queued.
 * - It adds one short delegation reminder per host turn_id, independently of
 *   route changes. UserPromptSubmit normally wins; a spawn or follow-up can fill a missed
 *   submission. Legacy payloads without turn_id retain change-only notices.
 *   Atomic per-session state and a lock deduplicate concurrent events.
 *
 * Identity limitations:
 * - A nonempty host agent_id identifies a native child, including default-role
 *   and same-model children. Explicit legacy child roles remain supported;
 *   model names alone never establish child identity.
 * - Manual route overrides are stored by route.mjs under the ID passed with
 *   `--session` (commonly `CODEX_THREAD_ID`). Hook `session_id` is not proven
 *   to be the same value on every Codex build. Override lookup therefore
 *   prefers `CODEX_THREAD_ID` when the hook process inherits it, and falls back
 *   to the hook `session_id`. Hook notification state always uses the hook
 *   `session_id`.
 * - `additionalContext` is model-visible context, not a guaranteed UI banner.
 *   It is delivered on the next submission, spawn or follow-up, so an
 *   idle chat receives nothing until the user or a tool resumes work.
 * - The notice reports the router's schedule decision. It does not verify the
 *   configured DSH provider/model or that the official DeepSeek endpoint is in
 *   use; that remains the caller's responsibility before claiming valley
 *   pricing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUPPORTED_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse']);
// Agent is a host matcher alias for spawn_agent. V2 also sends flattened names.
const DELEGATION_TOOL = /^(?:collaboration(?:__|::|[.:/_-])?)?(spawn_agent|followup_task)$/;
function delegationTool(toolName) {
  if (toolName === 'Agent') return 'spawn_agent';
  return typeof toolName === 'string' ? DELEGATION_TOOL.exec(toolName)?.[1] : undefined;
}

export function isSpawnAgentTool(toolName) {
  return delegationTool(toolName) === 'spawn_agent';
}

async function loadSlotPoolModule() {
  try {
    return await import('./native-slot-pool.mjs');
  } catch {
    return null;
  }
}
const STATE_VERSION = 1;
const LOCK_TIMEOUT_MS = 750;
const LOCK_STALE_MS = 30_000;
const MAX_REASON_LENGTH = 220;

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function defaultHookStateDir() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'sol-luna-deepseek-router', 'hook-state');
}

function resolveHookStateDir(explicit) {
  return explicit || process.env.SOL_LUNA_ROUTE_HOOK_STATE_DIR || defaultHookStateDir();
}

function resolveOverrideStateDir(explicit) {
  return explicit || process.env.SOL_LUNA_ROUTE_OVERRIDE_STATE_DIR || undefined;
}

function stateFileName(sessionId) {
  return `${createHash('sha256').update(sessionId).digest('hex')}.json`;
}

// followup_task has no effort field. Remember only the rejected turn digest per
// parent and target, so a renamed spawn cannot silently downgrade on retry.
function effortGuardFile(directory, parent, target) {
  return path.join(directory, 'effort', stateFileName(JSON.stringify([parent,target.trim().replace(/^\/root\//,'')])));
}

async function rememberEffortConflict(directory, parent, turnKey, alloc) {
  const names = new Set([alloc.existing_child_thread_id, alloc.existing_agent_path, alloc.reuse_workstream]
    .filter(Boolean).map(name => name.replace(/^\/root\//,'')));
  await mkdir(path.join(directory,'effort'), {recursive:true});
  for (const name of names) {
    await writeStateAtomic(effortGuardFile(directory,parent,name), {turnKey});
  }
}

function trimReason(reason) {
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 3)}...` : text;
}

/**
 * The stable part of the route that matters to an active chat. The timestamp
 * is intentionally excluded so repeated hooks in one phase stay silent.
 */
export function notificationKey(route) {
  const key = [route.phase, route.executor, route.source];
  if (route.executor === 'api' && typeof route.profileId === 'string') key.push(route.profileId);
  if (['same', 'native'].includes(route.executor) && typeof route.native_spawn?.model === 'string') key.push(route.native_spawn.model);
  return key.join('|');
}

/**
 * Pure notice builder. Kept separate so tests can freeze the clock and assert
 * the exact wording without file I/O.
 */
export function buildNotification(route, at) {
  if (route.executor === 'off') {
    if (route.source === 'guard_disabled') {
      return `[codex-multimodel-subagent-router] API 兼容检查未通过，本轮 API/DeepSeek 子代理不可用；原生模型仍可用。不得自动替换执行器，当前任务由主智能体处理。`;
    }
    return `[codex-multimodel-subagent-router] 已关闭自动子代理分工；主智能体将自行处理本轮任务。已运行任务不会被中断。`;
  }
  const executor = route.executor === 'api'
    ? `API ${route.profileLabel || route.profileId || 'unknown'}`
    : route.executor === 'deepseek' ? 'DeepSeek gateway'
      : route.executor === 'luna' ? 'Luna'
        : route.native_spawn?.model || route.executor;
  return `[codex-multimodel-subagent-router] 路由：${route.phase}；执行器：${executor}；来源：${route.source}。${trimReason(route.reason)}`;

}

export function buildDelegationReminder() {
  return '小型常规工作优先由主会话完成；只在并行确有价值且执行器已选定时才考虑派发。需要派发时运行 node scripts/route.mjs --json（用当前已安装 Skill 的固定入口 ~/.codex/skills/codex-multimodel-subagent-router/scripts/route.mjs；Windows 用 USERPROFILE 下的该目录，勿沿用历史版本缓存绝对路径），并按 native_spawn 的精确执行器参数操作。职能角色与执行器分开：worker 负责修改/构建/测试，explorer 负责只读搜索/审阅；computer-use 只用于实际桌面/浏览器操作，先运行 route --task-kind computer-use 并遵守 computer-use skill。AI 自选强度只作偏好，续用原代理，不为此换人或询问。唯有用户明确指定子代理强度时用 --reasoning-effort，派发和续派的 message 以返回的 required_message_prefix 开头。强度不符或未核实就报告。用 --slot 选择职能槽位，模型/provider/agent_type 仍按路由结果，不把 worker/explorer 当作模型。使用按项目和职责固定的 task_name workstream_<project>_<role>。开发版本、分支、目录和子任务变化只写在任务消息里。同一父会话和项目应续派给原职责代理，保留其 target 和登记；更换目录时核对项目映射和本轮权限。模型切换不会改变已有 child；Codex followup_task 只接受目标和消息，不能原地换模型。同 workstream 路由模型不一致时不要 spawn 替代者，先报告并让主会话明确选择。若用户未硬性指定新模型且返回 original_binding_option，主会话优先用原参数追加 --continue-original <child ID>，保留原模型并按 required_message_prefix 续派。notLoaded 不代表已关闭。核对宿主最后一轮已结束、模型与权限一致后，对原目标续派一次；失败保留原始报错，不自动补建。多方协作使用 router_swarm_board，写入带唯一 request_id。仅遇 Transport closed 时以同一会话执行固定入口 scripts/board-recovery.mjs，标准输入传看板 JSON，先读后核对原回执。按原登记人分配范围、禁区和验收条件。原 worker 提交证据，独立 explorer 或主会话验收，返工回原人。无事等待，不轮询。问答、用户关闭/待命优先；child 不递归。';
}

/**
 * Model names are not child identity: a parent can intentionally use a child
 * model. Suppress only explicit role evidence from the hook payload.
 */
export function isChildExecutor(input, apiProfiles = {}) {
  if (typeof input?.agent_id === 'string' && input.agent_id.trim()) return true;
  for (const key of ['agent_type', 'agent_role', 'subagent_type']) {
    const value = input?.[key];
    if (typeof value === 'string' && (/luna|deepseek|subagent/i.test(value) || /^native_api_[a-f0-9]{24}$/.test(value) || /^router_[a-z0-9_]+$/.test(value))) return true;
  }
  return false;
}

async function readState(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.version !== STATE_VERSION || typeof value.lastNotifiedKey !== 'string') return null;
    return value;
  } catch {
    // A corrupt or partially written state file is recoverable: treat it as
    // unseen and rewrite a valid state atomically. This cannot cause a loop
    // because this chat receives one fresh notice, not one per hook.
    return null;
  }
}

async function writeStateAtomic(file, state) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Windows can transiently reject replacement while another process is
    // renaming into the destination. Retry instead of failing the hook or
    // leaving a partial state file.
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temp, file);
        break;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 8) throw error;
        await sleep(5 * (2 ** attempt) + Math.floor(Math.random() * 7));
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function acquireLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`);
      } catch (error) {
        await rm(lockPath, { force: true });
        throw error;
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      // Windows may report an existing/delete-pending lock as EPERM/EACCES
      // instead of EEXIST. Treat it as contention only if stat confirms the
      // lock; an absent path or a real permission error must still surface.
      const windowsContention = process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code);
      if (error.code !== 'EEXIST' && !windowsContention) throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') {
          if (windowsContention) throw error;
          continue;
        }
        throw statError;
      }
      if (Date.now() >= deadline) return false;
      await sleep(10 + Math.floor(Math.random() * 10));
    }
  }
}

async function releaseLock(lockPath) {
  try {
    await rm(lockPath, { force: true });
  } catch {
    // A leftover lock becomes stale after LOCK_STALE_MS and is reclaimed by
    // the next hook, so cleanup failure must not fail the hook.
  }
}

/**
 * Handle one hook payload. Returns `{output, route, state, reason}`.
 * `output` is null when there is nothing to inject.
 */
export async function handleHook({
  input,
  now = new Date(),
  hookStateDir,
  overrideStateDir,
  overrideSessionId,
  routerSettings,
  settingsPath,
  guardStatus,
  poolStateDir,
  includeSqlite = true,
  promptDeadline = Infinity,
} = {}) {
  const event = input?.hook_event_name;
  if (!SUPPORTED_EVENTS.has(event)) return { output: null, reason: 'unsupported_event' };
  const expired = () => event === 'UserPromptSubmit' && Date.now() >= promptDeadline;
  if (expired()) return {output:null,reason:'prompt_deadline'};
  const tool = event === 'PreToolUse' ? delegationTool(input?.tool_name) : undefined;
  if (event === 'PreToolUse' && !tool) return { output: null, reason: 'unrelated_tool' };
  const sessionId = typeof input?.session_id === 'string' ? input.session_id.trim() : '';
  if (!sessionId) return { output: null, reason: 'missing_session' };
  if (isChildExecutor(input)) return { output: null, reason: 'child_executor' };
  const [settingsModule, nativeStateModule] = await Promise.all([
    import('./native-api-settings.mjs'),
    import('./native-state.mjs'),
  ]);
  const { loadRouterSettings, validateRouterSettings } = settingsModule;
  const { NativeTasks } = nativeStateModule;
  const settings = routerSettings === undefined
    ? await loadRouterSettings(settingsPath)
    : validateRouterSettings(routerSettings);
  const recordedThreadId = [input?.thread_id, input?.threadId, sessionId]
    .find(value => typeof value === 'string' && value.trim());
  const nativeTasks = new NativeTasks({ stateDir: poolStateDir });
  const computerUseOff = settings.enabled && settings.computerUseExecutor === 'off';
  const checkSpawn = settings.enabled && tool === 'spawn_agent';
  const toolInput = input.tool_input ?? {};
  const explicitModel = typeof toolInput.model === 'string' ? toolInput.model.trim() : '';
  const denySpawn = (reason, message, route) => ({reason, route, output: {hookSpecificOutput: {
    hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: message, additionalContext: message,
  }}});
  const denyComputerUse = () => ({reason: 'computer_use_disabled', output: {hookSpecificOutput: {
    hookEventName: event, permissionDecision: 'deny',
    permissionDecisionReason: '电脑操作子代理派发已关闭。请勿新建或续派专用电脑操作子代理。',
  }}});
  const poolMod = checkSpawn ? await loadSlotPoolModule() : null;
  if (checkSpawn && !poolMod) return denySpawn('slot_pool_unavailable', '无法加载子代理登记检查，请先核对原工作线。');
  const requestedSlot = poolMod?.inferSlot({
    taskName: toolInput.task_name, agentRole: toolInput.agent_type, model: explicitModel,
  });
  const gatewaySelector = poolMod?.gatewaySelectorForRole(toolInput.agent_type);
  if (computerUseOff && requestedSlot === 'computer-use') return denyComputerUse();
  if (gatewaySelector && requestedSlot === 'computer-use') {
    return denySpawn('computer_use_requires_native', '电脑操作需要原生 Codex 模型，不能派给 API 或 DeepSeek 网关代理。');
  }
  let currentThreadIsChild = false;
  let nativeSnapshotChecked = false;
  if (settings.enabled && tool === 'followup_task'
      && typeof input.tool_input?.target === 'string' && recordedThreadId) {
    try {
      currentThreadIsChild = await nativeTasks.checkFollowupTargetAndChild(
        recordedThreadId.trim(), input.tool_input.target.trim(), recordedThreadId.trim(),
        {computerUseOff},
      );
      nativeSnapshotChecked = true;
    } catch (error) {
      if (error.code === 'COMPUTER_USE_DISABLED') return denyComputerUse();
      const reason = '无法确认该子代理的续用权限。请核对归属和撤销记录。';
      return {reason: 'followup_authority_denied', output: {hookSpecificOutput: {
        hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reason,
      }}};
    }
  }
  if (!nativeSnapshotChecked && recordedThreadId) {
    try {
      currentThreadIsChild = await nativeTasks.hasChild(recordedThreadId.trim());
    } catch (error) {
      if (event === 'PreToolUse' && tool === 'spawn_agent' && settings.enabled
          && settings.newChildBudget !== null && settings.newChildBudget !== undefined) {
        const msg = `[codex-multimodel-subagent-router] [new_child_budget_reservation_failed] 无法确认父会话登记状态，已按配置的累计上限阻止派发（${error.message}）。`;
        return {reason: 'new_child_budget_reservation_failed', newChildBudgetAction: 'deny', output: {hookSpecificOutput: {
          hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
        }}};
      }
      if (checkSpawn) return denySpawn('registry_unavailable', '无法读取子代理登记，请先核对原工作线。');
      throw error;
    }
  }
  if (currentThreadIsChild) {
    return {output: null, reason: 'child_executor'};
  }

  const turnId = typeof input?.turn_id === 'string' ? input.turn_id.trim() : '';
  const turnKey = turnId ? createHash('sha256').update(turnId).digest('hex') : null;
  const directory = resolveHookStateDir(hookStateDir);
  const parent = recordedThreadId?.trim() || sessionId;
  const handoff = typeof toolInput.message === 'string' ? toolInput.message.trimStart() : '';
  const required = /^\[required-effort=([a-z][a-z0-9_-]{0,31})\](?:\s|$)/.exec(handoff)?.[1];
  if (settings.enabled && /^\[required-effort/i.test(handoff) && !required) {
    return denySpawn('invalid_effort_contract','请核对用户指定的推理强度标记。');
  }
  if (required && checkSpawn && (gatewaySelector || poolMod.normalizeReasoningEffort(toolInput.reasoning_effort) !== required)) {
    return denySpawn('invalid_effort_contract','创建参数与用户要求的推理强度不符，不能自动降级或覆盖网关配置。');
  }
  const afterEffort = required ? handoff.slice(required.length + '[required-effort=]'.length).trimStart() : handoff;
  const binding = /^\[original-binding=([a-f0-9]{64})\](?:\s|$)/.exec(afterEffort)?.[1];
  const bindingDenied = () => denySpawn('original_binding_unconfirmed',
    '原模型续派未通过实时核对。请确认原代理、最近轮次、模型目录和写租约，保留原登记，不要补建。');
  if (/^\[original-binding/i.test(afterEffort) && (!binding || !nativeSnapshotChecked)) return bindingDenied();
  if ((required || binding) && nativeSnapshotChecked) {
    // A direct follow-up can carry the explicit contract even without a prior
    // spawn. Require a single live binding for this parent and project.
    const mod = await loadSlotPoolModule();
    const pool = await mod?.inspectSlotPool({parentThreadId:parent,workspace:input.cwd,
      projectWorkspaces:settings.projectWorkspaces,stateDir:poolStateDir,includeSqlite}).catch(()=>null);
    const target = toolInput.target.trim().replace(/^\/root\//,'');
    const matches = pool?.entries.filter(e=>e.source !== 'sqlite' && (e.task_name === target || e.child_thread_id === target));
    const entry = matches?.length === 1 && matches[0];
    if (binding) {
      if (!entry || mod.originalBindingKey(entry,parent,{dispatch:true}) !== binding
          || pool.entries.some(other=>other !== entry && (other.task_name === entry.task_name ||
            (other.slot === entry.slot && other.busy)))) return bindingDenied();
      try {
        const {readNativeModelOptions} = await import('./native-model-catalog.mjs');
        if (!(await readNativeModelOptions()).some(m=>m.value === entry.model)) return bindingDenied();
        if (entry.slot === 'worker' && !await new nativeStateModule.NativeWriterLease({stateDir:poolStateDir})
          .confirmsWriter(parent,entry)) return bindingDenied();
      } catch { return bindingDenied(); }
    }
    const actual = entry && !entry.retire_reason && entry.turn_source !== 'host_snapshot' && entry.reasoning_effort;
    if (required && (!actual || actual !== required)) {
      if (turnKey && entry) await rememberEffortConflict(directory,parent,turnKey,{
        existing_child_thread_id:entry.child_thread_id,reuse_workstream:entry.task_name,
      }).catch(()=>{});
      return denySpawn('required_followup_effort_unavailable',
        `原代理推理强度为 ${actual || '未核实'}，用户要求 ${required}。保留原代理，禁止自动降级或补建。`);
    }
  }
  if (nativeSnapshotChecked && turnKey) {
    try {
      const file = effortGuardFile(directory, parent, toolInput.target);
      if (JSON.parse(await readFile(file,'utf8')).turnKey === turnKey) {
        return denySpawn('reasoning_effort_conflict_this_turn',
          '[codex-multimodel-subagent-router] 本轮请求的推理强度与原代理不符或无法核实。followup_task 不能更改强度，已阻止自动回退。保留原代理，请主会话自行处理或说明限制。');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return denySpawn('effort_guard_unavailable','无法核对本轮推理强度冲突记录，暂不续派。');
    }
  }

  const { decideRoute } = await import('./route.mjs');
  const at = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid hook clock');
  const routeSessionId = typeof overrideSessionId === 'string' && overrideSessionId.trim()
    ? overrideSessionId.trim()
    : sessionId;
  let route;
  try {
    route = await decideRoute({
      at,
      executor: gatewaySelector,
      taskKind: requestedSlot === 'computer-use' && settings.computerUseExecutor !== 'inherit' ? 'computer-use' : 'generic',
      resolveLunaForSpawn: checkSpawn && !explicitModel,
      sessionId: routeSessionId,
      mainModel: typeof input?.model === 'string' ? input.model : undefined,
      currentModelThreadId: recordedThreadId?.trim(),
      guardStatus,
      stateDir: resolveOverrideStateDir(overrideStateDir),
      routerSettings: settings,
    });
  } catch (error) {
    if (binding) return bindingDenied();
    if (!checkSpawn) throw error;
    // The catalog may be missing or malformed. Do not echo its contents or
    // infer that an occupied lane is empty when model selection fails.
    route = {phase:'disabled', source:'route_unavailable', executor:'off', profileId:null};
  }

  // A provider guard disables gateway selection, not native ownership checks.
  if (binding && !['same','native','luna'].includes(route.executor)) return bindingDenied();
  let newChildBudgetAction = null;
  let budgetReservation = null;
  if (checkSpawn) {
    try {
      const requestedModel = gatewaySelector ? route.native_spawn?.resolved_model ?? null
        : explicitModel || route.native_spawn?.model || route.native_spawn?.resolved_model || null;
      const explicitNative = explicitModel && [undefined, null, 'worker', 'explorer', 'default', 'computer-use'].includes(toolInput.agent_type);
      const laneExecutor = route.executor === 'off' ? (explicitNative ? 'native' : null) : route.executor;
      const hookWorkspace = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : null;
      const alloc = await poolMod.resolveSlotAllocation({
        parentThreadId: recordedThreadId?.trim() || sessionId,
        workspace: hookWorkspace,
        projectWorkspaces: settings.projectWorkspaces,
        workstream: toolInput.task_name,
        slot: requestedSlot,
        role: typeof toolInput.agent_type === 'string' ? toolInput.agent_type : null,
        executor: laneExecutor,
        model: requestedModel,
        reasoningEffort: required,
        preferredEffort: required ? null : toolInput.reasoning_effort,
        profileId: route.profileId,
        stateDir: poolStateDir,
        now: at,
        includeSqlite,
      });
      if (!alloc) throw new Error('Missing slot allocation');
      if (alloc.action === 'report_effort_switch_unavailable' || alloc.reason === 'reasoning_effort_unconfirmed') {
        const target = alloc.existing_agent_path || alloc.existing_child_thread_id;
        const msg = `[codex-multimodel-subagent-router] 原代理 ${target} 的推理强度为 ${alloc.existing_reasoning_effort || '未核实'}，本次要求 ${alloc.requested_reasoning_effort}。followup_task 不能原地更改推理强度。保留原代理和上下文，禁止新建替代者或自动按旧强度续派。请主会话按要求自行完成或说明限制。`;
        if (turnKey && parent) {
          try { await rememberEffortConflict(directory, parent, turnKey, alloc); }
          catch { return denySpawn('effort_guard_unavailable', msg + ' 本轮冲突记录未能保存。', route); }
        }
        return {...denySpawn(alloc.reason, msg, route), slotAllocation:alloc};
      }
      if (alloc?.action === 'spawn_agent' && toolInput.task_name !== alloc.recommended_task_name) {
        const msg = '[codex-multimodel-subagent-router] Use the stable project and role task_name ' +
          alloc.recommended_task_name + '. Put the release, branch, directory, and task details in message.';
        return {reason: 'stable_project_task_name_required', route, slotAllocation: alloc, output: {hookSpecificOutput: {
          hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
        }}};
      }
      if (alloc?.action === 'report_parent_path_collision') {
        const target = alloc.existing_agent_path || alloc.existing_child_thread_id;
        const msg = `[codex-multimodel-subagent-router] 已阻止创建重复的原生子代理路径 ${toolInput.task_name}。同一父会话已在 ${alloc.existing_workspace || '其他工作区'} 登记 ${target}（${alloc.existing_role || alloc.existing_slot || '角色未知'}，${alloc.existing_model || '模型未知'}）。请使用原工作线和匹配的续用权限，或先由主会话选定新的 task_name。`;
        return {reason: alloc.reason, route, slotAllocation: alloc, output: {hookSpecificOutput: {
          hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
        }}};
      }
      if (alloc?.action === 'spawn_agent' && requestedSlot === 'explorer' && !toolInput.agent_type
          && !route.native_spawn?.agent_type && toolInput.task_name?.endsWith('_explorer')) {
        const msg = '[codex-multimodel-subagent-router] 首次新建只读代理需显式指定 agent_type="explorer"。保留原 task_name、执行器和模型。';
        return {reason:'explorer_role_required', route, slotAllocation:alloc, output:{hookSpecificOutput:{
          hookEventName:event, additionalContext:msg, permissionDecision:'deny', permissionDecisionReason:msg,
        }}};
      }
      if (alloc?.action === 'followup_task' && alloc.reuse_child_thread_id) {
        const target = alloc.reuse_agent_path || alloc.reuse_child_thread_id;
        const heat = alloc.cache_hot ? '热缓存' : '暖上下文';
        const originalWorkstream = alloc.reuse_workstream || toolInput.task_name;
        const usage = Number.isInteger(alloc.completed_turns) ? `宿主已完成 ${alloc.completed_turns} 轮` : '实际轮数待宿主核实';
        const reuse = alloc.cross_workstream_reuse
          ? `[codex-multimodel-subagent-router] 已阻止为新标签 ${toolInput.task_name || '(未命名)'} 创建额外子代理。同一父会话已有兼容的空闲 ${requestedSlot} 子代理 ${target}，原 workstream 为 ${originalWorkstream}（${alloc.existing_model || requestedModel || 'same'}，${heat}，${usage}）。确认宿主目标空闲且权限匹配后，对原 target 使用 followup_task，仅发送任务增量（含开发版本和实际工作目录）并保留原 workstream 与登记。`
          : `[codex-multimodel-subagent-router] 已阻止为同 workstream 重复创建子代理。当前工作区的 ${requestedSlot} 工作线 ${toolInput.task_name} 已有可复用子代理 ${target}（${alloc.model || 'same'}，${heat}，${usage}）。确认原生宿主中的目标空闲、可续用且权限匹配后，使用 followup_task 并只发送任务增量。需要并行或更换职责时，请先向主会话说明并使用独立工作线。`;
        const msg = alloc.preferred_reasoning_effort && alloc.preferred_reasoning_effort !== alloc.existing_reasoning_effort
          ? reuse + ` 本次强度是建议。沿用原代理的强度（${alloc.existing_reasoning_effort || '未核实'}），由主会话补充审查。用户明确要求时须用 --reasoning-effort 核验。`
          : reuse;
        return {
          output: {hookSpecificOutput: {
            hookEventName:event, additionalContext:msg, permissionDecision:'deny', permissionDecisionReason:msg,
          }},
          route, slotAllocation:alloc,
          reason:alloc.cross_workstream_reuse ? 'compatible_chat_pool_reuse_required' : 'same_workstream_reuse_required',
        };
      }
      if (alloc?.action === 'report_model_switch_unavailable') {
        const target = alloc.existing_agent_path || alloc.existing_child_thread_id;
        const lane = alloc.cross_workstream_reuse ? `原 workstream ${alloc.reuse_workstream}` : `workstream ${toolInput.task_name}`;
        const msg = `[codex-multimodel-subagent-router] 已阻止创建替代子代理。${lane} 已绑定 ${requestedSlot} 子代理 ${target}（${alloc.existing_model || '模型未知'}），当前路由选择 ${requestedModel || route.executor}。Codex followup_task 只接受目标和消息，不支持原地换模型。请由主会话明确选择继续原绑定或自行完成；不要自动替换，也不要把新模型任务发给旧绑定。`
          + (alloc.original_binding_option ? ` 若用户未指定必须换模型，复查原路由时追加 --continue-original ${alloc.existing_child_thread_id}，按返回前缀核验并续派。` : '');
        return {
          output: {
            hookSpecificOutput: {
              hookEventName: event,
              additionalContext: msg,
              permissionDecision: 'deny', permissionDecisionReason: msg,
            },
          },
          route,
          slotAllocation: alloc,
          reason: 'model_mismatch_no_inplace_switch',
        };
      }
      if (alloc?.action === 'report_existing_child_unconfirmed') {
        if (alloc.reason === 'registry_unavailable' || alloc.reason === 'host_inventory_unavailable') {
          const msg = '[codex-multimodel-subagent-router] 当前无法确认宿主工作线登记。请从宿主核对该工作线后再派发。';
          return {reason: alloc.reason, route, slotAllocation: alloc, output: {hookSpecificOutput: {
            hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
          }}};
        }
        const target = alloc.existing_agent_path || alloc.existing_child_thread_id;
        const msg = alloc.reason === 'legacy_identity_unconfirmed'
          ? '[codex-multimodel-subagent-router] 旧登记使用了代理路径。请由原主会话核对真实线程 ID，并按 reconcile-legacy 流程处理。禁止以路径绑定写入或新开替代代理。'
          : alloc.reason === 'host_turn_unconfirmed'
          ? `[codex-multimodel-subagent-router] 核对 ${target} 的最后一轮 ${alloc.last_turn_id}。索引可能滞后，确认该轮已结束、归属和权限匹配后才续派原代理。notLoaded 不代表已关闭，禁止自动补建。`
          : alloc.reason === 'historical_workstream_unconfirmed'
          ? '[codex-multimodel-subagent-router] 宿主已有该职责的子代理记录。先核对其身份并补登记，再续派原代理。'
          : target
          ? `[codex-multimodel-subagent-router] 已阻止为同工作线创建替代子代理。路由器已登记子代理 ${target}，但当前无法确认其续用资格或执行器绑定。请主会话先核实归属、权限和绑定，不能自动新建替代者。`
          : '[codex-multimodel-subagent-router] 检测到同工作线存在历史子代理记录，但宿主身份或权限未确认。请主会话核实；该记录本身不能授权续用，也不能据此自动新建替代者。';
        return {
          output: {hookSpecificOutput: {
            hookEventName: event, additionalContext: msg,
            permissionDecision: 'deny', permissionDecisionReason: msg,
          }},
          route, slotAllocation: alloc,
          reason: 'same_workstream_child_unconfirmed',
        };
      }
      if (alloc?.action === 'wait_existing_child') {
        const target = alloc.existing_agent_path || alloc.existing_child_thread_id;
        const sameWorkstream = alloc.same_workstream === true;
        const modelChanged = requestedModel && alloc.existing_model && requestedModel !== alloc.existing_model;
        const msg = sameWorkstream && modelChanged
          ? `[codex-multimodel-subagent-router] 已阻止为同工作线 ${toolInput.task_name} 新建替代子代理。已有 ${requestedSlot} 子代理 ${target} 仍在运行，绑定模型为 ${alloc.existing_model}，当前路由选择 ${requestedModel}。Codex followup_task 不支持原地换模型。请告知主会话，由其明确选择等待后按原绑定继续，或将新模型任务作为独立工作线处理。`
          : sameWorkstream
            ? `[codex-multimodel-subagent-router] 已阻止为同工作线 ${toolInput.task_name} 新建重复子代理。已有 ${requestedSlot} 子代理 ${target} 仍在运行；请等待它完成后再向同一目标 followup_task。`
          : `[codex-multimodel-subagent-router] 当前工作区的 ${requestedSlot} 子代理 ${target} 仍在运行中，请先等待该槽位完成，再决定是否继续派发。`;
        return {
          output: {
            hookSpecificOutput: {
              hookEventName: event,
              additionalContext: msg,
              permissionDecision: 'deny', permissionDecisionReason: msg,
            },
          },
          route,
          slotAllocation: alloc,
          reason: 'single_concurrency_slot_busy',
        };
      }
      if (route.source === 'route_unavailable') {
        return denySpawn(route.source, '无法确认本次新建请求的执行器，请核对模型目录和路由设置。', route);
      }
      if (route.source === 'guard_disabled' && !explicitNative) {
        return denySpawn(route.source, 'API 兼容检查未通过，不能新建网关代理或自动切换执行器。', route);
      }
    } catch {
      return denySpawn('slot_pool_unavailable', '无法核验子代理工作线，暂不新建。', route);
    }
  }

  if (event === 'PreToolUse' && tool === 'spawn_agent' && settings.enabled
      && settings.newChildBudget !== null && settings.newChildBudget !== undefined) {
    const rawToolUseId = typeof input?.tool_use_id === 'string' ? input.tool_use_id.trim() : '';
    try {
      const { reserveChildBudget } = await import('./native-child-budget.mjs');
      const reservation = await reserveChildBudget({
        parentThreadId: recordedThreadId?.trim() || sessionId,
        toolUseId: rawToolUseId,
        budget: settings.newChildBudget,
        stateDir: poolStateDir,
      });
      if (!reservation.allowed) {
        const msg = `[codex-multimodel-subagent-router] [new_child_budget_exhausted] count=${reservation.count}/${reservation.budget}。已达到此父会话的新建子代理累计上限，请复用兼容的空闲子代理、等待等效忙碌槽位，或由主会话调整设置。`;
        return {route, reason: 'new_child_budget_exhausted', newChildBudgetAction: 'deny', output: {hookSpecificOutput: {
          hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
        }}};
      }
      newChildBudgetAction = 'admitted';
      budgetReservation = reservation;
    } catch (error) {
      const detail = rawToolUseId ? error.message : '宿主未提供 tool_use_id';
      const msg = `[codex-multimodel-subagent-router] 无法安全保留新建子代理名额（${detail}）。为遵守已配置上限，本次派发已阻止。`;
      return {route, reason: 'new_child_budget_reservation_failed', newChildBudgetAction: 'deny', output: {hookSpecificOutput: {
        hookEventName: event, additionalContext: msg, permissionDecision: 'deny', permissionDecisionReason: msg,
      }}};
    }
  }

  const key = notificationKey(route);
  // Persist a digest rather than the raw host turn identifier. No synthetic
  // turn IDs: legacy PreToolUse events must not each become a new turn.
  const needsReminder = state => route.executor !== 'off'
    && (turnKey ? state?.lastReminderTurnKey !== turnKey : !state);
  const needsNotice = state => state?.lastNotifiedKey !== key || needsReminder(state);
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, stateFileName(sessionId));

  // Fast path: repeat delegation calls see no turn or route change and should
  // not contend for the write lock at all.
  const fastState = await readState(file);
  if (expired()) return {output:null,reason:'prompt_deadline'};
  if (!needsNotice(fastState)) return {
    output: null,
    reason: newChildBudgetAction ? 'new_child_budget_admitted' : 'unchanged',
    ...(newChildBudgetAction ? {newChildBudgetAction, budgetReservation} : {}), route,
  };

  const lockPath = `${file}.lock`;
  let acquired;
  try {
    acquired = await acquireLock(lockPath);
  } catch (error) {
    // A Windows contender may see EPERM while the completed writer deletes
    // its lock, then ENOENT on stat. Only committed notification state can
    // confirm that this event needs no work; other permission errors survive.
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      const settledState = await readState(file).catch(() => null);
      if (!needsNotice(settledState)) return {
        output: null,
        reason: newChildBudgetAction ? 'new_child_budget_admitted' : 'unchanged',
        ...(newChildBudgetAction ? {newChildBudgetAction, budgetReservation} : {}), route,
      };
    }
    throw error;
  }
  if (!acquired) return { output: null, reason: 'busy', route };
  try {
    // Re-check after acquiring the lock: another hook may have just written
    // the same state while this process was waiting.
    const previous = await readState(file);
    if (!needsNotice(previous)) return { output: null, reason: 'unchanged', route };

    const parts = [];
    if (previous?.lastNotifiedKey !== key) parts.push(buildNotification(route, at));
    if (needsReminder(previous)) {
      parts.push(buildDelegationReminder());
      const poolMod = await loadSlotPoolModule();
      const hookWorkspace = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : null;
      const poolSummary = poolMod
        ? await poolMod.formatPoolSummaryForHook({
          publishObservations: true,
          computerUseOff,
          parentThreadId: recordedThreadId?.trim() || sessionId,
          workspace: hookWorkspace,
          projectWorkspaces: settings.projectWorkspaces,
          stateDir: poolStateDir,
          now: at,
          includeSqlite,
          availableTools: Array.isArray(input?.available_tools) ? input.available_tools : null,
        }).catch(() => '')
        : '';
      if (poolSummary) parts.push(poolSummary);
      if (expired()) return {output:null,reason:'prompt_deadline'};
      if (event === 'UserPromptSubmit' && hookWorkspace && poolMod) {
        // Older minimal skill copies may not ship the optional board module.
        const reminder = await import('./swarm-board.mjs').then(({boardReminder}) => boardReminder({
          stateDir:poolStateDir, parentThreadId:recordedThreadId.trim(),
          workspace:hookWorkspace,projectWorkspaces:settings.projectWorkspaces,
        })).catch(()=>'协作看板读取失败，请先核对任务归属。');
        if (reminder) parts.push(reminder);
      }
      if (computerUseOff) parts.push('电脑操作子代理派发已关闭。不要新建或续派专用电脑操作子代理。');
    }
    const additionalContext = parts.join('\n');
    const state = {
      version: STATE_VERSION,
      lastNotifiedKey: key,
      lastReminderTurnKey: needsReminder(previous) && turnKey
        ? turnKey : previous?.lastReminderTurnKey || null,
      lastNotifiedAt: at.toISOString(),
      lastPhase: route.phase,
      lastExecutor: route.executor,
      lastSource: route.source,
    };
    // Commit the dedup state before writing stdout. If the process is killed
    // between these steps the chat can miss one notice, but it cannot receive
    // the same notice twice from concurrent hooks.
    if (expired()) return {output:null,reason:'prompt_deadline'};
    await writeStateAtomic(file, state);
    return {
      output: { hookSpecificOutput: { hookEventName: event, additionalContext } },
      route,
      ...(newChildBudgetAction ? {reason: 'new_child_budget_admitted', newChildBudgetAction, budgetReservation} : {}),
      state,
    };
  } finally {
    await releaseLock(lockPath);
  }
}

function usage() {
  return `Usage: node scripts/route-hook.mjs [options]\n\nReads one Codex hook payload as JSON from stdin and writes one hook output\nJSON line when this chat needs a peak/valley notice.\n\nOptions:\n  --input PATH                 Read the hook payload from a file (tests)\n  --state-dir PATH             Hook notification state root\n  --override-state-dir PATH    route.mjs session override root\n  --override-session ID        Session key for manual override lookup\n  --now ISO_DATE               Evaluate a supplied instant (tests)\n  --help, -h                   Show this help\n\nEnvironment overrides for deployment/testing:\n  SOL_LUNA_ROUTE_HOOK_STATE_DIR\n  SOL_LUNA_ROUTE_OVERRIDE_STATE_DIR\n  CODEX_THREAD_ID              Preferred manual override session key\n  SOL_LUNA_ROUTE_HOOK_DEBUG=1  Print hook errors to stderr\n`;
}

function parseArgs(argv) {
  const options = {};
  const fields = {
    '--input': 'input',
    '--state-dir': 'stateDir',
    '--override-state-dir': 'overrideStateDir',
    '--override-session': 'overrideSessionId',
    '--now': 'now',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    const field = fields[argument];
    if (!field) throw new Error(`Unknown option: ${argument}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--') || !value.trim()) {
      throw new Error(`Missing value for ${argument}`);
    }
    options[field] = value;
    index += 1;
  }
  return options;
}

async function readHookInput(options) {
  if (options.input) return readFile(options.input, 'utf8');
  // Collect Buffers so a multi-byte UTF-8 character split across chunks is
  // decoded once at the end instead of becoming replacement characters.
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  let now;
  if (options.now !== undefined) {
    now = new Date(options.now);
    if (!Number.isFinite(now.getTime())) {
      process.stderr.write('Invalid --now date\n');
      process.exitCode = 2;
      return;
    }
  }

  try {
    const raw = await readHookInput(options);
    if (!raw.trim()) return;
    const input = JSON.parse(raw);
    const payload = input && typeof input === 'object' ? input : {};
    const overrideSessionId = options.overrideSessionId
      || process.env.CODEX_THREAD_ID?.trim()
      || (typeof payload.session_id === 'string' ? payload.session_id : '');
    const result = await handleHook({
      input: payload,
      promptDeadline: Date.now() + 3500,
      now,
      hookStateDir: options.stateDir,
      overrideStateDir: options.overrideStateDir,
      overrideSessionId,
    });
    if (result.output) process.stdout.write(`${JSON.stringify(result.output)}\n`);
  } catch (error) {
    // Hooks must not block the user's work when state is unavailable. Keep the
    // default silent and make diagnostics opt-in so a broken state directory
    // cannot fail the turn.
    if (process.env.SOL_LUNA_ROUTE_HOOK_DEBUG === '1') {
      process.stderr.write(`route-hook: ${error.message}\n`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    if (process.env.SOL_LUNA_ROUTE_HOOK_DEBUG === '1') {
      process.stderr.write(`route-hook: ${error.message}\n`);
    }
  });
}
