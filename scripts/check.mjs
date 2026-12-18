/**
 * 本地自检脚本：不启动 DSH，直接加载插件并调用本机真实的 doubao CLI。
 *
 * 用法：
 *   node scripts/check.mjs                  # 探测 CLI、列出模型目录
 *   node scripts/check.mjs --call           # 额外真实调用一次模型（消耗少量额度）
 *   node scripts/check.mjs --call --model seed-lite-7b --prompt "只回复：OK"
 */

import { apply } from '../lib/index.js'

const args = process.argv.slice(2)
const shouldCall = args.includes('--call')
const argValue = (flag, fallback) => {
  const index = args.indexOf(flag)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}
const model = argValue('--model', 'seed-lite-7b')
const prompt = argValue('--prompt', '只回复：OK')

const adapters = new Map()
const disposers = []
const logs = []
const ctx = {
  logger: {
    info: (...parts) => { const line = `[info] ${parts.join(' ')}`; logs.push(line); console.log(line) },
    warn: (...parts) => { const line = `[warn] ${parts.join(' ')}`; logs.push(line); console.log(line) },
    debug: () => {},
  },
  llm: {
    registerAdapter(providers, adapter) {
      for (const provider of providers) adapters.set(provider, adapter)
      const handle = () => { for (const provider of providers) adapters.delete(provider) }
      handle.replace = () => {}
      return handle
    },
  },
  effect(fn) { const disposer = fn(); if (typeof disposer === 'function') disposers.push(disposer) },
  inject() {},
  get() { return undefined },
}

const config = { ...(argValue('--cli', '') ? { cliPath: argValue('--cli', '') } : {}) }
apply(ctx, config)
const adapter = adapters.get('doubao-cli')
if (adapter === undefined) {
  console.error('插件未注册适配器')
  process.exit(1)
}

const models = await adapter.listModels('doubao-cli')
console.log(`\n模型目录（${models.length} 个）：`)
for (const entry of models) {
  const resolved = await adapter.resolveModel('doubao-cli', entry.id)
  const efforts = resolved.reasoning?.efforts?.map(effort => `${effort.id}(${effort.name})`).join(' / ') ?? '无'
  console.log(`  ${entry.id.padEnd(36)} ${entry.name}  强度: ${efforts}${resolved.reasoning?.defaultEffort ? `  默认: ${resolved.reasoning.defaultEffort}` : ''}`)
}

if (shouldCall) {
  const available = models.some(entry => entry.id === model)
  if (!available) {
    console.error(`\n模型 ${model} 不在目录中，可用：${models.map(entry => entry.id).join(', ')}`)
    process.exit(1)
  }
  console.log(`\n真实调用：model=${model} prompt=${JSON.stringify(prompt)}`)
  const started = Date.now()
  let text = ''
  let finish
  for await (const chunk of adapter.stream({
    provider: 'doubao-cli',
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  })) {
    if (chunk.type === 'reasoning-delta') process.stdout.write(`[过程] ${chunk.text}\n`)
    if (chunk.type === 'text-delta') { text += chunk.text; process.stdout.write(chunk.text) }
    if (chunk.type === 'finish') finish = chunk.reason
  }
  console.log(`\n\n回答：${JSON.stringify(text)}`)
  console.log(`耗时：${((Date.now() - started) / 1000).toFixed(1)}s，finish：${JSON.stringify(finish)}`)
}

for (const disposer of disposers) disposer()