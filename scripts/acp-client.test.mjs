import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { openAcpSession, normalizeSessionUpdate, normalizeStopReason, selectPermissionOutcome } from '../lib/acp-client.js'

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fake-acp-server.mjs')

test('normalizeSessionUpdate：文本/推理/工具活动归一化', () => {
  assert.deepEqual(
    normalizeSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } }),
    [{ kind: 'text', text: '你好' }],
  )
  assert.deepEqual(
    normalizeSessionUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } }),
    [{ kind: 'thought', text: '思考中' }],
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

test('normalizeSessionUpdate：usage_update 归一化为上下文用量，非法数值忽略', () => {
  assert.deepEqual(
    normalizeSessionUpdate({ sessionUpdate: 'usage_update', used: 13050, size: 300000 }),
    [{ kind: 'usage', used: 13050, size: 300000 }],
  )
  assert.deepEqual(normalizeSessionUpdate({ sessionUpdate: 'usage_update', used: 0, size: 256000 }), [{ kind: 'usage', used: 0, size: 256000 }])
  assert.deepEqual(normalizeSessionUpdate({ sessionUpdate: 'usage_update', used: -1, size: 300000 }), [])
  assert.deepEqual(normalizeSessionUpdate({ sessionUpdate: 'usage_update', used: 10, size: 0 }), [])
  assert.deepEqual(normalizeSessionUpdate({ sessionUpdate: 'usage_update' }), [])
})

test('normalizeStopReason：finish 语义', () => {
  assert.deepEqual(normalizeStopReason({ stopReason: 'end_turn' }), { kind: 'stop' })
  assert.deepEqual(normalizeStopReason({ stopReason: 'cancelled' }), { kind: 'aborted' })
  assert.deepEqual(normalizeStopReason({ stopReason: 'refusal' }), { kind: 'error', message: '模型拒绝了请求' })
})

test('selectPermissionOutcome：按服务端提供的 options 选 allow_once/reject_once，不写死 allow_always', () => {
  const params = {
    options: [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ],
  }
  assert.deepEqual(selectPermissionOutcome(params, true), { outcome: 'selected', optionId: 'allow_once' })
  assert.deepEqual(selectPermissionOutcome(params, false), { outcome: 'selected', optionId: 'reject_once' })
  // 同时提供 allow_once 与 allow_always 时优先单次放行
  assert.deepEqual(selectPermissionOutcome({
    options: [
      { optionId: 'allow_always', kind: 'allow_always' },
      { optionId: 'allow_once', kind: 'allow_once' },
    ],
  }, true), { outcome: 'selected', optionId: 'allow_once' })
  // 缺少 options 时保持旧默认值
  assert.deepEqual(selectPermissionOutcome({}, true), { outcome: 'selected', optionId: 'allow_always' })
  assert.deepEqual(selectPermissionOutcome({}, false), { outcome: 'selected', optionId: 'reject' })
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
    assert.deepEqual(activities.map(a => a.kind), ['thought', 'text', 'tool-activity'])
    assert.equal(activities[0].text, '先想想')
    assert.equal(activities[1].text, '你好')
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

/** 临时开启假 ACP 服务的请求日志，返回读取与清理函数。 */
async function withFakeAcpLog(fn) {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'fake-acp-'))
  const file = join(dir, 'log.jsonl')
  process.env.FAKE_ACP_LOG = file
  const read = () => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  try {
    await fn(read)
  } finally {
    delete process.env.FAKE_ACP_LOG
    rmSync(dir, { recursive: true, force: true })
  }
}

test('openAcpSession：--model / --effort 透传给 doubao acp serve', async () => {
  await withFakeAcpLog(async (read) => {
    const session = await openAcpSession({
      command: FAKE_SERVER,
      cwd: process.cwd(),
      permissionMode: 'default',
      model: 'person-deepseek-v4-1-flash-261017',
      effort: 'high',
      timeoutMs: 8000,
    })
    try {
      await session.start()
    } finally {
      session.close()
    }
    const entries = read()
    const argvEntry = entries.find(e => e.type === 'argv')
    assert.ok(argvEntry, '假服务应记录启动 argv')
    const argv = argvEntry.argv
    assert.deepEqual(argv.slice(0, 4), ['acp', 'serve', '--permission-mode', 'default'])
    assert.equal(argv[argv.indexOf('--model') + 1], 'person-deepseek-v4-1-flash-261017')
    assert.equal(argv[argv.indexOf('--effort') + 1], 'high')
  })
})

test('openAcpSession：未指定模型/强度时不追加 --model / --effort', async () => {
  await withFakeAcpLog(async (read) => {
    const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000 })
    try {
      await session.start()
    } finally {
      session.close()
    }
    const argv = read().find(e => e.type === 'argv').argv
    assert.equal(argv.includes('--model'), false)
    assert.equal(argv.includes('--effort'), false)
  })
})

test('openAcpSession：setModel / setEffort 发送 session/set_model 与 session/set_config_option', async () => {
  await withFakeAcpLog(async (read) => {
    const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000 })
    try {
      await session.start()
      await session.setModel('person-kimi-k3-1-pro-261111')
      await session.setEffort('xhigh')
    } finally {
      session.close()
    }
    const requests = read().filter(e => e.type === 'request')
    const setModelReq = requests.find(e => e.method === 'session/set_model')
    assert.deepEqual(setModelReq.params, { sessionId: 'sess-1', modelId: 'person-kimi-k3-1-pro-261111' })
    const setEffortReq = requests.find(e => e.method === 'session/set_config_option')
    assert.deepEqual(setEffortReq.params, { sessionId: 'sess-1', configId: 'effort', value: 'xhigh' })
  })
})

test('openAcpSession：setModel 切到未知模型时抛出 ACP 错误', async () => {
  const session = await openAcpSession({ command: FAKE_SERVER, cwd: process.cwd(), timeoutMs: 8000 })
  try {
    await session.start()
    await assert.rejects(() => session.setModel('unknown-model'), /Unknown model/)
  } finally {
    session.close()
  }
})
