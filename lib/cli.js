/**
 * 本机豆包 CLI 的薄封装：探测安装/登录状态、拉取模型目录、执行单次任务。
 *
 * 与 CLI 的交互只依赖公开的非交互参数：
 *   doubao --version
 *   doubao auth status
 *   doubao model list --json
 *   doubao -C <dir> --resume <id> -p <prompt> --model <id> --effort <level>
 *          --permission-mode <mode> --output-format stream-json
 *
 * stream-json 的每一行是一个 JSON 事件；我们只关心：
 *   system(init) / stream_event(text_delta) / assistant / result
 * 其余事件（工具进度等）忽略，CLI 自己完成工具调用并把最终文本交回来。
 *
 * @module dsh-connect-doubao-cli/cli
 */

import { spawn } from 'node:child_process'

/** 推理强度展示名。未知值原样显示。 */
export const EFFORT_LABELS = Object.freeze({
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
})

/** stdout/stderr 单次收集上限，防止异常输出撑爆内存。 */
const MAX_CAPTURE_BYTES = 1024 * 1024

/**
 * 把一个字符串安全地包成 argv 元素使用的形态（无需转义，spawn 传数组）。
 * 仅为文档目的保留：这里始终用 spawn(file, argsArray)，不经过 shell。
 */

/**
 * 执行一个短命令并收集输出。
 * @param {string} command - 可执行文件。
 * @param {string[]} args - 参数。
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options] - 选项。
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string, error?: NodeJS.ErrnoException, timedOut: boolean }>}
 */
export function runCapture(command, args, options = {}) {
  const { timeoutMs = 15_000, signal } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error, timedOut: false })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const kill = () => {
      try { child.kill('SIGTERM') } catch { /* 已退出 */ }
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      }, 1500).unref?.()
    }
    const onAbort = () => { kill() }
    timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk
    })
    child.on('error', (error) => finish({ code: null, stdout, stderr, error, timedOut }))
    child.on('close', (code, sig) => finish({ code, stdout, stderr, timedOut, signal: sig }))
  })
}

/**
 * 从命令输出里找 result 事件（model list / -p 都遵循同一事件格式）。
 * @param {string} text - stdout 或 stderr 文本。
 * @returns {Record<string, unknown> | undefined}
 */
function findResultEvent(text) {
  let found
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed[0] !== '{') continue
    try {
      const value = JSON.parse(trimmed)
      if (value !== null && typeof value === 'object' && value.type === 'result') found = value
    } catch {
      // 非 JSON 行（日志）直接跳过
    }
  }
  return found
}

/**
 * 解析 `doubao model list --json` 的输出为模型条目数组。
 * @param {Record<string, unknown>} payload - result 事件。
 * @returns {Array<{ id: string, name: string, isDefault: boolean, efforts: string[], defaultEffort: string }>}
 */
export function parseModelList(payload) {
  const result = payload?.result
  const list = Array.isArray(result?.models) ? result.models : Array.isArray(payload?.models) ? payload.models : []
  const models = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id === '') continue
    const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : id
    const efforts = Array.isArray(item.efforts)
      ? item.efforts.filter(level => typeof level === 'string' && level.trim() !== '').map(level => level.trim())
      : []
    const defaultEffort = typeof item.default_effort === 'string' && efforts.includes(item.default_effort)
      ? item.default_effort
      : undefined
    models.push({ id, name, isDefault: item.is_default === true, efforts, defaultEffort })
  }
  return models
}

/**
 * 把 tool_result 的 content 转成可读文本。
 * @param {unknown} content - tool_result.content（字符串、文本块数组等）。
 * @returns {string}
 */
export function toolResultText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const pieces = []
    for (const item of content) {
      if (typeof item === 'string') {
        pieces.push(item)
        continue
      }
      if (item === null || typeof item !== 'object') continue
      if (item.type === 'text' && typeof item.text === 'string') pieces.push(item.text)
      else if (item.type === 'image') pieces.push('[图片]')
      else if (typeof item.text === 'string') pieces.push(item.text)
      else {
        try { pieces.push(JSON.stringify(item)) } catch { /* 忽略不可序列化项 */ }
      }
    }
    return pieces.join('\n')
  }
  if (content !== null && typeof content === 'object' && typeof content.text === 'string') return content.text
  if (content === undefined || content === null) return ''
  try { return JSON.stringify(content) } catch { return String(content) }
}

/**
 * 解析一条消息的 content 数组，拆出文本、工具调用与思考内容。
 * @param {unknown} content - message.content。
 */
function parseAssistantContent(content) {
  const text = []
  const thinking = []
  const toolUses = []
  if (!Array.isArray(content)) return { text: '', thinking: '', toolUses }
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      text.push(block.text)
    } else if (block.type === 'thinking') {
      const piece = typeof block.thinking === 'string' ? block.thinking : typeof block.text === 'string' ? block.text : ''
      if (piece !== '') thinking.push(piece)
    } else if (block.type === 'tool_use') {
      toolUses.push({
        id: String(block.id ?? ''),
        name: typeof block.name === 'string' ? block.name : '',
        input: block.input,
        inputStatus: typeof block.input_status === 'string' ? block.input_status : '',
      })
    }
  }
  return { text: text.join(''), thinking: thinking.join(''), toolUses }
}

/**
 * 归一化一行 stream-json 事件。
 * @param {string} line - 一行原始输出。
 * @returns {{ kind: string, [key: string]: unknown } | undefined}
 */
export function parseStreamLine(line) {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed[0] !== '{') return undefined
  let raw
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object') return undefined
  const sessionId = typeof raw.session_id === 'string' ? raw.session_id : ''
  switch (raw.type) {
    case 'system':
      return { kind: 'init', sessionId }
    case 'stream_event': {
      const event = raw.event ?? {}
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
        return { kind: 'delta', messageId: String(raw.message_id ?? ''), sessionId, text: event.delta.text }
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta' && typeof event.delta.thinking === 'string') {
        return { kind: 'reasoning-delta', messageId: String(raw.message_id ?? ''), sessionId, text: event.delta.thinking }
      }
      return { kind: 'other' }
    }
    case 'assistant': {
      const message = raw.message ?? {}
      const parsed = parseAssistantContent(message.content)
      return {
        kind: 'assistant',
        messageId: String(message.id ?? raw.message_id ?? ''),
        sessionId,
        text: parsed.text,
        thinking: parsed.thinking,
        toolUses: parsed.toolUses,
      }
    }
    case 'user': {
      const message = raw.message ?? {}
      const results = []
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block === null || typeof block !== 'object' || block.type !== 'tool_result') continue
          results.push({
            toolUseId: String(block.tool_use_id ?? ''),
            isError: block.is_error === true,
            text: toolResultText(block.content),
          })
        }
      }
      return { kind: 'tool-results', messageId: String(message.id ?? raw.message_id ?? ''), sessionId, results }
    }
    case 'result': {
      const ok = raw.is_error !== true && (raw.subtype === undefined || raw.subtype === 'success')
      const errors = Array.isArray(raw.errors) ? raw.errors.map(error => typeof error === 'string' ? error : JSON.stringify(error)) : []
      if (!ok && errors.length === 0) {
        if (typeof raw.error?.message === 'string') errors.push(raw.error.message)
        else if (typeof raw.result === 'string') errors.push(raw.result)
        else errors.push('豆包 CLI 返回了失败结果')
      }
      return {
        kind: 'result',
        ok,
        subtype: typeof raw.subtype === 'string' ? raw.subtype : '',
        code: typeof raw.error?.code === 'string' ? raw.error.code : typeof raw.code === 'string' ? raw.code : '',
        sessionId,
        text: typeof raw.result?.content === 'string' ? raw.result.content : typeof raw.result === 'string' ? raw.result : '',
        errors,
        logId: typeof raw.log_id === 'string' ? raw.log_id : '',
      }
    }
    case 'progress':
      return { kind: 'progress', text: typeof raw.text === 'string' ? raw.text : '' }
    default:
      return { kind: 'other' }
  }
}

/**
 * CLI 续接的会话已失效（被删或过期）的判定。
 * 服务端错误码 712017001，文案里带「数据不存在」。
 * @param {string[]} errors - CLI 返回的错误列表。
 * @returns {boolean}
 */
export function isStaleSessionError(errors) {
  const text = (errors ?? []).join('\n')
  return text.includes('712017001')
    || text.includes('数据不存在')
    || /conversation.*not\s*found/i.test(text)
    || /session.*not\s*found/i.test(text) // ACP session/load 失效
}

/**
 * 简单 FIFO 并发闸：最多同时放行 concurrency 个任务。
 */
export class TaskQueue {
  /** @param {number} concurrency - 最大并发。 */
  constructor(concurrency) {
    this.concurrency = Math.max(1, Math.floor(concurrency) || 1)
    this.running = 0
    /** @type {Array<() => void>} */
    this.waiters = []
  }

  /**
   * 排队执行一个任务。
   * @template T
   * @param {() => Promise<T>} task - 任务函数。
   * @returns {Promise<T>}
   */
  async run(task) {
    if (this.running >= this.concurrency) {
      await new Promise(resolve => this.waiters.push(resolve))
    }
    this.running += 1
    try {
      return await task()
    } finally {
      this.running -= 1
      const next = this.waiters.shift()
      if (next !== undefined) next()
    }
  }
}

/**
 * 创建绑定到配置读取器的 CLI 客户端。
 * @param {{
 *   getConfig: () => import('./config.js').DEFAULT_CONFIG,
 *   log?: { info?: Function, warn?: Function, debug?: Function },
 * }} deps - 依赖。
 */
export function createCliClient({ getConfig, log = {} }) {
  const info = typeof log.info === 'function' ? log.info.bind(log) : () => {}
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}

  const command = () => getConfig().cliPath || 'doubao'

  /**
   * 探测 CLI 是否安装、是否已登录。
   * @returns {Promise<{ installed: boolean, version: string, loggedIn: boolean, message: string, checkedAt: string }>}
   */
  async function probe() {
    const checkedAt = new Date().toISOString()
    const versionRun = await runCapture(command(), ['--version'], { timeoutMs: 15_000 })
    if (versionRun.error !== undefined) {
      const message = versionRun.error.code === 'ENOENT'
        ? `找不到豆包 CLI（${command()}）。请先安装并登录 doubao 命令，或在插件配置里设置 cliPath。`
        : `无法启动豆包 CLI：${versionRun.error.message}`
      return { installed: false, version: '', loggedIn: false, message, checkedAt }
    }
    const version = (versionRun.stdout || versionRun.stderr).trim().split(/\r?\n/)[0] ?? ''
    if (versionRun.code !== 0) {
      return { installed: true, version, loggedIn: false, message: `doubao --version 退出码 ${versionRun.code}`, checkedAt }
    }
    const authRun = await runCapture(command(), ['auth', 'status'], { timeoutMs: 20_000 })
    const authText = `${authRun.stdout}\n${authRun.stderr}`.trim()
    const notLoggedIn = authRun.error !== undefined || authRun.code !== 0
      || /login_required|not\s+logged\s+in|未登录|登录已过期|请先登录/i.test(authText)
    if (notLoggedIn) {
      const firstLine = authText.split(/\r?\n/).find(line => line.trim() !== '') ?? ''
      return {
        installed: true,
        version,
        loggedIn: false,
        message: `豆包 CLI 尚未登录：${firstLine || '请先在终端运行 doubao 完成登录'}`,
        checkedAt,
      }
    }
    return { installed: true, version, loggedIn: true, message: '已登录', checkedAt }
  }

  /**
   * 拉取 CLI 当前账号可用的模型目录。
   * @returns {Promise<{ models: Array<object>, error: string }>}
   */
  async function fetchModels() {
    const run = await runCapture(command(), ['model', 'list', '--json'], { timeoutMs: 30_000 })
    if (run.error !== undefined) {
      return { models: [], error: `无法启动豆包 CLI：${run.error.message}` }
    }
    const payload = findResultEvent(run.stdout) ?? findResultEvent(run.stderr)
    if (payload === undefined) {
      const detail = (run.stderr || run.stdout).trim().split(/\r?\n/).slice(-3).join(' | ')
      return { models: [], error: `未解析到模型列表（退出码 ${run.code}）${detail ? `：${detail}` : ''}` }
    }
    if (payload.is_error === true) {
      const errors = Array.isArray(payload.errors) ? payload.errors.join('; ') : 'model list 返回失败'
      return { models: [], error: errors }
    }
    const models = parseModelList(payload)
    if (models.length === 0) return { models: [], error: '豆包 CLI 返回了空的模型列表' }
    return { models, error: '' }
  }

  /** @type {TaskQueue | undefined} */
  let queue
  /** @type {number | undefined} */
  let queueConcurrency

  // 惰性创建队列；配置里的 concurrency 变化时重建（旧队列里已排队的任务仍能跑完）。
  function currentQueue() {
    const wanted = Math.max(1, Math.floor(getConfig().concurrency) || 1)
    if (queue === undefined || queueConcurrency !== wanted) {
      queue = new TaskQueue(wanted)
      queueConcurrency = wanted
    }
    return queue
  }

  // 真正执行一次 CLI 任务。
  async function executeTask(task, config) {
    return new Promise((resolve) => {
      const args = []
      const workspace = config.workspace
      if (workspace !== '') {
        args.push('-C', workspace)
      } else if (process.cwd() !== '') {
        args.push('-C', process.cwd())
      }
      if (typeof task.resumeSessionId === 'string' && task.resumeSessionId !== '') {
        args.push('--resume', task.resumeSessionId)
      }
      args.push('-p', task.prompt)
      if (task.model) args.push('--model', task.model)
      if (typeof task.effort === 'string' && task.effort !== '') args.push('--effort', task.effort)
      if (config.permissionMode) args.push('--permission-mode', config.permissionMode)
      args.push('--output-format', 'stream-json')
      if (Array.isArray(config.extraArgs) && config.extraArgs.length > 0) args.push(...config.extraArgs)

      const state = {
        sessionId: '',
        collected: '',            // 完整文本（增量累加）
        emittedByMessage: new Map(), // messageId -> 已发出的字符数
        implicitEmitted: 0,          // 无 messageId 的增量已发字符数
        toolUsesSeen: new Map(),     // tool_use id -> 最近一次签名（去重）
        toolResultsSeen: new Map(),  // tool_use id -> 最近一次结果签名（去重）
        toolNames: new Map(),        // tool_use id -> 工具名
        thinkingByMessage: new Map(), // messageId -> 已发出的思考字符数
        ok: false,
        errors: [],
        code: '',
        logId: '',
        resultText: '',
        aborted: false,
        timedOut: false,
        sawResult: false,
        strayLines: [],
        stderrTail: '',
      }

      let child
      try {
        child = spawn(command(), args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: false,
          windowsHide: true,
          env: process.env,
        })
      } catch (error) {
        resolve({ ok: false, sessionId: '', text: '', errors: [`无法启动豆包 CLI：${error.message}`], code: 'SPAWN_ERROR', logId: '', aborted: false, timedOut: false })
        return
      }

      let settled = false
      let timeoutTimer
      let killTimer

      const emit = (text) => {
        if (typeof text !== 'string' || text === '') return
        try {
          task.onDelta?.(text)
        } catch (error) {
          warn(`onDelta 回调异常：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const emitActivity = (activity) => {
        try {
          task.onActivity?.(activity)
        } catch (error) {
          warn(`onActivity 回调异常：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 助手消息里的思考文本：同一条消息可能被多次完整重发，按已发长度去重。
      const emitThinking = (messageId, text) => {
        if (typeof text !== 'string' || text === '') return
        const key = messageId || '__implicit__'
        const already = state.thinkingByMessage.get(key) ?? 0
        if (text.length <= already) return
        const fresh = text.slice(already)
        state.thinkingByMessage.set(key, text.length)
        emitActivity({ kind: 'reasoning', text: fresh })
      }

      const appendDelta = (messageId, text) => {
        if (text === '') return
        // stream_event 的 text 是增量片段，直接发出并累计该消息已发长度
        const key = messageId || '__implicit__'
        if (key === '__implicit__') state.implicitEmitted += text.length
        else state.emittedByMessage.set(key, (state.emittedByMessage.get(key) ?? 0) + text.length)
        state.collected += text
        emit(text)
      }

      const emitAssistantText = (messageId, text) => {
        if (text === '') return
        const key = messageId || '__implicit__'
        const already = key === '__implicit__' ? state.implicitEmitted : (state.emittedByMessage.get(key) ?? 0)
        if (text.length <= already) return
        const fresh = text.slice(already)
        if (key === '__implicit__') state.implicitEmitted = text.length
        else state.emittedByMessage.set(key, text.length)
        state.collected += fresh
        emit(fresh)
      }

      const handleLine = (line) => {
        const event = parseStreamLine(line)
        if (event === undefined) {
          const trimmed = line.trim()
          if (trimmed !== '') {
            if (state.strayLines.length < 20) state.strayLines.push(trimmed)
            if (state.strayLines.length <= 3) warn(`豆包 CLI 输出了非事件行：${trimmed.slice(0, 300)}`)
          }
          return
        }
        switch (event.kind) {
          case 'init':
            if (event.sessionId) state.sessionId = event.sessionId
            task.onInit?.(state.sessionId)
            break
          case 'delta':
            if (event.sessionId) state.sessionId = event.sessionId
            appendDelta(event.messageId, event.text)
            break
          case 'assistant':
            if (event.sessionId) state.sessionId = event.sessionId
            emitAssistantText(event.messageId, event.text)
            emitThinking(event.messageId, event.thinking)
            for (const toolUse of event.toolUses ?? []) {
              if (!toolUse.id || !toolUse.name) continue
              state.toolNames.set(toolUse.id, toolUse.name)
              const signature = JSON.stringify([toolUse.name, toolUse.input ?? null, toolUse.inputStatus ?? ''])
              if (state.toolUsesSeen.get(toolUse.id) === signature) continue
              state.toolUsesSeen.set(toolUse.id, signature)
              emitActivity({
                kind: 'tool-call',
                id: toolUse.id,
                name: toolUse.name,
                input: toolUse.input,
                inputStatus: toolUse.inputStatus ?? '',
              })
            }
            break
          case 'tool-results':
            if (event.sessionId) state.sessionId = event.sessionId
            for (const result of event.results ?? []) {
              const key = result.toolUseId || '__anonymous__'
              const signature = JSON.stringify([result.isError === true, result.text ?? ''])
              if (state.toolResultsSeen.get(key) === signature) continue
              state.toolResultsSeen.set(key, signature)
              emitActivity({
                kind: 'tool-result',
                id: result.toolUseId ?? '',
                name: state.toolNames.get(result.toolUseId) ?? '',
                isError: result.isError === true,
                text: result.text ?? '',
              })
            }
            break
          case 'reasoning-delta':
            if (event.sessionId) state.sessionId = event.sessionId
            emitActivity({ kind: 'reasoning', text: event.text })
            break
          case 'progress':
            if (event.text) emitActivity({ kind: 'progress', text: event.text })
            break
          case 'result':
            state.sawResult = true
            state.ok = event.ok
            if (event.sessionId) state.sessionId = event.sessionId
            if (event.logId) state.logId = event.logId
            state.code = event.code
            state.errors = event.errors
            state.resultText = event.text
            if (event.ok && event.text !== '') {
              // 结果里的完整文本只作兜底：此前完全没有输出就整段补发；
              // 已输出的内容是其前缀时只补后缀；否则忽略，避免重复。
              if (state.collected === '') {
                state.collected = event.text
                emit(event.text)
              } else if (event.text.startsWith(state.collected) && event.text.length > state.collected.length) {
                const suffix = event.text.slice(state.collected.length)
                state.collected += suffix
                emit(suffix)
              }
            }
            break
          default:
            break
        }
      }

      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        clearTimeout(killTimer)
        task.signal?.removeEventListener('abort', onAbort)

        let ok = state.ok
        let errors = [...state.errors]
        if (state.aborted || task.signal?.aborted) {
          ok = false
          errors = ['调用已中止']
        } else if (state.timedOut) {
          // 超时后子进程被终止，CLI 可能返回一条 Cancelled. 的 result 事件；
          // 那只是被杀的结果，不是失败原因，统一换成可操作的超时说明。
          ok = false
          errors = [`豆包 CLI 任务超时（${config.timeoutSeconds} 秒）。任务已终止；可在 DSH 设置 →「豆包 CLI」里调大「单次任务超时」后重试，或调小 maxPromptChars / 关闭 includeSystemPrompt 缩短提示词。`]
        } else if (!state.sawResult) {
          ok = false
          if (errors.length === 0) {
            const tail = state.stderrTail.trim().split(/\r?\n/).slice(-2).join(' | ')
            errors.push(`豆包 CLI 未返回最终结果${tail ? `：${tail}` : ''}`)
          }
        } else if (!state.ok && errors.length === 0) {
          errors.push('豆包 CLI 返回失败结果')
        }
        if (!ok && (state.aborted || task.signal?.aborted)) state.code = 'ABORTED'
        if (!ok && state.timedOut) state.code = 'TIMEOUT'

        // 增量发了 A，结果文本是 B（A 是 B 的前缀）时不重复发；若完全没增量且结果有文本，
        // 在成功路径下也兜底发一次（上面 result 分支通常已处理）。
        const finalText = state.collected !== '' ? state.collected : state.resultText
        resolve({
          ok,
          sessionId: state.sessionId,
          text: finalText,
          errors,
          code: state.code,
          logId: state.logId,
          aborted: state.aborted || Boolean(task.signal?.aborted),
          timedOut: state.timedOut,
        })
      }

      const kill = () => {
        try { child.kill('SIGTERM') } catch { /* 已退出 */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* 已退出 */ }
        }, 2000)
        killTimer.unref?.()
      }

      const onAbort = () => {
        state.aborted = true
        kill()
        // 若子进程迟迟不退出，最多等 3 秒后强制收尾
        const force = setTimeout(() => finish(), 3000)
        force.unref?.()
      }
      task.signal?.addEventListener('abort', onAbort, { once: true })
      if (task.signal?.aborted) {
        onAbort()
      }

      timeoutTimer = setTimeout(() => {
        state.timedOut = true
        kill()
        const force = setTimeout(() => finish(), 3000)
        force.unref?.()
      }, Math.max(1000, config.timeoutSeconds * 1000))

      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      let buffer = ''
      child.stdout?.on('data', (chunk) => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 1)
          handleLine(line)
        }
      })
      child.stderr?.on('data', (chunk) => {
        state.stderrTail = (state.stderrTail + chunk).slice(-4000)
      })
      child.on('error', (error) => {
        state.errors.push(`无法启动豆包 CLI：${error.message}`)
        state.code = error.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'SPAWN_ERROR'
        finish()
      })
      child.on('close', (code, sig) => {
        if (buffer.trim() !== '') handleLine(buffer)
        if (!state.sawResult && !state.aborted && !state.timedOut) {
          const detail = state.stderrTail.trim().split(/\r?\n/).slice(-1)[0] ?? ''
          if (state.errors.length === 0) {
            state.errors.push(`豆包 CLI 进程退出（code=${code ?? 'null'}${sig ? `, signal=${sig}` : ''}）${detail ? `：${detail.slice(0, 300)}` : ''}`)
          }
          state.code = state.code || 'CLI_EXITED'
        }
        finish()
      })
    })
  }

  info(`豆包 CLI 客户端已创建（命令：${command()}）`)

  return {
    command,
    probe,
    fetchModels,
    runTask: task => currentQueue().run(() => executeTask(task, getConfig())),
  }
}