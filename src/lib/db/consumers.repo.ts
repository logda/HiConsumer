import type { DB } from './index'
import type { ValidityType } from './applications.repo'

export type ConsumerStatus = 'active' | 'expired' | 'revoked'

export interface ConsumerRow {
  id: number
  application_id: number
  consumer_name: string
  credential_mask: string
  validity_type: ValidityType
  status: ConsumerStatus
  issued_at: string
  expires_at: string | null
  revoked_at: string | null
  higress_synced: number
}

export interface NewConsumer {
  application_id: number
  consumer_name: string
  credential_mask: string
  validity_type: ValidityType
  status: ConsumerStatus
  issued_at: string
  expires_at: string | null
  higress_synced: number
}

export class ConsumersRepo {
  constructor(private db: DB) {}

  insert(c: NewConsumer): number {
    const info = this.db
      .prepare(
        `INSERT INTO consumers
         (application_id, consumer_name, credential_mask, validity_type, status, issued_at, expires_at, higress_synced)
         VALUES (@application_id,@consumer_name,@credential_mask,@validity_type,@status,@issued_at,@expires_at,@higress_synced)`,
      )
      .run(c)
    return Number(info.lastInsertRowid)
  }

  getById(id: number): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE id=?`).get(id) as ConsumerRow | undefined
  }

  getByApplicationId(appId: number): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE application_id=?`).get(appId) as
      | ConsumerRow
      | undefined
  }

  getByConsumerName(name: string): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE consumer_name=?`).get(name) as
      | ConsumerRow
      | undefined
  }

  /** Reaper 扫描：仅命中 active 的短期且已到期（长期 expires_at IS NULL 天然排除）。 */
  listActiveShortExpired(nowIso: string): ConsumerRow[] {
    return this.db
      .prepare(
        `SELECT * FROM consumers
         WHERE status='active' AND validity_type='short'
           AND expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY expires_at ASC, id ASC`,
      )
      .all(nowIso) as ConsumerRow[]
  }

  setStatus(id: number, status: 'expired' | 'revoked', revokedAt: string): void {
    this.db
      .prepare(`UPDATE consumers SET status=?, revoked_at=? WHERE id=?`)
      .run(status, revokedAt, id)
  }

  updateExpiresAt(id: number, expiresAt: string | null): void {
    this.db.prepare(`UPDATE consumers SET expires_at=? WHERE id=?`).run(expiresAt, id)
  }

  listAll(): ConsumerRow[] {
    return this.db.prepare(`SELECT * FROM consumers ORDER BY id ASC`).all() as ConsumerRow[]
  }
}
