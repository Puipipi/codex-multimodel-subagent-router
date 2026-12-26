# 路由设置 MCP 面板

该面板把 `native-api-settings` 的路由 JSON 暴露为可点击的 MCP App，并在插件设置页提供结构化设置。保存只修改固定位置的路由文件；stdio 入口 `plugin-mcp.mjs` 显式注入生产生命周期函数。`createPluginMcp` 工厂仍允许测试注入 mock，但 mock 结果不代表生产 API 可用。

## 入口与元数据

入口工具是 `router_settings_open`，只接受 `{}`。它声明：

```json
{
  "_meta": {
    "ui": {"resourceUri": "ui://router/settings"},
    "openai/ui": {"entrypoints": [{"type": "global"}, {"type": "thread"}]}
  }
}
```

`resources/list` 暴露 `ui://router/settings`，`resources/read` 返回 `text/html;profile=mcp-app` 的自包含 HTML。页面没有远程脚本、样式、字体或网络请求。

入口结果只返回 `resourceProvided: true` 和资源 URI，表示服务器提供了 UI 资源。它不返回 `opened`，也不证明宿主实际显示了面板或侧栏；实际显示必须在目标宿主中验收。

`initialize` 在 MCP `2025-11-25` 上声明 `tools`、`resources` 与：

```json
{
  "experimental": {
    "openai/settings": {
      "readTool": "router_settings_read",
      "updateTool": "router_settings_update"
    }
  }
}
```

`router_settings_read` 只接受 `{}`，返回 `SettingsReadResult` 形状的 `schema`、`values`、`layout`。每个 schema 属性都有当前值或默认值。`router_settings_update` 接收 `{set}`；原生设置页只提交发生变化的原始字段。

## 工具

| 工具 | 用途 |
| :--- | :--- |
| `router_settings_open` | 提供面板资源；接受 `{}`，不唤醒聊天或模型，不声称宿主已显示。 |
| `router_settings_read` | 读取结构化设置 schema、值和布局；只读。 |
| `router_settings_update` | 更新模式/固定执行器/峰谷选择；保存时使用 revision CAS。 |
| `router_settings_snapshot` | 读取完整嵌套配置、选择器和精确 revision，供面板渲染。 |
| `router_settings_save` | 用 `{settings, expectedSha256}` 保存完整配置；stale revision 被拒绝。 |
| `router_settings_save_profile` | 新增或编辑 API 配置；编辑生成新不可变版本，旧版本保留。 |
| `router_settings_check_credential` | 只检查本地 env/file/DSH 账号引用是否可用；返回 boolean，不返回密钥。 |
| `router_settings_list_api_models` | 按选定的 API 协议和凭据列出模型。 |
| `router_connection_diagnostics` | 读取最近本地连接错误分类。 |
| `router_settings_executor_status` | 调用只读生命周期状态；生产入口显示真实安装/兼容/网关状态，不启动服务或模型。 |
| `router_settings_apply` | 仅在用户点击后调用生产或注入的应用接口；不兼容 runtime 明确返回 unsupported。 |

所有设置工具都不接受文件路径参数。生产路径由 `defaultRouterSettingsPath()` 固定为本机 `LocalAppData` 下的 `sol-luna-deepseek-router/native-api/router.json`；测试通过隔离的 `LOCALAPPDATA` 注入临时目录。

## 面板行为

- 模式：自动峰谷、固定执行器、自定义峰谷。固定模式不使用峰谷选择；自定义峰谷只读取一组成对的高峰/低谷选择器。
- API 配置：名称、Base URL、Responses 或 Chat Completions、精确模型名、推理支持/默认值/参数名、凭据引用。
- 凭据来源：DSH 自动账号、环境变量名、绝对文件路径。界面没有 API key 输入框，也不会把 key 文件内容送到页面。
- DSH 自动账号的验收默认使用官方 origin 和默认路径 `https://api.deepseek.com`；旧 `/v1` 配置可继续加载但不等同于端点已验证，任意未被现有 gateway 验证的 path 也不应被描述为可用。凭据本地可用不等于认证通过。
- 环境变量凭据只检查当前 MCP 进程可见的环境。若宿主使用 `env_vars` 白名单启动插件，需要确认所选变量已被转发；面板不会读取或显示变量值。
- 编辑配置：以原配置为基准生成新 profile ID；旧 profile 保留给已运行的 child 续问。当前生效的固定/峰谷选择器会迁移到新 profile ID。
- 同名 alias：只能从被编辑的旧版本安全迁移；若 alias 已被另一配置占用，保存失败且不写入。
- 选择器：面板可使用 alias，但写入设置时统一解析为不可变 profile ID。仅修改标签/别名且 API 定义未变时，不会声称新增了角色。
- 保存：使用 `sha256` revision CAS。发生并发修改时提示重新载入，不覆盖其他窗口的写入。
- 连接检测：本地检查只说明“凭据引用可用”，不请求 API，不声称认证、余额或计费已验证。

## 上下文预算

API 编辑表单的“高级”区提供可选的“上下文预算（tokens）”数字输入：

- 取值范围是 1024–2000000 的正整数。
- 显式存在时作为 profile 定义的一部分参与 profile hash；缺失时保持旧 profile 的 hash 不变。
- 新配置默认填 128000。用户应按所选模型的上下文上限设置；这是工作预算，不是对模型真实上限的探测或声明。
- 编辑缺少该字段的旧 profile 时输入保持为空；留空表示不写入该字段。

`native-api-settings` 已支持 `contextWindow`。UI、MCP 输入 schema、范围校验和成功保存路径共享同一字段；测试必须实际走成功分支，不用动态跳过把未集成当成通过。

`router_settings_snapshot` 的 `capabilities.contextWindow` 会报告当前核心是否支持该字段；面板据此显示内联提示，避免用户把失败误解为保存成功。

安装、角色采用、网关健康和 API 验证是独立状态。面板显示“已保存”“角色已安装”“需重启”“本地网关”“API 调用”。生产入口注入 `getExecutorStatus` 后显示真实只读结果；写入 JSON 不会被说成已安装或可调用。

## 生命周期状态绑定

`createRouterSettingsService` 和 `createPluginMcp` 接受两个异步 seam：

```js
getExecutorStatus({settings, profileId?})
applyApiConfiguration({settings, expectedSha256?}, {settingsPath})
```

- 生产 `plugin-mcp.mjs` 显式注入 `native-api-install.mjs` 的同名函数；`createPluginMcp` 工厂仍可注入 mock 供隔离测试。
- 结果可返回上述字段的 boolean 或 `"unknown"`。`apiVerified` 在本阶段强制为 `false`；本地网关健康或凭据可用不会被当作模型/认证已验证。
- 已安装角色时 `restartRequired` 返回 `"unknown"`：新增角色应用后需要完整重启，但当前采用状态无法自动确认。面板不会把 unknown 永久显示成“必须再重启”，也不会通过手改 journal 伪造 accepted。
- `applyApiConfiguration` 返回 `applied:false, supported:false` 时，面板明确显示当前 runtime 未支持应用；只有 `applied:true` 才显示已应用。
- 工厂未注入时保留明确的 unsupported 默认，但 stdio 生产入口不使用该默认。

状态工具是只读的，且不会因本地健康推断 API 验证。状态详情会做常见凭据模式脱敏。

## 应用 API 配置

面板的“应用 API 配置”按钮是显式用户动作，工具为 app-visible 的 `router_settings_apply`：

- 生产入口注入应用接口后，按钮可用；不兼容 runtime 会在点击时返回明确 unsupported。工厂未注入时 `capabilities.applyApiConfiguration` 为 `false`，按钮禁用。
- 点击后使用当前保存的 `sha256` revision；stale revision 在调用注入接口前被拒绝，提示重新载入。
- 同一服务内并发应用只允许一个请求进入生命周期接口；重复点击显示正在进行，不会双重应用。UI 在请求期间禁用按钮。
- 生产 apply 把 `{settings, expectedSha256}` 和当前服务的 `settingsPath` 交给生命周期模块，确保保存、读取与应用使用同一路径；不下载或替换 runtime、不启动或重启 Codex、不调用模型。
- 若保存设置的 `enabled` 为 `false`，Apply 返回“自动分工已关闭”且不探测 runtime、不激活角色、不 arm 启动器。启用后，Apply 只接受经批准且位于 `CODEX_HOME/router-runtime/versions` 的 runtime；首次 arm 需要兼容性探针和当前用户环境 CAS，重复 Apply 仅复用同一有效 owned journal。失败时不报告 ready；dispatch 还会在 CLI 子进程上下文校验实际 Codex 祖先 executable hash，stock 或尚未重启时不 spawn。
- 保存 off 会先 CAS 解除 `router-runtime/bootstrap-install.json` 的 owned API 启动器；只有该文件真实缺失才尝试 legacy native-isolated journal。损坏或 foreign owner 会保留环境值并报告。现有 child 不会被终止；当前 Codex 进程不会热切换，解除只影响下次启动。
- Apply、设置更新及 off 清理跨 MCP 实例共用 `CODEX_HOME/router-runtime/maintenance.lock`。off 保存与停止在同一临界区完成；Apply 在锁内重新读取设置，拒绝已关闭或过期的配置，避免关闭响应后仍 arm 后台执行器。
- NativeTasks 终态回调先提交并释放其状态锁，再等待 maintenance lock 做 pending-disable 收尾，锁顺序不会反向嵌套。
- API dispatch 只接受 generic API bootstrap journal；DeepSeek dispatch 必须独立验证 legacy DeepSeek 安装 journal 和相符 receipt，不能借用 API journal。

在已安装且兼容的 runtime 下，lifecycle 的 apply 只应用 owned API profile roles/catalog/provider/Task；不自动下载或安装 runtime，不关闭或重启 Codex，也不调用模型。新增角色需要提示完整重启 Codex 后生效；当前状态读取只报告采用未知。

## UI bridge

页面用原生 `postMessage` 实现 MCP Apps 标准流程：

1. 发送 `ui/initialize`，携带 `appInfo`、`appCapabilities` 和 `protocolVersion`。
2. 读取宿主返回的 `hostCapabilities`、`hostContext`，应用主题变量。
3. 发送 `ui/notifications/initialized`。
4. 通过 `tools/call` 调用设置工具，并处理 `ui/notifications/tool-result`。

如果 `hostCapabilities.serverTools` 缺失，页面显示“宿主未提供 tools/call 代理能力”，禁用读写并停止。它不会伪造成功状态。

## 验证

```powershell
node .\tests\plugin-router-settings.test.mjs
```

测试使用真实 stdio MCP 子进程完成 `initialize`、`tools/list`、`resources/list`、`resources/read`、设置读取/更新/重读、CAS 冲突、非法 profile、alias 迁移、`resourceProvided`、生产只读状态、旧 runtime unsupported apply 与已移除的委派工具拒绝调用。另用注入 mock 覆盖 installed/healthy 状态、`apiVerified` 强制 false、状态详情脱敏、并发 apply 锁和 stale apply CAS。`contextWindow` 成功保存分支必须实际执行。

宿主实际是否把入口显示为永久侧栏或线程侧面板，仍需要在目标桌面版本中人工验收；静态测试和模拟宿主不能证明该显示行为。

## 电脑操作模型

选择「关闭」会保存 `computerUseExecutor: "off"`，即使没有可用模型也能保存。关闭会停止专用电脑操作派发，包括按任务类型、槽位、可识别的原生新建与已登记的续派。保持当前任务收尾和普通路由，不改变系统权限或桌面控制权。选择「继承普通路由」仍会派发给常规路由支持的原生模型。明确标为普通 worker 的任务即使使用 Terra 也不会被当作电脑操作。专用槽位、电脑操作角色和 `_computer_use` 后缀仍按电脑操作处理。选具体模型前需确认它支持电脑操作。

以 `luna` 查询职责槽位时，路由器会先从本机模型目录解析具体型号。目录不可用或 API 兼容检查暂停普通路由时，新建检查仍会核对同一项目和职责的原代理。无法确认绑定时先核实，禁止自动补建或替换模型。

## 共享看板

借鉴 [Antigravity Swarm](https://antigravity.google/docs/swarm/) 的公开任务简报和独立验收流程。只有跨职责协作才需要看板。小任务留给主会话。协调、监看与摘要复用现有会话和本地数据，避免额外模型和常驻进程。看板是 MCP 工具，不会自动派发、唤醒、授予写权限或改变模型。

1. 主会话通过 `router_swarm_board` 的 `read` 查询已登记成员、待办、阻塞和下一位负责人。每次调用都传项目绝对目录 `workspace`。身份取自宿主 `_meta.threadId`，目录按项目映射归并。子代理只能读所属项目，未登记的调用者无法访问其他会话。待办每页 24 项。返回 `next_offset` 时，用该值作为下一次 `read` 的 `offset`，直到 `next_offset` 为 `null`。读单项只传 `id` 和 `workspace`，`history` 保留最近 24 条事件，`evidence` 按修订号保留历次提交、返工意见和验收结论。旧版已丢失的提交证据无法自动恢复，验收人应退回原负责人重新提交。只写英文简报和证据摘要，不写密钥、账号、原始日志或私人资料。
2. 主会话 `assign` 填写任务 `id`、简报 `brief`、边界与排除项 `scope`、验收条件 `acceptance`、原登记名 `assignee`、独立验收人 `verifier`。优先用现有 explorer 验收，也可明确由 parent 验收。可附 `writes` 相对路径、`depends_on` 前置任务。执行前仍要核对授权、模型、实际空闲状态、写租约和 provider 门禁。首次登记前用正常工作简报，登记后再绑定看板。不要为了看板新开代理。
3. 主会话用英文告知原执行者任务编号。更新均带 `id` 和当前 `revision`。执行者 `start` 后才可 `submit`。阻塞用 `block`，解除后原人重新 `start`。各方可 `note` 留言并用 @登记名 标注接收者。留言不会自动发送通知。除开始外，每次更新都要在 `note` 提供简明证据或理由。过期回执先重读。
4. 验收人查实际 diff、测试和边界后选择 `verify` 或 `request_changes`。后者保留原执行者和范围，修订后重新提交验收。只有主会话能 `cancel`。看板完成、阻塞和撤销均不代表原生线程已结束。
5. 主会话读看板时，若所有待办的负责人和子代理验收人仍与原登记匹配、最新轮次已核实结束，且没有登记为运行中的成员，会提示 `quiet_with_pending_work`。无关历史记录不影响判断。中断只说明本轮已结束，任务仍需验收。状态不明时先复核原生宿主。新用户轮次只提示待办数量，不把留言注入钩子。空闲时不轮询。

## 界面语言

面板优先使用 MCP Apps `ui/initialize` 返回的 `hostContext.locale`，并监听 `ui/notifications/host-context-changed`。`zh` 语言使用简体中文，其他语言使用英文；宿主未提供 locale 时使用浏览器语言。切换只更新界面文本，不重新读取或保存设置，不重建编辑器，不修改输入值或原生执行器选择。用户命名与无法识别的上游诊断保留原文。

## 0.12.7：配置状态与错误记录

状态显示已保存配置，最近错误记录可重复查看窗口内的事件，不发送测试请求。

## 0.12.6：组合状态语言修复

原生模型与 same 同时选择时，英文界面正确翻译组合状态；当前聊天模型未知时仍明确提示派发失败。

## 0.12.5：原生执行器与 API 守卫分离

用户关闭自动分工时，所有执行器仍停止新派发。API 兼容守卫停用时，仅阻止 API/DeepSeek；原生 Luna、`same`、`native:<slug>` 不依赖 API 补丁。固定、峰谷、一次性和聊天覆盖均先确定实际执行器，再应用 API 守卫；不重写兼容状态，也不自动替换失败的执行器。保存返回的状态包含守卫信息，避免保存后与刷新后的状态不一致。

原生状态显示“模型目录已确认（未调用）”，只证明选定 slug 存在于本地目录。原“连接诊断”改为“本地连接日志诊断”，只读取当前聊天的近期有界错误分类，并非实时模型连接测试。用户开关关闭返回 `reason: routing_disabled`，本地日志缺失或不可读返回 `reason: local_logs_unavailable`；两者均不代表模型认证或连接失败。API 守卫不会阻止用户主动读取日志。

`tests/plugin-native-guard.test.mjs` 覆盖真实路由、hook、native-agent CLI、用户关闭开关、API 阻断、混合峰谷及实际 UI 状态/诊断处理函数；不发起模型请求。

## 每个会话的新建预算

在路由设置面板填入 `0` 到 `1000` 的整数。留空时不启用累计预算。
`0` 阻止新建，已存在的子代理仍可按原有权限续派。预算独立于宿主并发上限。
启用后，预算按父会话累计记录由路由钩子放行的新建请求。可复用而被拦截的请求不计入。
续派和任务完成不消耗也不归还预算。宿主收到放行请求后出现失败时，该次放行仍计入。
更改预算或暂时关闭再开启不会清除已登记的放行记录。

## 可选的 Windows 本机 HTTP 模式

本机多会话部署使用 [完整的本机部署目录](skill-deployment.md)，在安装前生成本机凭据。便携 ZIP 仍保留可离线启动的 stdio 配置。部署目录中仅 UserPromptSubmit 通过同一个 HTTP 服务调用 `router_prompt_hook`，不传用户正文。宿主会话标识必须和 MCP 元数据一致。PreToolUse 保持本地执行，只匹配新建和续派。SubagentStart 保持独立。服务不可用时，提交提醒可能缺失，下一次实际派发仍执行本地检查。

本机 HTTP 服务为提示共用一个按需启动的 Node 工作线程，最多同时接收 16 个提示请求。每次计算限时 1.5 秒，超时或队列已满就返回空提示，避免拖慢看板。宿主调用预留 10 秒，包含 MCP 连接和调度时间。插件无法控制请求送达前的等待。权限、原模型续派、写租约与新建预算检查仍在独立的 PreToolUse 中执行。

### 看板断线恢复

每次看板变更指定任务内唯一的 `request_id`，使用小写字母开头的短标识。任务变更和回执一起写入，最近 32 个回执可按原操作者和完全相同的参数取回。重放结果中的 `revision` 是原操作版本，`current_revision` 是当前版本。过期回执仍受任务 ID 和版本校验保护。不同操作者、更改参数和旧修订不能借重放执行操作。

仅当 MCP 连接中断且本机 HTTP 服务可用时，在同一聊天中用 `node scripts/board-recovery.mjs` 从标准输入接收看板参数 JSON。不要覆盖宿主环境中的会话 ID。先用 `read` 读取原任务并核对提交结果。丢失回执的写入只可按原编号和原参数确认，未提供编号的旧请求须先人工核对状态。服务停机期间不写副本、不新建任务、不切换其他会话。恢复服务后重新读取。权限拒绝、归属不明和版本冲突不得通过此入口重试。设置面板和其他插件不使用此恢复入口。

默认安装使用 stdio，由 Codex 启动设置服务。已单独配置 HTTP 的本机安装可让多个聊天共享一个设置服务。运行已安装插件的 `node scripts/router-settings-http.mjs` 时，服务读取该插件根目录的 `.mcp.json`。唯一的服务器条目须为本插件，传输类型为 `http`，地址为 `http://127.0.0.1:<端口>/mcp`，并通过 `http_headers.Authorization` 配置 Bearer 及 64 位小写十六进制随机值。安装程序应仅向当前用户开放存有令牌的配置文件。

首次连接前须启动一次服务。计算机重启后需要重新启动服务，除非已单独配置登录启动。插件钩子不启动服务。端口占用时，新进程退出并保留原进程。服务按请求读取宿主提供的聊天 ID。设置读取、保存及显式 Apply 继续使用与 stdio 相同的处理逻辑。

启用 HTTP 配置前，可用同一安装目录的 `node scripts/router-settings-http.mjs --check` 检查服务。检查通过 loopback 发起经认证的 MCP 握手，核对服务版本和设置能力，不启动任何服务。Windows 隔离宿主验证过，外部服务以原端口和令牌重启后，已有聊天可再次打开设置面板。若缺少独立的服务启动和恢复机制，使用默认 stdio。保留本地命令钩子来检查派发和续派，避免 HTTP 服务故障使这些检查失效。

### 可选的 Windows Task Scheduler 控制器

`scripts/router-settings-http-task.ps1` 是显式调用的本机控制器。它只管理同一用户、同一规范化插件目录对应的计划任务；任务名称和所有权标记由当前 Windows SID 与完整包路径生成。每次操作先读取脚本相邻的 `.codex-plugin/plugin.json` 和 `.mcp.json`，并要求唯一 MCP 服务项是本插件、HTTP 地址为 loopback、认证值符合格式。校验期间不会输出或记录 `Authorization`。因此应在已独立配置为 HTTP 的候选包副本中调用；控制器不切换配置，也不触碰日常清单。

```powershell
# 在目标 HTTP 包目录下运行；安装不立即调用 Start，但恢复触发器可能在一分钟内启动服务。
powershell.exe -NoProfile -File .\scripts\router-settings-http-task.ps1 Install
powershell.exe -NoProfile -File .\scripts\router-settings-http-task.ps1 Start
powershell.exe -NoProfile -File .\scripts\router-settings-http-task.ps1 Status
powershell.exe -NoProfile -File .\scripts\router-settings-http-task.ps1 Remove

# 仅在明确选择登录自动启动时使用：
powershell.exe -NoProfile -File .\scripts\router-settings-http-task.ps1 Install -AtLogOn

# 从任意工作目录操作一个隔离的 HTTP 包副本：
powershell.exe -NoProfile -File C:\path\to\package\scripts\router-settings-http-task.ps1 Status -PackageRoot C:\path\to\package
```

任务以当前用户 SID、交互式登录和最低权限运行，只有一个直接 `node.exe scripts/router-settings-http.mjs` 动作；实例策略为 `IgnoreNew`，没有执行时限。任务带一个从安装后一分钟开始、每分钟重复且不设结束时间的恢复触发器；Windows 在实际宿主测试中确认，服务异常退出后该触发器能重新启动服务，重复启动不会多出 Node 进程。安装后服务可能在一分钟内自动起来，即使未指定登录触发器；在已登录的当前用户会话内运行。Task Scheduler 的 `RestartCount` / `RestartInterval` 元数据也设为每分钟、三次，但 Windows 的按需启动实测未依赖该设置恢复。`Install` 对相同任务幂等；如果同名任务的规格不同，必须先显式 `Remove`，不会自动停止或替换。外来或身份不符的同名任务不会被覆盖。`Start` 要求任务规范匹配，并在接受 readiness 前确认 loopback 端口进程是该包的 Node 服务，再运行带认证的 `--check`。`Remove` 先验证身份、禁用任务、停止并注销它，不删除包文件；即使清单已切回 stdio，仍可从包目录移除该包自己的任务。移除任务后再删除或移动包目录。端口若被非任务服务占用则启动验收失败。`Status` 不回显配置内容或令牌。登录触发器只有在 `Install -AtLogOn` 显式指定时才额外创建。不要将本控制器用于 stdio 清单的 Install/Start。

升级到另一个规范化安装目录时，任务身份也会变化。若新版配置复用同一端口，先从旧版本包调用 `Remove`，再在新包安装；旧任务不会被新目录的控制器移除。

在临时包副本上进行 Task Scheduler 验收的命令顺序：

```powershell
$taskScript = Join-Path $fixtureRoot 'scripts\router-settings-http-task.ps1'
& $taskScript Install -PackageRoot $fixtureRoot
& $taskScript Status -PackageRoot $fixtureRoot
& $taskScript Start -PackageRoot $fixtureRoot
& $taskScript Status -PackageRoot $fixtureRoot
& $taskScript Remove -PackageRoot $fixtureRoot
```

要验证登录触发策略，在独立 fixture 中改用 `Install -AtLogOn` 并检查 `Status`。实际计划任务注册、启动、崩溃恢复和注销必须在隔离 fixture 中实测；脚本/命令示例本身不构成宿主验收结果。


### Stable project directories

The optional project-workspaces.json next to router.json maps stable project
IDs to absolute directories. For example,
{"cua":["C:/isolated/cua-old","C:/isolated/cua-new"],"ict":["D:/isolated/ict"]}.
Use lowercase letters, digits
and underscores for project IDs. Each exact directory belongs to at most one
project. Without a mapping, reuse matches the exact workspace as before.

The mapping applies to child selection within the same parent chat and
responsibility. A directory alias does not change the child's registered
workspace, write lease, permissions, or native target. Keep a version or
release label in the spawn or follow-up message. The first spawn in a mapped project uses the name returned by the router,
for example workstream_cua_worker. Existing children keep their registered
task names.
