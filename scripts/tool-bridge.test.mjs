import test from 'node:test'
import assert from 'node:assert/strict'
import { filterTools, handleBridgeRequest, normalizeExecutionResult, createToolBridge, buildMcpServerEnv } from '../lib/tool-bridge.js'

const SCHEMAS = [
  { name: 'bash', description: '执行命令', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'bad' },
]

test('filterTools：白名单过滤与 schema 归一化', () => {
  const all = filterTools(SCHEMAS, [])
  assert.deepEqual(all.map(t => t.name), ['bash', 'read', 'bad'])
  assert.deepEqual(all[0].inputSchema, SCHEMAS[0].parameters)
  assert.deepEqual(all[2].inputSchema, { type: 'object', properties: {} })
  const limited = filterTools(SCHEMAS, ['read'])
  assert.deepEqual(limited.map(t => t.name), ['read'])
})

test('handleBridgeRequest：tools/list 返回清单', async () => {
  const res = await handleBridgeRequest(
    { id: 1, method: 'tools/list' },
    { tools: SCHEMAS, whitelist: [], execute: async () => ({}) },
  )
  assert.equal(res.result.tools.length, 3)
})

test('handleBridgeRequest：tools/call 成功转发', async () => {
  let called
  const res = await handleBridgeRequest(
    { id: 2, method: 'tools/call', params: { name: 'bash', arguments: { command: 'ls' } } },
    {
      tools: SCHEMAS,
      whitelist: [],
      execute: async (name, args) => { called = { name, args }; return { content: [{ type: 'text', text: 'ok' }], isError: false } },
    },
  )
  assert.deepEqual(called, { name: 'bash', args: { command: 'ls' } })
  assert.equal(res.result.isError, false)
  assert.equal(res.result.content[0].text, 'ok')
})

test('handleBridgeRequest：未知工具与白名单外工具以 isError 回写', async () => {
  const res1 = await handleBridgeRequest({ id: 1, method: 'tools/call', params: {} }, { tools: SCHEMAS, whitelist: [], execute: async () => ({}) })
  assert.equal(res1.result.isError, true)
  const res2 = await handleBridgeRequest(
    { id: 2, method: 'tools/call', params: { name: 'bash', arguments: {} } },
    { tools: SCHEMAS, whitelist: ['read'], execute: async () => ({}) },
  )
  assert.equal(res2.result.isError, true)
})

test('handleBridgeRequest：execute 抛错转 isError，不抛出', async () => {
  const res = await handleBridgeRequest(
    { id: 3, method: 'tools/call', params: { name: 'bash', arguments: {} } },
    { tools: SCHEMAS, whitelist: [], execute: async () => { throw new Error('boom') } },
  )
  assert.equal(res.result.isError, true)
  assert.match(res.result.content[0].text, /boom/)
})

test('normalizeExecutionResult：文本/结构化块归一化', () => {
  assert.deepEqual(
    normalizeExecutionResult({ content: [{ type: 'text', text: 'A' }, { foo: 'bar' }], isError: false }),
    { content: [{ type: 'text', text: 'A' }, { type: 'text', text: '{"foo":"bar"}' }], isError: false },
  )
  assert.deepEqual(normalizeExecutionResult({ text: 'fallback', isError: true }), { content: [{ type: 'text', text: 'fallback' }], isError: true })
})

test('buildMcpServerEnv：透传宿主环境并注入桥接变量（helper 会清空子进程宿主环境）', () => {
  process.env.DSH_TEST_ENV_PROBE = 'abc'
  try {
    const env = buildMcpServerEnv('\\\\.\\pipe\\dsh-test', { EXTRA_VAR: '7' })
    assert.ok(Array.isArray(env))
    assert.ok(env.every(entry => typeof entry.name === 'string' && typeof entry.value === 'string' && entry.name !== ''))
    const map = Object.fromEntries(env.map(entry => [entry.name, entry.value]))
    assert.equal(map.DSH_TOOL_BRIDGE_SOCKET, '\\\\.\\pipe\\dsh-test')
    assert.equal(map.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(map.DSH_TEST_ENV_PROBE, 'abc')
    assert.equal(map.EXTRA_VAR, '7')
    const upperKeys = Object.keys(map).map(key => key.toUpperCase())
    assert.ok(upperKeys.includes('PATH'), '必须透传 PATH，否则子进程 Node 起不来')
    assert.ok(!Object.keys(map).some(key => key.startsWith('=')), 'Windows CMD 隐藏变量不能透传')
  } finally {
    delete process.env.DSH_TEST_ENV_PROBE
  }
})

test('createToolBridge：socket 端到端 tools/list 与 tools/call', async () => {
  const bridge = await createToolBridge({
    tools: SCHEMAS,
    whitelist: [],
    execute: async (name, args) => ({ content: [{ type: 'text', text: `ran ${name} ${args.x}` }], isError: false }),
  })
  try {
    const net = await import('node:net')
    const reply = await new Promise((resolve, reject) => {
      const socket = net.createConnection(bridge.socketPath)
      socket.setEncoding('utf8')
      let buf = ''
      socket.on('connect', () => socket.write(`${JSON.stringify({ id: 7, method: 'tools/call', params: { name: 'bash', arguments: { x: 1 } } })}\n`))
      socket.on('data', (c) => {
        buf += c
        const i = buf.indexOf('\n')
        if (i >= 0) { resolve(JSON.parse(buf.slice(0, i))); socket.end() }
      })
      socket.on('error', reject)
    })
    assert.equal(reply.id, 7)
    assert.equal(reply.result.content[0].text, 'ran bash 1')
  } finally {
    bridge.close()
  }
})
