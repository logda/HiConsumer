import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import {
  DailyUsageRepo,
  type DailyUsageFact,
} from '../src/lib/db/dailyUsage.repo'

function setup(): { db: DB; repo: DailyUsageRepo } {
  const db = openDb(':memory:')
  return { db, repo: new DailyUsageRepo(db) }
}

function fact(over: Partial<DailyUsageFact> = {}): DailyUsageFact {
  return {
    input_tokens: 10,
    output_tokens: 20,
    request_count: 3,
    service_duration_ms: 300,
    first_token_duration_ms: 90,
    ...over,
  } as DailyUsageFact
}

describe('DailyUsageRepo — 写入/台账/状态', () => {
  test('replaceDaily 幂等：同一天写两次，只剩最后一次，无重复行，返回行数正确', () => {
    const { db, repo } = setup()
    const d = '2026-10-01'
    const n1 = repo.replaceDaily(
      d,
      [
        { ...fact(), consumer_name: 'c1', model: 'm1', input_tokens: 1 },
        { ...fact(), consumer_name: 'c1', model: 'm2', input_tokens: 2 },
      ],
      '2026-10-02T00:00:00.000Z',
    )
    expect(n1).toBe(2)
    const n2 = repo.replaceDaily(
      d,
      [{ ...fact(), consumer_name: 'c1', model: 'm1', input_tokens: 99 }],
      '2026-10-02T01:00:00.000Z',
    )
    expect(n2).toBe(1)
    const rows = db
      .prepare(`SELECT consumer_name, model, input_tokens FROM daily_usage_rollups WHERE usage_date=? ORDER BY model`)
      .all(d) as { model: string; input_tokens: number }[]
    expect(rows.length).toBe(1)
    expect(rows[0].model).toBe('m1')
    expect(rows[0].input_tokens).toBe(99)
    // 台账记为 success，row_count 反映最后一次
    const run = repo.getRun(d)!
    expect(run.status).toBe('success')
    expect(run.row_count).toBe(1)
  })

  test('replaceDaily 空数组 → success 且 row_count=0（合法零数据日）', () => {
    const { repo } = setup()
    const n = repo.replaceDaily('2026-10-03', [], '2026-10-04T00:00:00.000Z')
    expect(n).toBe(0)
    const run = repo.getRun('2026-10-03')!
    expect(run.status).toBe('success')
    expect(run.row_count).toBe(0)
    expect(run.completed_at).toBe('2026-10-04T00:00:00.000Z')
  })

  test('markRunFailed 递增 attempt_count 并写 last_error / status', () => {
    const { repo } = setup()
    const d = '2026-10-05'
    repo.markRunFailed(d, 'failed', 'boom', '2026-10-06T00:00:00.000Z')
    let run = repo.getRun(d)!
    expect(run.status).toBe('failed')
    expect(run.attempt_count).toBe(1)
    expect(run.last_error).toBe('boom')
    repo.markRunFailed(d, 'failed', 'boom2', '2026-10-06T01:00:00.000Z')
    run = repo.getRun(d)!
    expect(run.attempt_count).toBe(2)
    expect(run.last_error).toBe('boom2')
  })

  test('markRunFailed 支持 source_unavailable 状态', () => {
    const { repo } = setup()
    repo.markRunFailed('2026-10-06', 'source_unavailable', 'out of retention', 't')
    const run = repo.getRun('2026-10-06')!
    expect(run.status).toBe('source_unavailable')
    expect(run.last_error).toBe('out of retention')
  })

  test('replaceDaily 成功后 markRunFailed 会覆盖为 failed', () => {
    const { repo } = setup()
    const d = '2026-10-07'
    repo.replaceDaily(d, [{ ...fact(), consumer_name: 'c', model: 'm' }], 't1')
    expect(repo.getRun(d)!.status).toBe('success')
    repo.markRunFailed(d, 'failed', 'retry failed', 't2')
    expect(repo.getRun(d)!.status).toBe('failed')
  })

  test('missingDates 只返回 [from,to] 内无 success 台账的日期，升序', () => {
    const { repo } = setup()
    repo.replaceDaily('2026-10-02', [], 't')
    repo.replaceDaily('2026-10-04', [], 't')
    // 10-03 仅有失败台账，仍算缺失
    repo.markRunFailed('2026-10-03', 'failed', 'x', 't')
    const missing = repo.missingDates('2026-10-01', '2026-10-05')
    expect(missing).toEqual(['2026-10-01', '2026-10-03', '2026-10-05'])
  })

  test('missingDates 全部 success → 空数组', () => {
    const { repo } = setup()
    repo.replaceDaily('2026-10-01', [], 't')
    repo.replaceDaily('2026-10-02', [], 't')
    expect(repo.missingDates('2026-10-01', '2026-10-02')).toEqual([])
  })

  test('dataThrough / availableFrom：无 success → null；有则返回边界', () => {
    const { repo } = setup()
    expect(repo.dataThrough()).toBeNull()
    expect(repo.availableFrom()).toBeNull()
    repo.replaceDaily('2026-10-05', [], 't')
    repo.replaceDaily('2026-10-01', [], 't')
    repo.replaceDaily('2026-10-09', [], 't')
    expect(repo.dataThrough()).toBe('2026-10-09')
    expect(repo.availableFrom()).toBe('2026-10-01')
  })

  test('listRuns 返回全部台账', () => {
    const { repo } = setup()
    repo.replaceDaily('2026-10-01', [], 't')
    repo.markRunFailed('2026-10-02', 'failed', 'e', 't')
    const runs = repo.listRuns()
    expect(runs.length).toBe(2)
    expect(runs.map((r) => r.usage_date).sort()).toEqual(['2026-10-01', '2026-10-02'])
  })

  test('getState 首次惰性插入 pending / id=1', () => {
    const { repo } = setup()
    const st = repo.getState()
    expect(st.id).toBe(1)
    expect(st.bootstrap_status).toBe('pending')
  })

  test('setState 局部更新并刷新 updated_at', () => {
    const { repo } = setup()
    repo.getState() // 确保行存在
    repo.setState(
      { bootstrap_status: 'running', data_through: '2026-10-05', actual_backfill_days: 45 },
      '2026-10-06T02:10:00.000Z',
    )
    const st = repo.getState()
    expect(st.bootstrap_status).toBe('running')
    expect(st.data_through).toBe('2026-10-05')
    expect(st.actual_backfill_days).toBe(45)
    expect(st.updated_at).toBe('2026-10-06T02:10:00.000Z')
  })

  test('setState 支持 null 值与多类型字段', () => {
    const { repo } = setup()
    repo.getState()
    repo.setState({ current_job_type: 'bootstrap', job_from: '2026-09-01', job_to: '2026-10-01', last_error: null }, 't1')
    let st = repo.getState()
    expect(st.current_job_type).toBe('bootstrap')
    expect(st.job_from).toBe('2026-09-01')
    expect(st.last_error).toBeNull()
    repo.setState({ current_job_type: null, bootstrap_status: 'complete' }, 't2')
    st = repo.getState()
    expect(st.current_job_type).toBeNull()
    expect(st.bootstrap_status).toBe('complete')
  })
})

// 造数：3 个自然日（跨 9/10 月）× 2 consumer × 2 model，每事实 input=1/output=2/request=1。
// 日期选 2026-09-30 / 2026-10-01 / 2026-10-02 以验证 monthSeries 跨月分组。
const DAYS = ['2026-09-30', '2026-10-01', '2026-10-02']
const CONSUMERS = ['c1', 'c2']
const MODELS = ['m1', 'm2']

function seed(repo: DailyUsageRepo): void {
  for (const d of DAYS) {
    const facts: DailyUsageFact[] = []
    for (const c of CONSUMERS) {
      for (const m of MODELS) {
        facts.push({
          usage_date: d,
          consumer_name: c,
          model: m,
          input_tokens: 1,
          output_tokens: 2,
          request_count: 1,
          service_duration_ms: 100,
          first_token_duration_ms: 30,
        })
      }
    }
    repo.replaceDaily(d, facts, `${d}T23:00:00.000Z`)
  }
}

describe('DailyUsageRepo — 聚合查询', () => {
  test('sumWindow 全量与按 consumer 过滤求和正确', () => {
    const { repo } = setup()
    seed(repo)
    const all = repo.sumWindow('2026-09-01', '2026-10-31')
    // 12 事实
    expect(all).toEqual({ input: 12, output: 24, requests: 12, serviceMs: 1200, firstMs: 360 })
    const c1 = repo.sumWindow('2026-09-01', '2026-10-31', 'c1')
    // 6 事实
    expect(c1).toEqual({ input: 6, output: 12, requests: 6, serviceMs: 600, firstMs: 180 })
  })

  test('sumWindow 空窗口返回全 0', () => {
    const { repo } = setup()
    seed(repo)
    expect(repo.sumWindow('2026-11-01', '2026-11-30')).toEqual({
      input: 0,
      output: 0,
      requests: 0,
      serviceMs: 0,
      firstMs: 0,
    })
  })

  test('byModel 按 model 聚合正确、稳定序', () => {
    const { repo } = setup()
    seed(repo)
    const rows = repo.byModel('2026-09-01', '2026-10-31')
    expect(rows).toEqual([
      { model: 'm1', input: 6, output: 12, requests: 6 },
      { model: 'm2', input: 6, output: 12, requests: 6 },
    ])
    const c2 = repo.byModel('2026-09-01', '2026-10-31', 'c2')
    expect(c2).toEqual([
      { model: 'm1', input: 3, output: 6, requests: 3 },
      { model: 'm2', input: 3, output: 6, requests: 3 },
    ])
  })

  test('byConsumer token=input+output, requests=request_count', () => {
    const { repo } = setup()
    seed(repo)
    const byTok = repo.byConsumer('2026-09-01', '2026-10-31', 'token')
    expect(byTok).toEqual([
      { consumer_name: 'c1', total: 18 },
      { consumer_name: 'c2', total: 18 },
    ])
    const byReq = repo.byConsumer('2026-09-01', '2026-10-31', 'requests')
    expect(byReq).toEqual([
      { consumer_name: 'c1', total: 6 },
      { consumer_name: 'c2', total: 6 },
    ])
  })

  test('daySeries 升序按日，仅返回有事实的日期', () => {
    const { repo } = setup()
    seed(repo)
    const series = repo.daySeries('2026-09-01', '2026-10-31')
    expect(series).toEqual([
      { usage_date: '2026-09-30', input: 4, output: 8, requests: 4 },
      { usage_date: '2026-10-01', input: 4, output: 8, requests: 4 },
      { usage_date: '2026-10-02', input: 4, output: 8, requests: 4 },
    ])
    // 过滤 consumer 后每日减半
    expect(repo.daySeries('2026-09-01', '2026-10-31', 'c1')).toEqual([
      { usage_date: '2026-09-30', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-01', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-02', input: 2, output: 4, requests: 2 },
    ])
  })

  test('daySeriesByConsumer 按日×consumer 聚合（同日同 consumer 多模型归并），日升序、日内 consumer 升序', () => {
    const { repo } = setup()
    seed(repo) // 每日 2 consumer × 2 model，各模型 input=1/output=2/request=1
    const series = repo.daySeriesByConsumer('2026-09-01', '2026-10-31')
    expect(series).toEqual([
      { usage_date: '2026-09-30', consumer_name: 'c1', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-09-30', consumer_name: 'c2', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-01', consumer_name: 'c1', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-01', consumer_name: 'c2', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-02', consumer_name: 'c1', input: 2, output: 4, requests: 2 },
      { usage_date: '2026-10-02', consumer_name: 'c2', input: 2, output: 4, requests: 2 },
    ])
    // 区间外 → 空
    expect(repo.daySeriesByConsumer('2026-11-01', '2026-11-30')).toEqual([])
  })

  test('monthSeries 跨月分组，usage_date 归一为当月 -01', () => {
    const { repo } = setup()
    seed(repo)
    const series = repo.monthSeries('2026-09-01', '2026-10-31')
    expect(series).toEqual([
      { usage_date: '2026-09-01', input: 4, output: 8, requests: 4 },
      { usage_date: '2026-10-01', input: 8, output: 16, requests: 8 },
    ])
  })
})
