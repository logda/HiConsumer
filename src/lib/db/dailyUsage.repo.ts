import type { DB } from './index'

/** 单条日汇总事实：某自然日 × 消费者 × 模型的累计量（时延存累计值，均值在查询侧重算）。 */
export interface DailyUsageFact {
  usage_date: string
  consumer_name: string
  model: string
  input_tokens: number
  output_tokens: number
  request_count: number
  service_duration_ms: number
  first_token_duration_ms: number
}

/** 台账状态：running 采集中 / success 成功（含合法零数据）/ failed 失败可重试 / source_unavailable 超出上游可恢复范围。 */
export type RollupRunStatus = 'running' | 'success' | 'failed' | 'source_unavailable'

export interface RollupRunRow {
  usage_date: string
  status: RollupRunStatus
  attempt_count: number
  row_count: number | null
  started_at: string | null
  completed_at: string | null
  last_error: string | null
  source_mode: string | null
  updated_at: string
}

/** 任务类型：bootstrap 首次回填 / scheduled 每日结算 / retry 缺口重试 / reconcile 近 7 日重算 / manual 手工重建。 */
export type JobType = 'bootstrap' | 'scheduled' | 'retry' | 'reconcile' | 'manual'
export type BootstrapStatus = 'pending' | 'running' | 'blocked' | 'complete'

/** 单行状态表（id 恒为 1）：记录 bootstrap 进度、来源保留期、当前任务与新鲜度。 */
export interface RollupState {
  id: 1
  bootstrap_status: BootstrapStatus
  configured_backfill_days: string
  source_retention_days: number | null
  source_retention_mode: 'detected' | 'configured' | null
  actual_backfill_days: number | null
  available_from: string | null
  data_through: string | null
  current_job_type: JobType | null
  job_from: string | null
  job_to: string | null
  job_total_days: number | null
  job_completed_days: number | null
  last_success_at: string | null
  last_error: string | null
  validation_detail: string | null
  updated_at: string
}

/** 窗口累计量：时延存累计值（serviceMs/firstMs），均值由查询侧除以 requests 重算，避免「均值再平均」失真。 */
export interface UsageTotals {
  input: number
  output: number
  requests: number
  serviceMs: number
  firstMs: number
}

/** setState 允许更新的列白名单（id 与 updated_at 由方法自身处理，不接受外部传入）。 */
const STATE_COLUMNS = [
  'bootstrap_status',
  'configured_backfill_days',
  'source_retention_days',
  'source_retention_mode',
  'actual_backfill_days',
  'available_from',
  'data_through',
  'current_job_type',
  'job_from',
  'job_to',
  'job_total_days',
  'job_completed_days',
  'last_success_at',
  'last_error',
  'validation_detail',
] as const

const DAY_MS = 86_400_000

/** 把 'YYYY-MM-DD' 当作 UTC 历法日解析，避免本地时区/DST 影响日期序列生成。 */
function dateToUtcMs(date: string): number {
  return Date.parse(`${date}T00:00:00Z`)
}

function utcMsToDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * 用量日汇总仓储：写入（幂等替换某日事实 + 运行台账）与单行状态表读写。
 * 只负责持久化与聚合，Prometheus 采集由 Collector 完成，业务口径由 QueryService 决定。
 * 全部 SQL 集中在此，service/API 不散落 SQL（遵循 AGENTS.md repo 约定）。
 */
export class DailyUsageRepo {
  constructor(private db: DB) {}

  /**
   * 事务化替换某自然日的全部事实并标记台账 success，返回写入行数（0=合法零数据日）。
   * 幂等：先按 usage_date 清空再批量插入，重复执行结果一致；崩溃重开安全（整段在事务内）。
   */
  replaceDaily(usageDate: string, facts: DailyUsageFact[], collectedAt: string): number {
    const del = this.db.prepare(`DELETE FROM daily_usage_rollups WHERE usage_date=?`)
    const ins = this.db.prepare(
      `INSERT INTO daily_usage_rollups
       (usage_date, consumer_name, model, input_tokens, output_tokens, request_count,
        service_duration_ms, first_token_duration_ms, collected_at)
       VALUES (@usage_date,@consumer_name,@model,@input_tokens,@output_tokens,@request_count,
               @service_duration_ms,@first_token_duration_ms,@collected_at)`,
    )
    const runUpsert = this.db.prepare(
      `INSERT INTO usage_rollup_runs (usage_date, status, attempt_count, row_count, completed_at, last_error, updated_at)
       VALUES (@usage_date,'success',1,@row_count,@completed_at,NULL,@completed_at)
       ON CONFLICT(usage_date) DO UPDATE SET
         status='success',
         attempt_count=attempt_count+1,
         row_count=@row_count,
         completed_at=@completed_at,
         last_error=NULL,
         updated_at=@completed_at`,
    )
    const tx = this.db.transaction(() => {
      del.run(usageDate)
      for (const f of facts) {
        ins.run({ ...f, usage_date: usageDate, collected_at: collectedAt })
      }
      runUpsert.run({ usage_date: usageDate, row_count: facts.length, completed_at: collectedAt })
    })
    tx()
    return facts.length
  }

  /** 标记某日台账失败（failed / source_unavailable），递增 attempt_count 并记录错误。不覆盖已存在的事实行。 */
  markRunFailed(
    usageDate: string,
    status: 'failed' | 'source_unavailable',
    error: string,
    nowIso: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO usage_rollup_runs (usage_date, status, attempt_count, last_error, updated_at)
         VALUES (@usage_date,@status,1,@error,@now)
         ON CONFLICT(usage_date) DO UPDATE SET
           status=@status,
           attempt_count=attempt_count+1,
           last_error=@error,
           updated_at=@now`,
      )
      .run({ usage_date: usageDate, status, error, now: nowIso })
  }

  getRun(usageDate: string): RollupRunRow | undefined {
    return this.db
      .prepare(`SELECT * FROM usage_rollup_runs WHERE usage_date=?`)
      .get(usageDate) as RollupRunRow | undefined
  }

  listRuns(): RollupRunRow[] {
    return this.db
      .prepare(`SELECT * FROM usage_rollup_runs ORDER BY usage_date ASC`)
      .all() as RollupRunRow[]
  }

  /** [fromDate,toDate] 闭区间内没有 success 台账的自然日，升序。日期序列在 JS 侧生成，不依赖递归 CTE。 */
  missingDates(fromDate: string, toDate: string): string[] {
    const successRows = this.db
      .prepare(`SELECT usage_date FROM usage_rollup_runs WHERE status='success' AND usage_date BETWEEN ? AND ?`)
      .all(fromDate, toDate) as { usage_date: string }[]
    const done = new Set(successRows.map((r) => r.usage_date))
    const out: string[] = []
    for (let ms = dateToUtcMs(fromDate); ms <= dateToUtcMs(toDate); ms += DAY_MS) {
      const d = utcMsToDate(ms)
      if (!done.has(d)) out.push(d)
    }
    return out
  }

  /** 最大 success usage_date；无则 null。 */
  dataThrough(): string | null {
    const r = this.db
      .prepare(`SELECT MAX(usage_date) AS m FROM usage_rollup_runs WHERE status='success'`)
      .get() as { m: string | null }
    return r.m
  }

  /** 最小 success usage_date；无则 null。 */
  availableFrom(): string | null {
    const r = this.db
      .prepare(`SELECT MIN(usage_date) AS m FROM usage_rollup_runs WHERE status='success'`)
      .get() as { m: string | null }
    return r.m
  }

  /** 读取单行状态；行缺失时惰性插入 pending 初值后返回。 */
  getState(): RollupState {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO usage_rollup_state (id, bootstrap_status, configured_backfill_days, updated_at)
         VALUES (1,'pending','auto',?)`,
      )
      .run(new Date().toISOString())
    return this.db.prepare(`SELECT * FROM usage_rollup_state WHERE id=1`).get() as RollupState
  }

  /** 局部更新单行状态（仅白名单列），总是刷新 updated_at。 */
  setState(patch: Partial<RollupState>, nowIso: string): void {
    const sets: string[] = []
    const params: (string | number | null)[] = []
    for (const col of STATE_COLUMNS) {
      const v = patch[col]
      if (v !== undefined) {
        sets.push(`${col}=?`)
        params.push(v as string | number | null)
      }
    }
    sets.push('updated_at=?')
    params.push(nowIso)
    params.push(1)
    this.db
      .prepare(`UPDATE usage_rollup_state SET ${sets.join(', ')} WHERE id=?`)
      .run(...params)
  }

  // ---- 只读聚合查询（看板读取链路，全部闭区间 [from,to]，SQL 仅在本文件）----

  /** 窗口累计量；可按 consumer_name 过滤。空窗口返回全 0。 */
  sumWindow(fromDate: string, toDate: string, consumerName?: string): UsageTotals {
    const where = consumerName
      ? `WHERE usage_date BETWEEN ? AND ? AND consumer_name=?`
      : `WHERE usage_date BETWEEN ? AND ?`
    const params = consumerName ? [fromDate, toDate, consumerName] : [fromDate, toDate]
    const r = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens),0) AS input,
                COALESCE(SUM(output_tokens),0) AS output,
                COALESCE(SUM(request_count),0) AS requests,
                COALESCE(SUM(service_duration_ms),0) AS serviceMs,
                COALESCE(SUM(first_token_duration_ms),0) AS firstMs
         FROM daily_usage_rollups ${where}`,
      )
      .get(...params) as UsageTotals
    return r
  }

  /** 按模型聚合 input/output/requests；requests 降序、model 升序稳定排序。 */
  byModel(
    fromDate: string,
    toDate: string,
    consumerName?: string,
  ): { model: string; input: number; output: number; requests: number }[] {
    const where = consumerName
      ? `WHERE usage_date BETWEEN ? AND ? AND consumer_name=?`
      : `WHERE usage_date BETWEEN ? AND ?`
    const params = consumerName ? [fromDate, toDate, consumerName] : [fromDate, toDate]
    return this.db
      .prepare(
        `SELECT model, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(request_count) AS requests
         FROM daily_usage_rollups ${where}
         GROUP BY model ORDER BY requests DESC, model ASC`,
      )
      .all(...params) as { model: string; input: number; output: number; requests: number }[]
  }

  /** 按 consumer 聚合单一指标：token=input+output，requests=request_count；总量降序、consumer 升序。 */
  byConsumer(
    fromDate: string,
    toDate: string,
    metric: 'token' | 'requests',
  ): { consumer_name: string; total: number }[] {
    const expr = metric === 'token' ? `SUM(input_tokens + output_tokens)` : `SUM(request_count)`
    return this.db
      .prepare(
        `SELECT consumer_name, ${expr} AS total
         FROM daily_usage_rollups WHERE usage_date BETWEEN ? AND ?
         GROUP BY consumer_name ORDER BY total DESC, consumer_name ASC`,
      )
      .all(fromDate, toDate) as { consumer_name: string; total: number }[]
  }

  /** 按日升序序列；仅返回有事实的日期（补零由 service 层负责）。 */
  daySeries(
    fromDate: string,
    toDate: string,
    consumerName?: string,
  ): { usage_date: string; input: number; output: number; requests: number }[] {
    const where = consumerName
      ? `WHERE usage_date BETWEEN ? AND ? AND consumer_name=?`
      : `WHERE usage_date BETWEEN ? AND ?`
    const params = consumerName ? [fromDate, toDate, consumerName] : [fromDate, toDate]
    return this.db
      .prepare(
        `SELECT usage_date, SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(request_count) AS requests
         FROM daily_usage_rollups ${where}
         GROUP BY usage_date ORDER BY usage_date ASC`,
      )
      .all(...params) as { usage_date: string; input: number; output: number; requests: number }[]
  }

  /** 按日 × consumer 聚合序列（整体看板「各系统趋势」用）：日期升序、同日内 consumer 升序；仅返回有事实的组合。 */
  daySeriesByConsumer(
    fromDate: string,
    toDate: string,
  ): { usage_date: string; consumer_name: string; input: number; output: number; requests: number }[] {
    return this.db
      .prepare(
        `SELECT usage_date, consumer_name,
                SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(request_count) AS requests
         FROM daily_usage_rollups WHERE usage_date BETWEEN ? AND ?
         GROUP BY usage_date, consumer_name ORDER BY usage_date ASC, consumer_name ASC`,
      )
      .all(fromDate, toDate) as {
      usage_date: string
      consumer_name: string
      input: number
      output: number
      requests: number
    }[]
  }

  /** 按自然月序列；usage_date 归一为当月 '-01'，升序。 */
  monthSeries(
    fromDate: string,
    toDate: string,
    consumerName?: string,
  ): { usage_date: string; input: number; output: number; requests: number }[] {
    const where = consumerName
      ? `WHERE usage_date BETWEEN ? AND ? AND consumer_name=?`
      : `WHERE usage_date BETWEEN ? AND ?`
    const params = consumerName ? [fromDate, toDate, consumerName] : [fromDate, toDate]
    return this.db
      .prepare(
        `SELECT substr(usage_date,1,7)||'-01' AS usage_date,
                SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(request_count) AS requests
         FROM daily_usage_rollups ${where}
         GROUP BY substr(usage_date,1,7) ORDER BY usage_date ASC`,
      )
      .all(...params) as { usage_date: string; input: number; output: number; requests: number }[]
  }
}
