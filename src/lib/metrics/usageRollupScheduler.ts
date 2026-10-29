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
import type { RollupJobsRepo, RollupJobDetail } from '../db/rollupJobs.repo'
import { addDays, zonedDateOf, daysInclusive, maxDateStr, contiguousRuns } from './usageDates'

/** 每日 02:10（tz）结算昨日并重算最近闭合日。 */
export const ROLLUP_SETTLE_CRON = '10 2 * * *'
/** 每小时补缺口 / 重试失败日。 */
export const ROLLUP_RETRY_CRON = '0 * * * *'

/** 日常结算重算的最近闭合日天数（修正迟到采样与短暂抓取抖动）。 */
const RECONCILE_RECENT_DAYS = 7
/** 单次手工重建的最大跨度（天），与 API 层约束一致。 */
const MAX_REBUILD_DAYS = 366

/** 'YYYY-MM-DD' 合法日历日校验：防非法串被 Date 滚动/溢出而绕过跨度上限。 */
function isValidDateStr(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/** 失败日列表最多列出的个数；超出以「…等 N 日」截断，避免 last_error 无限膨胀。 */
const MAX_LISTED_FAILED_DATES = 10

/** 任务历史 detail 快照中每类异常日最多保存的日期个数（总数另存，spec §5.2）。 */
const MAX_DETAIL_DATES = 10

/**
 * 失败日列表文案（用于 last_error 诊断）：最多列 MAX_LISTED_FAILED_DATES 个日期，超出则截断并附总数，
 * 避免长期上游故障时单行状态列 / 状态卡整段渲染膨胀到数 KB。空列表返回空串。
 */
function formatFailedDates(dates: string[]): string {
  if (dates.length === 0) return ''
  const listed = dates.slice(0, MAX_LISTED_FAILED_DATES).join('、')
  return dates.length > MAX_LISTED_FAILED_DATES ? `（${listed}…等 ${dates.length} 日）` : `（${listed}）`
}

export interface SchedulerDeps {
  collector: UsageRollupCollector
  repo: DailyUsageRepo
  /** 任务级执行历史仓储（usage_rollup_jobs）；写入 best-effort，失败不影响采集任务本身。 */
  jobs: RollupJobsRepo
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
    const state = this.deps.repo.getState()
    // 启动恢复（OOS-3）：单副本刚构造，内存 inFlight 必为 false，任何非空 current_job_type 都是上个进程
    // 在任务中途被杀（崩溃/OOM/SIGKILL）的残留。complete 稳态下重启只走 runReconcile（从不触碰 current_job_type），
    // 残留会永久留存 → 前端状态卡 running 恒真、每 5s 无限轮询并谎报「正在执行」。复位当前任务标记与进度；
    // 不动 bootstrap_status（running/pending/blocked 由 instrumentation 分流重跑，complete 保持黏住）。
    if (state.current_job_type != null) {
      this.deps.repo.setState(
        {
          current_job_type: null,
          job_from: null,
          job_to: null,
          job_total_days: null,
          job_completed_days: null,
        },
        this.deps.now().toISOString(),
      )
    }
  }

  /** 注册结算与重试两个 cron（均按 tz）；重复调用先停旧任务，避免热重载泄漏。 */
  start(): void {
    this.stop()
    // 孤儿行自愈：上个进程中途被杀残留的 running 行标为 failed，看板不再永久「进行中」
    this.finalizeOrphansSafe()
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
          // 小时级只补缺口/重试失败日，不重算最近 7 闭合日（spec §9.1）
          void this.runReconcile({ recomputeRecent: false }).catch((e) =>
            console.error('[usage-rollup] retry callback error', e),
          )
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

  /**
   * 手工重建「近 N 天」的结束日锚点 = tz 下昨日（最近闭合自然日）。
   * 随 status 一并返回，供管理卡按服务端时区把天数换算为 from/to 区间，
   * 避免管理员浏览器本地时区与 TIMEZONE 不一致使区间越过「结束≤昨日」校验。
   */
  rebuildTo(): string {
    return addDays(this.today(), -1)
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

  // ---- 任务历史（usage_rollup_jobs）写入助手：全部 best-effort，失败只记日志绝不影响采集任务 ----

  /** 插入 running 行；写失败返回 null（后续 finalizeJobSafe 对 null 直接跳过）。 */
  private insertJobSafe(input: {
    jobType: 'bootstrap' | 'scheduled' | 'retry' | 'manual'
    actor: string
    from: string
    to: string
    totalDays: number
    startedAt: string
  }): number | null {
    try {
      return this.deps.jobs.insertRunning(input)
    } catch (e) {
      console.error('[usage-rollup] job row insert failed', e)
      return null
    }
  }

  /** 写终态；id 为 null（未落行或插入失败）直接返回。 */
  private finalizeJobSafe(
    id: number | null,
    patch: {
      status: 'success' | 'partial' | 'failed'
      succeeded: number
      failed: number
      unavailable: number
      error: string | null
      detail: RollupJobDetail | null
      finishedAt: string
    },
  ): void {
    if (id == null) return
    try {
      this.deps.jobs.finalize(id, patch)
    } catch (e) {
      console.error('[usage-rollup] job row finalize failed', e)
    }
  }

  /**
   * 当次任务的异常日快照：结束后读台账 [fromDate,toDate] 内的 failed / source_unavailable 日，
   * 各截断 ≤MAX_DETAIL_DATES 个日期，总数另存（spec §5.2）。不改 collector，台账即事实源。
   */
  private buildJobDetail(fromDate: string, toDate: string): RollupJobDetail {
    const failedDates: string[] = []
    const unavailableDates: string[] = []
    try {
      for (const run of this.deps.repo.listRuns()) {
        if (run.usage_date < fromDate || run.usage_date > toDate) continue
        if (run.status === 'failed') failedDates.push(run.usage_date)
        else if (run.status === 'source_unavailable') unavailableDates.push(run.usage_date)
      }
    } catch (e) {
      // catch 路径也会调用本方法：读台账失败绝不能再抛（否则 fire-and-forget 任务 unhandledRejection 崩单副本进程）
      console.error('[usage-rollup] build job detail failed', e)
    }
    return {
      failedDates: failedDates.slice(0, MAX_DETAIL_DATES),
      failedTotal: failedDates.length,
      unavailableDates: unavailableDates.slice(0, MAX_DETAIL_DATES),
      unavailableTotal: unavailableDates.length,
    }
  }

  /** 终态判定（spec §4.2）：零成功→failed；无失败且无过期→success；否则 partial。异常路径不用它（显式按已成功数判 partial/failed）。 */
  private jobStatus(succeeded: number, failed: number, unavailable: number): 'success' | 'partial' | 'failed' {
    if (succeeded === 0) return 'failed'
    if (failed === 0 && unavailable === 0) return 'success'
    return 'partial'
  }

  /** 启动自愈：残留 running 行标为 failed；写失败只记日志，不阻断 cron 注册。 */
  private finalizeOrphansSafe(): void {
    try {
      const n = this.deps.jobs.markOrphansFailed('进程重启中断（自动标记）', this.deps.now().toISOString())
      if (n > 0) console.log(`[usage-rollup] marked ${n} orphan job row(s) failed`)
    } catch (e) {
      console.error('[usage-rollup] orphan job cleanup failed', e)
    }
  }

  /**
   * 日常结算 + 启动追赶 + 缺口重试：重算最近 7 个闭合日（recomputeRecent），并补齐目标范围内的缺失日。
   * recomputeRecent=false（小时级 retry cron）时只补缺口/重试失败日，不重算最近 7 日（降噪、省查询）。
   * 全程隔离异常；忙则直接返回（下一轮 cron 再来）。
   */
  async runReconcile(opts: { recomputeRecent?: boolean } = {}): Promise<void> {
    if (this.inFlight) return
    this.inFlight = true
    const recomputeRecent = opts.recomputeRecent ?? true
    // 任务历史埋点：jobId/okDays/min/max 提升到 try 外，外层 catch 也能对已落行的任务写终态
    let jobId: number | null = null
    let okDays = 0
    let min = ''
    let max = ''
    try {
      const today = this.today()
      const yesterday = addDays(today, -1)
      const earliest = await this.deps.collector.earliestRecoverableDate()
      const start = this.computeStart(earliest, yesterday)

      const dates = new Set<string>()
      // 最近 7 个闭合日重算（受目标起点约束，源头过期日不采）
      if (recomputeRecent) {
        for (let i = 1; i <= RECONCILE_RECENT_DAYS; i++) {
          const d = addDays(today, -i)
          if (d >= start) dates.add(d)
        }
      }
      // 目标范围内缺口补齐（断点续跑；含失败日，因其台账非 success）
      if (start <= yesterday) {
        for (const d of this.deps.repo.missingDates(start, yesterday)) dates.add(d)
      }

      // 空转不落行（spec §4.1：无目标日的小时级 retry 不产生历史记录）
      if (dates.size > 0) {
        min = [...dates].sort()[0]
        max = [...dates].sort()[dates.size - 1]
        jobId = this.insertJobSafe({
          jobType: recomputeRecent ? 'scheduled' : 'retry',
          actor: 'system',
          from: min,
          to: max,
          totalDays: dates.size,
          startedAt: this.deps.now().toISOString(),
        })
      }

      for (const d of [...dates].sort()) {
        try {
          await this.deps.collector.collectDay(d)
          okDays++
        } catch (e) {
          // 单日失败不阻断其余日期；台账已由 collector 记 failed，下轮重试
          console.error('[usage-rollup] reconcile collectDay failed', d, e)
        }
      }

      const nowIso = this.deps.now().toISOString()
      // 只有确有成功日才推进 last_success_at 并清除历史 last_error（与 bootstrap/manual 口径一致）；
      // 目标日全失败则落 last_error，避免掩盖上游故障。
      const patch: Partial<RollupState> = {
        data_through: this.deps.repo.dataThrough(),
        available_from: this.deps.repo.availableFrom(),
      }
      if (okDays > 0) {
        patch.last_success_at = nowIso
        patch.last_error = null
      } else if (dates.size > 0) {
        patch.last_error = `结算失败：${dates.size} 个目标日全部采集失败`
      }
      this.deps.repo.setState(patch, nowIso)
      if (jobId != null) {
        const failedDays = dates.size - okDays
        this.finalizeJobSafe(jobId, {
          status: this.jobStatus(okDays, failedDays, 0),
          succeeded: okDays,
          failed: failedDays,
          unavailable: 0,
          error: failedDays > 0 ? `${failedDays} 个目标日采集失败` : null,
          detail: this.buildJobDetail(min, max),
          finishedAt: nowIso,
        })
      }
      console.log(`[usage-rollup] reconcile done recomputeRecent=${recomputeRecent} targets=${dates.size} ok=${okDays}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // 异常发生在目标集算出前（如 earliestRecoverableDate 抛错）时 jobId==null，不落行
      this.finalizeJobSafe(jobId, {
        status: okDays > 0 ? 'partial' : 'failed',
        succeeded: okDays,
        failed: 0,
        unavailable: 0,
        error: `结算异常：${msg}`,
        detail: null,
        finishedAt: this.deps.now().toISOString(),
      })
      try {
        this.deps.repo.setState({ last_error: `结算异常：${msg}` }, this.deps.now().toISOString())
      } catch {
        /* 忽略状态落库二次失败 */
      }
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
    // 任务历史埋点：提升到 try 外，catch 也能对已落行的任务写终态
    let jobId: number | null = null
    let succeeded = 0
    let failed = 0
    let unavailable = 0
    let hasRange = false
    let start = ''
    let yesterday = ''
    let actualDays = 0
    let missingCount = 0
    try {
      yesterday = addDays(this.today(), -1)
      const retention = await this.deps.collector.resolveRetention()
      const earliest = await this.deps.collector.earliestRecoverableDate()
      start = this.computeStart(earliest, yesterday)
      hasRange = start <= yesterday
      actualDays = hasRange ? daysInclusive(start, yesterday) : 0

      // 空回填（actualDays=0）不落行；采集/校验/setState 逻辑与埋点无关，全部保持原样
      if (hasRange && actualDays > 0) {
        jobId = this.insertJobSafe({
          jobType: 'bootstrap',
          actor: 'system',
          from: start,
          to: yesterday,
          totalDays: actualDays,
          startedAt: nowIso(),
        })
      }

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

      // 断点续跑：只对缺口区间回填，跳过已成功日；进度按整体口径累计（避免 job_completed>job_total）
      const missing = hasRange ? this.deps.repo.missingDates(start, yesterday) : []
      missingCount = missing.length
      let offset = 0
      for (const run of contiguousRuns(missing)) {
        const base = offset
        offset += daysInclusive(run.from, run.to)
        const r = await this.deps.collector.collectRange(run.from, run.to, (done) => {
          this.deps.repo.setState({ job_completed_days: base + done, job_total_days: actualDays }, nowIso())
        })
        succeeded += r.succeeded
        failed += r.failed
        unavailable += r.unavailable
      }

      // 影子校验 + 采集完整性共同门控自动切换（spec §12.1.3：范围全部完成且校验通过）。
      // 注意不以 missingDates 为空作门槛：source_unavailable 日永不算 success，会导致永远无法 complete。
      const validation = await this.deps.collector.validateAgainstLive(this.deps.live, this.deps.validationWindow)
      const detail = JSON.stringify(validation)
      const dataThrough = this.deps.repo.dataThrough()
      const availableFrom = this.deps.repo.availableFrom()
      // 台账级覆盖度门控（OOS-1）：与 runManualRebuild 同款——全库台账任何 status='failed' 残留日都不得置 complete。
      // 首要是 [availableFrom,dataThrough] 内的 failed 日：它们是本轮 start 之前的缺口（不在 missing 范围、不会被重试、
      // 也不计入本轮 failed），放行会击穿 Task 8 载荷不变量（看板切读 SQLite 把缺口日渲染成伪造零桶，违反 spec §8.4）。
      // 全库过滤（不按窗口裁剪）是刻意从严/fail-closed：早于 availableFrom 的残留 failed 日虽被 buildTrend 左端截断而不渲染，
      // 仍压住闸门；其唯一出口是管理员对该日手工重建（标记 source_unavailable 后清 failed，见 README 运维说明）。
      const failedRuns = this.deps.repo.listRuns().filter((run) => run.status === 'failed')
      console.log(
        `[usage-rollup] bootstrap done range=${hasRange ? `${start}..${yesterday}` : 'empty'} succeeded=${succeeded} failed=${failed} unavailable=${unavailable} ledgerFailed=${failedRuns.length} validationOk=${validation.ok}`,
      )
      if (failed === 0 && validation.ok && failedRuns.length === 0) {
        this.deps.repo.setState(
          {
            bootstrap_status: 'complete',
            data_through: dataThrough,
            available_from: availableFrom,
            validation_detail: detail,
            job_from: hasRange ? start : null,
            job_to: hasRange ? yesterday : null,
            job_total_days: actualDays,
            job_completed_days: actualDays,
            last_success_at: nowIso(),
            last_error: null,
            current_job_type: null,
          },
          nowIso(),
        )
      } else {
        // blocked 三类成因：本轮采集失败 / 影子校验未通过 / 台账残留（含前序运行）采集失败日。
        // 附全部 failed 台账日，运维可直接定位需补重建的缺口日期（Issue#4/Task12 M1）。
        const failedDates = failedRuns.map((run) => run.usage_date)
        const dateHint = formatFailedDates(failedDates)
        const reason =
          failed > 0
            ? `回填有 ${failed} 日采集失败`
            : !validation.ok
              ? '影子校验未通过'
              : `台账残留 ${failedDates.length} 个采集失败日`
        this.deps.repo.setState(
          {
            bootstrap_status: 'blocked',
            data_through: dataThrough,
            available_from: availableFrom,
            validation_detail: detail,
            last_error: `${reason}${dateHint}，已禁止自动切换读日汇总`,
            current_job_type: null,
          },
          nowIso(),
        )
      }

      // 任务历史终态（采集层口径，不耦合影子校验结果：blocked 但采集全成仍记 success）。
      // 断点续跑无缺口：区间内全部日已在台账 success，本次无待采日 → 视为回填成功而非「零成功=失败」
      // （否则 blocked 黏住态下每次重启都会累加一条「失败・无错误文案」伪行，与同次写入的状态表直接矛盾）；
      // 该路径 succeeded 记区间已覆盖天数 actualDays，与 total_days 对齐。
      // 注意：noopResume 只保证本 job 区间内全 success；区间外（早于 start）的残留 failed 台账日仍会令状态表 blocked，
      // 任务行不反映该成因（状态卡为唯一出口）——任务历史按采集层口径，不耦合影子校验与全局门控。
      const noopResume = hasRange && missingCount === 0 && failed === 0 && unavailable === 0
      this.finalizeJobSafe(jobId, {
        status: noopResume ? 'success' : this.jobStatus(succeeded, failed, unavailable),
        succeeded: noopResume ? actualDays : succeeded,
        failed,
        unavailable,
        error:
          failed > 0
            ? `回填有 ${failed} 日采集失败`
            : unavailable > 0
              ? `回填有 ${unavailable} 日上游过期`
              : null,
        detail: hasRange ? this.buildJobDetail(start, yesterday) : null,
        finishedAt: nowIso(),
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.finalizeJobSafe(jobId, {
        status: succeeded > 0 ? 'partial' : 'failed',
        succeeded,
        failed,
        unavailable,
        error: msg,
        detail: hasRange ? this.buildJobDetail(start, yesterday) : null,
        finishedAt: nowIso(),
      })
      try {
        this.deps.repo.setState(
          {
            bootstrap_status: 'blocked',
            data_through: this.deps.repo.dataThrough(),
            available_from: this.deps.repo.availableFrom(),
            last_error: msg,
            current_job_type: null,
          },
          nowIso(),
        )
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
   * actor 为触发者（admin 守卫返回的用户名），写入任务历史行。
   */
  triggerRebuild(fromDate: string, toDate: string, actor: string): { accepted: boolean; reason?: string } {
    if (!isValidDateStr(fromDate) || !isValidDateStr(toDate)) return { accepted: false, reason: 'invalid_date' }
    const yesterday = addDays(this.today(), -1)
    if (fromDate > toDate) return { accepted: false, reason: 'invalid_range' }
    if (daysInclusive(fromDate, toDate) > MAX_REBUILD_DAYS) return { accepted: false, reason: 'range_too_large' }
    if (toDate > yesterday) return { accepted: false, reason: 'end_after_yesterday' }
    if (this.inFlight) return { accepted: false, reason: 'busy' }
    this.inFlight = true
    this.rebuildTask = this.runManualRebuild(fromDate, toDate, actor)
    return { accepted: true }
  }

  /**
   * 后台手工重建：更新 manual 任务状态与进度，隔离异常，最终释放锁。
   * 重建无失败日时重新影子校验（spec §12.2「管理员修复或重建后重新校验」）：
   * 校验通过、当前非 complete 且全库台账无残留失败日 → 恢复 bootstrap_status='complete'（blocked 解除禁切）；
   * 覆盖度门控：本次重建区间外的 failed 台账日仍是真缺口（bootstrap 正是因其 blocked），
   * 若只看区间内 failed===0 会让窄范围重建把全局读闸门翻成 complete、跨缺口日的长周期口径静默少报；
   * 不以 missingDates 为空作门槛（source_unavailable 日永不算 success，会导致永远无法恢复，与 runBootstrap 同款约束）。
   * 校验不通过/校验查询自身失败 → 不升级、落 last_error（后者不丢弃已成功的重建成果）；
   * complete 稳态重建不重跑校验也绝不降级；有失败日 → 不推进 last_success_at（与 reconcile/bootstrap 口径一致）。
   */
  private async runManualRebuild(fromDate: string, toDate: string, actor: string): Promise<void> {
    const nowIso = () => this.deps.now().toISOString()
    // jobId/doneDays 提升到 try 外：catch 也需对已落行的任务写终态（doneDays 为进度回调报告的最后已完成天数）
    let jobId: number | null = null
    let doneDays = 0
    try {
      jobId = this.insertJobSafe({
        jobType: 'manual',
        actor,
        from: fromDate,
        to: toDate,
        totalDays: daysInclusive(fromDate, toDate),
        startedAt: nowIso(),
      })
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
      const r = await this.deps.collector.collectRange(fromDate, toDate, (done, tot) => {
        doneDays = done
        this.deps.repo.setState({ job_completed_days: done, job_total_days: tot }, nowIso())
      })
      console.log(
        `[usage-rollup] manual rebuild done range=${fromDate}..${toDate} succeeded=${r.succeeded} failed=${r.failed} unavailable=${r.unavailable}`,
      )
      const patch: Partial<RollupState> = {
        current_job_type: null,
        data_through: this.deps.repo.dataThrough(),
        available_from: this.deps.repo.availableFrom(),
      }
      if (r.failed > 0) {
        patch.last_error = `手工重建有 ${r.failed} 日采集失败`
      } else {
        patch.last_success_at = nowIso()
        const status = this.deps.repo.getState().bootstrap_status
        if (status !== 'complete') {
          // §12.2：非 complete（含 blocked）时重建后重新影子校验；校验查询自身失败按「无法判定」处理，
          // 只落 last_error，不丢弃已成功的重建成果（data_through/last_success_at 照常推进）
          let validation: { ok: boolean } | null = null
          try {
            validation = await this.deps.collector.validateAgainstLive(this.deps.live, this.deps.validationWindow)
          } catch (ve) {
            patch.last_error = `重建成功，但影子校验查询失败：${ve instanceof Error ? ve.message : String(ve)}`
          }
          if (validation) {
            patch.validation_detail = JSON.stringify(validation)
            // 覆盖度门控：全库台账仍有 failed 日（含区间外残留缺口）则不恢复自动切换
            const failedRuns = this.deps.repo.listRuns().filter((run) => run.status === 'failed')
            if (validation.ok && failedRuns.length === 0) {
              patch.bootstrap_status = 'complete'
              patch.last_error = null
            } else if (validation.ok) {
              // 附区间外残留 failed 日，运维可定位需补重建的缺口（Issue#4/Task12 M1）
              const dates = failedRuns.map((run) => run.usage_date)
              patch.last_error = `重建区间外仍有采集失败日${formatFailedDates(dates)}，暂不恢复自动切换读日汇总`
            } else {
              patch.last_error = '重建后影子校验未通过，仍禁止自动切换读日汇总'
            }
          }
        }
      }
      this.deps.repo.setState(patch, nowIso())
      this.finalizeJobSafe(jobId, {
        status: this.jobStatus(r.succeeded, r.failed, r.unavailable),
        succeeded: r.succeeded,
        failed: r.failed,
        unavailable: r.unavailable,
        error:
          r.failed > 0
            ? `手工重建有 ${r.failed} 日采集失败`
            : r.unavailable > 0
              ? `手工重建有 ${r.unavailable} 日上游过期`
              : null,
        detail: this.buildJobDetail(fromDate, toDate),
        finishedAt: nowIso(),
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.finalizeJobSafe(jobId, {
        status: doneDays > 0 ? 'partial' : 'failed',
        succeeded: doneDays,
        failed: 0,
        unavailable: 0,
        error: msg,
        detail: this.buildJobDetail(fromDate, toDate),
        finishedAt: nowIso(),
      })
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
