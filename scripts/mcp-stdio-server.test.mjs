import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createToolBridge } from '../lib/tool-bridge.js'

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'mcp-stdio-server.js')

function startMcpServer(env) {
  const child = spawn(process.execPath, [SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    windowsHide: true,
  })
  let buffer = ''
  const waiters = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      const msg = JSON.parse(line)
      const waiter = waiters.get(msg.id)
      if (waiter === undefined) continue
      waiters.delete(msg.id)
      waiter(msg)
    }
  })
  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP 请求 ${method} 超时`)), 5000)
    waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  return { child, request, stop: () => child.kill() }
}

test('mcp-stdio-server：豆包扩展 discover 回 method-not-found，initialize 不依赖桥接，tools/list 与 tools/call 走桥接', async () => {
  const bridge = await createToolBridge({
    tools: [{ name: 'probe_echo', description: '回显', parameters: { type: 'object', properties: { msg: { type: 'string' } } } }],
    execute: async (name, args) => ({ content: [{ type: 'text', text: `ECHO:${name}:${args.msg}` }], isError: false }),
  })
  const server = startMcpServer({ DSH_TOOL_BRIDGE_SOCKET: bridge.socketPath })
  try {
    const init = await server.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.equal(init.result.serverInfo.name, 'dsh-tool-bridge')
    assert.equal(init.result.capabilities.tools.listChanged, false)

    const discover = await server.request(2, 'server/discover', {})
    assert.equal(discover.error.code, -32601)

    const listed = await server.request(3, 'tools/list', {})
    assert.deepEqual(listed.result.tools.map(tool => tool.name), ['probe_echo'])
    assert.deepEqual(listed.result.tools[0].inputSchema, { type: 'object', properties: { msg: { type: 'string' } } })

    const called = await server.request(4, 'tools/call', { name: 'probe_echo', arguments: { msg: 'HELLO' } })
    assert.equal(called.result.isError, false)
    assert.equal(called.result.content[0].text, 'ECHO:probe_echo:HELLO')
  } finally {
    server.stop()
    bridge.close()
  }
})

test('mcp-stdio-server：桥接不可达时 initialize 仍成功，tools/list 以错误回写', async () => {
  const server = startMcpServer({ DSH_TOOL_BRIDGE_SOCKET: '\\\\.\\pipe\\dsh-not-exist-test' })
  try {
    const init = await server.request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    assert.equal(init.result.serverInfo.name, 'dsh-tool-bridge')
    const listed = await server.request(2, 'tools/list', {})
    assert.equal(listed.error.code, -32603)
  } finally {
    server.stop()
  }
})
