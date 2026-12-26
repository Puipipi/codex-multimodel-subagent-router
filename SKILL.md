---
name: codex-multimodel-subagent-router
description: Use when Codex leads the current conversation and delegates project file work to an explicitly resolved native model or guarded API executor under the configured peak/valley policy.
metadata:
  short-description: Codex 主控 · 多模型峰谷子代理
---

# Codex 主控 · 多模型峰谷子代理

主智能体保持当前会话、模型和 provider，负责拆任务、判断方案及审阅 diff 与证据。问答、简单搜索、小修改和短验证由主智能体直接完成。确需独立审阅、实质并行或专用电脑操作时才使用子代理。用户最新指令优先，子代理不得递归委派。

先运行安装目录中的 `node scripts/route.mjs --json`，按返回的有效执行器和状态决定是否派发。一次性选择优先于会话选择，会话选择优先于配置日历；fixed/scheduled、`luna`、`same`、`native:<slug>` 与不可变 API profile 均保留原有解析。默认日历为 2026 年 Asia/Shanghai 工作日峰谷规则，日历与价格规则不是实时价格查询。

路由查询和 native-state 登记使用这份 Skill 目录下的脚本。Windows 上的固定入口为
node (Join-Path $env:USERPROFILE '.codex/skills/codex-multimodel-subagent-router/scripts/route.mjs') --json
已有会话按此入口重新查询。聊天记录里的 plugins/cache 版本目录会保留旧行为，升级后不要继续使用。

派发时把职能角色与执行器分开：只读搜索、代码地图和审阅用 Codex `explorer`；修改、构建和测试用 `worker`；通用任务可用 `default`。桌面/浏览器任务先用 `--task-kind computer-use`，并使用 computer-use skill。`--slot` 只标记路由器的复用槽位；它不会创建 Codex role，也不选择模型。`native_spawn` 返回 `agent_type` 时原样保留，它可能是 API/DeepSeek 执行器角色；其他原生任务才按需要选择 Codex 的 `default`、`worker` 或 `explorer`。模型和 provider 按路由结果单独传递，不用 role 名替代。

涉及 Windows/浏览器实际交互的委派，先运行 `node scripts/route.mjs --task-kind computer-use --json`，按返回的精确 `native_spawn` 派发普通原生 child；该 child 仍遵守 computer-use skill 和用户权限。`computerUseExecutor` 默认 `inherit`，沿用常规路由。选 `off` 后，专用电脑操作子代理不再新建或续派，不能通过一次性覆盖或改名绕过。已在执行的任务可收尾。遵守现有桌面权限，目录可选不代表已验收。

多方协作按 [共享看板流程](docs/router-settings-mcp.md) 使用 `router_swarm_board`。每次写操作带唯一 `request_id`。仅在连接中断时，在当前聊天通过标准输入把相同的看板参数 JSON 传给固定入口的 `node scripts/board-recovery.mjs`，先 read 原任务，核对已提交的修订。如需恢复回执，只重放同一请求编号和原参数。权限拒绝不走恢复入口，不代填会话 ID。主会话先读当前项目，按登记工作线给原执行者分配简报、范围、禁区、依赖和完成条件。验收交给独立的原 `explorer` 或主会话，核对改动和测试证据，返工退回原负责人。看板任务名与版本不改变 `task_name`。协调、监看、摘要由主会话和看板承担，不另开代理。小任务直接处理，空闲不轮询。

准备派发且不确定已有子代理时，先运行 `node scripts/route.mjs --roster --workspace <absolute-path> --json`。同一会话优先续派给同项目、同职责、同执行器和同模型的已有代理，跨目标也可以沿用原工作线。用 `--slot` 和 `--workstream` 解析本轮派发。首派说明责任范围与验收证据，同类小改合并，高风险改动的独立验收发现交回原负责人。每会话的新建预算在设置面板单独配置。预算用完后，符合原有权限检查的续派仍可进行。

写入任务保留本次 `native-state.mjs bind` 返回的 `writer.registration`。核实对应的宿主任务已结束后，向 `finish` 传 `--registration` 和本次登记号。复用原代理时保留原工作目录和任务标识，重新绑定后使用新的登记号。等待超时或请求中断不能证明结束。

## 五个不变量

Windows 沙箱可以只读核对宿主已有登记，登记和写租约更新仍由原宿主完成。区分登记次数和宿主完成轮数。若 `host_inventory_unavailable` 或 `host_turn_unconfirmed`，在原宿主核对目标和最新轮次。`notLoaded` 本身不表示关闭。仅在最新轮次已结束、归属、权限、模型和租约均匹配时，向原目标续派一次实际任务。失败保留原始报错，不自动重试或新建。

历史索引与原生回执冲突时，用 `--roster --host-turn-stdin` 对照同一子代理和轮次。若发现 `reconcile_legacy_identity` 或已完成的旧写入租约，按[原主会话核验流程](references/execution.md)处理。只读查询不会重写登记或释放租约。

AI 按任务复杂度决定新建代理的推理强度，常规任务沿用默认值即可。AI 的偏好可用 `--preferred-effort <level>`，复用时保留原强度，由主会话补充审查，不逐项询问用户。只有用户明确指定原生子代理的推理强度时，在路由查询中加入 `--reasoning-effort <level>`。用户硬性要求对应的首次派发和续派均须把路由返回的 `required_message_prefix` 放在英文 message 开头，用户无需填写标记。核对原目标的当前强度，不能用主会话强度或旧快照代替。强度不符或未核实时保留原代理，报告限制，禁止自动降级续派或补建。未指定强度时沿用原代理的设置。

对需复用的原生 `explorer` 和 `computer-use`，创建后用 `native-state.mjs record-native --slot <explorer|computer-use>` 登记宿主确认的 child ID 和工作线，不占写租约。宿主确认完成后调用 `complete`，下一轮用 `followup_task` 继续原子代理。具体参数见执行契约。

1. **模型选择**：原生 Luna 从当前 catalog 解析；`same` 使用当前会话精确模型；`native:<slug>` 必须存在。API 使用不可变 profile ID。不可用就报告，不猜模型、不静默切换 backend、账号或 provider。
2. **可信归属**：native 归属来自 `CODEX_THREAD_ID` / `CODEX_SESSION_ID`，MCP 只信 `_meta.threadId`；不伪造 parent，不跨会话重绑。每个 child 保持原 nonce、模型、role、provider 和 profile，后续修改复用该 child。
3. **租约**：写任务 reserve → spawn → bind → finish，冲突拒绝；不凭超时偷租约。结果不确定时保留 reservation；只读 gateway child 也要 gate → record，终态 complete。
4. **兼容校验**：先解析执行器，再应用对应 guard。用户关闭则不创建或自动续问子代理；在途任务可收尾；API/DeepSeek 要求当前运行 CLI 与批准 receipt 的 hash 匹配。原生执行器独立于 API guard。普通路由不安装、Apply、独立启网关或改全局配置；仅已批准 runtime 的 gate 按既有受管生命周期检查/启动服务，不得绕过 gate；保存设置与显式 Apply 分开。
5. **身份兼容**：活跃 plugin/marketplace/MCP/skill 名为 `codex-multimodel-subagent-router`；旧 `sol-luna-deepseek-router` state 根、schema、租约、绑定、managed markers、任务名与 env/header keys 不迁移、不复制、不重算。只发现一个 canonical skill，插件无 `skills/` 目录或 manifest `skills` 字段。

## 按需读取

- 派发、回传、writer 生命周期和 native/API gate：先读 [execution.md](references/execution.md)，再执行其中对应分支。
- 判断“现在可用吗”：读 [capabilities.md](references/capabilities.md)，区分源码契约、离线验证、当前主机实测和未验收。
- 排查旧补丁、授权或验收问题：读 [历史索引](references/history/README.md)，按需打开原位 dated docs，不将旧 0.164 补丁当作当前 CLI 能力。
- 安装身份切换与回滚：读 [迁移说明](docs/identity-migration.md)；canonical 复制排除 `codex-plugin/`，旧目录保留 scripts 以兼容在途引用。

路由开启时，可信且已启用的 `SubagentStart` hook 在子代理启动时注入 [简短交接提示](references/execution.md)。仅当确认目标会话加载范围内的启动 hook 可信且已启用，并且子代理绑定的工作目录存在且可用时，首次派发才省略提示。工具调用指定其他工作目录不改变会话工作目录。任一条件无法确认时，首次派发附一次提示。同一主会话中，按项目与职责续派给原子代理，包括已完成但可继续的子代理。首次派发使用稳定的 task_name（例如 workstream_cua_computer_use、workstream_ict_worker），开发版本、分支、目录和具体子任务只写在任务消息里。通过 node scripts/route.mjs --slot <worker|explorer|computer-use> --workspace <cwd> --workstream workstream_<project>_<role> --json 核对结果，并使用路由返回的原目标与登记名。项目换目录时，通过受信任的 router.json 同目录下的 project-workspaces.json 登记新旧绝对目录；续派时保留原登记工作区和写租约。续问前向原生宿主核实目标仍可续用，并核对有效执行器、工作目录、权限、写租约和归属；只发送任务变更。Codex v2 `followup_task` 只接受目标和消息，不提供模型切换参数。当前路由模型与已有同工作线绑定不同时，不得自动新建替代子代理，也不得把新模型任务发给旧绑定；说明当前选择和原绑定。用户没有硬性指定新模型且返回 original_binding_option 时，主会话优先在原路由命令上追加 --continue-original <原 child ID>。仅当返回 followup_task 时，沿用原模型、工作区、nonce 和目标，worker 先用原登记 reserve 和 bind，消息以 required_message_prefix 开头。此选择只对本次续派生效。强制新模型或核验失败时保留原代理，由主会话自行处理或说明限制。收到该子代理成功压缩的权威通知后，在下一次原本就需要的跟进中附一次提示。

子代理按需通过原生消息向父智能体更新进展并交接，只有父智能体与用户沟通。确认交付最终结果或终止阻塞后，final 必须为零字符。原生交接未送达时，用简短 final 交接。主智能体审阅实际结果，不把 mock、包哈希或 agent 报告当作 GUI/外部调用验收。
