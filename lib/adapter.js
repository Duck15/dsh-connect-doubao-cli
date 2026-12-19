/**
 * DSH LLM 适配器：把 DSH 的模型请求转成一次豆包 CLI 非交互任务。
 *
 * 实现的是 `@deepseek-ai/dsh-llm` 的 LlmAdapter 鸭子类型接口（零依赖，不 import
 * 宿主包）。核心能力：
 * - listModels / resolveModel：模型目录与推理强度来自 `doubao model list --json`；
 * - stream：把消息压平成提示词交给 CLI，CLI 的文本增量转成 StreamChunk。
 *
 * 限制：CLI 是自带工具循环的 Agent，不暴露裸模型接口，所以适配器只产出文本块，
 * 不会产生 tool-call 块——DSH 侧的工具不会被调用；需要读写文件/执行命令时由
 * 豆包 CLI 自己的工具完成（受 permissionMode 控制）。
 *
 * @module dsh-connect-doubao-cli/adapter
 */

import { EFFORT_LABELS, isStaleSessionError } from './cli.js'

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

/** 把工具参数转成可读的多行文本（对象按键逐行，长度截断）。 */
function formatToolInput(input) {
  if (input === undefined || input === null) return ''
  if (typeof input === 'string') return truncateText(input, 1200)
  if (typeof input !== 'object') return truncateText(String(input), 1200)
  try {
    const entries = Object.entries(input)
    if (entries.length === 0) return ''
    return entries.map(([key, value]) => {
      let rendered
      if (typeof value === 'string') rendered = value
      else {
        try { rendered = JSON.stringify(value) } catch { rendered = String(value) }
      }
      return `    ${key}: ${truncateText(rendered ?? '', 800)}`
    }).join('\n')
  } catch {
    return truncateText(String(input), 1200)
  }
}

/** 给一段文本的每行加缩进，用于结果分段的视觉对齐。 */
function indentLines(text, spaces = '    ') {
  return String(text).split(/\r?\n/).map(line => `${spaces}${line}`).join('\n')
}

/**
 * 把豆包 CLI 执行途中的事件（工具调用、工具结果、思考、进度）格式化成
 * 一段「工具卡片」式的可读过程文本，在 DSH 里以 reasoning 块展示。
 *
 * 工具由 CLI/桥接层真实执行（不产生 DSH 原生 tool-call 块，避免二次执行），
 * 因此这里把调用与结果渲染成清晰的分段卡片，让历史里一眼可辨是工具活动，
 * 而不是把参数/输出混成一坨思考文字。
 *
 * @param {{ kind: string, [key: string]: any }} activity - CLI 上报的过程事件。
 * @returns {string}
 */
export function formatActivity(activity) {
  if (activity === null || typeof activity !== 'object') return ''
  switch (activity.kind) {
    case 'tool-call': {
      const name = typeof activity.name === 'string' && activity.name !== '' ? activity.name : '工具'
      const input = formatToolInput(activity.input)
      const header = `🛠 调用工具 · ${name}`
      return input !== '' ? `${header}\n  参数:\n${input}` : header
    }
    case 'tool-result': {
      const name = typeof activity.name === 'string' && activity.name !== '' ? activity.name : '工具'
      const status = activity.isError === true ? '失败' : '成功'
      const body = typeof activity.text === 'string' && activity.text.trim() !== ''
        ? truncateText(activity.text.trim(), 2000)
        : '（无输出）'
      return `📎 ${name} 返回 [${status}]\n  输出:\n${indentLines(body)}`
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
      const phase = activity.phase === 'call' ? '调用工具' : '工具更新'
      const title = typeof activity.title === 'string' && activity.title !== '' ? activity.title : '工具'
      const status = typeof activity.status === 'string' && activity.status !== '' ? ` [${activity.status}]` : ''
      const header = `🛠 ${phase} · ${title}${status}`
      const body = typeof activity.text === 'string' && activity.text.trim() !== ''
        ? indentLines(truncateText(activity.text.trim(), 2000))
        : ''
      return body !== '' ? `${header}\n${body}` : header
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
  /** @type {Array<{ label: string, text: string }>} */
  const parts = []
  if (typeof system === 'string' && system.trim() !== '') {
    parts.push({ label: '系统', text: system })
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message === null || typeof message !== 'object') continue
    const role = typeof message.role === 'string' ? message.role : 'user'
    if (role === 'developer') continue // 工具声明增删，对 CLI 无意义
    const text = messageToText(message).trim()
    if (text === '') continue
    const label = ROLE_LABELS[role] ?? role
    parts.push({ label, text })
  }
  if (parts.length === 0) return ''

  const render = (part) => `[${part.label}]\n${part.text}`
  const full = parts.map(render).join('\n\n')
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

/**
 * 提取最后一条用户消息的纯文本（供 `--resume` 续接时只发送新增的一轮）。
 * @param {readonly Record<string, any>[]} messages - DSH 消息列表。
 * @returns {string}
 */
export function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object' || message.role !== 'user') continue
    const text = messageToText(message).trim()
    if (text !== '') return text
  }
  return ''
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
 *   store: import('./conversation-store.js').ConversationStore,
 *   getDisplayName: () => string,
 *   warn?: (message: string) => void,
 * }} deps - 依赖。
 */
export function createDoubaoCliAdapter(deps) {
  const { getConfig, getModels, findModel, ensureModels, getStatus, client, store, getDisplayName } = deps
  const acpRunner = deps.acpRunner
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
    let entry = findModel(options.model)
    if (entry === undefined) {
      await ensureModels(true).catch(() => {})
      entry = findModel(options.model)
    }
    if (entry === undefined) {
      const status = getStatus()
      const noModelMessage = status?.cli?.installed === false
        ? (status.lastError || status.cli.message || '请确认本机已安装并登录 doubao CLI')
        : (status?.lastError || getStatus().message || '请确认本机已安装并登录 doubao CLI')
      const message = getModels().length === 0
        ? `豆包 CLI 没有可用模型：${noModelMessage}`
        : `未知的豆包 CLI 模型「${options.model}」。可用模型：${getModels().map(model => `${model.id}（${model.name}）`).join('、')}`
      throw new Error(message)
    }

    // 按 DSH 会话绑定 CLI 会话：首轮发完整压平提示词，后续轮次只发最后一条用户消息。
    const canBindSession = config.conversationMode === 'per-session'
      && options.purpose === undefined
      && typeof options.sessionId === 'string' && options.sessionId !== ''
    const sessionKey = canBindSession ? String(options.sessionId) : ''
    const binding = canBindSession ? store.get(sessionKey) : undefined
    const fullPrompt = () => flattenMessages(options.messages, {
      system: config.includeSystemPrompt ? options.system : undefined,
      maxChars: config.maxPromptChars,
    })

    let promptUsed = ''
    let resumeId = ''
    if (binding !== undefined) {
      const latest = lastUserText(Array.isArray(options.messages) ? options.messages : [])
      if (latest !== '') {
        promptUsed = latest
        resumeId = binding.conversationId
      }
    }
    if (promptUsed === '') promptUsed = fullPrompt()
    if (promptUsed === '') promptUsed = '（空消息）'

    const channel = createChannel()
    const internalAbort = new AbortController()
    const signal = options.signal !== undefined
      ? AbortSignal.any([options.signal, internalAbort.signal])
      : internalAbort.signal

    let nextBlockIndex = 0
    /** @type {{ index: number, text: string } | null} */
    let textBlock = null
    /**
     * 执行过程（工具调用/结果/思考）以 reasoning 块流式展示，不进下一轮历史。
     * 每个工具调用（连同它的结果/更新）各自占一个思考块；连续的流式思考或
     * 进度事件聚合成一个块。DSH 的块组装器按 index 隔离，多个 reasoning 块
     * 会被前端渲染成多行独立的「思考」折叠行。
     * @typedef {{ index: number, text: string, category: string, toolCallId: string }} ReasoningBlockState
     * @type {ReasoningBlockState[]}
     */
    const openReasoningBlocks = []
    /** @type {ReasoningBlockState | null} */
    let currentReasoningBlock = null
    /** 开放中的工具思考块：toolCallId → 块，便于迟到的结果/更新回到原块。 */
    /** @type {Map<string, ReasoningBlockState>} */
    const openToolBlocks = new Map()
    let emittedText = ''
    let emittedReasoning = ''
    const push = (chunk) => channel.push(chunk)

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

    const emitText = (text) => {
      if (typeof text !== 'string' || text === '') return
      closeAllReasoningBlocks()
      if (textBlock === null) {
        const index = nextBlockIndex++
        push({ type: 'block-start', index, blockType: 'text' })
        textBlock = { index, text: '' }
      }
      textBlock.text += text
      emittedText += text
      push({ type: 'text-delta', index: textBlock.index, text })
    }

    const emitActivity = (activity) => {
      if (activity === null || typeof activity !== 'object') return
      const text = formatActivity(activity)
      if (text === '') return
      closeTextBlock()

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
        // 连续的流式思考 / 进度聚合成一个块。
        target = currentReasoningBlock
      } else {
        target = openReasoningBlock(String(activity.kind ?? 'activity'), '')
      }

      const delta = target.text === '' || activity.kind === 'reasoning'
        ? text
        : `\n${text}`
      target.text += delta
      emittedReasoning += delta
      currentReasoningBlock = target
      push({ type: 'reasoning-delta', index: target.index, text: delta })
    }

    const finalize = (reason, { allowEmptyTextBlock = true } = {}) => {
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
      push({ type: 'finish', reason })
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

    const runOnce = (useResume) => {
      const task = {
        prompt: promptUsed,
        model: entry.id,
        effort,
        resumeSessionId: useResume ? resumeId : '',
        signal,
        onDelta: emitText,
        onActivity: emitActivity,
      }
      const useAcp = config.transport === 'acp' && acpRunner !== undefined
      return (useAcp ? acpRunner : client).runTask(task)
    }

    void (async () => {
      try {
        let outcome = await runOnce(resumeId !== '')
        if (!outcome.ok && !outcome.aborted && !outcome.timedOut && resumeId !== ''
          && emittedText === '' && emittedReasoning === '' && isStaleSessionError(outcome.errors)) {
          // CLI 那边的会话没了（被删/过期）：清掉绑定，改用完整压平提示词重试一次
          warn('豆包 CLI 续接的会话已失效，已改用完整提示词重试')
          store.delete(sessionKey)
          resumeId = ''
          promptUsed = fullPrompt() || '（空消息）'
          outcome = await runOnce(false)
        }
        if (outcome.aborted || signal.aborted) {
          finalize(
            { kind: 'aborted', failure: { message: outcome.errors[0] || '调用已中止', code: 'ABORTED' } },
            { allowEmptyTextBlock: false },
          )
          return
        }
        if (!outcome.ok) {
          const message = outcome.errors.length > 0 ? outcome.errors.join('；') : '豆包 CLI 调用失败'
          const code = outcome.code || 'DOUBAO_CLI_ERROR'
          warn(`豆包 CLI 调用失败：${message}`)
          finalize({ kind: 'error', failure: { message, code } }, { allowEmptyTextBlock: false })
          return
        }
        if (outcome.sessionId !== '' && canBindSession) {
          store.set(sessionKey, outcome.sessionId)
        }
        if (outcome.text !== '' && emittedText === '') emitText(outcome.text)
        finalize({ kind: 'stop' }, { allowEmptyTextBlock: true })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        finalize({ kind: 'error', failure: { message, code: 'DOUBAO_CLI_ERROR' } }, { allowEmptyTextBlock: false })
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