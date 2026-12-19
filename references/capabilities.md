# 当前能力与证据边界

## 2026-12-01 候选源码与上游对照

桌面内置 CLI `0.171.0-alpha.13.2` 在独立配置目录中使用 GPT-6.2 Sol 的模型目录项和回环测试服务。默认候选配置向主模型提供 `spawn_agent`、`followup_task`、`send_message`、`list_agents`、`interrupt_agent`、`wait_agent` 六项协作工具。显式选择上游 v1 配置后，同一测试收到零项协作工具。两组测试均返回固定文本。复测命令为 `node tests/patchless-host-tools.mjs <桌面内置 CLI 绝对路径>`。

| 上游快照 | 候选实现与验证范围 |
| --- | --- |
| [oil-oil/codex-deepseek-subagent · 978b079](https://github.com/oil-oil/codex-deepseek-subagent/tree/978b079524d22318625d14fe7d7f40cc8ec66fce) | 使用外部 provider、角色、模型目录及安装清单。保留父模型协作设置，v1 仅供显式对照。检查 SQLite 路由时同时验证宿主记录的父线程。 |
| [HernanJiang/CodexRouter · b85175f](https://github.com/HernanJiang/CodexRouter/tree/b85175f97dc59c98a07c77fef9bfde2367c972d4) | 采用连续三轮检测。候选默认关闭拦截，显式启用时区分工具参数和完整输出，保留大小写、标点及结构变化。 |
| [Yeachan-Heo/oh-my-codex · 91fd13c](https://github.com/Yeachan-Heo/oh-my-codex/tree/91fd13c0e11a042664f229b4f48e1528695b7f9d) | 参考持久撤销记录，在路由登记、网关续派和原生续问钩子检查已登记子代理权限。下方桌面宿主验收记录了撤销目标续用时的真实拦截。 |
| [duolahypercho/codex-router · 8549189](https://github.com/duolahypercho/codex-router/tree/8549189105c64d22a0503c37bb73316a22edfbcb) | 累计输入预算追踪器保留为实验模块。正式网关默认保留工具输出原文，任务意图分类仅在显式传入任务文本时提供建议。 |

设置页的“应用 API 配置”继续使用已批准 runtime 的安装和回滚流程。

### 2026-12-01 桌面宿主验收

- **零补丁子角色跨提供方派发失败。** 在独立配置中，桌面内置 app-server `0.171.0-alpha.13.2` 保留父模型的六项 v2 协作工具。原生 `spawn_agent` 创建一个子线程，父线程收到英文回传。SQLite 中的父线程、模型、`high` 推理强度及角色均符合预期，但子线程的 `model_provider` 是父提供方 `hook_fixture`。两个独立回环地址中，父地址收到该子模型的两次请求，角色声明的 `fixture_external` 地址收到零次。当前版本的 `codex-rs/core/src/agent/role.rs` 在应用角色覆盖时忽略 `model_provider`。预检停止，未向 DeepSeek 发送请求。
- **候选 PreToolUse 拦截通过。** 仅在临时配置中审阅并批准该事件。宿主将撤销目标的实际工具名报告为 `collaborationfollowup_task`，`hook/completed` 返回 `source=plugin`、`status=blocked`，事件文件属于 `codex-multimodel-subagent-router@codex-multimodel-subagent-router`。模型端使用固定的本地回环响应。
- **同工作线匹配输入对照完成一组。** 同一父线程和工作目录，两个原生 `gpt-6.2-astra` 子线程均使用 `medium`，收到相同任务文本并发送同一英文回传。续用整轮两次请求，未缓存输入 233 token，耗时 13.283 秒；新建整轮两次请求，未缓存输入 1,315 token，耗时 21.947 秒。计数取每次原生用量的输入减缓存输入，耗时取宿主轮次记录。工具输出 token 和实际账单金额无独立测量。

历史安装基线日期：2026-11-14；本次源码更新：2026-11-15，候选版本：0.13.1。证据分层，不把旧补丁记录当作当前运行能力。

| 层级 | 已有证据 | 结论与边界 |
| --- | --- | --- |
| 源码契约 | route、native-agent、native-state、plugin-state、API settings / runtime gate | 支持精确模型选择、可信归属、单 writer 租约、不可变 child/profile 绑定；native 与 API guard 分离。实现存在不等于主机已验收。 |
| 离线验证 | 仓库 tests 的 fixture / mock、分发包和身份迁移测试 | 只证明对应源码契约及隔离文件操作。检查命令见 [README](../README.md)，结果以运行输出为准。 |
| 当前主机 native | 2026-11-14 原生 gpt-6.1-sol 子代理实际读取文件并回传，主控获得返回 | 证明该原生模型的本次读文件与回传；不推及所有模型、API 或 GUI。 |
| 当前主机旧安装 | 官方 app-server initialize 返回 0.167.0-alpha.4.1；0.12.8 两个 hooks 为 enabled/trusted；旧缓存 MCP initialize/tools/list 得到 21 个工具，resources/read 读取 ui://router/settings 静态 HTML 成功 | 证明旧安装的枚举、静态资源和 hook trust；没有 tools/call、浏览器交互或新 0.13.0 安装验收。 |
| 候选隔离安装 | 官方 0.167.0-alpha.4.1 在独立 home 按预注册 marketplace → prepare → begin → 官方 plugin add → activate 完成安装/身份切换；随后真实 rollback 通过 | 仅新插件 enabled、唯一新 canonical SKILL；旧 scripts/cache 保留，隔离 settings/tasks/leases/guard hash 不变。回滚后仅旧插件 enabled，新 config 表移除，未发生默认双启用。 |
| 候选隔离 MCP/hook | 新实际 cache 的 stdio MCP initialize、21 个工具及 86417 bytes 静态设置 HTML 读取成功；官方 hooks/list 只列新 2 项 enabled/untrusted | 证明隔离协议枚举与静态资源，不是 tools/call、真实 GUI 或外模型成功；新 hook 未获人工授信。 |
| 当前 API 兼容状态 | 只读 guard 为 disabled，理由为兼容补丁尚未通过当前 Codex 版本验证 | API/DeepSeek 不据此派发。状态字段并非实时连接测试；未改 guard、settings 或用户开关。 |
| 历史切换前基线（2026-11-14） | 当时日常真实安装仍为 0.12.8，0.13.0 尚未在该主机切换；该轮没有真实 GUI、DeepSeek/API/DSH 外部调用，未执行 Apply、启网关或构建/patch CLI | 仅描述当时证据；后续安装状态见下一行，不能据此声称 GUI、认证、推理或外部工具执行通过。 |
| 当前只读安装核对（2026-11-15） | 主控在当前 0.169 宿主只读确认：0.13.0 新版 enabled、旧版 disabled；hooks/list 两项 hook 均 trusted | 仅安装/授信状态核对；本次 0.13.1 尚未验收，待安装与宿主检查，不是 GUI、分工提示送达、native/API 或电脑操作验收。 |

旧 0.10/0.11 和 CLI 0.164 的补丁、授权、安装与验收记录仅为 [按需历史资料](history/README.md)。2026-11-14 的 CLI 基线为 0.167.0-alpha.4.1；2026-11-15 当前宿主 0.169.0-alpha.11.1 已只读核对 UserPromptSubmit/PreToolUse 的 `turn_id` 同源及 ThreadSpawn 的 `agent_id` 子身份契约，该检查不是 native/API/GUI 验收。旧 hash、receipt、角色发现和成功/失败记录不能替代当前兼容校验。配置/凭据存在、catalog 可读、MCP 资源可读均不等于外部调用成功。

当前日常主机基线与候选隔离官方安装/回滚证据均由主控独立核验，不在发布包内存放本机路径、原始配置、身份 ID 或日志。日常主机后续切换、hook trust 与 GUI/外部调用结果以对应日期的本机 receipt 按需读取；本表不是永久状态声明。

## 本次提示与电脑模型设置

路由提示由 UserPromptSubmit 触发。仅创建或续用子代理时，PreToolUse 才会补发当轮遗漏的提示。普通工具不启动该插件的 PreToolUse 命令。源码与隔离测试覆盖：每个新宿主 turn 的短分工上下文、同 turn 事件/并发去重、路由变化独立提示、旧 state 补提醒、无 turn_id 保守兼容、agent_id/default/同模型 child 抑制及 off 优先。只保留最近 turn 的去重记录；任意乱序旧事件不承诺 exactly-once。上下文是软约束，不会自动 spawn，不能保证主智能体每次委派；持久写入至 stdout 之间仍有终止窗口，写入不代表模型已收到。

`computerUseExecutor` 默认 `inherit`，可选 `off` 单独关闭电脑子代理派发，也可保存当前目录的精确原生模型；电脑任务使用 `route --task-kind computer-use`，off 和一次性显式选择优先，之后才是专用模型与普通继承路由。API/gateway 及缺失模型明确不可用，不静默换模型；目录可选不代表已验证电脑操作能力。设置 read/update/save、UI 中英文本和收集路径已由隔离测试覆盖；本轮未做真实电脑操作、宿主分工送达或新版本 GUI 验收。
