import type { DB } from './index'
import type { SyncState } from './consumers.repo'

/**
 * 当前模型权限状态机（每个 consumer+model 只有一行）：
 *   active  —— 有效（expires_at NULL=长期，否则到点由 Reaper 置 expired）；
 *   revoked —— 已撤销（管理员/申请撤销，触发网关移除）；
 *   expired —— 已到期（到期扫描触发移除）。
 * 判定是否可访问时还须同时检查系统启用及当前时刻，不能只看 status。
 */
export type GrantStatus = 'active' | 'revoked' | 'expired'

export interface GrantRow {
  id: number
  consumer_id: number
  model_id: number
  status: GrantStatus
  expires_at: string | null
  version: number
  synced_version: number
  sync_state: SyncState
  last_sync_error: string | null
  last_synced_at: string | null
  last_item_id: number | null
  granted_at: string | null
  revoked_at: string | null
  expired_at: string | null
}

/** 巡检用视图：当前权限行 + 其模型的 model_key 与 route_name（route_name 由目录派生，不冗余存）。 */
export interface GrantWithRoute extends GrantRow {
  model_key: string
  route_name: string | null
}

export class GrantRepo {
  constructor(private db: DB) {}

  /**
   * 置为有效权限（新增或续期共用）：
   *   - 无行 → 新建 version=1、sync pending；
   *   - 有行 → status=active、更新 expires_at、version+1、sync pending、last_item_id。
   * UNIQUE(consumer_id, model_id) 保证每个关系只有一行；调用方须在事务内使用。
   */
  upsertActive(
    consumerId: number,
    modelId: number,
    opts: { expires_at: string | null; item_id: number | null; nowIso: string },
  ): GrantRow {
    this.db
      .prepare(
        `INSERT INTO consumer_model_grants
           (consumer_id, model_id, status, expires_at, version, sync_state, last_item_id, granted_at)
         VALUES (@consumer_id,@model_id,'active',@expires_at,1,'pending',@item_id,@nowIso)
         ON CONFLICT(consumer_id, model_id) DO UPDATE SET
           status='active',
           expires_at=excluded.expires_at,
           version=version+1,
           sync_state='pending',
           last_sync_error=NULL,
           last_item_id=excluded.last_item_id,
           granted_at=COALESCE(consumer_model_grants.granted_at, excluded.granted_at),
           revoked_at=NULL,
           expired_at=NULL`,
      )
      .run({
        consumer_id: consumerId,
        model_id: modelId,
        expires_at: opts.expires_at,
        item_id: opts.item_id,
        nowIso: opts.nowIso,
      })
    return this.getByConsumerAndModel(consumerId, modelId)!
  }

  getByConsumerAndModel(consumerId: number, modelId: number): GrantRow | undefined {
    return this.db
      .prepare(`SELECT * FROM consumer_model_grants WHERE consumer_id=? AND model_id=?`)
      .get(consumerId, modelId) as GrantRow | undefined
  }

  getById(id: number): GrantRow | undefined {
    return this.db.prepare(`SELECT * FROM consumer_model_grants WHERE id=?`).get(id) as
      | GrantRow
      | undefined
  }

  listByConsumer(consumerId: number): GrantRow[] {
    return this.db
      .prepare(`SELECT * FROM consumer_model_grants WHERE consumer_id=? ORDER BY model_id ASC`)
      .all(consumerId) as GrantRow[]
  }

  /** 某消费者当前有效权限对应的 model_key（按目录排序），供用户端 CURL 示例列出可用模型。 */
  listActiveModelKeys(consumerId: number): string[] {
    return (
      this.db
        .prepare(
          `SELECT m.model_key FROM consumer_model_grants g
           JOIN model_catalog m ON m.id = g.model_id
           WHERE g.consumer_id=? AND g.status='active'
           ORDER BY m.sort_order ASC, m.id ASC`,
        )
        .all(consumerId) as { model_key: string }[]
    ).map((r) => r.model_key)
  }

  /** 撤销：status=revoked、version+1、sync pending（触发网关移除）；仅调用方保证前置为可撤销态。 */
  revoke(consumerId: number, modelId: number, opts: { item_id: number | null; nowIso: string }): GrantRow {
    this.db
      .prepare(
        `UPDATE consumer_model_grants
         SET status='revoked', version=version+1, sync_state='pending', last_sync_error=NULL,
             last_item_id=@item_id, revoked_at=@nowIso
         WHERE consumer_id=@consumer_id AND model_id=@model_id`,
      )
      .run({ consumer_id: consumerId, model_id: modelId, item_id: opts.item_id, nowIso: opts.nowIso })
    return this.getByConsumerAndModel(consumerId, modelId)!
  }

  /** 到期：status=expired、version+1、sync pending（触发网关移除）。 */
  expire(consumerId: number, modelId: number, nowIso: string): GrantRow {
    this.db
      .prepare(
        `UPDATE consumer_model_grants
         SET status='expired', version=version+1, sync_state='pending', last_sync_error=NULL,
             expired_at=@nowIso
         WHERE consumer_id=@consumer_id AND model_id=@model_id`,
      )
      .run({ consumer_id: consumerId, model_id: modelId, nowIso })
    return this.getByConsumerAndModel(consumerId, modelId)!
  }

  /** 到期扫描：active 且 expires_at 非空并已到期。 */
  listActiveExpiring(before: string): GrantRow[] {
    return this.db
      .prepare(
        `SELECT * FROM consumer_model_grants
         WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= ?
         ORDER BY expires_at ASC, id ASC`,
      )
      .all(before) as GrantRow[]
  }

  /** 待同步（期望版本 != 已同步版本，或失败待重试）的权限行，供后台补偿与周期扫描。 */
  listPendingSync(): GrantRow[] {
    return this.db
      .prepare(
        `SELECT * FROM consumer_model_grants
         WHERE version <> synced_version OR sync_state='failed'
         ORDER BY id ASC`,
      )
      .all() as GrantRow[]
  }

  /**
   * 巡检视图：全部权限行 JOIN 模型目录取 route_name。
   * 巡检据此对每条受管路由计算期望准入集合（active 且未到期）。
   */
  listAllWithRoute(): GrantWithRoute[] {
    return this.db
      .prepare(
        `SELECT g.*, m.model_key, m.route_name
         FROM consumer_model_grants g
         JOIN model_catalog m ON m.id = g.model_id
         ORDER BY m.route_name ASC, g.id ASC`,
      )
      .all() as GrantWithRoute[]
  }

  /** 标记同步成功：synced_version 追平 version。仅当版本匹配时由同步服务调用。 */
  markSynced(id: number, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE consumer_model_grants
         SET sync_state='synced', synced_version=version, last_sync_error=NULL, last_synced_at=?
         WHERE id=?`,
      )
      .run(nowIso, id)
  }

  markSyncFailed(id: number, error: string): void {
    this.db
      .prepare(`UPDATE consumer_model_grants SET sync_state='failed', last_sync_error=? WHERE id=?`)
      .run(error, id)
  }
}

/** 复数命名别名：与其它 Repo 复数风格一致，二者等价。 */
export { GrantRepo as GrantsRepo }
