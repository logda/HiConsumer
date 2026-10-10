import type { DB } from './index'

export interface ModelRow {
  id: number
  model_key: string
  display_name: string
  enabled: number
  sort_order: number
  created_at: string
  updated_at: string
}

export interface NewModel {
  model_key: string
  display_name: string
  enabled: number
  sort_order: number
}

export class ModelCatalogRepo {
  constructor(private db: DB) {}

  listEnabled(): ModelRow[] {
    return this.db
      .prepare(`SELECT * FROM model_catalog WHERE enabled=1 ORDER BY sort_order ASC, id ASC`)
      .all() as ModelRow[]
  }

  listAll(): ModelRow[] {
    return this.db
      .prepare(`SELECT * FROM model_catalog ORDER BY sort_order ASC, id ASC`)
      .all() as ModelRow[]
  }

  upsert(m: NewModel, nowIso: string): void {
    this.db
      .prepare(
        `INSERT INTO model_catalog (model_key, display_name, enabled, sort_order, created_at, updated_at)
         VALUES (@model_key,@display_name,@enabled,@sort_order,@now,@now)
         ON CONFLICT(model_key) DO UPDATE SET
           display_name=excluded.display_name,
           enabled=excluded.enabled,
           sort_order=excluded.sort_order,
           updated_at=excluded.updated_at`,
      )
      .run({ ...m, now: nowIso })
  }

  setEnabled(id: number, enabled: number, nowIso: string): void {
    this.db
      .prepare(`UPDATE model_catalog SET enabled=?, updated_at=? WHERE id=?`)
      .run(enabled, nowIso, id)
  }
}
