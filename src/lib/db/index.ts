import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type DB = Database.Database

/**
 * 重构后的 schema 版本。写入 PRAGMA user_version；openDb 据此判定兼容性。
 * 旧库（重构前，user_version=0 且已含旧结构）启动时明确报版本不兼容，不自动清空或破坏性升级；
 * 开发环境应改用新的 SQLite 文件，旧文件保留备份（见方案第 8 节第 6 步）。
 */
export const REQUIRED_SCHEMA_VERSION = 1

/**
 * 定位 schema.sql（bundler 安全）：不使用 `import.meta.url` —— Next 的 webpack 打包会注入
 * 独立的 URL 类，令 `fileURLToPath(new URL(...))` 的 instanceof 校验失败（ERR_INVALID_ARG_TYPE）。
 * 改为按候选路径探测：dev/test/build 下 cwd=项目根；standalone 生产由镜像将 schema.sql
 * 复制到 server 同级目录。惰性调用，模块导入期不触发。
 */
function resolveSchemaPath(): string {
  const candidates = [join(process.cwd(), 'src/lib/db/schema.sql'), join(process.cwd(), 'schema.sql')]
  for (const p of candidates) if (existsSync(p)) return p
  throw new Error(`schema.sql 未找到，已尝试: ${candidates.join(', ')}`)
}

/**
 * 打开 SQLite 连接。启用外键（引用完整性由 DB 强制，测试夹具须按真实引用顺序建数据）。
 * ':memory:' 跳过 WAL（内存库不支持）。
 *
 * 版本守卫：
 *  - 全新库（无任何表）→ 执行 schema.sql 建表并写入 user_version = REQUIRED_SCHEMA_VERSION。
 *  - 已建表但 user_version 不等于要求值 → 抛出版本不兼容错误，绝不破坏性升级或清空。
 *  - 已建表且版本匹配 → 直接复用（幂等重开）。
 */
export function openDb(path: string): DB {
  const db = new Database(path)
  db.pragma('foreign_keys = ON')
  if (path !== ':memory:') db.pragma('journal_mode = WAL')

  const currentVersion = (db.pragma('user_version', { simple: true }) as number) ?? 0
  const hasTables =
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='business_systems'`)
      .get() != null

  if (!hasTables) {
    if (currentVersion !== 0) {
      // 有版本号却没有任何表：异常情况，避免静默重建掩盖数据丢失。
      throw new Error(
        `数据库状态异常：user_version=${currentVersion} 但未发现任何表。请使用新的数据库文件。`,
      )
    }
    db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
    db.pragma(`user_version = ${REQUIRED_SCHEMA_VERSION}`)
    return db
  }

  if (currentVersion !== REQUIRED_SCHEMA_VERSION) {
    throw new Error(
      `数据库 schema 版本不兼容：当前 user_version=${currentVersion}，需要 ${REQUIRED_SCHEMA_VERSION}。` +
        `本次为破坏性重构，不做自动升级；请切换到新的 SQLite 文件并保留旧文件备份。`,
    )
  }
  return db
}
