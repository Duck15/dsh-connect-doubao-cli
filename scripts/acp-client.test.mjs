import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { openAcpSession, normalizeSessionUpdate, normalizeStopReason } from '../lib/acp-client.js'

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fake-acp-server.mjs')

test('normalizeSessionUpdate：文本/推理/工具活动归一化', () => {
  assert.deepEqual(
    normalizeSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } }),
    [{ kind: 'text', text: '你好' }],
  )
  assert.deepEqual(
    normalizeSessionUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } }),
    [{ kind: 'reasoning', text: '思考中' }],
  )
  const tool = normalizeSessionUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    title: '列目录',
    kind: 'read',
    status: 'in_progress',
    content: [{ type: 'content', content: { type: 'text', text: 'ls -la' } }],
  })
  assert.equal(tool.length, 1)
  assert.equal(tool[0].kind, 'tool-activity')
  assert.equal(tool[0].phase, 'call')
  assert.equal(tool[0].text, 'ls -la')
  assert.deepEqual(normalizeSessionUpdate({ sessionUpdate: 'available_commands_update' }), [])
})

test('normalizeStopReason：finish 语义', () => {
  assert.deepEqual(normalizeStopReason({ stopReason: 'end_turn' }), { kind: 'stop' })
  assert.deepEqual(normalizeStopReason({ stopReason: 'cancelled' }), { kind: 'aborted' })
  assert.deepEqual(normalizeStopReason({ stopReason: 'refusal' }), { kind: 'error', message: '模型拒绝了请求' })
})

test('openAcpSession：握手 → session/new → prompt，活动按序推送', async () => {
  const activities = []
  const session = await openAcpSession({
    command: FAKE_SERVER,
    cwd: process.cwd(),
    timeoutMs: 8000,
    onActivity: (a) => activities.push(a),
    log: { warn: () => {} },
  })
  try {
    const sid = await session.start()
    assert.equal(sid, 'sess-1')
    const result = await session.prompt('测试')
    assert.equal(result.stopReason, 'end_turn')
    assert.deepEqual(activities.map(a => a.kind), ['text', 'tool-activity'])
    assert.equal(activities[0].text, '你好')
  } finally {
    session.close()
  }
})

test('openAcpSession：session/load 失效时回退到新会话', async () => {
  const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000 })
  try {
    const sid = await session.start({ loadSessionId: 'stale' })
    assert.equal(sid, 'sess-1') // load 失败 → 回退 new
  } finally {
    session.close()
  }
})

test('openAcpSession：session/load 有效时直接续接', async () => {
  const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000 })
  try {
    const sid = await session.start({ loadSessionId: 'valid-existing' })
    assert.equal(sid, 'valid-existing')
  } finally {
    session.close()
  }
})

test('openAcpSession：权限审批回调被调用且拒绝不挂起', async () => {
  let permissionCalls = 0
  const session = await openAcpSession({
    command: FAKE_SERVER,
    cwd: process.cwd(),
    timeoutMs: 8000,
    onPermissionRequest: () => { permissionCalls += 1; return false },
  })
  try {
    await session.start()
    const result = await session.prompt('测试')
    assert.equal(result.stopReason, 'end_turn')
    await new Promise(r => setTimeout(r, 100))
    assert.equal(permissionCalls, 1)
  } finally {
    session.close()
  }
})

test('openAcpSession：abort 信号触发后会话关闭', async () => {
  const controller = new AbortController()
  const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000, signal: controller.signal })
  await session.start()
  controller.abort()
  await new Promise(r => setTimeout(r, 100))
  assert.equal(session.isClosed(), true)
})
