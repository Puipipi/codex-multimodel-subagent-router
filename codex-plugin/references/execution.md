# 执行契约（按需读取）

以下为源码要求，不等于当前主机验收。先读 [能力边界](capabilities.md)。

## Route a task

The router has a global `enabled` switch, independent of `mode`. When it is
off, do not create or continue any automatic native delegation, even
for a one-task override or scheduled route. Codex handles repository file work
directly until the user turns routing back on. The settings panel remains
available while routing is off. An API compatibility guard failure blocks only
API/DeepSeek executors.
Native Luna, `same`, and `native:<slug>` remain available without a patched
runtime, even when that guard is disabled or unreadable. Resolve the selected
executor (including peak/valley and chat overrides) before applying the API
guard. Never clear or rewrite the guard to enable native routing, and never
silently replace a blocked API executor with a native one.
The user-off setting lives only in router settings; never rewrite the C-owned
upgrade status to represent user intent. A guard-reported compatibility
failure remains intact. API/DeepSeek still require the later runtime gate to
prove that the running CLI image matches an approved receipt; a healthy old
status or same-version label is not enough. Re-enabling native-only routing
does not require a shim, while API remains unavailable until explicit Apply
has an approved runtime receipt.

When the user turns routing off, stop creating automatic children and do the
file work in the lead. Saving off asks the plugin to disable only its verified
owned scheduler tasks and stop idle local gateways. Existing native children
are allowed to finish. The last terminal callback retries deferred cleanup.
Recorded active work from earlier versions can still defer cleanup. If cleanup
cannot be verified, report the settings message and let the user retry by
saving the off setting again. Do not kill Codex processes.
If the user environment still points exactly at this plugin's
owned bootstrap, clear only that `CODEX_CLI_PATH` value so the next launch
resolves the official Codex app; preserve any later custom user value. The
current process does not hot-switch, so restart may be required to use that
official path. Applying an API profile remains a separate explicit action.
The settings panel's “本地连接日志诊断” action reads only bounded local error
classes when the user routing switch is enabled, independently of the API
compatibility guard. It never runs on startup or contacts a provider. A
catalog check or a log read is not a live connection test or proof that a
model call succeeded. A disabled user switch and unavailable local logs must
report distinct reasons.

Fixed and scheduled executors may select `same` or an exact `native:<slug>` in
addition to the existing Luna, DeepSeek, and API profile choices. `same` means
the exact model of the current parent chat and still creates an isolated child
with `fork_turns: "none"`; resolve it with the current chat model, never a
static config default. `native:<slug>` must exist in the current Codex
`CODEX_HOME/models_cache.json` catalog or dispatch fails explicitly. Never
substitute a different model. Native child chats must not recursively delegate.

For actual Windows/browser interaction, resolve `node scripts/route.mjs --task-kind computer-use --json` first and dispatch its exact `native_spawn` through the ordinary native child path. The child still follows the computer-use skill and user permissions. Generic file tasks keep the existing route. `computerUseExecutor` defaults to `inherit`; a dedicated `native:<exact-slug>` applies only to computer-use tasks. Global off and computerUseExecutor=off both stop dedicated computer dispatch before even an explicit executor. Otherwise precedence is one-time explicit executor → dedicated computer-use selector → existing chat/fixed/scheduled route. The final computer-use executor must be native/Luna/same; API or DeepSeek gateway selection fails explicitly without fallback. A missing catalog model also fails; catalog presence is availability metadata, not a computer-use capability certification. No model call is added to resolve this setting.

Choose the native Codex `agent_type` by task function: `explorer` for read-only
search, mapping, and review; `worker` for edits, builds, and tests; `default`
for a general task. For desktop interaction, use `worker` with the
computer-use route and skill; `computer-use` is a router task kind/slot, not a
verified built-in Codex role. `tester` and `reviewer` are task instructions,
not built-in role names. Keep the executor and exact model as separate route
fields. If `native_spawn.agent_type` is present for an API or DeepSeek route,
preserve that exact executor role instead of replacing it with a functional
role. `--slot` classifies the router's reuse pool; it neither installs a role
nor selects a model. The experimental `router_*` catalog has not been wired
into the supported setup path. Use the built-in IDs above.

Use the implementer for routine tests and fixes. For material risk, ask a
separate read-only explorer to inspect the diff and acceptance evidence, then
send findings back to the original worker. Roles describe the assignment.
Codex derives the actual sandbox and approval policy from the parent turn.

If the workstream ID is unclear before dispatch, inspect this chat's registered
workstreams with `node scripts/route.mjs --roster --workspace <absolute-path> --json`.
The parent comes from the host environment. The roster is a read-only snapshot
of recorded identity and status. A reuse candidate still needs host confirmation.
Historical-only rows have unknown lifecycle status. An unconfirmed identity,
workspace or registry needs reconciliation before treating the list as empty.
Windows packaged shells read the existing host registry and authority fence
from the known Codex package layout. Explicit isolated roots take precedence.
Run registration and lease updates in the original host context. If a read
reports `registry_unavailable` or `host_inventory_unavailable`, repeat the
read there with the same parent and workspace before considering a new child.

The roster distinguishes `registration_count` from host turns. When available,
`completed_turns`, `interrupted_turns`, `last_turn_id` and `last_turn_status`
come from the child thread history index. `turn_source=host_snapshot` reports
a prior hook observation at `turn_observed_at_ms`. A registry count alone
cannot establish how many runs completed. An incomplete index or a latest
turn without a verified end requires a direct host check. Use the latest
child turn ID. A late result for an earlier turn cannot end the newer run.
These reads never complete a task or release a writer lease.

When the host has migrated a child to paginated storage, a missing legacy
file can be reconciled from the latest bounded turn, matching items and a
current projection revision. A present file still has to match its indexed
length. For a conflicting inProgress index, read the original child's latest
turn once with codex_app.read_thread (turnLimit 1, no cursor, no outputs).
Pass only thread.id, thread.status and the single turns[].id and status as
JSON on stdin to the roster command with `--host-turn-stdin`. The comparison
reports both statuses for the same child and turn. It is advisory. Verify
the original host result independently. A timeout, notLoaded or pasted
receipt cannot unlock a worker or authorize a replacement.

For a path-keyed legacy worker or an unversioned active lease left after
completion, use the original parent and original workspace. Inspect the
actual native child ID first. Run
`node scripts/native-state.mjs reconcile-legacy --child <thread-id> --workspace <absolute-path>`
only for that worker. It checks unique host identity, completed turn, original
registration, nonce, pending dispatches and fences under the workspace and
registry locks. It preserves the registration count and retires only an
exactly matching legacy lease. If blocked, inspect the original records.
Never delete a lease by hand. Then use the normal reserve and bind sequence.

Use the existing `--slot` and `--workstream` route to make the dispatch decision.
Give the first assignee the task scope and observable acceptance criteria.
Batch small edits of the same kind with compatible ownership. For material
risk, assign an independent read-only review and send findings to the original
implementer.

For a native explorer on a reusable workstream, immediately after spawn use
the verified native child ID and effective model to register it without a
writer lease. Use the same task name on spawn and registration.

```powershell
node scripts/native-state.mjs record-native --slot explorer --child CHILD_THREAD_ID --workspace ABSOLUTE_PATH --task-name workstream_example --task-nonce STABLE_NONCE --model EXACT_MODEL
```
For a native desktop child, use the same registration command with
--slot computer-use and its stable workstream_<project>_computer_use name.
Host ownership verification does not grant a writer lease. Record completion
after the host confirms it. For unmapped directories, use recommended_task_name
for the initial spawn.

Registration checks the host's parent and child identity, role, workspace,
model and provider. Explorer and desktop registration accept another directory
only when both real directories belong to the same trusted project mapping.
Registration retains the host child directory. A worker's writer lease remains
bound to its original workspace. Supply an explicit explorer role on first
spawn, even if the task name ends with `_explorer`.
A child may still be starting when the host publishes its
thread metadata. Retry registration for that same child after its metadata is
available. Once the host confirms completion, use the existing
`native-state.mjs complete --child CHILD_THREAD_ID --status completed` path.
For more work on the same assignment, resolve that workstream and continue
the original child with `followup_task`. An ownership or identity rejection
requires reconciliation in the host before reusing that child.

`notLoaded` alone establishes neither closure nor an active turn. If the
host confirms the latest child turn ended and identity, permissions, leases
and model match, use one native `followup_task` for the actual task on the
original target. On failure preserve the host error and stop. Never probe by
creating a replacement or automatically retrying the task.

The hook adds one short delegation reminder for each new host `turn_id`; UserPromptSubmit normally delivers it, and a same-turn subagent spawn or follow-up can fill a missed submission. The session lock deduplicates concurrent same-turn events; route-change status is tracked independently. Legacy payloads without `turn_id` retain conservative change-only behavior. Host `agent_id` suppresses native children including `agent_type=default` and same-model children; legacy explicit roles and recorded child ownership remain supported. This is model context and a soft instruction, not automatic spawn or proof of delivery. State is committed before stdout, so termination in between may lose a notice. Only the latest turn is retained; arbitrarily interleaved old-turn retries are not an exactly-once protocol. User off, explicit standby, and ordinary Q&A take precedence.

Run the bundled `scripts/route.mjs` before dispatching a new coding task. By default it selects native Luna during DeepSeek weekday peak windows and native DeepSeek during valley time. `Asia/Shanghai` is the default timezone. Peak intervals are 09:00–12:00 and 14:00–18:00 China time on weekdays, excluding official Chinese public holidays. Weekends remain valley even on China make-up workdays. The bundled calendar covers 2026; for other years, known valley hours use DeepSeek and candidate weekday peaks conservatively use Luna.

An explicit one-task choice (`--executor luna|deepseek|<profileId>|<alias>`) wins. A saved chat override outranks the automatic schedule. Set it with `--set-session-executor luna|deepseek|<profileId>|<alias>`, clear it with `--set-session-executor auto` or `--reset-session`, and pass `--session $env:CODEX_THREAD_ID` only when that stable chat ID is available. If the host exposes no stable ID, keep the preference in Sol's current-chat context and pass a one-task override; do not invent shared identity. An ordinary one-task API choice does not change the global fixed configuration.

```powershell
node .\scripts\route.mjs --json
node .\scripts\route.mjs --json --executor deepseek
node .\scripts\route.mjs --json --session $env:CODEX_THREAD_ID --set-session-executor luna
node .\scripts\route.mjs --json --session $env:CODEX_THREAD_ID --reset-session
```

For an API profile or alias, resolve and gate it explicitly:

```powershell
node .\scripts\route.mjs --json --executor <profileId-or-alias>
$taskNonce = [guid]::NewGuid().ToString()
node .\scripts\native-agent.mjs --executor <profileId> --task-nonce $taskNonce --json
```

The gate must pass before spawn. The returned `native_spawn` supplies
`agent_type: native_api_<profileId>`, `provider_id: api-native-<profileId>`,
`fork_turns: "none"`, and the exact resolved model; omit `model` in
`spawn_agent`. If the runtime compatibility gate fails or
the profile is not installed, report that failure and stop. Do not replace it
with another executor or a hand-edited journal.

For a generic API profile, readiness requires the exact generated role in root configuration, a compatible running runtime and an approved receipt. Parsed configuration alone is not execution acceptance. See [capability evidence](capabilities.md) and [historical records](history/README.md).

Pass only `task_name`, `agent_type`, `fork_turns: "none"`, and `message` to
`spawn_agent`; do not pass the whole `native_spawn` object. `provider_id`,
`profile_id`, and `resolved_model` are metadata for state recording, not
spawn-schema arguments:

```json
{
  "task_name": "bounded_api_task",
  "agent_type": "native_api_<24hex>",
  "fork_turns": "none",
  "message": "<task and acceptance checks>"
}
```

### Reuse within the same chat

Handle routine or short tasks in the parent. Delegate when independent review,
meaningful parallel execution, or dedicated computer use justifies it.
Prefer a small pool for the life of the parent chat, across goals and task labels.
Use the existing child's original workstream and handle when the router recommends
`followup_task`. Reuse still requires the same project, role, model, executor,
and ownership. Confirm that the native host can continue the target before sending
the task delta. Include the current baseline, overlapping work to leave alone,
who owns the write scope, and the expected evidence. For parallel work, assign
non-overlapping write scopes and have reviewers return findings to the original
owner. An unrelated label does not justify creating a new child.

Choose native effort automatically. Use `--preferred-effort LEVEL` for an AI preference on a new spawn. Retain the original binding and effort on reuse and add parent review if needed. Never ask the user to select every effort. Only when the user explicitly requires a particular child effort, pass `--reasoning-effort LEVEL`
to the slot query. Prepend the returned `required_message_prefix` to the English message on either dispatch path. The host does not indicate who chose a spawn effort. A bare effort is a preference. Use the returned `reasoning_effort` on an approved new spawn.
Only a matching effort from the current host inventory qualifies for reuse.
The roster may display a cached value for diagnostics. If the effort differs or
cannot be confirmed, report the limitation and keep the original binding.
Do not send the task at the old effort or create a replacement. Without an
explicit child effort, keep the existing setting. A parent effort is not a
child override. The v2 follow-up tool takes only a target and a message.
After a rejected effort request the hook also denies follow-up to that target
in the same host turn. This additional check needs a host turn ID and a
preceding spawn conflict. A standalone follow-up with the required prefix is checked directly. Without that prefix the host supplies no desired effort on follow-up.

For native subagents, `task_name` must use only lowercase ASCII letters,
digits, and underscores. Do not use hyphens in `task_name`; profile IDs,
models, and aliases are separate fields and may retain their own valid syntax.
Use a stable task name per project and responsibility, for example
workstream_cua_computer_use or workstream_ict_worker. Use that name for
spawn task_name and bind/record --task-name. Put release numbers,
branch names, new directories and task details in the task message. Use
node scripts/route.mjs --slot <worker|explorer|computer-use> --workspace <cwd> --workstream workstream_<project>_<role> --json
to inspect the current allocation. If a compatible child has a legacy name,
keep its existing native target and registration. The CLI and PreToolUse use
the same project directory mapping and block extra spawns when an eligible
child for the role already exists, even if a new label was sent. Check the
original registered workspace, host ownership, and the current task's
permissions before following up. For followup_task, send only the task delta
to reuse_child_thread_id or reuse_agent_path. For wait_existing_child, wait
for the original child. When report_model_switch_unavailable includes
original_binding_option, state the selected and bound models. Unless a specific
new model is required, the parent should explicitly prefer continuity. Repeat
the same slot query with --continue-original CHILD_ID. This one-request choice
must return followup_task and native_spawn=null. It leaves settings unchanged.
Use the original workspace and nonce, reserve and bind before a worker write,
and prepend required_message_prefix exactly once to the follow-up. The hook
checks the current host projection, registration, model catalog and writer
lease. A shell snapshot alone cannot authorize dispatch. If the host cannot
confirm the original binding or the new model is mandatory, keep the child
and handle the task locally or report the constraint. Never spawn a replacement.
This path cannot change provider, gateway, computer-use model or explicit effort.
A parent model change, successful resume or compaction does not establish a
change to a child model. SQLite-only history remains advisory.

Historical token totals, completed runs and idle duration remain diagnostic. A cold child can still be reused after host confirmation. Native Codex
owns context compaction and the decision whether a child can continue.

A SQLite-only history row is diagnostic, and an unknown workspace, model, or workstream cannot authorize reuse. Confirm the child is still eligible in the native host before a follow-up.
For a follow-up to the same child, reuse its original workspace and task nonce;
do not create a new nonce or reassign the child. This applies to native Luna
and DeepSeek and does not change their model-selection policies.

## Shared native writer and child-message contract

For gateway-backed API and DeepSeek routes, generate one stable nonce and run `native-agent` with it first; the gate records a gateway intent before checking/starting the already approved local service through its managed lifecycle. For a write task, then reserve the workspace before `spawn_agent`, bind the real child immediately after spawn, and release only at explicit finish/terminal. A read-only gateway child uses `record` after spawn. Luna uses only the writer lease; it never reserves a gateway. Ownership comes from trusted `CODEX_THREAD_ID` or `CODEX_SESSION_ID`; `--parent` is rejected as a forgery path. If a spawn is conclusively rejected before a child exists, run `dispatch-cancel` with the same nonce. If the spawn result is uncertain, keep the reservation until child identity/status is reconciled; never cancel a potentially live child.

```powershell
$taskNonce = [guid]::NewGuid().ToString()
node .\scripts\native-state.mjs reserve --workspace (Get-Location).Path --task-nonce $taskNonce --model MODEL_SLUG
# spawn_agent now, then bind the real child
$bound = node .\scripts\native-state.mjs bind --workspace (Get-Location).Path --task-nonce $taskNonce --child CHILD_THREAD_ID --model MODEL_SLUG --slot worker --task-name workstream_example_worker | ConvertFrom-Json
# After the host confirms the matching run has ended
node .\scripts\native-state.mjs finish --workspace (Get-Location).Path --task-nonce $taskNonce --child CHILD_THREAD_ID --registration $bound.writer.registration
```

Retain each successful bind receipt with its dispatch. Use its
`writer.registration` for that dispatch's finish. When the same child binds
again, the original nonce stays fixed and the new registration number is
required. A delayed receipt cannot finish the newer binding. Registration
numbers track writer bindings only and impose no reuse limit. Confirm the
actual host run before finishing. A wait timeout or an interrupt request
cannot establish completion. Use `complete` only for non-writer tasks.

Bind once per writer run. A duplicate bind cannot advance an active
registration. If an owned bind fails before commit, check the reservation
and reserve again with the original nonce before retrying. A new nonce
cannot reassign an existing child. Recovery of an old conflicting lease
requires the same parent, canonical workspace and completed worker, its
original nonce, no active registration, no conflicting dispatch, and
valid reopen authority. Age alone never frees a lease. Only a matching
finish can release a registered writer.

For API or DeepSeek agents, preserve the generated executor role. Use the
stable `_explorer` suffix for read-only work and `_worker` for implementation.
Switching provider never frees an existing project slot. Desktop work
requires a native Codex model.

The `SubagentStart` hook adds the instruction below to the newly started child's developer context when routing is enabled. Send just the task on `spawn_agent` only when the startup hook is trusted and enabled in the target chat's loaded scope and the working directory bound to the child exists and is usable. A shell tool's alternate `workdir` does not change the chat's working directory. If either condition is unconfirmed, include this instruction once with the initial native task. Check these conditions at dispatch, with no repeated checks for each tool or follow-up.

```text
Send the final result or blocker via native parent messages. Skip visible opening and progress prose; use English native messages to the parent as needed. After confirmed delivery, end with a zero-character final. If undelivered, use a concise final. Only the parent addresses the user. For an assigned router_swarm_board task, read its current revision, respect scope, and record evidence or blockers. Never approve your own work or poll.
```

For subsequent work on the same workstream in the same parent chat, prefer the
same eligible child ID, including a completed child that can be continued.
Recheck the effective executor and scope, and preserve the existing ownership,
backend gate, and writer lease requirements. The verified Codex v2
`followup_task` accepts only `target` and `message`; a `model` field is rejected
by the host. Keep the original model/provider binding on that child. If routing
now selects a different model, the hook blocks a replacement spawn for the
same registered workstream. Do not continue under the old binding or spawn a
replacement automatically. Report both options to the lead, who must
explicitly choose to continue on the existing binding or treat the
changed-model work as an independent workstream with a new key. Send only the
task delta on ordinary `followup_task` messages to the same child. If
the parent receives an authoritative notice that this child successfully
compacted, append the instruction once to the next follow-up already needed
for the task. Include it when reviving a child if continuity is uncertain. The
current collaboration interface does not expose a child-compaction notice to
the parent. Codex's `PostCompact` and `PreModelRequest` hooks do not inject
context, and child compaction does not run `SessionStart`. Native compaction
proceeds normally.

Send progress and verification to the parent as needed. After confirmed native delivery of the final result or terminal blocker, end promptly without whitespace, a marker, or prose.

The selected role supplies backend, model, and reasoning configuration. This route fixes the native DeepSeek role at `high`; it does not inherit the parent’s `xhigh` setting, so an `xhigh` parent request still runs this child at `high`. Use the selected role's fixed effort contract; do not override it with the parent effort merely because the host offers a reasoning-effort field. An older managed role may contain previous communication instructions. Refresh a conflicting managed role through its supported activation flow.

## If the route is a configured API profile

Use the immutable profile ID from the route/gate result, not a mutable label.
Before a gateway-backed API dispatch, create its stable task nonce and run the
native gate. The gate reserves a dispatch intent, verifies the generic owned
bootstrap journal and compatibility receipt, and asks that exact bootstrap to
observe the currently running Codex ancestor. Continue only when its executable
hash matches the approved runtime; stock, staged-only, missing-receipt, or
unobservable backends require restart/repair and must not spawn. The native
Luna, `same`, and `native:<slug>` routes do not use this API gateway gate.
For a write-capable API child, reserve and bind the full executor identity:

```powershell
$taskNonce = [guid]::NewGuid().ToString()
node .\scripts\native-agent.mjs --executor <profileId> --task-nonce $taskNonce --json
node .\scripts\native-state.mjs reserve --workspace (Get-Location).Path --task-nonce $taskNonce --model <exact-model>
# spawn_agent with task_name, agent_type, fork_turns:none, message; omit model
$bound = node .\scripts\native-state.mjs bind --workspace (Get-Location).Path --task-nonce $taskNonce `
  --child CHILD_THREAD_ID --model <exact-model> --executor api `
  --profile-id <24hex> --role native_api_<24hex> --provider-id api-native-<24hex> --slot worker | ConvertFrom-Json
# Only after the corresponding native run has ended
node .\scripts\native-state.mjs finish --workspace (Get-Location).Path --task-nonce $taskNonce `
  --child CHILD_THREAD_ID --registration $bound.writer.registration
```

For a read-only API child, gate first, then record the actual child without
taking a writer lease. `record` atomically consumes the pending gateway intent:

```powershell
$taskNonce = [guid]::NewGuid().ToString()
node .\scripts\native-agent.mjs --executor <profileId> --task-nonce $taskNonce --json
node .\scripts\native-state.mjs record --workspace (Get-Location).Path --task-nonce $taskNonce `
  --child CHILD_THREAD_ID --model <exact-model> --executor api `
  --profile-id <24hex> --role native_api_<24hex> --provider-id api-native-<24hex>
node .\scripts\native-state.mjs binding --child CHILD_THREAD_ID
node .\scripts\native-state.mjs complete --child CHILD_THREAD_ID --status completed
```

`record` and `complete` use the trusted `CODEX_THREAD_ID`; they never acquire or
release the workspace writer lease. A different parent is rejected, and a
different model/profile cannot overwrite the original binding. For every
API/DeepSeek follow-up, read `binding`, then run the gate against that original
profile and child:

```powershell
node .\scripts\native-agent.mjs --executor <profileId> --task-nonce $taskNonce `
  --reuse-child CHILD_THREAD_ID --json
# Require reuse_child:true and spawn:false; do not call spawn_agent.
# Send followup_task to CHILD_THREAD_ID.
```

For a write child, reacquire its writer reservation and bind the same child
before `followup_task`; for a read-only child, `record` the same child with the
same nonce and binding before `followup_task`. This consumes a fresh gateway
intent without creating a second child. A confirmed pre-follow-up rejection
can use `dispatch-cancel`; cancellation removes only the intent and preserves
the existing child status. An uncertain outcome keeps the intent. A global profile change affects only new children. Old
profiles cannot be removed by the settings schema; if the old profile gate
fails, report the failure and do not silently substitute the new profile.

Only when the user explicitly asks for a global fixed API configuration, update
`mode` and `fixedExecutor` in one CAS call:

```json
{
  "set": {"mode": "fixed", "fixedExecutor": "<24hex>"},
  "expectedSha256": "<snapshot revision>"
}
```

Use the MCP `router_settings_snapshot` revision and `router_settings_update`;
saving configuration is separate from an explicit Apply and a full Codex
restart. See [native API executors](../docs/native-api-executors.md) and the
[router settings MCP panel](../docs/router-settings-mcp.md).

## If the route is deepseek

Use native Codex collaboration for the task, including when the DeepSeek API credential comes from a DSH account. Resolve the dedicated child role first:

```powershell
$taskNonce = [guid]::NewGuid().ToString()
node .\scripts\native-agent.mjs --executor deepseek --task-nonce $taskNonce --json
```

Before emitting initial native spawn parameters, this command verifies the active native-isolated install journal, its runtime and bootstrap path, and the root compatibility receipt, then asks the owned bootstrap to observe the running Codex ancestor. The observed executable must match the approved patched binary hash. A legacy install without a verifiable receipt, a stock/staged-only runtime, or an unobservable backend is not ready; do not re-enable its task or spawn. For each DeepSeek follow-up, rerun the gate with the same nonce and `--reuse-child CHILD_THREAD_ID`; require `reuse_child:true` and `spawn:false`, then send `followup_task` to that child without spawning another. A missing or unhealthy installation fails closed: do not register a task, directly spawn the gateway, replay old work, or switch executors. Initial work returns `agent_type: "native_deepseek"`, `fork_turns: "none"`, and an informational `resolved_model: "deepseek/deepseek-flash"`. Call `spawn_agent` only for initial work, with the bounded `task_name`, `agent_type: "native_deepseek"`, and `fork_turns: "none"`; omit `model` so the child role selects its fixed DeepSeek model and `high` reasoning effort, regardless of the parent’s effort setting. Keep the same child for corrections: use native `wait` for completion and `followup_task` for that child; never spawn a replacement just because an observation window ended. The installer uses a current-user Task Scheduler task to keep the gateway independent of the DSH/Codex child process tree. After activation, fully exit and restart Codex for future chats to inherit the new user environment; an already running app does not refresh it.
For a private experiment, `--install-journal <path>` may select a different journal, but it must still prove the owned active install and exact runtime/bootstrap receipt; an empty value fails closed.

Apply the shared writer and child-message contract above before this spawn. For a write task, reserve after the gate and before spawn; bind immediately after. For a read-only task, consume the intent with `record` after spawn using `--executor deepseek --model deepseek/deepseek-flash`. On a confirmed pre-spawn refusal, cancel with `native-state.mjs dispatch-cancel --task-nonce $taskNonce`.

The default is one writer per workspace. Different workspaces may run in parallel. Read-only research may skip the writer lease, but a child, task, model, and parent chat must never be reassigned across chats. The native state file stores a hashed parent owner and the child thread ID; `who` filters to the trusted `CODEX_THREAD_ID`. A reservation is not auto-stolen when a short CLI exits: only an explicit `finish`/`release` or a verified terminal task clears it. If a host cannot expose enough native child identity to enforce the lease, say so and keep the task read-only rather than inventing a second scheduler.

## If the route is luna

Use the native Luna subagent supported by the current Codex host. Resolve the model from the actual catalog:

```powershell
node .\scripts\native-agent.mjs --executor luna --main-model $mainModel --json
```

Pass the actual current parent model in `$mainModel`. The resolver reads the current `CODEX_HOME/models_cache.json`, chooses a listed Luna model, and fails explicitly if none is available. It never invents a model ID or changes the parent's main model. Pass the resolved Luna `model` with `fork_turns: "none"`, wait natively, and continue the same child for fixes. The same reserve → spawn → bind → finish writer lifecycle applies to a write-capable Luna child.

## Active-chat peak/valley notices

The plugin hook runs `scripts/route-hook.mjs` on `UserPromptSubmit` and on `PreToolUse` for subagent spawn and follow-up tools with the supported quoted command `node "${PLUGIN_ROOT}/scripts/route-hook.mjs"`. It evaluates the route locally and injects a short `additionalContext` notice. It makes no network call, starts no child process, and calls no model.

The notice is sent once on the first observation for a chat and only when the effective phase, executor, API profile, or override source changes. A manual choice wins, and a sticky chat override outranks the schedule. The hook does not create a new chat, wake an idle chat, poll in the background, or interrupt a running task; only a new task uses the new route. `additionalContext` is model-visible context, not a UI banner. Per-chat state lives under LocalAppData, uses hashed filenames, and fails silently if unavailable. Set `SOL_LUNA_ROUTE_HOOK_DEBUG=1` only for local debugging.

Fixed mode is reported as a fixed executor selection. The same fixed selection stays silent across calendar boundaries, while a changed effective executor, API profile, or override source still triggers a notice.

Hook payloads expose `session_id` and `model`, not a reliable main/subagent role. A model name alone cannot identify a child, because `same` deliberately uses the parent's model. Suppress only a child identified by trusted native task state or explicit role metadata. For an unknown hook context, emit status information only; never instruct the model to start another child. Native child chats never recursively delegate.

## Completion and evidence

Use native `wait` and `thread/read` for the same child. A timeout means the task may still be running; retain the child handle and never start a duplicate. The lead reviews the returned diff, actual test commands and exit codes, and the evidence; do not claim desktop-panel acceptance from an isolated app-server test.
