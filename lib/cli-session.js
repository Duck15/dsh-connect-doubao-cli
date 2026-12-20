/**
 * 读取官方豆包 CLI（doubao）的本机登录态。
 *
 * 豆包 CLI 在 Windows 上把登录 Cookie 存在
 * `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login\<user_id>\session`：
 *   - 文件前 5 字节为魔数 `DCSW1`；
 *   - 其余为 DPAPI（CurrentUser）密文，entropy 是描述该登录存储的紧凑 JSON；
 *   - 解密后是 CLI 自有的二进制 Cookie 存储（小端、4 字节对齐字符串）。
 *
 * 本模块只读访问 CLI 的存储，不修改、不退出、不启动 CLI 服务；设备 ID 通过
 * `doubao auth status`（或 db_storage.json 兜底）获取，用于构造 DPAPI entropy。
 *
 * @module dsh-connect-doubao-cli/cli-session
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { cookieHasSessionId, normalizeCookie } from './checkin.js'

const CLI_AID = '1072024'
const SESSION_MAGIC = 'DCSW1'
/** Chromium/Windows 时间戳（1601-01-01 起的微秒）与 Unix 毫秒的偏移。 */
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000

const CACHE_TTL_MS = 30_000
/** @type {Map<string, { at: number, value: any }>} */
const sessionCache = new Map()
/** @type {Map<string, { at: number, value: any }>} */
const authStatusCache = new Map()

/** 清空内存缓存（配置变更或退出登录后调用）。 */
export function clearCliSessionCache() {
  sessionCache.clear()
  authStatusCache.clear()
}

function localAppData(env = process.env) {
  if (env.LOCALAPPDATA) return env.LOCALAPPDATA
  if (env.USERPROFILE) return join(env.USERPROFILE, 'AppData', 'Local')
  return join(homedir(), 'AppData', 'Local')
}

/** 默认的 CLI 登录存储根目录（Windows 为 `%LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login`）。 */
export function defaultCliLoginRoot({ env = process.env, platform = process.platform } = {}) {
  if (env.DSH_CLI_LOGIN_ROOT) return env.DSH_CLI_LOGIN_ROOT
  if (platform !== 'win32') return undefined
  return join(localAppData(env), 'doubao_cli', 'doubao-cli-pc-login')
}

function defaultCliExecutable({ env = process.env, platform = process.platform } = {}) {
  if (env.DOUBAO_CLI_PATH) return env.DOUBAO_CLI_PATH
  if (platform !== 'win32') return ''
  return join(localAppData(env), 'doubao_cli', 'app', 'current', 'doubao.exe')
}

/**
 * 构造 CLI 会话文件 DPAPI 加密使用的 entropy JSON（键按字母序、无空格）。
 * @param {{ userId: string, deviceId: string, aid?: string, environment?: string, iid?: string }} input
 * @returns {string}
 */
export function buildCliSessionEntropy({
  userId,
  deviceId,
  aid = CLI_AID,
  environment = 'production',
  iid = '',
}) {
  return JSON.stringify({
    aid: String(aid),
    did: String(deviceId),
    environment: String(environment),
    format: 1,
    iid: String(iid ?? ''),
    product: 'doubao-cli',
    scope: 'doubao-cli-pc-login',
    user_id: String(userId),
  })
}

/**
 * 解析 `doubao auth status` 的文本输出。
 * 输出示例：`用户 ID：3609077808366119` / `设备 ID：1439682693966540`。
 * @param {string} output
 * @returns {{ userId: string, deviceId: string } | undefined}
 */
export function parseCliAuthStatus(output) {
  const text = String(output ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  let userId = text.match(/(?:用户|user)[^\d]{0,20}ID[^\d]{0,10}(\d{6,})/i)?.[1] ?? ''
  let deviceId = text.match(/(?:设备|device)[^\d]{0,20}ID[^\d]{0,10}(\d{6,})/i)?.[1] ?? ''
  if (userId === '' || deviceId === '') {
    // 兜底：有些环境里中文输出可能被转码，按包含 ID 的行提取两个数字（顺序：用户、设备）。
    const ids = text.split(/\r?\n/)
      .filter(line => /ID/i.test(line))
      .map(line => line.match(/(\d{6,})/)?.[1])
      .filter(Boolean)
    if (userId === '' && ids[0] !== undefined) userId = ids[0]
    if (deviceId === '' && ids[1] !== undefined) deviceId = ids[1]
  }
  if (userId === '' && deviceId === '') return undefined
  return { userId, deviceId }
}

function queryCliAuthStatus(cliPath, { timeout = 5000 } = {}) {
  if (!cliPath) return undefined
  const cacheKey = cliPath
  const cached = authStatusCache.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  let output = ''
  try {
    output = execFileSync(cliPath, ['auth', 'status'], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    const stdout = error?.stdout
    if (typeof stdout === 'string') output = stdout
    else if (Buffer.isBuffer(stdout)) output = stdout.toString('utf8')
  }
  const value = parseCliAuthStatus(output)
  authStatusCache.set(cacheKey, { at: Date.now(), value })
  return value
}

/** 从 CLI 的 db_storage.json 里兜底提取 deviceId（没有可用的 CLI 可执行文件时）。 */
function readDeviceIdFromDbStorage(userDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(userDir, 'db_storage.json'), 'utf8'))
    const values = parsed?.values ?? parsed
    if (values === null || typeof values !== 'object') return ''
    for (const raw of Object.values(values)) {
      let value = raw
      if (typeof value === 'string') {
        try { value = JSON.parse(value) } catch { /* 保持字符串 */ }
        if (typeof value === 'string') {
          try { value = JSON.parse(value) } catch { /* 仍是字符串 */ }
        }
      }
      if (value !== null && typeof value === 'object' && value.deviceId !== undefined) {
        const deviceId = String(value.deviceId)
        if (/^\d{6,}$/.test(deviceId)) return deviceId
      }
      if (typeof value === 'string') {
        const match = value.match(/deviceId[^\d]{2,10}(\d{6,})/)
        if (match) return match[1]
      }
    }
  } catch {
    // 读取失败按无兜底处理
  }
  return ''
}

function readPaddedString(buffer, offset) {
  if (offset + 4 > buffer.length) throw new Error('CLI 会话字符串越界')
  const length = buffer.readUInt32LE(offset)
  const start = offset + 4
  if (length > 10 * 1024 * 1024 || start + length > buffer.length) throw new Error('CLI 会话字符串长度非法')
  const value = buffer.toString('utf8', start, start + length)
  const padded = Math.ceil(length / 4) * 4
  return { value, next: start + padded }
}

function chromeMicrosToMs(value) {
  if (value === 0n) return 0
  const ms = Number(value / 1000n) - CHROME_EPOCH_OFFSET_MS
  return Number.isFinite(ms) ? ms : 0
}

function isDoubaoDomain(domain) {
  const normalized = String(domain).toLowerCase().replace(/^\./, '')
  return normalized === 'doubao.com' || normalized.endsWith('.doubao.com')
}

/**
 * 解析解密后的 CLI session 二进制 Cookie 存储。
 * 格式：文件头（count@84）+ 每条 Cookie（name/value/domain/path 四个对齐字符串 + 68 字节属性）。
 *
 * @param {Buffer | Uint8Array} input - DPAPI 解密后的明文。
 * @param {{ now?: number }} [options]
 * @returns {{ userId: string, generation: string, cookies: string, expiresAt: number }}
 */
export function parseCliSession(input, { now = Date.now() } = {}) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buffer.length < 88) throw new Error('CLI 会话文件过短')
  if (buffer.readUInt32LE(0) !== buffer.length - 4) throw new Error('CLI 会话文件长度校验失败')
  let offset = 8
  const userId = readPaddedString(buffer, offset)
  offset = userId.next
  const generation = readPaddedString(buffer, offset)
  offset = generation.next
  if (offset !== 64) throw new Error('CLI 会话文件头格式不符')
  const count = buffer.readUInt32LE(84)
  if (count > 10_000) throw new Error('CLI 会话 Cookie 数量异常')
  offset = 88
  const byName = new Map()
  let sessionExpiresAt = 0
  for (let i = 0; i < count; i += 1) {
    const name = readPaddedString(buffer, offset)
    const value = readPaddedString(buffer, name.next)
    const domain = readPaddedString(buffer, value.next)
    const path = readPaddedString(buffer, domain.next)
    offset = path.next
    if (offset + 68 > buffer.length) throw new Error('CLI 会话 Cookie 记录越界')
    const expiryMs = chromeMicrosToMs(buffer.readBigUInt64LE(offset + 8))
    offset += 68
    if (!isDoubaoDomain(domain.value)) continue
    if (expiryMs !== 0 && expiryMs <= now) continue
    if (value.value === '') continue
    byName.set(name.value, value.value)
    if (name.value === 'sessionid') sessionExpiresAt = expiryMs
  }
  if (offset !== buffer.length) throw new Error('CLI 会话文件尾长度不符')
  const cookies = [...byName].map(([name, value]) => `${name}=${value}`).join('; ')
  return { userId: userId.value, generation: generation.value, cookies, expiresAt: sessionExpiresAt }
}

function decryptDpapiWindows(blob, entropy) {
  const script = "Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:DSH_CLI_BLOB); $e=[Convert]::FromBase64String($env:DSH_CLI_ENTROPY); $p=[Security.Cryptography.ProtectedData]::Unprotect($b,$e,'CurrentUser'); [Convert]::ToBase64String($p)"
  const stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: {
      ...process.env,
      DSH_CLI_BLOB: Buffer.from(blob).toString('base64'),
      DSH_CLI_ENTROPY: Buffer.from(entropy).toString('base64'),
    },
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return Buffer.from(String(stdout).trim(), 'base64')
}

/**
 * 同步读取本机 CLI 登录态（只读）。找不到、未登录或解密失败时返回 undefined。
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {NodeJS.Platform} [options.platform]
 * @param {number} [options.now]
 * @param {string} [options.loginRoot] - 自定义 CLI 登录存储根目录（测试用）。
 * @param {string} [options.cliPath] - 自定义 doubao 可执行文件（测试用）。
 * @param {(blob: Buffer, entropy: Buffer) => Buffer} [options.decrypt] - 自定义 DPAPI 解密（测试用）。
 * @param {(cliPath: string) => { userId?: string, deviceId?: string } | undefined} [options.queryAuthStatus] - 自定义 CLI 状态查询（测试用）。
 * @returns {{ cookie: string, source: string, userId: string, deviceId: string, savedAt: string, expiresAt: number } | undefined}
 */
export function loadCliSession({
  env = process.env,
  platform = process.platform,
  now = Date.now(),
  loginRoot,
  cliPath,
  decrypt = decryptDpapiWindows,
  queryAuthStatus = queryCliAuthStatus,
  useCache = true,
} = {}) {
  if (platform !== 'win32' && env.DSH_CLI_LOGIN_ROOT === undefined && loginRoot === undefined) return undefined
  const root = loginRoot ?? defaultCliLoginRoot({ env, platform })
  if (!root) return undefined
  let userId = ''
  try {
    const account = JSON.parse(readFileSync(join(root, 'account'), 'utf8'))
    userId = String(account?.user_id ?? '')
  } catch {
    return undefined
  }
  if (!/^\d+$/.test(userId)) return undefined
  const userDir = join(root, userId)
  const sessionPath = join(userDir, 'session')
  let stat
  try {
    stat = statSync(sessionPath)
  } catch {
    return undefined
  }
  const cacheKey = `${sessionPath}|${stat.mtimeMs}|${stat.size}|${userId}`
  if (useCache) {
    const cached = sessionCache.get(sessionPath)
    if (cached !== undefined && cached.key === cacheKey && Date.now() - cached.at < CACHE_TTL_MS) {
      const value = cached.value
      if (value !== undefined && value.expiresAt > 0 && value.expiresAt <= now) return undefined
      return value
    }
  }
  const storeValue = (value) => {
    sessionCache.set(sessionPath, { key: cacheKey, at: Date.now(), value })
    return value
  }
  let raw
  try {
    raw = readFileSync(sessionPath)
  } catch {
    return storeValue(undefined)
  }
  if (raw.length <= 5 || raw.subarray(0, 5).toString('latin1') !== SESSION_MAGIC) return storeValue(undefined)

  const executable = cliPath ?? defaultCliExecutable({ env, platform })
  let status
  try {
    status = queryAuthStatus(executable)
  } catch {
    status = undefined
  }
  let deviceId = String(status?.deviceId ?? '')
  if (deviceId === '') deviceId = readDeviceIdFromDbStorage(userDir)
  if (deviceId === '') return storeValue(undefined)
  if (status?.userId && status.userId !== userId) return storeValue(undefined)

  let plain
  try {
    const entropy = buildCliSessionEntropy({ userId, deviceId })
    plain = decrypt(raw.subarray(5), Buffer.from(entropy, 'utf8'))
  } catch {
    return storeValue(undefined)
  }
  let parsed
  try {
    parsed = parseCliSession(plain, { now })
  } catch {
    return storeValue(undefined)
  }
  if (!cookieHasSessionId(parsed.cookies)) return storeValue(undefined)
  const savedAt = Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs).toISOString() : ''
  const value = {
    cookie: normalizeCookie(parsed.cookies),
    source: '豆包 CLI',
    userId: parsed.userId || userId,
    deviceId,
    savedAt,
    expiresAt: parsed.expiresAt,
  }
  return storeValue(value)
}