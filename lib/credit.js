/**
 * 豆包账号积分（「天天领额度」活动页展示的累计额度）读取服务。
 *
 * 数据来源优先级：
 *   1. 今天的签到状态（checkin-state.json 的 totalAmount）——零开销，签到/查询后即时更新；
 *   2. 本模块自己的缓存（credit-state.json，TTL 内直接用）；
 *   3. 无头浏览器 dry-run 打开活动页读取（与签到同一条链路，只读不点）。
 *
 * @module dsh-connect-doubao-cli/credit
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { beijingDayKey, cookieHasSessionId, defaultCheckinStateFile, discoverLocalCookie, normalizeCookie, readCheckinState } from './checkin.js'
import { runBrowserCheckin } from './checkin-browser.js'
import { resolveDshHome } from './conversation-store.js'

export { cookieHasSessionId, normalizeCookie }

/** 缓存有效期：积分只在签到/做任务时增长，12 小时足够新。 */
export const CREDIT_TTL_MS = 12 * 60 * 60 * 1000
/** 启动后首次自动刷新的延迟，避免和 DSH 首屏抢资源。 */
export const CREDIT_START_DELAY_MS = 8_000

/** 默认积分缓存文件：$DSH_HOME/connect-doubao-cli/credit-state.json。 */
export function defaultCreditStateFile() {
  return join(resolveDshHome(), 'connect-doubao-cli', 'credit-state.json')
}

function readCreditState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (state !== null && typeof state === 'object' && Number(state.amount) > 0) {
      return {
        version: 1,
        amount: Number(state.amount),
        updatedAt: typeof state.updatedAt === 'string' ? state.updatedAt : '',
        error: typeof state.error === 'string' ? state.error : '',
      }
    }
  } catch {
    // 文件不存在或损坏：按无缓存处理
  }
  return undefined
}

/**
 * 积分读取服务。
 *
 * @param {object} deps
 * @param {() => import('./config.js').DEFAULT_CONFIG} deps.getConfig - 读取当前配置（用 checkinCookie）。
 * @param {{ info?: Function, warn?: Function }} [deps.log]
 * @param {string} [deps.statePath] - 积分缓存文件路径。
 * @param {string} [deps.checkinStatePath] - 签到状态文件路径（当日结果零开销复用）。
 * @param {typeof runBrowserCheckin} [deps.browserImpl] - 活动页读取实现（可注入假实现）。
 * @param {typeof discoverLocalCookie} [deps.discoverCookie] - 本机 Cookie 发现（可注入）。
 * @param {() => Date} [deps.now]
 */
export function createCredit({
  getConfig,
  log = {},
  statePath = defaultCreditStateFile(),
  checkinStatePath = defaultCheckinStateFile(),
  browserImpl = runBrowserCheckin,
  discoverCookie = discoverLocalCookie,
  now = () => new Date(),
} = {}) {
  const info = typeof log.info === 'function' ? log.info.bind(log) : () => {}
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}

  let cached = readCreditState(statePath)
  /** @type {Promise<any> | undefined} */
  let inFlight
  let started = false
  /** @type {NodeJS.Timeout | undefined} */
  let timer

  async function persist(next) {
    try {
      await mkdir(dirname(statePath), { recursive: true })
      const tmp = `${statePath}.tmp`
      await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
      await rename(tmp, statePath)
    } catch (error) {
      warn(`积分缓存写入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async function resolveCookie() {
    const configured = normalizeCookie(getConfig().checkinCookie)
    if (configured !== '' && cookieHasSessionId(configured)) return configured
    const found = await discoverCookie()
    if (found !== undefined && cookieHasSessionId(found.cookie)) return found.cookie
    throw new Error('未找到可用的豆包登录 Cookie（可先在设置里粘贴 Cookie，或登录豆包工作桌面端后重试）')
  }

  /** 用无头浏览器 dry-run 打开活动页读取累计积分。 */
  async function fetchByBrowser() {
    const cookie = await resolveCookie()
    const result = await browserImpl(cookie, { dryRun: true, timeoutMs: 90_000 })
    const amount = Number(result?.totalAmount) || 0
    if (amount <= 0) throw new Error('豆包活动页没有返回积分数据')
    return amount
  }

  /** 当天签到状态里的积分（签到/补签后即时可用，零开销）。 */
  function checkinAmount() {
    const state = readCheckinState(checkinStatePath)
    if (state?.day === beijingDayKey(now()) && state?.ok === true && Number(state.totalAmount) > 0) {
      return {
        amount: Number(state.totalAmount),
        updatedAt: typeof state.checkedAt === 'string' && state.checkedAt !== '' ? state.checkedAt : now().toISOString(),
      }
    }
    return undefined
  }

  /**
   * 刷新积分。并发调用复用同一个进行中的任务。
   * @param {boolean} [force] - 忽略缓存有效期（当日签到结果仍然零开销优先）。
   */
  function refresh(force = false) {
    if (inFlight !== undefined) return inFlight
    inFlight = (async () => {
      const fromCheckin = checkinAmount()
      if (fromCheckin !== undefined) {
        const next = { version: 1, amount: fromCheckin.amount, updatedAt: fromCheckin.updatedAt, error: '' }
        if (next.amount !== cached?.amount || next.updatedAt !== cached?.updatedAt || cached?.error) {
          cached = next
          await persist(next)
        }
        return next
      }
      const updatedAtMs = cached?.updatedAt ? Date.parse(cached.updatedAt) : 0
      const fresh = cached?.amount > 0
        && Number.isFinite(updatedAtMs)
        && now().getTime() - updatedAtMs < CREDIT_TTL_MS
      if (!force && fresh) return cached
      const attemptAt = now().toISOString()
      try {
        const amount = await fetchByBrowser()
        const next = { version: 1, amount, updatedAt: attemptAt, error: '' }
        cached = next
        await persist(next)
        info(`已读取豆包积分：${amount}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        cached = { version: 1, amount: cached?.amount ?? 0, updatedAt: cached?.updatedAt ?? '', error: message }
        await persist(cached)
        warn(`读取豆包积分失败：${message}`)
      }
      return cached
    })().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  /** 启动：稍后自动刷新一次。 */
  function start() {
    started = true
    arm()
  }

  function arm(delayMs = CREDIT_START_DELAY_MS) {
    clearTimer()
    if (!started) return
    timer = setTimeout(() => {
      timer = undefined
      void refresh().catch(() => {})
    }, Math.max(0, delayMs))
    timer.unref?.()
  }

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  function stop() {
    started = false
    clearTimer()
  }

  /** 供状态路由与设置页使用的快照。 */
  function snapshot() {
    const fromCheckin = checkinAmount()
    if (fromCheckin !== undefined) {
      return { amount: fromCheckin.amount, updatedAt: fromCheckin.updatedAt, refreshing: inFlight !== undefined, error: '' }
    }
    return {
      amount: cached?.amount > 0 ? cached.amount : null,
      updatedAt: cached?.updatedAt || null,
      refreshing: inFlight !== undefined,
      error: cached?.error ?? '',
    }
  }

  return { refresh, snapshot, start, stop, readState: () => cached }
}
