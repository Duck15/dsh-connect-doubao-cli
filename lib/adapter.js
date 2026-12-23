/**
 * DSH LLM 适配器：把 DSH 的模型请求转成一次豆包 CLI 非交互任务。
 *
 * 实现的是 `@deepseek-ai/dsh-llm` 的 LlmAdapter 鸭子类型接口（零依赖，不 import
 * 宿主包）。核心能力：
 * - listModels / resolveModel：模型目录与推理强度来自 `doubao model list --json`；
 * - stream：把消息压平成提示词交给 CLI 或直连接口，文本/思考增量转成 StreamChunk；
 * - 直连模式：普通对话直调豆包大模型接口；若 DSH 请求带 `tools`，走 ACP Task 原生工具桥接
 *   （`toolBridgeEnabled=false` 时回退提示词 `<dsh_tool_call>` 标签协议），把模型的原生
 *   函数工具调用转成 DSH 原生 `tool-call` 块，由 DSH 审批并执行工具。
 *
 * 代理模式限制：CLI 是自带工具循环的 Agent，不暴露裸模型接口，所以适配器只产出文本块，
 * 不会产生 tool-call 块——DSH 侧的工具不会被调用；需要读写文件/执行命令时由
 * 豆包 CLI 自己的工具完成（受 permissionMode 控制）。
 *
 * @module dsh-connect-doubao-cli/adapter
 */

import { randomUUID } from 'node:crypto'
import { EFFORT_LABELS } from './cli.js'

/**
 * 引导豆包把步骤间的思考/打算说出来。CLI 的 stream-json 不会透出隐藏思维链，
 * 模型不主动写过程说明时用户就什么都看不到；追加在提示词末尾，让每轮都生效。
 */
export const THINKING_NARRATION_GUIDE = '\n\n[过程说明要求]\n无论直接回答还是准备调用工具，都先用一段以「💭」开头的自然语言向用户说明你此刻的思考和下一步打算，再另起一段输出正式回答或发起工具调用。以「💭」开头的这一段会显示在思考块中，不要写进正式回答；保持简洁自然。'

/** 按配置给提示词追加过程说明要求。 */
function withThinkingNarration(prompt, enabled) {
  if (!enabled || typeof prompt !== 'string' || prompt.trim() === '') return prompt
  return `${prompt}${THINKING_NARRATION_GUIDE}`
}

/** 粗略估算 token 数：CJK/全角字符按 1 token，其余按 4 字符 1 token。 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text === '') return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0x2e80) cjk += 1
    else other += 1
  }
  return Math.max(1, cjk + Math.ceil(other / 4))
}

/** 把过长的过程文本截断，避免工具结果把流式内容撑得太大。 */
function truncateText(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  return `${text.slice(0, max)}…（已截断，共 ${text.length} 字符）`
}

/** 判断字符串是否像文件路径（绝对路径、~/、Windows 盘符或 ./ ../ 相对路径）。 */
function isFilePathValue(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 1000 || /[\r\n\u0000]/.test(trimmed)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false
  return /^(?:[\\/]|~[\\/]|[a-zA-Z]:[\\/]|\.{1,2}[\\/])/.test(trimmed)
}

/** 转义 Markdown 链接文字里的特殊字符，避免路径被当成强调/链接语法。 */
function escapeMarkdownLabel(text) {
  return String(text).replace(/([\\`*_{}\[\]()#+!|~<>])/g, '\\$1')
}

/**
 * 把本地文件路径转成 DSH 可点击的 Markdown 文件链接。
 * DSH 的 Markdown 渲染器会把本地路径链接（settled 后）变成可点的文件按钮并调用 openFile。
 */
function formatFileLink(path) {
  const dest = encodeURI(path)
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
  return `[${escapeMarkdownLabel(path)}](<${dest}>)`
}

/** 行内代码；内容里有反引号时自动加长围栏。 */
function inlineCode(text) {
  const value = String(text)
  const runs = value.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(longest + 1)
  const pad = value.startsWith('`') || value.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${value}${pad}${fence}`
}

/** 围栏代码块；内容里有反引号时自动加长围栏，保证换行与缩进不被 Markdown 吞掉。 */
function fencedBlock(text, lang = 'text') {
  const value = String(text)
  const runs = value.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const body = value.endsWith('\n') ? value : `${value}\n`
  return `${fence}${lang}\n${body}${fence}`
}

function safeStringify(value) {
  try { return JSON.stringify(value) ?? '' } catch { return String(value) }
}

/** 这些参数名在文件类工具里约定是路径，即使写成相对路径也适配成文件链接。 */
const FILE_PARAM_KEYS = new Set([
  'file_path', 'filePath', 'filepath', 'path', 'file', 'files', 'target_file', 'absolute_path', 'notebook_path',
])

/**
 * 把工具参数渲染成 Markdown 列表：
 * 文件路径 → 可点击的文件链接；短字符串/数字 → 行内代码；长文本或嵌套对象 → 围栏代码块。
 * DSH 的思考正文按 GFM 渲染，单换行会折叠成空格，所以必须用 Markdown 结构而不是空格缩进。
 */
function formatToolParams(input) {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') {
    const value = input.trim()
    if (value === '') return ''
    return isFilePathValue(value) ? `- ${formatFileLink(value)}` : inlineCode(truncateText(value, 1200))
  }
  if (typeof input !== 'object') return inlineCode(truncateText(String(input), 1200))
  let entries
  try {
    entries = Object.entries(input)
  } catch {
    return inlineCode(truncateText(String(input), 1200))
  }
  const parts = []
  for (const [key, value] of entries) {
    if (value === undefined) continue
    const label = inlineCode(key)
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed === '') {
        parts.push(`- ${label}: （空）`)
      } else if (isFilePathValue(trimmed)
        || (FILE_PARAM_KEYS.has(key) && !/[\r\n]/.test(trimmed) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed))) {
        parts.push(`- ${label}: ${formatFileLink(trimmed)}`)
      } else if (!trimmed.includes('\n') && trimmed.length <= 200) {
        parts.push(`- ${label}: ${inlineCode(truncateText(trimmed, 800))}`)
      } else {
        parts.push(`- ${label}:`, fencedBlock(truncateText(value.replace(/\s+$/, ''), 2000), 'text'))
      }
    } else if (value !== null && typeof value === 'object') {
      const json = safeStringify(value)
      if (json.length <= 160 && !json.includes('\n')) {
        parts.push(`- ${label}: ${inlineCode(json)}`)
      } else {
        let pretty = json
        try { pretty = JSON.stringify(value, null, 2) } catch { /* 保持单行 */ }
        parts.push(`- ${label}:`, fencedBlock(truncateText(pretty, 2000), 'json'))
      }
    } else {
      parts.push(`- ${label}: ${inlineCode(String(value))}`)
    }
  }
  return parts.join('\n')
}

/** 格式化工具输出：纯路径清单适配成文件链接列表，其余用围栏代码块保留换行缩进。 */
function formatResultBody(text) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (trimmed === '') return '（无输出）'
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  if (lines.length > 0 && lines.length <= 50 && lines.every(line => isFilePathValue(line))) {
    return lines.map(line => `- ${formatFileLink(line)}`).join('\n')
  }
  return fencedBlock(truncateText(trimmed, 2000), 'text')
}

/**
 * 把豆包 CLI 执行途中的事件（工具调用、工具结果、思考、进度）格式化成
 * 一段 Markdown「工具卡片」，在 DSH 里以 reasoning 块展示。
 *
 * 工具由 CLI/桥接层真实执行（不产生 DSH 原生 tool-call 块，避免二次执行），
 * 因此这里把调用与结果渲染成 GFM 友好的分段卡片（加粗标题 + 列表 + 代码块），
 * 并把文件路径适配成 DSH 可点击的本地文件链接。
 *
 * @param {{ kind: string, [key: string]: any }} activity - CLI 上报的过程事件。
 * @returns {string}
 */
/** 取工具参数里最有代表性的目标（路径/命令/查询等），用于生成可读摘要。 */
const DEFAULT_TARGET_KEYS = ['file_path', 'filePath', 'target_file', 'notebook_path', 'path', 'file', 'url', 'query', 'pattern', 'command']
const SEARCH_TARGET_KEYS = ['pattern', 'glob', 'query', 'file_path', 'path', 'file', 'command']
function pickToolTarget(input, keys = DEFAULT_TARGET_KEYS) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return ''
  for (const key of keys) {
    const value = input[key]
    if (typeof value !== 'string') continue
    const first = value.trim().split(/\r?\n/)[0].trim()
    if (first === '') continue
    return first.length > 80 ? `${first.slice(0, 80)}…` : first
  }
  return ''
}

/** 把工具调用翻译成可读动作摘要：Read → 「读取 xxx」，Edit → 「编辑 xxx」，Bash → 「执行 xxx」。 */
function describeToolCall(name, input) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]/g, '')
  const isSearchTool = ['glob', 'find', 'findfiles', 'grep', 'search', 'searchfiles', 'ripgrep'].includes(base)
  const target = pickToolTarget(input, isSearchTool ? SEARCH_TARGET_KEYS : DEFAULT_TARGET_KEYS)
  const withTarget = (label) => (target === '' ? label : `${label} ${target}`)
  switch (base) {
    case 'read': case 'readfile': case 'view': case 'viewfile':
      return withTarget('读取')
    case 'write': case 'writefile': case 'createfile':
      return withTarget('写入')
    case 'edit': case 'editfile': case 'multiedit': case 'strreplace': case 'replace': case 'replacefile': case 'notebookedit':
      return withTarget('编辑')
    case 'bash': case 'shell': case 'exec': case 'runcommand': case 'terminal':
      return target === '' ? '执行命令' : `执行 ${target}`
    case 'glob': case 'find': case 'findfiles':
      return withTarget('查找文件')
    case 'grep': case 'search': case 'searchfiles': case 'ripgrep':
      return withTarget('搜索')
    case 'ls': case 'list': case 'listdir': case 'listfiles':
      return withTarget('查看目录')
    case 'webfetch': case 'fetch':
      return withTarget('获取网页')
    case 'websearch': case 'googlesearch':
      return withTarget('搜索网页')
    case 'todowrite': case 'todoadd':
      return '更新待办'
    case 'task': case 'agent': case 'subagent':
      return '调用子任务'
    default:
      return withTarget(name === '工具' ? '调用工具' : `调用 ${name}`)
  }
}

export function formatActivity(activity) {
  if (activity === null || typeof activity !== 'object') return ''
  switch (activity.kind) {
    case 'tool-call': {
      const name = typeof activity.name === 'string' && activity.name !== '' ? activity.name : '工具'
      // DSH 的折叠行标题取块正文第一行。优先用工具自带的 description；没有时
      // 按工具名和关键参数生成可读动作摘要（如「读取 /tmp/a.txt」「编辑 src/index.js」）。
      const rawInput = activity.input
      const rawDescription = rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
        && typeof rawInput.description === 'string'
        ? rawInput.description.trim().split(/\r?\n/)[0].trim()
        : ''
      const description = rawDescription.length > 120 ? `${rawDescription.slice(0, 120)}…` : rawDescription
      let input = rawInput
      if (description !== '') {
        const rest = { ...rawInput }
        delete rest.description
        input = rest
      }
      const params = formatToolParams(input)
      const title = description !== '' ? description : describeToolCall(name, rawInput)
      const header = `**${title}**`
      return params === '' ? header : `${header}\n${params}`
    }
    case 'tool-result': {
      const name = typeof activity.name === 'string' && activity.name !== '' ? activity.name : '工具'
      const status = activity.isError === true ? '失败' : '成功'
      const raw = typeof activity.text === 'string' ? activity.text : ''
      return `**📎 ${name} 返回 · ${status}**\n${formatResultBody(raw)}`
    }
    case 'progress': {
      const text = typeof activity.text === 'string' ? activity.text.trim() : ''
      return text === '' ? '' : `⏳ ${text}`
    }
    case 'reasoning': {
      const text = typeof activity.text === 'string' ? activity.text : ''
      return text.trim() === '' ? '' : text
    }
    case 'tool-activity': {
      // ACP 通道的 tool_call/tool_call_update：作为过程块展示，不触发 DSH 引擎二次执行。
      const isCall = activity.phase === 'call'
      const phase = isCall ? '调用工具' : '工具更新'
      const icon = isCall ? '🛠' : '🔄'
      const title = typeof activity.title === 'string' && activity.title !== '' ? activity.title : '工具'
      const status = typeof activity.status === 'string' && activity.status !== '' ? ` · ${activity.status}` : ''
      const header = `**${icon} ${phase} · ${title}**${status}`
      const raw = typeof activity.text === 'string' ? activity.text : ''
      return raw.trim() === '' ? header : `${header}\n${formatResultBody(raw)}`
    }
    default:
      return ''
  }
}

/**
 * 把一个内容块转成提示词文本。
 * @param {Record<string, any>} block - DSH 内容块。
 * @returns {string}
 */
function blockToText(block) {
  if (block === null || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : ''
    case 'reasoning':
      return '' // 历史思考不重复喂给下一轮
    case 'image': {
      const name = block.attachment?.name
      return `[图片${typeof name === 'string' && name !== '' ? `：${name}` : ''}]`
    }
    case 'file': {
      const name = block.attachment?.name
      return `[文件${typeof name === 'string' && name !== '' ? `：${name}` : ''}]`
    }
    case 'tool-call':
      return `[工具调用 ${block.name ?? ''}(${block.arguments ?? ''})]`
    default:
      return ''
  }
}

/**
 * 提取一条消息的可读文本。
 * @param {Record<string, any>} message - DSH 消息或用户输入。
 * @returns {string}
 */
function messageToText(message) {
  if (message === null || typeof message !== 'object') return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  const pieces = []
  for (const block of message.content) {
    const text = blockToText(block)
    if (text !== '') pieces.push(text)
  }
  return pieces.join('\n')
}

const ROLE_LABELS = Object.freeze({
  system: '系统',
  developer: '开发者',
  user: '用户',
  assistant: '助手',
  tool: '工具结果',
})

/** 压平后的提示词超过该字符数时，自动压缩较早的工具结果，降低每轮重复发送的 token（减少触发限流）。 */
const COMPACT_PROMPT_TRIGGER_CHARS = 120000
/** 较早的工具结果保留的字符数（头 75% + 尾 25%），最近几条仍完整保留。 */
const COMPACT_TOOL_RESULT_CHARS = 800
/** 最近几条工具结果保持完整，确保模型正在处理的文件/命令输出不丢。 */
const COMPACT_KEEP_RECENT_TOOLS = 3

function compactOldToolResults(parts) {
  const toolCount = parts.filter(part => part.role === 'tool').length
  if (toolCount <= COMPACT_KEEP_RECENT_TOOLS) return
  let toolIndex = 0
  for (const part of parts) {
    if (part.role !== 'tool') continue
    toolIndex += 1
    if (toolIndex > toolCount - COMPACT_KEEP_RECENT_TOOLS) continue
    if (part.text.length <= COMPACT_TOOL_RESULT_CHARS) continue
    const headLen = Math.floor(COMPACT_TOOL_RESULT_CHARS * 0.75)
    const tailLen = COMPACT_TOOL_RESULT_CHARS - headLen
    const omitted = part.text.length - headLen - tailLen
    const marker = `\n…（较早的工具结果已省略 ${omitted} 字符，需要时请重新调用工具读取）…\n`
    part.text = `${part.text.slice(0, headLen)}${marker}${part.text.slice(-tailLen)}`
  }
}

/**
 * 把完整的 DSH 消息列表压平成一段提示词。
 *
 * 超长时保留尾部最新内容（带一行省略说明），避免撑爆 CLI 输入上限。
 *
 * @param {readonly Record<string, any>[]} messages - DSH 消息列表。
 * @param {{ system?: string, maxChars: number }} options - 选项。
 * @returns {string}
 */
export function flattenMessages(messages, { system, maxChars }) {
  const list = Array.isArray(messages) ? messages : []
  /** 记录 tool-call id → 工具名，给后续工具结果消息补上可读名称。 */
  const toolNames = new Map()
  for (const message of list) {
    if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string' && block.name !== '') {
        toolNames.set(block.id, block.name)
      }
    }
  }
  /** @type {Array<{ label: string, text: string, role: string }>} */
  const parts = []
  if (typeof system === 'string' && system.trim() !== '') {
    parts.push({ label: '系统', text: system, role: 'system' })
  }
  for (const message of list) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (role === 'developer') continue // 工具声明增删对模型无意义
    const text = messageToText(message).trim()
    if (text === '') continue
    let label = ROLE_LABELS[role] ?? role
    if (role === 'tool') {
      const callId = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : (typeof message.source?.callId === 'string' ? message.source.callId : '')
      const toolName = callId !== '' ? toolNames.get(callId) : undefined
      const failure = message.isError === true ? (toolName ? '，失败' : '失败') : ''
      label = toolName ? `工具结果（${toolName}${failure}）` : `工具结果${failure === '' ? '' : `（${failure.replace(/^，/, '')}）`}`
    }
    parts.push({ label, text, role })
  }
  if (parts.length === 0) return ''

  const render = (part) => `[${part.label}]\n${part.text}`
  let full = parts.map(render).join('\n\n')
  if (full.length > COMPACT_PROMPT_TRIGGER_CHARS) compactOldToolResults(parts)
  full = parts.map(render).join('\n\n')
  if (full.length <= maxChars) return full

  const OMIT_NOTE = '[早期对话已省略]\n\n'
  const budget = Math.max(1000, maxChars - OMIT_NOTE.length)
  const kept = []
  let size = 0
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const rendered = render(parts[index])
    if (kept.length > 0 && size + rendered.length + 2 > budget) break
    // 单条消息自身就超限：保留尾部
    const slice = rendered.length > budget ? rendered.slice(-budget) : rendered
    kept.unshift(slice)
    size += slice.length + 2
  }
  return OMIT_NOTE + kept.join('\n\n')
}

/** 直连模式下用于模拟原生工具调用的标签。 */
export const DIRECT_TOOL_OPEN_TAG = '<dsh_tool_call>'
export const DIRECT_TOOL_CLOSE_TAG = '</dsh_tool_call>'
const DIRECT_TOOL_TAG_LIMIT = 200000

/** 归一化 DSH 工具声明（过滤无效项与重名）。 */
function normalizeDirectTools(tools) {
  if (!Array.isArray(tools)) return []
  const result = []
  const seen = new Set()
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    const name = typeof tool.name === 'string' ? tool.name.trim() : ''
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    result.push({
      name,
      description: typeof tool.description === 'string' ? truncateText(tool.description, 4000) : '',
      parameters: tool.parameters !== null && typeof tool.parameters === 'object' && !Array.isArray(tool.parameters)
        ? tool.parameters
        : { type: 'object', properties: {} },
    })
  }
  return result
}

/**
 * 生成直连模式的 DSH 工具调用协议说明。豆包网页模型本身只能输出文本，
 * 这里把 DSH 工具清单序列化进提示词，并约定标签块格式供适配器转成原生 tool-call。
 * @param {readonly Record<string, any>[]} tools
 * @returns {string}
 */
export function buildDirectToolInstructions(tools) {
  const normalized = normalizeDirectTools(tools)
  if (normalized.length === 0) return ''
  return [
    '[DSH 可用工具清单]',
    '可用工具（JSON Schema）：',
    JSON.stringify(normalized),
    '',
    '[DSH 工具调用协议]',
    'DSH 宿主向你提供了上述工具（JSON Schema）。需要读写文件、搜索、执行命令或调用这些工具时，必须实际输出下面的标签块，不要只描述打算，也不要用代码块模拟调用结果或声称已经执行。',
    `调用工具时，在正式回复正文中输出如下格式的标签块（一次可输出一个或多个）：${DIRECT_TOOL_OPEN_TAG}{"name":"工具名","arguments":{...}}${DIRECT_TOOL_CLOSE_TAG}`,
    `多个调用请分别写成完整的标签块，每个标签都必须带 ${DIRECT_TOOL_CLOSE_TAG} 闭合；也可以在一个标签内输出 JSON 数组。`,
    '要求：name 必须严格使用工具清单中的名字；arguments 必须是符合该工具 parameters 的 JSON 对象；标签内不要写 Markdown 代码围栏或额外说明；发出工具调用标签后立即结束本轮，不要编造工具结果，等待宿主执行并把结果作为下一轮「工具结果」消息返回。不需要调用工具时正常回答，不要输出该标签。',
    '必须立即调用：如果需要读取文件、搜索或执行命令，就在本轮回复里直接输出标签块；禁止只回复“好的/正在读取/请稍等/我会根据文档操作/需要我读取吗”之类的话而不带标签块。',
    '禁止用 `read(...)`、`tool(...)` 等纯文本或 Markdown 代码块假装调用；只有上述 `<dsh_tool_call>` 标签块会被宿主识别并执行。',
    '重要：只有上述 DSH 工具可用。禁止调用豆包内置的联网搜索、云盘、云电脑、内置 Bash/文件操作等任何服务端工具，也不要假设自己运行在 Linux 沙箱中；用户本机（当前工作目录、磁盘路径）的读写和命令执行必须且只能通过上述 DSH 工具完成。',
    '工具调用标签必须写在正式回复的正文里，不要写进思考过程（thinking）中；不要在思考里模拟工具调用或编造工具结果。',
    '历史中若已经出现某次调用的「工具结果」消息，必须直接基于该结果继续回答用户，不要重复发起相同调用；只有确实缺少新的信息时才再次调用工具。',
    '',
    '[立即执行：强制要求]',
    '如果本轮需要读取/写入文件、搜索、执行命令或调用工具，不要只回复“好的 / 正在读取 / 请稍等 / 我会根据文档操作 / 需要我读取吗”之类的话，也不要只描述步骤；现在就必须在回复正文中直接输出如下格式的标签块（把工具名和参数替换为实际值）：',
    '<dsh_tool_call>{"name":"read","arguments":{"file_path":"实际文件路径"}}</dsh_tool_call>',
    '发出工具调用标签后立即结束本轮，等待宿主执行并返回「工具结果」。',
  ].join('\n')
}

/**
 * 原生工具桥接模式的提示词：工具已通过 Task/Agent 原生 localConnectors（MCP）注入，
 * 这里只负责约束模型直接走原生函数调用，禁止退回到内置工具或旧的文本标签协议。
 * @param {readonly Record<string, any>[]} tools
 * @returns {string}
 */
export function buildNativeBridgeInstructions(tools) {
  const normalized = normalizeDirectTools(tools)
  if (normalized.length === 0) return ''
  const names = normalized.map(tool => tool.name).join('、')
  return [
    '[DSH 工具说明]',
    `本会话由 DSH 宿主托管。DSH 提供的工具已通过 MCP 服务器 dsh-tools 以原生函数工具形式注入（共 ${normalized.length} 个：${names}；在工具列表中名称形如 mcp__acp_*__<工具名>，例如 mcp__acp_*__bash、mcp__acp_*__pwsh、mcp__acp_*__read、mcp__acp_*__glob）。`,
    '必须严格遵守以下工作方式：',
    '1. 需要执行任何文件读写、搜索、终端命令或其他操作时，只调用名称以 mcp__acp_ 开头的 dsh-tools 函数工具，由 DSH 宿主审批并执行；第一步就直接调用或搜索这些工具，不要先用内置工具试错。',
    '2. 豆包内置的 Shell/Bash/终端、文件查找/读取/写入、联网搜索、云盘、云电脑等内置工具在本会话中已被禁用：调用它们不会生效，也不会被 DSH 记录，属于违规操作。',
    '3. 如果当前工具列表里没有直接看到 mcp__acp_ 工具，请先调用「搜索相关工具」查找（搜索关键词如 dsh-tools 或所需工具名），再从搜索结果中选择名称以 mcp__acp_ 开头的函数；绝对不要退回使用内置终端/文件工具。',
    '4. 直接发起原生函数调用即可；不要输出 <dsh_tool_call> 之类的文本标签或代码块来“模拟”调用。一次可以并行发起多个工具调用；发起调用后立即结束当前回复，不要编造工具结果，等待宿主返回「工具结果」后再基于结果继续推理。',
    '不需要调用工具时正常回答即可。',
  ].join('\n')
}

function stripJsonFence(text) {
  let value = String(text ?? '').trim()
  if (!value.startsWith('```')) return value
  value = value.replace(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, '')
  value = value.replace(/\r?\n?[ \t]*```$/, '')
  return value.trim()
}

function normalizeToolArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '') return {}
    try {
      const parsed = JSON.parse(text)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw
  return undefined
}

/**
 * 从混合文本中扫描并解析所有括号配平的 JSON 值（忽略字符串内的括号与转义）。
 * 用于容错：多个标签缺少闭合、多个 JSON 对象直接粘连、JSON 前后夹杂说明文字。
 * @param {string} text
 * @returns {any[]}
 */
function extractJsonValues(text) {
  const values = []
  const length = text.length
  let i = 0
  while (i < length) {
    const ch = text[i]
    if (ch !== '{' && ch !== '[') {
      i += 1
      continue
    }
    const start = i
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let j = i; j < length; j += 1) {
      const c = text[j]
      if (inString) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') inString = true
      else if (c === '{' || c === '[') depth += 1
      else if (c === '}' || c === ']') {
        depth -= 1
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end === -1) {
      i = start + 1
      continue
    }
    const raw = text.slice(start, end + 1)
    try {
      values.push(JSON.parse(raw))
      i = end + 1
    } catch {
      i = start + 1
    }
  }
  return values
}

/**
 * 解析模型在 `<dsh_tool_call>` 标签里输出的工具调用 JSON。
 * 兼容单个对象、对象数组、`{ tool_calls: [...] }`、NDJSON 多行对象、
 * 多个 JSON 对象粘连（缺少闭合/分隔）以及前后带说明文字的写法；
 * 工具名不在声明清单里或参数不是 JSON 对象时忽略。
 *
 * @param {string} content - 标签内部文本（可带 ```json 围栏）。
 * @param {readonly Record<string, any>[]} [tools] - 当前声明的 DSH 工具。
 * @returns {Array<{ name: string, arguments: string }>}
 */
export function parseDirectToolCalls(content, tools) {
  const text = stripJsonFence(content)
  if (text === '') return []
  const parsedValues = []
  let parsedWhole = false
  try {
    parsedValues.push(JSON.parse(text))
    parsedWhole = true
  } catch {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (lines.length > 1) {
      try {
        parsedValues.push(...lines.map(line => JSON.parse(line)))
        parsedWhole = true
      } catch { /* 继续走通用扫描 */ }
    }
    if (!parsedWhole) parsedValues.push(...extractJsonValues(text))
  }

  const rawItems = []
  for (const parsed of parsedValues) {
    if (Array.isArray(parsed)) rawItems.push(...parsed)
    else if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.tool_calls)) rawItems.push(...parsed.tool_calls)
    else if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.calls)) rawItems.push(...parsed.calls)
    else rawItems.push(parsed)
  }

  const allowed = new Set(normalizeDirectTools(tools).map(tool => tool.name))
  const result = []
  for (const raw of rawItems) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rawName = raw.name ?? raw.tool ?? raw.tool_name ?? raw.function?.name
    const name = typeof rawName === 'string' ? rawName.trim() : ''
    if (name === '' || (allowed.size > 0 && !allowed.has(name))) continue
    const rawArguments = raw.arguments ?? raw.args ?? raw.input ?? raw.parameters ?? raw.function?.arguments
    const args = normalizeToolArguments(rawArguments)
    if (args === undefined) continue
    result.push({ name, arguments: JSON.stringify(args) })
  }
  return result
}

/**
 * 流式过滤器：把模型正文里的 `<dsh_tool_call>…</dsh_tool_call>` 标签截出来，
 * 解析成工具调用回调；其余文本继续实时交给 onText。开标签被切在两个 chunk 之间时
 * 会自动暂存可能的前缀，避免把半个标签先露给用户。
 *
 * @param {{
 *   tools?: readonly Record<string, any>[],
 *   onText?: (text: string) => void,
 *   onToolCall?: (call: { name: string, arguments: string }) => void,
 * }} [options]
 */
export function createDirectToolStream({ tools = [], onText = () => {}, onToolCall = () => {} } = {}) {
  const toolList = normalizeDirectTools(tools)
  let buffer = ''
  let inTag = false

  const emitParsedOrRaw = (rawContent, withClosing) => {
    const calls = parseDirectToolCalls(rawContent, toolList)
    if (calls.length === 0) {
      onText(`${DIRECT_TOOL_OPEN_TAG}${rawContent}${withClosing ? DIRECT_TOOL_CLOSE_TAG : ''}`)
      return
    }
    for (const call of calls) onToolCall(call)
  }

  const scan = () => {
    for (;;) {
      if (!inTag) {
        const openIndex = buffer.indexOf(DIRECT_TOOL_OPEN_TAG)
        if (openIndex !== -1) {
          if (openIndex > 0) onText(buffer.slice(0, openIndex))
          buffer = buffer.slice(openIndex + DIRECT_TOOL_OPEN_TAG.length)
          inTag = true
          continue
        }
        let hold = 0
        const maxHold = Math.min(buffer.length, DIRECT_TOOL_OPEN_TAG.length - 1)
        for (let length = maxHold; length > 0; length -= 1) {
          if (buffer.endsWith(DIRECT_TOOL_OPEN_TAG.slice(0, length))) {
            hold = length
            break
          }
        }
        if (hold > 0) {
          if (buffer.length > hold) onText(buffer.slice(0, buffer.length - hold))
          buffer = buffer.slice(buffer.length - hold)
        } else if (buffer !== '') {
          onText(buffer)
          buffer = ''
        }
        return
      }
      const closeIndex = buffer.indexOf(DIRECT_TOOL_CLOSE_TAG)
      // 容错：模型连续输出多个开标签却漏写闭合标签时，遇到下一个开标签就把前面的内容当作一次调用解析。
      const nextOpenIndex = buffer.indexOf(DIRECT_TOOL_OPEN_TAG)
      if (nextOpenIndex !== -1 && (closeIndex === -1 || nextOpenIndex < closeIndex)) {
        const rawContent = buffer.slice(0, nextOpenIndex)
        buffer = buffer.slice(nextOpenIndex + DIRECT_TOOL_OPEN_TAG.length)
        emitParsedOrRaw(rawContent, false)
        continue
      }
      if (closeIndex === -1) {
        if (buffer.length > DIRECT_TOOL_TAG_LIMIT) {
          const overflow = buffer
          buffer = ''
          inTag = false
          onText(`${DIRECT_TOOL_OPEN_TAG}${overflow}`)
        }
        return
      }
      const rawContent = buffer.slice(0, closeIndex)
      buffer = buffer.slice(closeIndex + DIRECT_TOOL_CLOSE_TAG.length)
      inTag = false
      emitParsedOrRaw(rawContent, true)
    }
  }

  return {
    push(delta) {
      if (typeof delta !== 'string' || delta === '') return
      buffer += delta
      scan()
    },
    flush() {
      if (inTag) {
        const rawContent = buffer
        buffer = ''
        inTag = false
        emitParsedOrRaw(rawContent, false)
        return
      }
      if (buffer !== '') {
        const rest = buffer
        buffer = ''
        onText(rest)
      }
    },
  }
}

/**
 * 创建适配器。
 * @param {{
 *   getConfig: () => import('./config.js').DEFAULT_CONFIG,
 *   getModels: () => Array<{ id: string, name: string, efforts: string[], defaultEffort?: string, isDefault?: boolean }>,
 *   findModel: (modelId: string) => ({ id: string, name: string, efforts: string[], defaultEffort?: string } | undefined),
 *   ensureModels: (force?: boolean) => Promise<void>,
 *   getStatus: () => { message?: string },
 *   client: { runTask: Function },
 *   acpRunner?: { runTask: Function },
 *   directRunner?: { runTask: Function },
 *   nativeToolRunner?: { runTask: Function, dispose?: Function },
 *   getDisplayName: () => string,
 *   warn?: (message: string) => void,
 * }} deps - 依赖。
 */
export function createDoubaoCliAdapter(deps) {
  const { getConfig, getModels, findModel, ensureModels, getStatus, client, getDisplayName } = deps
  const acpRunner = deps.acpRunner
  const directRunner = deps.directRunner
  const nativeToolRunner = deps.nativeToolRunner
  const warn = deps.warn ?? (() => {})

  async function resolveModel(provider, modelId) {
    const config = getConfig()
    const entry = findModel(modelId)
    /** @type {Record<string, any>} */
    const resolved = {
      provider,
      id: modelId,
      name: entry?.name ?? modelId,
      inputModalities: ['text'],
      context: { contextWindow: config.defaultContextWindow },
      defaultMaxTokens: config.defaultMaxTokens,
    }
    const efforts = Array.isArray(entry?.efforts) ? entry.efforts : []
    if (efforts.length > 0) {
      resolved.reasoning = {
        efforts: efforts.map(level => ({ id: level, name: EFFORT_LABELS[level] ?? level })),
      }
      if (typeof entry?.defaultEffort === 'string' && efforts.includes(entry.defaultEffort)) {
        resolved.reasoning.defaultEffort = entry.defaultEffort
      }
    }
    return resolved
  }

  /**
   * 一次模型调用。
   * @param {import('@deepseek-ai/dsh-llm').GenerateOptions} options - DSH 请求。
   * @returns {AsyncGenerator<Record<string, any>>}
   */
  async function* stream(options) {
    const config = getConfig()
    if (!config.enableProvider) {
      throw new Error('豆包 CLI 供应商已停用（enableProvider=false）。可在 DSH 设置 → 豆包 CLI 中重新开启。')
    }
    const directMode = config.mode === 'direct' && directRunner !== undefined
    const directTools = directMode ? normalizeDirectTools(options.tools) : []
    // 直连模式的原生工具调用：通过常驻 ACP Task 宿主托管 localConnectors，
    // 把 MCP tools/call 挂起并桥接为 DSH 原生 tool-call（不再依赖提示词标签）。
    const nativeToolMode = directMode && directTools.length > 0
      && nativeToolRunner !== undefined && config.toolBridgeEnabled !== false
    const runnerLabel = directMode ? '豆包直连' : '豆包 CLI'
    let entry = findModel(options.model)
    if (entry === undefined) {
      await ensureModels(true).catch(() => {})
      entry = findModel(options.model)
    }
    if (entry === undefined) {
      const status = getStatus()
      const noModelMessage = directMode
        ? (status?.direct?.message || status?.lastError || '请先在 DSH 设置 →「豆包 CLI」→「直连登录」扫码登录，或切换到代理模式')
        : (status?.cli?.installed === false
          ? (status.lastError || status.cli.message || '请确认本机已安装并登录 doubao CLI')
          : (status?.lastError || getStatus().message || '请确认本机已安装并登录 doubao CLI'))
      const message = getModels().length === 0
        ? `${runnerLabel}没有可用模型：${noModelMessage}`
        : `未知的${runnerLabel}模型「${options.model}」。可用模型：${getModels().map(model => `${model.id}（${model.name}）`).join('、')}`
      throw new Error(message)
    }

    // 无状态调用：DSH 每轮都会给出完整对话历史，直接压平整段发给模型后端，
    // 不复用任何会话（没有 --resume / session/load / conversation_id，也就没有会话失效与历史回放问题）。
    // 直连无工具模式会透出真实思考块，不再用「💭」旁白引导；原生 ACP 工具桥接模式
    // 走的是豆包 CLI 的 Task 会话，不透出隐藏思维链，因此沿用「💭」过程旁白 + 工具活动卡片展示过程。
    // 注意：工具强制说明必须保留在提示词最末尾，避免模型忽略「只用 dsh-tools」而退回内置工具。
    const basePrompt = withThinkingNarration(flattenMessages(options.messages, {
      system: config.includeSystemPrompt ? options.system : undefined,
      maxChars: config.maxPromptChars,
    }), directMode && !nativeToolMode ? false : (config.thinkingNarration && config.thinkingTitlePassthrough !== true))
    const toolInstructions = nativeToolMode
      ? buildNativeBridgeInstructions(directTools)
      : (directMode && directTools.length > 0 ? buildDirectToolInstructions(directTools) : '')
    // 提示词开头再放一条简短硬约束（长系统提示词容易稀释末尾要求），与末尾完整说明呼应。
    const nativePreamble = nativeToolMode
      ? '[会话模式：DSH 原生工具托管]\n本会话所有文件、搜索、终端等操作必须调用 MCP 服务器 dsh-tools 提供的函数工具（名称以 mcp__acp_ 开头）；豆包内置终端/文件/联网工具一律禁用。具体工具清单与要求见末尾「DSH 工具说明」。'
      : ''
    const promptUsed = [nativePreamble, basePrompt, toolInstructions]
      .filter(part => typeof part === 'string' && part.trim() !== '')
      .join('\n\n') || '（空消息）'

    const channel = createChannel()
    const internalAbort = new AbortController()
    const signal = options.signal !== undefined
      ? AbortSignal.any([options.signal, internalAbort.signal])
      : internalAbort.signal

    let nextBlockIndex = 0
    const push = chunk => channel.push(chunk)

    // ---- 输出块状态（每轮独立，不跨轮共享） ----
    /** @type {{ index: number, text: string } | null} */
    let textBlock = null
    /**
     * 工具调用/结果/进度与文字思考以 reasoning 块流式展示，不进下一轮历史。
     * 每个工具调用（连同它的结果/更新）各自占一个思考块；连续的流式进度聚合
     * 成一个块。DSH 的块组装器按 index 隔离，多个 reasoning 块会被前端渲染成
     * 多行独立的「思考」折叠行。
     * @typedef {{ index: number, text: string, category: string, toolCallId: string }} ReasoningBlockState
     * @type {ReasoningBlockState[]}
     */
    const openReasoningBlocks = []
    /** @type {ReasoningBlockState | null} */
    let currentReasoningBlock = null
    /** @type {Map<string, ReasoningBlockState>} */
    const openToolBlocks = new Map()
    let emittedText = ''
    let emittedReasoning = ''
    let hasToolCalls = false

    const closeTextBlock = () => {
      if (textBlock === null) return
      push({ type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } })
      textBlock = null
    }
    const closeReasoningBlock = (block) => {
      if (!block) return
      push({ type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } })
      const pos = openReasoningBlocks.indexOf(block)
      if (pos !== -1) openReasoningBlocks.splice(pos, 1)
      if (block.toolCallId !== '' && openToolBlocks.get(block.toolCallId) === block) {
        openToolBlocks.delete(block.toolCallId)
      }
      if (currentReasoningBlock === block) currentReasoningBlock = null
    }
    const closeAllReasoningBlocks = () => {
      for (const block of [...openReasoningBlocks]) closeReasoningBlock(block)
    }
    const openReasoningBlock = (category, toolCallId) => {
      const index = nextBlockIndex++
      push({ type: 'block-start', index, blockType: 'reasoning' })
      const block = { index, text: '', category, toolCallId }
      openReasoningBlocks.push(block)
      if (toolCallId !== '') openToolBlocks.set(toolCallId, block)
      return block
    }
    const appendReasoningDelta = (block, delta) => {
      block.text += delta
      emittedReasoning += delta
      currentReasoningBlock = block
      push({ type: 'reasoning-delta', index: block.index, text: delta })
    }

    // ---- 文本流向：到达即判定，判完不改判 ----
    // decide：等开头的非空白字符，判断是否以「💭」开头；
    // thought：正在把「💭」开头的思考段实时写入 reasoning 块，遇空行切到正文；
    // answer：正文实时写入 text 块。
    let phase = 'decide'
    /** decide 阶段暂存的开头字符（只有前导空白或「💭」的半个代理对）。 */
    let lead = ''
    /** thought 阶段的原始文本（含「💭」标记），用于增量切分思考与正文。 */
    let thoughtRaw = ''
    /** 已写入流式思考块的字符数（不含「💭」标记）。 */
    let emittedThoughtLen = 0
    /** @type {ReasoningBlockState | null} */
    let thoughtBlock = null

    const writeText = (text) => {
      if (typeof text !== 'string' || text === '') return
      if (textBlock === null) {
        const index = nextBlockIndex++
        push({ type: 'block-start', index, blockType: 'text' })
        textBlock = { index, text: '' }
      }
      textBlock.text += text
      emittedText += text
      push({ type: 'text-delta', index: textBlock.index, text })
    }

    const writeThought = (text) => {
      if (text === '') return
      if (thoughtBlock === null) {
        thoughtBlock = openReasoningBlock('narration', '')
        emittedThoughtLen = 0
      }
      emittedThoughtLen += text.length
      appendReasoningDelta(thoughtBlock, text)
    }

    const closeThought = () => {
      if (thoughtBlock === null) return
      const block = thoughtBlock
      thoughtBlock = null
      closeReasoningBlock(block)
    }

    /** 处理 thought 阶段的新增文本：增量写入思考块，遇到空行就收尾并切到正文。 */
    const pumpThought = () => {
      const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
      const sep = /\r?\n[ \t]*\r?\n/.exec(afterMarker)
      const thoughtPart = (sep === null ? afterMarker : afterMarker.slice(0, sep.index)).replace(/\s+$/, '')
      if (thoughtPart.length > emittedThoughtLen) writeThought(thoughtPart.slice(emittedThoughtLen))
      if (sep === null) return
      closeThought()
      phase = 'answer'
      thoughtRaw = ''
      emittedThoughtLen = 0
      writeText(afterMarker.slice(sep.index + sep[0].length).replace(/^\s+/, ''))
    }

    /** 正文文本增量（transport：onText）。 */
    const handleText = (text) => {
      if (typeof text !== 'string' || text === '') return
      if (phase === 'answer') {
        writeText(text)
        return
      }
      if (phase === 'thought') {
        thoughtRaw += text
        pumpThought()
        return
      }
      lead += text
      const normalized = lead.replace(/^\s+/, '')
      if (normalized === '' || normalized === '\uD83D') return // 空白或「💭」代理对前半个
      if (normalized.startsWith('💭')) {
        phase = 'thought'
        thoughtRaw = lead
        lead = ''
        emittedThoughtLen = 0
        pumpThought()
        return
      }
      phase = 'answer'
      const out = lead
      lead = ''
      writeText(out)
    }

    /** 透传思考标题块：每个标题单独开一个 DSH reasoning 块，不与前后思考合并。 */
    const handleThoughtTitle = (title) => {
      if (typeof title !== 'string') return
      const clean = title.trim()
      if (clean === '') return
      if (phase === 'thought') {
        const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
        const part = afterMarker.replace(/\s+$/, '')
        if (part.length > emittedThoughtLen) writeThought(part.slice(emittedThoughtLen))
        closeThought()
        thoughtRaw = ''
        emittedThoughtLen = 0
      } else if (phase === 'answer') {
        closeTextBlock()
      }
      phase = 'decide'
      lead = ''
      for (const block of [...openReasoningBlocks]) {
        if (block.category === 'reasoning') closeReasoningBlock(block)
      }
      const target = openReasoningBlock('reasoning', '')
      appendReasoningDelta(target, clean)
      closeReasoningBlock(target)
    }

    /** 真实思考事件（stream-json thinking_delta / ACP agent_thought_chunk）。 */
    const handleThought = (text) => {
      if (typeof text !== 'string' || text === '') return
      if (phase === 'thought') {
        const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
        const part = afterMarker.replace(/\s+$/, '')
        if (part.length > emittedThoughtLen) writeThought(part.slice(emittedThoughtLen))
        closeThought()
        thoughtRaw = ''
        emittedThoughtLen = 0
      } else if (phase === 'answer') {
        closeTextBlock()
      }
      phase = 'decide'
      lead = ''
      const target = currentReasoningBlock?.category === 'reasoning'
        ? currentReasoningBlock
        : openReasoningBlock('reasoning', '')
      appendReasoningDelta(target, text)
    }

    /** 结构化过程活动（工具调用/结果/进度）。 */
    const emitActivity = (activity) => {
      if (activity === null || typeof activity !== 'object') return
      const text = formatActivity(activity)
      if (text === '') return
      if (phase === 'thought') {
        // 「💭」段没等到空行就来了过程活动：把剩余可见文本补进思考块并收尾。
        const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
        const part = afterMarker.replace(/\s+$/, '')
        if (part.length > emittedThoughtLen) writeThought(part.slice(emittedThoughtLen))
        closeThought()
        thoughtRaw = ''
        emittedThoughtLen = 0
      } else if (phase === 'answer') {
        closeTextBlock()
      }
      phase = 'decide'
      lead = ''

      /** @type {ReasoningBlockState} */
      let target
      if (activity.kind === 'tool-call') {
        // 每次工具调用另起一个思考块，与它后续的结果合成一行。
        const id = typeof activity.id === 'string' ? activity.id : ''
        target = openReasoningBlock('tool', id)
      } else if (activity.kind === 'tool-result') {
        const id = typeof activity.id === 'string' ? activity.id : ''
        target = (id !== '' && openToolBlocks.get(id))
          || (currentReasoningBlock?.category === 'tool' ? currentReasoningBlock : null)
          || openReasoningBlock('tool', id)
      } else if (activity.kind === 'tool-activity') {
        const id = typeof activity.toolCallId === 'string' ? activity.toolCallId : ''
        if (activity.phase === 'call') {
          target = openReasoningBlock('tool', id)
        } else {
          target = (id !== '' && openToolBlocks.get(id))
            || (currentReasoningBlock?.category === 'tool' ? currentReasoningBlock : null)
            || openReasoningBlock('tool', id)
        }
      } else if (currentReasoningBlock?.category === activity.kind) {
        // 连续的流式进度聚合成一个块。
        target = currentReasoningBlock
      } else {
        target = openReasoningBlock(String(activity.kind ?? 'activity'), '')
      }

      const delta = target.text === '' ? text : `\n${text}`
      appendReasoningDelta(target, delta)
    }

    const finalize = (reason, { allowEmptyTextBlock = true } = {}) => {
      if (phase === 'thought') {
        // 整轮结束仍没出现空行：按首个换行拆，第一行作思考，其余作正文。
        const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
        const nl = /\r?\n/.exec(afterMarker)
        const thoughtPart = (nl === null ? afterMarker : afterMarker.slice(0, nl.index)).replace(/\s+$/, '')
        if (thoughtPart.length > emittedThoughtLen) writeThought(thoughtPart.slice(emittedThoughtLen))
        closeThought()
        if (nl !== null) writeText(afterMarker.slice(nl.index + nl[0].length).replace(/^\s+/, ''))
      } else if (phase === 'decide' && lead.trim() !== '') {
        writeText(lead.trimStart())
      }
      phase = 'answer'
      lead = ''
      thoughtRaw = ''
      emittedThoughtLen = 0
      closeThought()
      closeAllReasoningBlocks()
      closeTextBlock()
      if (nextBlockIndex === 0 && allowEmptyTextBlock) {
        const index = nextBlockIndex++
        push({ type: 'block-start', index, blockType: 'text' })
        push({ type: 'block-end', index, block: { type: 'text', text: '' } })
      }
      const inputTokens = estimateTokens(promptUsed)
      const outputTokens = estimateTokens(emittedText + emittedReasoning)
      push({ type: 'usage', usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } })
      const finalReason = hasToolCalls && reason.kind === 'stop' ? { kind: 'tool-calls' } : reason
      push({ type: 'finish', reason: finalReason })
      channel.close()
    }

    // DSH 显式指定强度时用它的；否则回落到配置里的默认档位（仅当所选模型支持该档位）。
    const supportedEfforts = Array.isArray(entry.efforts) ? entry.efforts : []
    const requestedEffort = options.reasoningEffort !== undefined
      ? String(options.reasoningEffort)
      : (config.effort !== '' ? config.effort : undefined)
    const effort = requestedEffort !== undefined
      && (supportedEfforts.length === 0 || supportedEfforts.includes(requestedEffort))
      ? requestedEffort
      : undefined

    /** 把直连模型输出的工具调用标签转成 DSH 原生 tool-call 块。 */
    const emitNativeToolCall = (call) => {
      if (phase === 'thought') {
        const afterMarker = thoughtRaw.replace(/^\s*💭\s*/, '')
        const part = afterMarker.replace(/\s+$/, '')
        if (part.length > emittedThoughtLen) writeThought(part.slice(emittedThoughtLen))
        closeThought()
        thoughtRaw = ''
        emittedThoughtLen = 0
      } else if (phase === 'decide' && lead.trim() !== '') {
        writeText(lead.trimStart())
      }
      phase = 'decide'
      lead = ''
      thoughtRaw = ''
      emittedThoughtLen = 0
      closeThought()
      closeAllReasoningBlocks()
      closeTextBlock()
      const id = typeof call.id === 'string' && call.id !== '' ? call.id : `dsh_direct_${randomUUID()}`
      const index = nextBlockIndex++
      const args = typeof call.arguments === 'string' ? call.arguments : safeStringify(call.arguments ?? {})
      const block = { type: 'tool-call', id, name: call.name, arguments: args }
      push({ type: 'block-start', index, blockType: 'tool-call' })
      push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args })
      push({ type: 'block-end', index, block })
      hasToolCalls = true
    }

    const toolStream = directTools.length > 0 && !nativeToolMode
      ? createDirectToolStream({
        tools: directTools,
        onText: handleText,
        onToolCall: emitNativeToolCall,
      })
      : null
    const handleTextChunk = toolStream !== null
      ? (text) => toolStream.push(text)
      : handleText
    // 有些模型（如开启深度思考的 DeepSeek）会把 <dsh_tool_call> 写进思考块（block_type=10040），
    // 真实思考流同样要过标签过滤器：合法调用转为原生 tool-call，其余思考文本照常展示。
    const thoughtToolStream = directTools.length > 0 && !nativeToolMode
      ? createDirectToolStream({
        tools: directTools,
        onText: handleThought,
        onToolCall: emitNativeToolCall,
      })
      : null
    const handleThoughtChunk = thoughtToolStream !== null
      ? (text) => thoughtToolStream.push(text)
      : handleThought

    const runner = nativeToolMode
      ? nativeToolRunner
      : (directMode
        ? directRunner
        : (config.transport === 'acp' && acpRunner !== undefined ? acpRunner : client))
    void (async () => {
      try {
        const outcome = await runner.runTask({
          prompt: promptUsed,
          model: entry.id,
          modelEntry: entry,
          effort,
          signal,
          onText: handleTextChunk,
          onThought: handleThoughtChunk,
          onThoughtTitle: config.thinkingTitlePassthrough === true ? handleThoughtTitle : undefined,
          onActivity: emitActivity,
          messages: options.messages,
          // 仅本次请求 DSH 暴露给模型的工具子集（可能受当前模式/子代理限制），原生桥接按它暴露 MCP 工具。
          tools: nativeToolMode ? directTools : undefined,
          onToolCall: nativeToolMode ? emitNativeToolCall : undefined,
        })
        toolStream?.flush()
        thoughtToolStream?.flush()
        if (outcome.aborted || signal.aborted) {
          finalize(
            { kind: 'aborted', failure: { message: outcome.errors[0] || '调用已中止', code: 'ABORTED' } },
            { allowEmptyTextBlock: false },
          )
          return
        }
        if (!outcome.ok) {
          const message = outcome.errors.length > 0 ? outcome.errors.join('；') : `${runnerLabel}调用失败`
          const code = outcome.code || (directMode ? 'DOUBAO_DIRECT_ERROR' : 'DOUBAO_CLI_ERROR')
          warn(`${runnerLabel}调用失败：${message}`)
          finalize({ kind: 'error', failure: { message, code } }, { allowEmptyTextBlock: false })
          return
        }
        // 兜底：整轮没有任何增量事件时用 outcome.text（仍按同一套 💭 规则分流）。
        if (typeof outcome.text === 'string' && outcome.text !== ''
          && emittedText === '' && emittedReasoning === '' && !hasToolCalls) {
          handleTextChunk(outcome.text)
          toolStream?.flush()
        }
        finalize({ kind: 'stop' }, { allowEmptyTextBlock: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        finalize({ kind: 'error', failure: { message, code: directMode ? 'DOUBAO_DIRECT_ERROR' : 'DOUBAO_CLI_ERROR' } }, { allowEmptyTextBlock: false })
      }
    })()

    try {
      for await (const chunk of channel) yield chunk
    } finally {
      // 消费方提前结束迭代时也要杀掉子进程
      internalAbort.abort()
    }
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: getDisplayName() }
    },
    providerRetryPolicy() {
      return undefined
    },
    imageRequestPricing() {
      return undefined
    },
    imageRequestTarget(_provider, _model, image) {
      return {
        width: image.width,
        height: image.height,
        maxImageBytes: image.bytes,
        imageTargetBytes: image.bytes,
      }
    },
    async listModels(provider) {
      await ensureModels().catch(() => {})
      return getModels().map((entry) => ({
        provider,
        id: entry.id,
        name: entry.name,
        inputModalities: ['text'],
      }))
    },
    resolveModel,
    async prepareCall(provider, modelId, callSignal) {
      const model = await resolveModel(provider, modelId)
      if (callSignal?.aborted) {
        throw new Error('豆包 CLI 模型解析已取消')
      }
      return {
        model,
        stream: callOptions => stream(callOptions),
      }
    },
    stream,
  }
}

/**
 * 极简异步 channel：生产者 push，消费者 for-await。
 */
function createChannel() {
  /** @type {any[]} */
  const queue = []
  /** @type {Array<(result: { value: any, done: boolean }) => void>} */
  const waiters = []
  let closed = false
  return {
    push(value) {
      if (closed) return
      const waiter = waiters.shift()
      if (waiter !== undefined) waiter({ value, done: false })
      else queue.push(value)
    },
    close() {
      if (closed) return
      closed = true
      while (waiters.length > 0) {
        const waiter = waiters.shift()
        waiter({ value: undefined, done: true })
      }
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift()
          continue
        }
        if (closed) return
        const next = await new Promise(resolve => waiters.push(resolve))
        if (next.done) return
        yield next.value
      }
    },
  }
}