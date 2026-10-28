import type { GrantRepo, GrantRow, GrantStatus } from '../db/grants.repo'
import type { ConsumersRepo, ConsumerRow, ConsumerStatus, SyncState } from '../db/consumers.repo'
import type { SystemsRepo, SystemRow, SystemStatus } from '../db/systems.repo'
import type { ModelCatalogRepo } from '../db/modelCatalog.repo'
import type { AuditRepo } from '../db/audit.repo'

/**
 * 统一授权同步服务所需的 Console 能力（端口隔离，便于测试注入 stub）。
 * 消费者实体的建/删 + 路由 authConfig 允许名单的增删；HigressConsoleClient 侧已保证
 * 名单 read-merge-write 幂等且同 routeName 串行，服务层可安全重试。
 */
export interface SyncConsolePort {
  createConsumer(p: { name: string; credential: string }): Promise<void>
  deleteConsumer(name: string): Promise<void>
  getConsumer(name: string): Promise<unknown | undefined>
  addToRouteAllow(routeName: string, consumerName: string): Promise<void>
  removeFromRouteAllow(routeName: string, consumerName: string): Promise<void>
}

export interface RouteGrantServiceDeps {
  grants: GrantRepo
  consumers: ConsumersRepo
  systems: SystemsRepo
  modelCatalog: ModelCatalogRepo
  console: SyncConsolePort
  audit: AuditRepo
  clock: () => string
}

/** 一轮统一同步的处理统计。 */
export interface SyncResult {
  consumersProvisioned: number
  consumersRevoked: number
  grantsAdded: number
  grantsRemoved: number
  failed: number
}

/**
 * 单条权限的期望态判定结果：
 *  - present —— 应在网关名单中（active + 未到期 + 消费者已开通同步 + 系统启用）；
 *  - absent  —— 应从网关名单移除（已撤销/已到期/系统停用/消费者撤销）；
 *  - defer   —— 暂不处理（消费者身份尚未开通同步），留待下轮，避免误移除或先于身份加名单。
 */
export type GrantPresence = 'present' | 'absent' | 'defer'

/**
 * 期望态判定的纯函数（同步服务与一致性巡检共用，保证二者对"该不该在名单里"口径一致）。
 * 判定不只看权限 status：须同时校验到期时刻、系统启用与消费者开通同步态（方案§5）。
 */
export function grantPresence(
  grant: { status: GrantStatus; expires_at: string | null },
  consumer: { status: ConsumerStatus; sync_state: SyncState } | undefined,
  system: { status: SystemStatus } | undefined,
  now: string,
): GrantPresence {
  if (grant.status !== 'active') return 'absent'
  if (grant.expires_at !== null && grant.expires_at <= now) return 'absent'
  if (!system || system.status !== 'active') return 'absent'
  if (!consumer) return 'absent'
  if (consumer.status === 'revoked') return 'absent'
  if (consumer.status === 'reserved') return 'defer'
  // consumer.status === 'active'
  return consumer.sync_state === 'synced' ? 'present' : 'defer'
}

const EMPTY: SyncResult = {
  consumersProvisioned: 0,
  consumersRevoked: 0,
  grantsAdded: 0,
  grantsRemoved: 0,
  failed: 0,
}

function errMsg(err: unknown): string {
  return String((err as Error)?.message ?? err)
}

/**
 * 统一授权同步服务（方案§5 的 RouteGrantService 重构）：按数据库中的"最新期望状态"执行网关准入，
 * 自身不决定权限。所有批准后触发、手动重试、到期扫描、启动补偿都调用本服务，不再各自增删名单。
 *
 * 待办来源是持久化在消费者/权限行上的版本号与同步标志（desired_version/version vs synced_version）：
 *  - 阶段一：开通/撤销网关消费者实体（active→createConsumer；revoked→移除其全部路由准入 + deleteConsumer）；
 *  - 阶段二：按期望态增删各权限对应路由的准入名单（present→add；absent→remove；defer→跳过留待下轮）。
 *
 * 并发与一致性：
 *  - processAll 以 Promise 链互斥串行（单副本按序同步），避免两轮同步交错；
 *  - 每个网关写前后重读版本号，仅在版本未变时 markSynced（CAS），防止同步途中被续期/停用造成的丢失更新；
 *  - 网络请求绝不放在 DB 事务内；单项失败落 failed 由下轮补偿，不中断整批。
 */
export class RouteGrantService {
  /** 串行互斥：value = 当前队尾的同步 Promise。空闲时为 null。 */
  private running: Promise<SyncResult> | null = null

  constructor(private deps: RouteGrantServiceDeps) {}

  /** SyncTriggerPort 实现：审批/停用/恢复提交后 best-effort 触发一轮同步（调用方负责吞错）。 */
  async trigger(actor: string): Promise<void> {
    await this.processAll(actor)
  }

  /**
   * 排空当前全部待办（消费者 + 权限）。多次并发调用被串行化：后到者等待前一轮完成后再跑一轮，
   * 因而不会丢失"在前一轮进行中新产生的待办"。任何未捕获异常向上抛（调用方 best-effort 处理）。
   */
  processAll(actor = 'system-sync'): Promise<SyncResult> {
    const prev = this.running ?? Promise.resolve(EMPTY)
    const mine = prev.catch(() => EMPTY).then(() => this.runOnce(actor))
    this.running = mine
    // 队尾清理：仅当自己仍是最后一条时置空；后到者已把 running 指向自己，不受影响。
    void mine.catch(() => undefined).then(() => {
      if (this.running === mine) this.running = null
    })
    return mine
  }

  /** 实际的一轮排空（不做串行包装）。 */
  private async runOnce(actor: string): Promise<SyncResult> {
    const result: SyncResult = { ...EMPTY }
    const now = this.deps.clock()
    await this.syncConsumers(actor, now, result)
    await this.syncGrants(actor, now, result)
    return result
  }

  /** 阶段一：开通/撤销网关消费者实体；开通成功后回流其"已同步但仍有效"的权限（系统恢复场景）。 */
  private async syncConsumers(actor: string, now: string, result: SyncResult): Promise<void> {
    const { consumers, console, audit } = this.deps
    for (const c of consumers.listPendingSync()) {
      // 外部接入消费者只读：永不产生同步待办，此处为兜底防御（spec §5）——即使被人为置于
      // pending/failed 待同步态，也绝不为它开通/撤销网关身份或增删路由准入。
      if (c.origin === 'external') continue
      const desiredVersion = c.desired_version
      try {
        if (c.status === 'revoked') {
          // 先清其全部受管路由准入，再删网关消费者实体（顺序关键：避免删了实体但名单残留）。
          for (const route of this.routesOfConsumer(c.id)) {
            await console.removeFromRouteAllow(route, c.consumer_name)
          }
          await console.deleteConsumer(c.consumer_name) // 404 已被客户端吞成成功
          this.markConsumerSyncedIfUnchanged(c.id, desiredVersion, now)
          result.consumersRevoked++
        } else if (c.status === 'active' && c.credential) {
          // 幂等 upsert 且用已保存的 Key —— 绝不重新生成/轮换（方案§5：超时/重启/重试复用同一 Key）。
          await console.createConsumer({ name: c.consumer_name, credential: c.credential })
          const synced = this.markConsumerSyncedIfUnchanged(c.id, desiredVersion, now)
          result.consumersProvisioned++
          if (synced) await this.reconcileSyncedGrants(c.id, now)
        } else {
          // reserved 不会进入待办（desired==synced==0）；active 无 credential 属异常，清待办避免空转。
          this.markConsumerSyncedIfUnchanged(c.id, desiredVersion, now)
        }
      } catch (err) {
        consumers.markSyncFailed(c.id, errMsg(err))
        result.failed++
        audit.log({
          actor,
          action: 'sync_failed',
          target_type: 'consumer',
          target_id: c.id,
          detail: { phase: 'consumer', consumerName: c.consumer_name, error: errMsg(err) },
          created_at: now,
        })
      }
    }
  }

  /** 阶段二：按期望态增删各待办权限对应路由的准入名单。 */
  private async syncGrants(actor: string, now: string, result: SyncResult): Promise<void> {
    const { grants, consumers, systems, modelCatalog, console, audit } = this.deps
    for (const row of grants.listPendingSync()) {
      // 重读最新状态：等待期间可能已被续期/撤销/到期（方案§5"等待锁后重新读状态"）。
      const g = grants.getById(row.id)
      if (!g) continue
      const consumer = consumers.getById(g.consumer_id)
      const system = consumer ? systems.getById(consumer.system_id) : undefined
      const model = modelCatalog.getById(g.model_id)
      if (!model || !model.route_name) {
        // 权限指向的模型未绑定路由：无法同步，落 failed 待人工介入（正常流程不会到达，submit 已校验）。
        grants.markSyncFailed(g.id, 'model_route_missing')
        result.failed++
        continue
      }
      const presence = grantPresence(g, consumer, system, now)
      if (presence === 'defer') continue // 身份未就绪：保持 pending，下轮重试

      const beforeVersion = g.version
      try {
        if (presence === 'present') {
          await console.addToRouteAllow(model.route_name, consumer!.consumer_name)
          result.grantsAdded++
        } else {
          await console.removeFromRouteAllow(model.route_name, consumer?.consumer_name ?? '')
          result.grantsRemoved++
        }
        // CAS：仅在版本未变时标记同步成功；变了说明期间有新期望态，留待下轮重新执行。
        const after = grants.getById(g.id)
        if (after && after.version === beforeVersion) grants.markSynced(g.id, now)
      } catch (err) {
        grants.markSyncFailed(g.id, errMsg(err))
        result.failed++
        audit.log({
          actor,
          action: 'sync_failed',
          target_type: 'grant',
          target_id: g.id,
          detail: { phase: 'grant', routeName: model.route_name, error: errMsg(err) },
          created_at: now,
        })
      }
    }
  }

  /**
   * 系统恢复/首次开通后回流"已同步但仍有效"的权限：这些权限行未产生新待办（版本未变），
   * 但网关消费者曾被删除，名单需重建。仅处理已同步的 active 未到期权限；待办权限交阶段二。
   */
  private async reconcileSyncedGrants(consumerId: number, now: string): Promise<void> {
    const { grants, consumers, systems, modelCatalog, console } = this.deps
    const consumer = consumers.getById(consumerId)
    if (!consumer) return
    const system = systems.getById(consumer.system_id)
    for (const g of grants.listByConsumer(consumerId)) {
      if (g.sync_state !== 'synced') continue // 待办权限由阶段二处理，避免重复调网关
      const model = modelCatalog.getById(g.model_id)
      if (!model?.route_name) continue
      if (grantPresence(g, consumer, system, now) !== 'present') continue
      await console.addToRouteAllow(model.route_name, consumer.consumer_name)
    }
  }

  /** 某消费者全部权限对应模型的路由名（去重、忽略未绑定路由）。 */
  private routesOfConsumer(consumerId: number): string[] {
    const { grants, modelCatalog } = this.deps
    const routes = new Set<string>()
    for (const g of grants.listByConsumer(consumerId)) {
      const m = modelCatalog.getById(g.model_id)
      if (m?.route_name) routes.add(m.route_name)
    }
    return [...routes]
  }

  /** 版本 CAS 标记消费者同步成功；期间期望态又变（desired_version 变化）则不标记，返回是否已标记。 */
  private markConsumerSyncedIfUnchanged(id: number, desiredVersion: number, now: string): boolean {
    const after = this.deps.consumers.getById(id)
    if (after && after.desired_version === desiredVersion) {
      this.deps.consumers.markSynced(id, now)
      return true
    }
    return false
  }
}

// 保留类型再导出，便于下游（reaper/一致性巡检/API）统一从此处引用。
export type { GrantRow, ConsumerRow, SystemRow }
