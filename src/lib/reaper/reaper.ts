import cron, { type ScheduledTask } from 'node-cron'
import type { ConsumersRepo, ConsumerRow } from '../db/consumers.repo'

/** Reaper 仅需 ConsumerService 的到期失效能力，用端口隔离便于测试注入 stub。 */
export interface ReaperConsumerService {
  expire(consumer: ConsumerRow, actor: string): Promise<void>
}

export interface ReaperDeps {
  consumers: ConsumersRepo
  consumerService: ReaperConsumerService
  clock: () => string
}

const ACTOR = 'system-reaper'

/**
 * 到期回收器：周期扫描 active 的短期已到期 consumer，逐条调 consumerService.expire 删除网关凭证。
 * 单副本内嵌运行；in-flight 锁保证同一时刻只有一轮扫描（防重入/防并发重复删除）。
 */
export class Reaper {
  private inFlight = false
  private task: ScheduledTask | null = null

  constructor(private deps: ReaperDeps) {}

  /**
   * 扫描并失效到期 consumer，返回成功失效数。
   * - 锁必须同步获取（在任何 await 之前），并发调用直接返回 0；
   * - 单条 expire 失败被 catch 后继续，不中断整批（该条保持 active，下轮重试）。
   */
  async scanAndExpire(): Promise<number> {
    if (this.inFlight) return 0
    this.inFlight = true
    try {
      const now = this.deps.clock()
      const due = this.deps.consumers.listActiveShortExpired(now)
      let count = 0
      for (const c of due) {
        try {
          await this.deps.consumerService.expire(c, ACTOR)
          count++
        } catch {
          // 单条失败继续；错误已在 ConsumerService.expire 内审计 sync_failed，该条保持 active 下轮重试
        }
      }
      return count
    } catch (err) {
      // 扫描层失败（clock/DB 读，如 SQLITE_BUSY/IO 异常）：隔离并返回 0，下轮重试。
      // 绝不让 rejection 冒泡——cron 回调丢弃 promise 时会触发 unhandledRejection 使单副本进程崩溃。
      console.error('[reaper] scan failed', err)
      return 0
    } finally {
      this.inFlight = false
    }
  }

  /** 以固定间隔（分钟）启动 cron 调度。重复调用会先停掉上一个任务。 */
  start(intervalMin: number): void {
    // 防御性 guard（I1）：与 config.parseScanInterval 同款约束。cron `*\/N` 要求 N∈[1,59]；
    // 越界会让 node-cron 抛错或静默不调度，此处在启动即 fail-fast，而非让自动失效静默死亡。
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
