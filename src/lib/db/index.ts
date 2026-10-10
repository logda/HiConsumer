import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url))

export type DB = Database.Database

/**
 * 打开 SQLite 连接并执行幂等迁移（CREATE TABLE IF NOT EXISTS）。
 * ':memory:' 跳过 WAL（内存库不支持）。
 *
 * foreign_keys 显式关闭：schema 中的 FOREIGN KEY 仅作关系文档，
 * 引用完整性由服务层（ConsumerService 在 application 存在后才建 consumer）保证。
 * better-sqlite3 默认开启 FK 强制，会使独立 seed consumers 的测试/工具路径失败，故显式关闭。
 */
export function openDb(path: string): DB {
  const db = new Database(path)
  db.pragma('foreign_keys = OFF')
  if (path !== ':memory:') db.pragma('journal_mode = WAL')
  const schema = readFileSync(schemaPath, 'utf8')
  db.exec(schema)
  return db
}
