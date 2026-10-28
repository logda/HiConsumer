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
