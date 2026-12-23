/**
 * 插件配置：schemastery schema（供 DSH 设置页渲染可编辑表单）+ 手写归一化。
 *
 * DSH 设置服务只会把 schema 里标了 `.volatile()` 的顶层字段投影成可编辑项；
 * 没有这个标记，设置页的写入会被宿主以 “has no volatile fields” 拒绝。
 * volatile 字段在运行时是活引用 `{ get(): value }`，读取时要先解包。
 *
 * 归一化层仍然保留：Loader 之外（单测、手工调用 apply）传进来的普通对象，
 * 以及设置页写入的边界值，都要在这里兜底，非法值回落默认值而不是让插件激活失败。
 *
 * @module dsh-connect-doubao-cli/config
 */

import z from '@deepseek-ai/schemastery'

/** 允许传给 `doubao --permission-mode` 的三个值（与 CLI 帮助一致）。 */
export const PERMISSION_MODES = Object.freeze(['ask_always', 'ask_risky', 'always_allow'])

/** 与豆包 CLI 通信的传输通道。acp 支持注入 DSH 工具；stream-json 为旧通道（回滚用）。 */
export const TRANSPORTS = Object.freeze(['acp', 'stream-json'])

/** 连接模式：proxy = 代理模式（通过本机 doubao CLI，默认）；direct = 直连模式（优先复用本机豆包 CLI 登录态，未登录时扫码登录后直接请求豆包大模型接口）。 */
export const MODES = Object.freeze(['proxy', 'direct'])

/** 可选默认推理强度；空字符串表示跟随模型自己的默认档位。 */
export const EFFORTS = Object.freeze(['', 'low', 'medium', 'high', 'xhigh', 'max'])

/** 设置命名空间回退值（Loader 缺失 entry 时使用）。 */
export const SETTINGS_NS_FALLBACK = 'dsh-connect-doubao-cli'

/** 数值字段的取值范围（schema 与归一化共用）。 */
export const CONFIG_LIMITS = Object.freeze({
  timeoutSeconds: Object.freeze({ min: 10, max: 3600 }),
  concurrency: Object.freeze({ min: 1, max: 8 }),
  modelRefreshMinutes: Object.freeze({ min: 1, max: 1440 }),
  checkinHour: Object.freeze({ min: 0, max: 23 }),
  checkinMinute: Object.freeze({ min: 0, max: 59 }),
  defaultContextWindow: Object.freeze({ min: 1024, max: 10_000_000 }),
  defaultMaxTokens: Object.freeze({ min: 1, max: 10_000_000 }),
  maxPromptChars: Object.freeze({ min: 1000, max: 10_000_000 }),
})

/** 固定的供应商路由 id（不再作为用户可配项）。 */
export const PROVIDER_ID = 'doubao-cli'

/** 固定的供应商展示名（不再作为用户可配项）。 */
export const PROVIDER_DISPLAY_NAME = '豆包 CLI'

/** 默认配置。 */
export const DEFAULT_CONFIG = {
  /** 是否把豆包 CLI 注册成 DSH 的模型供应商。 */
  enableProvider: true,
  /** 供应商路由名，固定为 doubao-cli。 */
  providerId: PROVIDER_ID,
  /** 供应商展示名，固定为「豆包 CLI」。 */
  displayName: PROVIDER_DISPLAY_NAME,
  /**
   * 连接模式：proxy = 代理模式（默认，通过本机 doubao CLI 调用）；
   * direct = 直连模式（优先复用本机豆包 CLI 登录态，未登录时按 CLI 协议扫码登录，直接请求豆包大模型接口，不启动 CLI 子进程；
   * 请求带 DSH 工具且开启 toolBridgeEnabled 时，改走本机豆包 CLI 的 ACP Task 会话做原生工具调用）。
   */
  mode: 'proxy',
  /**
   * doubao 可执行文件路径。留空时按 PATH 查找 `doubao`。
   * 可以是绝对路径，也可以是命令名。
   */
  cliPath: '',
  /**
   * CLI 任务的工作目录（`-C`）。留空时使用 DSH 宿主进程的当前目录。
   * 需为绝对路径。
   */
  workspace: '',
  /** CLI 执行工具时的审批模式：ask_always | ask_risky | always_allow。 */
  permissionMode: 'ask_risky',
  /** 单次 CLI 任务超时（秒）。CLI 冷启动与多步工具调用可能耗时数分钟。 */
  timeoutSeconds: 900,
  /** 同时运行的最大 CLI 任务数。单账号共享后台，默认串行更稳。 */
  concurrency: 1,
  /** DSH 请求没指定推理强度时使用的默认档位；空字符串跟随模型默认档位。 */
  effort: '',
  /** 在 DSH 模型选择器里隐藏这些模型（匹配模型 id 或名称）；留空表示全部显示。 */
  hiddenModelIds: [],
  /** 模型目录缓存有效期（分钟）。 */
  modelRefreshMinutes: 10,
  /** CLI 不上报上下文窗口，目录里统一用这个值。 */
  defaultContextWindow: 256000,
  /** CLI 不上报最大输出，目录里统一用这个值。 */
  defaultMaxTokens: 32768,
  /** 压平后发给 CLI 的提示词上限（字符），超过时保留最新内容并截断旧历史。 */
  maxPromptChars: 260000,
  /** 是否把 DSH 的系统提示词一起压平后发给豆包 CLI。 */
  includeSystemPrompt: true,
  /**
   * 是否引导豆包在每次回答或调用工具前先输出一段以「💭」开头的思考文字。
   * 豆包 CLI 不会透出隐藏的思维链，只能通过提示词让模型把过程说出来；这段
   * 文字会放进独立的思考块（reasoning）里显示在 DSH 对话中。
   */
  thinkingNarration: true,
  /**
   * 是否透传豆包返回的思考标题块：开启后把思考标题（直连 SSE 的 thinking_block
   * streaming_title/finish_title、ACP 的 agent_thought_chunk _meta.title）直接填进
   * DSH 思考块，每个标题独立成块；开启时不再追加「💭」旁白引导。
   */
  thinkingTitlePassthrough: false,
  /** 追加给 CLI 的额外参数（高级用途）。 */
  extraArgs: [],
  /** 是否每日自动签到领取豆包活动额度（「天天领额度」）。 */
  checkinEnabled: true,
  /** 每日签到时刻（北京时间，小时 0–23）。 */
  checkinHour: 8,
  /** 每日签到时刻（分钟 0–59）。 */
  checkinMinute: 10,
  /** 手动指定的 doubao.com 登录 Cookie；留空时自动读取本机豆包工作桌面端或浏览器登录态（直连模式还会优先复用本机豆包 CLI 登录态）。 */
  checkinCookie: '',
  /**
   * 与豆包 CLI 通信的通道：acp = 通过 ACP v1 注入 DSH 工具（可真正调用 DSH 工具）；
   * stream-json = 旧通道（CLI 内部执行工具，DSH 工具不可调用）。默认 stream-json，
   * 按灰度验证稳定后可在设置页切到 acp。
   */
  transport: 'stream-json',
  /** ACP 通道下是否把 DSH 工具集通过 stdio MCP 注入豆包（默认开启）。 */
  toolBridgeEnabled: true,
  /** 工具白名单：留空暴露全部 DSH 工具；非空时仅暴露列出的工具名。 */
  toolWhitelist: [],
  /** 工具桥接 stdio MCP server 的额外参数（高级用法，一般无需修改）。 */
  mcpServerArgs: [],
}

/**
 * 把字段标记为 volatile。schemastery 3.18.3+ 有 `.volatile()`；旧版本上退化为
 * 原样返回（宿主不支持 volatile 表单时也不会因此崩溃）。
 * @template T
 * @param {T} schema - 字段 schema。
 * @returns {T}
 */
export function asVolatile(schema) {
  return typeof schema?.volatile === 'function' ? schema.volatile() : schema
}

/**
 * 解开单层 volatile 活引用 `{ get(): T }`。
 * @param {unknown} value - 可能是活引用的值。
 * @returns {unknown}
 */
export function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function' && !Array.isArray(value)) {
    return value.get()
  }
  return value
}

/**
 * 递归解开配置里的所有 volatile 活引用，得到普通可序列化对象。
 * @param {unknown} value - 原始值。
 * @returns {unknown}
 */
export function unwrapVolatileDeep(value) {
  if (value === null || typeof value !== 'object') return value
  if (typeof value.get === 'function' && !Array.isArray(value)) return unwrapVolatileDeep(value.get())
  if (Array.isArray(value)) return value.map(entry => unwrapVolatileDeep(entry))
  const source = value
  const out = {}
  for (const key of Object.keys(source)) out[key] = unwrapVolatileDeep(source[key])
  return out
}

const timeout = CONFIG_LIMITS.timeoutSeconds
const concurrency = CONFIG_LIMITS.concurrency
const refresh = CONFIG_LIMITS.modelRefreshMinutes
const contextWindow = CONFIG_LIMITS.defaultContextWindow
const maxTokens = CONFIG_LIMITS.defaultMaxTokens
const maxPrompt = CONFIG_LIMITS.maxPromptChars
const checkinHour = CONFIG_LIMITS.checkinHour
const checkinMinute = CONFIG_LIMITS.checkinMinute

/**
 * DSH 插件配置 schema。顶层字段全部标记 volatile，设置页才能读写它们。
 * 每个字段都带中文 description，设置表单会把它渲染成说明文字。
 */
export const Config = z.object({
  enableProvider: asVolatile(z.boolean().default(DEFAULT_CONFIG.enableProvider).description(
    '是否把豆包 CLI 注册成 DSH 的模型供应商。关闭后模型选择器里不再出现「豆包 CLI」分组。',
  )),
  mode: asVolatile(z.union(MODES.map(mode => z.const(mode))).default(DEFAULT_CONFIG.mode).description(
    '连接模式：proxy = 代理模式（默认，通过本机已登录的 doubao CLI 发起调用）；direct = 直连模式（优先复用本机豆包 CLI 登录态，未登录时在设置页「直连登录」按 CLI 协议扫码登录，直接请求豆包大模型接口，不启动 CLI 子进程，能透出真实思考过程；请求带 DSH 工具且 toolBridgeEnabled=true 时，改走本机豆包 CLI 的 ACP Task 会话，以原生函数工具调用 DSH 工具）。切换后即时生效。',
  )),
  cliPath: asVolatile(z.string().default(DEFAULT_CONFIG.cliPath).description(
    'doubao 可执行文件的绝对路径或命令名。留空时按 PATH 查找 doubao。修改后会重新探测并刷新模型目录。',
  )),
  workspace: asVolatile(z.string().default(DEFAULT_CONFIG.workspace).description(
    '传给 doubao `-C` 的工作目录，必须是绝对路径。留空时使用 DSH 宿主进程的当前目录；豆包 CLI 自己的工具读写文件也限制在这个目录附近。',
  )),
  permissionMode: asVolatile(z.union(PERMISSION_MODES.map(mode => z.const(mode))).default(DEFAULT_CONFIG.permissionMode).description(
    '豆包 CLI 执行工具时的审批模式：ask_always = 每次询问；ask_risky = 仅风险操作询问（默认）；always_allow = 全部放行。非交互任务里需要大量读写文件或执行命令时可改为 always_allow。',
  )),
  timeoutSeconds: asVolatile(z.number().step(1).min(timeout.min).max(timeout.max).default(DEFAULT_CONFIG.timeoutSeconds).description(
    `单次 CLI 任务超时时间（秒），范围 ${timeout.min}–${timeout.max}，默认 ${DEFAULT_CONFIG.timeoutSeconds}。豆包 CLI 冷启动和带工具的 agent 任务可能耗时数分钟；超时后子进程会被终止并返回超时错误。`,
  )),
  concurrency: asVolatile(z.number().step(1).min(concurrency.min).max(concurrency.max).default(DEFAULT_CONFIG.concurrency).description(
    `同时运行的豆包 CLI 任务上限，范围 ${concurrency.min}–${concurrency.max}，默认 ${DEFAULT_CONFIG.concurrency}。主回复与会话标题等辅助请求共用这个队列；单账号建议保持 1，账号额度充足时可调到 2–3。`,
  )),
  effort: asVolatile(z.union(EFFORTS.map(level => z.const(level))).default(DEFAULT_CONFIG.effort).description(
    '默认推理强度：low / medium / high / xhigh / max，留空跟随所选模型自己的默认档位。仅当 DSH 请求未显式指定强度、且所选模型支持该档位时生效。',
  )),
  hiddenModelIds: asVolatile(z.array(z.string()).default(DEFAULT_CONFIG.hiddenModelIds).description(
    '在 DSH 模型选择器里隐藏这些模型（填模型 id 或名称）。留空表示显示 CLI 返回的全部模型；也可在设置页的「模型列表」里直接勾选显示/隐藏。',
  )),
  modelRefreshMinutes: asVolatile(z.number().step(1).min(refresh.min).max(refresh.max).default(DEFAULT_CONFIG.modelRefreshMinutes).description(
    `模型目录缓存有效期（分钟），范围 ${refresh.min}–${refresh.max}，默认 ${DEFAULT_CONFIG.modelRefreshMinutes}。修改 cliPath 或隐藏的模型后会自动刷新。`,
  )),
  defaultContextWindow: asVolatile(z.number().step(1).min(contextWindow.min).max(contextWindow.max).default(DEFAULT_CONFIG.defaultContextWindow).description(
    '豆包 CLI 的模型列表不上报上下文窗口，这里统一填写给 DSH 模型目录使用的上下文窗口（token），默认 256000。',
  )),
  defaultMaxTokens: asVolatile(z.number().step(1).min(maxTokens.min).max(maxTokens.max).default(DEFAULT_CONFIG.defaultMaxTokens).description(
    '豆包 CLI 的模型列表不上报最大输出，这里统一填写给 DSH 模型目录使用的最大输出 token 数，默认 32768。',
  )),
  maxPromptChars: asVolatile(z.number().step(1).min(maxPrompt.min).max(maxPrompt.max).default(DEFAULT_CONFIG.maxPromptChars).description(
    `压平后发给豆包 CLI 的提示词上限（字符），范围 ${maxPrompt.min}–${maxPrompt.max}，默认 ${DEFAULT_CONFIG.maxPromptChars}。超长时保留最新的对话并截断较早历史。`,
  )),
  includeSystemPrompt: asVolatile(z.boolean().default(DEFAULT_CONFIG.includeSystemPrompt).description(
    '是否把 DSH 的系统提示词一起发给豆包 CLI（默认开启）。关闭后只发送对话消息，能明显缩短提示词，但模型看不到 DSH 的环境与指令说明。',
  )),
  thinkingNarration: asVolatile(z.boolean().default(DEFAULT_CONFIG.thinkingNarration).description(
    '是否引导豆包在每次回答或调用工具前先输出一段以「💭」开头的思考文字，并放进独立的思考块显示（默认开启）。豆包 CLI 与 ACP Task 会话都不透出隐藏思维链（仅直连无工具模式透出真实思考块），关闭后模型静默输出、看不到文字思考；开启会增加少量输出长度。',
  )),
  thinkingTitlePassthrough: asVolatile(z.boolean().default(DEFAULT_CONFIG.thinkingTitlePassthrough).description(
    '透传思考标题块（默认关闭）：开启后把豆包返回的思考标题直接填进 DSH 思考块（每个标题独立成块），不再向模型追加「💭」旁白引导。直连模式解析 thinking_block 的 streaming_title/finish_title；ACP 通道读取 agent_thought_chunk 的 _meta.title（需要 CLI 侧透出标题）。',
  )),
  extraArgs: asVolatile(z.array(z.string()).default(DEFAULT_CONFIG.extraArgs).description(
    '追加给 doubao 命令的额外参数（高级用法）。每个数组元素是一个独立参数，例如 --foo 和 bar 写成两个元素。',
  )),
  checkinEnabled: asVolatile(z.boolean().default(DEFAULT_CONFIG.checkinEnabled).description(
    '每日自动签到：每天在设定时刻调用豆包「天天领额度」活动接口领取额度（签到 +200 左右）；启动时若今天还没签且已过签到时刻会尽快补签。',
  )),
  checkinHour: asVolatile(z.number().step(1).min(checkinHour.min).max(checkinHour.max).default(DEFAULT_CONFIG.checkinHour).description(
    '每日签到时刻的小时部分（北京时间，0–23），默认 8。',
  )),
  checkinMinute: asVolatile(z.number().step(1).min(checkinMinute.min).max(checkinMinute.max).default(DEFAULT_CONFIG.checkinMinute).description(
    '每日签到时刻的分钟部分（0–59），默认 10。',
  )),
  checkinCookie: asVolatile(z.string().default(DEFAULT_CONFIG.checkinCookie).description(
    '手动指定的 doubao.com 登录 Cookie（需包含 sessionid=...，从浏览器开发者工具复制）。留空时自动读取本机豆包 CLI 登录态、豆包工作桌面端或 Chromium 浏览器的登录 Cookie。',
  )),
  transport: asVolatile(z.union(TRANSPORTS.map(mode => z.const(mode))).default(DEFAULT_CONFIG.transport).description(
    '仅代理模式：与豆包 CLI 通信的通道。stream-json = 旧通道（默认，工具由 CLI 内部执行、DSH 工具不可调用）；acp = 通过 ACP v1 把 DSH 工具注入豆包，豆包可真正调用 DSH 工具，工具过程以思考块展示。',
  )),
  toolBridgeEnabled: asVolatile(z.boolean().default(DEFAULT_CONFIG.toolBridgeEnabled).description(
    '是否启用 ACP 工具桥接（默认开启）。直连模式下 DSH 请求带工具时，会切到本机豆包 CLI 的 ACP Task 会话并把 DSH 工具以原生函数工具注入，工具调用转成 DSH 原生 tool-call（关闭后退回提示词 <dsh_tool_call> 标签协议）；代理模式 transport=acp 下控制是否把 DSH 工具集通过内置 stdio MCP server 注入豆包。',
  )),
  toolWhitelist: asVolatile(z.array(z.string()).default(DEFAULT_CONFIG.toolWhitelist).description(
    '工具白名单：留空暴露全部 DSH 工具；非空时仅暴露列出的工具名（如 bash、read）。用于限制豆包可调用的 DSH 工具范围（直连模式原生工具桥接与代理模式 ACP 通道均生效）。',
  )),
  mcpServerArgs: asVolatile(z.array(z.string()).default(DEFAULT_CONFIG.mcpServerArgs).description(
    '工具桥接 stdio MCP server 的额外 Node 参数（高级用法，一般留空；直连模式原生工具桥接与代理模式 ACP 通道均生效）。',
  )),
})

/**
 * 当前 Loader 条目的设置命名空间：`ctx.fiber.entry.options.id`，退化时用包名。
 * @param {any} ctx - 插件上下文。
 * @returns {string}
 */
export function settingsNamespaceOf(ctx) {
  const id = ctx?.fiber?.entry?.options?.id
  return typeof id === 'string' && id !== '' ? id : SETTINGS_NS_FALLBACK
}

function asString(value, fallback, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '' && !allowEmpty) return fallback
  return trimmed
}

function asPositiveInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.min(max, Math.max(min, Math.floor(num)))
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function asClampedInt(value, fallback, { min, max }) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.floor(num)))
}

function asStringList(value) {
  if (Array.isArray(value)) {
    return value.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
  }
  if (typeof value === 'string') {
    return value.split(/[\n,，]+/).map(item => item.trim()).filter(item => item !== '')
  }
  return undefined
}

/**
 * 合并用户配置并校验类型。非法值不抛错、回落到默认值，只在需要提示时记录警告：
 * 一个展示名写错不该让整个插件激活失败。
 * 配置对象里的 volatile 活引用会先被递归解开。
 * @param {Record<string, unknown> | undefined} raw - Loader 传入的原始配置或普通对象。
 * @param {(message: string) => void} [warn] - 警告回调。
 * @returns {typeof DEFAULT_CONFIG} 归一化后的配置。
 */
export function normalizeConfig(raw, warn = () => {}) {
  const unwrapped = unwrapVolatileDeep(raw)
  const input = unwrapped !== null && typeof unwrapped === 'object' ? unwrapped : {}
  const config = { ...DEFAULT_CONFIG }

  config.enableProvider = asBoolean(input.enableProvider, DEFAULT_CONFIG.enableProvider)
  // 供应商 id 与展示名固定，不再接受用户配置覆盖。
  config.providerId = DEFAULT_CONFIG.providerId
  config.displayName = DEFAULT_CONFIG.displayName
  config.mode = asString(input.mode, DEFAULT_CONFIG.mode)
  if (!MODES.includes(config.mode)) {
    warn(`mode "${config.mode}" 必须是 ${MODES.join(' / ')}，已回落到 ${DEFAULT_CONFIG.mode}`)
    config.mode = DEFAULT_CONFIG.mode
  }
  config.cliPath = asString(input.cliPath, DEFAULT_CONFIG.cliPath, { allowEmpty: true })
  config.workspace = asString(input.workspace, DEFAULT_CONFIG.workspace, { allowEmpty: true })
  if (config.workspace !== '' && !/^([A-Za-z]:[\\/]|\/)/.test(config.workspace)) {
    warn(`workspace "${config.workspace}" 不是绝对路径，已忽略`)
    config.workspace = ''
  }
  config.permissionMode = asString(input.permissionMode, DEFAULT_CONFIG.permissionMode)
  if (!PERMISSION_MODES.includes(config.permissionMode)) {
    warn(`permissionMode "${config.permissionMode}" 必须是 ${PERMISSION_MODES.join(' / ')}，已回落到 ${DEFAULT_CONFIG.permissionMode}`)
    config.permissionMode = DEFAULT_CONFIG.permissionMode
  }
  config.timeoutSeconds = asPositiveInt(input.timeoutSeconds, DEFAULT_CONFIG.timeoutSeconds, CONFIG_LIMITS.timeoutSeconds)
  config.concurrency = asPositiveInt(input.concurrency, DEFAULT_CONFIG.concurrency, CONFIG_LIMITS.concurrency)
  config.effort = asString(input.effort, DEFAULT_CONFIG.effort, { allowEmpty: true })
  if (!EFFORTS.includes(config.effort)) {
    warn(`effort "${config.effort}" 必须是 ${EFFORTS.filter(Boolean).join(' / ')} 或留空，已回落到模型默认档位`)
    config.effort = DEFAULT_CONFIG.effort
  }
  config.hiddenModelIds = asStringList(input.hiddenModelIds) ?? [...DEFAULT_CONFIG.hiddenModelIds]
  config.modelRefreshMinutes = asPositiveInt(input.modelRefreshMinutes, DEFAULT_CONFIG.modelRefreshMinutes, CONFIG_LIMITS.modelRefreshMinutes)
  config.defaultContextWindow = asPositiveInt(input.defaultContextWindow, DEFAULT_CONFIG.defaultContextWindow, CONFIG_LIMITS.defaultContextWindow)
  config.defaultMaxTokens = asPositiveInt(input.defaultMaxTokens, DEFAULT_CONFIG.defaultMaxTokens, CONFIG_LIMITS.defaultMaxTokens)
  config.maxPromptChars = asPositiveInt(input.maxPromptChars, DEFAULT_CONFIG.maxPromptChars, CONFIG_LIMITS.maxPromptChars)
  config.includeSystemPrompt = asBoolean(input.includeSystemPrompt, DEFAULT_CONFIG.includeSystemPrompt)
  config.thinkingNarration = asBoolean(input.thinkingNarration, DEFAULT_CONFIG.thinkingNarration)
  config.thinkingTitlePassthrough = asBoolean(input.thinkingTitlePassthrough, DEFAULT_CONFIG.thinkingTitlePassthrough)
  config.extraArgs = Array.isArray(input.extraArgs)
    ? input.extraArgs.filter(item => typeof item === 'string')
    : typeof input.extraArgs === 'string'
      ? input.extraArgs.split(/\s+/).filter(item => item !== '')
      : [...DEFAULT_CONFIG.extraArgs]
  config.checkinEnabled = asBoolean(input.checkinEnabled, DEFAULT_CONFIG.checkinEnabled)
  config.checkinHour = asClampedInt(input.checkinHour, DEFAULT_CONFIG.checkinHour, CONFIG_LIMITS.checkinHour)
  config.checkinMinute = asClampedInt(input.checkinMinute, DEFAULT_CONFIG.checkinMinute, CONFIG_LIMITS.checkinMinute)
  config.checkinCookie = asString(input.checkinCookie, DEFAULT_CONFIG.checkinCookie, { allowEmpty: true })
  config.transport = asString(input.transport, DEFAULT_CONFIG.transport)
  if (!TRANSPORTS.includes(config.transport)) {
    warn(`transport "${config.transport}" 必须是 ${TRANSPORTS.join(' / ')}，已回落到 ${DEFAULT_CONFIG.transport}`)
    config.transport = DEFAULT_CONFIG.transport
  }
  config.toolBridgeEnabled = asBoolean(input.toolBridgeEnabled, DEFAULT_CONFIG.toolBridgeEnabled)
  config.toolWhitelist = asStringList(input.toolWhitelist) ?? [...DEFAULT_CONFIG.toolWhitelist]
  config.mcpServerArgs = Array.isArray(input.mcpServerArgs)
    ? input.mcpServerArgs.filter(item => typeof item === 'string')
    : [...DEFAULT_CONFIG.mcpServerArgs]

  return config
}