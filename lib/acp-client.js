/**
 * 豆包 CLI 的 ACP v1 JSON-RPC 客户端（stdio 传输）。
 *
 * 与旧的 `doubao -p --output-format stream-json` 不同，ACP 通道是唯一支持
 * `session/new` 注入 `mcpServers`（外部工具）的入口，是本插件让豆包调用 DSH
 * 工具的基础。本模块只负责协议传输与事件归一化，不关心工具如何执行。
 *
 * 协议时序（见 scripts/poc/acp-mcp-inject-poc.mjs 实证）：
 *   initialize(clientInfo) → session/new(cwd, mcpServers) → session/prompt(prompt)
 *   期间服务端推送 session/update（agent_message_chunk / tool_call / ...），
 *   可插入 session/request_permission（客户端须答复）。
 *   续接用 session/load(sessionId)，失效时新建会话重发完整提示词。
 *
 * 输出给上层的是归一化的「活动对象」，由 adapter 转成 DSH StreamChunk。
 *
 * @module dsh-connect-doubao-cli/acp-client
 */

import { spawn } from 'node:child_process'

/** 客户端标识，握手 required。 */
const CLIENT_INFO = Object.freeze({ name: 'dsh-connect-doubao-cli', version: '0.6.0' })

/**
 * 把 ACP session/update 事件归一化为活动对象。纯函数，便于单测。
 *
 * 归一化规则：
 * - agent_message_chunk(text) → { kind:'text', text }
 * - agent_thought_chunk(text) → { kind:'reasoning', text }
 * - tool_call / tool_call_update → { kind:'tool-activity', ... }（工具过程展示）
 * - 其余 update 忽略。
 *
 * @param {Record<string, any>} update - session/update 的 update 对象。
 * @returns {Array<{ kind: string, [key: string]: any }>}
 */
export function normalizeSessionUpdate(update) {
  if (update === null || typeof update !== 'object') return []
  const type = update.sessionUpdate
  if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
    const text = typeof update.content?.text === 'string' ? update.content.text : ''
    if (text === '') return []
    return [{ kind: type === 'agent_thought_chunk' ? 'reasoning' : 'text', text }]
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    const content = Array.isArray(update.content) ? update.content : []
    const parts = []
    for (const block of content) {
      const text = block?.content?.text ?? block?.text
      if (typeof text === 'string' && text !== '') parts.push(text)
    }
    return [{
      kind: 'tool-activity',
      phase: type === 'tool_call' ? 'call' : 'update',
      toolCallId: typeof update.toolCallId === 'string' ? update.toolCallId : '',
      title: typeof update.title === 'string' ? update.title : '',
      kindName: typeof update.kind === 'string' ? update.kind : '',
      status: typeof update.status === 'string' ? update.status : '',
      text: parts.join('\n'),
    }]
  }
  return []
}

/**
 * 解析 result（stopReason → finish kind）。
 * @param {Record<string, any>} result - session/prompt 的 result。
 * @returns {{ kind: string }}
 */
export function normalizeStopReason(result) {
  const reason = typeof result?.stopReason === 'string' ? result.stopReason : ''
  if (reason === 'cancelled' || reason === 'aborted') return { kind: 'aborted' }
  if (reason === 'refusal') return { kind: 'error', message: '模型拒绝了请求' }
  return { kind: 'stop' }
}

/**
 * 创建一次 ACP 会话客户端。
 *
 * 用法：
 *   const session = await openAcpSession({ command, cwd, mcpServers, permissionMode, signal, callbacks })
 *   await session.prompt(text)   // 返回最终 result，期间通过 callbacks.onActivity 推送活动
 *   await session.load(cid)      // 续接
 *   session.close()
 *
 * @param {{
 *   command?: string,
 *   cwd?: string,
 *   mcpServers?: Array<Record<string, any>>,
 *   permissionMode?: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   onActivity?: (activity: object) => void,
 *   onPermissionRequest?: (params: object) => boolean | Promise<boolean>,
 *   log?: { warn?: Function },
 * }} options
 */
export async function openAcpSession(options = {}) {
  const command = typeof options.command === 'string' && options.command !== '' ? options.command : 'doubao'
  const cwd = typeof options.cwd === 'string' ? options.cwd : ''
  const mcpServers = Array.isArray(options.mcpServers) ? options.mcpServers : []
  const permissionMode = typeof options.permissionMode === 'string' && options.permissionMode !== ''
    ? options.permissionMode
    : 'default'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 600_000
  const onActivity = typeof options.onActivity === 'function' ? options.onActivity : () => {}
  // 默认放行：CLI 侧 permissionMode 已是第一道闸；工具真正执行时 DSH 侧再审批。
  // 上层可传入回调按 DSH 审批语义决定 allow/deny（返回 false → 拒绝）。
  const onPermissionRequest = typeof options.onPermissionRequest === 'function'
    ? options.onPermissionRequest
    : () => true
  const warn = typeof options.log?.warn === 'function' ? options.log.warn : () => {}

  const args = ['acp', 'serve', '--permission-mode', permissionMode]
  const child = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: cwd !== '' ? cwd : undefined,
  })

  /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map()
  let nextId = 1
  let buffer = ''
  let closed = false
  let sessionId = ''

  const cleanup = () => {
    if (closed) return
    closed = true
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new Error('ACP 会话已关闭'))
    }
    pending.clear()
  }

  const send = (method, params) => new Promise((resolve, reject) => {
    if (closed) {
      reject(new Error('ACP 会话已关闭'))
      return
    }
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`ACP 请求 ${method} 超时`))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })

  const notify = (method, params) => {
    if (closed) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  const handleMessage = (msg) => {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = pending.get(msg.id)
      if (entry === undefined) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error !== undefined) {
        const detail = typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error)
        entry.reject(new Error(`ACP ${msg.error.code ?? ''}: ${detail}`))
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (msg.method === 'session/update') {
      const update = msg.params?.update
      for (const activity of normalizeSessionUpdate(update)) onActivity(activity)
      return
    }
    if (msg.method === 'session/request_permission') {
      const id = msg.id
      // 回调可能是异步的；无论 allow/deny 都必须给出答复，否则调用会挂起。
      Promise.resolve()
        .then(() => onPermissionRequest(msg.params ?? {}))
        .then((allowed) => {
          const outcome = allowed === false
            ? { outcome: 'selected', optionId: 'reject' }
            : { outcome: 'selected', optionId: 'allow_always' }
          notifyResponse(id, { outcome })
        })
        .catch((error) => {
          warn(`ACP 权限审批回调失败，按拒绝处理：${error instanceof Error ? error.message : String(error)}`)
          notifyResponse(id, { outcome: { outcome: 'selected', optionId: 'reject' } })
        })
      return
    }
    if (msg.method !== undefined) {
      // 其它服务端通知：忽略，但记录未知方法便于诊断。
      warn(`ACP 收到未处理方法：${msg.method}`)
    }
  }

  const notifyResponse = (id, result) => {
    if (closed) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`)
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      handleMessage(msg)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', () => { /* 丢弃 CLI 日志，避免污染 */ })
  child.on('error', (error) => {
    warn(`ACP 子进程启动失败：${error.message}`)
    cleanup()
  })
  child.on('close', () => cleanup())

  const abortHandler = () => {
    try { child.kill('SIGTERM') } catch { /* 已退出 */ }
    setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, 1500).unref?.()
  }
  options.signal?.addEventListener('abort', abortHandler, { once: true })

  // 握手（openAcpSession 保持 async，调用方 await 即完成握手）。
  const init = await send('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: CLIENT_INFO,
  })
  if (init === undefined || typeof init !== 'object') {
    cleanup()
    throw new Error('ACP initialize 未返回有效结果')
  }

  /** 建立会话（新建或续接）。 */
  async function start({ loadSessionId = '', fallbackOnLoadFailure = true } = {}) {
    let result
    if (loadSessionId !== '') {
      try {
        result = await send('session/load', { sessionId: loadSessionId, cwd, mcpServers })
        sessionId = loadSessionId
      } catch (error) {
        if (!fallbackOnLoadFailure) throw error // 交给上层按「会话失效」重发完整提示词
        // 续接失败：回退到新会话（仅在不要求保留完整上下文时）。
        warn(`ACP session/load 失败，改用新会话：${error.message}`)
        result = undefined
      }
    }
    if (result === undefined) {
      result = await send('session/new', { cwd, mcpServers })
      sessionId = typeof result?.sessionId === 'string' ? result.sessionId : ''
    }
    if (sessionId === '') {
      throw new Error('ACP session/new 未返回 sessionId')
    }
    return sessionId
  }

  /** 发送用户提示并等待本轮结束。 */
  async function prompt(text) {
    return send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
  }

  /** 关闭会话与子进程。 */
  function close() {
    if (closed) return
    options.signal?.removeEventListener('abort', abortHandler)
    try { child.stdin.end() } catch { /* 已关闭 */ }
    abortHandler()
    cleanup()
  }

  return {
    init,
    start,
    prompt,
    close,
    getSessionId: () => sessionId,
    isClosed: () => closed,
  }
}
