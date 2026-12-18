import test from 'node:test'
import assert from 'node:assert/strict'
import { collectToolSchemas, createDshToolExecutor } from '../lib/dsh-tool-runtime.js'

test('collectToolSchemas：从 getAll 读取并归一化 schema', () => {
  const svc = {
    getAll: () => [
      { name: 'bash', description: '命令', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'read', description: '', schema: { type: 'object' } },
      null,
      { name: '' },
    ],
  }
  const schemas = collectToolSchemas(svc)
  assert.deepEqual(schemas.map(s => s.name), ['bash', 'read'])
  assert.equal(schemas[0].description, '命令')
  assert.deepEqual(schemas[1].parameters, { type: 'object' })
})

test('collectToolSchemas：服务不可用返回空数组', () => {
  assert.deepEqual(collectToolSchemas(null), [])
  assert.deepEqual(collectToolSchemas({}), [])
})

test('createDshToolExecutor：成功执行透出 content', async () => {
  let captured
  const svc = {
    execute: async (input) => {
      captured = input
      return { results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] }
    },
  }
  const exec = createDshToolExecutor(svc)
  const out = await exec('bash', { command: 'ls' })
  assert.deepEqual(out, { content: [{ type: 'text', text: 'ok' }], isError: false })
  assert.equal(captured.calls[0].name, 'bash')
  assert.equal(captured.calls[0].arguments, '{"command":"ls"}')
  assert.ok(captured.signal)
})

test('createDshToolExecutor：失败结果透出 isError', async () => {
  const svc = {
    execute: async () => ({ results: [{ callId: 'x', result: { isError: true, content: [{ type: 'text', text: 'denied' }] } }] }),
  }
  const out = await createDshToolExecutor(svc)('bash', {})
  assert.equal(out.isError, true)
  assert.equal(out.content[0].text, 'denied')
})

test('createDshToolExecutor：execute 抛错转 isError', async () => {
  const svc = { execute: async () => { throw new Error('boom') } }
  const out = await createDshToolExecutor(svc)('bash', {})
  assert.equal(out.isError, true)
  assert.match(out.content[0].text, /boom/)
})

test('createDshToolExecutor：无运行时返回不可用错误', async () => {
  const out = await createDshToolExecutor(null)('bash', {})
  assert.equal(out.isError, true)
})
