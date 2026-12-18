/** 签到模块共用的小工具（无依赖，便于浏览器模块与调度模块共用）。 */

/** 规整用户粘贴的 Cookie（去掉 "Cookie:" 前缀与换行）。 */
export function normalizeCookie(raw) {
  return String(raw ?? '').replace(/^\s*cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').replace(/\s*;\s*/g, '; ').replace(/;\s*$/, '').trim()
}

export function cookieHasSessionId(cookie) {
  return /(^|;\s*)sessionid=/.test(cookie)
}
