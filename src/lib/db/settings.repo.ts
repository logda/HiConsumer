import type { DB } from './index'

/**
 * 平台设置键值仓储（v7）：key 由调用方以常量约定（见 validation/settingsSchema.ts），
 * 本仓储只做按键读写；不存在 → undefined。
 */
export class SettingsRepo {
  constructor(private db: DB) {}

  get(key: string): string | undefined {
    const row = this.db.prepare(`SELECT value FROM app_settings WHERE key=?`).get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  /** 写入（或覆盖）某个设置项。 */
  set(key: string, value: string, nowIso: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      )
      .run(key, value, nowIso)
  }

  /** 删除某个设置项（不存在时 no-op）；用于「清除配置」回到未配置态。 */
  delete(key: string): void {
    this.db.prepare(`DELETE FROM app_settings WHERE key=?`).run(key)
  }
}
