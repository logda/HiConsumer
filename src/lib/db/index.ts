import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url))

export type DB = Database.Database

/**
 * 打开 SQLite 连接并执行幂等迁移（CREATE TABLE IF NOT EXISTS）。
 * ':memory:' 跳过 WAL（内存库不支持）。
 */
export function openDb(path: string): DB {
  const db = new Database(path)
  if (path !== ':memory:') db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  const schema = readFileSync(schemaPath, 'utf8')
  db.exec(schema)
  return db
}
