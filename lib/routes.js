/**
 * 状态路由：GET /plugin/dsh-connect-doubao-cli/status
 *          POST /plugin/dsh-connect-doubao-cli/refresh
 *          POST /plugin/dsh-connect-doubao-cli/checkin
 *          POST /plugin/dsh-connect-doubao-cli/credit
 *          GET  /plugin/dsh-connect-doubao-cli/direct/status        直连登录状态
 *          POST /plugin/dsh-connect-doubao-cli/direct/login/start   获取扫码登录二维码
 *          POST /plugin/dsh-connect-doubao-cli/direct/login/poll    轮询扫码登录状态
 *          POST /plugin/dsh-connect-doubao-cli/direct/login/send-code 发送 MFA 短信验证码
 *          POST /plugin/dsh-connect-doubao-cli/direct/login/verify-code 提交 MFA 短信验证码
 *          POST /plugin/dsh-connect-doubao-cli/direct/logout        退出直连登录
 *          POST /plugin/dsh-connect-doubao-cli/direct/test          发送一条极短消息测试直连
 *
 * 沿用 webServer 默认的 auth（required）；同源页面/本机 curl 带凭据即可访问。
 * 仅用于诊断与设置页交互，模型调用主链路在插件服务内部。
 *
 * @module dsh-connect-doubao-cli/routes
 */

/** 路由前缀。 */
export const ROUTE_PREFIX = '/plugin/dsh-connect-doubao-cli'

/**
 * 读取 JSON 请求体（空体 / 非法 JSON / 过大时返回 {}）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
function readJsonBody(req) {
  if (req === null || req === undefined || typeof req.on !== 'function') return Promise.resolve({})
  return new Promise((resolve) => {
    let settled = false
    let size = 0
    const chunks = []
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buffer.length
      if (size > 65536) {
        finish({})
        try { req.destroy?.() } catch { /* 忽略 */ }
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        finish({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        finish(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})
      } catch {
        finish({})
      }
    })
    req.on('error', () => finish({}))
  })
}

/**
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - 状态码。
 * @param {unknown} payload - JSON 响应体。
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * @param {import('./service.js').DoubaoCliService} service - 插件服务。
 */
export function createRouteHandler(service) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '') || ROUTE_PREFIX

    if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/status`) {
      sendJson(res, 200, service.status())
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/checkin`) {
      try {
        await service.runCheckin()
        sendJson(res, 200, service.status())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/credit`) {
      try {
        await service.refreshCredit()
        sendJson(res, 200, service.status())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/refresh`) {
      try {
        await service.ensureModels(true)
        sendJson(res, 200, service.status())
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/direct/status`) {
      sendJson(res, 200, { ok: true, ...service.directStatus() })
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/login/start`) {
      try {
        const result = await service.startDirectLogin()
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 502, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/login/poll`) {
      const body = await readJsonBody(req)
      const loginId = typeof body.loginId === 'string' ? body.loginId : ''
      if (loginId === '') {
        sendJson(res, 400, { ok: false, error: '缺少 loginId' })
        return
      }
      try {
        const result = await service.pollDirectLogin(loginId)
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/login/send-code`) {
      const body = await readJsonBody(req)
      const loginId = typeof body.loginId === 'string' ? body.loginId : ''
      if (loginId === '') {
        sendJson(res, 400, { ok: false, error: '缺少 loginId' })
        return
      }
      try {
        const result = await service.sendDirectLoginCode(loginId)
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/login/verify-code`) {
      const body = await readJsonBody(req)
      const loginId = typeof body.loginId === 'string' ? body.loginId : ''
      const code = typeof body.code === 'string' ? body.code : ''
      if (loginId === '' || code === '') {
        sendJson(res, 400, { ok: false, error: '缺少 loginId 或验证码' })
        return
      }
      try {
        const result = await service.verifyDirectLoginCode(loginId, code)
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/logout`) {
      try {
        const direct = await service.directLogout()
        sendJson(res, 200, { ok: true, ...direct })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE_PREFIX}/direct/test`) {
      const body = await readJsonBody(req)
      try {
        const model = typeof body.model === 'string' ? body.model : undefined
        const result = await service.runDirectTest(model)
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    sendJson(res, 404, { ok: false, error: '未知路由' })
  }
}