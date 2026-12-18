import type { DB } from './index'

export interface ModelRow {
  id: number
  model_key: string
  display_name: string
  /** 关联的 Higress 路由名，可为空（未配置路由的模型不可申请授权）。 */
  route_name: string | null
  enabled: number
  sort_order: number
  created_at: string
  updated_at: string
}

/** 语义别名：模型目录条目，等价于 ModelRow（供服务层按业务语义引用）。 */
export type ModelCatalogEntry = ModelRow

export interface NewModel {
  model_key: string
  display_name: string
  /** 关联的 Higress 路由名（可选）：未传时以 null 落库。 */
  route_name?: string | null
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

  /** 只返回已配置路由（route_name IS NOT NULL）的模型 —— 即用户可申请授权的有效模型。 */
  listWithRoutes(): ModelCatalogEntry[] {
    return this.db
      .prepare(`SELECT * FROM model_catalog WHERE route_name IS NOT NULL ORDER BY sort_order ASC, id ASC`)
      .all() as ModelCatalogEntry[]
  }

  /** 按 model_key 查单行；不存在 → undefined（POST upsert 沿用旧 enabled/sort_order 用，I8）。 */
  getByKey(modelKey: string): ModelRow | undefined {
    return this.db.prepare(`SELECT * FROM model_catalog WHERE model_key=?`).get(modelKey) as ModelRow | undefined
  }

  /** 按主键 id 查单行；不存在 → undefined（申请明细/当前权限按 model_id 引用模型时用）。 */
  getById(id: number): ModelRow | undefined {
    return this.db.prepare(`SELECT * FROM model_catalog WHERE id=?`).get(id) as ModelRow | undefined
  }

  /** 按路由名查启用中的模型；不存在 → undefined。禁用模型保留路由绑定但不占用路由，故不过滤 enabled=0 的行。 */
  getByRouteName(routeName: string): ModelRow | undefined {
    return this.db
      .prepare(`SELECT * FROM model_catalog WHERE route_name=? AND enabled=1`)
      .get(routeName) as ModelRow | undefined
  }

  upsert(m: NewModel, nowIso: string): void {
    this.db
      .prepare(
        `INSERT INTO model_catalog (model_key, display_name, route_name, enabled, sort_order, created_at, updated_at)
         VALUES (@model_key,@display_name,@route_name,@enabled,@sort_order,@now,@now)
         ON CONFLICT(model_key) DO UPDATE SET
           display_name=excluded.display_name,
           route_name=excluded.route_name,
           enabled=excluded.enabled,
           sort_order=excluded.sort_order,
           updated_at=excluded.updated_at`,
      )
      // route_name 为可选：未传时以 null 落库（better-sqlite3 命名参数缺键会报错，故显式归一）。
      .run({ ...m, route_name: m.route_name ?? null, now: nowIso })
  }

  setEnabled(id: number, enabled: number, nowIso: string): void {
    this.db
      .prepare(`UPDATE model_catalog SET enabled=?, updated_at=? WHERE id=?`)
      .run(enabled, nowIso, id)
  }
}
