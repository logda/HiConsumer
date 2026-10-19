import type { DB } from './index'

/** 审批前后的权限快照（管理员可见，公开路径不展示）。 */
export interface GrantSnapshot {
  status: 'active' | 'revoked' | 'expired' | null
  expires_at: string | null
  version: number | null
}

export interface ApplicationItemRow {
  id: number
  application_id: number
  model_id: number
  requested_expires_at: string | null
  before_snapshot: GrantSnapshot | null
  after_snapshot: GrantSnapshot | null
  grant_version: number | null
}

export interface NewApplicationItem {
  application_id: number
  model_id: number
  requested_expires_at: string | null
}

interface RawItem extends Omit<ApplicationItemRow, 'before_snapshot' | 'after_snapshot'> {
  before_snapshot: string | null
  after_snapshot: string | null
}

function hydrate(r: RawItem): ApplicationItemRow {
  return {
    ...r,
    before_snapshot: r.before_snapshot ? (JSON.parse(r.before_snapshot) as GrantSnapshot) : null,
    after_snapshot: r.after_snapshot ? (JSON.parse(r.after_snapshot) as GrantSnapshot) : null,
  }
}

export class ApplicationItemsRepo {
  constructor(private db: DB) {}

  /** 批量插入（单事务）：UNIQUE(application_id, model_id) 拒绝同单重复模型。返回自增 id 数组。 */
  bulkInsert(items: NewApplicationItem[]): number[] {
    const insert = this.db.prepare(
      `INSERT INTO application_items (application_id, model_id, requested_expires_at)
       VALUES (@application_id,@model_id,@requested_expires_at)`,
    )
    const tx = this.db.transaction((rows: NewApplicationItem[]): number[] => {
      const ids: number[] = []
      for (const it of rows) ids.push(Number(insert.run(it).lastInsertRowid))
      return ids
    })
    return tx(items)
  }

  listByApplication(applicationId: number): ApplicationItemRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM application_items WHERE application_id=? ORDER BY id ASC`)
      .all(applicationId) as RawItem[]
    return rows.map(hydrate)
  }

  getById(id: number): ApplicationItemRow | undefined {
    const r = this.db.prepare(`SELECT * FROM application_items WHERE id=?`).get(id) as
      | RawItem
      | undefined
    return r ? hydrate(r) : undefined
  }

  /** 审批执行后回写前后快照与权限版本。 */
  recordDecision(
    id: number,
    patch: { before: GrantSnapshot | null; after: GrantSnapshot | null; grant_version: number | null },
  ): void {
    this.db
      .prepare(
        `UPDATE application_items
         SET before_snapshot=@before, after_snapshot=@after, grant_version=@grant_version
         WHERE id=@id`,
      )
      .run({
        id,
        before: patch.before === null ? null : JSON.stringify(patch.before),
        after: patch.after === null ? null : JSON.stringify(patch.after),
        grant_version: patch.grant_version,
      })
  }
}
