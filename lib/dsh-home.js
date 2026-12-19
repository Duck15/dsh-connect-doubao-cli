/**
 * DSH 主目录解析：签到与积分缓存文件落在其下。
 * @module dsh-connect-doubao-cli/dsh-home
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 解析 DSH 主目录（优先环境变量 DSH_HOME）。
 * @returns {string}
 */
export function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}
