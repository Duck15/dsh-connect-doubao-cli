/**
 * 直连模式的原生工具调用运行器。
 *
 * 背景：纯 HTTP 的 `/chat/completion` 顶层 OpenAI `tools` 会被豆包后端忽略；
 * 官方 Task/Agent 模式的本地工具走 `localConnectors`，而 `connector.call` 依赖
 * 官方 CLI ACP router 进程里的 `sendContext.acpMcpOwner`，外部 HTTP 直连无法注入。
 * 因此这里改用官方 `doubao acp serve` 作为 Task/Agent 宿主进程：通过 `session/new`
 * 注入 DSH 的 stdio MCP server，模型的 `localConnectors` 工具调用就能原生到达 DSH。
 *
 * 与代理模式的 ACP runner 不同，这里不在 MCP 桥接里直接执行 DSH 工具，而是把工具调用
 * 「挂起」并作为 DSH 原生 `tool-call` 块交给 DSH 审批执行：
 *   1. 模型发起 MCP `tools/call` → 记录 pending，回调 `onToolCall` 产出原生 `tool-call`；
 *   2. 等一小段时间聚合并行工具调用后结束当前 DSH stream（`toolCalls: true`）；
 *   3. DSH 执行工具，下一轮 `stream()` 的 `messages` 里带回 `role:'tool'` 结果；
 *   4. 把工具结果回填给同一挂起的 MCP 调用，继续同一个 ACP/Task 会话；
 *   5. 模型继续输出文本或再次发起工具调用；直到 `session/prompt` 结束才回收会话。
 *
 * 新用户轮（没有待回填的工具结果）会关闭旧 ACP 会话，用完整历史开新会话。
 *
 * @module dsh-connect-doubao-cli/acp-native-runner
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openAcpSession, normalizeStopReason } from './acp-client.js'
import { createToolBridge, normalizeExecutionResult } from './tool-bridge.js'
import { collectToolSchemas } from './dsh-tool-runtime.js'
import { TaskQueue } from './cli.js'

const MCP_SERVER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio-server.js')

/** 并行工具调用的聚合等待时间（毫秒）：避免第一个调用刚到就结束 stream，漏掉同一轮后续并行调用。 */
export const TOOL_SETTLE_MS = 180
/** 工具调用结束后等待 DSH 回填结果的空闲回收时间（毫秒）。 */
export const NATIVE_SESSION_IDLE_MS = 10 * 60_000

/**
 * 从 DSH 消息历史里提取 `role:'tool'` 的工具结果，归一化成 MCP tools/call 结果。
 * 返回 Map<toolCallId, { content, isError }>。
 *
 * 兼容 toolCallId 直接落在消息上，或放在 `source.callId` 上（DSH 不同版本的形态）。
 *
 * @param {readonly Record<string, any>[] | undefined} messages
 * @returns {Map<string, { content: Array<{ type: string, text: string }>, isError: boolean }>}
 */
export function collectToolResults(messages) {
  const results = new Map()
  if (!Array.isArray(messages)) return results
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || message.role !== 'tool') continue
    const callId = typeof message.toolCallId === 'string' && message.toolCallId !== ''
      ? message.toolCallId
      : (typeof message.source?.callId === 'string' ? message.source.callId : '')
    if (callId === '') continue
    const content = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : (Array.isArray(message.content)
        ? message.content
        : (typeof message.text === 'string' ? [{ type: 'text', text: message.text }] : []))
    results.set(callId, normalizeExecutionResult({ content, isError: message.isError === true }))
  }
  return results
}

function errorResult(message) {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
}

/** 把插件的 permissionMode 映射到 ACP 的 permission mode。 */
function mapPermissionMode(mode) {
  if (mode === 'always_allow') return 'bypass_permissions'
  if (mode === 'ask_always') return 'default'
  return 'auto' // ask_risky
}

/** 选择 doubao CLI 命令：显式 cliPath > Windows 下已安装的 CLI 运行时 > PATH 中的 doubao。 */
function resolveCommand(config) {
  const configured = typeof config.cliPath === 'string' ? config.cliPath : ''
  if (configured !== '') return configured
  if (process.platform === 'win32') {
    const bundled = process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
      : ''
    if (bundled !== '' && existsSync(bundled)) return bundled
  }
  return 'doubao'
}

/**
 * 创建直连模式的原生工具调用运行器。
 *
 * @param {{
 *   getConfig: () => import('./config.js').DEFAULT_CONFIG,
 *   getToolsService?: () => any,
 *   toolsService?: any,
 *   log?: { warn?: Function, info?: Function },
 *   openSession?: typeof openAcpSession,
 *   createBridge?: typeof createToolBridge,
 *   toolSettleMs?: number,
 *   idleMs?: number,
 * }} deps
 */
export function createAcpNativeRunner(deps) {
  const getConfig = deps.getConfig
  const toolsServiceOf = typeof deps.getToolsService === 'function'
    ? deps.getToolsService
    : () => deps.toolsService
  const log = deps.log ?? {}
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}
  const openSession = typeof deps.openSession === 'function' ? deps.openSession : openAcpSession
  const createBridge = typeof deps.createBridge === 'function' ? deps.createBridge : createToolBridge
  const settleDelayMs = Number.isFinite(deps.toolSettleMs) ? Math.max(0, deps.toolSettleMs) : TOOL_SETTLE_MS
  const idleMs = Number.isFinite(deps.idleMs) ? Math.max(1, deps.idleMs) : NATIVE_SESSION_IDLE_MS
  const queue = new TaskQueue(1)

  /** 当前常驻的 ACP 会话状态。同一时刻最多一个。 */
  let active = null
  let disposed = false

  function clearTimer(key, state) {
    if (state[key] === undefined) return
    clearTimeout(state[key])
    state[key] = undefined
  }

  function extendIdle(state) {
    clearTimer('idleTimer', state)
    if (state.closed) return
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined
      if (state.closed) return
      warn('原生工具会话长时间未收到 DSH 的工具结果，已回收会话')
      closeState(state)
    }, idleMs)
    state.idleTimer.unref?.()
  }

  function createBridgeExecutor(state) {
    return async function execute(name, args) {
      if (state.closed) return errorResult('原生工具会话已关闭')
      const id = `dsh_doubao_${randomUUID()}`
      let argumentsText
      try { argumentsText = JSON.stringify(args ?? {}) } catch { argumentsText = '{}' }
      const wait = new Promise((resolve) => {
        state.pending.set(id, { id, name, argumentsText, announced: false, resolve })
      })
      const entry = state.pending.get(id)
      if (state.turn !== undefined) {
        announceToolCall(state, entry)
        scheduleToolSettle(state)
      } else {
        // DSH 当前 stream 已结束；等下一轮带工具结果回来时补发这个晚到的调用。
        extendIdle(state)
      }
      return await wait
    }
  }

  function announceToolCall(state, entry) {
    if (entry.announced || state.turn === undefined) return
    entry.announced = true
    state.turn.onToolCall({ id: entry.id, name: entry.name, arguments: entry.argumentsText })
  }

  function scheduleToolSettle(state, delay = settleDelayMs) {
    clearTimer('toolTimer', state)
    if (state.closed) return
    state.toolTimer = setTimeout(() => {
      state.toolTimer = undefined
      settleForTools(state)
    }, delay)
    state.toolTimer.unref?.()
  }

  function settleForTools(state) {
    if (state.closed || state.turn === undefined) return
    const hasAnnounced = [...state.pending.values()].some(entry => entry.announced)
    if (!hasAnnounced) return
    const turn = state.turn
    turn.settle({
      ok: true,
      text: turn.text,
      errors: [],
      code: '',
      logId: '',
      aborted: false,
      timedOut: false,
      toolCalls: true,
    })
    extendIdle(state)
  }

  function dispatchEvent(state, kind, text) {
    if (state.closed || typeof text !== 'string' || text === '') return
    if (state.turn !== undefined) {
      if (kind === 'text') state.turn.onText(text)
      else state.turn.onThought(text)
      return
    }
    // 工具调用挂起与下一轮 stream 建立之间的极短窗口，先把事件缓存给下一轮。
    if (state.buffer.length < 200) state.buffer.push({ kind, text })
  }

  function routeActivity(state, activity) {
    if (state.closed || activity === null || typeof activity !== 'object') return
    if (activity.kind === 'text') dispatchEvent(state, 'text', activity.text)
    else if (activity.kind === 'thought') dispatchEvent(state, 'thought', activity.text)
    // 忽略 ACP 的 tool-activity：原生工具调用由 DSH 前端展示 tool-call 卡片，避免重复过程块。
  }

  function attachTurn(state, task) {
    let resolveTurn
    const promise = new Promise((resolve) => { resolveTurn = resolve })
    const turn = {
      text: '',
      settled: false,
      promise,
      onText(text) {
        turn.text += text
        task.onText?.(text)
      },
      onThought(text) {
        task.onThought?.(text)
      },
      onToolCall(call) {
        task.onToolCall?.(call)
      },
      settle(outcome) {
        if (turn.settled) return
        turn.settled = true
        if (state.turn === turn) state.turn = undefined
        resolveTurn(outcome)
      },
    }
    clearTimer('idleTimer', state)
    state.turn = turn
    const buffered = state.buffer.splice(0)
    for (const event of buffered) {
      if (event.kind === 'text') turn.onText(event.text)
      else turn.onThought(event.text)
    }
    return promise
  }

  function closeState(state, reason = '原生工具会话已关闭') {
    if (state === null || state === undefined || state.closed) return
    state.closed = true
    clearTimer('toolTimer', state)
    clearTimer('idleTimer', state)
    if (active === state) active = null
    for (const entry of state.pending.values()) entry.resolve(errorResult(reason))
    state.pending.clear()
    state.buffer = []
    const session = state.session
    const bridge = state.bridge
    state.session = undefined
    state.bridge = undefined
    try { session?.close() } catch { /* 已关闭 */ }
    try { bridge?.close() } catch { /* 已关闭 */ }
  }

  function settleTurnOnPromptEnd(state, result) {
    if (state.closed) return
    state.promptRunning = false
    const finish = normalizeStopReason(result)
    for (const entry of state.pending.values()) entry.resolve(errorResult('工具调用未完成：原生会话已结束'))
    state.pending.clear()
    if (state.turn !== undefined) {
      const ok = finish.kind !== 'aborted' && finish.kind !== 'error'
      const turn = state.turn
      turn.settle({
        ok,
        text: turn.text,
        errors: ok ? [] : [finish.message ?? '调用被中止或拒绝'],
        code: ok ? '' : finish.kind.toUpperCase(),
        logId: '',
        aborted: finish.kind === 'aborted',
        timedOut: false,
      })
    }
    closeState(state, '原生会话已结束')
  }

  function settleTurnOnPromptError(state, error) {
    if (state.closed) return
    state.promptRunning = false
    const message = error instanceof Error ? error.message : String(error)
    warn(`ACP 原生工具调用失败：${message}`)
    for (const entry of state.pending.values()) entry.resolve(errorResult(message))
    state.pending.clear()
    if (state.turn !== undefined) {
      state.turn.settle({
        ok: false,
        text: state.turn.text,
        errors: [message],
        code: 'ACP_ERROR',
        logId: '',
        aborted: false,
        timedOut: /超时/.test(message),
      })
    }
    closeState(state, message)
  }

  async function startNewState(task) {
    const config = getConfig()
    const toolsService = toolsServiceOf()
    const state = {
      session: undefined,
      bridge: undefined,
      promptRunning: false,
      turn: undefined,
      pending: new Map(),
      buffer: [],
      toolTimer: undefined,
      idleTimer: undefined,
      closed: false,
    }
    const command = resolveCommand(config)
    const cwd = typeof config.workspace === 'string' && config.workspace !== '' ? config.workspace : process.cwd()

    let bridge
    let mcpServers = []
    if (config.toolBridgeEnabled && toolsService !== null && toolsService !== undefined) {
      const schemas = collectToolSchemas(toolsService)
      try {
        bridge = await createBridge({
          tools: schemas,
          whitelist: config.toolWhitelist,
          execute: createBridgeExecutor(state),
          log,
        })
        const nodeArgs = [...(Array.isArray(config.mcpServerArgs) ? config.mcpServerArgs : []), MCP_SERVER_SCRIPT]
        mcpServers = [{
          name: 'dsh-tools',
          command: process.execPath,
          args: nodeArgs,
          env: [
            { name: 'DSH_TOOL_BRIDGE_SOCKET', value: bridge.socketPath },
            // 桌面端 DSH 的 process.execPath 是 Electron 本体：不加 ELECTRON_RUN_AS_NODE
            // 会把 MCP server 当 GUI 启动（单实例锁下直接退出）。普通 Node 会忽略该变量。
            { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          ],
        }]
      } catch (error) {
        warn(`建立原生工具桥接失败：${error instanceof Error ? error.message : String(error)}`)
        try { bridge?.close() } catch { /* 已关闭 */ }
        bridge = undefined
        mcpServers = []
      }
    }

    let session
    try {
      session = await openSession({
        command,
        cwd,
        mcpServers,
        permissionMode: mapPermissionMode(config.permissionMode),
        model: task.model,
        effort: task.effort,
        timeoutMs: config.timeoutSeconds * 1000,
        onActivity: activity => routeActivity(state, activity),
        onPermissionRequest: () => true, // 真正审批在 DSH 执行工具时完成
        log,
      })
      await session.start()
      if (typeof task.model === 'string' && task.model.trim() !== '') {
        await session.setModel(task.model)
      }
      if (typeof task.effort === 'string' && task.effort.trim() !== '') {
        try {
          await session.setEffort(task.effort)
        } catch (error) {
          warn(`ACP 设置推理强度失败，按模型默认强度继续：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) {
      try { session?.close() } catch { /* 已关闭 */ }
      try { bridge?.close() } catch { /* 已关闭 */ }
      throw error
    }

    state.session = session
    state.bridge = bridge
    active = state
    return state
  }

  async function startAndRun(task) {
    try {
      const state = await startNewState(task)
      const turnPromise = attachTurn(state, task)
      state.promptRunning = true
      let promptPromise
      try {
        promptPromise = state.session.prompt(task.prompt)
      } catch (error) {
        settleTurnOnPromptError(state, error)
        return await turnPromise
      }
      promptPromise.then(
        result => settleTurnOnPromptEnd(state, result),
        error => settleTurnOnPromptError(state, error),
      )
      return await turnPromise
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      const hint = /ENOENT|MCP server startup failed|spawn/i.test(rawMessage)
        ? '（直连模式的原生工具调用需要本机已安装并登录 doubao CLI；也可在设置中关闭「工具桥接」回退到纯 HTTP 提示词标签协议）'
        : ''
      const message = hint === '' ? rawMessage : `${rawMessage}${hint}`
      warn(`ACP 原生工具调用失败：${message}`)
      return {
        ok: false,
        text: '',
        errors: [message],
        code: 'ACP_ERROR',
        logId: '',
        aborted: Boolean(task.signal?.aborted),
        timedOut: /超时/.test(message),
      }
    }
  }

  async function runOne(task) {
    if (disposed) {
      return {
        ok: false,
        text: '',
        errors: ['豆包直连原生工具运行器已销毁'],
        code: 'ACP_ERROR',
        logId: '',
        aborted: false,
        timedOut: false,
      }
    }
    const state = active
    if (state !== null && !state.closed && state.pending.size > 0) {
      const results = collectToolResults(task.messages)
      const matchedIds = [...state.pending.keys()].filter(id => results.has(id))
      if (matchedIds.length > 0) {
        const turnPromise = attachTurn(state, task)
        // 先回填工具结果，模型会继续同一 ACP/Task 会话。
        for (const id of matchedIds) {
          const entry = state.pending.get(id)
          state.pending.delete(id)
          entry.resolve(results.get(id))
        }
        // 已发出但 DSH 没带回结果的调用（例如用户取消/工具缺失）：补错误结果避免模型永久等待。
        for (const entry of [...state.pending.values()]) {
          if (!entry.announced) continue
          state.pending.delete(entry.id)
          entry.resolve(errorResult('工具调用被取消或未返回结果'))
        }
        // 上一轮 stream 结束后才到达的并行工具调用：在下一轮补发给 DSH。
        let hasLateCall = false
        for (const entry of state.pending.values()) {
          if (entry.announced) continue
          announceToolCall(state, entry)
          hasLateCall = true
        }
        if (hasLateCall) scheduleToolSettle(state)
        return await turnPromise
      }
    }
    // 没有待回填的工具结果 → 新的用户轮：关闭旧会话，用完整历史开新会话。
    if (state !== null) closeState(state)
    return await startAndRun(task)
  }

  return {
    /** 运行一次 DSH stream 对应的原生 Task/Agent 轮次。 */
    runTask: task => queue.run(() => runOne(task)),
    /** 插件卸载/服务停止时回收常驻会话与桥接。 */
    dispose() {
      disposed = true
      if (active !== null) closeState(active)
    },
    /** 当前是否有活跃的原生会话（诊断/测试用）。 */
    hasActiveSession: () => active !== null && !active.closed,
  }
}