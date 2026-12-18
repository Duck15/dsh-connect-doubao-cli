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
  const result = await runner.runTask({
    prompt: 'hello',
    onDelta: t => texts.push(t),
    onActivity: () => {},
  })
  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'sess-1')
  assert.equal(texts.join(''), '你好')
})

test('createAcpRunner：启用工具桥接时注入 mcpServers 并收集工具', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: true, cliPath: FAKE_SERVER })
  const toolsService = {
    getAll: () => [{ name: 'bash', description: '命令', parameters: { type: 'object', properties: {} } }],
    execute: async (input) => ({
      results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }],
    }),
  }
  const runner = createAcpRunner({ getConfig: () => config, getToolsService: () => toolsService, log: { warn: () => {} } })
  const result = await runner.runTask({ prompt: 'hi', onDelta: () => {}, onActivity: () => {} })
  assert.equal(result.ok, true)
})

test('createAcpRunner：concurrency 队列串行放行', async () => {
  const config = normalizeConfig({ transport: 'acp', toolBridgeEnabled: false, cliPath: FAKE_SERVER, concurrency: 1 })
  const runner = createAcpRunner({ getConfig: () => config, log: { warn: () => {} } })
  const order = []
  const p1 = runner.runTask({ prompt: 'a', onDelta: () => {}, onActivity: () => {} }).then(() => order.push(1))
  const p2 = runner.runTask({ prompt: 'b', onDelta: () => {}, onActivity: () => {} }).then(() => order.push(2))
  await Promise.all([p1, p2])
  assert.deepEqual(order, [1, 2])
})
