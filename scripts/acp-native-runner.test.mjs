import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { createAcpNativeRunner, collectToolResults } from '../lib/acp-native-runner.js'
import { createDoubaoCliAdapter } from '../lib/adapter.js'
import { normalizeConfig } from '../lib/config.js'

// 原生运行器的等待计时器都 unref 了（避免常驻进程不退出）；单测里用保活计时器维持事件循环。
const keepAlive = setInterval(() => {}, 1000)
after(() => clearInterval(keepAlive))

const TOOLS = [
  { name: 'probe_a', description: 'A 工具', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
  { name: 'probe_b', description: 'B 工具', parameters: { type: 'object', properties: { key: { type: 'string' } } } },
]

function createFakeEnv() {
  const state = {
    options: undefined,
    executor: undefined,
    promptCalls: [],
    currentPrompt: undefined,
    sessions: [],
    bridgeClosedCount: 0,
  }
  const openSession = async (options) => {
    state.options = options
    const session = {
      closed: false,
      start: async () => {},
      setModel: async () => {},
      setEffort: async () => {},
      close() { this.closed = true },
      prompt(text) {
        state.promptCalls.push(text)
        let resolvePrompt
        let rejectPrompt
        const promise = new Promise((resolve, reject) => {
          resolvePrompt = resolve
          rejectPrompt = reject
        })
        state.currentPrompt = {
          text,
          emitText: value => options.onActivity?.({ kind: 'text', text: value }),
          emitThought: value => options.onActivity?.({ kind: 'thought', text: value }),
          emitToolActivity: () => options.onActivity?.({
            kind: 'tool-activity', phase: 'call', toolCallId: 'x', title: 'x', status: 'in_progress', text: '',
          }),
          resolve: result => resolvePrompt(result),
          reject: error => rejectPrompt(error),
        }
        return promise
      },
    }
    state.sessions.push(session)
    return session
  }
  const createBridge = async (options) => {
    state.executor = options.execute
    state.bridgeTools = options.tools
    return {
      socketPath: 'fake-socket-path',
      close() { state.bridgeClosedCount += 1 },
    }
  }
  return { state, openSession, createBridge }
}

async function waitFor(check, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function makeRunner(env, overrides = {}) {
  const config = normalizeConfig({
    mode: 'direct',
    toolBridgeEnabled: true,
    workspace: '/tmp',
    permissionMode: 'always_allow',
  })
  const toolsService = {
    getAll: () => TOOLS,
    execute: async () => { throw new Error('原生挂起模式不应在桥接内直接执行') },
  }
  return createAcpNativeRunner({
    getConfig: () => config,
    getToolsService: () => toolsService,
    openSession: env.openSession,
    createBridge: env.createBridge,
    toolSettleMs: 25,
    idleMs: 50_000,
    log: { warn: () => {} },
    ...overrides,
  })
}

test('collectToolResults：提取 tool 结果并兼容 toolCallId 与 source.callId', () => {
  const results = collectToolResults([
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'A' }] },
    { role: 'tool', source: { callId: 'c2' }, content: 'B', isError: true },
    { role: 'assistant', content: [] },
  ])
  assert.equal(results.size, 2)
  assert.deepEqual(results.get('c1'), { content: [{ type: 'text', text: 'A' }], isError: false })
  assert.deepEqual(results.get('c2'), { content: [{ type: 'text', text: 'B' }], isError: true })
})

test('createAcpNativeRunner：挂起原生工具调用，下一轮回填结果并复用同一 ACP 会话', async () => {
  const env = createFakeEnv()
  const runner = makeRunner(env)
  const calls = []
  const thoughts = []
  const texts = []

  const p1 = runner.runTask({
    prompt: 'turn1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn1' }] }],
    onText: value => texts.push(value),
    onThought: value => thoughts.push(value),
    onToolCall: call => calls.push(call),
  })
  await waitFor(() => env.state.currentPrompt !== undefined)
  env.state.currentPrompt.emitThought('先调用工具')
  env.state.currentPrompt.emitToolActivity()
  env.state.executor('probe_a', { key: 'alpha' }).then(result => { env.resultA = result })
  env.state.executor('probe_b', { key: 'beta' }).then(result => { env.resultB = result })
  const out1 = await p1
  assert.equal(out1.ok, true)
  assert.equal(out1.toolCalls, true)
  assert.deepEqual(calls.map(call => call.name), ['probe_a', 'probe_b'])
  assert.match(calls[0].id, /^dsh_doubao_/)
  assert.deepEqual(JSON.parse(calls[0].arguments), { key: 'alpha' })
  assert.deepEqual(thoughts, ['先调用工具'])

  // 注入的 mcpServers 带 bridge socket 与 ELECTRON_RUN_AS_NODE
  const mcp = env.state.options.mcpServers[0]
  assert.equal(mcp.name, 'dsh-tools')
  assert.equal(mcp.command, process.execPath)
  assert.ok(mcp.env.some(item => item.name === 'DSH_TOOL_BRIDGE_SOCKET' && item.value === 'fake-socket-path'))
  assert.ok(mcp.env.some(item => item.name === 'ELECTRON_RUN_AS_NODE' && item.value === '1'))

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'turn1' }] },
    { role: 'assistant', content: calls.map(call => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })) },
    { role: 'tool', toolCallId: calls[0].id, content: [{ type: 'text', text: 'RESULT_A' }] },
    { role: 'tool', toolCallId: calls[1].id, content: [{ type: 'text', text: 'RESULT_B' }] },
  ]
  const p2 = runner.runTask({
    prompt: 'unused',
    messages,
    onText: value => texts.push(value),
    onThought: () => {},
    onToolCall: () => { throw new Error('回填结果后不应再发起工具调用') },
  })
  await waitFor(() => env.resultA !== undefined && env.resultB !== undefined)
  assert.equal(env.resultA.content[0].text, 'RESULT_A')
  assert.equal(env.resultB.content[0].text, 'RESULT_B')
  env.state.currentPrompt.emitText('最终回答')
  env.state.currentPrompt.resolve({ stopReason: 'end_turn' })
  const out2 = await p2
  assert.equal(out2.ok, true)
  assert.equal(out2.toolCalls, undefined)
  assert.equal(out2.text, '最终回答')
  assert.equal(texts.join(''), '最终回答')
  assert.equal(env.state.sessions.length, 1, '续接工具结果应复用同一 ACP 会话')
  assert.equal(env.state.promptCalls.length, 1, '只调用一次 session/prompt')
  assert.equal(env.state.sessions[0].closed, true)
  assert.equal(env.state.bridgeClosedCount, 1)
  runner.dispose()
})

test('createAcpNativeRunner：新用户轮关闭旧会话并用新提示词开新会话', async () => {
  const env = createFakeEnv()
  const runner = makeRunner(env)
  const firstCalls = []
  const p1 = runner.runTask({
    prompt: '第一轮',
    messages: [{ role: 'user', content: [{ type: 'text', text: '第一轮' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: call => firstCalls.push(call),
  })
  await waitFor(() => env.state.currentPrompt !== undefined)
  let abandonedResult
  env.state.executor('probe_a', { key: 'old' }).then(result => { abandonedResult = result })
  const out1 = await p1
  assert.equal(out1.toolCalls, true)
  assert.equal(firstCalls.length, 1)
  assert.equal(env.state.sessions.length, 1)

  const p2 = runner.runTask({
    prompt: '新用户轮',
    messages: [{ role: 'user', content: [{ type: 'text', text: '新用户轮' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  await waitFor(() => env.state.sessions.length === 2 && env.state.currentPrompt?.text === '新用户轮')
  assert.equal(env.state.sessions[0].closed, true, '旧 ACP 会话应关闭')
  await waitFor(() => abandonedResult !== undefined)
  assert.equal(abandonedResult.isError, true, '被放弃的挂起工具调用应收到错误结果而不是永久挂起')
  env.state.currentPrompt.emitText('新回答')
  env.state.currentPrompt.resolve({ stopReason: 'end_turn' })
  const out2 = await p2
  assert.equal(out2.ok, true)
  assert.equal(out2.text, '新回答')
  assert.equal(env.state.promptCalls.length, 2)
  assert.equal(env.state.sessions[1].closed, true)
  assert.equal(env.state.bridgeClosedCount, 2)
  runner.dispose()
})

test('createAcpNativeRunner：晚到的并行工具调用在下一轮补发并继续等待结果', async () => {
  const env = createFakeEnv()
  const runner = makeRunner(env)
  const calls = []
  const p1 = runner.runTask({
    prompt: 'turn1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'turn1' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: call => calls.push(call),
  })
  await waitFor(() => env.state.currentPrompt !== undefined)
  let resultA
  let resultB
  env.state.executor('probe_a', { key: 'a' }).then(result => { resultA = result })
  const out1 = await p1
  assert.equal(out1.toolCalls, true)
  assert.equal(calls.length, 1)

  // DSH 已经结束本轮 stream 后，第二个并行 MCP tools/call 才到达
  env.state.executor('probe_b', { key: 'b' }).then(result => { resultB = result })
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'turn1' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: calls[0].id, name: 'probe_a', arguments: calls[0].arguments }] },
    { role: 'tool', toolCallId: calls[0].id, content: [{ type: 'text', text: 'RESULT_A' }] },
  ]
  const p2 = runner.runTask({
    prompt: 'unused',
    messages,
    onText: () => {},
    onThought: () => {},
    onToolCall: call => calls.push(call),
  })
  await waitFor(() => resultA !== undefined)
  assert.equal(resultA.content[0].text, 'RESULT_A')
  const out2 = await p2
  assert.equal(out2.toolCalls, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].name, 'probe_b')

  messages.push(
    { role: 'assistant', content: [{ type: 'tool-call', id: calls[1].id, name: 'probe_b', arguments: calls[1].arguments }] },
    { role: 'tool', toolCallId: calls[1].id, content: [{ type: 'text', text: 'RESULT_B' }] },
  )
  const p3 = runner.runTask({
    prompt: 'unused',
    messages,
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  await waitFor(() => resultB !== undefined)
  assert.equal(resultB.content[0].text, 'RESULT_B')
  env.state.currentPrompt.emitText('两个结果都收到了')
  env.state.currentPrompt.resolve({ stopReason: 'end_turn' })
  const out3 = await p3
  assert.equal(out3.ok, true)
  assert.equal(out3.text, '两个结果都收到了')
  assert.equal(env.state.sessions.length, 1, '晚到工具调用仍需保持同一会话')
  runner.dispose()
})

test('createAcpNativeRunner：ACP prompt 失败时返回错误并回收会话和挂起调用', async () => {
  const env = createFakeEnv()
  const runner = makeRunner(env)
  let errorResult
  const p = runner.runTask({
    prompt: 'boom',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'boom' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  await waitFor(() => env.state.currentPrompt !== undefined)
  env.state.executor('probe_a', { key: 'x' }).then((result) => { errorResult = result })
  env.state.currentPrompt.reject(new Error('ACP 网络中断'))
  const out = await p
  assert.equal(out.ok, false)
  assert.equal(out.code, 'ACP_ERROR')
  assert.match(out.errors.join(''), /ACP 网络中断/)
  await waitFor(() => errorResult !== undefined)
  assert.equal(errorResult.isError, true)
  assert.equal(env.state.sessions[0].closed, true)
  assert.equal(env.state.bridgeClosedCount, 1)
  assert.equal(runner.hasActiveSession(), false)
  runner.dispose()
})

test('适配器：直连模式带工具时优先走 nativeToolRunner，产出原生 tool-call 块而非标签协议', async () => {
  const model = { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: [], modelItemKey: 'seed-2-2-preview', itemId: '12' }
  const tools = [
    { name: 'read', description: '读取文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
  ]
  const config = normalizeConfig({ mode: 'direct' })
  let calledTask
  const nativeToolRunner = {
    async runTask(task) {
      calledTask = task
      task.onThought?.('先读取文件')
      task.onToolCall?.({ id: 'call_native_1', name: 'read', arguments: '{"file_path":"a.txt"}' })
      return { ok: true, text: '', errors: [], code: '', aborted: false, toolCalls: true }
    },
  }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('不应走 CLI') } },
    directRunner: { async runTask() { throw new Error('原生工具模式不应走纯 HTTP 直连') } },
    nativeToolRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const messages = [{ role: 'user', content: [{ type: 'text', text: '读一下 a.txt' }] }]
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages,
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.equal(calledTask.messages, messages, '原生运行器应拿到 DSH 原始消息历史')
  assert.equal(typeof calledTask.onToolCall, 'function')
  assert.match(calledTask.prompt, /\[DSH 本地工具接入\]/)
  assert.match(calledTask.prompt, /`read`/)
  assert.doesNotMatch(calledTask.prompt, /\[DSH 工具调用协议\]/)
  assert.doesNotMatch(calledTask.prompt, /<dsh_tool_call>\{"name"/)
  const toolBlocks = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolBlocks.length, 1)
  assert.equal(toolBlocks[0].block.id, 'call_native_1')
  assert.equal(toolBlocks[0].block.name, 'read')
  assert.deepEqual(JSON.parse(toolBlocks[0].block.arguments), { file_path: 'a.txt' })
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})