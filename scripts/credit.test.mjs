/**
 * credit.js 单元测试：剩余积分读取、缓存、刷新与订阅概览接口解析。
 *
 * 运行：node --test scripts/credit.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createCredit,
  CREDIT_OVERVIEW_URL,
  CREDIT_TTL_MS,
  fetchDoubaoCredit,
  parseCreditOverview,
} from '../lib/credit.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-credit-test-'))
}

function baseDeps(dir, overrides = {}) {
  return {
    getConfig: () => ({ checkinCookie: 'sessionid=abc' }),
    statePath: join(dir, 'credit-state.json'),
    overviewImpl: async () => 143,
    discoverCookie: async () => ({ cookie: 'sessionid=abc', source: '测试' }),
    now: () => new Date(),
    ...overrides,
  }
}

test('无缓存时直调订阅概览接口读取剩余积分并落盘', async () => {
  const dir = tempDir()
  let calls = 0
  let seenCookie = ''
  const credit = createCredit(baseDeps(dir, {
    overviewImpl: async ({ cookie }) => { calls += 1; seenCookie = cookie; return 143 },
  }))
  assert.equal(credit.snapshot().amount, null)
  const snap = await credit.refresh()
  assert.equal(snap.amount, 143)
  assert.equal(snap.error, '')
  assert.equal(calls, 1)
  assert.equal(seenCookie, 'sessionid=abc')
  assert.equal(credit.snapshot().amount, 143)
  const saved = JSON.parse(readFileSync(join(dir, 'credit-state.json'), 'utf8'))
  assert.equal(saved.amount, 143)
})

test('TTL 内命中缓存不重复请求，force 忽略缓存', async () => {
  const dir = tempDir()
  let calls = 0
  const credit = createCredit(baseDeps(dir, {
    overviewImpl: async () => { calls += 1; return 300 + calls },
  }))
  const first = await credit.refresh()
  assert.equal(first.amount, 301)
  assert.equal(calls, 1)
  // TTL 内不重复拉取
  const second = await credit.refresh()
  assert.equal(second.amount, 301)
  assert.equal(calls, 1)
  // force 忽略缓存
  const third = await credit.refresh(true)
  assert.equal(third.amount, 302)
  assert.equal(calls, 2)
})

test('接口失败时保留旧值并记录错误', async () => {
  const dir = tempDir()
  let fail = false
  const credit = createCredit(baseDeps(dir, {
    overviewImpl: async () => {
      if (fail) throw new Error('网络不可用')
      return 350
    },
  }))
  await credit.refresh()
  assert.equal(credit.snapshot().amount, 350)
  fail = true
  const next = await credit.refresh(true)
  assert.equal(next.amount, 350)
  assert.match(next.error, /网络不可用/)
  assert.equal(credit.snapshot().amount, 350)
})

test('TTL 过期后自动重新读取', async () => {
  const dir = tempDir()
  let current = 100
  let tick = new Date('2026-12-19T08:00:00+08:00')
  const credit = createCredit(baseDeps(dir, {
    overviewImpl: async () => current,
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
  let calls = 0
  const credit = createCredit(baseDeps(dir, {
    overviewImpl: async () => { calls += 1; return 999 },
  }))
  const snap = credit.snapshot()
  assert.equal(snap.amount, 500)
  await credit.refresh()
  assert.equal(calls, 0)
})

test('未配置 Cookie 时使用本机发现的登录态', async () => {
  const dir = tempDir()
  let seenCookie = ''
  const credit = createCredit(baseDeps(dir, {
    getConfig: () => ({ checkinCookie: '' }),
    discoverCookie: async () => ({ cookie: 'sessionid=local; uid_tt=xyz', source: '豆包工作' }),
    overviewImpl: async ({ cookie }) => { seenCookie = cookie; return 88 },
  }))
  const snap = await credit.refresh()
  assert.equal(snap.amount, 88)
  assert.equal(seenCookie, 'sessionid=local; uid_tt=xyz')
})

test('剩余积分为 0 也是合法值，不当作无数据', async () => {
  const dir = tempDir()
  const credit = createCredit(baseDeps(dir, { overviewImpl: async () => 0 }))
  const snap = await credit.refresh()
  assert.equal(snap.amount, 0)
  assert.equal(snap.error, '')
  assert.equal(credit.snapshot().amount, 0)
})

test('没有可用 Cookie 时记录错误且不请求接口', async () => {
  const dir = tempDir()
  let calls = 0
  const credit = createCredit(baseDeps(dir, {
    getConfig: () => ({ checkinCookie: '' }),
    discoverCookie: async () => undefined,
    overviewImpl: async () => { calls += 1; return 1 },
  }))
  const snap = await credit.refresh()
  assert.equal(snap.amount, null)
  assert.match(snap.error, /Cookie/)
  assert.equal(calls, 0)
})

test('parseCreditOverview 解析 total_remaining_amount 并识别异常响应', () => {
  assert.equal(parseCreditOverview({
    code: 0,
    data: { quota_balance_overview: { total_remaining_amount: '143' } },
  }), 143)
  assert.equal(parseCreditOverview({
    code: 0,
    data: { quota_balance_overview: { total_remaining_amount: 0 } },
  }), 0)
  assert.throws(() => parseCreditOverview({ code: 710010702, msg: '签名错误' }), /签名错误/)
  assert.throws(() => parseCreditOverview({ code: 0, data: {} }), /没有返回剩余积分/)
  assert.throws(() => parseCreditOverview({ code: 0, data: { quota_balance_overview: { total_remaining_amount: 'abc' } } }), /没有返回剩余积分/)
})

test('fetchDoubaoCredit 直调订阅概览接口并带上登录 Cookie', async () => {
  assert.match(CREDIT_OVERVIEW_URL, /^https:\/\/www\.doubao\.com\/alice\/commerce\/sale\/subscription\/overview\/\?/)
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return {
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { quota_balance_overview: { total_remaining_amount: '143' } } }),
    }
  }
  const amount = await fetchDoubaoCredit({ cookie: 'sessionid=abc', fetchImpl })
  assert.equal(amount, 143)
  assert.equal(seen.url, CREDIT_OVERVIEW_URL)
  assert.equal(seen.init.method, 'POST')
  assert.equal(seen.init.headers.cookie, 'sessionid=abc')
  assert.deepEqual(JSON.parse(seen.init.body), { product_line: 'membership' })
})

test('fetchDoubaoCredit 在 HTTP 失败时抛出错误', async () => {
  const fetchImpl = async () => ({ ok: false, status: 502, json: async () => ({}) })
  await assert.rejects(fetchDoubaoCredit({ cookie: 'sessionid=abc', fetchImpl }), /HTTP 502/)
})
test('手动 Cookie 为空时复用直连登录态', async () => {
  const dir = tempDir()
  let seenCookie = ''
  const credit = createCredit(baseDeps(dir, {
    getConfig: () => ({ checkinCookie: '' }),
    discoverCookie: async () => undefined,
    resolveDirectCookie: async () => 'sessionid=direct-login; foo=1',
    overviewImpl: async ({ cookie }) => { seenCookie = cookie; return 88 },
  }))
  const snap = await credit.refresh()
  assert.equal(snap.amount, 88)
  assert.equal(seenCookie, 'sessionid=direct-login; foo=1')
})
