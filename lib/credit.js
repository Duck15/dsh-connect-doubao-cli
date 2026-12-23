/**
 * 豆包账号积分（剩余可用额度）读取服务。
 *
 * 数据来源：豆包订阅概览接口
 *   POST https://www.doubao.com/alice/commerce/sale/subscription/overview/
 *   body {"product_line":"membership"}
 * 响应里的 data.quota_balance_overview.total_remaining_amount 就是账号剩余可用积分
 * （与网页版「余额」一致，例如 143）。该接口只要求登录 Cookie，不需要 msToken / a_bogus。
 *
 * 取值顺序：
 *   1. 本地积分缓存（credit-state.json，TTL 内直接用）；
 *   2. 用登录 Cookie 直调订阅概览接口读取。
 *
 * @module dsh-connect-doubao-cli/credit
 */

import { readFileSync } from 'node:fs'
import { mkdir, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { cookieHasSessionId, discoverLocalCookie, normalizeCookie } from './checkin.js'
import { resolveDshHome } from './dsh-home.js'

export { cookieHasSessionId, normalizeCookie }

/** 缓存有效期：剩余额度随使用实时减少，10 分钟足够新。 */
export const CREDIT_TTL_MS = 10 * 60 * 1000
/** 启动后首次自动刷新的延迟，避免和 DSH 首屏抢资源。 */
export const CREDIT_START_DELAY_MS = 8_000
/** 后台自动刷新间隔：与角标每 10 分钟拉取的节奏一致。 */
export const CREDIT_REFRESH_INTERVAL_MS = 10 * 60 * 1000

/** 订阅概览接口地址（只保留稳定参数，设备指纹类参数接口并不校验）。 */
export const CREDIT_OVERVIEW_URL = `https://www.doubao.com/alice/commerce/sale/subscription/overview/?${new URLSearchParams({
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'web',
  aid: '497858',
  real_aid: '497858',
  pkg_type: 'release_version',
  region: 'CN',
  sys_region: 'CN',
  samantha_web: '1',
  web_platform: 'browser',
  'use-olympus-account': '1',
}).toString()}`

const OVERVIEW_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'

/** 默认积分缓存文件：$DSH_HOME/connect-doubao-cli/credit-state.json。 */
export function defaultCreditStateFile() {
  return join(resolveDshHome(), 'connect-doubao-cli', 'credit-state.json')
}

function readCreditState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    const raw = state?.amount
    const amount = raw === null || raw === undefined || raw === '' ? NaN : Number(raw)
    if (state !== null && typeof state === 'object' && Number.isFinite(amount) && amount >= 0) {
      return {
        version: 1,
        amount,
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
 * 从订阅概览响应里取剩余可用积分（total_remaining_amount）。
 *
 * @param {unknown} payload - 接口 JSON 响应。
 * @returns {number}
 */
export function parseCreditOverview(payload) {
  const p = /** @type {any} */ (payload)
  const code = p?.code
  if (code !== undefined && code !== null && code !== 0 && code !== '0') {
    const message = p?.msg || p?.message
    throw new Error(`豆包订阅概览接口返回错误：${message || `code ${code}`}`)
  }
  const raw = p?.data?.quota_balance_overview?.total_remaining_amount
  const amount = Number(raw)
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(amount) || amount < 0) {
    throw new Error('豆包订阅概览没有返回剩余积分')
  }
  return amount
}

/**
 * 用登录 Cookie 直调豆包订阅概览接口，读取账号剩余可用积分。
 *
 * @param {object} options
 * @param {string} options.cookie - 含 sessionid 的 doubao.com Cookie 串。
 * @param {typeof fetch} [options.fetchImpl] - 可注入的 fetch 实现（测试用）。
 * @param {number} [options.timeoutMs] - 请求超时（毫秒）。
 * @returns {Promise<number>}
 */
export async function fetchDoubaoCredit({ cookie, fetchImpl = fetch, timeoutMs = 20_000 }) {
  if (typeof cookie !== 'string' || cookie === '') throw new Error('缺少豆包登录 Cookie')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetchImpl(CREDIT_OVERVIEW_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
        'content-type': 'application/json',
        origin: 'https://www.doubao.com',
        referer: 'https://www.doubao.com/',
        'user-agent': OVERVIEW_USER_AGENT,
        cookie,
      },
      body: JSON.stringify({ product_line: 'membership' }),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`豆包订阅概览接口 HTTP ${response.status}`)
    const payload = await response.json()
    return parseCreditOverview(payload)
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('豆包订阅概览接口请求超时')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 积分读取服务。
 *
 * @param {object} deps
 * @param {() => import('./config.js').DEFAULT_CONFIG} deps.getConfig - 读取当前配置（用 checkinCookie）。
 * @param {{ info?: Function, warn?: Function }} [deps.log]
 * @param {string} [deps.statePath] - 积分缓存文件路径。
 * @param {typeof fetchDoubaoCredit} [deps.overviewImpl] - 订阅概览接口读取实现（可注入假实现）。
 * @param {typeof discoverLocalCookie} [deps.discoverCookie] - 本机 Cookie 发现（可注入）。
 * @param {() => Promise<string>} [deps.resolveDirectCookie] - 直连登录态 Cookie（CLI 登录态 / 直连扫码落盘）解析器。
 * @param {() => Date} [deps.now]
 */
export function createCredit({
  getConfig,
  log = {},
  statePath = defaultCreditStateFile(),
  overviewImpl = fetchDoubaoCredit,
  discoverCookie = discoverLocalCookie,
  resolveDirectCookie,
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
    if (typeof resolveDirectCookie === 'function') {
      try {
        const direct = normalizeCookie(await resolveDirectCookie())
        if (direct !== '' && cookieHasSessionId(direct)) return direct
      } catch (error) {
        warn(`读取直连登录 Cookie 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const found = await discoverCookie()
    if (found !== undefined && cookieHasSessionId(found.cookie)) return found.cookie
    throw new Error('未找到可用的豆包登录 Cookie（可先在设置里粘贴 Cookie，或登录豆包工作桌面端后重试）')
  }

  /** 调订阅概览接口读取账号剩余可用积分。 */
  async function fetchAmount() {
    const cookie = await resolveCookie()
    const amount = Number(await overviewImpl({ cookie }))
    if (!Number.isFinite(amount) || amount < 0) throw new Error('豆包订阅概览没有返回剩余积分')
    return amount
  }

  /**
   * 刷新积分。并发调用复用同一个进行中的任务。
   * @param {boolean} [force] - 忽略缓存有效期。
   */
  function refresh(force = false) {
    if (inFlight !== undefined) return inFlight
    inFlight = (async () => {
      const updatedAtMs = cached?.updatedAt ? Date.parse(cached.updatedAt) : 0
      const fresh = typeof cached?.amount === 'number'
        && cached.amount >= 0
        && Number.isFinite(updatedAtMs)
        && now().getTime() - updatedAtMs < CREDIT_TTL_MS
      if (!force && fresh) return cached
      const attemptAt = now().toISOString()
      try {
        const amount = await fetchAmount()
        const next = { version: 1, amount, updatedAt: attemptAt, error: '' }
        cached = next
        await persist(next)
        info(`已读取豆包积分：${amount}`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        cached = { version: 1, amount: cached?.amount ?? null, updatedAt: cached?.updatedAt ?? '', error: message }
        await persist(cached)
        warn(`读取豆包积分失败：${message}`)
      }
      return cached
    })().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  /** 启动：稍后自动刷新一次，之后每 10 分钟后台刷新。 */
  function start() {
    started = true
    arm(CREDIT_START_DELAY_MS)
  }

  function arm(delayMs) {
    clearTimer()
    if (!started) return
    timer = setTimeout(() => {
      timer = undefined
      void refresh(true).catch(() => {}).finally(() => {
        arm(CREDIT_REFRESH_INTERVAL_MS)
      })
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
    // 从未成功读取过（updatedAt 为空）时 amount 为 null，避免把失败占位的 0 当成真实余额展示。
    const known = typeof cached?.amount === 'number'
      && cached.amount >= 0
      && typeof cached.updatedAt === 'string'
      && cached.updatedAt !== ''
    return {
      amount: known ? cached.amount : null,
      updatedAt: cached?.updatedAt || null,
      refreshing: inFlight !== undefined,
      error: cached?.error ?? '',
    }
  }

  return { refresh, snapshot, start, stop, readState: () => cached }
}