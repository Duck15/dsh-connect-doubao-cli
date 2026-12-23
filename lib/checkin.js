/**
 * 豆包每日签到（「天天领额度」）：每天定时在官方活动页领取签到额度。
 *
 * 流程：
 *   1. 读取 doubao.com 登录 Cookie（优先手动配置，否则自动读取本机豆包工作桌面端 /
 *      Chromium 浏览器的 Cookie 库，macOS 走钥匙串解密）。
 *   2. 用一个全新的无头 Chrome/Edge 临时配置打开豆包活动页，由官方页面自己发起
 *      查询/签到请求（带运行时签名，见 checkin-browser.js），今天没签就点击「立即签到」。
 *   3. 状态按北京时间自然日幂等落盘：当天已成功就跳过，失败 30 分钟后重试。
 *
 * @module dsh-connect-doubao-cli/checkin
 */

import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { cookieHasSessionId, normalizeCookie } from './checkin-utils.js'
import { runBrowserCheckin } from './checkin-browser.js'
import { resolveDshHome } from './dsh-home.js'

const runExec = promisify(execFile)

export { cookieHasSessionId, normalizeCookie } from './checkin-utils.js'

export const DOUBAO_TIME_ZONE = 'Asia/Shanghai'
export const CHECKIN_DEFAULT_HOUR = 8
export const CHECKIN_DEFAULT_MINUTE = 10
/** 启动后首次自动签到的延迟，避免和 DSH 首屏抢资源。 */
export const CHECKIN_START_DELAY_MS = 5_000
/** 失败后的重试间隔。 */
export const CHECKIN_RETRY_MS = 30 * 60 * 1000

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** 默认签到状态文件：$DSH_HOME/connect-doubao-cli/checkin-state.json。 */
export function defaultCheckinStateFile() {
  return join(resolveDshHome(), 'connect-doubao-cli', 'checkin-state.json')
}

/** 北京时间的日期键 YYYY-MM-DD。 */
export function beijingDayKey(now = new Date()) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 北京时间今天（无论是否已过）的 hour:minute 对应的毫秒时间戳。 */
export function todayBeijingTime(now = new Date(), hour = CHECKIN_DEFAULT_HOUR, minute = CHECKIN_DEFAULT_MINUTE) {
  const shifted = new Date(now.getTime() + BEIJING_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = shifted.getUTCMonth()
  const d = shifted.getUTCDate()
  return Date.UTC(y, m, d, hour, minute, 0, 0) - BEIJING_OFFSET_MS
}

/** 北京时间今天（或明天）的 hour:minute 对应的毫秒时间戳；已过则顺延明天。 */
export function nextBeijingTime(now = new Date(), hour = CHECKIN_DEFAULT_HOUR, minute = CHECKIN_DEFAULT_MINUTE) {
  let target = todayBeijingTime(now, hour, minute)
  if (target <= now.getTime()) target += 24 * 60 * 60 * 1000
  return target
}

// ---------------------------------------------------------------------------
// 本机 Cookie 自动发现（Chromium Cookie 库 + macOS Keychain / Windows DPAPI）
// ---------------------------------------------------------------------------

const DOUBAO_HOSTS = ['doubao.com', '.doubao.com', 'www.doubao.com']
const COOKIE_SQL_ROWS = `select host_key, name, value, hex(encrypted_value) as ev, expires_utc / 1000 as expires_utc from cookies where host_key in (${DOUBAO_HOSTS.map(h => `'${h}'`).join(',')})`
const COOKIE_SQL_VERSION = "select value from meta where key = 'version'"

/** 各平台的 Chromium Cookie 库位置与解密方式。 */
export function cookieStores(home = homedir(), platform = process.platform) {
  if (platform === 'darwin') {
    const s = join(home, 'Library', 'Application Support')
    return [
      { label: '豆包工作', root: join(s, 'DoubaoWork'), services: ['DoubaoWork Browser Safe Storage', 'DoubaoWork Safe Storage'] },
      { label: '豆包', root: join(s, 'Doubao'), services: ['Doubao Browser Safe Storage', 'Doubao Safe Storage'] },
      { label: 'Chrome', root: join(s, 'Google', 'Chrome'), services: ['Chrome Safe Storage'] },
      { label: 'Edge', root: join(s, 'Microsoft Edge'), services: ['Microsoft Edge Safe Storage'] },
      { label: 'Brave', root: join(s, 'BraveSoftware', 'Brave-Browser'), services: ['Brave Safe Storage'] },
    ]
  }
  if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    return [
      { label: '豆包工作', root: join(local, 'DoubaoWork', 'User Data'), services: [] },
      { label: '豆包工作', root: join(roaming, 'DoubaoWork'), services: [] },
      { label: '豆包', root: join(local, 'Doubao', 'User Data'), services: [] },
      { label: 'Chrome', root: join(local, 'Google', 'Chrome', 'User Data'), services: [] },
      { label: 'Edge', root: join(local, 'Microsoft', 'Edge', 'User Data'), services: [] },
    ]
  }
  return []
}

async function pathExists(file) {
  return stat(file).then(() => true, () => false)
}

async function cookieDbs(store) {
  let names
  try { names = await readdir(store.root) } catch { return [] }
  const out = []
  for (const profile of names.filter(name => name === 'Default' || /^Profile \d+$/.test(name)).sort()) {
    for (const rel of [['Network', 'Cookies'], ['Cookies']]) {
      const file = join(store.root, profile, ...rel)
      if (await pathExists(file)) { out.push({ store, profile, file }); break }
    }
  }
  return out
}

async function querySqlite(file) {
  // 优先用 Node 内置 sqlite（Node >= 22.5），否则退回系统 sqlite3 命令行。
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db.prepare(COOKIE_SQL_ROWS).all()
      const version = Number(db.prepare(COOKIE_SQL_VERSION).get()?.value) || 0
      return { rows, version }
    } finally {
      db.close()
    }
  } catch (error) {
    if (error?.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && !/node:sqlite/.test(String(error))) throw error
  }
  const rowsRun = await runExec('sqlite3', ['-readonly', '-json', file, COOKIE_SQL_ROWS], { timeout: 20_000 })
  const versionRun = await runExec('sqlite3', ['-readonly', file, COOKIE_SQL_VERSION], { timeout: 20_000 })
  const rows = rowsRun.stdout.trim() !== '' ? JSON.parse(rowsRun.stdout) : []
  return { rows, version: Number(versionRun.stdout.trim()) || 0 }
}

async function readCookieDb(file) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-doubao-cookie-'))
  try {
    const copy = join(dir, 'Cookies')
    await copyFile(file, copy)
    for (const ext of ['-journal', '-wal']) await copyFile(`${file}${ext}`, `${copy}${ext}`).catch(() => {})
    const { rows, version } = await querySqlite(copy)
    return {
      rows: rows.map(row => ({
        host_key: row.host_key,
        name: row.name,
        value: row.value ?? '',
        encrypted_value: Buffer.from(row.ev ?? '', 'hex'),
        expires_utc: Number(row.expires_utc) || 0,
      })),
      version,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const chromeTimeToMs = t => (t ? t - 11_644_473_600_000 : 0)
const cookieAlive = (row, now) => {
  const ms = chromeTimeToMs(row.expires_utc)
  return !ms || ms > now
}

async function macKey(services) {
  let last = ''
  for (const service of services) {
    try {
      const { stdout } = await runExec('/usr/bin/security', ['find-generic-password', '-w', '-s', service], { timeout: 120_000 })
      const password = stdout.trim()
      if (password !== '') return pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
    } catch (error) {
      last = String(error?.stderr || error?.message || error).trim()
    }
  }
  throw new Error(`钥匙串里没找到 Cookie 密钥${last ? `（${last}）` : ''}`)
}

async function winKey(root) {
  const state = JSON.parse(await readFile(join(root, 'Local State'), 'utf8'))
  const enc = Buffer.from(state.os_crypt?.encrypted_key ?? '', 'base64')
  if (enc.subarray(0, 5).toString() !== 'DPAPI') throw new Error('Local State 里没有能用的 Cookie 密钥')
  const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env.DSHM_BLOB); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))"
  const { stdout } = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, DSHM_BLOB: enc.subarray(5).toString('base64') },
    timeout: 30_000,
  })
  return Buffer.from(stdout.trim(), 'base64')
}

export function decryptCookie(enc, key, platform, dbVersion) {
  const tag = enc.subarray(0, 3).toString()
  if (tag !== 'v10' && tag !== 'v11') return null
  let plain
  if (platform === 'win32') {
    const nonce = enc.subarray(3, 15)
    const body = enc.subarray(15, enc.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAuthTag(enc.subarray(enc.length - 16))
    plain = Buffer.concat([decipher.update(body), decipher.final()])
  } else {
    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
    plain = Buffer.concat([decipher.update(enc.subarray(3)), decipher.final()])
  }
  return (dbVersion >= 24 ? plain.subarray(32) : plain).toString('utf8')
}

/** 从一个 Cookie 库解出完整的 doubao.com Cookie 串。 */
async function readStoreCookie(db, platform, now) {
  const { rows, version } = await readCookieDb(db.file)
  const key = platform === 'darwin'
    ? await macKey(db.store.services)
    : await winKey(db.store.root)
  const byName = new Map()
  for (const row of rows.filter(row => cookieAlive(row, now))) {
    let value = row.value
    if (!value && row.encrypted_value.length > 0) {
      try { value = decryptCookie(row.encrypted_value, key, platform, version) } catch { value = null }
    }
    if (value === null || value === undefined || value === '') continue
    const prev = byName.get(row.name)
    if (prev === undefined || row.host_key.length > prev.host.length) {
      byName.set(row.name, { host: row.host_key, value })
    }
  }
  if (!byName.get('sessionid')?.value) return undefined
  return [...byName].map(([name, entry]) => `${name}=${entry.value}`).join('; ')
}

/**
 * 自动发现本机已登录的 doubao.com Cookie。
 * 只读取 Cookie 库中存在 sessionid 的存储；macOS 首次可能弹钥匙串授权。
 * @returns {Promise<{ cookie: string, source: string } | undefined>}
 */
export async function discoverLocalCookie({ home = homedir(), platform = process.platform, now = Date.now() } = {}) {
  for (const store of cookieStores(home, platform)) {
    const dbs = await cookieDbs(store)
    for (const db of dbs) {
      let hasSession = false
      try {
        const { rows } = await readCookieDb(db.file)
        hasSession = rows.some(row => row.name === 'sessionid' && cookieAlive(row, now))
      } catch {
        continue
      }
      if (!hasSession) continue
      try {
        const cookie = await readStoreCookie(db, platform, now)
        if (cookie !== undefined) {
          const source = db.profile !== 'Default' ? `${store.label}（${db.profile}）` : store.label
          return { cookie, source }
        }
      } catch {
        // 这个库解不开就换下一个来源
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 状态文件与签到调度
// ---------------------------------------------------------------------------

export function readCheckinState(statePath = defaultCheckinStateFile()) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (state !== null && typeof state === 'object') return state
  } catch {
    // 文件不存在或损坏：返回初始状态
  }
  return { version: 1 }
}

export async function writeCheckinState(state, statePath = defaultCheckinStateFile()) {
  await mkdir(dirname(statePath), { recursive: true })
  const tmp = `${statePath}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await rename(tmp, statePath)
}

function clampInt(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isInteger(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

/**
 * 签到调度器：启动时如果今天还没签且已过签到时刻就尽快补签，之后每天在
 * checkinHour:checkinMinute（北京时间）执行；失败 30 分钟后重试。
 *
 * @param {object} deps
 * @param {() => import('./config.js').DEFAULT_CONFIG} deps.getConfig
 * @param {{ info?: Function, warn?: Function }} [deps.log]
 * @param {string} [deps.statePath]
 * @param {typeof runBrowserCheckin} [deps.checkinImpl]
 * @param {() => Date} [deps.now]
 * @param {typeof discoverLocalCookie} [deps.discoverCookie]
 * @param {() => Promise<string>} [deps.resolveDirectCookie] - 直连登录态 Cookie（CLI 登录态 / 直连扫码落盘）解析器。
 */
export function createCheckin({
  getConfig,
  log = {},
  statePath = defaultCheckinStateFile(),
  checkinImpl = runBrowserCheckin,
  now = () => new Date(),
  discoverCookie = discoverLocalCookie,
  resolveDirectCookie,
} = {}) {
  const info = typeof log.info === 'function' ? log.info.bind(log) : () => {}
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}

  /** @type {NodeJS.Timeout | undefined} */
  let timer
  let started = false
  /** @type {Promise<any> | undefined} */
  let inFlight
  let cachedCookie
  let lastCookieSource = ''
  let nextRunAt = ''

  const hourOf = () => clampInt(getConfig().checkinHour, 0, 23, CHECKIN_DEFAULT_HOUR)
  const minuteOf = () => clampInt(getConfig().checkinMinute, 0, 59, CHECKIN_DEFAULT_MINUTE)
  const enabled = () => getConfig().checkinEnabled === true

  function clearTimer() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    nextRunAt = ''
  }

  /** 一次签到执行结束后排下一次：成功则等明天（或已签跳过），失败则 30 分钟后重试。 */
  function armAfterRun() {
    clearTimer()
    if (!started || !enabled()) return
    const latest = readCheckinState(statePath)
    if (latest.day === beijingDayKey(now()) && latest.ok === true) {
      arm()
      return
    }
    const nextScheduled = nextBeijingTime(now(), hourOf(), minuteOf()) - now().getTime()
    arm(Math.min(CHECKIN_RETRY_MS, Math.max(1000, nextScheduled)))
  }

  function arm(delayOverrideMs) {
    clearTimer()
    if (!started || !enabled()) return
    const current = now()
    const day = beijingDayKey(current)
    const state = readCheckinState(statePath)
    const doneToday = state.day === day && state.ok === true
    let delay
    if (typeof delayOverrideMs === 'number') {
      delay = Math.max(0, delayOverrideMs)
    } else if (doneToday) {
      delay = nextBeijingTime(current, hourOf(), minuteOf()) - current.getTime()
    } else {
      // 今天还没签：已过签到时刻（或刚启用插件）就尽快补签一次，否则等到今天签到时刻。
      const todayTarget = todayBeijingTime(current, hourOf(), minuteOf())
      delay = current.getTime() >= todayTarget
        ? CHECKIN_START_DELAY_MS
        : todayTarget - current.getTime()
    }
    nextRunAt = new Date(current.getTime() + delay).toISOString()
    timer = setTimeout(() => {
      timer = undefined
      nextRunAt = ''
      void runNow('scheduled').catch(() => {}).finally(armAfterRun)
    }, delay)
    timer.unref?.()
  }

  async function resolveCookie() {
    const configured = normalizeCookie(getConfig().checkinCookie)
    if (configured !== '' && cookieHasSessionId(configured)) {
      lastCookieSource = '手动配置'
      return configured
    }
    if (cachedCookie !== undefined) return cachedCookie
    if (typeof resolveDirectCookie === 'function') {
      try {
        const direct = normalizeCookie(await resolveDirectCookie())
        if (direct !== '' && cookieHasSessionId(direct)) {
          cachedCookie = direct
          lastCookieSource = '直连登录态'
          return cachedCookie
        }
      } catch (error) {
        warn(`读取直连登录 Cookie 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      const found = await discoverCookie()
      if (found !== undefined && cookieHasSessionId(found.cookie)) {
        cachedCookie = found.cookie
        lastCookieSource = found.source
        return cachedCookie
      }
    } catch (error) {
      lastCookieSource = ''
      warn(`读取本机豆包登录 Cookie 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return undefined
  }

  async function execute(reason) {
    const attemptAt = now()
    const day = beijingDayKey(attemptAt)
    const previous = readCheckinState(statePath)
    if (reason === 'scheduled' && previous.day === day && previous.ok === true) {
      return previous
    }
    let nextState
    try {
      const cookie = await resolveCookie()
      if (cookie === undefined) {
        throw new Error('未找到可用的豆包登录 Cookie（可先在设置里粘贴 Cookie，或登录豆包工作桌面端后重试）')
      }
      const result = await checkinImpl(cookie, { timeoutMs: 120_000 })
      const credit = result.credit
      nextState = {
        version: 1,
        day,
        ok: true,
        state: result.state,
        credit: credit ?? null,
        continuousDays: result.continuousDays ?? 0,
        totalAmount: result.totalAmount ?? 0,
        cookieSource: lastCookieSource,
        checkedAt: attemptAt.toISOString(),
        lastAttemptAt: attemptAt.toISOString(),
        error: '',
      }
      info(result.state === 'signed'
        ? `每日签到成功${credit ? `：+${credit} 额度` : ''}${result.continuousDays ? `（连续 ${result.continuousDays} 天）` : ''}`
        : '每日签到：今天已经签过了')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      nextState = {
        ...previous,
        version: 1,
        day,
        ok: false,
        state: 'failed',
        cookieSource: lastCookieSource,
        lastAttemptAt: attemptAt.toISOString(),
        error: message,
      }
      warn(`每日签到失败：${message}`)
    }
    try {
      await writeCheckinState(nextState, statePath)
    } catch (error) {
      warn(`签到状态写入失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return nextState
  }

  /** 立即执行一轮签到。并发调用复用同一个进行中的任务。 */
  function runNow(reason = 'manual') {
    if (inFlight !== undefined) return inFlight
    inFlight = execute(reason).finally(() => {
      inFlight = undefined
      if (started && reason === 'manual') armAfterRun()
    })
    return inFlight
  }

  function start() {
    started = true
    arm()
  }

  function stop() {
    started = false
    clearTimer()
  }

  /** 清空缓存的 Cookie（直连登录/退出或配置变更后重读登录态）。 */
  function invalidateCookie() {
    cachedCookie = undefined
  }

  /** 配置变化后重排定时器（开关打开时立即按策略补签）。 */
  function reschedule() {
    if (!started) return
    if (!enabled()) {
      clearTimer()
      return
    }
    arm()
  }

  /** 供状态路由与设置页使用的快照。 */
  function snapshot() {
    const current = now()
    const day = beijingDayKey(current)
    const state = readCheckinState(statePath)
    const today = state.day === day
      ? {
          day,
          ok: state.ok === true,
          state: state.state ?? '',
          credit: typeof state.credit === 'number' ? state.credit : null,
          continuousDays: Number(state.continuousDays) || 0,
          totalAmount: Number(state.totalAmount) || 0,
          checkedAt: state.checkedAt ?? '',
          error: state.error ?? '',
        }
      : { day, ok: false, state: 'idle', credit: null, continuousDays: 0, totalAmount: 0, checkedAt: '', error: '' }
    return {
      enabled: enabled(),
      hour: hourOf(),
      minute: minuteOf(),
      timeZone: DOUBAO_TIME_ZONE,
      running: inFlight !== undefined,
      nextRunAt: nextRunAt || null,
      cookieSource: lastCookieSource,
      today,
      lastRun: state.lastAttemptAt ?? null,
    }
  }

  return { start, stop, runNow, reschedule, invalidateCookie, snapshot, readState: () => readCheckinState(statePath) }
}
