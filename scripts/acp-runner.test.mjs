import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createAcpRunner } from '../lib/acp-runner.js'
import { normalizeConfig } from '../lib/config.js'

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fake-acp-server.mjs')

test('createAcpRunner：无工具运行时也能跑通（不注入 mcpServers，不影响对话）', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
  const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
  const texts = []
  const thoughts = []
  const result = await runner.runTask({
    prompt: 'hello',
    onText: t => texts.push(t),
    onThought: t => thoughts.push(t),
    onActivity: () => {},
  })
  assert.equal(result.ok, true)
  assert.equal(texts.join(''), '你好')
  assert.equal(thoughts.join(''), '先想想')
  assert.equal(result.text, '你好')
  assert.equal(result.usage, undefined)
})

test('createAcpRunner：usage_update 收进 outcome.usage，不当作过程活动转发', async () => {
  process.env.FAKE_ACP_USAGE = '1'
  try {
    const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
    const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
    const activities = []
    const result = await runner.runTask({
      prompt: 'hello',
      onText: () => {},
      onActivity: a => activities.push(a),
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.usage, { used: 13050, size: 300000 })
    assert.equal(activities.some(a => a.kind === 'usage'), false)
  } finally {
    delete process.env.FAKE_ACP_USAGE
  }
})

test('createAcpRunner：启用工具桥接时注入 mcpServers 并收集工具', async () => {
  await withFakeAcpLog(async (read) => {
    const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: true, cliPath: FAKE_SERVER })
    const toolsService = {
      getAll: () => [{ name: 'bash', description: '命令', parameters: { type: 'object', properties: {} } }],
      execute: async (input) => ({
        results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }],
      }),
    }
    const runner = createAcpRunner({ getConfig: () => config, getToolsService: () => toolsService, log: { warn: () => {} } })
    const result = await runner.runTask({ prompt: 'hi', onText: () => {}, onActivity: () => {} })
    assert.equal(result.ok, true)
    // session/new 注入的 stdio MCP server：Electron 桌面端需要 ELECTRON_RUN_AS_NODE 才会跑脚本而不是拉 GUI
    const newReq = read().find(entry => entry.type === 'request' && entry.method === 'session/new')
    const env = newReq.params.mcpServers[0].env
    assert.deepEqual(env.find(v => v.name === 'ELECTRON_RUN_AS_NODE'), { name: 'ELECTRON_RUN_AS_NODE', value: '1' })
    assert.match(env.find(v => v.name === 'DSH_TOOL_BRIDGE_SOCKET').value, /dsh-doubao-tools-.*\.sock$/)
  })
})

test('createAcpRunner：concurrency 队列串行放行', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
  const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
  const order = []
  const p1 = runner.runTask({ prompt: 'a', onText: () => {}, onActivity: () => {} }).then(() => order.push(1))
  const p2 = runner.runTask({ prompt: 'b', onText: () => {}, onActivity: () => {} }).then(() => order.push(2))
  await Promise.all([p1, p2])
  assert.deepEqual(order, [1, 2])
})

/** 临时开启假 ACP 服务的请求日志。 */
async function withFakeAcpLog(fn) {
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'fake-acp-runner-'))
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

test('createAcpRunner：把 task.model / task.effort 传给 doubao acp serve 并显式设置到会话', async () => {
  await withFakeAcpLog(async (read) => {
    const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
    const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
    const result = await runner.runTask({
      prompt: 'hello',
      model: 'person-deepseek-v4-1-flash-261017',
      effort: 'high',
      onText: () => {},
      onActivity: () => {},
    })
    assert.equal(result.ok, true)
    const entries = read()
    const argv = entries.find(e => e.type === 'argv').argv
    assert.equal(argv[argv.indexOf('--model') + 1], 'person-deepseek-v4-1-flash-261017')
    assert.equal(argv[argv.indexOf('--effort') + 1], 'high')
    const requests = entries.filter(e => e.type === 'request')
    const methods = requests.map(e => e.method)
    assert.ok(methods.indexOf('session/set_model') > methods.indexOf('session/new'))
    assert.ok(methods.indexOf('session/prompt') > methods.indexOf('session/set_model'))
    assert.deepEqual(requests.find(e => e.method === 'session/set_model').params, {
      sessionId: 'sess-1',
      modelId: 'person-deepseek-v4-1-flash-261017',
    })
    assert.deepEqual(requests.find(e => e.method === 'session/set_config_option').params, {
      sessionId: 'sess-1',
      configId: 'effort',
      value: 'high',
    })
  })
})

test('createAcpRunner：每轮新建会话（session/new），不发送 session/load', async () => {
  await withFakeAcpLog(async (read) => {
    const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
    const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
    const result = await runner.runTask({
      prompt: 'hello',
      model: 'person-kimi-k3-1-pro-261111',
      effort: 'max',
      onText: () => {},
      onActivity: () => {},
    })
    assert.equal(result.ok, true)
    const requests = read().filter(e => e.type === 'request')
    const methods = requests.map(e => e.method)
    assert.ok(methods.includes('session/new'))
    assert.equal(methods.includes('session/load'), false)
    assert.deepEqual(requests.find(e => e.method === 'session/set_model').params, {
      sessionId: 'sess-1',
      modelId: 'person-kimi-k3-1-pro-261111',
    })
    assert.deepEqual(requests.find(e => e.method === 'session/set_config_option').params, {
      sessionId: 'sess-1',
      configId: 'effort',
      value: 'max',
    })
  })
})

test('createAcpRunner：模型非法时返回失败而不是静默用默认模型', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
  const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
  const result = await runner.runTask({
    prompt: 'hello',
    model: 'unknown-model',
    onText: () => {},
    onActivity: () => {},
  })
  assert.equal(result.ok, false)
  assert.match(result.errors.join('\n'), /Unknown model/)
})

/** 模拟 DSH（cordis）的 LoggerService：可调用，且 warn/info 内部依赖 this（解构后裸调会抛 this is not a function）。 */
function cordisLikeLogger(warnings) {
  const log = (...args) => warnings.push(args.join(' '))
  const facade = function () { return { warn: log, info: log, error: log, debug: () => {} } }
  facade.warn = function (...args) { return this().warn(...args) }
  facade.info = function (...args) { return this().info(...args) }
  return facade
}

test('createAcpRunner：logger 方法依赖 this 时，warn 不会抛 this is not a function', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
  const warnings = []
  const logger = cordisLikeLogger(warnings)
  const runner = createAcpRunner({ getConfig: () => config, log: logger })
  const result = await runner.runTask({
    prompt: 'hello',
    model: 'person-deepseek-v4-1-flash-261017',
    effort: 'ultra',
    onText: () => {},
    onActivity: () => {},
  })
  assert.equal(result.ok, true, '设置强度失败只告警、不中断本轮')
  assert.ok(warnings.some(line => /ACP 设置推理强度失败/.test(line)), '应记录真实警告而不是 this is not a function')
  assert.equal(warnings.some(line => /this is not a function/.test(line)), false)
})
