# 豆包 CLI API 逆向分析

> 对象：本机安装的 `doubao` CLI **v2.41.1**（`@bytedance/doubao-cli`，app build `20800`）
> 方法：还原 `doubao.exe` 附带的三份 JS bundle + 原生二进制字符串 + 实测本机登录态请求（`brief_list.json`）。
> 用途：理解官方 CLI 的接口协议与参数逻辑，对照本插件 `lib/direct-api.js` 的直连实现。

## 0. 逆向对象

| 文件 | 位置 | 作用 |
| --- | --- | --- |
| `entry-cli-chat/main.js` | `%LOCALAPPDATA%\doubao_cli\app\current\resources\js_app\` | 核心 API 层：FlowAPI/IM 网关、SSE 解析、会话/消息服务、任务编排、本地 sandbox 桥接 |
| `entry-cli-router/main.js` | 同上 | CLI 命令与 TUI（`-p`、`--list`、`model list` 等），内嵌一份同名 chat 层 |
| `entry-moa/main.js` | 同上 | `HttpClientInit`、`FlowApiInit`、`UniParamsInit`：公共参数与 fetch 封装 |
| `doubao.exe` | `%LOCALAPPDATA%\doubao_cli\app\current\` | 原生宿主：Cookie Jar、Passport 扫码登录、ttwid、device_register、资源上传 |

`desktop` 的网页接口前缀固定为 `https://www.doubao.com`，默认 bot id `7338286299411103781`，`aid=1072024`。

---

## 1. 全局公共参数与请求头

### 1.1 UniParams（`UniParamsInit` 初始化）

`eu()` 返回一份带 getter 的默认参数，供所有请求复用：

| 参数 | 值 / 来源 |
| --- | --- |
| `aid` | `1072024` |
| `pkg_type` | `"inhouse_version"` |
| `device_platform` | `"desktop"`（原始值） |
| `os` / `os_version` / `os_arch` | 原生 `neotix.system.getSystemInfo()`（win→`Windows`），UA 兜底 |
| `web_platform` | `"desktop"` |
| `device_id` / `iid` | `neotix.device.getDeviceInfo()` / 持久化存储 |
| `version_code` | `20800` |
| `language` | `zh-CN→zh`、`zh-TW→zh-Hant`、`th→th-TH`、`ms→ms-MY`（其它原样） |
| `region` | `"CN"` |
| `runtime` | `"web"`（`Aq.web`） |
| `pc_version` | 从 UA `DoubaoCli/x.y.z` 正则提取，主版本 < 2 时返回 `""`；否则取前三段（实测 `2.41.1`） |
| `runtime_version` | `"3.50.3"` |
| `chromium_version` / `channel` | 本地构建信息（可能为空） |

### 1.2 `getCommonParams()`（FlowAPI / IM / SSE 实际下发的 query）

`e4()` 在 UniParams 基础上展开（注意 `runtime` 非空时 `device_platform` 被改成 **`web`**）：

```
version_code=20800
language=zh
device_platform=web                # runtime 存在时固定为 web
doubao_device_platform=desktop     # 原始 device_platform
os=Windows[ &os_version=&os_arch=]
aid=1072024  real_aid=1072024
pkg_type=inhouse_version
device_id=<deviceId>
pc_version=2.41.1  doubao_pc_version=2.41.1
region=CN  sys_region=CN  samantha_web=1
web_platform=desktop
use-olympus-account=1
runtime=web  runtime_version=3.50.3  client_platform=pc_client
chromium_version=...  channel=...
fp=verify_<deviceId>
```

- CLI/chat 侧 `tn(deviceId)`：把上述字段全部 `String()` 化、丢弃 `null/空串`，再补 `device_id`/`fp`；合入 `CN()`（仅当 env/global 有 `libraVid` 时追加 `_ab_force_vids_str`、`_ab_autotest_advanced_mode=1`）。
- **实测关键点**：`pc_version` 决定 `brief_list` 是否下发 `action_type=11` 的模型菜单：
  - 不传 / `""` / `1.0.0.228` / `2.0.0` → 只返回 10 个无关 entry，**没有模型菜单**
  - `2.41.1` / `2.50.0` / `3.0.0` / `3.36.0` / `3.50.3` → 返回 `action_type=11`、`action_bar_key=coco_deep_thinking`、`switch_type=1`
  - 本插件当前 `pc_version=3.36.0` 可用；若改为 CLI 风格参数，务必保留 ≥2.x 的 `pc_version`。

### 1.3 请求头

- 普通 HTTP / IM 网关：仅 `{ "Agw-Js-Conv": "str" }`（`getCommonHeaders`，开发模式 PPE 头 `x-tt-env`/`x-use-ppe`/`x-schedule-vdc` 仅本地调试生效，线上恒为空）。
- SSE `/chat/completion` 额外加：`Content-Type: application/json`、`Accept: text/event-stream`，并**删除** `last-event-id`。
- **Cookie 完全由原生 fetch 的 Cookie Jar 注入**，JS 层从不读写 `Cookie`。实测涉及 Cookie：`passport_csrf_token` / `passport_csrf_token_default` / `sessionid` / `ttwid` / `odin_tt` 等；原生层还会带 `x-tt-passport-csrf-token`、`x-tt-passport-aid-sign`、`x-tt-passport-airf-token` 等头。

---

## 2. 三种传输协议

### A. AGW / Flow JSON — `postAgw(path, data)`

| 项 | 内容 |
| --- | --- |
| 请求 | `POST {baseURL}{path}?{commonParams}`，`headers=getCommonHeaders()`，body 为 JSON |
| 响应 | `{ code, msg, message, data }`；`typeof code === 'number' && code !== 0` 即报错 |
| 报错 | 按 `xA(code)` 映射为语义码，再转 `CliError(message, code, 'server')` |
| 适用 | `/alice/**`、`/samantha/**` 等 |

### B. IM 网关信封 — `gateway.request(path, cmd, uplinkName, payload, downlinkName?, diagnosticContext?)`

| 项 | 内容 |
| --- | --- |
| 请求 | `POST {baseURL}{path}?{commonParams}`，body 固定信封：`{ cmd:<number>, sequence_id:<uuid>, channel:2, version:"1", uplink_body:{ [uplinkName]: payload } }` |
| 响应 | `{ status_code, status_desc, downlink_body:{ [downlinkName]: ... } }` |
| 默认下行名 | `uplinkName.replace('_uplink_body', '_downlink_body')`；传 `"unknown"` 表示不读下行体 |
| 错误 | `status_code !== 0` → `status_desc`（或中文兜底）经 `xA(status_code)` 分类；缺 downlink 报 `IM response is missing its downlink body` |
| 适用 | `/im/**` 全部会话/消息接口 |

### C. SSE 流式 — `/chat/completion`、`/chat/async/chunk_stream`

- 请求：`POST {baseURL}/chat/completion?{commonParams + tz_name?}`，headers 见 1.3，body 见第 4 节。
- 校验顺序：`!response.ok` → `headers.get('x-tt-flow-login') ?? headers.get('x-tt-agw-login') === '0'` 视作 `login_required` → `status===401/403/429/>=500` 映射 → 非 `text/event-stream` 视作错误。
- 流读取：`ReadableStream` 按字节缓冲、按 `\n\n` 切块，解析 `id:`（递增序号）、`event:`、`data:`；忽略 `:` 注释行。
- 断点续传：用 `SSE` 的 `id` 维护 `sequence`；同步流续传时改写 `option.start_seq = seq`，异步流（`/chat/async/chunk_stream`）改写 `request.seq_start = seq`；重复 `id <= sequence` 的消息丢弃（`SSE_ACK/STREAM_TIMEOUT_CONTROL/SSE_REPLY_END/STREAM_ERROR/gateway-error` 除外）。
- 重试策略：
  - 同步：`maxRetryAttempts=5`、open heartbeat 15s、sent/recv heartbeat 300s、指数退避 200ms→3000ms ×2
  - 异步：`maxRetryAttempts=99`、heartbeat 10800s、退避 500ms→120000ms ×2
  - `SSE_ACK.timeout_conf` / `STREAM_TIMEOUT_CONTROL` 动态更新 `max_retry_count`、`max_retry_duration_ms`、`retry_interval_ms`、退避参数
  - `STREAM_ERROR.is_retryable === true` → 抛 `RetryableStreamError` 触发重试；否则终止
  - `ASYNC_CHUNK_SNAPSHOT`（仅异步子任务）：`snapshot_seq`/`next_seq` 重置续传序号

#### SSE 事件表

| event | data 主要字段 | 处理 |
| --- | --- | --- |
| `SSE_HEARTBEAT` | — | 刷新接收心跳 |
| `SSE_ACK` | `query_list[{question_id, local_message_id, message_index}]`、`ack_client_meta{conversation_id, section_id}`、`thread_id`、`timeout_conf{answer_first_pending_time, packet_interval_time, ...}` | 绑定本地消息↔服务端 message_id / conversation_id；应用超时策略 |
| `FULL_MSG_NOTIFY` | `{message, message_attr}` | 完整消息落地（人类消息回显/补全） |
| `STREAM_MSG_NOTIFY` | `{content, meta, attr}` | 消息元数据/状态补丁 |
| `STREAM_CHUNK` | `{message_id, seq_no, patch_op:[{patch_object, patch_type, patch_value}]}` | 对消息内容块做增量 patch（下表） |
| `CHUNK_DELTA` | 紧凑增量（文本 delta） | 追加文本 |
| `SSE_REPLY_END` | `{end_type, msg_finish_attr{msgid, badge_count}, answer_finish_attr{has_suggest}}` | `end_type`：1=MsgFinish，2=AnswerFinish，3=ReplyFinish；3 时清心跳并结束任务 |
| `STREAM_ERROR` | `{error_code, error_msg, is_retryable?}` | 错误；可重试则续流，否则终止 |
| `STREAM_TIMEOUT_CONTROL` | `{next_chunk_pending}` | 调整接收心跳超时 |
| `FETCH_STREAM` | `{fetch_key, fetch_type, msg_id, append_scene, thread_id}` | `fetch_type=AsyncTask`（2）且 `append_scene` 属于终止场景 → 切换 `/chat/async/chunk_stream`，请求体 `{task_id: fetch_key, seq_start: 0, ext: {}, append_scene}`；子任务场景走子流 |
| `gateway-error` | `{code, message}` | 网关错误，结束流 |
| `DOWNSTREAM_VERBOSE_INFO` | 任意 | 诊断信息 |

#### `patch_op` 结构

```
{ message_id, seq_no, patch_op: [ {
    patch_object: 1,          // ContentBlock
    patch_type:   1|2|3,      // 1=Append(深合并) 2=Replace 3=Delete
    patch_value:  { content_block: [ block, ... ] }
} ] }
```

`block` 字段：`block_type`、`content`、`block_id`、`parent_id`、`meta_info`、`extra_info`、`append_fields`、`is_finish`、`patch_type`；
`append_fields` 指向的字段做 append 而非替换。

#### 常用 `block_type`（渲染/提取用）

| type | 含义（content 字段） |
| --- | --- |
| 10000 | 正文文本 `text_block.text` |
| 10008 | 代码块 `code_block.code` |
| 10003 | 标题 `header_text_block.text` |
| 10040 | 思考切换（出现两次分别进入/退出 thinking） |
| 10051 | 链接 `link_block{url,name}` |
| 10053 | 提示 `tips_block.text` |
| 10057 | 用量/额度提示（credit） |
| 10060 | 大纲 `outline_block.text` |
| 10063 | 本地文件块 |
| 10080 | 快捷回复 `quick_reply_block` |
| 10082 | 交互询问 `interaction_ask_block` |
| 10091 | 折叠控制 `elapsed_block` |
| 10024 | 通用工具块 `generic_tool_block.title` |
| 10101 | loading 块 `loading_block.text_loading.text` |
| 2001/2002/2003 等 | 用户消息、文件、图片、搜索卡片等（2001 在 CLI 中按 user_type/role 处理） |

CLI 的 `writeSSE*` 状态机负责把这些 patch 合并成完整 message 列表；渲染文本时仅取 `parent_id` 为空/`"0"` 的顶层块并用 `\n\n`（10060 用 `\n`）拼接。

---

## 3. 接口清单

### 3.1 会话 / 消息（IM 网关信封）

| path | cmd | uplink body 名 | payload 关键字段 | 下行 / 用途 |
| --- | --- | --- | --- | --- |
| `/im/group/get_single` | 4611 | `get_single_conversation_group_uplink_body` | `{group_by:1, group_key:deviceId, cursor?, limit, group_conversation_filter_param:{exclude_archive:true}}` | `conversations.device_conversations[]`、`has_more`、`next_cursor`：本设备会话列表 |
| `/im/conversation/batch_get` | 1111 | `batch_get_conv_info_uplink_body` | `{conversation_id:[...]}` | `conversation_info_list[]`：批量会话信息（过滤 status=8 已删） |
| `/im/conversation/info` | 1110 | `get_conv_info_uplink_body` | `{conversation_id, conversation_type:3}` | `conversation_info`：单个会话（含 `extra`：workspace/deviceId/agent_task_param） |
| `/im/conversation/abstract` | 3500 | `pull_conversation_abstract_uplink_body` | `{conversation_id, scene_param:{scene:2, limit:10, loaded_reply_msg_count, cursor?}}` | 会话摘要分页 |
| `/im/conversation/update_name` | 4150 | `update_conversation_name_uplink_body` | `{conversation_id, name, conversation_type:3}` | 重命名；错误 `710018002` = 名称审核中（permission_denied） |
| `/im/conversation/modify` | 1114 | `modify_conversation_uplink_body` | `{conversation_id, conversation_type:3, bot_conversation_type:1, mode_id?, model_item_key?, reasoning_effort?}` | 修改会话的模型/模式（切模型时调用） |
| `/im/conversation/batch_operate` | 1125 | `batch_operate_conv_uplink_body` | `{operate_type: 8=归档 / 9=取消归档, conversation_id_list:[id]}` | `conversation_list[].success` |
| `/im/conversation/batch_del_user_conv` | 4171 | `batch_delete_user_conversation_uplink_body` | `{conversation_id:[id], conversation_type:3, delete_all:false}` | `result[id] === true` |
| `/im/chain/single` | 3100 | `pull_singe_chain_uplink_body`（注意拼写 `singe`） | `{conversation_id, conversation_type:3, direction: cursor?1:3, anchor_index: Number(cursor??0), limit: limit??20, evaluate_ab_params:"", evaluate_common_params:"", ext:{}}` | 主会话消息链 |
| `/im/chain/thread_message` | 3102 | `pull_thread_message_chain_uplink_body` | `{thread_id, limit: limit??20, direction: cursor?1:3, anchor_index: Number(cursor??0), ext:{}}` | 线程（子任务）消息链 |
| `/im/message/mark_conv_read` | 2100 | `mark_conv_read_uplink_body`（下行 `unknown`） | `{conversation_id, conversation_type:3}` | 标记已读 |
| `/im/message/clear_context` | 2101 | `clear_msg_context_uplink_body` | `{conversation_id, conversation_type:3, scene_type:0, reason:0}` | 返回 `new_section_id`，即 `/clear` 开新 section |
| `/im/message/break_stream_msg` | 2240 | `break_stream_msg_uplink_body`（下行 `unknown`） | `{reply_msg_id, message_id:"", conversation_id, conversation_type:3, break_reason: 2=发送新消息自动打断(SEND_NEW_MSG) / 7=用户点击停止(CLICK_BREAK_BUTTON)}` | 停止生成 |

### 3.2 模型、用户与其它 AGW JSON 接口

| 方法/路径 | body / query | 说明 |
| --- | --- | --- |
| `POST /alice/slot/action_bar_v3/brief_list` | `{bot_id, language_code:"en"}` | 模型菜单（`entry_list` → `action_type=11` → `active_switch_conf`） |
| `POST /alice/slot/action_bar_v3/thinkmode_memory_report` | `{memory_scene:"new_office", memory_item:{mode_id, model_item:{item_id?, model_item_key?}, model_reasoning_effort?, agent_mode?}, behavior_source:1, conversation_source:2\|3}` | 记忆用户所选模型（失败静默） |
| `GET /alice/dispatch/setting/user` | 公共 query | 启动时会话校验：`code` 映射为 `login_required` 则提示重新登录 |
| `POST /samantha/skill/list` | `{source_channel:2}` | `data.input_skill[]`；`skill_type===5008` 表示已下发输入技能（缓存 10s，超时 5s） |
| `POST /alice/office/skills/list_user_and_featured` | `{runtime_type:2}` | `data.skills[]` 用户+官方技能列表（TUI 技能面板） |
| `POST /alice/search/query` | `{query, scene:"default", search_type:2, domain_keys:["conversation"], page:{conversation:{size, cursor?}}}` | 会话搜索；`search_result_type===5` 的 `content` JSON 里取 `conv_meta.ConversationID` |
| `POST /alice/user/launch` | `{}` | 返回 `data.config`：`ws_domain`、`ws_app_id`、`ws_access_key(_v2)`、`ws_product_id`、`message_service_id`、`web_id`、`ttwid` → 用于建立 WebSocket 通知 |
| `POST /alice/message/get_file_url` | `{uris:[uri], type:"file"}` | 换签名 URL：`data.file_urls[0].main_url` |
| `POST /alice/generaltask/terminate` | `{thread_id}` | 终止子任务线程 |
| `POST /alice/office/tool_local/upload_ask_human_result` | `{sandbox_id?, ask_human_result:{tool_call_id, InteractionAsk:{interaction_ask_block_json}}}` | 本地人工询问结果回传 |
| `POST /alice/office/tool_local/upload_ask_human_warn_result` | `{callback_id, scene, params}` | 本地人工询问拒绝/告警回传 |

### 3.3 WebSocket 通知（`/alice/user/launch` → WS）

连接参数：`{...commonParams, ...L8(), "use-olympus-account":1, aid: wsAppId}`，自动重连。下发 `cmd`：

| cmd | downlink_body 字段 | 语义 |
| --- | --- | --- |
| 50031 | `red_dot_notify{conversation_id, badge_count, read_badge_count}` | 未读红点（badge > read 时提示） |
| 50080 | `pull_msg_notify{conversation_id, message_index}` | 新消息（异常 index 用 `timeout_conf` 重连兜底） |
| 50100 | `break_stream_msg_notify{conversation_id, reply_msg_id?, message_id?}` | 服务端已停止流式生成 |
| 110002 | `general_interaction_ask_notify{conversation_id, ...}` | 服务端发起的交互询问（工具审批等） |

### 3.4 原生层（`doubao.exe`）接口

- 登录（Passport）：
  - `https://accounts.doubao.com/passport/web/get_qrcode/`（获取二维码；CLI 参数：`aid=1072024`、`did/device_id/iid`、`version_code=2.41.1`、`passport_jssdk_version=5.4.1`、`passport_jssdk_type=lite`、`device_platform=desktop`、`next` + `ts/sign/qs`，UA `DoubaoCli/3.50.3`、`x-tt-passport-aid-sign`）
  - `https://accounts.doubao.com/passport/web/check_qrconnect/`（轮询扫码结果；在以上参数基础上加 `token`，同样需带 `next`；取码/轮询请求不能回传 `passport_csrf_token` 等 Cookie，否则返回 `error_code=2035`「非法请求」）
  - `https://accounts.doubao.com/passport/web/logout/`
  - `https://accounts.doubao.com/passport/account/info/v2/?account_sdk_source=web&sdk_version=2.2.11-doubao.0`
  - `https://accounts.doubao.com/passport/doubao/security_token_beat/`
- 设备/风控：`https://www.doubao.com/ttwid/check/`、`/ttwid/register/`、`https://api-normal.doubao.com/service/2/desktop/device_register/`、`/service/2/app_alert_check/`
- 资源：`/alice/resource/prepare_upload`、`/alice/resource/register`、`/alice/office/sandbox/manifest`、`/alice/office/skills/batch_get_package_urls`、`/alice/office/skills/save`、`/service/settings/v3/`
- 原生 `neotix.account.getLoginUser()` 提供 `{isLogin, userId, ...}`；原生账号事件 `logout`（`USER_LOGOUT / SESSION_EXPIRED / FORCE_LOGOUT / ENTERPRISE_BANNED`）触发 CLI 重新登录提示。
- 若 JS 账号信息缺名字，会用 `/passport/account/info/v2/` 补全（失败静默）。

---

## 4. 登录与会话生命周期

1. `account-init` → 读取本地账号（原生 Cookie Jar）；`/alice/dispatch/setting/user` 校验会话。
2. 每条消息流上：
   - HTTP `401` → `login_required`
   - `x-tt-flow-login` 或 `x-tt-agw-login` 响应头 `=== "0"` → `login_required`（`p(e)` 函数）
   - 网关 `code/status_code` 命中登录失效码集合（见第 5 节）
3. 聊天通知通过 `/alice/user/launch` 拿 WS 配置并长连；`logout` 事件或断连后自动恢复/提示。

---

## 5. 错误码与分类（`xA(code)`）

| 语义码 | 十六进制错误码（十进制） |
| --- | --- |
| `login_required` | `0x2a51ec61` (710012001)、`0x2a51ec66` (710012006)、`0x2a51ec74` (710012020)、`0x2a7070e1` (712012001)、`0x2a52137d` (710022013)、`0x2a521386` (710022022) |
| `capacity_exceeded` | `0x2a521374` (710022004) → “Too many requests. Please try again later.”；`0x2a51ec67` (710012007) → “The service is busy. Please try again later.” |
| `invalid_arguments` | `0x2a7069da` (712010202)、`0x2a70b7fa` (712030202) |
| `permission_denied` | `710012e3`、`0x2a520c05`、`0x2a51ec6c`、`0x2a521375`、`0x2a52137a`、`0x2a52137b`、`0x2a521380`、`0x2a521372`、`0x2a521381`、`0x2a521373`、`0x27fea5c7`、`0x2a51ec68~6b`、`0x2a51ec9c~9e`、`0x2a706975`、`0x2a70b795`、`0x2a707530`、`0x2a70c350`、`0x2a70846a` |

其他分散实现里出现的码：

| 码 | 含义 |
| --- | --- |
| `0x2a51ec65` (710012005) | 删除/列表流程里的特殊处理分支 |
| `0x2a5203d2` (710018002) | 会话改名处于审核中 |
| `0x2a520e5e` (710020702) | 流式错误（`STREAM_ERROR` 兜底，带 `is_retryable` 语义） |
| `0x2a708469` | 会话不存在 |

HTTP 状态映射：`401→login_required`、`403→permission_denied`、`429→capacity_exceeded`、`>=500→service_unavailable`。

> 之前设置页看到的「当前服务访问频繁，请稍后重试」并不在 CLI 的英文文案里，但它对应同一类服务端限流；CLI 把 `710022004` / `710012007` 归为 `capacity_exceeded`。插件直连目前靠文案/HTTP 429 识别，建议把这两个码也列入限流判定。

---

## 6. `/chat/completion` 请求体构造（`w6` / `WJ` / `composeParams`）

### 6.1 消息对象（`WJ(conversationContext, message)`）

```
{
  conversation_id, local_conversation_id, bot_id, conversation_type: 3,
  content_blocks_v2: [ { block_type: 10000, block_id: uuid, parent_id: "", content: { text_block: { text: prompt } } } ],
  local_message_id, unique_id,
  user_type: 1, create_time: Date.now(), section_id: last_section_id,
  ext: { ...message.ext, is_finish: "1" },
  stage: 0
}
```

`composeParams` 组装的 `message.ext`（字符串键值）：

```
is_acp: "false"
sub_conv_firstmet_type: "1"           # 新会话（无 conversation_id）时
use_deep_think: "4" 或 <model itemId> # modelSelection 覆盖
agent_mode: "1"|"2"
model_item_key, mode_id, reasoning_effort: "1"~"7"
model_extra_params: JSON.stringify(modelExtraParams)
general_task_param: JSON.stringify({...})   # 见 6.3
conversation_init_ext: JSON.stringify({ agent_task_param: "<同上结构>" })   # 新会话时
```

`reasoning_effort` 数字档位来自 `['none','minimal','low','medium','high','xhigh','max']`（下标 + 1）；`agent_mode`：`2`（Chat 模式）或 `"1"`（Task/Office 模式），来自 mode 的 `agent_mode`。

### 6.2 `option` 字段（CLI 默认值）

| 字段 | 值 |
| --- | --- |
| `send_message_scene` / `collect_id` / `select_text_action` | `""` |
| `create_time_ms` | 消息 `create_time`（ms） |
| `is_audio` / `answer_with_suggest` / `tts_switch` | `false` |
| `need_deep_think` | `ext.use_deep_think` 的整数（>0 有效，否则 `0`） |
| `agent_mode` | `Number(ext.agent_mode)` 或省略 |
| `click_clear_context` / `from_suggest` / `is_replace` / `is_from_click_option` / `is_from_click_softlink` / `disable_sse_cache` / `resend_for_regen` / `no_replace_for_regen` | `false`（后两者可由 `ext` 中 `"1"` 置为 true） |
| `is_regen` / `is_select_text` | `"1" === ext.regen` / `ext.is_select_text` |
| `scene_type` / `start_seq` / `message_from` | `0` |
| `unique_key` | 会话/请求 uuid |
| `need_create_conversation` | `!!local_conversation_id`（新会话为 true） |
| `conversation_init_option` | `{ need_ack_conversation: true }`（仅旧版插件有，CLI 无） |
| `conversation_init_ext` | `ext.conversation_init_ext` + `{model_item_key, reasoning_effort, mode_id}`（新会话） |
| `regen_query_id` / `edit_query_id` / `regen_instruction` | `[]` / `[]` / `""` |
| `sse_recv_event_options` | `{ support_chunk_delta: true }` |
| `support_lazy_fetch_stream` | `true`（除非 `general_task_param.source_type` 在排除集合） |
| `general_task_param` | 解析后的对象（见 6.3） |
| `recovery_option` | `{ is_recovery, req_create_time_sec: floor(create_time_ms/1000), append_sse_event_scene: 0 }`（sync 恢复时为 true） |
| `message_storage_type` | `0` |
| `related_deleted_message_ids` | `{}` |
| `connector_info_list` | `[]` |
| `moa_model_name` | `ext.moa_model_name` |
| `model_config` | `{ model_item_key, model_extra_params: <object>, reasoning_effort?: 1..7 }` |
| `aggregate_params` | `{ conversation_mode: ext.conversation_mode ?? "", mode_id: ext.mode_id ?? "", model_item_key, agent_mode: ext.mode_id ? ext.agent_mode ?? "" : "", reasoning_effort: ext.reasoning_effort ?? "", provider_id: model_extra_params.provider_id ?? "" }` |

顶层：`client_meta{local_conversation_id, conversation_id, bot_id, last_section_id, last_message_index, local_permissions:[]}`、`messages[{local_message_id, content_block, message_status:0}]`、`option`、`user_context: []`、`ext`（把模型相关键 `model_item_key/model_extra_params/reasoning_effort/mode_id/conversation_mode/conversation_init_ext/no_replace_for_regen` 过滤后的剩余 ext）。

### 6.3 `general_task_param`（Task/Office 模式）

```
{
  action: 0,
  thread_local_message_id: [localMessageId],
  runtime_type: 2,
  client_option: {
    enable_sandbox: true,
    sandbox_auth_type?: 0|1|2,          // ask_always/ask_risky/always_allow
    os?: host.os,
    sandbox_id?: <本地沙箱 id>,         // 由 neotix 本地创建（sandbox_instance.create）
    shared_folder_path: [workspace, addDirs...],
    workspace: cwd,
    agent_workspace: { agent_workspace?, local_skill_paths: [...] }
  },
  ...agent_task_param_change{...}       // 续会话时比较 runtime/device/sandbox_auth_type 是否变化
  task_input_json?: ...,
  plan_param?: ...
}
```

沙箱并非 HTTP 服务：CLI 通过 `neotix`（本机 IPC）创建/释放 `sandbox_instance`，把 `sandbox_id` 放进 `general_task_param` 交由服务端 Agent 调度本地执行；本地工具结果/人工询问结果再经 3.2 的 `upload_ask_human_*` 回传。

---

## 7. 模型目录（`brief_list`）解析逻辑（CLI 侧）

1. `POST /alice/slot/action_bar_v3/brief_list` `{bot_id, language_code:"en"}`。
2. 取 `entry_list.find(e => Number(action_type)===11 && (Number(active_switch_conf.switch_type)===1 || action_bar_key==="coco_deep_thinking"))` 的 `active_switch_conf`。
3. `use_menu_conf_v2 === true` 时：
   - mode 选择：`default_select_mode_map.new_office.mode_id` → `office.mode_id` → 第一个 `agent_mode===1` 的 mode → 第一个 mode。
   - 模型列表：若 `use_mode_model_list === true`，用该 mode 的 `model_list.item_list`；否则用顶层 `menu_conf_v2.model_list.item_list`，并用 mode 的 `support_models` 过滤（按 `model_item_key` 优先、否则 `item_id`；`support_models` 为空再看 `conversation_mode_list`）。**注意：`use_mode_model_list===true` 时 CLI 不再用 `support_models` 过滤。**
   - 默认模型：`switch_memory_v2.default_select_model_by_mode_id[modeId]`（按 `model_item_key`/`item_id` 匹配）→ 该 mode 的 `default_model` → 列表第一个。
   - 推理强度：模型 `reasoning_effort_config.option_list[].level` 经映射表（1..7 → none/minimal/low/medium/high/xhigh/max）得到可选档位；`default_level` 若在可选档位内则作为默认，否则取第一个可选档位；是否展示强度选择器要求 `reasoning_effort_section_conf.show === true && mode.show_reasoning_effort !== false`；会话初始 effort 可取 `switch_memory_v2.default_reasoning_effort`。
   - 模型项字段：`modelId = model_item_key ?? item_id`；`item_id===9` 时名称固定 `Auto`；`subscribe_config.need_upgrade===true` → 不可用（需订阅升级）；`model_extra_params` 中字符串/数字项转字符串（`total_window_size` 转 number 存为 `totalWindowSize`）。
4. `use_menu_conf_v2 !== true`（旧版）：`menu_conf.item_list`，第一个即默认，`memoryV2=false`。
5. `thinkmode_memory_report` 在每次新建/切换模型后上报 `memory_scene:"new_office"`，让服务端记住偏好；因此 **CLI 设备与网页/插件设备的默认模型可能不同**（实测：CLI `model list` 默认 `person-deepseek-v4-1-flash-261017`；插件直连设备 `switch_memory_v2` 返回默认 `9`(Auto)）。

---

## 8. 与本插件 `lib/direct-api.js` 的对照结论

| 项 | 官方 CLI | 插件现状 | 建议 |
| --- | --- | --- | --- |
| baseURL / botId / aid | `https://www.doubao.com` / `7338286299411103781` / `1072024` | 登录 passport 原用网页 `497858`；`/chat/completion` 曾也用 `497858`（网页 aid + 浏览器指纹） | 已修正：`/chat/completion` 改用 CLI 的 `aid=1072024`；扫码登录/轮询也已对齐 CLI（`aid=1072024`、desktop、SDK 5.4.1 lite、`did/iid`、`next`），`brief_list` 仍用网页 `aid=497858`。web aid 重复请求会触发 `shark_admin` 风控验证（表现为 710022004 `rate limited`） |
| 登录态存储 | `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login\<user_id>\session`：`DCSW1` 魔数 + DPAPI（entropy 为 `{"aid":"1072024","did":"…","environment":"production","format":1,"iid":"","product":"doubao-cli","scope":"doubao-cli-pc-login","user_id":"…"}`）+ 小端对齐二进制 Cookie 存储 | 直连原只读 `direct-auth.json`/浏览器 Cookie，不复用 CLI 登录态 | 已修正：`lib/cli-session.js` 只读解密并解析 CLI 会话 Cookie；存在 CLI 登录态时优先复用其 Cookie 与 `did` |
| 公共 query | `runtime=web`、`runtime_version=3.50.3`、`web_platform=desktop`、`doubao_device_platform=desktop`、`pkg_type=inhouse_version`、`pc_version`(UA 前三段)、`client_platform=pc_client`、`fp=verify_<id>` | `/chat/completion` 曾用 `web_platform=browser`、`doubao_device_platform=web`、`pkg_type=release_version`、`pc_version=3.36.0`、额外 `web_id/tea_uuid/tz_name/web_tab_id` | 已修正：`/chat/completion` 对齐 CLI 参数（`device_platform=web`、`doubao_device_platform=desktop`、`web_platform=desktop`、`pkg_type=inhouse_version`、`pc_version/doubao_pc_version/runtime_version=3.50.3`、`client_platform=pc_client`、`fp=verify_<deviceId>`）；`brief_list` 仍用网页参数 |
| 请求头 | 仅 `Content-Type: application/json; encoding=utf-8`、`Agw-Js-Conv: str`、桌面端 UA `DoubaoCli/3.50.3`（Cookie 由原生 Jar 注入） | `/chat/completion` 曾带浏览器 UA、`origin`、`referer`、`x-tt-passport-csrf-token` | 已修正：`/chat/completion` 对齐 CLI 请求头（`user-agent: DoubaoCli/3.50.3`+cookie）；网页指纹 + web aid 会触发 shark_admin 风控验证 |
| 模型默认项 | `switch_memory_v2.default_select_model_by_mode_id[modeId]` → mode.default_model → 第一个 | 已修正：按 CLI 链路取默认模型，旧字段 `menu.*` 仅作兼容兜底 | 已对齐 |
| 默认推理强度 | `default_reasoning_effort`（会话记忆）或 `default_level` 归一化，兜底第一个可选档位 | 已修正：优先会话记住的 `default_reasoning_effort`（可选时），否则 `default_level`，再兜底首档 | 已对齐 |
| 模型过滤 | `use_mode_model_list===true` 时不过滤 `support_models` | 已修正：`use_mode_model_list===true` 直接用模式自带 `model_list` 且不再按 `support_models` 过滤 | 已对齐 |
| 请求体 option | 含 `support_lazy_fetch_stream`、`general_task_param`、`recovery_option`、`message_storage_type`、`related_deleted_message_ids`、`connector_info_list`、`moa_model_name`、`user_context` 等；无 `conversation_init_option`/`action_bar_skill_id`/`is_ai_playground`/`chat_ability` | 相反 | 非必需；如遇接口字段校验再对齐 |
| 错误分类 | `login_required` 6 码 + `capacity_exceeded` 2 码 + `permission_denied` 等；HTTP 401/403/429/5xx；响应头 `x-tt-flow-login`/`x-tt-agw-login==="0"` | 已修正：补 `710022004`/`710012007` 限流码、响应头登录失效与 HTTP 401 映射；`STREAM_ERROR` 的 `extra.decision` 若为 `shark_admin` + `verify`（如 `subtype: semantic_reasoning`）则归类为风控验证、不自动重试 | 已对齐 |
| `agent_mode` | Work/Task 模式（`agent_mode=1`）会启用豆包服务端云沙箱、内置 Bash、文件操作（SSE `block_type` 10019/10024）并自行跑工具循环 | 直连请求曾按模式原值发 `1`，模型在豆包 Linux 沙箱里调用原生工具，看不到本机文件，也不按 DSH 标签协议输出 | 已修正：直连固定发 Chat 模式 `agent_mode=2`（保留 `mode_id`），模型按 `<dsh_tool_call>` 标签调用 DSH 本地工具 |
| SSE | 序号去重、心跳、重试/续流、`FETCH_STREAM`→`/chat/async/chunk_stream`、`ASYNC_CHUNK_SNAPSHOT` | 简化实现：顺序读取、无续流 | 单轮直连场景够用；如需长任务/断线重连可补 `start_seq`/续流 |
| 高级能力 | IM 信封接口（会话列表/历史/停止/改名/删除/归档/搜索）、WS 通知、`general_task_param` + 本地 sandbox | 仅单轮 stateless `/chat/completion` | 如需在插件里支持多轮原生会话/任务模式，可按第 3、6 节接入 |

---

## 9. 复现资料

- 反编译中间产物（临时）：`%TEMP%\doubao-cli-reverse\`（`chat.pretty.js`、`router.pretty.js`、`moa.pretty.js`、`brief_list.json`）
- 原始 bundle：`%LOCALAPPDATA%\doubao_cli\app\current\resources\js_app\entry-{cli-chat,cli-router,moa}\main.js`
- 实测：`brief_list` 在 `pc_version=2.41.1` 下返回 `action_type=11` 菜单，`mode 3(Work)` 21 个模型，`switch_memory_v2.default_select_model_by_mode_id={"1":{"item_id":"0","model_item_key":"0"},"3":{"item_id":"9","model_item_key":"9"}}`。