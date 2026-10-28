import type { DB } from './index'

/**
 * 消费者状态：
 *   reserved —— 首次申请预留的本地身份，尚未开通网关凭证（credential NULL）；
 *   active   —— 已开通，网关身份可用；
 *   revoked  —— 系统停用后撤销网关身份（本地行保留，恢复时可复用）。
 */
export type ConsumerStatus = 'reserved' | 'active' | 'revoked'

/** 网关开通同步态：pending 待同步 / synced 已同步 / failed 失败可重试。 */
export type SyncState = 'pending' | 'synced' | 'failed'

/** 消费者来源：platform 平台创建（Key 由平台生成）/ external 外部接入（凭证在外部，只读）。 */
export type ConsumerOrigin = 'platform' | 'external'

export interface ConsumerRow {
  id: number
  system_id: number
  consumer_name: string
  credential_mask: string | null
  /**
   * 明文凭证（开通前为 null）。按用户明确决策明文持久化，仅供管理员在详情页按需揭示
   * （getCredentialById）。列表接口（listAll）显式排除此列，申请人/公开路径一律不透出。
   */
  credential: string | null
  status: ConsumerStatus
  origin: ConsumerOrigin
  issued_at: string | null
  desired_version: number
  synced_version: number
  sync_state: SyncState
  last_sync_error: string | null
  last_synced_at: string | null
  created_at: string
}

/** listAll 的投影行：等价 ConsumerRow 但绝不含 credential 明文。 */
export type ConsumerListRow = Omit<ConsumerRow, 'credential'>

export interface NewConsumer {
  system_id: number
  consumer_name: string
  status?: ConsumerStatus
  origin?: ConsumerOrigin
  created_at: string
}

export class ConsumersRepo {
  constructor(private db: DB) {}

  /** 预留本地身份：credential/mask 为 NULL，sync_state=pending，desired_version=0。 */
  reserve(c: NewConsumer): number {
    const info = this.db
      .prepare(
        `INSERT INTO consumers (system_id, consumer_name, status, origin, created_at)
         VALUES (@system_id,@consumer_name,@status,@origin,@created_at)`,
      )
      .run({
        system_id: c.system_id,
        consumer_name: c.consumer_name,
        status: c.status ?? 'reserved',
        origin: c.origin ?? 'platform',
        created_at: c.created_at,
      })
    return Number(info.lastInsertRowid)
  }

  getById(id: number): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE id=?`).get(id) as ConsumerRow | undefined
  }

  getBySystemId(systemId: number): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE system_id=?`).get(systemId) as
      | ConsumerRow
      | undefined
  }

  getByConsumerName(name: string): ConsumerRow | undefined {
    return this.db.prepare(`SELECT * FROM consumers WHERE consumer_name=?`).get(name) as
      | ConsumerRow
      | undefined
  }

  listAll(): ConsumerListRow[] {
    // 显式投影列，排除 credential 明文：管理员列表/总览只透出掩码等字段，明文永不随列表泄露。
    return this.db
      .prepare(
        `SELECT id, system_id, consumer_name, credential_mask, status, origin, issued_at,
                desired_version, synced_version, sync_state, last_sync_error, last_synced_at, created_at
         FROM consumers ORDER BY id ASC`,
      )
      .all() as ConsumerListRow[]
  }

  /**
   * 首次开通：写入凭证、掩码、issued_at，置 active，并将期望版本自增为待同步。
   * 仅当当前为 reserved 时调用（服务层保证）；Key 只在首次批准事务中生成一次。
   */
  activate(
    id: number,
    opts: { credential: string; credential_mask: string; issued_at: string },
  ): void {
    this.db
      .prepare(
        `UPDATE consumers
         SET credential=@credential, credential_mask=@credential_mask, issued_at=@issued_at,
             status='active', desired_version=desired_version+1, sync_state='pending'
         WHERE id=@id`,
      )
      .run({ id, ...opts })
    }

  /** 撤销网关身份（系统停用）：置 revoked 并标记待同步（期望态为“网关不存在该消费者”）。 */
  markRevoked(id: number): void {
    this.db
      .prepare(
        `UPDATE consumers SET status='revoked', desired_version=desired_version+1, sync_state='pending'
         WHERE id=?`,
      )
      .run(id)
  }

  /** 系统恢复：revoked → active，复用原 Key，标记待同步（重新开通网关身份）。 */
  reactivate(id: number): void {
    this.db
      .prepare(
        `UPDATE consumers SET status='active', desired_version=desired_version+1, sync_state='pending'
         WHERE id=?`,
      )
      .run(id)
  }

  /** 标记网关开通同步结果：成功时把 synced_version 追平 desired_version。 */
  markSynced(id: number, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE consumers SET sync_state='synced', synced_version=desired_version,
                last_sync_error=NULL, last_synced_at=? WHERE id=?`,
      )
      .run(nowIso, id)
  }

  markSyncFailed(id: number, error: string): void {
    this.db
      .prepare(`UPDATE consumers SET sync_state='failed', last_sync_error=? WHERE id=?`)
      .run(error, id)
  }

  /** 待同步（期望版本 > 已同步版本）的消费者，供后台补偿/周期扫描。 */
  listPendingSync(): ConsumerRow[] {
    return this.db
      .prepare(
        `SELECT * FROM consumers WHERE desired_version <> synced_version OR sync_state='failed'
         ORDER BY id ASC`,
      )
      .all() as ConsumerRow[]
  }

  /**
   * 详情页按需揭示：仅取单个 consumer 的明文与名称。
   * 不存在 → null；未开通（reserved）明文为 null → 前端据此提示尚未开通。
   */
  getCredentialById(id: number): { consumerName: string; credential: string | null } | null {
    const row = this.db
      .prepare(`SELECT consumer_name, credential FROM consumers WHERE id=?`)
      .get(id) as { consumer_name: string; credential: string | null } | undefined
    if (!row) return null
    return { consumerName: row.consumer_name, credential: row.credential }
  }
}
