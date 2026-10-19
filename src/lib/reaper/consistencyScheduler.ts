import cron, { type ScheduledTask } from 'node-cron'
import type { ConsistencyCheckResult } from '../services/consistencyChecker'

/**
 * 调度器仅需 ConsistencyChecker 的 check() 能力，用端口隔离便于测试注入 stub
 * （对齐 ReaperDeps 中 ReaperSyncService 的做法）。
 */
export interface ConsistencyCheckerPort {
  check(): Promise<ConsistencyCheckResult>
}

export interface ConsistencySchedulerDeps {
  checker: ConsistencyCheckerPort
}

/**
 * 默认巡检间隔（分钟）→ cron `*\/10 * * * *`。
 * 独立于 EXPIRY_SCAN_INTERVAL_MIN（到期回收）：巡检是低频对账，10min 足够发现漂移，
 * 且每轮要对每个路由发一次 Console 读请求，过密会给 Console 无谓压力。
 */
export const CONSISTENCY_CHECK_INTERVAL_MIN = 10

/**
 * 一致性巡检调度器：周期调用 ConsistencyChecker.check()，把结果打成结构化日志。
 *
 * 与 Reaper 同款约束（单副本内嵌运行）：
 *  - in-flight 锁保证同一时刻只有一轮巡检（防重入 / 防并发重复补写网关名单）；
 *  - 任何异常在 runOnce 内被隔离为 null 返回，绝不冒泡 rejection —— cron 回调丢弃 promise
 *    时 unhandledRejection 会让单副本进程崩溃；
 *  - 有漂移时用 warn 级别（便于日志采集告警），无漂移用 log。
 *
 * 独立于 reaper.ts：Reaper 负责「到期回收」，本调度器负责「期望态 vs 网关实际态对账」，
 * 二者互不依赖，可分别启停/调频。
 */
export class ConsistencyScheduler {
  private inFlight = false
  private task: ScheduledTask | null = null

  constructor(private deps: ConsistencySchedulerDeps) {}

  /**
   * 跑一轮巡检并记录日志。
   * @returns 巡检结果；已有巡检在飞行中或本轮异常 → null（调用方无需区分）。
   */
  async runOnce(): Promise<ConsistencyCheckResult | null> {
    if (this.inFlight) return null
    this.inFlight = true
    try {
      const result = await this.deps.checker.check()
      report(result)
      return result
    } catch (err) {
      // 巡检层失败（DB 读 / Console 不可达）：隔离并返回 null，下轮重试。
      console.error('[consistency] check failed', err)
      return null
    } finally {
      this.inFlight = false
    }
  }

  /** 以固定间隔（分钟）启动 cron 调度，缺省 10min。重复调用会先停掉上一个任务。 */
  start(intervalMin: number = CONSISTENCY_CHECK_INTERVAL_MIN): void {
    // 防御性 guard（同 Reaper.start / config.parseScanInterval）：cron `*\/N` 要求 N∈[1,59]，
    // 越界会让 node-cron 抛错或静默不调度，此处在启动即 fail-fast。
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > 59) {
      throw new Error(`Consistency check interval must be an integer in [1,59], got: ${intervalMin}`)
    }
    this.stop()
    const pattern = `*/${intervalMin} * * * *`
    this.task = cron.schedule(pattern, () => {
      // 兜底 catch：runOnce 已内部隔离，此处防御任何意外 rejection
      void this.runOnce().catch((err) => console.error('[consistency] unexpected check error', err))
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

/**
 * 结果日志：统计一行 + 漂移逐条。
 * 漂移存在时用 warn（含 type/action，运维据此判断是已自愈还是待人工处理），否则 log。
 */
function report(result: ConsistencyCheckResult): void {
  const summary = `routes=${result.checkedRoutes} grants=${result.checkedGrants} drifts=${result.drifts.length} repaired=${result.repaired}`
  if (result.drifts.length === 0) {
    console.log(`[consistency] check clean ${summary}`)
    return
  }
  console.warn(`[consistency] drift detected ${summary}`)
  for (const d of result.drifts) {
    console.warn(
      `[consistency]   ${d.type} route=${d.routeName} consumer=${d.consumerName} action=${d.action}${
        d.grantId === undefined ? '' : ` grantId=${d.grantId}`
      }`,
    )
  }
}
