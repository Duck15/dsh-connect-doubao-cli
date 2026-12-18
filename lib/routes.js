/**
 * 状态路由：GET /plugin/dsh-connect-doubao-cli/status
 *          POST /plugin/dsh-connect-doubao-cli/refresh
 *          POST /plugin/dsh-connect-doubao-cli/checkin
 *          POST /plugin/dsh-connect-doubao-cli/credit
 *
 * 沿用 webServer 默认的 auth（required）；同源页面/本机 curl 带凭据即可访问。
 * 仅用于诊断，不参与模型调用主链路。
 *
 * @module dsh-connect-doubao-cli/routes
 */

/** 路由前缀。 */
export const ROUTE_PREFIX = '/plugin/dsh-connect-doubao-cli'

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
    sendJson(res, 404, { ok: false, error: '未知路由' })
  }
}