#!/usr/bin/env node
/**
 * stdio MCP server 子进程：豆包 ACP 的 doubao_mcp_helper 通过 stdio 启动它。
 *
 * 最小 MCP 协议实现 + 豆包扩展：
 *   - server/discover（非标准）→ 返回 method-not-found，触发 helper 回退标准 MCP 握手（POC 实证）；
 *   - initialize / notifications/initialized / tools/list / tools/call → 标准 MCP；
 *   - tools/list 与 tools/call 通过本地 IPC（Windows 命名管道 / Unix socket）转发给宿主侧 tool-bridge。
 *
 * IPC 路径由环境变量 DSH_TOOL_BRIDGE_SOCKET 传入（session/new 的 mcpServers env）。
 * 注意：initialize 阶段不能依赖 IPC 连接，否则宿主侧桥接稍慢或不可达会让 MCP server 启动失败；
 * 因此 IPC 连接延迟到第一次 tools/list 或 tools/call 时才建立。
 *
 * @module dsh-connect-doubao-cli/mcp-stdio-server
 */

import net from 'node:net'

const SOCKET = typeof process.env.DSH_TOOL_BRIDGE_SOCKET === 'string'
  ? process.env.DSH_TOOL_BRIDGE_SOCKET
  : ''

let nextIpcId = 1
/** @type {Map<number, { resolve: Function, reject: Function }>} */
const ipcPending = new Map()
let ipcSocket
let ipcBuffer = ''
let ipcConnecting

function connectBridge() {
  if (ipcSocket !== undefined) return Promise.resolve(ipcSocket)
  if (ipcConnecting !== undefined) return ipcConnecting
  ipcConnecting = new Promise((resolve, reject) => {
    if (SOCKET === '') {
      ipcConnecting = undefined
      reject(new Error('缺少 DSH_TOOL_BRIDGE_SOCKET'))
      return
    }
    const socket = net.createConnection(SOCKET)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      ipcSocket = socket
      resolve(socket)
    })
    socket.on('data', (chunk) => {
      ipcBuffer += chunk
      let index
      while ((index = ipcBuffer.indexOf('\n')) >= 0) {
        const line = ipcBuffer.slice(0, index).trim()
        ipcBuffer = ipcBuffer.slice(index + 1)
        if (line === '') continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        const entry = ipcPending.get(msg.id)
        if (entry === undefined) continue
        ipcPending.delete(msg.id)
        if (msg.error !== undefined) entry.reject(new Error(msg.error.message || '桥接错误'))
        else entry.resolve(msg.result)
      }
    })
    socket.on('error', (error) => {
      ipcConnecting = undefined
      if (ipcSocket === socket) ipcSocket = undefined
      for (const entry of ipcPending.values()) entry.reject(error)
      ipcPending.clear()
      reject(error)
    })
    socket.on('close', () => {
      ipcConnecting = undefined
      if (ipcSocket === socket) ipcSocket = undefined
      for (const entry of ipcPending.values()) entry.reject(new Error('工具桥接已断开'))
      ipcPending.clear()
    })
  })
  return ipcConnecting
}

async function bridgeCall(method, params) {
  const socket = await connectBridge()
  return await new Promise((resolve, reject) => {
    const id = nextIpcId++
    ipcPending.set(id, { resolve, reject })
    socket.write(`${JSON.stringify({ id, method, params })}\n`)
  })
}

const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)

function handleMcp(msg) {
  const method = typeof msg.method === 'string' ? msg.method : ''
  if (method === 'server/discover') {
    // 关键：对豆包扩展方法返回 method-not-found，触发 helper 回退标准 MCP 握手。
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
    return
  }
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-tool-bridge', version: '1.0' },
    } })
    return
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return // 通知无需答复
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (method === 'tools/list') {
    bridgeCall('tools/list', {}).then((result) => {
      send({ jsonrpc: '2.0', id: msg.id, result })
    }).catch((error) => {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(error) } })
    })
    return
  }
  if (method === 'tools/call') {
    bridgeCall('tools/call', msg.params ?? {}).then((result) => {
      send({ jsonrpc: '2.0', id: msg.id, result })
    }).catch((error) => {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `Error: ${String(error)}` }], isError: true } })
    })
    return
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

process.stdin.setEncoding('utf8')
let stdinBuffer = ''
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk
  let index
  while ((index = stdinBuffer.indexOf('\n')) >= 0) {
    const line = stdinBuffer.slice(0, index).trim()
    stdinBuffer = stdinBuffer.slice(index + 1)
    if (line === '') continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    handleMcp(msg)
  }
})
// 宿主（豆包 MCP helper / 桥接）关闭 stdin 后退出，避免残留进程占着 IPC 连接。
process.stdin.on('end', () => {
  try { ipcSocket?.destroy() } catch { /* 已关闭 */ }
  process.exit(0)
})
