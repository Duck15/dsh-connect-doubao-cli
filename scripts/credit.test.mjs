/**
 * credit.js 单元测试：积分读取的优先级与缓存行为。
 *
 * 运行：node --test scripts/credit.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCredit, CREDIT_TTL_MS } from '../lib/credit.js'
import { beijingDayKey } from '../lib/checkin.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-credit-test-'))
}

function baseDeps(dir, overrides = {}) {
  return {
    getConfig: () => ({ checkinCookie: 'sessionid=abc' }),
    statePath: join(dir, 'credit-state.json'),
    checkinStatePath: join(dir, 'checkin-state.json'),
    browserImpl: async () => ({ state: 'already', totalAmount: 400 }),
    discoverCookie: async () => ({ cookie: 'sessionid=abc', source: '测试' }),
    now: () => new Date(),
    ...overrides,
  }
}

test('当日签到结果零开销优先，不启动浏览器', async () => {
  const dir = tempDir()
  let browserCalls = 0
  const credit = createCredit(baseDeps(dir, {
    browserImpl: async () => { browserCalls += 1; return { state: 'already', totalAmount: 400 } },
  }))
  writeFileSync(credit === undefined ? '' : join(dir, 'checkin-state.json'), JSON.stringify({
    version: 1, day: beijingDayKey(), ok: true, state: 'signed', credit: 200, totalAmount: 400,
    checkedAt: new Date().toISOString(),
  }))
  const snap = await credit.refresh()
  assert.equal(snap.amount, 400)
  assert.equal(snap.error, '')
  assert.equal(browserCalls, 0)
  assert.equal(credit.snapshot().amount, 400)
})

test('无当日签到时走浏览器 dry-run，并按 TTL 缓存', async () => {
  const dir = tempDir()
  let browserCalls = 0
  const credit = createCredit(baseDeps(dir, {
    browserImpl: async () => { browserCalls += 1; return { state: 'pending', totalAmount: 300 } },
  }))
  const first = await credit.refresh()
  assert.equal(first.amount, 300)
  assert.equal(browserCalls, 1)
  // TTL 内不重复拉取
  await credit.refresh()
  assert.equal(browserCalls, 1)
  // force 忽略缓存
  await credit.refresh(true)
  assert.equal(browserCalls, 2)
})

test('浏览器失败时保留旧值并记录错误', async () => {
  const dir = tempDir()
  let fail = false
  const credit = createCredit(baseDeps(dir, {
    browserImpl: async () => {
      if (fail) throw new Error('活动页加载超时')
      return { state: 'already', totalAmount: 350 }
    },
  }))
  await credit.refresh()
  assert.equal(credit.snapshot().amount, 350)
  fail = true
  const next = await credit.refresh(true)
  assert.equal(next.amount, 350)
  assert.match(next.error, /活动页加载超时/)
  assert.equal(credit.snapshot().amount, 350)
})

test('TTL 过期后自动重新读取', async () => {
  const dir = tempDir()
  let current = 100
  let tick = new Date('2026-12-17T08:00:00+08:00')
  const credit = createCredit(baseDeps(dir, {
    browserImpl: async () => ({ state: 'already', totalAmount: current }),
    now: () => tick,
  }))
  const first = await credit.refresh()
  assert.equal(first.amount, 100)
  current = 200
  tick = new Date(tick.getTime() + CREDIT_TTL_MS + 60_000)
  const next = await credit.refresh()
  assert.equal(next.amount, 200)
})

test('缓存文件持久化：重启后可直接命中缓存', async () => {
  const dir = tempDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'credit-state.json'), JSON.stringify({
    version: 1, amount: 500, updatedAt: new Date().toISOString(), error: '',
  }))
  let browserCalls = 0
  const credit = createCredit(baseDeps(dir, {
    browserImpl: async () => { browserCalls += 1; return { state: 'already', totalAmount: 999 } },
  }))
  const snap = credit.snapshot()
  assert.equal(snap.amount, 500)
  await credit.refresh()
  assert.equal(browserCalls, 0)
})
