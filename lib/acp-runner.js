/**
 * ACP 运行器：把一次「ACP 会话 + 工具桥接」封装成与 cli.runTask 同形的调用，
 * 供 adapter 在 transport=acp 时替换调用通道。
 *
 * 每次调用：
 *   1. 从 DSH 工具运行时收集本次可用的工具 schema（经白名单过滤）；
 *   2. 创建宿主侧 socket 工具桥接；
 *   3. 打开 doubao acp serve，session/new 注入 stdio MCP server（带 socket 路径 env）；
 *   4. session/prompt 期间把事件按序抛给 onText / onThought / onActivity；
 *   5. 收尾关闭桥接与子进程。
 *
 * 每轮都是全新会话（无状态）：DSH 提供完整对话历史，不做 CLI 会话续接。
 *
 * @module dsh-connect-doubao-cli/acp-runner
 */

import { openAcpSession, normalizeStopReason } from './acp-client.js'
import { createToolBridge } from './tool-bridge.js'
import { collectToolSchemas, createDshToolExecutor } from './dsh-tool-runtime.js'
import { TaskQueue } from './cli.js'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const MCP_SERVER_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio-server.js')

/**
 * 创建 ACP 运行器。
 *
 * @param {{
 *   getConfig: () => object,
 *   getToolsService?: () => any,
 *   toolsService?: any,
 *   log?: { warn?: Function, info?: Function },
 * }} deps
 */
export function createAcpRunner({ getConfig, getToolsService, toolsService: fixedToolsService, log = {} }) {
  const toolsServiceOf = typeof getToolsService === 'function' ? getToolsService : () => fixedToolsService
  // 必须绑定 this：DSH 的 ctx.logger 是依赖 this 的可调用服务（logger.warn 内部走 this()），
  // 解构后裸调会抛 "this is not a function"。
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}
  const info = typeof log.info === 'function' ? log.info.bind(log) : () => {}

  // 与旧 cli 通道共用并发上限语义：单账号建议串行，避免多开 ACP 会话互相干扰。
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

  async function runOne(task) {
    const config = getConfig()
    const command = config.cliPath !== '' ? config.cliPath : 'doubao'
    const cwd = config.workspace !== '' ? config.workspace : process.cwd()

    // 工具桥接：仅在启用且拿到工具运行时才建立。
    const toolsService = toolsServiceOf()
    let bridge
    let mcpServers = []
    if (config.toolBridgeEnabled && toolsService !== null && toolsService !== undefined) {
      const schemas = collectToolSchemas(toolsService)
      const executor = createDshToolExecutor(toolsService, { signal: task.signal, log })
      try {
        bridge = await createToolBridge({
          tools: schemas,
          whitelist: config.toolWhitelist,
          execute: executor,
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
            // 会把 MCP server 当 GUI 启动（单实例锁下直接退出），CLI 侧报
            // "MCP server startup failed"。普通 Node 运行时会忽略该变量。
            { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          ],
        }]
      } catch (error) {
        warn(`建立工具桥接失败，本轮不注入 DSH 工具：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const activities = []
    let session
    try {
      session = await openAcpSession({
        command,
        cwd,
        mcpServers,
        permissionMode: mapPermissionMode(config.permissionMode),
        model: task.model,
        effort: task.effort,
        signal: task.signal,
        timeoutMs: config.timeoutSeconds * 1000,
        onActivity: (activity) => {
          activities.push(activity)
          if (activity.kind === 'text') task.onText?.(activity.text)
          else if (activity.kind === 'thought') task.onThought?.(activity.text)
          else task.onActivity?.(activity)
        },
        onPermissionRequest: () => true, // 真正审批在 DSH 工具执行时由 ctx.tools.execute 完成
        log,
      })
      await session.start()
      // 启动参数只决定新会话的初始模型；再按本轮 DSH 传入的模型/强度显式对齐一次。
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
      const result = await session.prompt(task.prompt)
      const finish = normalizeStopReason(result)
      const ok = finish.kind !== 'aborted' && finish.kind !== 'error'
      return {
        ok,
        text: activities.filter(a => a.kind === 'text').map(a => a.text).join(''),
        errors: ok ? [] : [finish.message ?? '调用被中止或拒绝'],
        code: ok ? '' : finish.kind.toUpperCase(),
        logId: '',
        aborted: finish.kind === 'aborted' || Boolean(task.signal?.aborted),
        timedOut: false,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 调用失败：${message}`)
      return {
        ok: false,
        text: activities.filter(a => a.kind === 'text').map(a => a.text).join(''),
        errors: [message],
        code: 'ACP_ERROR',
        logId: '',
        aborted: Boolean(task.signal?.aborted),
        timedOut: /超时/.test(message),
      }
    } finally {
      try { session?.close() } catch { /* 已关闭 */ }
      try { bridge?.close() } catch { /* 已关闭 */ }
    }
  }

  return {
    runTask: task => currentQueue().run(() => runOne(task)),
  }
}

/** 把插件的 permissionMode 映射到 ACP 的 permission mode。 */
function mapPermissionMode(mode) {
  if (mode === 'always_allow') return 'bypass_permissions'
  if (mode === 'ask_always') return 'default'
  return 'auto' // ask_risky
}
