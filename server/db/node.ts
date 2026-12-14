import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Db, SqlValue } from './types.ts'

/** 预编译语句缓存上限；动态 WHERE 会产生有限组合，满了整表清空即可 */
const MAX_STATEMENTS = 256

/** node:sqlite 适配器（Node 22.5+ 内置，零原生依赖） */
export function createNodeDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  // 默认页缓存 2MB：日志聚合与分页在数据量上来后会反复读盘。32MB 足以覆盖中小型库的热页。
  db.exec('PRAGMA cache_size = -32768;')

  // 每条 SQL 只编译一次。node:sqlite 的 prepare 是纯 JS→native 调用，每次请求多次
  // 重复编译在 1ms 级别的路由上是可观开销；语句对象与连接同生命周期，可安全复用。
  const statements = new Map<string, StatementSync>()
  function prepare(sql: string): StatementSync {
    let statement = statements.get(sql)
    if (statement) return statement
    if (statements.size >= MAX_STATEMENTS) statements.clear()
    statement = db.prepare(sql)
    statements.set(sql, statement)
    return statement
  }

  return {
    async run(sql, ...params) {
      const info = prepare(sql).run(...params)
      return { changes: Number(info.changes) }
    },
    async get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<T | undefined> {
      const row = prepare(sql).get(...params)
      return row as T | undefined
    },
    async all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<T[]> {
      const rows = prepare(sql).all(...params)
      return rows as T[]
    },
    async exec(sql) {
      db.exec(sql)
    },
  }
}
