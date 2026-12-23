/**
 * 单元测试：豆包每日签到的响应解析、Cookie 规整、北京时间调度与状态落盘。
 * 全部用假实现 / 假时钟，不访问网络、不启动浏览器。
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CHECKIN_START_DELAY_MS,
  beijingDayKey,
  cookieHasSessionId,
  createCheckin,
  nextBeijingTime,
  normalizeCookie,
  readCheckinState,
  todayBeijingTime,
} from '../lib/checkin.js'
import {
  DoubaoAuthError,
  DoubaoNoTaskError,
  browserCandidates,
  parseCampaignDetail,
  parseCheckinClaim,
} from '../lib/checkin-browser.js'

const DETAIL_NOT_CHECKED = {
  code: 0,
  data: {
    tasks: [{
      task_kind: 'daily_signin',
      daily_checkin: { checked_in_today: false, continuous_days: 2, reward: { reward_amount: 200 } },
    }],
    progress: { total_amount: 400 },
  },
}

test('北京时间日期键与下一次签到时刻', () => {
  // 2026-12-17 00:30 北京时间 = 2026-12-16 16:30 UTC
  assert.equal(beijingDayKey(new Date('2026-12-16T16:30:00Z')), '2026-12-17')
  assert.equal(beijingDayKey(new Date('2026-12-17T15:59:59Z')), '2026-12-17')
  assert.equal(beijingDayKey(new Date('2026-12-17T16:00:00Z')), '2026-12-18')

  const before = new Date('2026-12-17T00:00:00Z') // 北京 08:00
  assert.equal(todayBeijingTime(before, 8, 10), Date.parse('2026-12-17T00:10:00Z'))
  assert.equal(nextBeijingTime(before, 8, 10), Date.parse('2026-12-17T00:10:00Z'))
  const after = new Date('2026-12-17T02:00:00Z') // 北京 10:00
  assert.equal(todayBeijingTime(after, 8, 10), Date.parse('2026-12-17T00:10:00Z'))
  assert.equal(nextBeijingTime(after, 8, 10), Date.parse('2026-12-18T00:10:00Z'))
})

test('Cookie 规整与登录态判断', () => {
  assert.equal(normalizeCookie(' Cookie: sessionid=abc ;  foo=1;\n'), 'sessionid=abc; foo=1')
  assert.equal(cookieHasSessionId('sessionid=abc; foo=1'), true)
  assert.equal(cookieHasSessionId('foo=1'), false)
})

test('解析活动面板：未签、已签、登录失效、无签到任务', () => {
  const status = parseCampaignDetail(DETAIL_NOT_CHECKED)
  assert.deepEqual(status, { checkedIn: false, continuousDays: 2, rewardAmount: 200, totalAmount: 400 })

  const checked = parseCampaignDetail({
    code: 0,
    data: { tasks: [{ task_kind: 'daily_signin', daily_checkin: { checked_in_today: true, continuous_days: 3, reward: { reward_amount: 200 } } }] },
  })
  assert.equal(checked.checkedIn, true)
  assert.equal(checked.continuousDays, 3)

  assert.throws(
    () => parseCampaignDetail({ code: 710012001, msg: '登录已过期' }),
    error => error instanceof DoubaoAuthError,
  )
  assert.throws(
    () => parseCampaignDetail({ code: 0, data: { tasks: [{ task_kind: 'other' }] } }),
    error => error instanceof DoubaoNoTaskError && error.detail.kinds[0] === 'other',
  )
})

test('解析领取响应：成功、幂等、登录失效、风控、系统错误', () => {
  assert.deepEqual(parseCheckinClaim({ code: 0, data: { reward_amount: 200 } }), { idempotent: false, rewardAmount: 200 })
  assert.deepEqual(parseCheckinClaim({ code: 200, data: { idempotent: true } }), { idempotent: true, rewardAmount: 0 })
  assert.throws(() => parseCheckinClaim({ code: 710012001 }), error => error instanceof DoubaoAuthError)
  assert.throws(() => parseCheckinClaim({ code: 710022004 }), /人机验证/)
  assert.throws(() => parseCheckinClaim({ code: 710010702, msg: '系统错误' }), /710010702/)
})

test('浏览器候选：支持环境变量覆盖并按平台列出', () => {
  const overridden = browserCandidates({ platform: 'darwin', env: { DSH_DOUBAO_CHROME: '/custom/chrome' }, home: '/Users/me' })
  assert.equal(overridden[0], '/custom/chrome')
  assert.ok(overridden.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
  assert.ok(overridden.includes('/Users/me/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
  const win = browserCandidates({ platform: 'win32', env: { PROGRAMFILES: 'C:\\Program Files' }, home: 'C:\\Users\\me' })
  assert.ok(win.some(file => /Google[\\/]Chrome/.test(file)))
})

test('签到状态落盘：成功后当天定时任务跳过；无 Cookie 时记录失败原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-checkin-test-'))
  const statePath = join(dir, 'checkin-state.json')
  const now = () => new Date('2026-12-17T00:30:00Z') // 北京 08:30
  const config = { checkinEnabled: true, checkinHour: 8, checkinMinute: 10, checkinCookie: '' }
  try {
    let implCalls = 0
    let received
    const checkinImpl = async (cookie, options) => {
      implCalls += 1
      received = { cookie, options }
      return { state: 'signed', credit: 200, continuousDays: 1, totalAmount: 400 }
    }
    const manager = createCheckin({
      getConfig: () => config,
      statePath,
      now,
      discoverCookie: async () => ({ cookie: 'sessionid=abc; foo=1', source: '测试库' }),
      checkinImpl,
    })
    const state = await manager.runNow('manual')
    assert.equal(state.ok, true)
    assert.equal(state.state, 'signed')
    assert.equal(state.credit, 200)
    assert.equal(state.continuousDays, 1)
    assert.equal(state.cookieSource, '测试库')
    assert.equal(implCalls, 1)
    assert.equal(received.cookie, 'sessionid=abc; foo=1')
    assert.equal(received.options.timeoutMs, 120_000)

    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.equal(saved.day, '2026-12-17')
    assert.equal(saved.ok, true)

    const snapshot = manager.snapshot()
    assert.equal(snapshot.enabled, true)
    assert.equal(snapshot.today.ok, true)
    assert.equal(snapshot.today.credit, 200)

    const skipped = await manager.runNow('scheduled')
    assert.equal(implCalls, 1)
    assert.equal(skipped.ok, true)

    // 没找到 Cookie 时写失败状态，不抛异常
    const failedPath = join(dir, 'failed-state.json')
    const noCookie = createCheckin({
      getConfig: () => config,
      statePath: failedPath,
      now,
      discoverCookie: async () => undefined,
      checkinImpl,
    })
    const failed = await noCookie.runNow('scheduled')
    assert.equal(failed.ok, false)
    assert.match(failed.error, /Cookie/)
    assert.equal(readCheckinState(failedPath).ok, false)
    assert.equal(noCookie.snapshot().today.ok, false)
    assert.match(noCookie.snapshot().today.error, /Cookie/)
    assert.equal(implCalls, 1)

    // 签到实现抛错时也落盘错误信息
    const errorPath = join(dir, 'error-state.json')
    const broken = createCheckin({
      getConfig: () => ({ ...config, checkinCookie: 'sessionid=manual' }),
      statePath: errorPath,
      now,
      discoverCookie: async () => undefined,
      checkinImpl: async () => { throw new Error('活动服务返回 710010702') },
    })
    const errored = await broken.runNow('manual')
    assert.equal(errored.ok, false)
    assert.match(errored.error, /710010702/)
    assert.equal(broken.snapshot().cookieSource, '手动配置')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('没有手动 Cookie 与浏览器 Cookie 时复用直连登录态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-checkin-direct-'))
  const statePath = join(dir, 'checkin-state.json')
  const now = () => new Date('2026-12-17T00:30:00Z')
  const config = { checkinEnabled: true, checkinHour: 8, checkinMinute: 10, checkinCookie: '' }
  try {
    let receivedCookie = ''
    let directCalls = 0
    const manager = createCheckin({
      getConfig: () => config,
      statePath,
      now,
      discoverCookie: async () => undefined,
      resolveDirectCookie: async () => { directCalls += 1; return 'sessionid=direct; foo=1' },
      checkinImpl: async (cookie) => { receivedCookie = cookie; return { state: 'signed', credit: 100 } },
    })
    const state = await manager.runNow('manual')
    assert.equal(state.ok, true)
    assert.equal(state.cookieSource, '直连登录态')
    assert.equal(receivedCookie, 'sessionid=direct; foo=1')
    assert.equal(directCalls, 1)
    // 成功后缓存，不再重复解析直连登录态
    await manager.runNow('manual')
    assert.equal(directCalls, 1)
    // 登录态变化后可清空缓存重新读取
    manager.invalidateCookie()
    await manager.runNow('manual')
    assert.equal(directCalls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('调度：北京时间已过签到时刻则启动后尽快补签；未到则排到当天时刻', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-checkin-schedule-'))
  const statePath = join(dir, 'checkin-state.json')
  const config = { checkinEnabled: true, checkinHour: 8, checkinMinute: 10, checkinCookie: '' }
  try {
    const morning = new Date('2026-12-17T00:00:00Z') // 北京 08:00，未到 08:10
    const early = createCheckin({
      getConfig: () => config,
      statePath,
      now: () => morning,
      discoverCookie: async () => undefined,
    })
    early.start()
    assert.equal(early.snapshot().nextRunAt, '2026-12-17T00:10:00.000Z')
    early.stop()
    assert.equal(early.snapshot().nextRunAt, null)

    const late = new Date('2026-12-17T02:00:00Z') // 北京 10:00，已过 08:10，今天还没签
    const after = createCheckin({
      getConfig: () => config,
      statePath,
      now: () => late,
      discoverCookie: async () => undefined,
    })
    after.start()
    assert.equal(after.snapshot().nextRunAt, new Date(late.getTime() + CHECKIN_START_DELAY_MS).toISOString())
    after.stop()

    // 启动后手动触发一次失败，下一次应排在 30 分钟后（而不是几秒后立即重跑）
    const retry = createCheckin({
      getConfig: () => config,
      statePath,
      now: () => late,
      discoverCookie: async () => undefined,
      checkinImpl: async () => { throw new Error('活动服务返回 710010702') },
    })
    retry.start()
    await retry.runNow('manual')
    assert.equal(retry.snapshot().nextRunAt, new Date(late.getTime() + 30 * 60 * 1000).toISOString())
    retry.stop()

    const disabled = createCheckin({
      getConfig: () => ({ ...config, checkinEnabled: false }),
      statePath,
      now: () => late,
      discoverCookie: async () => undefined,
    })
    disabled.start()
    assert.equal(disabled.snapshot().nextRunAt, null)
    disabled.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
