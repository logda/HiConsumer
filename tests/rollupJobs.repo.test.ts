import { beforeEach, describe, expect, test } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { RollupJobsRepo, type RollupJobDetail } from '../src/lib/db/rollupJobs.repo'

let db: DB
let jobs: RollupJobsRepo

beforeEach(() => {
  db = openDb(':memory:')
  jobs = new RollupJobsRepo(db)
})

/** 便捷种子：插入一行 running，返回 id。 */
function seedRunning(over: Partial<Parameters<RollupJobsRepo['insertRunning']>[0]> = {}): number {
  return jobs.insertRunning({
    jobType: 'manual',
    actor: 'admin',
    from: '2026-10-23',
    to: '2026-10-27',
    totalDays: 5,
    startedAt: '2026-10-28T02:00:00.000Z',
    ...over,
  })
}

const PAGE = { limit: 20, offset: 0 }

describe('RollupJobsRepo', () => {
  test('insertRunning 返回自增 id，行为 running、finished_at NULL、计数全 0', () => {
    const id1 = seedRunning()
    const id2 = seedRunning({ jobType: 'retry', actor: 'system', startedAt: '2026-10-28T03:00:00.000Z' })
    expect(id2).toBe(id1 + 1)
    const rows = jobs.listJobs(PAGE)
    expect(rows).toHaveLength(2)
    // listJobs 按 started_at DESC → 第一行是 id2
    const row = rows.find((r) => r.id === id1)!
    expect(row.status).toBe('running')
    expect(row.finished_at).toBeNull()
    expect(row.succeeded).toBe(0)
    expect(row.failed).toBe(0)
    expect(row.unavailable).toBe(0)
    expect(row.error).toBeNull()
    expect(row.detail).toBeNull()
    expect(row.job_type).toBe('manual')
    expect(row.actor).toBe('admin')
    expect(row.from_date).toBe('2026-10-23')
    expect(row.to_date).toBe('2026-10-27')
    expect(row.total_days).toBe(5)
  })

  test('finalize 写终态：计数/error/detail(JSON 文本)/finished_at/updated_at', () => {
    const id = seedRunning()
    const detail: RollupJobDetail = {
      failedDates: ['2026-10-24'],
      failedTotal: 1,
      unavailableDates: [],
      unavailableTotal: 0,
    }
    jobs.finalize(id, {
      status: 'partial',
      succeeded: 3,
      failed: 2,
      unavailable: 0,
      error: '手工重建有 2 日采集失败',
      detail,
      finishedAt: '2026-10-29T02:00:00.000Z',
    })
    const row = jobs.listJobs(PAGE)[0]
    expect(row.id).toBe(id)
    expect(row.status).toBe('partial')
    expect(row.succeeded).toBe(3)
    expect(row.failed).toBe(2)
    expect(row.error).toBe('手工重建有 2 日采集失败')
    expect(JSON.parse(row.detail!)).toEqual(detail)
    expect(row.finished_at).toBe('2026-10-29T02:00:00.000Z')
    expect(row.updated_at).toBe('2026-10-29T02:00:00.000Z')
  })

  test('finalize detail=null 存 NULL', () => {
    const id = seedRunning()
    jobs.finalize(id, {
      status: 'success',
      succeeded: 5,
      failed: 0,
      unavailable: 0,
      error: null,
      detail: null,
      finishedAt: '2026-10-29T02:00:00.000Z',
    })
    expect(jobs.listJobs(PAGE)[0].detail).toBeNull()
  })

  test('listJobs 按 started_at DESC, id DESC 排序；type/status 过滤；limit/offset 分页', () => {
    const a = seedRunning({ startedAt: '2026-10-28T01:00:00.000Z' })
    const b = seedRunning({ jobType: 'scheduled', actor: 'system', startedAt: '2026-10-28T02:00:00.000Z' })
    const c = seedRunning({ startedAt: '2026-10-28T03:00:00.000Z' })
    jobs.finalize(b, {
      status: 'success',
      succeeded: 7,
      failed: 0,
      unavailable: 0,
      error: null,
      detail: null,
      finishedAt: '2026-10-28T02:10:00.000Z',
    })

    // 排序：started_at DESC → c,b,a；同 started_at 时 id DESC（见下一用例）
    expect(jobs.listJobs(PAGE).map((r) => r.id)).toEqual([c, b, a])
    // 类型过滤
    expect(jobs.listJobs({ type: 'manual', ...PAGE }).map((r) => r.id)).toEqual([c, a])
    // 状态过滤
    expect(jobs.listJobs({ status: 'success', ...PAGE }).map((r) => r.id)).toEqual([b])
    expect(jobs.listJobs({ status: 'running', ...PAGE })).toHaveLength(2)
    // 组合过滤
    expect(jobs.listJobs({ type: 'scheduled', status: 'running', ...PAGE })).toHaveLength(0)
    // 分页：第 2 页（每页 1）拿到第 2 新的行
    expect(jobs.listJobs({ limit: 1, offset: 1 }).map((r) => r.id)).toEqual([b])
    // countJobs 与过滤一致
    expect(jobs.countJobs({})).toBe(3)
    expect(jobs.countJobs({ type: 'manual' })).toBe(2)
    expect(jobs.countJobs({ status: 'running' })).toBe(2)
  })

  test('同 started_at 时按 id DESC 稳定排序', () => {
    const a = seedRunning({ startedAt: '2026-10-28T05:00:00.000Z' })
    const b = seedRunning({ startedAt: '2026-10-28T05:00:00.000Z' })
    expect(jobs.listJobs(PAGE).map((r) => r.id)).toEqual([b, a])
  })

  test('markOrphansFailed 只改 running 行，返回受影响行数', () => {
    const orphan = seedRunning({ startedAt: '2026-10-28T01:00:00.000Z' })
    const done = seedRunning({ startedAt: '2026-10-28T02:00:00.000Z' })
    jobs.finalize(done, {
      status: 'success',
      succeeded: 5,
      failed: 0,
      unavailable: 0,
      error: null,
      detail: null,
      finishedAt: '2026-10-28T02:30:00.000Z',
    })

    const changed = jobs.markOrphansFailed('进程重启中断（自动标记）', '2026-10-29T00:00:00.000Z')
    expect(changed).toBe(1)

    const orphanRow = jobs.listJobs(PAGE).find((r) => r.id === orphan)!
    expect(orphanRow.status).toBe('failed')
    expect(orphanRow.error).toBe('进程重启中断（自动标记）')
    expect(orphanRow.finished_at).toBe('2026-10-29T00:00:00.000Z')
    expect(orphanRow.updated_at).toBe('2026-10-29T00:00:00.000Z')

    const doneRow = jobs.listJobs(PAGE).find((r) => r.id === done)!
    expect(doneRow.status).toBe('success')
    expect(doneRow.error).toBeNull()
    expect(doneRow.finished_at).toBe('2026-10-28T02:30:00.000Z')
  })

  test('markOrphansFailed 无孤儿行时返回 0', () => {
    expect(jobs.markOrphansFailed('进程重启中断（自动标记）', '2026-10-29T00:00:00.000Z')).toBe(0)
  })
})
