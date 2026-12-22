/**
 * 工具桥接宿主侧：把 DSH 工具集通过一个本地 unix socket 暴露给豆包 ACP 的
 * stdio MCP server 子进程。
 *
 * 为什么需要 IPC：MCP server 由豆包内置 helper 以独立进程启动（ACP 强制
 * stdio command+args），而 ctx.tools 在 DSH 宿主进程内。子进程无法直接调用
 * 宿主的工具运行时，故用 unix domain socket 做请求-响应桥接。
 *
 * 每个 ACP 会话（一次 doubao acp serve）对应一个 bridge 实例：持有本次请求
 * 可用的工具 schema 与执行函数。tools/list 返回 schema（经白名单过滤），
 * tools/call 转发到注入的 execute 回调，结果以 MCP 形态回写。
 *
 * @module dsh-connect-doubao-cli/tool-bridge
 */

import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 一次请求-响应的最大字节数，防异常输出撑爆内存。 */
const MAX_FRAME = 4 * 1024 * 1024

/**
 * IPP 协议：每个请求/响应是 JSON + 换行。这里给出纯函数，便于单测。
 * 请求：{ id, method:'tools/list'|'tools/call', params? }
 * 响应：{ id, result? } 或 { id, error? }
 */

/**
 * 按白名单过滤工具 schema。
 * @param {Array<{name:string,description?:string,parameters?:object}>} tools
 * @param {string[]} whitelist - 空数组表示不过滤（暴露全部）。
 * @returns {Array<object>}
 */
export function filterTools(tools, whitelist) {
  if (!Array.isArray(tools)) return []
  const allow = Array.isArray(whitelist) && whitelist.length > 0 ? new Set(whitelist) : undefined
  return tools
    .filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tool.name !== '')
    .filter(tool => allow === undefined || allow.has(tool.name))
    .map(tool => ({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      inputSchema: tool.parameters !== null && typeof tool.parameters === 'object'
        ? tool.parameters
        : { type: 'object', properties: {} },
    }))
}

/**
 * 处理一条 IPC 请求，返回 IPC 响应（不含 id 包装的 result/error 体由调用方补 id）。
 * @param {Record<string, any>} request
 * @param {{ tools: Array<object>, whitelist: string[], execute: Function }} context
 * @returns {Promise<{ result?: any, error?: { code: number, message: string } }>}
 */
export async function handleBridgeRequest(request, context) {
  const method = typeof request?.method === 'string' ? request.method : ''
  if (method === 'tools/list') {
    return { result: { tools: filterTools(context.tools, context.whitelist) } }
  }
  if (method === 'tools/call') {
    const name = typeof request.params?.name === 'string' ? request.params.name : ''
    const args = request.params?.arguments !== null && typeof request.params?.arguments === 'object'
      ? request.params.arguments
      : {}
    if (name === '') {
      return { result: { content: [{ type: 'text', text: 'Error: 缺少工具名' }], isError: true } }
    }
    const allowed = context.whitelist
    if (Array.isArray(allowed) && allowed.length > 0 && !allowed.includes(name)) {
      return { result: { content: [{ type: 'text', text: `Error: 工具 ${name} 不在白名单内` }], isError: true } }
    }
    try {
      const outcome = await context.execute(name, args)
      return { result: normalizeExecutionResult(outcome) }
    } catch (error) {
      return { result: { content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }], isError: true } }
    }
  }
  return { error: { code: -32601, message: `未知方法 ${method}` } }
}

/**
 * 把 DSH 工具执行结果归一化为 MCP tools/call 结果。
 * DSH: { isError, content: ContentBlock[] }（content 块含 text/image 等）。
 */
export function normalizeExecutionResult(outcome) {
  if (outcome === null || typeof outcome !== 'object') {
    return { content: [{ type: 'text', text: String(outcome ?? '') }], isError: false }
  }
  const blocks = Array.isArray(outcome.content) ? outcome.content : []
  const content = blocks.map(block => {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      return { type: 'text', text: block.text }
    }
    if (block !== null && typeof block === 'object' && 'text' in block && typeof block.text === 'string') {
      return { type: 'text', text: block.text }
    }
    try { return { type: 'text', text: JSON.stringify(block) } } catch { return { type: 'text', text: String(block) } }
  })
  if (content.length === 0 && typeof outcome.text === 'string' && outcome.text !== '') {
    content.push({ type: 'text', text: outcome.text })
  }
  return { content, isError: outcome.isError === true }
}

/**
 * 构造传给 ACP mcpServers[].env 的环境变量表（ACP 要求 [{ name, value }] 数组）。
 *
 * 豆包内置的 MCP helper 启动 stdio 子进程时会清空宿主环境（实测子进程只剩显式
 * 传入的 env）。因此必须把宿主环境显式透传：否则 Node/Electron 缺少 PATH、
 * SystemRoot、APPDATA 等基础变量，进程无法启动，CLI 侧报
 * "MCP server startup failed"（HELPER_UNAVAILABLE）。
 * 另外注入桥接 socket 路径与 ELECTRON_RUN_AS_NODE=1（桌面端 DSH 的
 * process.execPath 是 Electron 本体，不加该变量会被当作 GUI 启动）。
 *
 * @param {string} socketPath - 宿主侧工具桥接的 IPC 路径。
 * @param {Record<string, string>} [extra] - 额外覆盖/追加的变量。
 * @returns {Array<{ name: string, value: string }>}
 */
export function buildMcpServerEnv(socketPath, extra = {}) {
  /** @type {Map<string, string>} */
  const entries = new Map()
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || name === '') continue
    // Windows 的 CMD 隐藏变量（如 "=C:"）不能作为普通环境变量透传。
    if (process.platform === 'win32' && name.startsWith('=')) continue
    entries.set(name, String(value))
  }
  entries.set('DSH_TOOL_BRIDGE_SOCKET', socketPath)
  entries.set('ELECTRON_RUN_AS_NODE', '1')
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) continue
    entries.set(name, String(value))
  }
  return [...entries].map(([name, value]) => ({ name, value }))
}

/**
 * 创建一个工具桥接（unix socket server）。
 *
 * @param {{
 *   tools: Array<object>,
 *   whitelist?: string[],
 *   execute: (name: string, args: object) => Promise<{ content?: any[], isError?: boolean, text?: string }>,
 *   socketPath?: string,
 *   log?: { warn?: Function },
 * }} options
 * @returns {Promise<{ socketPath: string, close: () => void }>}
 */
export async function createToolBridge(options) {
  const execute = typeof options.execute === 'function' ? options.execute : async () => ({
    content: [{ type: 'text', text: 'Error: 工具执行未配置' }],
    isError: true,
  })
  const whitelist = Array.isArray(options.whitelist) ? options.whitelist : []
  // 绑定 this：DSH 的 logger 方法依赖 this，解构后裸调会抛 "this is not a function"。
  const warn = typeof options.log?.warn === 'function' ? options.log.warn.bind(options.log) : () => {}
  const socketPath = typeof options.socketPath === 'string' && options.socketPath !== ''
    ? options.socketPath
    : (process.platform === 'win32'
      ? `\\\\.\\pipe\\dsh-doubao-tools-${process.pid}-${randomBytes(6).toString('hex')}.sock`
      : join(tmpdir(), `dsh-doubao-tools-${process.pid}-${randomBytes(6).toString('hex')}.sock`))

  const context = { tools: options.tools ?? [], whitelist, execute }
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > MAX_FRAME) {
        buffer = ''
        socket.end()
        return
      }
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        let request
        try { request = JSON.parse(line) } catch { continue }
        handleBridgeRequest(request, context).then((response) => {
          const payload = { id: request.id, ...response }
          socket.write(`${JSON.stringify(payload)}\n`)
        }).catch((error) => {
          socket.write(`${JSON.stringify({ id: request.id, error: { code: -32603, message: String(error) } })}\n`)
        })
      }
    })
    socket.on('error', () => { /* 子进程断开属正常 */ })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  return {
    socketPath,
    close() {
      try { server.close() } catch (error) {
        warn(`关闭工具桥接 socket 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}
