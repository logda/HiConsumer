import type { DB } from './index'

export interface AuditRow {
  id: number
  actor: string
  action: string
  target_type: string
  target_id: number | null
  detail: unknown
  created_at: string
}

export interface NewAudit {
  actor: string
  action: string
  target_type: string
  target_id: number | null
  detail?: unknown
  created_at: string
}

interface RawAudit extends Omit<AuditRow, 'detail'> {
  detail: string | null
}

function hydrate(r: RawAudit): AuditRow {
  return { ...r, detail: r.detail ? JSON.parse(r.detail) : null }
}

export class AuditRepo {
  constructor(private db: DB) {}

  log(e: NewAudit): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (actor, action, target_type, target_id, detail, created_at)
         VALUES (@actor,@action,@target_type,@target_id,@detail,@created_at)`,
      )
      .run({
        actor: e.actor,
        action: e.action,
        target_type: e.target_type,
        target_id: e.target_id,
        detail: e.detail === undefined ? null : JSON.stringify(e.detail),
        created_at: e.created_at,
      })
  }

  listFor(targetType: string, targetId: number): AuditRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs WHERE target_type=? AND target_id=? ORDER BY id ASC`)
      .all(targetType, targetId) as RawAudit[]
    return rows.map(hydrate)
  }
}
