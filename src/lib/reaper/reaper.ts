import cron, { type ScheduledTask } from 'node-cron'
import type { GrantRepo } from '../db/grants.repo'
import type { SyncResult } from '../services/routeGrantService'

/** Reaper 仅需统一同步服务的排空能力，用端口隔离便于测试注入 stub。 */
export interface ReaperSyncService {
  /** 排空全部待办（含刚过期权限的网关移除与失败重试）。 */
  processAll(actor: string): Promise<SyncResult>
}

export interface ReaperDeps {
  grants: GrantRepo
  sync: ReaperSyncService
  clock: () => string
}

const ACTOR = 'system-reaper'

/**
 * 到期回收器：周期扫描 active 且已到期的权限，逐条置 expired（期望态变更 → 待同步移除），
 * 随后调用统一同步服务排空待办（网关移除 + 失败补偿）。
 * 单副本内嵌运行；in-flight 锁保证同一时刻只有一轮扫描（防重入 / 防并发重复处理）。
 */
export class Reaper {
  private inFlight = false
  private task: ScheduledTask | null = null

  constructor(private deps: ReaperDeps) {}

  /**
   * 扫描并失效到期权限，返回本轮新过期条数。
   * - 锁必须同步获取（在任何 await 之前），并发调用直接返回 0；
   * - 过期前重读该行，避免把等待期间已被续期/撤销的权限误判为到期（方案§5"等待锁后重新读状态"）；
   * - 排空待办失败被隔离，不影响过期计数，下轮重试；
   * - 扫描层异常（clock/DB 读）隔离为 0，绝不冒泡 rejection（cron 回调丢弃 promise 会崩溃单副本进程）。
   */
  async scanAndExpire(): Promise<number> {
    if (this.inFlight) return 0
    this.inFlight = true
    try {
      const now = this.deps.clock()
      const due = this.deps.grants.listActiveExpiring(now)
      let count = 0
      for (const g of due) {
        // 重读最新状态：仅当仍为 active 且确已到期才过期，防止续期与到期扫描并发时错误回收。
        const fresh = this.deps.grants.getById(g.id)
        if (!fresh || fresh.status !== 'active' || fresh.expires_at === null || fresh.expires_at > now) continue
        this.deps.grants.expire(fresh.consumer_id, fresh.model_id, now)
        count++
      }
      // 排空待办（网关移除到期权限 + 补偿失败同步）；独立 try/catch，失败不影响过期计数。
      try {
        await this.deps.sync.processAll(ACTOR)
      } catch (err) {
        console.error('[reaper] sync drain failed', err)
      }
      return count
    } catch (err) {
      console.error('[reaper] scan failed', err)
      return 0
    } finally {
      this.inFlight = false
    }
  }

  /** 以固定间隔（分钟）启动 cron 调度。重复调用会先停掉上一个任务。 */
  start(intervalMin: number): void {
    // 防御性 guard：cron `*\/N` 要求 N∈[1,59]；越界会让 node-cron 抛错或静默不调度，启动即 fail-fast。
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 59) {
      throw new Error(`Reaper interval must be an integer in [1,59], got: ${intervalMin}`)
    }
    this.stop()
    const pattern = `*/${intervalMin} * * * *`
    this.task = cron.schedule(pattern, () => {
      // 兜底 catch：scanAndExpire 已内部隔离，此处防御任何意外 rejection
      void this.scanAndExpire().catch((err) => console.error('[reaper] unexpected scan error', err))
    })
  }

  /** 停止调度（若有）。 */
  stop(): void {
    if (this.task) {
      this.task.stop()
      this.task = null
    }
  }
}
