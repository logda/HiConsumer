/**
 * 用量日汇总调度器：负责日常结算、启动追赶、断点续跑、影子校验与手工重建的协调。
 *
 * 与 Reaper / ConsistencyScheduler 同款约束（单副本内嵌运行）：
 *  - 全局 inFlight 锁：自动任务、启动追赶与手工重建互斥，绝不并发写日汇总；
 *  - 任何异常在方法内被隔离（绝不冒泡 rejection，cron 回调 `void ...catch(console.error)`），
 *    否则单副本进程会因 unhandledRejection 崩溃；
 *  - 进度与状态落 SQLite 单行状态表，重启后从台账恢复，不依赖进程内队列。
 *
 * 采集与保留期口径由 UsageRollupCollector 负责，本调度器只做「何时采、采哪段、状态如何流转」。
 */
import cron, { type ScheduledTask } from 'node-cron'
import type { UsageRollupCollector, LiveSummaryPort } from './usageRollupCollector'
import type { DailyUsageRepo, RollupState } from '../db/dailyUsage.repo'
import { addDays, zonedDateOf, daysInclusive, maxDateStr, contiguousRuns } from './usageDates'

/** 每日 02:10（tz）结算昨日并重算最近闭合日。 */
export const ROLLUP_SETTLE_CRON = '10 2 * * *'
/** 每小时补缺口 / 重试失败日。 */
export const ROLLUP_RETRY_CRON = '0 * * * *'

/** 日常结算重算的最近闭合日天数（修正迟到采样与短暂抓取抖动）。 */
const RECONCILE_RECENT_DAYS = 7
/** 单次手工重建的最大跨度（天），与 API 层约束一致。 */
const MAX_REBUILD_DAYS = 366

export interface SchedulerDeps {
  collector: UsageRollupCollector
  repo: DailyUsageRepo
  tz: string
  now: () => Date
  /** 回填目标：'auto' 回溯上游全部可恢复历史；N 只维护最近 N 个闭合日。 */
  configuredBackfillDays: 'auto' | number
  /** 影子校验对比端口（生产为 MetricsService）。 */
  live: LiveSummaryPort
  /** 影子校验窗口（'day'|'week'|'month'|'Nd'），覆盖看板主口径。 */
  validationWindow: string
}

/**
 * 用量日汇总调度器。所有写侧入口共享 inFlight 锁；triggerRebuild 为 fire-and-forget，
 * 后台任务 promise 存于 rebuildTask，供 waitIdle()/优雅停机与测试等待。
 */
export class UsageRollupScheduler {
  private inFlight = false
  private tasks: ScheduledTask[] = []
  private rebuildTask: Promise<void> | null = null

  constructor(private deps: SchedulerDeps) {
    // 确保单行状态存在：setState 只 UPDATE id=1，行缺失时会静默 0 行更新；
    // getState() 惰性 INSERT OR IGNORE pending 初值，是所有后续 setState 的初始化入口。
    this.deps.repo.getState()
  }

  /** 注册结算与重试两个 cron（均按 tz）；重复调用先停旧任务，避免热重载泄漏。 */
  start(): void {
    this.stop()
    const opts = { timezone: this.deps.tz }
    this.tasks.push(
      cron.schedule(
        ROLLUP_SETTLE_CRON,
        () => {
          void this.runReconcile().catch((e) => console.error('[usage-rollup] settle callback error', e))
        },
        opts,
      ),
      cron.schedule(
        ROLLUP_RETRY_CRON,
        () => {
          void this.runReconcile().catch((e) => console.error('[usage-rollup] retry callback error', e))
        },
        opts,
      ),
    )
  }

  /** 停止全部 cron（若有）。 */
  stop(): void {
    for (const t of this.tasks) t.stop()
    this.tasks = []
  }

  /** 当前单行状态（看板状态卡与 API 读取）。 */
  status(): RollupState {
    return this.deps.repo.getState()
  }

  /** 等待后台手工重建结束（无则立即 resolve）。供优雅停机与测试使用。 */
  async waitIdle(): Promise<void> {
    if (this.rebuildTask) await this.rebuildTask
  }

  // ---- 内部日期锚点 ----

  private today(): string {
    return zonedDateOf(this.deps.now(), this.deps.tz)
  }

  /**
   * 回填/对账目标起点：auto → 最早可恢复日；N → max(最早可恢复日, 昨日-N+1)。
   * 早于该起点的日期源头已过期，不再反复请求（spec §8.2/§8.3）。
   */
  private computeStart(earliest: string, yesterday: string): string {
    const bf = this.deps.configuredBackfillDays
    if (bf === 'auto') return earliest
    return maxDateStr(earliest, addDays(yesterday, -(bf - 1)))
  }

  /**
   * 日常结算 + 启动追赶 + 缺口重试：重算最近 7 个闭合日，并补齐目标范围内的缺失日。
   * 全程隔离异常；忙则直接返回（下一轮 cron 再来）。
   */
  async runReconcile(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    try {
      const today = this.today()
      const yesterday = addDays(today, -1)
      const earliest = await this.deps.collector.earliestRecoverableDate()
      const start = this.computeStart(earliest, yesterday)

      const dates = new Set<string>()
      // 最近 7 个闭合日重算（受目标起点约束，源头过期日不采）
      for (let i = 1; i <= RECONCILE_RECENT_DAYS; i++) {
        const d = addDays(today, -i)
        if (d >= start) dates.add(d)
      }
      // 目标范围内缺口补齐（断点续跑）
      if (start <= yesterday) {
        for (const d of this.deps.repo.missingDates(start, yesterday)) dates.add(d)
      }

      for (const d of [...dates].sort()) {
        try {
          await this.deps.collector.collectDay(d)
        } catch (e) {
          // 单日失败不阻断其余日期；台账已由 collector 记 failed，下轮重试
          console.error('[usage-rollup] reconcile collectDay failed', d, e)
        }
      }

      const nowIso = this.deps.now().toISOString()
      this.deps.repo.setState({ data_through: this.deps.repo.dataThrough(), last_success_at: nowIso }, nowIso)
    } catch (e) {
      console.error('[usage-rollup] reconcile failed', e)
    } finally {
      this.inFlight = false
    }
  }

  /**
   * 首次/扩大范围回填：算目标起点 → 写 running 状态 → 只对缺口区间分块 collectRange（跳过已成功日）
   * → 影子校验 → ok 置 complete、否则置 blocked（禁止自动切换）。全程隔离异常。
   */
  async runBootstrap(): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    const nowIso = () => this.deps.now().toISOString()
    try {
      const yesterday = addDays(this.today(), -1)
      const retention = await this.deps.collector.resolveRetention()
      const earliest = await this.deps.collector.earliestRecoverableDate()
      const start = this.computeStart(earliest, yesterday)
      const hasRange = start <= yesterday
      const actualDays = hasRange ? daysInclusive(start, yesterday) : 0

      this.deps.repo.setState(
        {
          bootstrap_status: 'running',
          configured_backfill_days: String(this.deps.configuredBackfillDays),
          source_retention_days: retention.days,
          source_retention_mode: retention.mode,
          actual_backfill_days: actualDays,
          available_from: hasRange ? start : null,
          current_job_type: 'bootstrap',
          job_from: hasRange ? start : null,
          job_to: hasRange ? yesterday : null,
          job_total_days: actualDays,
          job_completed_days: 0,
        },
        nowIso(),
      )

      // 断点续跑：只对缺口区间回填，跳过已成功日期，避免重复采集
      const missing = hasRange ? this.deps.repo.missingDates(start, yesterday) : []
      for (const run of contiguousRuns(missing)) {
        await this.deps.collector.collectRange(run.from, run.to, (done, total) => {
          this.deps.repo.setState(
            { job_from: run.from, job_to: run.to, job_total_days: total, job_completed_days: done },
            nowIso(),
          )
        })
      }

      // 影子校验：与 live 实时口径逐指标对比，决定能否自动切换读日汇总
      const validation = await this.deps.collector.validateAgainstLive(this.deps.live, this.deps.validationWindow)
      const detail = JSON.stringify(validation)
      if (validation.ok) {
        this.deps.repo.setState(
          {
            bootstrap_status: 'complete',
            data_through: this.deps.repo.dataThrough(),
            available_from: this.deps.repo.availableFrom(),
            validation_detail: detail,
            job_completed_days: actualDays,
            last_success_at: nowIso(),
            last_error: null,
            current_job_type: null,
          },
          nowIso(),
        )
      } else {
        this.deps.repo.setState(
          {
            bootstrap_status: 'blocked',
            validation_detail: detail,
            last_error: '影子校验未通过，已禁止自动切换读日汇总',
            current_job_type: null,
          },
          nowIso(),
        )
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      try {
        this.deps.repo.setState({ bootstrap_status: 'blocked', last_error: msg, current_job_type: null }, nowIso())
      } catch {
        /* 状态落库失败不应掩盖原始错误 */
      }
      console.error('[usage-rollup] bootstrap failed', e)
    } finally {
      this.inFlight = false
    }
  }

  /**
   * 手工重建指定日期范围：参数校验 + 并发校验通过后 fire-and-forget 后台执行，立即返回受理结果。
   * 超范围/源头过期日由 collector.collectRange 标记 source_unavailable，绝不删除已有事实（spec §10.3）。
   */
  triggerRebuild(fromDate: string, toDate: string): { accepted: boolean; reason?: string } {
    const yesterday = addDays(this.today(), -1)
    if (fromDate > toDate) return { accepted: false, reason: 'invalid_range' }
    if (daysInclusive(fromDate, toDate) > MAX_REBUILD_DAYS) return { accepted: false, reason: 'range_too_large' }
    if (toDate > yesterday) return { accepted: false, reason: 'end_after_yesterday' }
    if (this.inFlight) return { accepted: false, reason: 'busy' }
    this.inFlight = true
    this.rebuildTask = this.runManualRebuild(fromDate, toDate)
    return { accepted: true }
  }

  /** 后台手工重建：更新 manual 任务状态与进度，隔离异常，最终释放锁。 */
  private async runManualRebuild(fromDate: string, toDate: string): Promise<void> {
    const nowIso = () => this.deps.now().toISOString()
    try {
      const total = daysInclusive(fromDate, toDate)
      this.deps.repo.setState(
        {
          current_job_type: 'manual',
          job_from: fromDate,
          job_to: toDate,
          job_total_days: total,
          job_completed_days: 0,
          last_error: null,
        },
        nowIso(),
      )
      await this.deps.collector.collectRange(fromDate, toDate, (done, tot) => {
        this.deps.repo.setState({ job_completed_days: done, job_total_days: tot }, nowIso())
      })
      this.deps.repo.setState(
        {
          current_job_type: null,
          data_through: this.deps.repo.dataThrough(),
          available_from: this.deps.repo.availableFrom(),
          last_success_at: nowIso(),
        },
        nowIso(),
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      try {
        this.deps.repo.setState({ current_job_type: null, last_error: msg }, nowIso())
      } catch {
        /* 忽略状态落库二次失败 */
      }
      console.error('[usage-rollup] manual rebuild failed', e)
    } finally {
      this.inFlight = false
    }
  }
}
