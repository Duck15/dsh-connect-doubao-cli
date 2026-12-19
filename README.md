# dsh-connect-doubao-cli

把本机 **豆包 CLI（`doubao`）** 接入 **DeepSeek Harness（DSH）** 的插件：把 CLI 当前登录账号可用的模型注册成 DSH 的一个模型供应商（`doubao-cli`），在 DSH 里选这些模型对话时，实际调用的是豆包 CLI，消耗的是豆包 CLI 登录账号的额度。

- 模型目录实时来自 `doubao model list --json`（如 Auto、豆包 2.2 Turbo、豆包 2.1 Lite、DeepSeek V4、Kimi K3、GLM 5.4、Qwen 4 等，具体以账号实际返回为准）。
- 每轮推理强度（low / medium / high / xhigh / max）直接映射为 `doubao --effort`，并带出 CLI 返回的默认强度。
- 一次 DSH 模型调用默认 = 一次 `doubao -p <prompt> --output-format stream-json`（稳定通道）；也可切换为 `doubao acp serve`（ACP 通道），把 DSH 工具集通过内置 stdio MCP server 注入豆包，让豆包真正调用 DSH 的工具。文本增量实时转成 DSH 的流式 chunk，执行途中的工具调用与工具结果以「思考」过程块实时显示；步骤间的文字思考放进独立的思考块。
- 每轮都是无状态调用：把 DSH 给出的完整对话压平后交给 CLI / ACP（新建会话），不复用 CLI 侧 session，因此没有会话失效、历史回放与跨轮状态问题。
- 不需要 API Key，只复用本机 `doubao` CLI 的登录态；唯一运行时依赖是宿主同款的 `@deepseek-ai/schemastery`（用于导出可编辑配置 schema）。
- 每日 **自动签到领额度**：每天定时（北京时间，默认 08:10）用本机豆包登录态打开官方活动页领取「每日签到」额度；启动时若今天还没签且已过签到时刻会尽快补签，设置页可查看今日状态并「立即签到」。
- **账号积分展示**：设置页状态条显示豆包账号剩余可用积分（订阅概览接口的 `total_remaining_amount`，与网页版「余额」一致）并支持「刷新积分」；在聊天页选中「豆包 CLI」模型时，输入框右侧（模型选择器旁）会显示一个小巧的积分角标，每 10 分钟自动刷新。
- 在 DSH **设置 →「豆包 CLI」**（或「插件」页里本插件条目的配置区）直接可视化调整全部参数，修改后即时保存并生效，无需点保存按钮，也无需改 YAML 或重启。

## 前置条件

1. DSH `0.3.0-rc.x`。
2. 本机已安装豆包 CLI，且已登录：

```bash
doubao --version
doubao auth status     # 输出「登录成功」即可
doubao model list --json | head -c 300
```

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
| 基本设置 | `enableProvider` | `true` | 是否注册模型供应商；关闭后模型选择器不再出现「豆包 CLI」分组 |
| 基本设置 | `cliPath` | `''` | `doubao` 可执行文件路径或命令名；留空按 PATH 查找；修改后自动重新探测并刷新目录 |
| 基本设置 | `workspace` | `''` | CLI 的 `-C` 工作目录（绝对路径）；留空用 DSH 宿主进程当前目录 |
| 调用参数 | `timeoutSeconds` | `900` | 单次 CLI 任务超时（10–3600 秒）。首版 300 秒偏短：CLI 冷启动 + 工具调用可能数分钟 |
| 调用参数 | `concurrency` | `1` | 最大并发 CLI 任务数（1–8）；主回复与会话标题等辅助请求共用队列，单账号建议保持 1 |
| 调用参数 | `permissionMode` | `ask_risky` | CLI 工具审批：`ask_always` / `ask_risky` / `always_allow`；非交互模式下需要审批的动作会被自动拒绝，需要读写文件/执行命令时可改 `always_allow` |
| 调用参数 | `effort` | `''` | 默认推理强度：`low` / `medium` / `high` / `xhigh` / `max`；留空跟随所选模型自己的默认档位，仅当 DSH 未显式指定且模型支持时生效 |
| 调用参数 | `includeSystemPrompt` | `true` | 是否把 DSH 系统提示词一起发给豆包 CLI；关闭可明显缩短提示词，但模型看不到 DSH 的环境与指令说明 |
| 调用参数 | `thinkingNarration` | `true` | 是否引导豆包在每次回答或调用工具前先写一段以「💭」开头的思考文字，并放进独立的思考块显示；豆包 CLI 不透出隐藏思维链，关闭后模型静默输出 |
| 调用参数 | `maxPromptChars` | `260000` | 压平提示词上限（字符），超出时保留最新对话并截断较早历史 |
| 调用参数 | `extraArgs` | `[]` | 追加给 CLI 的额外参数（高级用法，每个数组元素是一个独立参数） |
| 工具调用（ACP） | `transport` | `stream-json` | 与豆包 CLI 的通信通道：`stream-json` = CLI 内部执行工具、DSH 工具不可调用（默认，稳定）；`acp` = 通过 ACP 把 DSH 工具注入豆包，豆包可真正调用 DSH 工具 |
| 工具调用（ACP） | `toolBridgeEnabled` | `true` | 仅 `transport=acp` 有效：是否把 DSH 工具集通过内置 stdio MCP server 注入豆包 |
| 工具调用（ACP） | `toolWhitelist` | `[]` | 工具白名单：留空暴露全部 DSH 工具；非空时仅暴露列出的工具名（如 `bash`、`read`） |
| 模型目录 | `hiddenModelIds` | `[]` | 在 DSH 模型选择器里隐藏的模型（匹配 id 或名称）；留空全部显示；设置页的「模型列表」可直接勾选 |
| 模型目录 | `modelRefreshMinutes` | `10` | 模型目录缓存有效期（1–1440 分钟） |
| 模型目录 | `defaultContextWindow` | `256000` | CLI 不上报上下文窗口，目录统一用该值 |
| 模型目录 | `defaultMaxTokens` | `32768` | CLI 不上报最大输出，目录统一用该值 |
| 自动签到 | `checkinEnabled` | `true` | 每日自动签到领取豆包「天天领额度」活动的签到额度 |
| 自动签到 | `checkinHour` | `8` | 每日签到时刻（北京时间，小时 0–23） |
| 自动签到 | `checkinMinute` | `10` | 每日签到时刻（分钟 0–59） |
| 自动签到 | `checkinCookie` | `''` | 手动指定的 doubao.com 登录 Cookie（含 `sessionid=...`）；留空时自动读取本机豆包工作桌面端 / Chromium 浏览器的登录态 |

> 设置页的「模型目录 → 模型列表」会列出豆包 CLI 返回的全部模型并带勾选框：取消勾选即隐藏该模型（写入 `hiddenModelIds`），「刷新模型目录」可拉取 CLI 最新列表。`extraArgs` 会显示为空格/换行分隔的文本，自动保存时转回字符串数组。

## 诊断

插件注册了一个同源状态路由（沿用 webServer 默认鉴权）：

- `GET /plugin/dsh-connect-doubao-cli/status`：CLI 是否安装/登录、版本、模型数量与列表、最近错误。
- `POST /plugin/dsh-connect-doubao-cli/refresh`：强制刷新模型目录。
- `POST /plugin/dsh-connect-doubao-cli/checkin`：立即执行一轮签到并返回最新状态（`status.checkin` 里有今日结果与下次执行时间）。
- `POST /plugin/dsh-connect-doubao-cli/credit`：强制刷新账号积分并返回最新状态（`status.credit` 里有 `amount`、`updatedAt`、`refreshing`、`error`）。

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

- **两种通道**：
  - `transport=stream-json`（默认，稳定）：豆包 CLI 是自带工具循环的 Agent，工具由 CLI 内部完成，DSH 侧工具不会被调用；工具调用/结果作为 reasoning（「思考」）过程块显示，不混入正文、不带入下一轮历史。受 `permissionMode` 与 `workspace` 控制。
  - `transport=acp`（灰度）：通过 `doubao acp serve` 的 ACP v1 通道，把 DSH 工具集以内置 stdio MCP server 注入豆包（`session/new` 的 `mcpServers`），**豆包可真正调用 DSH 的工具**（`bash`/`read`/`skill` 等，受 `toolWhitelist` 限制）。工具经 DSH 工具运行时执行并审批，结果回写豆包继续推理。工具过程仍以 reasoning 过程块展示（不产生需 DSH 引擎二次执行的 `tool-call` 块）。每轮都新建 ACP 会话（`session/new`），不续接 CLI 侧历史。
- **通道选择**：默认 `stream-json`；ACP 通道为新增能力，建议灰度验证后再切换。切换/回滚只需改 `transport` 配置，即时生效。
- **文字思考的展示**：工具调用/结果与思考文字都放在 reasoning 思考块（DSH 折叠区，不混入正文），每段思考独立成块；最终回答是独立的普通文本块。豆包 CLI 通常不透出隐藏思维链，`thinkingNarration: true`（默认）引导模型每次回答或调用工具前先写一段以「💭」开头的文字，adapter 在收到第一个字符时即判定类型（💭 → 思考块，空行后 → 正文），边到边实时输出、不再事后改判；关闭后模型静默输出、看不到文字思考。
- **额度**：调用走 `doubao` CLI 的登录账号，消耗豆包账号额度，与 DSH 内置 DeepSeek 账号计费无关。设置页与输入框角标展示的是豆包账号剩余可用积分（订阅概览接口 `total_remaining_amount`，只读，与网页版「余额」一致）；读取失败或没有数据时角标不显示。
- **延迟**：每次调用都会启动一次 CLI 进程，冷启动通常需要数十秒，属 CLI 本身的启动开销。
- **token 统计**：CLI 不上报 usage，DSH 里显示的 token 数由 `lib/adapter.js` 按字符数本地估算（CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1 token），仅用于上下文进度参考。
- **无状态调用**：每轮都发送完整压平历史（受 `maxPromptChars` 截断），不保存任何 CLI 会话绑定。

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
lib/acp-client.js        ACP v1 JSON-RPC 客户端（握手/会话/事件归一化/权限/超时）
lib/acp-runner.js        ACP 运行器（每轮新会话 + 工具桥接，与 cli.runTask 同形）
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
```

## 版本记录

- **0.6.1**：账号积分改为直调订阅概览接口取剩余可用积分（`quota_balance_overview.total_remaining_amount`），与网页版余额一致；不再取当日签到累计值、不再为读积分启动无头浏览器；缓存 TTL 改为 10 分钟并每 10 分钟后台自动刷新；剩余为 0 时正常显示。
- **0.6.0**：新增 ACP 通道（`transport=acp`）——通过 `doubao acp serve` 的 `mcpServers` 把 DSH 工具集以 stdio MCP server 注入豆包，豆包可真正调用 DSH 工具（`toolWhitelist` 限制范围、`toolBridgeEnabled` 开关）；兼容豆包 `server/discover` 扩展握手；会话续接改用 `session/load`。默认仍为稳定的 `stream-json` 通道，可随时回滚。
- **0.5.0**：新增账号积分展示——设置页状态条显示积分与「刷新积分」按钮（`POST /plugin/dsh-connect-doubao-cli/credit`）；聊天输入框右侧、模型选择器旁新增积分角标（仅选中豆包 CLI 的模型时显示，每 10 分钟自动拉取）；新增 `lib/credit.js` 与 `scripts/credit.test.mjs`。
- **0.4.0**：设置页移除「展示名称」「供应商 ID」（固定为豆包 CLI / `doubao-cli`）；「启用的模型」文本输入改为可视化的「模型列表」勾选框（`hiddenModelIds`，取消勾选即隐藏）；豆包 CLI 执行途中的工具调用、工具结果与思考内容以 DSH 的 reasoning（「思考」）过程块实时显示。
- **0.3.0**：新增每日自动签到领额度（无头 Chrome 打开豆包官方活动页签到；自动读取豆包工作/Chrome Cookie；设置页新增「自动签到」分组、状态提示与「立即签到」按钮；新增 `POST /plugin/dsh-connect-doubao-cli/checkin`）。
- **0.2.0**：导出 schemastery `Config`（全部字段 volatile）并注册可配置供应商/模型发现；新增设置页配置 UI（`lib/client.js`）；默认超时 300 → 900 秒；新增 `effort`（默认推理强度）与 `includeSystemPrompt` 配置；设置保存后热更新适配器/模型目录；超时报错不再拼接 `Cancelled.`。
- **0.1.0**：首版，支持模型目录、流式文本、`--resume` 会话续接、失效重试、并发队列与中止。