/**
 * 直连模式登录态管理：豆包网页账号扫码登录、Cookie 落盘与本机登录态解析。
 *
 * 直连模式不依赖 `doubao` CLI：用户在设置页点「扫码登录」后，插件调用豆包
 * passport 的二维码登录接口拿到二维码，用户用豆包 App（或飞书 App）扫码确认后，跟随回调
 * 收集 `sessionid` 等 Cookie 写入 `$DSH_HOME/connect-doubao-cli/direct-auth.json`
 * （0600），后续直接带着这份 Cookie 请求豆包网页的大模型接口。
 *
 * Cookie 解析顺序：
 *   1. 扫码登录落盘的直连登录态（direct-auth.json）；
 *   2. 设置里手动配置的 `checkinCookie`（含 sessionid）；
 *   3. 本机豆包工作桌面端 / Chromium 浏览器的登录态（discoverLocalCookie）。
 *
 * @module dsh-connect-doubao-cli/direct-auth
 */

import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { cookieHasSessionId, discoverLocalCookie, normalizeCookie } from './checkin.js'
import { resolveDshHome } from './dsh-home.js'

/** 豆包网页主站。 */
export const DIRECT_BASE_URL = 'https://www.doubao.com'
/** 豆包 passport（账号登录）域名，官方网页登录请求发往这里。 */
export const DIRECT_PASSPORT_URL = 'https://accounts.doubao.com'
/** 豆包 web 端的 passport aid。 */
export const DIRECT_AID = '497858'
/** 豆包网页端 passport SDK 的 appKey（公开在前端 JS 中，用于计算 sign / aid-sign）。 */
export const DIRECT_PASSPORT_APP_KEY = '2094abfcccefaeaffd24c622475fba10'
/** 豆包网页端使用的浏览器 UA。 */
export const DIRECT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
/** 一个二维码登录会话的兜底有效期（5 分钟）。 */
export const DIRECT_LOGIN_TTL_MS = 5 * 60 * 1000
/** passport SDK 通用参数（与官方网页 4.4.6 对齐）。 */
const PASSPORT_SDK_VERSION = '4.4.6'
const PASSPORT_SDK_TYPE = 'normal'
const PASSPORT_PC_VERSION = '3.50.6'

/** 2046 身份验证方式（verify_way）对应的中文说明。 */
const VERIFY_WAY_LABELS = {
  mobile_sms_verify: '短信验证码验证',
  mobile_up_sms_verify: '上行短信验证',
  pwd_verify: '密码验证',
  oauth_douyin_verify: '抖音账号验证',
  oauth_apple_verify: 'Apple ID 验证',
  qr_code_verify: '扫码验证',
  push_verify: '推送验证',
}

/** 默认直连登录态文件：$DSH_HOME/connect-doubao-cli/direct-auth.json。 */
export function defaultDirectAuthFile() {
  return join(resolveDshHome(), 'connect-doubao-cli', 'direct-auth.json')
}

/**
 * 从 Cookie 串里取出某个 Cookie 的值。
 * @param {string} cookie - Cookie 串。
 * @param {string} name - Cookie 名。
 * @returns {string}
 */
export function cookieValue(cookie, name) {
  if (typeof cookie !== 'string' || cookie === '') return ''
  const prefix = `${name}=`
  for (const part of cookie.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith(prefix)) return trimmed.slice(prefix.length)
  }
  return ''
}

const FP_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

function randomDigits(count) {
  let out = ''
  for (let i = 0; i < count; i += 1) out += String(randomInt(10))
  return out
}

function randomAlphaNum(count) {
  let out = ''
  for (let i = 0; i < count; i += 1) out += FP_ALPHABET[randomInt(FP_ALPHABET.length)]
  return out
}

/** 生成一组新的 web 设备参数（device_id / web_id / fp）。 */
export function randomDevice() {
  // 与豆包网页端格式对齐：device_id 为 7 开头的 16 位数字，web_id 为 76 开头的 19 位数字，
  // fp 为「verify_ + 8-8-4-4-4-12 位字母数字」（与官方 bdturing 生成格式一致）。
  const deviceId = `7${randomDigits(15)}`
  const webId = `76${randomDigits(17)}`
  const fp = `verify_${randomAlphaNum(8)}_${randomAlphaNum(8)}_${randomAlphaNum(4)}_${randomAlphaNum(4)}_${randomAlphaNum(4)}_${randomAlphaNum(12)}`
  return { deviceId, webId, fp }
}

function randomHex(length) {
  let out = ''
  for (let i = 0; i < length; i += 1) out += randomInt(16).toString(16)
  return out
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

function hmacSha256Hex(key, data) {
  return createHmac('sha256', Buffer.isBuffer(key) || key instanceof Uint8Array ? Buffer.from(key) : Buffer.from(String(key), 'utf8'))
    .update(data)
    .digest('hex')
}

function hexToBytes(hex) {
  const out = new Uint8Array(Math.floor(String(hex).length / 2))
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(String(hex).slice(i * 2, i * 2 + 2), 16)
  return out
}

/**
 * 计算 passport 请求头 `x-tt-passport-aid-sign`。
 *
 * 算法来自豆包网页端 WebInterfaceSdk 的请求拦截器：
 *   ts = 当天 UTC 12:00 的秒数
 *   key = PBKDF2-like(HMAC-SHA256(ts, appKey), salt 为空, 32 字节)
 *   sign = HMAC-SHA256(key, `aid=${aid}&path=${path}&ts=${ts}`)
 *
 * @param {object} input
 * @param {string} input.aid - passport aid。
 * @param {string} input.path - 请求路径（不含域名与查询串）。
 * @param {string} input.ts - 秒级时间戳（UTC 12:00）。
 * @param {string} [input.appKey] - passport appKey。
 * @returns {string} 64 位十六进制签名。
 */
export function computeAidSign({ aid, path, ts, appKey = DIRECT_PASSPORT_APP_KEY }) {
  const base = hmacSha256Hex(Buffer.from(String(ts), 'utf8'), Buffer.from(String(appKey), 'utf8'))
  const derived = new Uint8Array()
  let out = derived
  let prev = ''
  let block = 0
  while (out.length < 32) {
    block += 1
    const message = Uint8Array.from([...Array.from(hexToBytes(prev)), block])
    prev = hmacSha256Hex(hexToBytes(base), message)
    const piece = hexToBytes(prev)
    const merged = new Uint8Array(out.length + piece.length)
    merged.set(out)
    merged.set(piece, out.length)
    out = merged
  }
  return hmacSha256Hex(Buffer.from(out.slice(0, 32)), `aid=${aid}&path=${path}&ts=${ts}`)
}

/** passport SDK 的 XOR5-hex 编码（用于 qs 与 account_sdk_source_info）。 */
export function saixEncode(value) {
  let out = ''
  for (const byte of Buffer.from(String(value), 'utf8')) out += (byte ^ 5).toString(16).padStart(2, '0')
  return out
}

/**
 * 计算 passport 请求的 `sign` 与 `qs` 参数（官方 SDK 的 Saix 签名插件）。
 * @param {Record<string, string>} params - 参与签名的全部查询参数（不含 sign/qs/a_bogus）。
 * @param {string} [appKey] - passport appKey。
 * @returns {{ sign: string, qs: string }}
 */
export function signPassportParams(params, appKey = DIRECT_PASSPORT_APP_KEY) {
  return signPassportRequest(params, {}, appKey)
}

/**
 * 计算 passport 请求的 `sign` 与 `qs`（同时覆盖 query 参数与 POST 表单数据）。
 * @param {Record<string, any>} params - 参与签名的查询参数（取排序后的前 10 个）。
 * @param {Record<string, any>} [data] - POST 表单数据（全部参与签名）。
 * @param {string} [appKey] - passport appKey。
 * @returns {{ sign: string, qs: string }}
 */
export function signPassportRequest(params, data = {}, appKey = DIRECT_PASSPORT_APP_KEY) {
  const stringify = (value) => value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value)
  const paramKeys = Object.keys(params).sort().slice(0, 10)
  const paramStr = paramKeys.map(key => `${key}=${stringify(params[key])}`).join('&')
  const dataStr = Object.keys(data).sort().map(key => `${key}=${stringify(data[key])}`).join('&')
  return {
    sign: sha256Hex(`${paramStr}&${dataStr}&app_key=${appKey}`),
    qs: saixEncode(paramKeys.join(',')),
  }
}

/**
 * 构造一个贴近真实浏览器的 `account_sdk_source_info`（官方 SDK 风控上报字段）。
 * 内容为设备/浏览器环境信息 JSON 的 XOR5-hex 编码。
 */
export function buildAccountSdkSourceInfo(device, nowMs = Date.now()) {
  const webIdDigits = String(device?.webId ?? '').replace(/\D/g, '')
  const cores = 8 + (Number(webIdDigits.slice(-1)) % 9)
  const info = {
    hardwareConcurrency: cores,
    webdriver: false,
    chromedriver: false,
    shelldriver: false,
    plugins: 5,
    innerHeight: 937,
    innerWidth: 1855,
    outerHeight: 1040,
    outerWidth: 1920,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    automation: { s: '00000000', c: '0000', p: '0000000', s1: '00000000', c1: '0000', p1: '0' },
    performance: {
      timeOrigin: nowMs,
      usedJSHeapSize: 50331648,
      navigationTiming: {
        decodedBodySize: 524288,
        entryType: 'navigation',
        initiatorType: 'navigation',
        name: `${DIRECT_BASE_URL}/chat/`,
        renderBlockingStatus: 'non-blocking',
        serverTiming: '',
        guleStart: 'none',
        guleDuration: 'none',
      },
    },
    browser: {
      t: String(nowMs).split('').reverse().join(''),
      bit_protocol: '',
      bit_helper: false,
    },
  }
  return saixEncode(JSON.stringify(info))
}

/** 构造官方 passport 请求参数（含 ts / sign / qs / fp / account_sdk_source_info）。 */
function buildPassportParams({ device, sourceInfo, next, token, data = {}, extraParams = {} }) {
  const nowDate = new Date()
  const ts = String(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate(), 12, 0, 0, 0) / 1000)
  const traceId = randomHex(8)
  const params = {
    ...(next !== undefined ? { next } : {}),
    ...(token !== undefined ? { token } : {}),
    ...extraParams,
    passport_jssdk_version: PASSPORT_SDK_VERSION,
    passport_jssdk_type: PASSPORT_SDK_TYPE,
    is_from_ttaccountsdk: '1',
    aid: DIRECT_AID,
    language: 'zh',
    account_app_language: 'zh-CN',
    ts,
    p_ca: '4.0.26',
    p_ca_real: '1.0.0.1105',
    fp: device.fp,
    verifyFp: device.fp,
    multi_login: '1',
    account_sdk_source: 'web',
    account_sdk_source_info: sourceInfo,
    biz_trace_id: traceId,
    device_platform: 'web',
    os_type: '1',
    terminal_type: '2',
  }
  const { sign, qs } = signPassportRequest(params, data)
  return { params: { ...params, sign, qs }, ts, traceId }
}

/** 构造官方 passport 请求头。 */
function buildPassportHeaders({ baseUrl, path, ts, traceId, csrf = '', cookie = '', contentType = 'application/json' }) {
  return {
    accept: 'application/json, text/plain, */*',
    'content-type': contentType,
    'user-agent': DIRECT_USER_AGENT,
    referer: `${baseUrl}/`,
    'sec-ch-ua': '"Chromium";v="148", "Not.A/Brand";v="24", "Google Chrome";v="148"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    ...(cookie !== '' ? { cookie } : {}),
    ...(csrf !== '' ? { 'x-tt-passport-csrf-token': csrf } : {}),
    'x-tt-passport-aid-sign': computeAidSign({ aid: DIRECT_AID, path, ts }),
    'x-tt-passport-trace-id': traceId,
  }
}

/** 按浏览器的 encodeURIComponent 规则编码表单请求体。 */
function encodeFormData(data) {
  return Object.keys(data).map(key => {
    const value = data[key]
    return `${encodeURIComponent(key)}=${encodeURIComponent(value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value))}`
  }).join('&')
}

/** 取响应里的全部 Set-Cookie（兼容只有 get('set-cookie') 的实现）。 */
function getSetCookies(response) {
  const headers = response?.headers
  if (headers === undefined || headers === null) return []
  if (typeof headers.getSetCookie === 'function') {
    try {
      const list = headers.getSetCookie()
      if (Array.isArray(list)) return list
    } catch {
      // 继续退回 get
    }
  }
  if (typeof headers.get === 'function') {
    const raw = headers.get('set-cookie')
    if (raw) return String(raw).split(/,(?=[^;,]+=)/)
  }
  return []
}

/**
 * 把响应里的 Set-Cookie 吸收进 Cookie 罐（Map）。
 * @param {Map<string, string>} jar - Cookie 罐。
 * @param {Response} response - fetch 响应。
 */
export function absorbCookies(jar, response) {
  for (const raw of getSetCookies(response)) {
    const first = String(raw).split(';')[0]
    const index = first.indexOf('=')
    if (index <= 0) continue
    const name = first.slice(0, index).trim()
    const value = first.slice(index + 1).trim()
    if (name === '') continue
    if (value === '') jar.delete(name)
    else jar.set(name, value)
  }
}

/** Cookie 罐转成请求头用的 Cookie 串。 */
export function jarToString(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function parseJsonSafe(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function readAuthState(statePath) {
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    if (state !== null && typeof state === 'object' && typeof state.cookies === 'string' && cookieHasSessionId(state.cookies)) {
      const device = state.device !== null && typeof state.device === 'object'
        ? {
            deviceId: String(state.device.deviceId ?? ''),
            webId: String(state.device.webId ?? ''),
            fp: String(state.device.fp ?? ''),
          }
        : undefined
      return {
        version: 1,
        cookies: normalizeCookie(state.cookies),
        savedAt: typeof state.savedAt === 'string' ? state.savedAt : '',
        device: device !== undefined && device.deviceId !== '' && device.webId !== '' ? device : undefined,
      }
    }
  } catch {
    // 文件不存在或损坏：按未登录处理
  }
  return undefined
}

async function persistAuthState(statePath, state) {
  await mkdir(dirname(statePath), { recursive: true })
  const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, statePath)
  try {
    await chmod(statePath, 0o600)
  } catch {
    // Windows 上 chmod 可能受限，忽略
  }
}

/**
 * 跟随重定向 GET，沿途吸收每一跳的 Set-Cookie。
 *
 * 豆包首页会先 302 到 /chat/，关键的 `ttwid` 只在跟随重定向后的响应里下发；
 * 没有 `ttwid` 时，手机扫码确认的状态无法和 check_qrconnect 的 token 关联，
 * 轮询会一直停在 new 或返回风控错误。
 */
async function followGet(jar, startUrl, headers, fetchImpl, maxHops = 10) {
  let current = startUrl
  for (let hop = 0; hop < maxHops; hop += 1) {
    const cookie = jarToString(jar)
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        ...headers,
        ...(cookie !== '' ? { cookie } : {}),
      },
    })
    absorbCookies(jar, response)
    const status = Number(response.status)
    const location = typeof response.headers?.get === 'function' ? response.headers.get('location') : null
    try { await response.body?.cancel?.() } catch { /* 忽略：仅为释放连接 */ }
    if (status >= 300 && status < 400 && location) {
      current = new URL(location, current).toString()
      continue
    }
    return response
  }
  return undefined
}

/** 登录完成后的落地页（官方网页登录 next 参数为 /chat/）。 */
function loginNextUrl(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '')}/chat/`
}

/** 跟随登录回调跳转，沿途收集 Set-Cookie（直到遇到 sessionid 或跳转结束）。 */
async function followLoginRedirects(jar, startUrl, csrf, baseUrl, fetchImpl) {
  let current = startUrl
  for (let hop = 0; hop < 10; hop++) {
    const response = await fetchImpl(current, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'user-agent': DIRECT_USER_AGENT,
        referer: `${baseUrl}/chat/login`,
        origin: baseUrl,
        cookie: jarToString(jar),
        ...(csrf !== '' ? { 'x-tt-passport-csrf-token': csrf } : {}),
      },
    })
    absorbCookies(jar, response)
    const status = Number(response.status)
    const location = typeof response.headers?.get === 'function' ? response.headers.get('location') : null
    try { await response.body?.cancel?.() } catch { /* 忽略：仅为释放连接 */ }
    if (status >= 300 && status < 400 && location) {
      current = new URL(location, current).toString()
      continue
    }
    break
  }
}

/**
 * 创建直连登录态管理器。
 *
 * @param {object} [options]
 * @param {() => { checkinCookie?: string }} [options.getConfig] - 读取配置（用 checkinCookie 作手动兜底）。
 * @param {typeof fetch} [options.fetchImpl] - 可注入的 fetch（测试用）。
 * @param {string} [options.statePath] - 直连登录态文件路径。
 * @param {typeof discoverLocalCookie} [options.discoverCookie] - 本机 Cookie 发现实现。
 * @param {string} [options.baseUrl] - 豆包主站地址。
 * @param {() => number} [options.now] - 当前时间（毫秒）。
 * @param {{ info?: Function, warn?: Function, debug?: Function }} [options.log] - 日志。
 */
export function createDirectAuth({
  getConfig = () => ({ checkinCookie: '' }),
  fetchImpl = globalThis.fetch,
  statePath = defaultDirectAuthFile(),
  discoverCookie = discoverLocalCookie,
  baseUrl = DIRECT_BASE_URL,
  now = () => Date.now(),
  log = console,
} = {}) {
  let state = readAuthState(statePath)
  /** @type {{ cookie: string, source: string, checkedAt: number } | null} */
  let discovered = null
  /** @type {Map<string, any>} */
  const activeLogins = new Map()

  /** 当前设备参数：优先用登录时落盘的，未登录时临时生成。 */
  function deviceParams() {
    if (state?.device !== undefined && state.device.deviceId !== '' && state.device.webId !== '') return state.device
    return randomDevice()
  }

  /**
   * 解析当前可用的直连登录 Cookie。返回空串表示没有登录态。
   * @returns {Promise<string>}
   */
  async function resolveCookie() {
    if (state?.cookies !== undefined && cookieHasSessionId(state.cookies)) return state.cookies
    const configured = normalizeCookie(getConfig()?.checkinCookie ?? '')
    if (configured !== '' && cookieHasSessionId(configured)) return configured
    if (discovered !== null && now() - discovered.checkedAt < 60_000) return discovered.cookie
    let cookie = ''
    let source = ''
    try {
      const found = await discoverCookie()
      if (found?.cookie) {
        cookie = normalizeCookie(found.cookie)
        source = String(found.source ?? '本机 Cookie')
      }
    } catch (error) {
      log?.debug?.(`[doubao-cli] 自动读取本机豆包登录态失败：${error instanceof Error ? error.message : String(error)}`)
    }
    discovered = { cookie, source, checkedAt: now() }
    return cookie
  }

  /** 同步属性：当前直连登录状态（不触发本机 Cookie 文件扫描）。 */
  function status() {
    if (state?.cookies !== undefined && cookieHasSessionId(state.cookies)) {
      return { loggedIn: true, source: '直连登录', savedAt: state.savedAt ?? '', message: '已通过扫码登录豆包网页账号' }
    }
    const configured = normalizeCookie(getConfig()?.checkinCookie ?? '')
    if (configured !== '' && cookieHasSessionId(configured)) {
      return { loggedIn: true, source: '手动配置 Cookie', savedAt: '', message: '使用设置中手动配置的 Cookie' }
    }
    if (discovered !== null && discovered.cookie !== '') {
      return { loggedIn: true, source: discovered.source, savedAt: '', message: `使用${discovered.source}的登录态` }
    }
    return { loggedIn: false, source: '', savedAt: '', message: '直连模式尚未登录：请在设置页「直连登录」里扫码登录（或在自动签到里填写 Cookie）' }
  }

  /**
   * 开始一次扫码登录：取 CSRF → 取二维码 → 登记登录会话。
   * @returns {Promise<{ loginId: string, qrDataUrl: string, expiresAt: string, status: string, message: string }>}
   */
  async function startLogin() {
    if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持 fetch，无法发起扫码登录')
    const device = randomDevice()
    const sourceInfo = buildAccountSdkSourceInfo(device, now())
    const jar = new Map()

    // 1) 先访问首页（跟随 302 → /chat/）拿 ttwid 等基础 Cookie，再访问登录页补充 Cookie（失败不阻塞）
    const pageHeaders = {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'user-agent': DIRECT_USER_AGENT,
    }
    try { await followGet(jar, `${baseUrl}/`, pageHeaders, fetchImpl) } catch { /* 忽略 */ }
    try {
      await followGet(jar, `${baseUrl}/chat/login`, { ...pageHeaders, referer: `${baseUrl}/` }, fetchImpl)
    } catch { /* 忽略 */ }

    // 2) CSRF token：官方网页在 accounts.doubao.com 上取（带网页端通用参数）
    let csrf = ''
    {
      const csrfQuery = new URLSearchParams({
        version_code: '20800',
        language: 'zh',
        device_platform: 'web',
        doubao_device_platform: 'web',
        aid: DIRECT_AID,
        os: 'windows',
        pkg_type: 'release_version',
        pc_version: PASSPORT_PC_VERSION,
        doubao_pc_version: PASSPORT_PC_VERSION,
        web_id: device.webId,
        tea_uuid: device.webId,
        region: '',
        sys_region: '',
        samantha_web: '1',
        web_platform: 'browser',
        'use-olympus-account': '1',
        web_tab_id: randomUUID(),
      })
      const csrfUrls = [
        `${DIRECT_PASSPORT_URL}/passport/safe/csrf_token/?${csrfQuery.toString()}`,
        `${baseUrl}/passport/safe/csrf_token/?aid=${DIRECT_AID}`,
      ]
      let lastStatus = 0
      for (const url of csrfUrls) {
        try {
          const response = await fetchImpl(url, {
            method: 'GET',
            redirect: 'manual',
            headers: {
              accept: 'application/json, text/plain, */*',
              'user-agent': DIRECT_USER_AGENT,
              referer: `${baseUrl}/`,
              ...(jarToString(jar) !== '' ? { cookie: jarToString(jar) } : {}),
            },
          })
          absorbCookies(jar, response)
          const text = await response.text().catch(() => '')
          const body = parseJsonSafe(text)
          csrf = jar.get('passport_csrf_token') || jar.get('passport_csrf_token_default') || String(body?.data?.passport_csrf_token ?? '')
          lastStatus = response.status
          if (csrf !== '') break
        } catch {
          // 尝试下一个地址
        }
      }
      if (csrf === '') throw new Error(`获取登录 CSRF 失败（HTTP ${lastStatus}）`)
    }

    // 3) 二维码：按官方 WebInterfaceSdk 请求格式（accounts.doubao.com + SDK 参数 + 风控签名/指纹）
    const qrReq = buildPassportParams({ device, sourceInfo, next: loginNextUrl(baseUrl) })
    const qrPath = '/passport/web/get_qrcode/'
    const qrResponse = await fetchImpl(`${DIRECT_PASSPORT_URL}${qrPath}?${new URLSearchParams(qrReq.params).toString()}`, {
      method: 'GET',
      redirect: 'manual',
      headers: buildPassportHeaders({
        baseUrl,
        path: qrPath,
        ts: qrReq.ts,
        traceId: qrReq.traceId,
        csrf,
        cookie: jarToString(jar),
      }),
    })
    absorbCookies(jar, qrResponse)
    const text = await qrResponse.text().catch(() => '')
    const body = parseJsonSafe(text)
    if (body === undefined) throw new Error(`获取登录二维码失败：接口返回了非 JSON 内容（HTTP ${qrResponse.status}）`)
    const data = body?.data ?? {}
    const errorCode = Number(data.error_code ?? body?.code ?? 0)
    if (Number.isFinite(errorCode) && errorCode !== 0 && !data.token) {
      const reason = data.description || data.desc || body?.msg || body?.message || `code ${errorCode}`
      throw new Error(`获取登录二维码失败：${reason}`)
    }
    let qr = String(data.qrcode ?? data.qrcode_url ?? data.qrcode_url_base64 ?? '')
    if (qr === '') throw new Error('豆包登录接口没有返回二维码内容')
    if (!qr.startsWith('data:') && !/^https?:\/\//i.test(qr)) qr = `data:image/png;base64,${qr}`
    const token = String(data.token ?? '')
    if (token === '') throw new Error('豆包登录接口没有返回二维码 token')
    const expireRaw = Number(data.expire_time)
    const expiresAt = Number.isFinite(expireRaw) && expireRaw > 0
      ? new Date(expireRaw * 1000).toISOString()
      : new Date(now() + DIRECT_LOGIN_TTL_MS).toISOString()
    const expiresAtMs = Date.parse(expiresAt) || now() + DIRECT_LOGIN_TTL_MS

    const loginId = `login_${randomUUID()}`
    activeLogins.set(loginId, { loginId, token, csrf, jar, device, sourceInfo, expiresAtMs, status: 'waiting_scan' })
    // 清理很久以前的失效会话
    for (const [id, session] of activeLogins) {
      if (session.expiresAtMs < now() - 10 * 60_000) activeLogins.delete(id)
    }
    return { loginId, qrDataUrl: qr, expiresAt, status: 'waiting_scan', message: '请使用豆包 App（或飞书 App）扫码并确认登录' }
  }

  /** 把最近一次 passport 错误响应落盘，便于排查风控/二次验证（不包含登录 Cookie）。 */
  async function saveLastPassportError(response, text, body) {
    try {
      const headers = {}
      if (typeof response?.headers?.forEach === 'function') {
        response.headers.forEach((value, key) => {
          if (/bdturing|verify|logid|trace/i.test(key)) headers[key] = value
        })
      }
      await mkdir(dirname(statePath), { recursive: true })
      await writeFile(`${statePath}.last-response.json`, JSON.stringify({
        at: new Date(now()).toISOString(),
        httpStatus: response?.status ?? 0,
        headers,
        body: body !== undefined ? body : String(text ?? '').slice(0, 4000),
      }, null, 2), { encoding: 'utf8', mode: 0o600 })
    } catch {
      // 诊断文件写入失败不影响登录流程
    }
  }

  /** 汇总 2046 响应里的身份验证信息（仅在服务端内存中保存 encrypt_uid 等敏感字段）。 */
  function buildVerification(data) {
    const ways = Array.isArray(data?.verify_ways) ? data.verify_ways : []
    const verifyWays = ways
      .filter(way => way !== null && typeof way === 'object' && typeof way.verify_way === 'string')
      .map(way => ({
        verifyWay: way.verify_way,
        label: VERIFY_WAY_LABELS[way.verify_way] || way.verify_way,
        mobile: typeof way.mobile === 'string' ? way.mobile : '',
        actType: Number(way.act_type) || 22,
      }))
    const sms = verifyWays.find(way => way.verifyWay === 'mobile_sms_verify') || null
    const copywriting = data?.common_params?.copywriting
    const copyText = typeof copywriting === 'string'
      ? copywriting
      : (copywriting !== null && typeof copywriting === 'object'
          ? String(copywriting.title || copywriting.desc || copywriting.sub_title || '')
          : '')
    return {
      encryptUid: String(data?.encrypt_uid ?? ''),
      verifyWays,
      sms,
      verifyScene: String(data?.passport_scene || data?.event_params?.verify_scene || ''),
      verifyReason: String(data?.event_params?.verify_reason || ''),
      bizParams: data?.biz_params !== null && typeof data?.biz_params === 'object' ? data.biz_params : {},
      description: String(data?.description || data?.desc || ''),
      copyText,
    }
  }

  /** 准备返回给前端展示的验证信息（不暴露 encrypt_uid 等内部字段）。 */
  function publicVerification(session) {
    const verification = session.verification
    if (verification === null || verification === undefined) return undefined
    return {
      mobile: verification.sms?.mobile || '',
      smsAvailable: verification.sms !== null,
      ways: verification.verifyWays.map(way => ({ way: way.verifyWay, label: way.label })),
    }
  }

  /** 确认登录：跟随回调、保存 Cookie 登录态并结束会话。 */
  async function completeLogin(session, data) {
    const redirectUrl = String(data.redirect_url ?? '')
    if (redirectUrl !== '') {
      try {
        const target = new URL(redirectUrl, loginNextUrl(baseUrl)).toString()
        await followLoginRedirects(session.jar, target, session.csrf, baseUrl, fetchImpl)
      } catch (error) {
        log?.warn?.(`[doubao-cli] 跟随登录回调失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const cookie = jarToString(session.jar)
    if (!cookieHasSessionId(cookie)) {
      session.status = 'error'
      return { loginId: session.loginId, status: 'error', loggedIn: false, message: '登录已确认，但没有拿到 sessionid Cookie，请重试' }
    }
    const nextState = {
      version: 1,
      cookies: normalizeCookie(cookie),
      savedAt: new Date(now()).toISOString(),
      device: { deviceId: session.device.deviceId, webId: session.device.webId, fp: session.device.fp },
    }
    await persistAuthState(statePath, nextState)
    state = nextState
    discovered = null
    activeLogins.delete(session.loginId)
    return { loginId: session.loginId, status: 'confirmed', loggedIn: true, message: '登录成功' }
  }

  /** 处理一次 check_qrconnect 响应（扫码轮询与 MFA 完成后重发共用）。 */
  async function handlePollResponse(session, response, text) {
    const body = parseJsonSafe(text)
    if (body === undefined) {
      return { loginId: session.loginId, status: session.status, loggedIn: false, message: `查询扫码状态失败（HTTP ${response.status}）` }
    }
    const data = body?.data ?? {}
    const errorCode = Number(data.error_code ?? body?.code ?? 0)
    if (Number.isFinite(errorCode) && errorCode !== 0) {
      await saveLastPassportError(response, text, body)
      const description = String(data.description || data.desc || body?.msg || body?.message || '')
      const reason = description !== '' && description.includes(String(errorCode))
        ? description
        : `${description || '扫码登录失败'}（错误码 ${errorCode}${data.status ? `，status=${String(data.status)}` : ''}）`
      if (/过期|expire/i.test(description)) {
        session.status = 'expired'
        activeLogins.delete(session.loginId)
        return { loginId: session.loginId, status: 'expired', loggedIn: false, message: '二维码已过期，请重新获取' }
      }
      if (/取消|cancel/i.test(description)) {
        session.status = 'cancelled'
        activeLogins.delete(session.loginId)
        return { loginId: session.loginId, status: 'cancelled', loggedIn: false, message: '已取消登录' }
      }
      // 2046 且带 verify_ways：账号触发风控二次验证（MFA），保留会话等待用户完成短信/密码等验证。
      if (errorCode === 2046) {
        const verification = buildVerification(data)
        if (verification.verifyWays.length > 0) {
          session.verification = verification
          session.status = 'verification_required'
          const hint = description || verification.copyText || '为保证账号安全，请完成身份验证'
          return {
            loginId: session.loginId,
            status: 'verification_required',
            loggedIn: false,
            message: hint,
            errorCode,
            verification: publicVerification(session),
          }
        }
      }
      // 其他服务端风控/参数错误：保留原始错误码/描述，结束本次会话，避免前端继续轮询。
      session.status = 'error'
      activeLogins.delete(session.loginId)
      return { loginId: session.loginId, status: 'error', loggedIn: false, message: reason, errorCode, serverStatus: String(data.status ?? ''), description }
    }
    const qrStatus = String(data.status ?? '')
    if (qrStatus === 'new') {
      session.status = 'waiting_scan'
      return { loginId: session.loginId, status: 'waiting_scan', loggedIn: false, message: '等待扫码…' }
    }
    if (qrStatus === 'scanned') {
      session.status = 'scanned'
      return { loginId: session.loginId, status: 'scanned', loggedIn: false, message: '已扫码，请在手机上确认登录' }
    }
    if (qrStatus === 'expired') {
      session.status = 'expired'
      activeLogins.delete(session.loginId)
      return { loginId: session.loginId, status: 'expired', loggedIn: false, message: '二维码已过期，请重新获取' }
    }
    if (qrStatus === 'confirmed') {
      return completeLogin(session, data)
    }
    return { loginId: session.loginId, status: session.status, loggedIn: false, message: String(data.description ?? data.desc ?? '等待扫码…') }
  }

  /** 发起 check_qrconnect 请求；reuse=true 时复用首次 2046 的已签名参数（对齐官方 MFA 完成后重发逻辑）。 */
  async function requestCheckQr(session, reuse = false) {
    let pollReq
    if (reuse && session.lastPollRequest !== undefined) {
      pollReq = session.lastPollRequest
    } else {
      pollReq = buildPassportParams({
        device: session.device,
        sourceInfo: session.sourceInfo ?? buildAccountSdkSourceInfo(session.device, now()),
        next: loginNextUrl(baseUrl),
        token: session.token,
      })
      session.lastPollRequest = pollReq
    }
    const pollPath = '/passport/web/check_qrconnect/'
    const url = `${DIRECT_PASSPORT_URL}${pollPath}?${new URLSearchParams(pollReq.params).toString()}`
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: buildPassportHeaders({
        baseUrl,
        path: pollPath,
        ts: pollReq.ts,
        traceId: pollReq.traceId,
        csrf: session.csrf,
        cookie: jarToString(session.jar),
      }),
    })
    absorbCookies(session.jar, response)
    const text = await response.text()
    return { response, text }
  }

  /** 发送 passport POST 请求（urlencoded 表单 + Saix sign/qs + aid-sign）。 */
  async function postPassportRequest(session, path, data) {
    const req = buildPassportParams({
      device: session.device,
      sourceInfo: session.sourceInfo ?? buildAccountSdkSourceInfo(session.device, now()),
      data,
    })
    const url = `${DIRECT_PASSPORT_URL}${path}?${new URLSearchParams(req.params).toString()}`
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      headers: buildPassportHeaders({
        baseUrl,
        path,
        ts: req.ts,
        traceId: req.traceId,
        csrf: session.csrf,
        cookie: jarToString(session.jar),
        contentType: 'application/x-www-form-urlencoded',
      }),
      body: encodeFormData(data),
    })
    absorbCookies(session.jar, response)
    const text = await response.text().catch(() => '')
    return { response, text, body: parseJsonSafe(text) }
  }

  /** 解析 passport POST 响应是否为成功，失败时抛错并落盘原始响应。 */
  async function ensurePassportSuccess(session, response, text, body, action) {
    if (body === undefined) throw new Error(`${action}失败：接口返回了非 JSON 内容（HTTP ${response.status}）`)
    const hasData = body !== null && typeof body === 'object' && body.data !== null && typeof body.data === 'object'
    const data = hasData ? body.data : (body !== null && typeof body === 'object' ? body : {})
    const code = Number(data.error_code ?? body?.error_code ?? body?.code ?? 0)
    const message = String(body?.message ?? body?.msg ?? '')
    const description = String(data.description || data.desc || body?.description || body?.msg || body?.message || '')
    const failed = (Number.isFinite(code) && code !== 0) || (message !== '' && message !== 'success' && message !== 'ok')
    if (failed) {
      await saveLastPassportError(response, text, body)
      const suffix = Number.isFinite(code) && code !== 0 ? `（错误码 ${code}）` : ''
      throw new Error(`${action}失败：${description || message || '服务端返回错误'}${suffix}`)
    }
    return data
  }

  /**
   * 轮询一次扫码登录状态。
   * @param {string} loginId
   * @returns {Promise<{ loginId: string, status: string, loggedIn: boolean, message: string }>}
   */
  async function pollLogin(loginId) {
    const session = activeLogins.get(String(loginId ?? ''))
    if (session === undefined) {
      return { loginId: String(loginId ?? ''), status: 'expired', loggedIn: false, message: '登录会话已失效，请重新获取二维码' }
    }
    if (now() > session.expiresAtMs) {
      activeLogins.delete(session.loginId)
      return { loginId: session.loginId, status: 'expired', loggedIn: false, message: '二维码已过期，请重新获取' }
    }
    let poll
    try {
      poll = await requestCheckQr(session, false)
    } catch (error) {
      return {
        loginId: session.loginId,
        status: session.status,
        loggedIn: false,
        message: `查询扫码状态失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return handlePollResponse(session, poll.response, poll.text)
  }

  /** MFA：向绑定手机号发送短信验证码（passport /passport/web/send_code/）。 */
  async function sendLoginCode(loginId) {
    const session = activeLogins.get(String(loginId ?? ''))
    if (session === undefined) throw new Error('登录会话已失效，请重新获取二维码')
    if (now() > session.expiresAtMs) {
      activeLogins.delete(session.loginId)
      throw new Error('登录会话已过期，请重新获取二维码')
    }
    const verification = session.verification
    if (session.status !== 'verification_required' || verification === null || verification === undefined || !verification.sms) {
      throw new Error('当前登录不需要短信验证码')
    }
    // 对齐官方 SDK `login.sendCode` → `encryptParams({type}, ["type"])`：
    // type 经 XOR5-hex 编码（22 → "3737"），并带 mix_mode / fixed_mix_mode 标记。
    const data = {
      mix_mode: 1,
      type: saixEncode(String(verification.sms.actType)),
      encrypt_uid: verification.encryptUid,
      is6Digits: 1,
      fixed_mix_mode: 1,
    }
    const { response, text, body } = await postPassportRequest(session, '/passport/web/send_code/', data)
    const result = await ensurePassportSuccess(session, response, text, body, '发送验证码')
    verification.mobileTicket = String(result?.mobile_ticket ?? '')
    verification.codeSentAt = now()
    return {
      loginId: session.loginId,
      status: 'verification_required',
      codeSent: true,
      mobile: verification.sms.mobile,
      message: `验证码已发送至 ${verification.sms.mobile}`,
    }
  }

  /** MFA：校验短信验证码，成功后按官方流程重发 check_qrconnect 完成登录。 */
  async function verifyLoginCode(loginId, code) {
    const session = activeLogins.get(String(loginId ?? ''))
    if (session === undefined) throw new Error('登录会话已失效，请重新获取二维码')
    if (now() > session.expiresAtMs) {
      activeLogins.delete(session.loginId)
      throw new Error('登录会话已过期，请重新获取二维码')
    }
    const verification = session.verification
    if (session.status !== 'verification_required' || verification === null || verification === undefined || !verification.sms) {
      throw new Error('当前登录不需要短信验证码')
    }
    const verifyCode = String(code ?? '').replace(/\s+/g, '')
    if (!/^\d{4,8}$/.test(verifyCode)) throw new Error('请输入正确的短信验证码')
    // 对齐官方 SDK `password.validateMobile` → `encryptParams({code,type}, ["code","type"])`：
    // code 与 type 均经 XOR5-hex 编码，encrypt_uid 保持原样。
    const payload = {
      code: saixEncode(verifyCode),
      type: saixEncode(String(verification.sms.actType)),
      encrypt_uid: verification.encryptUid,
      mix_mode: 1,
      fixed_mix_mode: 1,
    }
    const validated = await postPassportRequest(session, '/passport/web/validate_code/', payload)
    const validateData = await ensurePassportSuccess(session, validated.response, validated.text, validated.body, '校验验证码')
    verification.verifyTicket = String(validateData?.ticket ?? validateData?.verify_ticket ?? '')
    let poll
    try {
      poll = await requestCheckQr(session, true)
    } catch (error) {
      return {
        loginId: session.loginId,
        status: 'verification_required',
        loggedIn: false,
        message: `验证码校验成功，但查询登录状态失败：${error instanceof Error ? error.message : String(error)}`,
        verification: publicVerification(session),
      }
    }
    return handlePollResponse(session, poll.response, poll.text)
  }

  /** 退出直连登录：清掉落盘的登录态与内存缓存。 */
  async function logout() {
    state = undefined
    discovered = null
    activeLogins.clear()
    try {
      await unlink(statePath)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  /** 丢弃内存里的本机 Cookie 探测缓存（配置变更后调用）。 */
  function invalidate() {
    discovered = null
    state = readAuthState(statePath)
  }

  return { statePath, resolveCookie, status, startLogin, pollLogin, sendLoginCode, verifyLoginCode, logout, invalidate, deviceParams }
}