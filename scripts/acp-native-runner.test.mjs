import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { createAcpNativeRunner } from '../lib/acp-native-runner.js'
import { normalizeConfig } from '../lib/config.js'

const TOOLS = [
  { name: 'probe_echo', description: '回显消息', parameters: { type: 'object', properties: { msg: { type: 'string' } } } },
  { name: 'probe_read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'probe_blocked', description: '被白名单挡住', parameters: { type: 'object', properties: {} } },
]

/** 通过 IPC 直接调用宿主 tool-bridge（等价于 mcp-stdio-server 的转发）。 */
async function openBridgeClient(socketPath) {
  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection(socketPath)
    s.once('connect', () => resolve(s))
    s.once('error', reject)
  })
  socket.setEncoding('utf8')
  let seq = 0
  let buffer = ''
  const waiters = new Map()
  socket.on('data', (chunk) => {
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
      if (msg.error !== undefined) waiter.reject(new Error(msg.error.message))
      else waiter.resolve(msg.result)
    }
  })
  const client = {
    request(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++seq
        waiters.set(id, { resolve, reject })
        socket.write(`${JSON.stringify({ id, method, params })}\n`)
      })
    },
    close() { socket.destroy() },
  }
  return client
}

/**
 * 假 openAcpSession：不启动真实 doubao 进程，但按真实行为走「session/new 注入的
 * MCP server 环境变量 → tool-bridge IPC」这条链路，方便单测运行器状态机。
 */
function createFakeAcpFactory(handler) {
  const sessions = []
  const openAcpSession = async (options) => {
    const server = Array.isArray(options.mcpServers) ? options.mcpServers[0] : undefined
    const env = Object.fromEntries((server?.env ?? []).map(({ name, value }) => [name, value]))
    const session = {
      id: `fake-${sessions.length + 1}`,
      options,
      env,
      closed: false,
      touches: 0,
      model: '',
      effort: '',
      promptText: '',
      toolNames: undefined,
      activity: [],
      async start() { return session.id },
      async setModel(model) { session.model = model },
      async setEffort(effort) { session.effort = effort },
      touch() { session.touches += 1 },
      close() { session.closed = true },
      isClosed() { return session.closed },
      prompt(text) {
        session.promptText = text
        return new Promise((resolve, reject) => {
          const onActivity = (activity) => {
            session.activity.push(activity)
            options.onActivity?.(activity)
          }
          Promise.resolve()
            .then(() => handler({ session, options, text, onActivity, resolve, reject }))
            .catch(reject)
        })
      },
    }
    sessions.push(session)
    return session
  }
  return { sessions, openAcpSession }
}

const DEFAULT_HANDLER = async ({ session, onActivity, text, resolve }) => {
  if (text.includes('FINAL_ONLY')) {
    onActivity({ kind: 'text', text: '最终回答：OK' })
    if (text.includes('USAGE')) onActivity({ kind: 'usage', used: 13050, size: 300000 })
    resolve({ stopReason: 'end_turn' })
    return
  }
  const client = await openBridgeClient(session.env.DSH_TOOL_BRIDGE_SOCKET)
  try {
    const listed = await client.request('tools/list', {})
    session.toolNames = listed.tools.map(tool => tool.name)
    if (text.includes('TWO_CALLS')) {
      onActivity({ kind: 'thought', text: '先并行查两个工具' })
      const [echo, read] = await Promise.all([
        client.request('tools/call', { name: 'probe_echo', arguments: { msg: 'HELLO_FROM_TEST' } }),
        client.request('tools/call', { name: 'probe_read', arguments: { path: 'a.txt' } }),
      ])
      onActivity({ kind: 'text', text: `结果：${echo.content[0].text} / ${read.content[0].text}` })
    } else {
      const result = await client.request('tools/call', { name: 'probe_echo', arguments: { msg: 'HELLO_FROM_TEST' } })
      session.toolResult = result
      onActivity({ kind: 'text', text: `工具结果：${result.content[0].text}` })
    }
    resolve({ stopReason: 'end_turn' })
  } finally {
    client.close()
  }
}

function makeRunner(overrides = {}, fake = createFakeAcpFactory(DEFAULT_HANDLER), warns = []) {
  const config = normalizeConfig({ mode: 'direct', timeoutSeconds: 30, permissionMode: 'always_allow', ...overrides })
  const runner = createAcpNativeRunner({
    getConfig: () => config,
    getToolsService: () => ({ getAll: () => TOOLS }),
    openAcpSession: fake.openAcpSession,
    log: { warn: message => warns.push(message) },
  })
  return { runner, fake, warns }
}

test('ACP 原生桥接：工具调用挂起为 DSH 原生 tool-call，回填结果后同一会话继续产出最终回答', async () => {
  const { runner, fake, warns } = makeRunner()
  const toolCalls = []
  const texts = []
  const userMessages = [{ role: 'user', content: [{ type: 'text', text: '上海天气' }] }]
  const outcome1 = await runner.runTask({
    prompt: '压平后的完整提示词',
    model: 'm1',
    effort: 'high',
    messages: userMessages,
    tools: [TOOLS[0], TOOLS[1]],
    onText: text => texts.push(text),
    onThought: () => {},
    onToolCall: call => toolCalls.push(call),
  })
  assert.equal(outcome1.ok, true)
  assert.equal(outcome1.toolCalls, true)
  assert.equal(toolCalls.length, 1)
  const call = toolCalls[0]
  assert.equal(call.name, 'probe_echo')
  assert.deepEqual(JSON.parse(call.arguments), { msg: 'HELLO_FROM_TEST' })
  assert.match(call.id, /^dsh_doubao_/)

  // session/new 注入的 MCP 配置：必须显式透传宿主环境（真实 helper 会清空宿主 env）
  assert.equal(fake.sessions.length, 1)
  const session = fake.sessions[0]
  assert.equal(session.model, 'm1')
  assert.equal(session.effort, 'high')
  assert.equal(session.env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(session.env.DSH_TOOL_BRIDGE_SOCKET, session.options.mcpServers[0].env.find(v => v.name === 'DSH_TOOL_BRIDGE_SOCKET').value)
  const envKeys = Object.keys(session.env).map(key => key.toUpperCase())
  assert.ok(envKeys.includes('PATH'), '应透传宿主 PATH')
  assert.equal(session.options.permissionMode, 'bypass_permissions')

  // DSH 执行完工具后带着工具结果回来：应找回同一条 ACP 会话、回填挂起的 MCP 调用
  const messages2 = [
    ...userMessages,
    { role: 'assistant', content: [{ type: 'tool-call', id: call.id, name: 'probe_echo', arguments: call.arguments }] },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'ECHO_OK' }] },
  ]
  const outcome2 = await runner.runTask({
    prompt: '带有工具结果的完整提示词',
    model: 'm1',
    effort: 'high',
    messages: messages2,
    onText: text => texts.push(text),
    onThought: () => {},
    onToolCall: next => toolCalls.push(next),
  })
  assert.equal(outcome2.ok, true)
  assert.equal(outcome2.final, true)
  assert.equal(outcome2.text, '工具结果：ECHO_OK')
  assert.deepEqual(texts, ['工具结果：ECHO_OK'])
  assert.equal(fake.sessions.length, 1, '续接不应新建 ACP 会话')
  assert.equal(session.promptText, '压平后的完整提示词', '续接不应重发 prompt')
  assert.deepEqual(session.toolNames, ['probe_echo', 'probe_read'], '应按本次请求的工具子集注入（不含工具运行时里的 probe_blocked）')
  assert.ok(
    Array.isArray(session.toolResult?.content) && session.toolResult.content.some(block => /过程说明要求/.test(block?.text ?? '')),
    '回填工具结果时应附带「💭」旁白与 dsh-tools 提醒',
  )
  assert.equal(session.closed, true, '最终回答后应立即释放 Task 子进程')
  assert.ok(session.touches > 0)
  assert.deepEqual(warns, [])
})

test('ACP 原生桥接：模型退回豆包内置工具时转发过程卡片，MCP 内部事件不重复转发', async () => {
  const fallbackHandler = async ({ onActivity, resolve }) => {
    // MCP dsh-tools 内部事件：已由 DSH 原生 tool-call 块展示，不应再作为工具活动转发
    onActivity({ kind: 'tool-activity', phase: 'call', toolCallId: 'mcp-wrapper', title: '正在使用mcp__acp_x__bash执行命令', kindName: 'read', status: 'in_progress', text: '' })
    onActivity({ kind: 'tool-activity', phase: 'call', toolCallId: 'mcp-inner', title: 'dsh-tools / bash', kindName: 'other', status: 'pending', text: '' })
    onActivity({ kind: 'tool-activity', phase: 'update', toolCallId: 'mcp-inner', title: '', kindName: '', status: 'completed', text: 'rawOutput' })
    onActivity({ kind: 'tool-activity', phase: 'update', toolCallId: 'mcp-wrapper', title: '已使用mcp__acp_x__bash执行命令', kindName: 'read', status: 'completed', text: 'done' })
    onActivity({ kind: 'tool-activity', phase: 'call', toolCallId: 'search-1', title: '搜索相关工具', kindName: 'other', status: 'in_progress', text: '' })
    onActivity({ kind: 'tool-activity', phase: 'update', toolCallId: 'search-1', title: '搜索相关工具', kindName: 'other', status: 'completed', text: '' })
    // 豆包内置工具调用：占位标题的 call 应由第一条有意义的更新提升为过程卡片
    onActivity({ kind: 'tool-activity', phase: 'call', toolCallId: 'builtin-1', title: '继续处理任务中', kindName: 'read', status: 'in_progress', text: '' })
    onActivity({ kind: 'tool-activity', phase: 'update', toolCallId: 'builtin-1', title: '查看仓库提交历史', kindName: 'read', status: 'in_progress', text: '' })
    onActivity({ kind: 'tool-activity', phase: 'update', toolCallId: 'builtin-1', title: '查看仓库提交历史', kindName: 'read', status: 'completed', text: 'Command git log ...' })
    onActivity({ kind: 'text', text: '最终回答' })
    resolve({ stopReason: 'end_turn' })
  }
  const fake = createFakeAcpFactory(fallbackHandler)
  const { runner } = makeRunner({}, fake)
  const activities = []
  const outcome = await runner.runTask({
    prompt: 'BUILTIN_FALLBACK',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '总结下git历史' }] }],
    onText: () => {},
    onThought: () => {},
    onActivity: activity => activities.push(activity),
    onToolCall: () => { throw new Error('本用例不应产生 DSH 工具调用') },
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.text, '最终回答')
  assert.equal(activities.length, 2, '只应转发内置工具的过程卡片')
  assert.equal(activities[0].phase, 'call')
  assert.equal(activities[0].toolCallId, 'builtin-1')
  assert.equal(activities[0].title, '查看仓库提交历史')
  assert.equal(activities[0].text, '')
  assert.equal(activities[1].phase, 'update')
  assert.equal(activities[1].status, 'completed')
  assert.equal(activities[1].text, 'Command git log ...')
})

test('ACP 原生桥接：并行工具调用按同一轮收集，白名单生效，多个结果一并回填', async () => {
  const { runner, fake } = makeRunner({ toolWhitelist: ['probe_echo', 'probe_read'] })
  const toolCalls = []
  const thoughts = []
  const userMessages = [{ role: 'user', content: [{ type: 'text', text: '两个工具都调' }] }]
  const outcome1 = await runner.runTask({
    prompt: 'TWO_CALLS',
    model: 'm1',
    messages: userMessages,
    onText: () => {},
    onThought: text => thoughts.push(text),
    onToolCall: call => toolCalls.push(call),
  })
  assert.equal(outcome1.toolCalls, true)
  assert.equal(toolCalls.length, 2)
  assert.deepEqual(toolCalls.map(c => c.name), ['probe_echo', 'probe_read'])
  const session = fake.sessions[0]
  assert.deepEqual(session.toolNames, ['probe_echo', 'probe_read'], '白名单应过滤掉 probe_blocked')

  const messages2 = [
    ...userMessages,
    { role: 'assistant', content: toolCalls.map(c => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments })) },
    { role: 'tool', toolCallId: toolCalls[0].id, content: [{ type: 'text', text: 'ECHO_OK' }] },
    { role: 'tool', toolCallId: toolCalls[1].id, content: [{ type: 'text', text: 'FILE_OK' }] },
  ]
  const outcome2 = await runner.runTask({
    prompt: 'TWO_CALLS with results',
    model: 'm1',
    messages: messages2,
    onText: () => {},
    onThought: () => {},
    onToolCall: () => { throw new Error('不应再产生工具调用') },
  })
  assert.equal(outcome2.ok, true)
  assert.equal(outcome2.text, '结果：ECHO_OK / FILE_OK')
  assert.deepEqual(thoughts, ['先并行查两个工具'])
  assert.equal(fake.sessions.length, 1)
  assert.equal(session.closed, true)
})

test('ACP 原生桥接：不同对话各自持有会话，新对话不会关掉另一条的挂起工具调用', async () => {
  const { runner, fake } = makeRunner()
  const toolCalls = []
  const outcomeA1 = await runner.runTask({
    prompt: 'CALL_TOOL',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: '对话A' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: call => toolCalls.push(call),
  })
  assert.equal(outcomeA1.toolCalls, true)
  assert.equal(toolCalls.length, 1)
  assert.equal(fake.sessions.length, 1)

  // 对话 B 的请求进来：应新建一条会话并正常完成，A 的会话保持存活。
  const outcomeB = await runner.runTask({
    prompt: 'FINAL_ONLY B',
    model: 'm2',
    messages: [{ role: 'user', content: [{ type: 'text', text: '对话B' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => { throw new Error('对话B不应调用工具') },
  })
  assert.equal(outcomeB.ok, true)
  assert.equal(outcomeB.text, '最终回答：OK')
  assert.equal(fake.sessions.length, 2)
  assert.equal(fake.sessions[0].closed, false)
  assert.equal(fake.sessions[1].closed, true)
  assert.equal(fake.sessions[1].model, 'm2')

  // A 的工具结果回来：仍能续接到 A 的会话。
  const outcomeA2 = await runner.runTask({
    prompt: 'A with results',
    model: 'm1',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '对话A' }] },
      { role: 'tool', toolCallId: toolCalls[0].id, content: [{ type: 'text', text: 'A_RESULT' }] },
    ],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  assert.equal(outcomeA2.ok, true)
  assert.equal(outcomeA2.text, '工具结果：A_RESULT')
  assert.equal(fake.sessions.length, 2)
  assert.equal(fake.sessions[0].closed, true)
})

test('ACP 原生桥接：工具桥接被关闭时返回 TOOL_BRIDGE_UNAVAILABLE，不启动会话', async () => {
  const { runner, fake, warns } = makeRunner({ toolBridgeEnabled: false })
  const outcome = await runner.runTask({
    prompt: 'hi',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'TOOL_BRIDGE_UNAVAILABLE')
  assert.equal(fake.sessions.length, 0)
  assert.deepEqual(warns, [])
})

test('ACP 原生桥接：ACP 会话启动失败时返回 ACP_ERROR 并清理会话', async () => {
  const sessions = []
  const openAcpSession = async () => {
    const err = new Error('MCP server startup failed: HELPER_UNAVAILABLE')
    sessions.push(err)
    throw err
  }
  const warns = []
  const runner = createAcpNativeRunner({
    getConfig: () => normalizeConfig({ mode: 'direct', timeoutSeconds: 30 }),
    getToolsService: () => ({ getAll: () => TOOLS }),
    openAcpSession,
    log: { warn: message => warns.push(message) },
  })
  const outcome = await runner.runTask({
    prompt: 'hi',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'ACP_ERROR')
  assert.match(outcome.errors[0], /HELPER_UNAVAILABLE/)
  assert.equal(sessions.length, 1)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /ACP 原生桥接调用失败/)
})

test('ACP 原生桥接：dispose 关闭所有存活会话', async () => {
  const { runner, fake } = makeRunner()
  const outcome = await runner.runTask({
    prompt: 'CALL_TOOL',
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    onText: () => {},
    onThought: () => {},
    onToolCall: () => {},
  })
  assert.equal(outcome.toolCalls, true)
  assert.equal(fake.sessions.length, 1)
  assert.equal(fake.sessions[0].closed, false)
  runner.dispose()
  assert.equal(fake.sessions[0].closed, true)
  runner.dispose() // 幂等
})

test('ACP 原生桥接：usage_update 收进 outcome.usage，不当作过程活动转发', async () => {
  const { runner } = makeRunner()
  const activities = []
  const result = await runner.runTask({
    prompt: 'FINAL_ONLY USAGE',
    messages: [{ role: 'user', content: [{ type: 'text', text: '查用量' }] }],
    onText: () => {},
    onActivity: activity => activities.push(activity),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.usage, { used: 13050, size: 300000 })
  assert.equal(activities.some(activity => activity.kind === 'usage'), false)
  runner.dispose()
})
