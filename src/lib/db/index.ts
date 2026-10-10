import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type DB = Database.Database

/**
 * 定位 schema.sql（bundler 安全）：不使用 `import.meta.url` —— Next 的 webpack 打包会注入
 * 独立的 URL 类，令 `fileURLToPath(new URL(...))` 的 instanceof 校验失败（ERR_INVALID_ARG_TYPE）。
 * 改为按候选路径探测：dev/test/build 下 cwd=项目根；standalone 生产由镜像将 schema.sql
 * 复制到 server 同级目录（见 Task15 Dockerfile）。惰性调用，模块导入期不触发。
 */
function resolveSchemaPath(): string {
  const candidates = [join(process.cwd(), 'src/lib/db/schema.sql'), join(process.cwd(), 'schema.sql')]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error(`schema.sql 未找到，已尝试: ${candidates.join(', ')}`)
}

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
  const schema = readFileSync(resolveSchemaPath(), 'utf8')
  db.exec(schema)
  return db
}
