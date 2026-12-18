/**
 * DSH 会话 → 豆包 CLI session_id 的绑定存储。
 *
 * CLI 的 `--resume <session_id>` 让后续轮次续接同一段豆包侧对话，省掉每轮
 * 重复压平的历史。绑定按 DSH `sessionId` 索引，落盘到 `$DSH_HOME/connect-doubao-cli/`
 * 下，DSH 重启后仍能续上；文件损坏或不可写时降级为纯内存，不影响调用。
 *
 * @module dsh-connect-doubao-cli/conversation-store
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 最多保留的会话绑定条数，按更新时间淘汰旧条目。 */
const MAX_ENTRIES = 2000

/**
 * 解析 DSH 主目录。
 * @returns {string}
 */
export function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/**
 * 默认会话绑定文件路径。
 * @returns {string}
 */
export function defaultConversationsFile() {
  return join(resolveDshHome(), 'connect-doubao-cli', 'conversations.json')
}

export class ConversationStore {
  /**
   * @param {string} file - JSON 文件路径；空串表示只存在内存里。
   * @param {{ warn?: (message: string) => void }} [log] - 日志。
   */
  constructor(file, { warn = () => {} } = {}) {
    this.file = file
    this.warn = warn
    /** @type {Map<string, { conversationId: string, updatedAt: string }>} */
    this.entries = new Map()
    this.load()
  }

  load() {
    if (this.file === '') return
    let text
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return // 首次运行没有文件
    }
    try {
      const data = JSON.parse(text)
      const entries = data?.entries
      if (entries === null || typeof entries !== 'object') return
      for (const [key, value] of Object.entries(entries)) {
        if (key === '' || value === null || typeof value !== 'object') continue
        const conversationId = typeof value.conversationId === 'string' ? value.conversationId.trim() : ''
        if (conversationId === '') continue
        const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : ''
        this.entries.set(key, { conversationId, updatedAt })
      }
    } catch (error) {
      this.warn(`会话绑定文件无法解析，已忽略：${this.file}（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  /**
   * @param {string} key - DSH sessionId。
   * @returns {{ conversationId: string, updatedAt: string } | undefined}
   */
  get(key) {
    return this.entries.get(key)
  }

  /**
   * 写入或覆盖绑定。
   * @param {string} key - DSH sessionId。
   * @param {string} conversationId - 豆包 CLI session_id（纯数字）。
   */
  set(key, conversationId) {
    if (key === '' || typeof conversationId !== 'string' || conversationId.trim() === '') return
    this.entries.set(key, { conversationId: conversationId.trim(), updatedAt: new Date().toISOString() })
    if (this.entries.size > MAX_ENTRIES) {
      const sorted = [...this.entries.entries()].sort((a, b) => (a[1].updatedAt < b[1].updatedAt ? -1 : 1))
      for (let index = 0; index < sorted.length - MAX_ENTRIES; index += 1) {
        this.entries.delete(sorted[index][0])
      }
    }
    this.persist()
  }

  /**
   * @param {string} key - DSH sessionId。
   */
  delete(key) {
    if (this.entries.delete(key)) this.persist()
  }

  persist() {
    if (this.file === '') return
    const payload = JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2)
    const temp = `${this.file}.tmp-${process.pid}`
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(temp, payload, { encoding: 'utf8', mode: 0o600 })
      try {
        renameSync(temp, this.file)
      } catch {
        writeFileSync(this.file, payload, { encoding: 'utf8', mode: 0o600 })
      }
    } catch (error) {
      this.warn(`会话绑定写入失败（本次仅保存在内存）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}