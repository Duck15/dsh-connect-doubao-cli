# 豆包 CLI 工具调用在 DSH 里的适配分析

> 目标：豆包 CLI 的工具执行目前在 DSH 里只是一块「思考」（reasoning 文本块），
> 无法作为真正的 DSH `tool-call` 被调用。本文基于**历史会话数据 + 本机 CLI 实测 +
> DSH 协议源码**三方证据，定位根因并给出适配方案。
>
> 分析日期：2026-12-18；豆包 CLI 版本 2.41.1；DSH 0.3.0-rc.x（desktop profile）。

## 一、现状与用户诉求

- 当前插件（`lib/adapter.js`）把豆包 CLI 的工具调用/结果全部通过 `formatActivity()`
  拼成文字，塞进 DSH 的 `reasoning` 块，例如：
  `🔧 调用工具 Bash：{"command":...}` / `📎 Bash 返回：...`
- 这些块只用于「展示」，DSH 引擎不会把它们当作工具调用，DSH 侧注册的工具
  （`bash`/`read`/`skill`/`cua` 等）一个都不会被触发。
- README 第 130 行明确记录了这一限制。用户希望「适配」——让豆包的工具调用
  变成 DSH 里可真正执行的 `tool-call`。

## 二、三方证据

### 证据 1：历史会话数据（DSH `session.v4.jsonl.zstd`）

解压 `~/.dsh/sessions/--Users-zhanglu-projects-dsh-connect-doubao-cli--/*`，对比两类模型：

- **DSH 原生模型**（原生 DeepSeek）的工具调用走结构化事件：
  - `tool/call`：`{turn, step, callId, name, arguments}`
  - `tool/result`：`{message:{role:'tool', toolCallId, content:[{type:'text',text}], isError}, ...}`
  - 流式层是 `block-start(blockType:'tool-call')` + `tool-call-chunks` + `block-end`，
    finish reason 为 `tool-calls`。
- **豆包 CLI 模型**（`provider:"doubao-cli"`, `person-deepseek-v4-1-flash-261017`）：
  工具调用全部落在 `content:[{type:'reasoning', text:"🔧 调用工具 Bash：…"}]`，
  即一整块 reasoning 文本，**没有任何 `tool/call` 事件**。
- 样本里豆包一次任务连续调用多次 `Bash`/`Read`，CLI 在**自己内部**执行并把结果
  （`exited with code 0. stdout: …`）拼回 reasoning。证实工具是 CLI 内部闭环执行的。

### 证据 2：豆包 CLI 能力实测（`doubao --help` / `doubao acp --help`）

- `-p ... --output-format stream-json`：CLI 自带工具循环的 Agent，工具在 CLI 内执行。
  `lib/cli.js` 的 `parseStreamLine()` 其实**已经解析出结构化** `tool_use`（id/name/input）
  和 `tool_result`（tool_use_id/content/is_error），只是 `lib/cli.js` 用 `emitActivity`
  抛出后，`lib/adapter.js` 又把它们降级成了文本。
- `doubao acp serve`（ACP v1 JSON-RPC）是**另一条协议通道**，实测握手：
  - `initialize` 返回 `agentCapabilities.mcpCapabilities:{}`、`loadSession:true`，
    并带 `_ext/session/executing_session` 扩展。
  - `session/new` 接受 `mcpServers` 参数。
  - 工具调用以 `session/update` 的 `tool_call` / `tool_call_update` 事件发出
    （含 `toolCallId` / `kind` / `title` / `status` / `content`）。
  - permission mode 支持 `default`/`auto`/`plan`/`bypass_permissions`，
    可通过 `session/request_permission` 让客户端审批。
- 结论：豆包 CLI 的工具是**它自己的**；它不会把工具调用委托给宿主 DSH 执行。

### 证据 3：DSH 协议源码（`@deepseek-ai/dsh-llm`）

- `src/types.ts`：
  - `ToolCallBlock = { type:'tool-call', id, name, arguments }`（arguments 是原始 JSON 字符串）。
  - `StreamChunk` 含 `{ type:'tool-call-delta', index, id, name?, argumentsDelta }`。
  - `FinishReason` 含 `{ kind:'tool-calls' }`。
  - `ToolSchema = { name, description, parameters }`（JSON Schema），由 developer 事件声明。
- `src/assistant-stream.ts`：`tool-call-delta` 被组装成 `tool-call-chunks`，再 `block-end`。
- 即：适配器要产生真 tool-call，必须 emit `tool-call-delta` chunk，并在 developer 消息里
  声明工具 schema；历史消息里的 `tool-call` / `tool-result` 才会双向闭环。

## 三、根因（为什么现在无法调用）

1. **架构层**：豆包 CLI 是「带自己工具循环的 Agent」，不是裸模型接口。它内部跑完
   Bash/Read 等工具后只把最终文本交回。DSH 拿不到「模型决策调用工具」的实时控制点。
2. **适配层**：`lib/adapter.js` 的 `emitActivity()` 把 CLI 抛出的 `tool-call` / `tool-result`
   activity 用 `formatActivity()` 转成文字 → `reasoning-delta`。它**从不 emit**
   `tool-call-delta` chunk，也没有 finish=`tool-calls`，DSH 引擎因此完全不知道有工具调用。
3. **提示词层**：`flattenMessages()` 明确丢弃 `developer` 角色（工具声明），所以即使
   DSH 侧有工具，豆包 CLI 也看不到它们的 schema。
4. 三者叠加 → 在 DSH 里「完全是一块思考」。

## 四、适配方案

### 方案 A：展示增强（低成本，不改语义）—— 把工具活动显示为结构化 tool-call 块
- 思路：在 `adapter.js` 里把 `onActivity({kind:'tool-call'})` 直接 emit 成
  `block-start(tool-call)` + `tool-call-delta` + `block-end`，finish 仍为 `stop`
  （不要把工具结果伪装成需要 DSH 执行的 tool-result，否则引擎会误以为要二次调用）。
- 效果：DSH 对话里工具调用显示为独立「工具调用」卡片而非思考文本，可读性更好。
- 局限：**工具仍是 CLI 内部执行的**，DSH 侧工具依然调不到。属于「看起来像」，不是真调用。
- 风险：DSH 的 `tool-call` 块通常绑定「等待 tool-result」的语义，若只发 call 不发 result
  可能让某些 UI/ compaction 逻辑异常，需实测。

### 方案 B：真调用（推荐，走 ACP + mcpServers）—— 让 DSH 工具暴露给豆包 CLI
- 思路：改用 `doubao acp serve` 作为传输，DSH 作为 ACP 客户端：
  1. `initialize` 握手；
  2. `session/new` 时通过 `mcpServers` 把 DSH 的工具集作为一个 MCP server 注入；
  3. 豆包模型调用 DSH 工具 → ACP `tool_call` 事件 → DSH 执行 → 回写 tool result；
  4. `session/request_permission` 对接 DSH 的权限审批。
- 效果：豆包 CLI 能调用 DSH 注册的工具（bash/read/skill/cua），DSH 侧工具真正被触发，
  工具调用以结构化形式呈现，双向闭环。
- 代价：需要把 `lib/cli.js` 从「spawn + stream-json 解析」改造成 ACP JSON-RPC 客户端；
  需要 DSH 侧把工具集暴露为 MCP server（可用 `@deepseek-ai/dsh-mcp-client` 的反向能力
  或自建 stdio MCP server 承载 DSH 工具）。工作量最大，但这是唯一能做到「真调用」的路径。
- 需验证：`session/new` 的 `mcpServers` 字段具体 schema（本次实测仅传了空数组，
  需进一步抓包/查 ACP 规范确认可否直接传 stdio MCP server 配置）。

### 方案 C：维持现状 + 增强可读性（最稳妥）
- 保留 reasoning 展示，但把工具调用/结果格式化得更结构化（如 JSON 高亮、分段），
  并在 README 明确「工具由 CLI 内部执行，DSH 工具不可调用」。
- 适合不追求「DSH 工具被调用」、只想改善观感的场景。

## 五、方案 B 可行性 POC（2026-12-18 已实证通过）

在 `scripts/poc/` 下落了两个可复现脚本：
- `dsh-mcp-stdio-server.mjs`：最小 stdio MCP server，声明工具 `dsh_probe_echo`。
- `acp-mcp-inject-poc.mjs`：启动 `doubao acp serve`，`session/new` 时用 `mcpServers`
  注入上面的 server，再让豆包调用该工具。

运行：`node scripts/poc/acp-mcp-inject-poc.mjs`（需本机已登录 doubao）。

**实测结论（全部通过）：**
1. ACP 握手返回 `mcpCapabilities:{}`，`session/new` 接受 `mcpServers`；
   **只支持 stdio**（http 明确报 "Only stdio MCP servers are supported"）。
2. stdio MCP server 由豆包内置 `doubao_mcp_helper` 托管。关键坑：helper 启动时会先发
   一个**非标准扩展方法 `server/discover`**（协议版本 `2026-07-28`、`rmcp 3.2.0`）。
   - 若按标准 MCP 回 `initialize` 风格 result → helper 报 `CONNECT_FAILED` /
     `HELPER_UNAVAILABLE`，session/new 失败。
   - **正确做法：对 `server/discover` 返回 `-32601 Method not found`**，helper 即
     fallback 到标准 `initialize`（`2025-11-25`），握手成功。
3. 握手成功后，豆包模型**真的调用了**注入的工具：
   `tool_call` 事件名 `mcp__acp_<id>__dsh_probe_echo`，参数 `msg=HELLO_FROM_DSH`
   正确透传，工具结果 `DSH_ECHO_OK` 回显到对话（`finish=end_turn`）。

**结论：方案 B 技术上完全可行。** 豆包会通过 ACP 的 mcpServers 调用外部注入的
stdio MCP 工具。DSH 侧只要把已注册的工具集包装成一个 stdio MCP server 注入即可。

## 六、建议

- 若目标是「DSH 里能真正调用 DSH 的工具」→ 走 **方案 B（ACP + mcpServers）**，
  POC 已验证核心链路。下一步：把 `lib/cli.js` 从 `spawn -p --stream-json` 改造成
  ACP JSON-RPC 客户端；实现 DSH 工具 → stdio MCP server 的桥接（tools/list 列出
  DSH 工具、tools/call 转发到 DSH 工具运行时并回写结果）；permission mode 对接
  `session/request_permission`。建议单独开 OpenSpec change 推进。
- 若目标只是「工具调用别再是一坨思考文字」→ **方案 A** 成本低、见效快，可作为过渡。
- 注意：方案 B 会改变调用通道（stream-json → ACP），需回归会话续接（ACP 用
  `session/load` 而非 `--resume`）、模型目录、签到/积分等既有能力。

## 七、插件重载（2026-12-18）

代码改动后通过 `plugin_manager set_plugin`（target=`include:dsh-connect-doubao-cli`，
enabled=true）触发 profile recomposition 即可重载，无需重启整个 DSH。验证方法：
`cordis_inspect Config.listConfigs(entry=include:dsh-connect-doubao-cli)` 的 schema 中出现
新字段（`transport`/`toolBridgeEnabled`/`toolWhitelist`/`mcpServerArgs`）即证明新代码已生效。
诊断路由 `/plugin/dsh-connect-doubao-cli/status` 需 webServer 鉴权，命令行 curl 会 401，属正常。

## 八、关键文件索引

- `lib/cli.js:196-271` — `parseStreamLine()` 已解析 tool_use/tool_result（但未利用）
- `lib/cli.js:477-563` — `emitActivity()` 抛出 tool-call/tool-result
- `lib/adapter.js:55-82` — `formatActivity()` 把工具活动降级成文字
- `lib/adapter.js:327-341` — `emitActivity()` 把文字塞进 reasoning 块
- `lib/adapter.js:145-179` — `flattenMessages()` 丢弃 developer 工具声明
- `README.md:130` — 已记录的限制
- DSH: `@deepseek-ai/dsh-llm/src/types.ts:112-119,496-508` — ToolCallBlock / StreamChunk
- `scripts/poc/` — 方案 B 可行性 POC（已通过）
