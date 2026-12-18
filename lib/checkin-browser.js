/**
 * 用独立的无头 Chrome/Edge/Chromium 打开豆包官方活动页完成每日签到。
 *
 * 为什么不用直连接口：活动页接口（/alice/ug/campaign/landing/checkin）要求页面运行时
 * 生成的 msToken / a_bogus 签名，直接请求会返回 710010702；由官方页面自己发起请求
 * 才能通过风控。这里通过 `--remote-debugging-pipe`（stdin/stdout 管道，不占端口）用
 * CDP 协议驱动一个全新的临时浏览器配置，注入本机登录 Cookie 后点击「立即签到」。
 *
 * @module dsh-connect-doubao-cli/checkin-browser
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeCookie } from './checkin-utils.js'

const DOUBAO_ORIGIN = 'https://www.doubao.com'
const PAGE_URL = `${DOUBAO_ORIGIN}/pc/agent-explore?enter_method=fixed_entry`
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'
const CHECKIN_PATH = '/alice/ug/campaign/landing/checkin'
const CHECKIN_GROUP = 'pc_incentive_task_mvp_v3'
/** 活动页只对豆包电脑版 UA 放开，这个标记是页面识别的桌面端标识。 */
const DESKTOP_UA_MARKER = 'SamanthaDoubao/2.38.18'
const DEFAULT_TIMEOUT_MS = 90_000
const LOGIN_INVALID_CODE = 710012001
const RISK_CONTROL_CODE = 710022004
const NO_ACTIVITY_CODE = 710010702

export class DoubaoAuthError extends Error {}

export class DoubaoNoTaskError extends Error {
  constructor(message, detail) {
    super(message)
    this.code = 'DOUBAO_NO_TASK'
    this.detail = detail
  }
}

/** 按平台列出可用的 Chromium 系浏览器可执行文件路径。 */
export function browserCandidates({ platform = process.platform, env = process.env, home = '' } = {}) {
  const override = env.DSH_DOUBAO_CHROME || env.CHROME_PATH
  const list = override ? [override] : []
  if (platform === 'darwin') {
    const apps = ['/Applications', home ? join(home, 'Applications') : ''].filter(Boolean)
    for (const dir of apps) {
      list.push(
        join(dir, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
        join(dir, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
        join(dir, 'Chromium.app/Contents/MacOS/Chromium'),
        join(dir, 'Brave Browser.app/Contents/MacOS/Brave Browser'),
      )
    }
  } else if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean)
    for (const root of roots) {
      list.push(
        join(root, 'Google/Chrome/Application/chrome.exe'),
        join(root, 'Microsoft/Edge/Application/msedge.exe'),
        join(root, 'Chromium/Application/chrome.exe'),
      )
    }
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) list.push(join(dir, name))
    }
  }
  return [...new Set(list)]
}

export function findBrowser({ platform = process.platform, env = process.env, home = '' } = {}) {
  return browserCandidates({ platform, env, home }).find(file => existsSync(file))
}

/** 从活动详情响应里挑出每日签到任务。 */
export function parseCampaignDetail(payload) {
  const code = Number(payload?.code)
  if (code === LOGIN_INVALID_CODE) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效），请重新登录豆包工作或在设置里更新 Cookie')
  if (code !== 0) throw new Error(`豆包活动面板返回异常（code ${code}）`)
  const data = payload?.data ?? {}
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const task = tasks.find(item => item?.task_kind === 'daily_signin')
  if (task === undefined) {
    const kinds = [...new Set(tasks.map(item => item?.task_kind).filter(Boolean))]
    throw new DoubaoNoTaskError('这个豆包账号没有「每日签到」任务（工作版或飞书企业账号可能没有该活动）', { kinds, taskCount: tasks.length })
  }
  const daily = task?.daily_checkin ?? {}
  return {
    checkedIn: daily.checked_in_today === true,
    continuousDays: Number(daily.continuous_days) || 0,
    rewardAmount: Number(daily.reward?.reward_amount) || 0,
    totalAmount: Number(data.progress?.total_amount) || 0,
  }
}

/** 解析签到领取接口响应。 */
export function parseCheckinClaim(payload) {
  const code = Number(payload?.code ?? payload?.error_code)
  if (code === LOGIN_INVALID_CODE) throw new DoubaoAuthError('豆包登录已过期（Cookie 失效），请重新登录豆包工作或在设置里更新 Cookie')
  if (code === RISK_CONTROL_CODE) throw new Error('豆包要求人机验证，请先在豆包官方页面完成验证后再试')
  if (code === NO_ACTIVITY_CODE) throw new Error('豆包签到失败，请稍后重试（活动服务返回 710010702）')
  if (code !== 0 && code !== 200) throw new Error(`豆包签到接口返回异常（code ${Number.isFinite(code) ? code : '未知'}）`)
  const data = payload?.data ?? {}
  return {
    idempotent: data.idempotent === true,
    rewardAmount: Number(data.reward_amount) || 0,
  }
}

function cookiePairs(cookie) {
  const out = []
  for (const part of normalizeCookie(cookie).split(';')) {
    const at = part.indexOf('=')
    if (at <= 0) continue
    const name = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (name !== '') out.push({ name, value, domain: '.doubao.com', path: '/', secure: true, httpOnly: false, sameSite: 'Lax' })
  }
  return out
}

function waitFor(predicate, timeoutMs, signal, label) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (signal.aborted) return reject(signal.reason ?? new Error('undefined'))
      const value = predicate()
      if (value !== undefined && value !== null && value !== false) return resolve(value)
      if (Date.now() >= deadline) return reject(new Error(label))
      setTimeout(tick, 100)
    }
    tick()
  })
}

/**
 * 打开官方活动页并读取/执行签到。
 *
 * @param {string} cookie - doubao.com 登录 Cookie。
 * @param {object} [options]
 * @param {boolean} [options.dryRun=false] - 只读取状态，不点击签到。
 * @param {number} [options.timeoutMs=90000]
 * @param {string} [options.executablePath] - 指定浏览器路径（默认自动查找）。
 * @returns {Promise<{ state: 'signed' | 'already' | 'pending', credit?: number, continuousDays: number, totalAmount: number }>}
 */
export async function runBrowserCheckin(cookie, options = {}) {
  const { dryRun = false, timeoutMs = DEFAULT_TIMEOUT_MS, executablePath } = options
  const executable = executablePath || findBrowser()
  if (executable === undefined) {
    throw new Error('未找到 Chrome / Edge / Chromium 浏览器，无法打开豆包活动页签到；请安装浏览器或设置环境变量 DSH_DOUBAO_CHROME')
  }
  const profile = mkdtempSync(join(tmpdir(), 'dsh-doubao-checkin-'))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('签到超时：豆包活动页没有在限定时间内完成加载或响应')), timeoutMs)
  timer.unref?.()
  const signal = controller.signal

  const args = [
    '--headless=new',
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-features=Translate,MediaRouter',
    '--remote-debugging-pipe',
    `--user-data-dir=${profile}`,
    'about:blank',
  ]
  if (typeof process.getuid === 'function' && process.getuid() === 0) args.unshift('--no-sandbox')
  const child = spawn(executable, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true })

  let nextId = 0
  const pending = new Map()
  const listeners = new Set()
  let buffer = Buffer.alloc(0)
  let exited = false
  const exitPromise = new Promise(resolve => child.once('exit', () => { exited = true; resolve() }))
  child.once('error', error => {
    exited = true
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  })
  child.stdio[3].on('error', () => {})
  child.stdio[4].on('error', () => {})
  child.stdio[4].on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const end = buffer.indexOf(0)
      if (end < 0) break
      const text = buffer.subarray(0, end).toString('utf8')
      buffer = buffer.subarray(end + 1)
      let message
      try { message = JSON.parse(text) } catch { continue }
      if (message.id !== undefined) {
        const entry = pending.get(message.id)
        pending.delete(message.id)
        if (entry === undefined) continue
        if (message.error) entry.reject(new Error(`CDP ${message.error.message || JSON.stringify(message.error)}`))
        else entry.resolve(message.result)
      } else if (message.method) {
        for (const listener of listeners) listener(message)
      }
    }
  })

  function send(method, params = {}, sessionId) {
    if (exited) return Promise.reject(new Error('签到浏览器已退出'))
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      const id = ++nextId
      const message = { id, method, params }
      if (sessionId !== undefined) message.sessionId = sessionId
      const timeout = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP 调用超时：${method}`))
      }, 25_000)
      timeout.unref?.()
      const onAbort = () => {
        clearTimeout(timeout)
        pending.delete(id)
        reject(signal.reason)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.set(id, {
        resolve: value => { clearTimeout(timeout); signal.removeEventListener('abort', onAbort); resolve(value) },
        reject: error => { clearTimeout(timeout); signal.removeEventListener('abort', onAbort); reject(error) },
      })
      try {
        child.stdio[3].write(`${JSON.stringify(message)}\0`)
      } catch (error) {
        clearTimeout(timeout)
        pending.delete(id)
        reject(error)
      }
    })
  }

  async function readBody(sessionId, requestId) {
    const response = await send('Network.getResponseBody', { requestId }, sessionId)
    const text = response.base64Encoded ? Buffer.from(response.body, 'base64').toString('utf8') : response.body
    return JSON.parse(text)
  }

  try {
    const version = await send('Browser.getVersion')
    const targets = await send('Target.getTargets')
    const pageTarget = (targets.targetInfos ?? []).find(target => target.type === 'page' && target.url === 'about:blank')
      ?? (targets.targetInfos ?? []).find(target => target.type === 'page')
    if (pageTarget === undefined) throw new Error('无法定位签到浏览器页面')
    const { sessionId } = await send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })

    await send('Page.enable', {}, sessionId)
    await send('Runtime.enable', {}, sessionId)
    await send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000, enableDurableMessages: true }, sessionId)

    const realUa = String(version.userAgent || '')
    const baseUa = realUa.replace(/\s*Samantha(?:Doubao|Cici|Dola)(?:Work)?\/[^\s]+/g, '').replace(/\bHeadlessChrome\//g, 'Chrome/')
    const userAgent = `${baseUa} ${DESKTOP_UA_MARKER}`
    const platformName = process.platform === 'darwin' ? 'MacIntel' : process.platform === 'win32' ? 'Win32' : 'Linux x86_64'
    await send('Network.setCookies', { cookies: cookiePairs(cookie) }, sessionId)

    // 先加载一次页面拿到真实的 Client Hints 元数据，再连同桌面端 UA 标记一起覆盖，
    // 保证 Sec-CH-UA-* 请求头与 UA 一致（与豆包电脑端内置浏览器一致）。
    await send('Page.navigate', { url: PAGE_URL }, sessionId)
    const metadataDeadline = Date.now() + 10_000
    let uaMetadata
    while (Date.now() < metadataDeadline && !signal.aborted) {
      try {
        const evaluated = await send('Runtime.evaluate', {
          expression: `(async()=>{const data=navigator.userAgentData;if(!data||typeof data.getHighEntropyValues!=='function')return null;const high=await data.getHighEntropyValues(['architecture','bitness','model','platformVersion','fullVersionList','wow64']);return{brands:data.brands,platform:data.platform,mobile:data.mobile,...high}})()`,
          awaitPromise: true,
          returnByValue: true,
        }, sessionId)
        if (evaluated.result?.value) { uaMetadata = evaluated.result.value; break }
      } catch {
        // 页面还在导航中，稍后重试
      }
      await delay(150)
    }
    if (uaMetadata?.brands && uaMetadata?.fullVersionList) {
      await send('Emulation.setUserAgentOverride', {
        userAgent,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        userAgentMetadata: {
          brands: uaMetadata.brands,
          fullVersionList: uaMetadata.fullVersionList,
          platform: uaMetadata.platform,
          platformVersion: uaMetadata.platformVersion,
          architecture: uaMetadata.architecture,
          model: uaMetadata.model,
          mobile: uaMetadata.mobile,
          bitness: uaMetadata.bitness,
          wow64: uaMetadata.wow64,
        },
      }, sessionId)
    } else {
      await send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: 'zh-CN,zh;q=0.9', platform: platformName }, sessionId)
    }

    const detailRequests = new Map()
    const checkinRequests = new Set()
    let detail
    let detailAfterClaim
    let claim
    let claimDone = false
    listeners.add(message => {
      if (message.sessionId !== sessionId) return
      const params = message.params ?? {}
      const requestId = params.requestId
      if (message.method === 'Network.requestWillBeSent') {
        const url = String(params.request?.url ?? '')
        if (url.startsWith(DOUBAO_ORIGIN) && url.includes(DETAIL_PATH)) {
          detailRequests.set(requestId, { afterClaim: claimDone })
        } else if (url.startsWith(DOUBAO_ORIGIN) && url.includes(CHECKIN_PATH) && params.request?.method === 'POST') {
          checkinRequests.add(requestId)
        }
        return
      }
      if (message.method === 'Network.loadingFinished' && detailRequests.has(requestId)) {
        const meta = detailRequests.get(requestId)
        detailRequests.delete(requestId)
        readBody(sessionId, requestId).then(payload => {
          try {
            const parsed = parseCampaignDetail(payload)
            if (meta.afterClaim) {
              if (parsed.checkedIn) detailAfterClaim = parsed
            } else if (detail === undefined) {
              detail = parsed
            }
          } catch (error) {
            if (error instanceof DoubaoNoTaskError) detail = error
            else if (detail === undefined) detail = error
          }
        }).catch(() => {})
        return
      }
      if (message.method === 'Network.loadingFinished' && checkinRequests.has(requestId)) {
        readBody(sessionId, requestId).then(payload => {
          try {
            claim = parseCheckinClaim(payload)
          } catch (error) {
            claim = error
          }
          claimDone = true
        }).catch(error => {
          claim = error
          claimDone = true
        })
      }
    })

    const navigation = await send('Page.navigate', { url: PAGE_URL }, sessionId)
    if (navigation.errorText) throw new Error(`打开豆包活动页失败：${navigation.errorText}`)

    await waitFor(() => detail, 30_000, signal, '豆包活动页加载超时：没有收到活动面板数据')
    if (detail instanceof DoubaoNoTaskError) throw detail
    if (detail instanceof Error) throw detail
    const status = detail

    if (status.checkedIn) {
      return { state: 'already', ...(status.rewardAmount ? { credit: status.rewardAmount } : {}), continuousDays: status.continuousDays, totalAmount: status.totalAmount }
    }
    if (dryRun) {
      return { state: 'pending', ...(status.rewardAmount ? { credit: status.rewardAmount } : {}), continuousDays: status.continuousDays, totalAmount: status.totalAmount }
    }

    const findButton = `(()=>{const b=[...document.querySelectorAll('button,[role="button"]')].filter(e=>e.textContent?.replace(/\\s/g,'')==='立即签到'&&!e.disabled&&e.getAttribute('aria-disabled')!=='true'&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none');if(b.length!==1)return {count:b.length};b[0].scrollIntoView({block:'center',inline:'center'});const r=b[0].getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(x<0||y<0||x>=innerWidth||y>=innerHeight||!b[0].contains(document.elementFromPoint(x,y)))return {blocked:true,count:1};return {count:1,x,y}})()`
    let point
    let buttonSince
    for (;;) {
      if (signal.aborted) throw signal.reason
      const evaluated = await send('Runtime.evaluate', { expression: findButton, returnByValue: true }, sessionId)
      if (evaluated.exceptionDetails) throw new Error('读取豆包活动页失败')
      point = evaluated.result?.value
      if (point?.count === 1 && !point.blocked) break
      if (point?.count > 1) throw new Error(`页面上有 ${point.count} 个「立即签到」按钮，无法确认该点哪一个`)
      // 页面还在渲染（或登录态无效跳走），继续等按钮出现，超过 15 秒仍没有就报错。
      if (buttonSince === undefined) buttonSince = Date.now()
      if (Date.now() - buttonSince > 15_000) {
        throw new Error('没有在豆包活动页找到可点击的「立即签到」按钮（可能登录已失效或活动已变化）')
      }
      await delay(200, undefined, { signal }).catch(() => {})
    }

    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, sessionId)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 }, sessionId)

    await waitFor(() => claimDone, 25_000, signal, '点击「立即签到」后没有收到签到接口响应')
    if (claim instanceof Error) throw claim
    // 页面签到成功后一般会重新拉一次详情；稍等它的确认，拿更完整的连续天数/总额。
    const confirmDeadline = Date.now() + 3_000
    while (detailAfterClaim === undefined && Date.now() < confirmDeadline) await delay(100)

    const finalStatus = detailAfterClaim ?? status
    const credit = (claim.rewardAmount || finalStatus.rewardAmount) || undefined
    return {
      state: claim.idempotent ? 'already' : 'signed',
      ...(credit !== undefined ? { credit } : {}),
      continuousDays: finalStatus.continuousDays || status.continuousDays,
      totalAmount: finalStatus.totalAmount || status.totalAmount,
    }
  } finally {
    clearTimeout(timer)
    await send('Browser.close').catch(() => {})
    await Promise.race([exitPromise, delay(1500)])
    if (!exited) { try { child.kill('SIGKILL') } catch {} }
    await Promise.race([exitPromise, delay(800)])
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { rmSync(profile, { recursive: true, force: true }); break } catch { await delay(120) }
    }
  }
}
