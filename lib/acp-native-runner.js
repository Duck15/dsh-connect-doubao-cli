/**
 * ACP 原生工具桥接运行器：利用豆包 CLI 的 Task/Agent 模式原生工具调用能力，
 * 把服务端下发的 localConnectors（MCP）工具调用桥接为 DSH 原生 tool-call 块。
 *
 * 与 acp-runner 的「桥接层直接执行 DSH 工具」不同，本运行器在 MCP tools/call
 * 到达时**挂起**该调用，把调用转成 DSH 原生 tool-call 让 DSH 审批/执行；
 * 下一次 DSH 调用 stream() 时会带着工具结果回来，再恢复挂起的 MCP 调用，
 * 从而沿用同一条 ACP/Task 会话继续模型推理。
 *
 * 关键点：一条 ACP 会话（也就是一个 Task 会话）需要跨多次 DSH stream() 调用存活；
 * 因此子进程生命周期不绑定单次 stream 的 AbortSignal，而是在本轮结束（模型给出
 * 最终回答）、超时/闲置、显式 dispose 时清理。多个对话可各自持有一条会话：
 * 续接时按「DSH 工具结果消息里的 toolCallId」找回对应的挂起会话，互不干扰。
 *
 * 展示：MCP dsh-tools 调用由 DSH 原生 tool-call 块呈现；若模型仍调用了豆包内置
 * 终端/文件工具（未走 dsh-tools 的回退），把 ACP 的 tool_call/tool_call_update
 * 归一化后转发给上层做过程卡片，避免内置工具静默执行、用户什么都看不到。
 *
 * @module dsh-connect-doubao-cli/acp-native-runner
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { openAcpSession, normalizeStopReason } from './acp-client.js'
import { createToolBridge, normalizeExecutionResult, buildMcpServerEnv } from './tool-bridge.js'
import { collectToolSchemas } from './dsh-tool-runtime.js'
import { TaskQueue } from './cli.js'

const MCP_SERVER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio-server.js')

/** 同一轮模型可能发出多个并行工具调用：最后一个调用到达后再等一小段时间收齐。 */
const TOOL_CALL_SETTLE_MS = 160
/** 会话闲置多久后自动回收（毫秒）。 */
const IDLE_CLOSE_MS = 10 * 60 * 1000
/** 回填 DSH 工具结果时附带给模型的提醒（旁白 + 只准用 dsh-tools）。 */
const NARRATION_REMINDER = '\n\n[过程说明要求] 继续回答前，请先用一段以「💭」开头的自然语言说明你此刻的思考和下一步打算，再另起一段给出正式回答或发起下一次工具调用。\n[DSH 工具要求] 下一步如需任何操作，仍只能调用名称以 mcp__acp_ 开头的 dsh-tools 工具；禁止使用豆包内置终端/文件/联网工具。'

/**
 * 创建 ACP 原生工具桥接运行器。
 *
 * @param {{
 *   getConfig: () => object,
 *   getToolsService?: () => any,
 *   toolsService?: any,
 *   openAcpSession?: typeof openAcpSession,
 *   log?: { warn?: Function, info?: Function },
 * }} deps
 */
export function createAcpNativeRunner({
  getConfig,
  getToolsService,
  toolsService: fixedToolsService,
  openAcpSession: openSession = openAcpSession,
  log = {},
}) {
  const toolsServiceOf = typeof getToolsService === 'function' ? getToolsService : () => fixedToolsService
  // 必须绑定 this：DSH 的 logger 方法依赖 this，解构后裸调会抛 "this is not a function"。
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}

  let queue
  let queueConcurrency
  const currentQueue = () => {
    const wanted = Math.max(1, Math.floor(getConfig().concurrency) || 1)
    if (queue === undefined || queueConcurrency !== wanted) {
      queue = new TaskQueue(wanted)
      queueConcurrency = wanted
    }
    return queue
  }

  /**
   * 一条存活中的 ACP Task 会话。
   * @typedef {{
   *   session: any,
   *   bridge: any,
   *   pending: Map<string, { id: string, name: string, resolve: (v: any) => void }>,
   *   turn: null | { settled: boolean, resolve: (o: any) => void, task: any, text: string, toolCallTimer: any },
   *   idleTimer: any,
   *   dead: boolean,
   *   closed: boolean,
   *   internalToolIds: Set<string>,
   *   genericCallIds: Set<string>,
   *   usage?: { used: number, size: number },
   * }} NativeSession
   */
  /** @type {Set<NativeSession>} */
  const sessions = new Set()

  function closeSession(state, reason = 'closed') {
    if (state.closed) return
    state.closed = true
    sessions.delete(state)
    if (state.idleTimer) {
      clearTimeout(state.idleTimer)
      state.idleTimer = undefined
    }
    const turn = state.turn
    if (turn !== null && !turn.settled) {
      clearTimeout(turn.toolCallTimer)
      turn.settled = true
      turn.resolve({ ok: false, text: '', errors: ['豆包 Task 会话已关闭'], code: 'ACP_CLOSED', logId: '', aborted: true, timedOut: false })
    }
    for (const [id, entry] of state.pending) {
      state.pending.delete(id)
      entry.resolve({ content: [{ type: 'text', text: 'Error: 豆包 Task 会话已关闭' }], isError: true })
    }
    try { state.session?.close() } catch { /* 已关闭 */ }
    try { state.bridge?.close() } catch { /* 已关闭 */ }
    void reason
  }

  function touchIdle(state) {
    if (state.closed) return
    if (state.idleTimer) clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => closeSession(state, 'idle'), IDLE_CLOSE_MS)
    state.idleTimer.unref?.()
  }

  function settleTurn(state, outcome) {
    const turn = state.turn
    if (turn === null || turn.settled) return
    clearTimeout(turn.toolCallTimer)
    turn.settled = true
    turn.resolve(outcome)
  }

  function beginTurn(state, task) {
    let resolveTurn
    const promise = new Promise(resolve => { resolveTurn = resolve })
    state.turn = { settled: false, resolve: resolveTurn, task, text: '', toolCallTimer: undefined }
    touchIdle(state)
    return promise
  }

  /** 把 DSH 会话历史里的 tool 结果消息提取成待回填的调用结果。 */
  function collectPendingResults(state, messages) {
    const results = new Map()
    if (!Array.isArray(messages)) return results
    for (const message of messages) {
      if (message === null || typeof message !== 'object' || message.role !== 'tool') continue
      const id = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : (typeof message.source?.callId === 'string' ? message.source.callId : '')
      if (id === '' || !state.pending.has(id) || results.has(id)) continue
      const blocks = Array.isArray(message.content)
        ? message.content
        : (typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [])
      results.set(id, normalizeExecutionResult({ content: blocks, isError: message.isError === true }))
    }
    return results
  }

  /** 在存活会话里按挂起的 toolCallId 找回本轮要续接的那一条。 */
  function findResumableSession(messages) {
    for (const state of sessions) {
      if (state.dead || state.closed || state.pending.size === 0) continue
      const results = collectPendingResults(state, messages)
      if (results.size > 0) return { state, results }
    }
    return undefined
  }

  async function startSessionAndPrompt(state, task) {
    const config = getConfig()
    let command = config.cliPath !== '' ? config.cliPath : 'doubao'
    if (config.cliPath === '' && process.platform === 'win32') {
      const bundled = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe') : ''
      if (bundled !== '' && existsSync(bundled)) command = bundled
    }
    const cwd = config.workspace !== '' ? config.workspace : process.cwd()
    const toolsService = toolsServiceOf()
    let bridge
    let mcpServers = []
    if (config.toolBridgeEnabled && toolsService !== null && toolsService !== undefined) {
      // 优先按本次 DSH 请求实际暴露的工具子集注入（尊重当前模式/子代理的工具限制），
      // 没有带清单时再退回读取 DSH 工具运行时里的全部工具。
      const schemas = Array.isArray(task.tools) && task.tools.length > 0
        ? task.tools
        : collectToolSchemas(toolsService)
      try {
        bridge = await createToolBridge({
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
          env: buildMcpServerEnv(bridge.socketPath),
        }]
      } catch (error) {
        warn(`建立原生工具桥接失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (state.closed) {
      try { bridge?.close() } catch { /* 已关闭 */ }
      return
    }
    state.bridge = bridge
    if (mcpServers.length === 0) {
      settleTurn(state, { ok: false, text: '', errors: ['DSH 工具运行时不可用，无法注入 MCP 工具'], code: 'TOOL_BRIDGE_UNAVAILABLE', logId: '', aborted: false, timedOut: false })
      closeSession(state, 'bridge_unavailable')
      return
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
        // 子进程生命周期不跟随单次 DSH stream：不传 task.signal。
        timeoutMs: config.timeoutSeconds * 1000,
        onActivity: (activity) => handleAcpActivity(state, activity),
        onPermissionRequest: () => true, // 真正的审批在 DSH 执行原生 tool-call 时完成
        log,
      })
      if (state.closed) {
        try { session.close() } catch { /* 已关闭 */ }
        return
      }
      state.session = session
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
      touchIdle(state)
      const result = await session.prompt(task.prompt)
      const finish = normalizeStopReason(result)
      const ok = finish.kind !== 'aborted' && finish.kind !== 'error'
      settleTurn(state, {
        ok,
        text: state.turn?.text ?? '',
        errors: ok ? [] : [finish.message ?? '调用被中止或拒绝'],
        code: ok ? '' : finish.kind.toUpperCase(),
        logId: '',
        aborted: finish.kind === 'aborted',
        timedOut: false,
        final: true,
        ...(state.usage !== undefined ? { usage: state.usage } : {}),
      })
      // 本轮已给出最终回答（没有挂起的工具调用），立刻释放 Task 子进程。
      closeSession(state, 'turn_done')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 原生桥接调用失败：${message}`)
      if (state.closed) return
      state.dead = true
      settleTurn(state, {
        ok: false,
        text: '',
        errors: [message],
        code: 'ACP_ERROR',
        logId: '',
        aborted: false,
        timedOut: /超时/.test(message),
      })
      closeSession(state, 'error')
      try { session?.close() } catch { /* 已关闭 */ }
    }
  }

  /** 豆包 CLI 对内置工具调用先推的占位标题（随后更新为具体动作描述）。 */
  const isGenericToolTitle = title => title === '' || title.startsWith('继续处理任务')

  /** 判断某条 ACP tool-activity 是否属于 MCP dsh-tools 内部调用（已由 DSH 原生 tool-call 展示）。 */
  function isBridgeInternalActivity(state, activity) {
    const id = typeof activity.toolCallId === 'string' ? activity.toolCallId : ''
    if (id !== '' && state.internalToolIds.has(id)) return true
    const title = typeof activity.title === 'string' ? activity.title.trim() : ''
    const internal = title.startsWith('正在使用mcp__')
      || title.startsWith('已使用mcp__')
      || title.startsWith('dsh-tools /')
      || title === '搜索相关工具'
    if (internal) {
      if (id !== '') state.internalToolIds.add(id)
      return true
    }
    return false
  }

  /**
   * 把豆包内置工具活动转成过程卡片。
   * 跳过 MCP 内部事件；把占位标题的 call 暂存起来，等第一条带动作描述的更新到达时
   * 把它提升为 call 阶段（折叠行标题用「查看提交历史」而不是「继续处理任务中」）。
   */
  function forwardBuiltinActivity(state, task, activity) {
    if (isBridgeInternalActivity(state, activity)) return
    const id = typeof activity.toolCallId === 'string' ? activity.toolCallId : ''
    const title = typeof activity.title === 'string' ? activity.title.trim() : ''
    const text = typeof activity.text === 'string' ? activity.text : ''
    if (id !== '' && isGenericToolTitle(title) && text.trim() === '') {
      if (activity.phase === 'call') state.genericCallIds.add(id)
      return
    }
    if (id !== '' && state.genericCallIds.has(id)) {
      state.genericCallIds.delete(id)
      if (activity.phase === 'update') {
        task.onActivity?.({ ...activity, phase: 'call', status: activity.status || 'in_progress', text: '' })
        if (text.trim() !== '') task.onActivity?.(activity)
        return
      }
    }
    task.onActivity?.(activity)
  }

  function handleAcpActivity(state, activity) {
    touchIdle(state)
    state.session?.touch?.()
    if (state.closed) return
    if (activity.kind === 'usage') {
      state.usage = { used: activity.used, size: activity.size }
      return
    }
    const turn = state.turn
    if (turn === null || turn.settled) return
    const task = turn.task
    if (activity.kind === 'text') {
      turn.text += activity.text
      task.onText?.(activity.text)
    } else if (activity.kind === 'thought') {
      task.onThought?.(activity.text)
    } else if (activity.kind === 'tool-activity') {
      forwardBuiltinActivity(state, task, activity)
    }
  }

  /** MCP tools/call → 挂起并请 DSH 以原生 tool-call 执行。 */
  function createBridgeExecutor(state) {
    return function executeBridgeTool(name, args) {
      if (state.closed || state.dead) {
        return Promise.resolve({ content: [{ type: 'text', text: 'Error: Task 会话不可用' }], isError: true })
      }
      const id = `dsh_doubao_${randomUUID()}`
      const rawArgs = JSON.stringify(args ?? {})
      return new Promise(resolve => {
        const turn = state.turn
        if (turn === null || turn.settled || typeof turn.task.onToolCall !== 'function') {
          resolve({ content: [{ type: 'text', text: 'Error: 当前没有活动的 DSH 回合' }], isError: true })
          return
        }
        state.pending.set(id, { id, name, resolve })
        try {
          turn.task.onToolCall({ id, name, arguments: rawArgs })
        } catch (error) {
          warn(`发送原生 tool-call 失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (turn.toolCallTimer) clearTimeout(turn.toolCallTimer)
        turn.toolCallTimer = setTimeout(() => {
          settleTurn(state, {
            ok: true,
            text: '',
            errors: [],
            code: '',
            logId: '',
            aborted: false,
            timedOut: false,
            toolCalls: true,
            ...(state.usage !== undefined ? { usage: state.usage } : {}),
          })
        }, TOOL_CALL_SETTLE_MS)
        touchIdle(state)
      })
    }
  }

  /** 在 MCP 工具结果末尾追加旁白提醒（不影响 DSH 侧保存的工具结果，只影响模型下一段上下文）。 */
  function withNarrationReminder(result) {
    if (getConfig().thinkingNarration === false) return result
    const content = Array.isArray(result?.content) ? [...result.content] : []
    content.push({ type: 'text', text: NARRATION_REMINDER })
    return { ...result, content }
  }

  async function runOne(task) {
    const resumable = findResumableSession(task.messages)
    if (resumable !== undefined) {
      const { state, results } = resumable
      // 续接：把 DSH 的工具结果回填给挂起的 MCP 调用，等待同一 Task 继续产出。
      const promise = beginTurn(state, task)
      state.session?.touch?.()
      for (const [id, result] of results) {
        const entry = state.pending.get(id)
        if (entry === undefined) continue
        state.pending.delete(id)
        entry.resolve(withNarrationReminder(result))
      }
      touchIdle(state)
      return await promise
    }

    // 新轮次：用完整历史开一条新的 Task 会话。已有的其他会话（例如另一个对话的
    // 挂起工具调用）不关闭，等它自己的结果回来续接或闲置超时回收。
    const turn = {
      settled: false,
      resolve: undefined,
      task,
      text: '',
      toolCallTimer: undefined,
    }
    /** @type {NativeSession} */
    const state = {
      session: undefined,
      bridge: undefined,
      pending: new Map(),
      turn,
      idleTimer: undefined,
      dead: false,
      closed: false,
      internalToolIds: new Set(),
      genericCallIds: new Set(),
      usage: undefined,
    }
    const promise = new Promise(resolve => { turn.resolve = resolve })
    sessions.add(state)
    touchIdle(state)
    // 异步启动，不阻塞对外吞错链路；runTask 等本轮首次产出（工具调用或最终回答）。
    // 兜底捕获 try 之前的意外异常，避免 turn 永远不 settle。
    void startSessionAndPrompt(state, task).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 原生桥接启动失败：${message}`)
      if (state.closed) return
      state.dead = true
      settleTurn(state, { ok: false, text: '', errors: [message], code: 'ACP_ERROR', logId: '', aborted: false, timedOut: false })
      closeSession(state, 'error')
    })
    return await promise
  }

  return {
    runTask: task => currentQueue().run(() => runOne(task)),
    dispose: () => {
      for (const state of [...sessions]) closeSession(state, 'dispose')
    },
  }
}

/** 把插件的 permissionMode 映射到 ACP 的 permission mode。 */
function mapPermissionMode(mode) {
  if (mode === 'always_allow') return 'bypass_permissions'
  if (mode === 'ask_always') return 'default'
  return 'auto' // ask_risky
}
