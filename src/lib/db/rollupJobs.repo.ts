import type { DB } from './index'

/**
 * 任务级执行历史仓储（spec 2026-10-29-rollup-jobs-board-design §3.3）：
 * 每次采集任务（bootstrap/scheduled/retry/manual）一行，开始插 running、结束 finalize；
 * 看板按 started_at DESC 过滤分页查询。孤儿 running 行由调度器启动时 markOrphansFailed 自愈。
 * 全部 SQL 集中在此（AGENTS.md repo 约定），service/route 不散落 SQL。
 */

/** 任务类型：bootstrap 首次回填 / scheduled 每日结算 / retry 缺口重试 / manual 手工重建。 */
export type RollupJobType = 'bootstrap' | 'scheduled' | 'retry' | 'manual'
/** 任务终态：running 进行中 / success 全成 / partial 有成有败 / failed 零成功（或立即抛错）。 */
export type RollupJobStatus = 'running' | 'success' | 'partial' | 'failed'

export interface RollupJobRow {
  id: number
  job_type: RollupJobType
  actor: string
  from_date: string
  to_date: string
  total_days: number
  status: RollupJobStatus
  succeeded: number
  failed: number
  unavailable: number
  error: string | null
  /** 当次异常日快照 JSON 文本（RollupJobDetail 序列化）；无异常或未结束时为 NULL。 */
  detail: string | null
  started_at: string
  finished_at: string | null
  updated_at: string
}

/** 当次任务的异常日快照：日期各截断 ≤10 条，总数另存（截断在写入侧完成）。 */
export interface RollupJobDetail {
  failedDates: string[]
  failedTotal: number
  unavailableDates: string[]
  unavailableTotal: number
}

/** 列表/计数过滤条件（缺省=全部）。 */
export interface RollupJobFilter {
  type?: RollupJobType
  status?: RollupJobStatus
}

/** 过滤条件 → WHERE 子句 + 命名参数（type/status 均缺省时 where 为空串）。 */
function buildWhere(filter: RollupJobFilter): { where: string; params: Record<string, string> } {
  const conds: string[] = []
  const params: Record<string, string> = {}
  if (filter.type) {
    conds.push('job_type=@type')
    params.type = filter.type
  }
  if (filter.status) {
    conds.push('status=@status')
    params.status = filter.status
  }
  return { where: conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '', params }
}

export class RollupJobsRepo {
  constructor(private db: DB) {}

  /** 任务开始：插入 running 行（计数全 0、finished_at NULL），返回自增 id。 */
  insertRunning(input: {
    jobType: RollupJobType
    actor: string
    from: string
    to: string
    totalDays: number
    startedAt: string
  }): number {
    const r = this.db
      .prepare(
        `INSERT INTO usage_rollup_jobs
         (job_type, actor, from_date, to_date, total_days, status, started_at, updated_at)
         VALUES (@jobType,@actor,@from,@to,@totalDays,'running',@startedAt,@startedAt)`,
      )
      .run(input)
    return Number(r.lastInsertRowid)
  }

  /** 任务结束：写终态计数/错误/快照与完成时间；detail 对象在此序列化（null 存 NULL），updated_at 同取 finishedAt。 */
  finalize(
    id: number,
    patch: {
      status: Exclude<RollupJobStatus, 'running'>
      succeeded: number
      failed: number
      unavailable: number
      error: string | null
      detail: RollupJobDetail | null
      finishedAt: string
    },
  ): void {
    this.db
      .prepare(
        `UPDATE usage_rollup_jobs SET
           status=@status, succeeded=@succeeded, failed=@failed, unavailable=@unavailable,
           error=@error, detail=@detail, finished_at=@finishedAt, updated_at=@finishedAt
         WHERE id=@id`,
      )
      .run({
        id,
        ...patch,
        detail: patch.detail == null ? null : JSON.stringify(patch.detail),
      })
  }

  /** 分页列表：started_at DESC, id DESC（同刻并发不可能，id 兜底保证稳定序）。 */
  listJobs(filter: RollupJobFilter & { limit: number; offset: number }): RollupJobRow[] {
    const { where, params } = buildWhere(filter)
    return this.db
      .prepare(
        `SELECT * FROM usage_rollup_jobs ${where}
         ORDER BY started_at DESC, id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, limit: filter.limit, offset: filter.offset }) as RollupJobRow[]
  }

  /** 同过滤条件下的总行数（分页页码计算用）。 */
  countJobs(filter: RollupJobFilter): number {
    const { where, params } = buildWhere(filter)
    const r = this.db
      .prepare(`SELECT COUNT(*) AS n FROM usage_rollup_jobs ${where}`)
      .get(params) as { n: number }
    return r.n
  }

  /** 启动自愈：把残留 running 行标为 failed（进程崩溃/重启中断），返回受影响行数。 */
  markOrphansFailed(error: string, finishedAt: string): number {
    const r = this.db
      .prepare(
        `UPDATE usage_rollup_jobs SET
           status='failed', error=@error, finished_at=@finishedAt, updated_at=@finishedAt
         WHERE status='running'`,
      )
      .run({ error, finishedAt })
    return r.changes
  }
}
