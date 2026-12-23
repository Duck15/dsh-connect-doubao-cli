/**
 * 单元测试：用一个假的 doubao 可执行文件模拟 CLI 行为，验证插件的
 * 模型目录、推理强度、流式输出、过程展示与中止逻辑。
 *
 * 运行：node --test scripts/doubao-cli.test.mjs
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, Config } from '../lib/index.js'
import { normalizeConfig, unwrapVolatileDeep } from '../lib/config.js'
import { parseModelList, parseStreamLine } from '../lib/cli.js'
import { formatActivity, THINKING_NARRATION_GUIDE } from '../lib/adapter.js'

const FAKE_CLI_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (process.env.FAKE_CLI_LOG) fs.appendFileSync(process.env.FAKE_CLI_LOG, JSON.stringify(args) + '\\n')
if (args.includes('--version')) { console.log('9.9.9-test'); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'status') { console.log('登录成功'); process.exit(0) }
if (args[0] === 'model' && args[1] === 'list') {
  console.log(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false,
    result: { type: 'model_list', models: [
      { id: '9', name: 'Auto', is_default: true, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
      { id: 'm1', name: '测试模型', is_default: false, efforts: ['low', 'high'], default_effort: 'high' }
    ] }
  }))
  process.exit(0)
}
const promptIdx = args.indexOf('-p')
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : ''
if (prompt.includes('SLEEP')) { setTimeout(() => {}, 60000); return }
if (prompt.includes('TOOLCALL')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '12345' }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_tool', role: 'assistant', content: [
    { type: 'tool_use', id: 'tool_1', name: 'Read', input: { file_path: '/tmp/a.txt' }, input_status: 'available' }
  ] } }))
  // 同一工具调用重复上报时应被去重
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_tool', role: 'assistant', content: [
    { type: 'tool_use', id: 'tool_1', name: 'Read', input: { file_path: '/tmp/a.txt' }, input_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'user', session_id: '12345', message: { id: 'msg_res', role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tool_1', is_error: false, content: [{ type: 'text', text: 'file body 42' }], content_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_2', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '42' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_2', role: 'assistant', content: [{ type: 'text', text: '42' }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '12345', result: { type: 'text', content: '42' }, log_id: 'L1' }))
  process.exit(0)
}
if (prompt.includes('MULTITOOL')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '12345' }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_t1', role: 'assistant', content: [
    { type: 'tool_use', id: 'tool_a', name: 'Read', input: { file_path: '/tmp/a.txt' }, input_status: 'available' },
    { type: 'tool_use', id: 'tool_b', name: 'Bash', input: { command: 'ls /tmp' }, input_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'user', session_id: '12345', message: { id: 'msg_tr', role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tool_b', is_error: false, content: [{ type: 'text', text: 'B 的输出' }], content_status: 'available' },
    { type: 'tool_result', tool_use_id: 'tool_a', is_error: false, content: [{ type: 'text', text: 'A 的输出' }], content_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_done', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '都完成' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_done', role: 'assistant', content: [{ type: 'text', text: '都完成' }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '12345', result: { type: 'text', content: '都完成' }, log_id: 'L2' }))
  process.exit(0)
}
if (prompt.includes('NARRATE')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '12345' }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_n1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '💭 先读一下文件。\\n\\n' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_n1', role: 'assistant', content: [
    { type: 'text', text: '💭 先读一下文件。\\n\\n' },
    { type: 'tool_use', id: 'tool_n1', name: 'Read', input: { file_path: '/tmp/a.txt' }, input_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'user', session_id: '12345', message: { id: 'msg_nr1', role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tool_n1', is_error: false, content: [{ type: 'text', text: 'file body 42' }], content_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_n2', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '💭 再检查一下输出。\\n\\n' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_n2', role: 'assistant', content: [
    { type: 'text', text: '💭 再检查一下输出。\\n\\n' },
    { type: 'tool_use', id: 'tool_n2', name: 'Bash', input: { command: 'wc -l /tmp/a.txt' }, input_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'user', session_id: '12345', message: { id: 'msg_nr2', role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'tool_n2', is_error: false, content: [{ type: 'text', text: '1 /tmp/a.txt' }], content_status: 'available' }
  ] } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_n3', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '都处理好了。' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_n3', role: 'assistant', content: [{ type: 'text', text: '都处理好了。' }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '12345', result: { type: 'text', content: '都处理好了。' }, log_id: 'L3' }))
  process.exit(0)
}
if (prompt.includes('THOUGHT')) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '12345' }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_t1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '💭 我先理一下思路。\\n\\n' } } }))
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_t1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '这是整理好的回答。' } } }))
  console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_t1', role: 'assistant', content: [{ type: 'text', text: '💭 我先理一下思路。\\n\\n这是整理好的回答。' }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '12345', result: { type: 'text', content: '这是整理好的回答。' }, log_id: 'L4' }))
  process.exit(0)
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '12345' }))
console.log('not a json line')
const text = prompt.includes('第二轮') ? '第二轮回答' : '第一轮回答'
const parts = [text.slice(0, 2), text.slice(2)]
for (const part of parts) {
  console.log(JSON.stringify({ type: 'stream_event', session_id: '12345', message_id: 'msg_1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } } }))
}
console.log(JSON.stringify({ type: 'assistant', session_id: '12345', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text }] } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '12345', result: { type: 'text', content: text }, log_id: 'L1' }))
`

function setup(configOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-cli-test-'))
  const cliPath = join(dir, 'doubao')
  writeFileSync(cliPath, FAKE_CLI_SOURCE, 'utf8')
  chmodSync(cliPath, 0o755)
  const logFile = join(dir, 'argv.log')
  process.env.FAKE_CLI_LOG = logFile
  const { ctx, adapters, directories, discoveries, dispose } = createFakeCtx()
  apply(ctx, {
    cliPath,
    workspace: dir,
    permissionMode: 'always_allow',
    timeoutSeconds: 20,
    modelRefreshMinutes: 10,
    checkinEnabled: false,
    ...configOverrides,
  })
  return {
    dir,
    cliPath,
    logFile,
    ctx,
    adapters,
    directories,
    discoveries,
    dispose,
    cleanup() {
      dispose()
      delete process.env.FAKE_CLI_LOG
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function createFakeCtx() {
  const adapters = new Map()
  const directories = []
  const discoveries = new Map()
  const listeners = new Map()
  const disposers = []
  const logs = []
  const ctx = {
    logger: {
      info: (...args) => logs.push(['info', args.join(' ')]),
      warn: (...args) => logs.push(['warn', args.join(' ')]),
      debug: () => {},
    },
    llm: {
      registerAdapter(providers, adapter) {
        for (const provider of providers) {
          if (adapters.has(provider)) throw new Error(`duplicate adapter for ${provider}`)
          adapters.set(provider, adapter)
        }
        const handle = () => { for (const provider of providers) adapters.delete(provider) }
        handle.replace = () => {}
        return handle
      },
      registerConfigurableProviders(entries) {
        directories.push(...entries)
        return () => {
          for (const entry of entries) {
            const index = directories.indexOf(entry)
            if (index >= 0) directories.splice(index, 1)
          }
        }
      },
      registerModelDiscovery(settingsNs, discover) {
        if (discoveries.has(settingsNs)) throw new Error(`duplicate discovery for ${settingsNs}`)
        discoveries.set(settingsNs, discover)
        return () => { discoveries.delete(settingsNs) }
      },
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return () => {
        const list = listeners.get(event) ?? []
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    inject() {},
    get() { return undefined },
  }
  return {
    ctx,
    adapters,
    directories,
    discoveries,
    logs,
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    dispose() { for (const disposer of disposers.splice(0)) disposer() },
  }
}

function readArgvLog(file) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch {
    return []
  }
}

async function collect(iterable) {
  const chunks = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

test('配置校验：非法值回落到默认值', () => {
  const warnings = []
  const config = normalizeConfig({
    providerId: 'Bad_ID',
    displayName: '被忽略的名字',
    permissionMode: 'whatever',
    timeoutSeconds: -1,
    concurrency: 0,
    extraArgs: ['--x', 42],
  }, message => warnings.push(message))
  assert.equal(config.providerId, 'doubao-cli')
  assert.equal(config.displayName, '豆包 CLI')
  assert.equal(config.permissionMode, 'ask_risky')
  assert.equal(config.timeoutSeconds, 900)
  assert.equal(config.concurrency, 1)
  assert.deepEqual(config.extraArgs, ['--x'])
  assert.equal(warnings.length, 1)
})

test('model list 与 stream-json 事件解析', () => {
  const models = parseModelList({
    type: 'result',
    result: { models: [
      { id: '9', name: 'Auto', is_default: true, efforts: ['low', 'medium'], default_effort: 'medium' },
      { id: '', name: '无效' },
    ] },
  })
  assert.equal(models.length, 1)
  assert.deepEqual(models[0], { id: '9', name: 'Auto', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium' })

  assert.equal(parseStreamLine('plain log'), undefined)
  const delta = parseStreamLine(JSON.stringify({ type: 'stream_event', message_id: 'm', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } }))
  assert.deepEqual(delta, { kind: 'delta', messageId: 'm', text: 'hi' })
  const result = parseStreamLine(JSON.stringify({ type: 'result', is_error: true, errors: ['boom'], error: { code: 'x' } }))
  assert.equal(result.kind, 'result')
  assert.equal(result.ok, false)
  assert.equal(result.code, 'x')
  assert.deepEqual(result.errors, ['boom'])

  const toolCall = parseStreamLine(JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a.txt' }, input_status: 'available' }] } }))
  assert.equal(toolCall.kind, 'assistant')
  assert.equal(toolCall.text, '')
  assert.equal(toolCall.toolUses.length, 1)
  assert.deepEqual(toolCall.toolUses[0], { id: 't1', name: 'Read', input: { file_path: '/tmp/a.txt' }, inputStatus: 'available' })
  const toolResult = parseStreamLine(JSON.stringify({ type: 'user', message: { id: 'm2', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: [{ type: 'text', text: 'hello' }] }] } }))
  assert.equal(toolResult.kind, 'tool-results')
  assert.deepEqual(toolResult.results, [{ toolUseId: 't1', isError: false, text: 'hello' }])
})

test('注册供应商、列出模型并解析推理强度', async () => {
  const env = setup()
  try {
    assert.equal(env.adapters.has('doubao-cli'), true)
    const adapter = env.adapters.get('doubao-cli')
    assert.deepEqual(adapter.providerInfo('doubao-cli'), { id: 'doubao-cli', name: '豆包 CLI' })

    const models = await adapter.listModels('doubao-cli')
    assert.deepEqual(models.map(model => model.id), ['9', 'm1'])
    assert.equal(models[1].name, '测试模型')

    const resolved = await adapter.resolveModel('doubao-cli', '9')
    assert.equal(resolved.name, 'Auto')
    assert.equal(resolved.context.contextWindow, 256000)
    assert.equal(resolved.defaultMaxTokens, 32768)
    assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high'])
    assert.equal(resolved.reasoning.defaultEffort, 'medium')

    const prepared = await adapter.prepareCall('doubao-cli', 'm1')
    assert.equal(prepared.model.id, 'm1')
    assert.equal(typeof prepared.stream, 'function')
  } finally {
    env.cleanup()
  }
})

test('流式文本不重复，usage 与 finish 顺序正确', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      reasoningEffort: 'low',
      sessionId: 'sess-stream',
      messages: [
        { role: 'system', content: [{ type: 'text', text: '你是助手' }] },
        { role: 'user', content: [{ type: 'text', text: '第一轮' }] },
      ],
    }))
    const types = chunks.map(chunk => chunk.type)
    assert.deepEqual(types.slice(0, 2), ['block-start', 'text-delta'])
    assert.equal(types.slice(-2).join(','), 'usage,finish')

    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, '第一轮回答')
    const blockEnd = chunks.find(chunk => chunk.type === 'block-end')
    assert.equal(blockEnd.block.text, '第一轮回答')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    const usage = chunks.find(chunk => chunk.type === 'usage').usage
    assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0)

    const calls = readArgvLog(env.logFile)
    const taskCall = calls.find(args => args.includes('-p'))
    assert.ok(taskCall.includes('--model'))
    assert.equal(taskCall[taskCall.indexOf('--model') + 1], '9')
    assert.equal(taskCall[taskCall.indexOf('--effort') + 1], 'low')
    assert.equal(taskCall[taskCall.indexOf('--output-format') + 1], 'stream-json')
    const prompt = taskCall[taskCall.indexOf('-p') + 1]
    assert.match(prompt, /\[系统\]\n你是助手/)
    assert.match(prompt, /\[用户\]\n第一轮/)
    assert.equal(taskCall.includes('--resume'), false)
  } finally {
    env.cleanup()
  }
})

test('ACP 工具活动（tool-activity）格式化为 reasoning 过程展示', () => {
  const call = formatActivity({ kind: 'tool-activity', phase: 'call', title: '列目录', status: 'in_progress', text: 'ls -la' })
  assert.match(call, /\*\*🛠 调用工具 · 列目录\*\* · in_progress/)
  assert.match(call, /in_progress/)
  assert.match(call, /ls -la/)
  const update = formatActivity({ kind: 'tool-activity', phase: 'update', title: '列目录', status: 'completed', text: 'ok' })
  assert.match(update, /\*\*🔄 工具更新 · 列目录\*\* · completed/)
  assert.match(update, /completed/)
})

test('工具卡片用 GFM 安全格式，文件路径适配为可点击的本地文件链接', () => {
  // Bash：带 description 时，描述直接作为卡片标题（外层折叠摘要 + 展开正文首行），不再显示「🛠 调用工具 · Bash」
  const bash = formatActivity({ kind: 'tool-call', name: 'Bash', input: {
    command: 'cd /tmp && ls',
    description: '列目录',
    cwd: '/Users/zhanglu/projects/dsh-connect-doubao-cli',
  } })
  assert.match(bash, /^\*\*列目录\*\*\n- `command`/)
  assert.doesNotMatch(bash, /调用工具/)
  assert.match(bash, /^- `command`: `cd \/tmp && ls`$/m)
  assert.doesNotMatch(bash, /`description`/)
  assert.match(bash, /^- `cwd`: \[\/Users\/zhanglu\/projects\/dsh-connect-doubao-cli\]\(<\/Users\/zhanglu\/projects\/dsh-connect-doubao-cli>\)$/m)
  // 没有 description 的工具按动作生成可读标题：Read → 读取 xxx，Bash → 执行 xxx
  const noDesc = formatActivity({ kind: 'tool-call', name: 'Bash', input: { command: 'ls' } })
  assert.match(noDesc, /^\*\*执行 ls\*\*\n- `command`: `ls`$/)

  // 文件类工具的相对路径参数同样适配为文件链接，标题为「读取/写入/编辑 + 路径」
  const read = formatActivity({ kind: 'tool-call', name: 'Read', input: { file_path: 'src/index.js', offset: 10 } })
  assert.match(read, /^\*\*读取 src\/index\.js\*\*\n/)
  assert.match(read, /^- `file_path`: \[src\/index\.js\]\(<src\/index\.js>\)$/m)
  assert.match(read, /^- `offset`: `10`$/m)
  const edit = formatActivity({ kind: 'tool-call', name: 'Edit', input: { file_path: '/tmp/a.txt' } })
  assert.match(edit, /^\*\*编辑 \/tmp\/a\.txt\*\*\n/)
  const write = formatActivity({ kind: 'tool-call', name: 'Write', input: { file_path: '/tmp/b.txt' } })
  assert.match(write, /^\*\*写入 \/tmp\/b\.txt\*\*\n/)
  const glob = formatActivity({ kind: 'tool-call', name: 'Glob', input: { pattern: 'lib/**/*.js', path: '/tmp' } })
  assert.match(glob, /^\*\*查找文件 lib\/\*\*\/\*\.js\*\*\n/)
  const grep = formatActivity({ kind: 'tool-call', name: 'Grep', input: { pattern: 'TODO' } })
  assert.match(grep, /^\*\*搜索 TODO\*\*\n/)

  // 含空格的路径在链接目标里做 %20 编码
  const spaced = formatActivity({ kind: 'tool-call', name: 'Read', input: { file_path: '/tmp/a b.txt' } })
  assert.match(spaced, /^\*\*读取 \/tmp\/a b\.txt\*\*\n/)
  assert.match(spaced, /\[\/tmp\/a b\.txt\]\(<\/tmp\/a%20b\.txt>\)/)

  // 多行输出用围栏代码块保留换行；内容自带反引号时自动加长围栏
  const multi = formatActivity({ kind: 'tool-result', name: 'Read', isError: false, text: 'line1\nline2' })
  assert.match(multi, /^\*\*📎 Read 返回 · 成功\*\*\n```text\nline1\nline2\n```$/m)
  const fenced = formatActivity({ kind: 'tool-result', name: 'Read', isError: false, text: 'has ``` inside' })
  assert.match(fenced, /````text\nhas ``` inside\n````/)
  const failed = formatActivity({ kind: 'tool-result', name: 'Bash', isError: true, text: '' })
  assert.match(failed, /^\*\*📎 Bash 返回 · 失败\*\*\n（无输出）$/m)

  // 纯路径输出适配为文件链接列表
  const listing = formatActivity({ kind: 'tool-result', name: 'Glob', isError: false, text: '/tmp/a.txt\n/tmp/b.txt' })
  assert.match(listing, /^- \[\/tmp\/a\.txt\]\(<\/tmp\/a\.txt>\)$/m)
  assert.match(listing, /^- \[\/tmp\/b\.txt\]\(<\/tmp\/b\.txt>\)$/m)
})

test('执行途中的工具调用与工具结果以 reasoning 块展示，且不混入正文', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      sessionId: 'sess-tool',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TOOLCALL 读文件' }] }],
    }))
    const reasoningStart = chunks.find(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning')
    assert.ok(reasoningStart, '应产出 reasoning 块')
    const reasoningText = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
    assert.match(reasoningText, /\*\*读取 \/tmp\/a\.txt\*\*/)
    assert.match(reasoningText, /\/tmp\/a\.txt/)
    assert.match(reasoningText, /\*\*📎 Read 返回 · 成功\*\*/)
    assert.match(reasoningText, /file body 42/)
    // GFM 安全格式：参数是列表项，文件路径是可点击的本地文件链接，输出用围栏代码块
    assert.match(reasoningText, /^- `file_path`: \[\/tmp\/a\.txt\]\(<\/tmp\/a\.txt>\)$/m)
    assert.match(reasoningText, /```text\nfile body 42\n```/)
    // 重复上报的同一次工具调用只展示一次
    assert.equal(reasoningText.match(/读取 \/tmp\/a\.txt/g)?.length, 1)
    const reasoningEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    assert.equal(reasoningEnd.block.text, reasoningText)

    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, '42')
    const textEnd = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    assert.equal(textEnd.block.text, '42')
    assert.notEqual(reasoningEnd.index, textEnd.index)
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  } finally {
    env.cleanup()
  }
})

test('多个工具调用各自占一个 reasoning 块，乱序结果按 toolCallId 归回原块', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      sessionId: 'sess-multitool',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'MULTITOOL 并行' }] }],
    }))
    const starts = chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning')
    assert.equal(starts.length, 2, '两个工具调用应各自开一个 reasoning 块')
    assert.notEqual(starts[0].index, starts[1].index)
    const ends = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    assert.equal(ends.length, 2)
    const byIndex = new Map(ends.map(end => [end.index, end.block.text]))
    const first = byIndex.get(starts[0].index)
    const second = byIndex.get(starts[1].index)
    // 第一个块：Read 调用 + 它自己的结果（结果乱序到达也不能串块）
    assert.match(first, /^\*\*读取 \/tmp\/a\.txt\*\*/)
    assert.match(first, /\/tmp\/a\.txt/)
    assert.match(first, /A 的输出/)
    assert.doesNotMatch(first, /B 的输出/)
    // 第二个块：Bash 调用 + 它自己的结果
    assert.match(second, /^\*\*执行 ls \/tmp\*\*/)
    assert.match(second, /B 的输出/)
    assert.doesNotMatch(second, /A 的输出/)
    // 正文块独立于 reasoning 块
    const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, '都完成')
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  } finally {
    env.cleanup()
  }
})

test('工具调用前的文字思考放进独立思考块，工具过程各自折叠，最终回答单独成块', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      sessionId: 'sess-narrate',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'NARRATE 读文件并汇总' }] }],
    }))
    // 文字思考与工具过程都放在 reasoning 块（折叠区），各自独立
    const reasoningStarts = chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning')
    const reasoningEnds = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    assert.equal(reasoningStarts.length, 4, '两段文字思考 + 两次工具调用 = 4 个 reasoning 块')
    assert.equal(reasoningEnds.length, 4)
    const reasoningBlocks = reasoningEnds.sort((a, b) => a.index - b.index).map(end => end.block.text)
    assert.equal(reasoningBlocks[0], '先读一下文件。')
    assert.match(reasoningBlocks[1], /^\*\*读取 \/tmp\/a\.txt\*\*[\s\S]*file body 42/)
    assert.equal(reasoningBlocks[2], '再检查一下输出。')
    assert.match(reasoningBlocks[3], /^\*\*执行 wc -l \/tmp\/a\.txt\*\*[\s\S]*1 \/tmp\/a\.txt/)

    // 正文区只有最终回答
    const textStarts = chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'text')
    const textEnds = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    assert.equal(textStarts.length, 1, '只有最终回答是 text 块')
    assert.equal(textEnds.length, 1)
    assert.equal(textEnds[0].block.text, '都处理好了。', '最终回答仍是单独的纯文本块，不混入中间说明')
    // 块顺序：思考1、工具1、思考2、工具2、最终回答
    const starts = chunks.filter(chunk => chunk.type === 'block-start' && (chunk.blockType === 'text' || chunk.blockType === 'reasoning'))
    assert.deepEqual(starts.map(chunk => chunk.blockType), ['reasoning', 'reasoning', 'reasoning', 'reasoning', 'text'])
    assert.equal(chunks.at(-1).reason.kind, 'stop')
  } finally {
    env.cleanup()
  }
})

test('无状态调用：每轮发送完整压平对话，不带 --resume', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')

    const first = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: 'm1',
      sessionId: 'sess-resume',
      messages: [{ role: 'user', content: [{ type: 'text', text: '第一轮' }] }],
    }))
    assert.equal(first.at(-1).reason.kind, 'stop')

    const second = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: 'm1',
      sessionId: 'sess-resume',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一轮' }] },
        { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }] },
        { role: 'user', content: [{ type: 'text', text: '第二轮' }] },
      ],
    }))
    const text = second.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(text, '第二轮回答')

    const calls = readArgvLog(env.logFile).filter(args => args.includes('-p'))
    assert.equal(calls.length, 2)
    const secondCall = calls.at(-1)
    assert.equal(secondCall.includes('--resume'), false)
    const secondPrompt = secondCall[secondCall.indexOf('-p') + 1]
    assert.match(secondPrompt, /\[用户\]\n第一轮/)
    assert.match(secondPrompt, /\[助手\]\n第一轮回答/)
    assert.match(secondPrompt, /\[用户\]\n第二轮/)
    assert.ok(secondPrompt.endsWith(THINKING_NARRATION_GUIDE))
  } finally {
    env.cleanup()
  }
})

test('thinkingNarration 关闭时提示词不追加过程说明要求', async () => {
  const env = setup({ thinkingNarration: false })
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    await collect(adapter.stream({
      provider: 'doubao-cli',
      model: 'm1',
      sessionId: 'sess-no-guide',
      messages: [{ role: 'user', content: [{ type: 'text', text: '普通问题' }] }],
    }))
    const calls = readArgvLog(env.logFile).filter(args => args.includes('-p'))
    assert.equal(calls.at(-1)[calls.at(-1).indexOf('-p') + 1], '[用户]\n普通问题')
  } finally {
    env.cleanup()
  }
})

test('AbortSignal 中止时返回 aborted finish', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const controller = new AbortController()
    const started = Date.now()
    setTimeout(() => controller.abort(), 150)
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      signal: controller.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'SLEEP' }] }],
    }))
    assert.ok(Date.now() - started < 5000)
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    assert.equal(finish.reason.kind, 'aborted')
  } finally {
    env.cleanup()
  }
})

test('未知模型给出可读错误', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    await assert.rejects(
      collect(adapter.stream({ provider: 'doubao-cli', model: 'nope', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })),
      /未知的豆包 CLI 模型/,
    )
  } finally {
    env.cleanup()
  }
})

test('停用 enableProvider 时不注册适配器', async () => {
  const env = setup()
  env.dispose()
  const fresh = createFakeCtx()
  try {
    apply(fresh.ctx, { cliPath: env.cliPath, enableProvider: false, checkinEnabled: false })
    assert.equal(fresh.adapters.size, 0)
    assert.equal(fresh.directories.length, 0)
    assert.equal(fresh.discoveries.size, 0)
  } finally {
    fresh.dispose()
    env.cleanup()
  }
})

test('Config schema 暴露 volatile 字段、默认值与中文说明', () => {
  const fields = Config.dict
  assert.ok(fields !== undefined)
  for (const key of ['enableProvider', 'cliPath', 'workspace', 'permissionMode', 'timeoutSeconds', 'concurrency', 'effort', 'hiddenModelIds', 'maxPromptChars', 'includeSystemPrompt', 'thinkingNarration', 'thinkingTitlePassthrough', 'extraArgs', 'checkinEnabled', 'checkinHour', 'checkinMinute', 'checkinCookie']) {
    assert.equal(fields[key]?.meta?.volatile, true, `${key} 必须是 volatile 字段`)
    assert.equal(typeof fields[key]?.meta?.description, 'string', `${key} 必须有说明文字`)
    assert.ok(fields[key].meta.description.length > 0)
  }
  assert.equal(fields.providerId, undefined)
  assert.equal(fields.displayName, undefined)
  assert.equal(fields.enabledModelIds, undefined)
  assert.equal(fields.timeoutSeconds.meta.min, 10)
  assert.equal(fields.timeoutSeconds.meta.max, 3600)
  const resolved = unwrapVolatileDeep(Config({ timeoutSeconds: 120 }))
  assert.equal(resolved.timeoutSeconds, 120)
  assert.equal(resolved.concurrency, 1)
  assert.equal(resolved.includeSystemPrompt, true)
  assert.equal(resolved.thinkingNarration, true)
  assert.equal(resolved.thinkingTitlePassthrough, false)
  assert.deepEqual(resolved.hiddenModelIds, [])
  assert.equal(resolved.permissionMode, 'ask_risky')
  assert.equal(resolved.checkinEnabled, true)
  assert.equal(resolved.checkinHour, 8)
  assert.equal(resolved.checkinMinute, 10)
  assert.equal(resolved.checkinCookie, '')
})

test('normalizeConfig 会解开 volatile 活引用并支持新字段', () => {
  const warnings = []
  const config = normalizeConfig({
    timeoutSeconds: { get: () => 42 },
    includeSystemPrompt: { get: () => false },
    thinkingNarration: { get: () => false },
    effort: { get: () => 'high' },
    hiddenModelIds: { get: () => ['9', ' m1 '] },
    extraArgs: { get: () => ['--x'] },
  }, message => warnings.push(message))
  assert.equal(config.timeoutSeconds, 42)
  assert.equal(config.includeSystemPrompt, false)
  assert.equal(config.thinkingNarration, false)
  assert.equal(config.effort, 'high')
  assert.deepEqual(config.hiddenModelIds, ['9', 'm1'])
  assert.deepEqual(config.extraArgs, ['--x'])
  assert.equal(warnings.length, 0)

  const clamped = normalizeConfig({ timeoutSeconds: 999999, concurrency: 99, effort: 'bogus' })
  assert.equal(clamped.timeoutSeconds, 3600)
  assert.equal(clamped.concurrency, 8)
  assert.equal(clamped.effort, '')
})

test('注册可配置供应商目录与模型发现，并声明 settingsNs', async () => {
  const env = setup()
  try {
    assert.equal(env.directories.length, 1)
    assert.equal(env.directories[0].provider, 'doubao-cli')
    assert.equal(env.directories[0].displayName, '豆包 CLI')
    assert.equal(env.directories[0].settingsNs, 'dsh-connect-doubao-cli')
    assert.deepEqual(env.directories[0].settingsPath, [])
    assert.equal(env.discoveries.size, 1)
    const discover = env.discoveries.get('dsh-connect-doubao-cli')
    const found = await discover({ provider: 'doubao-cli' })
    assert.deepEqual(found.map(model => model.id), ['9', 'm1'])
    assert.equal(found[0].contextWindow, 256000)
    assert.deepEqual(found[0].inputModalities, ['text'])
    assert.deepEqual(await discover({ provider: 'other' }), [])
  } finally {
    env.cleanup()
  }
})

test('volatile 热更新：修改 hiddenModelIds 后自动刷新模型目录并立即生效', async () => {
  const env = setup()
  env.dispose()
  const fresh = createFakeCtx()
  let hidden = []
  let includeSystem = true
  const raw = {
    cliPath: env.cliPath,
    workspace: env.dir,
    timeoutSeconds: { get: () => 20 },
    hiddenModelIds: { get: () => hidden },
    includeSystemPrompt: { get: () => includeSystem },
    checkinEnabled: false,
  }
  apply(fresh.ctx, raw)
  try {
    const adapter = fresh.adapters.get('doubao-cli')
    let models = await adapter.listModels('doubao-cli')
    assert.deepEqual(models.map(model => model.id), ['9', 'm1'])

    hidden = ['m1']
    includeSystem = false
    fresh.emit('loader/volatile-update')
    await new Promise(resolve => setTimeout(resolve, 700))
    models = await adapter.listModels('doubao-cli')
    assert.deepEqual(models.map(model => model.id), ['9'])

    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: 'm1',
      sessionId: 'sess-hot',
      system: '不应出现的系统提示',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一轮' }] },
      ],
    }))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    const calls = readArgvLog(env.logFile).filter(args => args.includes('-p'))
    const prompt = calls.at(-1)[calls.at(-1).indexOf('-p') + 1]
    assert.equal(prompt.includes('不应出现的系统提示'), false)
    assert.match(prompt, /\[用户\]\n第一轮/)
  } finally {
    fresh.dispose()
    env.cleanup()
  }
})
test('纯文本回答：开头的 💭 思考段单独成思考块，正文不混入', async () => {
  const env = setup()
  try {
    const adapter = env.adapters.get('doubao-cli')
    await adapter.listModels('doubao-cli')
    const chunks = await collect(adapter.stream({
      provider: 'doubao-cli',
      model: '9',
      sessionId: 'sess-thought',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'THOUGHT 直接回答' }] }],
    }))
    const reasoningEnds = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    assert.equal(reasoningEnds.length, 1)
    assert.equal(reasoningEnds[0].block.text, '我先理一下思路。')
    const textEnds = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    assert.equal(textEnds.length, 1)
    assert.equal(textEnds[0].block.text, '这是整理好的回答。')
    const starts = chunks.filter(chunk => chunk.type === 'block-start' && (chunk.blockType === 'text' || chunk.blockType === 'reasoning'))
    assert.deepEqual(starts.map(chunk => chunk.blockType), ['reasoning', 'text'])
    // 思考与正文都按增量流式输出，而不是最后一次性块结。
    const thoughtDeltas = chunks.filter(chunk => chunk.type === 'reasoning-delta')
    assert.deepEqual(thoughtDeltas.map(chunk => chunk.text), ['我先理一下思路。'])
    const textDeltas = chunks.filter(chunk => chunk.type === 'text-delta')
    assert.deepEqual(textDeltas.map(chunk => chunk.text), ['这是整理好的回答。'])
    const reasoningStart = chunks.findIndex(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning')
    const textStart = chunks.findIndex(chunk => chunk.type === 'block-start' && chunk.blockType === 'text')
    assert.ok(thoughtDeltas[0] && chunks.indexOf(thoughtDeltas[0]) > reasoningStart && chunks.indexOf(thoughtDeltas[0]) < textStart)
  } finally {
    env.cleanup()
  }
})
