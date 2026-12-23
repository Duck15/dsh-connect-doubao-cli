# dsh-connect-doubao-cli

把本机 **豆包 CLI（`doubao`）** 或 **直连模式（优先复用本机豆包 CLI 登录态，未登录时扫码登录）** 接入 **DeepSeek Harness（DSH）** 的插件：把当前登录账号可用的模型注册成 DSH 的一个模型供应商（`doubao-cli`），在 DSH 里选这些模型对话时，实际调用的是豆包 CLI 或豆包大模型接口，消耗的是对应账号的额度。

连接方式可在 **设置 →「豆包 CLI」→「连接模式」** 随时切换（默认 **代理模式**，通过 `doubao` CLI 调用）：

- **代理模式（默认）**：复用本机 `doubao` CLI 的登录态；模型目录实时来自 `doubao model list --json`（如 Auto、豆包 2.2 Turbo、豆包 2.1 Lite、DeepSeek V4、Kimi K3、GLM 5.4、Qwen 4 等，具体以账号实际返回为准）。
- **直连模式**：本机已登录豆包 CLI 时自动复用其登录态与设备 ID（只读读取 CLI 登录存储，不启动 CLI 服务）；未登录时在设置页用豆包账号**扫码登录**（豆包 App 或飞书 App 扫码确认，扫码协议与官方 CLI 一致），随后直接请求豆包大模型接口（`/chat/completion` SSE），不启动 CLI 子进程、无冷启动等待；模型目录来自豆包网页接口（登录前或接口异常时可回退到 CLI 模型目录）；真实思考内容实时显示在「思考」块。**带 DSH 工具时切到本机豆包 CLI 的 ACP Task 会话**：通过内置 stdio MCP server 把 DSH 工具以原生函数工具注入，模型发起原生工具调用 → 适配器转成 DSH 原生 `tool-call` 块，由 DSH 正常审批、执行并按原生工具卡片展示，工具结果再回传同一条 Task 会话继续推理（不再依赖提示词标签协议，工具循环也不再每轮新建会话）；关闭 `toolBridgeEnabled` 时退回提示词 `<dsh_tool_call>` 标签协议。
- 每轮推理强度（low / medium / high / xhigh / max）直接映射为 `doubao --effort`（代理模式）或接口的 `reasoning_effort` 档位（直连模式），并带出模型返回的默认强度。
- 一次 DSH 模型调用默认 = 一次 `doubao -p <prompt> --output-format stream-json`（稳定通道）；也可切换为 `doubao acp serve`（ACP 通道），把 DSH 工具集通过内置 stdio MCP server 注入豆包，让豆包真正调用 DSH 的工具。文本增量实时转成 DSH 的流式 chunk，执行途中的工具调用与工具结果以「思考」过程块实时显示；步骤间的文字思考放进独立的思考块。
- 每轮都是无状态调用：把 DSH 给出的完整对话压平后交给 CLI / ACP / 豆包网页接口（新建会话），不复用会话历史，因此没有会话失效、历史回放与跨轮状态问题。
- 不需要 API Key，只复用本机 `doubao` CLI 登录态或直连扫码登录态（优先复用本机 CLI 登录态）；唯一运行时依赖是宿主同款的 `@deepseek-ai/schemastery`（用于导出可编辑配置 schema）。
- 每日 **自动签到领额度**：每天定时（北京时间，默认 08:10）用本机豆包登录态打开官方活动页领取「每日签到」额度；启动时若今天还没签且已过签到时刻会尽快补签，设置页可查看今日状态并「立即签到」。
- **账号积分展示**：设置页状态条显示豆包账号剩余可用积分（订阅概览接口的 `total_remaining_amount`，与网页版「余额」一致）并支持「刷新积分」；在聊天页选中「豆包 CLI」模型时，输入框右侧（模型选择器旁）会显示一个小巧的积分角标，每 10 分钟自动刷新。
- 在 DSH **设置 →「豆包 CLI」**（或「插件」页里本插件条目的配置区）直接可视化调整全部参数，修改后即时保存并生效，无需点保存按钮，也无需改 YAML 或重启。

## 前置条件

1. DSH `0.3.0-rc.x`。
2. **代理模式（默认）**：本机已安装豆包 CLI，且已登录：

```bash
doubao --version
doubao auth status     # 输出「登录成功」即可
doubao model list --json | head -c 300
```

3. **直连模式（可选）**：本机官方豆包 CLI 已登录时会自动复用其登录态（无需再次扫码）；否则无需安装豆包 CLI，在 DSH 设置 →「豆包 CLI」→「连接模式」选「直连模式」，再在「直连登录」面板点「扫码登录」，用豆包 App（或飞书 App）扫码并确认即可（登录态落盘在本机，之后可长期复用）。若要在直连模式下调用 DSH 工具（默认开启 `toolBridgeEnabled`），仍需本机已安装并登录豆包 CLI（工具调用走 `doubao acp serve` 的 Task 会话）。

## 安装

```bash
git clone https://github.com/pdkst/dsh-connect-doubao-cli.git
dsh plugin --profile desktop add link:/path/to/dsh-connect-doubao-cli
```

`dsh plugin` 会转发给 pnpm，并把插件加入该 profile 的 `dsh.profile.bundles`。完成后**重启 DeepSeek Harness**，在聊天页的模型选择器里就能看到分组「豆包 CLI」。

卸载：

```bash
dsh plugin --profile desktop remove dsh-connect-doubao-cli
```

> 其它 profile（web / tui / headless）同理，把 `--profile` 换成对应名称即可。

## 配置（DSH 设置页可调）

打开 DSH **设置 →「豆包 CLI」**，即可看到分组表单并修改以下全部配置项；修改后约 0.3 秒防抖自动写入 profile 层并热更新（`loader/volatile-update`），无需点保存按钮，也无需重启。模型目录、超时、提示词压平等改动即时应用到下一次调用。

配置 schema 通过 `lib/config.js` 的 schemastery `Config` 导出，所有字段都标记为 `.volatile()`（DSH 只会把 volatile 字段投影为设置表单，也只有它们允许被设置页写入），并带中文说明。插件还通过 `registerConfigurableProviders` 和 `registerModelDiscovery` 把 `doubao-cli` 登记为「由本插件设置命名空间配置」的供应商，设置命名空间取 Loader 条目的实际 id（通常为 `dsh-connect-doubao-cli`）。

也可以在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里手写覆盖（等价于设置页保存的底层配置）：

```yaml
- id: dsh-connect-doubao-cli
  config:
    timeoutSeconds: 900
    permissionMode: always_allow
    workspace: /Users/zhanglu/projects/my-project
```

| 分组 | 配置项 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 基本设置 | `mode` | `proxy` | 连接模式：`proxy` = 代理模式（通过本机 `doubao` CLI 调用，默认）；`direct` = 直连模式（优先复用本机豆包 CLI 登录态，未登录时用豆包账号扫码登录；普通对话直接请求豆包大模型接口，带 DSH 工具且开启 `toolBridgeEnabled` 时改走本机豆包 CLI 的 ACP Task 会话做原生函数工具调用）；切换后自动重新加载模型目录 |
| 基本设置 | `enableProvider` | `true` | 是否注册模型供应商；关闭后模型选择器不再出现「豆包 CLI」分组 |
| 基本设置 | `cliPath` | `''` | `doubao` 可执行文件路径或命令名；留空按 PATH 查找；修改后自动重新探测并刷新目录（代理模式必需；直连模式下仅作为模型目录回退） |
| 基本设置 | `workspace` | `''` | CLI 的 `-C` 工作目录（绝对路径）；留空用 DSH 宿主进程当前目录 |
| 调用参数 | `timeoutSeconds` | `900` | 单次 CLI 任务超时（10–3600 秒）。首版 300 秒偏短：CLI 冷启动 + 工具调用可能数分钟 |
| 调用参数 | `concurrency` | `1` | 最大并发 CLI 任务数（1–8）；主回复与会话标题等辅助请求共用队列，单账号建议保持 1 |
| 调用参数 | `permissionMode` | `ask_risky` | CLI 工具审批：`ask_always` / `ask_risky` / `always_allow`；非交互模式下需要审批的动作会被自动拒绝，需要读写文件/执行命令时可改 `always_allow` |
| 调用参数 | `effort` | `''` | 默认推理强度：`low` / `medium` / `high` / `xhigh` / `max`；留空跟随所选模型自己的默认档位，仅当 DSH 未显式指定且模型支持时生效 |
| 调用参数 | `includeSystemPrompt` | `true` | 是否把 DSH 系统提示词一起发给豆包 CLI；关闭可明显缩短提示词，但模型看不到 DSH 的环境与指令说明 |
| 调用参数 | `thinkingNarration` | `true` | 是否引导豆包在每次回答或调用工具前先写一段以「💭」开头的思考文字，并放进独立的思考块显示；豆包 CLI 与 ACP Task 会话都不透出隐藏思维链，关闭后模型静默输出（仅直连无工具模式透出模型真实思考块，不追加旁白引导） |
| 调用参数 | `thinkingTitlePassthrough` | `false` | 透传思考标题块：开启后把豆包返回的思考标题直接填进 DSH 思考块，每个标题独立成块（直连模式解析 `thinking_block.streaming_title` / `finish_title`；ACP 通道读取 `agent_thought_chunk._meta.title`，需 CLI 侧透出标题）；开启后不再追加「💭」旁白引导 |
| 调用参数 | `maxPromptChars` | `260000` | 压平提示词上限（字符），超出时保留最新对话并截断较早历史 |
| 调用参数 | `extraArgs` | `[]` | 追加给 CLI 的额外参数（高级用法，每个数组元素是一个独立参数） |
| 工具调用（ACP） | `transport` | `stream-json` | 仅代理模式：与豆包 CLI 的通信通道。`stream-json` = CLI 内部执行工具、DSH 工具不可调用（默认，稳定）；`acp` = 通过 ACP 把 DSH 工具注入豆包，豆包可真正调用 DSH 工具，工具过程以思考块展示 |
| 工具调用（ACP） | `toolBridgeEnabled` | `true` | 是否启用 ACP 工具桥接：直连模式带工具时走本机豆包 CLI 的 ACP Task 会话 + 原生工具调用（关闭后退回提示词 `<dsh_tool_call>` 标签协议）；代理模式 `transport=acp` 下控制是否把 DSH 工具集通过内置 stdio MCP server 注入豆包 |
| 工具调用（ACP） | `toolWhitelist` | `[]` | 工具白名单：留空暴露全部 DSH 工具；非空时仅暴露列出的工具名（如 `bash`、`read`）；直连原生工具桥接与代理 ACP 通道均生效 |
| 模型目录 | `hiddenModelIds` | `[]` | 在 DSH 模型选择器里隐藏的模型（匹配 id 或名称）；留空全部显示；设置页的「模型列表」可直接勾选 |
| 模型目录 | `modelRefreshMinutes` | `10` | 模型目录缓存有效期（1–1440 分钟） |
| 模型目录 | `defaultContextWindow` | `256000` | CLI 不上报上下文窗口，目录统一用该值 |
| 模型目录 | `defaultMaxTokens` | `32768` | CLI 不上报最大输出，目录统一用该值 |
| 自动签到 | `checkinEnabled` | `true` | 每日自动签到领取豆包「天天领额度」活动的签到额度 |
| 自动签到 | `checkinHour` | `8` | 每日签到时刻（北京时间，小时 0–23） |
| 自动签到 | `checkinMinute` | `10` | 每日签到时刻（分钟 0–59） |
| 自动签到 | `checkinCookie` | `''` | 手动指定的 doubao.com 登录 Cookie（含 `sessionid=...`）；留空时自动读取本机豆包工作桌面端 / Chromium 浏览器的登录态；直连模式优先复用本机豆包 CLI 登录态，此 Cookie 作为扫码登录前的回退来源 |

> 设置页的「模型目录 → 模型列表」会列出豆包 CLI 返回的全部模型并带勾选框：取消勾选即隐藏该模型（写入 `hiddenModelIds`），「刷新模型目录」可拉取 CLI 最新列表。`extraArgs` 会显示为空格/换行分隔的文本，自动保存时转回字符串数组。

## 连接模式与直连登录

- **切换方式**：设置页「基本设置 → 连接模式」选「直连模式」/「代理模式」，即时保存并生效（无需重启）；状态条会显示当前模式与登录状态。默认 `proxy`。
- **扫码登录**：直连模式下在设置页「直连登录（直连模式）」面板点「扫码登录」，用**豆包 App（或飞书 App）**扫码并在手机上确认（确认后保持页面打开，状态自动轮询刷新）。扫码登录与轮询已对齐官方豆包 CLI 的原生 passport 协议（`accounts.doubao.com`，`aid=1072024`、`device_platform=desktop`、`version_code=2.41.1`、`passport_jssdk_version=5.4.1` / `passport_jssdk_type=lite`、`did/device_id/iid`、`next`、`ts`、`sign/qs`、`x-tt-passport-aid-sign`、UA `DoubaoCli/3.50.3`，无需网页端 CSRF/浏览器指纹，取码/轮询请求也不回传 Cookie——带 `passport_csrf_token` 会被 passport 判为「非法请求（错误码 2035）」；仅在确认登录后吸收 `sessionid` 等 Cookie）。若服务端返回 `2046`「为保证账号安全，暂不支持此操作」（账号风控二次验证/MFA），面板会保留本次登录会话并展示「账号身份验证」，默认支持**短信验证码验证**：发送验证码（`/passport/web/send_code/`）→ 输入 6 位验证码提交（`/passport/web/validate_code/`）→ 校验通过后自动重发 `check_qrconnect` 完成登录并保存登录态；最近一次原始响应会落盘到 `direct-auth.json.last-response.json` 便于排查。面板提供「重新扫码登录」「退出直连登录」与「测试直连」（用默认模型发一条极短消息验证接口与登录态）。
- **登录态持久化与复用**：直连接口的 Cookie 解析顺序：**本机官方豆包 CLI 登录态（只读读取 `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login\<user_id>\session`，用当前用户 DPAPI + CLI 存储 entropy 解密，设备 ID 取 `doubao auth status`，缓存 30 秒；不修改/不启动 CLI 服务）** → 直连落盘 Cookie（`$DSH_HOME/connect-doubao-cli/direct-auth.json`，权限 0600）→ 配置的 `checkinCookie` → 本机自动发现的豆包工作桌面端 / Chromium 浏览器登录态（探测结果缓存 60 秒）。使用 CLI 登录态时，直连请求的设备 ID 也使用 CLI 的 `did`，与扫码登录落盘的设备参数保持一致。
- **模型目录**：直连模式通过 `/alice/slot/action_bar_v3/brief_list` 拉取网页接口的模型菜单（模型 id、名称、推理强度档位、默认模型与额外参数）；默认模型按官方 CLI 规则取 `switch_memory_v2.default_select_model_by_mode_id[modeId]` → 当前模式 `default_model` → 首个模型，默认推理强度优先取会话记住的 `default_reasoning_effort` 或模型 `default_level`，不可用时回落首档；已登录时会与代理模式同样出现在 DSH 模型选择器；尚未登录或网页接口异常时，若本机 CLI 可用会回退使用 `doubao model list --json` 的目录。
- **调用方式**：每轮把压平后的完整提示词作为一条用户消息 POST 到 `/chat/completion`（SSE 流式），请求体带上 `option.model_config`（`model_item_key` / `model_extra_params` / `reasoning_effort`）与 `aggregate_params` 等网页端字段；请求参数与请求头对齐官方 CLI 桌面端指纹（`aid=1072024`、`pkg_type=inhouse_version`、`pc_version/runtime_version=3.50.3`、`web_platform=desktop`、`user-agent: DoubaoCli/3.50.3`，不发送网页 `origin/referer/csrf` 头），避免网页 aid/浏览器指纹被服务端判定为 `shark_admin` 风控验证（在 SSE 里表现为 `710022004` + `rate limited`）；无论模型来自模型菜单的哪个模式，`option.agent_mode` 与 `aggregate_params.agent_mode` 都固定发 Chat 模式 `2`（`mode_id` 仍保留原值）——Work/Task 模式（`agent_mode=1`）会启用豆包服务端云沙箱/内置 Bash/云盘工具并自行跑工具循环，模型会误以为在豆包 Linux 沙箱里、看不到本机项目，也不会按 DSH 标签协议调用工具。SSE 的正文增量、真实思考块（`block_type` 10040 / 10000）、搜索与工具事件分别转成 DSH 的文本 / 思考 / 过程块。
- **DSH 工具调用（原生 ACP 桥接，默认）**：直连模式下若 DSH 请求带有 `tools` 且 `toolBridgeEnabled=true`，适配器改走 `lib/acp-native-runner.js`：启动本机 `doubao acp serve` 的 Task 会话，在 `session/new` 里通过 `mcpServers` 注入内置 stdio MCP server（`mcp-stdio-server.js`，以本地 IPC/命名管道连回宿主 `tool-bridge.js`；环境变量显式透传宿主 env，规避豆包 MCP helper 清空子进程环境导致启动失败）。模型以**原生函数工具**发起调用 → MCP `tools/call` 挂起 → 适配器发 DSH 原生 `tool-call`（`block-start` / `tool-call-delta` / `block-end`，`finish.reason.kind = "tool-calls"`）→ DSH 审批并执行 → 下一次 `stream()` 带着 `role:"tool"` 结果回来时按 `toolCallId` 找回同一条 Task 会话、回填 MCP 结果继续推理。多个对话各自持有会话互不干扰；本轮最终回答后立即释放子进程。工具过程/结果不再混入思考块。提示词强制要求模型只能调用 `dsh-tools` 的 MCP 工具（名称形如 `mcp__acp_*__<工具名>`），明确禁止豆包内置终端/文件/联网工具，并沿用「💭」过程旁白引导（ACP Task 会话不输出 `agent_thought_chunk`）；`session/request_permission` 按服务端给出的 `options` 选择 `allow_once`/`reject_once`（修复非 `bypass_permissions` 模式下写死 `allow_always` 导致 MCP 调用失败）。若模型仍退回豆包内置工具，ACP 的 `tool_call`/`tool_call_update` 会作为过程卡片转发到 DSH 的思考块（MCP 内部调用事件自动过滤，不重复展示）。
- **DSH 工具调用（标签协议回退）**：`toolBridgeEnabled=false`（或没有原生工具桥接运行器）时，退回原有提示词协议：工具清单与 `<dsh_tool_call>{"name":"…","arguments":{…}}</dsh_tool_call>` 说明附在提示词末尾并禁止调用豆包内置工具；模型输出标签块后由适配器转成 DSH 原生 `tool-call`；解析器兼容标签漏写闭合、多个开标签连续、JSON 粘连等；正文流与真实思考流都会过滤标签。下一轮请求里的工具调用与 `tool` 角色结果会压平为带工具名和失败标记的文本。模型未按协议输出或工具名不在清单内时按普通文本处理。
- **登录失效**：接口返回登录失效错误码（如 `710012001`「登录已过期」等）、HTTP 401，或响应头 `x-tt-flow-login` / `x-tt-agw-login` 为 `0` 时，报错会提示「直连登录已失效，请在 DSH 设置 →「豆包 CLI」→「直连登录」重新扫码登录（或更新自动签到里的 Cookie）」。
- **服务端风控与限流**：SSE 返回 `extra.decision`（`from: shark_admin`、`type: verify`，如 `subtype: semantic_reasoning`）时识别为服务端风控验证，不自动重试，提示先在豆包网页/客户端完成验证或重新扫码登录；其余错误码 `710022004`、`710012007`、「当前服务访问频繁，请稍后重试」或 HTTP 429 识别为服务端频率限制：本轮尚无输出（正文/思考）会按 5 秒、15 秒、30 秒自动重试（若响应头带 `Retry-After` 则至少等待该时长），重试期间在对话里显示进度；仍失败时同一客户端的后续请求（含标题生成、时间线摘要等旁路调用）先等待 15 秒冷却，并提示稍等 30 秒–几分钟或切换其他模型。压平历史时若提示词超过 12 万字符，会把较早的工具结果压缩为头尾摘录（保留最近 3 条完整），减少长工具链每轮重复发送的 token。DSH 触发模型发现时复用模型目录缓存（有效期 `modelRefreshMinutes`），不重复请求 `brief_list`，减少触发限流的概率。
- **与代理模式的区别**：普通对话下直连模式不启动 CLI 子进程、无 CLI 冷启动延迟；带 DSH 工具时直连模式会按需启动本机豆包 CLI 的 ACP Task 会话（原生 function calling，真正调用 DSH 工具）；豆包服务端自带的搜索/记忆若被触发仍由服务端执行并只在过程块展示。需要 CLI 自带工具或 ACP 工具桥接时请用代理模式（`stream-json` / `acp`）。

## 诊断

插件注册了一个同源状态路由（沿用 webServer 默认鉴权）：

- `GET /plugin/dsh-connect-doubao-cli/status`：CLI 是否安装/登录、版本、当前连接模式、直连登录状态、模型数量与列表、最近错误。
- `POST /plugin/dsh-connect-doubao-cli/refresh`：强制刷新模型目录。
- `POST /plugin/dsh-connect-doubao-cli/checkin`：立即执行一轮签到并返回最新状态（`status.checkin` 里有今日结果与下次执行时间）。
- `POST /plugin/dsh-connect-doubao-cli/credit`：强制刷新账号积分并返回最新状态（`status.credit` 里有 `amount`、`updatedAt`、`refreshing`、`error`）。
- `GET /plugin/dsh-connect-doubao-cli/direct/status`：直连登录状态（`loggedIn`、`source`、`message`、模型数量与直连错误）。
- `POST /plugin/dsh-connect-doubao-cli/direct/login/start`：获取扫码登录二维码（返回 `loginId` 与 `qrDataUrl`）。
- `POST /plugin/dsh-connect-doubao-cli/direct/login/poll`：轮询扫码状态（body `{ "loginId": "..." }`，返回 `waiting_scan` / `scanned` / `verification_required` / `confirmed` / `expired`；`verification_required` 时附带 `verification` 验证方式与脱敏手机号）。
- `POST /plugin/dsh-connect-doubao-cli/direct/login/send-code`：MFA 发送短信验证码（body `{ "loginId": "..." }`）。
- `POST /plugin/dsh-connect-doubao-cli/direct/login/verify-code`：MFA 提交短信验证码（body `{ "loginId": "...", "code": "123456" }`），校验通过后重发 `check_qrconnect` 并返回 `confirmed` / `verification_required` 等状态。
- `POST /plugin/dsh-connect-doubao-cli/direct/logout`：退出直连登录并清理落盘登录态。
- `POST /plugin/dsh-connect-doubao-cli/direct/test`：发送一条极短消息测试直连（body 可选 `{ "model": "..." }`），返回 `ok`、`text`、`thought`、`model`、`elapsedMs` 等。

不启动 DSH 也可以在终端自检（`--call` 会真实消耗一次少量额度）：

```bash
node scripts/check.mjs                         # 探测 CLI + 列出模型
node scripts/check.mjs --call --model seed-lite-7b --prompt "只回复：OK"
```

跑单元测试（用假 CLI，不消耗额度）：

```bash
npm test
```

## 自动签到（天天领额度）

- **怎么做**：活动页接口（`/alice/ug/campaign/landing/checkin`）要求页面运行时生成的 `msToken` / `a_bogus` 签名，直连接口会返回 710010702。因此插件会用本机 Chrome / Edge / Chromium 启动一个**全新的无头临时配置**（`--remote-debugging-pipe`，不占端口、不读你日常浏览器配置），注入登录 Cookie 打开官方活动页，由官方页面自己发起查询/签到请求；今天没签就点击「立即签到」。整个过程约 5 秒，结束后自动关闭浏览器并清理临时目录。
- **Cookie 来源**：优先用配置的 `checkinCookie`；留空时自动从本机「豆包工作」桌面端（`~/Library/Application Support/DoubaoWork`）或 Chrome / Edge / Brave 的 Cookie 库读取 `sessionid`（macOS 通过钥匙串 `DoubaoWork Browser Safe Storage` 解密，首次可能弹钥匙串授权；Windows 走 DPAPI）。
- **调度**：按北京时间切日，状态写入 `$DSH_HOME/connect-doubao-cli/checkin-state.json`（0600）。当天成功后当天不再重复请求；失败 30 分钟后自动重试；手动「立即签到」以服务端幂等兜底。
- **依赖**：本机需安装 Chrome / Edge / Chromium；也可用环境变量 `DSH_DOUBAO_CHROME` 指定浏览器可执行文件路径。
- **已知限制**：活动是豆包个人账号的 PC 端活动，工作版 / 飞书企业账号可能没有签到任务；若活动页返回业务错误（如 710010702），会在状态里记录并稍后重试。

## 账号积分

- **展示位置**：设置页状态条（「积分 N（更新时间）」+「刷新积分」按钮），以及聊天页输入框右侧的积分角标（仅在当前会话选中「豆包 CLI」或其 vision 路由的模型时渲染）。
- **数据来源**：用登录 Cookie 直调豆包订阅概览接口 `POST /alice/commerce/sale/subscription/overview/`（body `{"product_line":"membership"}`），取 `data.quota_balance_overview.total_remaining_amount` 作为账号剩余可用积分（与网页版余额一致，例如 143）。该接口只要求登录 Cookie，不需要 `msToken` / `a_bogus` 签名，也不依赖无头浏览器；当日签到结果里的 `totalAmount` 是累计获得额度，不再用作积分显示。
- **Cookie 来源**：与自动签到一致——优先用配置的 `checkinCookie`，留空时自动读取本机豆包工作桌面端 / Chromium 浏览器的登录态。
- **缓存与刷新**：本地积分缓存 `credit-state.json`（TTL 10 分钟）；插件启动约 8 秒后自动刷新一次，之后每 10 分钟后台刷新；聊天页角标挂载时读取状态接口，并每 10 分钟重新拉取。点「刷新积分」会忽略缓存有效期，并发调用复用同一个进行中的读取任务。剩余积分为 0 时正常显示 `积分 0`；读取失败时保留旧值并记录错误，从未成功读取过则角标不显示。
- **落盘**：`$DSH_HOME/connect-doubao-cli/credit-state.json`（权限 0600），与签到状态同目录。

## 超时与报错

超过 `timeoutSeconds` 后插件会终止 CLI 子进程，并直接返回可操作的提示：

> 豆包 CLI 任务超时（N 秒）。任务已终止；可在 DSH 设置 →「豆包 CLI」里调大「单次任务超时」后重试，或调小 maxPromptChars / 关闭 includeSystemPrompt 缩短提示词。

首版会把被终止的 CLI 返回的 `Cancelled.` 结果拼在超时说明前面（表现为 `Cancelled.；豆包 CLI 任务超时（300 秒）`），且默认 300 秒对于携带 26KB 系统提示词的 Agent 任务偏短；现已把默认超时提高到 900 秒（与 `dsh-connect-workbuddy` 的 `cliBridge.timeoutSecs` 对齐）并解除 `Cancelled.` 的误导性拼接。

## 工作原理与限制

- **两种连接模式**：
  - `mode=proxy`（默认，代理模式）：通过本机 `doubao` CLI 调用（下方两种通道二选一）。
  - `mode=direct`（直连模式）：优先复用本机豆包 CLI 登录态与设备 ID（未登录时按 CLI 协议扫码登录）；普通对话直接请求豆包大模型接口（`/chat/completion`，SSE 流式），不启动 CLI 子进程、每轮无状态调用、透出真实思考块；**带 DSH 工具（且 `toolBridgeEnabled=true`）时走 ACP 原生工具桥接**——启动本机豆包 CLI 的 ACP Task 会话，用 `mcpServers` 注入内置 stdio MCP server，把模型的原生函数工具调用转成 DSH 原生 `tool-call` 块（`finish.reason.kind = "tool-calls"`），由 DSH 执行；下一次调用带着 `tool` 结果回来时按 `toolCallId` 续接同一条会话（`lib/acp-native-runner.js`），最终回答后立即释放会话。关闭 `toolBridgeEnabled` 后退回提示词 `<dsh_tool_call>` 标签协议。
- **两种通道（仅代理模式）**：
  - `transport=stream-json`（默认，稳定）：豆包 CLI 是自带工具循环的 Agent，工具由 CLI 内部完成，DSH 侧工具不会被调用；工具调用/结果作为 reasoning（「思考」）过程块显示，不混入正文、不带入下一轮历史。受 `permissionMode` 与 `workspace` 控制。
  - `transport=acp`（灰度）：通过 `doubao acp serve` 的 ACP v1 通道，把 DSH 工具集以内置 stdio MCP server 注入豆包（`session/new` 的 `mcpServers`），**豆包可真正调用 DSH 的工具**（`bash`/`read`/`skill` 等，受 `toolWhitelist` 限制）。工具经 DSH 工具运行时执行并审批，结果回写豆包继续推理。工具过程仍以 reasoning 过程块展示（不产生需 DSH 引擎二次执行的 `tool-call` 块）。每轮都新建 ACP 会话（`session/new`），不续接 CLI 侧历史。
- **通道选择**：默认 `stream-json`；直连模式带工具会走原生 ACP 工具桥接（`acp-native-runner`），代理模式 ACP 通道建议灰度验证后再切换。切换/回滚只需改 `transport` / `toolBridgeEnabled` 配置，即时生效。
- **文字思考的展示**：工具调用/结果与思考文字都放在 reasoning 思考块（DSH 折叠区，不混入正文），每段思考独立成块；最终回答是独立的普通文本块。豆包 CLI 与 ACP Task 会话通常不透出隐藏思维链（ACP 实测不发送 `agent_thought_chunk`），`thinkingNarration: true`（默认）引导模型每次回答或调用工具前先写一段以「💭」开头的文字，adapter 在收到第一个字符时即判定类型（💭 → 思考块，空行后 → 正文），边到边实时输出、不再事后改判；关闭后模型静默输出、看不到文字思考。直连无工具模式透出真实思考块，不使用旁白引导。
- **透传思考标题块（`thinkingTitlePassthrough`）**：默认关闭。开启后不再用「💭」旁白，而是把豆包传回的思考标题直接填进 DSH 思考块，一个标题一个独立块：直连模式从 SSE 的 `block_type=10040` 读取 `content.thinking_block.streaming_title` / `finish_title`（标题变化才回调一次）；ACP 通道（代理 `transport=acp` 或直连原生工具桥接）读取 `agent_thought_chunk` 的 `_meta.title`（需补丁版 CLI 透出标题，否则 ACP 不发送思考事件）。`stream-json` 通道没有标题字段，开启本项时不追加旁白但也看不到标题。
- **额度**：调用走 `doubao` CLI 的登录账号，消耗豆包账号额度，与 DSH 内置 DeepSeek 账号计费无关。设置页与输入框角标展示的是豆包账号剩余可用积分（订阅概览接口 `total_remaining_amount`，只读，与网页版「余额」一致）；读取失败或没有数据时角标不显示。
- **延迟**：每次调用都会启动一次 CLI 进程，冷启动通常需要数十秒，属 CLI 本身的启动开销。
- **token 统计**：CLI 不上报 usage，DSH 里显示的 token 数由 `lib/adapter.js` 按字符数本地估算（CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token），仅用于上下文进度参考。
- **无状态调用**：代理模式每轮都发送完整压平历史（受 `maxPromptChars` 截断），不保存任何 CLI 会话绑定；直连模式普通对话同样每轮无状态调用，带 DSH 工具时仅在「一轮请求内的多次工具往返」之间复用同一条 ACP Task 会话，最终回答后即释放。

## 目录结构

```
lib/index.js             插件入口（inject: llm；注册适配器、可配置供应商目录、模型发现、状态路由）
lib/client.js            Client 半区：在 DSH 设置页注册「豆包 CLI」分组表单（无需打包器）
lib/config.js            schemastery Config（全部 volatile + 中文说明）、默认值与归一化
lib/cli.js               豆包 CLI 调用封装、stream-json 解析、并发队列
lib/adapter.js           DSH LlmAdapter：模型目录、消息压平、单向流式状态机（💭 思考 / 正文 / 工具过程）
lib/service.js           服务状态、模型缓存、注册生命周期
lib/checkin.js           每日签到调度、状态落盘与本机 Cookie 自动发现/解密
lib/checkin-browser.js   无头 Chrome（CDP 管道）打开官方活动页执行签到
lib/checkin-utils.js     签到模块共用的 Cookie 小工具
lib/credit.js            账号积分读取、缓存与刷新（直调订阅概览接口取剩余可用积分）
lib/direct-auth.js       直连模式扫码登录（对齐 CLI 协议）、登录态落盘与 Cookie 解析
lib/cli-session.js       读取本机豆包 CLI 登录态（DCSW1 + DPAPI 解密二进制 Cookie 存储）
lib/direct-api.js        直连模式豆包网页接口客户端（模型目录、请求体、SSE 流式解析、runTask）
lib/acp-client.js        ACP v1 JSON-RPC 客户端（握手/会话/事件归一化/权限/超时）
lib/acp-runner.js        ACP 运行器（每轮新会话 + 工具桥接直接执行，与 cli.runTask 同形；代理模式 transport=acp）
lib/acp-native-runner.js ACP 原生工具桥接运行器（直连模式带工具时走本机豆包 CLI 的 ACP Task 会话，MCP tools/call 挂起 → DSH 原生 tool-call → 工具结果回填续接）
lib/dsh-home.js          解析 DSH 主目录（签到/积分缓存路径）
lib/mcp-stdio-server.js  工具桥接 stdio MCP server 子进程（兼容豆包 server/discover）
lib/tool-bridge.js       宿主侧 socket 工具桥接（tools/list / tools/call 转发）
lib/dsh-tool-runtime.js  DSH 工具运行时适配（ctx.tools.execute 封装）
lib/routes.js            诊断 HTTP 路由
scripts/check.mjs        真实 CLI 自检脚本
scripts/doubao-cli.test.mjs  单元测试（假 CLI）
scripts/client.test.mjs  客户端模块、设置页与积分角标插槽测试
scripts/checkin.test.mjs 签到解析、调度与状态落盘测试
scripts/credit.test.mjs  积分读取、缓存与刷新测试
scripts/direct.test.mjs  直连模式测试（扫码登录、模型目录解析、请求体、SSE 流式、适配器直连路由，全部 mock fetch）
```

## 免责声明

- 本项目为个人开源的第三方非官方插件，与字节跳动、豆包（Doubao）、DeepSeek、DeepSeek Harness（DSH）及其关联公司**没有任何隶属、合作、授权或背书关系**；文中出现的商标、产品名称及模型名称归各自权利人所有。
- 本项目通过复用本机豆包 CLI 登录态／扫码登录态、读取本机 Cookie、模拟官方客户端请求及调用豆包相关接口等方式工作，此类做法**可能违反第三方服务条款或账号使用规范**。使用者应自行确认并遵守相关服务条款、平台规则及所在地法律法规，自行承担使用本项目产生的一切风险与后果。
- 因使用或依赖本项目导致的账号限流、封禁、扣费、额度或积分变化、数据丢失、服务中断、合规纠纷或其他任何直接或间接损失，均由使用者自行承担；作者不提供任何明示或默示担保，也不承担任何法律责任。
- 本项目仅供个人学习、研究与技术交流使用。请勿将本项目用于商业转售、恶意滥用、批量刷量、绕过风控或付费限制、侵害他人合法权益等用途；建议在体验后支持并使用官方服务。
- 如相关权利方认为本项目内容侵犯其合法权益，请通过项目仓库 Issue 联系，作者将及时核实并处理。

## 版本记录

- **0.9.0**：新增 README「免责声明」章节；修复直连模式原生 ACP 工具桥接「看不到思考过程和工具调用记录」——① 提示词开头加硬约束、末尾强制模型只调用 `dsh-tools` 的 MCP 工具（名称形如 `mcp__acp_*__<工具名>`）、明确禁止豆包内置 Shell/Bash/文件/联网工具，并恢复「💭」过程旁白引导（ACP Task 会话不发送 `agent_thought_chunk`），工具结果回填时附带旁白与工具要求提醒；② 若模型仍调用豆包内置工具，把其 `tool_call`/`tool_call_update` 转为 DSH 思考块里的过程卡片（过滤 MCP 内部调用事件，占位标题自动提升为具体动作描述）；③ `session/request_permission` 按服务端 `options` 动态选择 `allow_once`/`reject_once`，修复 `ask_always`/`ask_risky` 下 MCP 工具被错误拒绝的问题。
- **0.8.0**：直连模式带 DSH 工具时切换为**原生 ACP 工具桥接**——不再用提示词 `<dsh_tool_call>` 标签模拟调用，改为启动本机豆包 CLI 的 `doubao acp serve` Task 会话，把 DSH 工具通过内置 stdio MCP server 以原生函数工具注入；MCP `tools/call` 挂起为 DSH 原生 `tool-call` 块（`finish.reason.kind = "tool-calls"`），工具执行结果按 `toolCallId` 回填同一条 Task 会话继续推理，支持并行工具调用、多对话各自持有会话、最终回答后立即释放；同时修复豆包 MCP helper 清空子进程宿主环境导致 MCP server 启动失败（`HELPER_UNAVAILABLE` / "MCP server startup failed"）的问题（显式透传宿主环境变量，代理模式 ACP 通道一并生效）；`session/prompt` 超时改为随活动重置。新增 `lib/acp-native-runner.js`、`scripts/acp-native-runner.test.mjs`、`scripts/mcp-stdio-server.test.mjs`。
- **0.7.3**：修复直连扫码轮询把 `get_qrcode` 下发的 `passport_csrf_token` 等预登录 Cookie 回传导致 passport 返回「非法请求（错误码 2035）」；直连工具调用协议移到工具清单之后并在末尾加入强制调用示例，修复长对话历史下模型只回复“正在读取/请稍等”而不输出 `<dsh_tool_call>` 标签的问题；同步设置页/配置说明为“优先复用本机豆包 CLI 登录态”。
- **0.7.2**：直连模式登录流程对齐官方豆包 CLI：扫码/轮询改用 CLI passport 协议（`aid=1072024`、desktop、SDK 5.4.1 lite、`did/device_id/iid`、`version_code=2.41.1`、`next`、UA `DoubaoCli/3.50.3`，去掉网页端 CSRF/浏览器指纹）；本机豆包 CLI 已登录时优先复用其登录态（只读读取并 DPAPI 解密 `doubao-cli-pc-login` 会话 Cookie，直连请求使用 CLI 设备 ID），无需重复扫码。
- **0.7.1**：修复直连模式 `710022004` 误报限流——`/chat/completion` 改用官方 CLI 桌面端指纹（`aid=1072024`、`pkg_type=inhouse_version`、`pc_version=3.50.3`、`web_platform=desktop`、UA `DoubaoCli/3.50.3` 等），不再用网页 aid `497858` + 浏览器指纹触发 `shark_admin` 风控验证；识别 `extra.decision` 中的 `shark_admin/verify` 为风控验证且不自动重试。同时保留真正的限流恢复增强——自动重试 5 秒 / 15 秒 / 30 秒（支持 `Retry-After`）、重试与冷却进度显示、同一客户端限流后 15 秒冷却；压平历史超过 12 万字符时自动压缩较早的工具结果（保留最近 3 条完整），降低长工具链 token 消耗。
- **0.7.0**：新增「直连模式」（`mode=direct`，默认仍为 `mode=proxy` 代理模式）——设置页「连接模式」可切换；新增直连登录面板（豆包/飞书 App 扫码登录、重新扫码、退出、测试直连），登录态落盘到 `$DSH_HOME/connect-doubao-cli/direct-auth.json`；直连模式直接请求豆包网页大模型接口（`/chat/completion` SSE）并把网页模型菜单注册给 DSH，透出真实思考块；新增 `lib/direct-auth.js`、`lib/direct-api.js`、`scripts/direct.test.mjs` 与 `direct/*` 诊断路由。
- **0.6.1**：账号积分改为直调订阅概览接口取剩余可用积分（`quota_balance_overview.total_remaining_amount`），与网页版余额一致；不再取当日签到累计值、不再为读积分启动无头浏览器；缓存 TTL 改为 10 分钟并每 10 分钟后台自动刷新；剩余为 0 时正常显示。
- **0.6.0**：新增 ACP 通道（`transport=acp`）——通过 `doubao acp serve` 的 `mcpServers` 把 DSH 工具集以 stdio MCP server 注入豆包，豆包可真正调用 DSH 工具（`toolWhitelist` 限制范围、`toolBridgeEnabled` 开关）；兼容豆包 `server/discover` 扩展握手；会话续接改用 `session/load`。默认仍为稳定的 `stream-json` 通道，可随时回滚。
- **0.5.0**：新增账号积分展示——设置页状态条显示积分与「刷新积分」按钮（`POST /plugin/dsh-connect-doubao-cli/credit`）；聊天输入框右侧、模型选择器旁新增积分角标（仅选中豆包 CLI 的模型时显示，每 10 分钟自动拉取）；新增 `lib/credit.js` 与 `scripts/credit.test.mjs`。
- **0.4.0**：设置页移除「展示名称」「供应商 ID」（固定为豆包 CLI / `doubao-cli`）；「启用的模型」文本输入改为可视化的「模型列表」勾选框（`hiddenModelIds`，取消勾选即隐藏）；豆包 CLI 执行途中的工具调用、工具结果与思考内容以 DSH 的 reasoning（「思考」）过程块实时显示。
- **0.3.0**：新增每日自动签到领额度（无头 Chrome 打开豆包官方活动页签到；自动读取豆包工作/Chrome Cookie；设置页新增「自动签到」分组、状态提示与「立即签到」按钮；新增 `POST /plugin/dsh-connect-doubao-cli/checkin`）。
- **0.2.0**：导出 schemastery `Config`（全部字段 volatile）并注册可配置供应商/模型发现；新增设置页配置 UI（`lib/client.js`）；默认超时 300 → 900 秒；新增 `effort`（默认推理强度）与 `includeSystemPrompt` 配置；设置保存后热更新适配器/模型目录；超时报错不再拼接 `Cancelled.`。
- **0.1.0**：首版，支持模型目录、流式文本、`--resume` 会话续接、失效重试、并发队列与中止。