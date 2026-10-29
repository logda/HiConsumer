import { describe, expect, it } from 'vitest'
import { fmtDuration, fmtTime, parseDetail } from '@/app/admin/rollups/format'

/**
 * 看板纯展示函数（spec §6.3）：耗时分档边界、UTC 标注、detail 脏数据降级。
 * 页面组件本身无自动化测试（spec §8 无组件测试基础设施），此处只覆盖可纯函数化的逻辑。
 */

describe('fmtTime', () => {
  it('标注 UTC 并截到秒', () => {
    expect(fmtTime('2026-10-29T08:40:10.645Z')).toBe('2026-10-29 08:40:10 UTC')
  })
  it('空值显示破折号', () => {
    expect(fmtTime(null)).toBe('—')
  })
})

describe('fmtDuration', () => {
  it('未结束（finished_at 为 NULL）显示进行中', () => {
    expect(fmtDuration('2026-10-29T08:00:00.000Z', null)).toBe('进行中')
  })
  it('亚秒任务取整为 0s', () => {
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T08:00:00.035Z')).toBe('0s')
  })
  it('秒档边界：59s 仍走秒档，60s 进分档', () => {
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T08:00:59.000Z')).toBe('59s')
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T08:01:00.000Z')).toBe('1m 0s')
  })
  it('分档边界：3599s → 59m 59s，3600s → 1h 0m', () => {
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T08:59:59.000Z')).toBe('59m 59s')
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T09:00:00.000Z')).toBe('1h 0m')
  })
  it('小时档丢弃余秒：1h 2m 30s → 1h 2m', () => {
    expect(fmtDuration('2026-10-29T08:00:00.000Z', '2026-10-29T09:02:30.000Z')).toBe('1h 2m')
  })
  it('结束早于开始（时钟回拨）夹为 0s', () => {
    expect(fmtDuration('2026-10-29T08:00:10.000Z', '2026-10-29T08:00:00.000Z')).toBe('0s')
  })
  it('时间戳不可解析显示破折号，不输出 NaN', () => {
    expect(fmtDuration('not-a-date', '2026-10-29T08:00:00.000Z')).toBe('—')
    expect(fmtDuration('2026-10-29T08:00:00.000Z', 'not-a-date')).toBe('—')
  })
})

describe('parseDetail', () => {
  it('解析完整快照', () => {
    const raw = JSON.stringify({
      failedDates: ['2026-10-01', '2026-10-02'],
      failedTotal: 12,
      unavailableDates: ['2026-09-01'],
      unavailableTotal: 1,
    })
    expect(parseDetail(raw)).toEqual({
      failedDates: ['2026-10-01', '2026-10-02'],
      failedTotal: 12,
      unavailableDates: ['2026-09-01'],
      unavailableTotal: 1,
    })
  })
  it('总数缺失时回退为清单长度', () => {
    const raw = JSON.stringify({ failedDates: ['2026-10-01'], unavailableDates: [] })
    expect(parseDetail(raw)).toEqual({
      failedDates: ['2026-10-01'],
      failedTotal: 1,
      unavailableDates: [],
      unavailableTotal: 0,
    })
  })
  it('NULL / 空串返回 null', () => {
    expect(parseDetail(null)).toBeNull()
    expect(parseDetail('')).toBeNull()
  })
  it('非法 JSON 返回 null 而非抛错', () => {
    expect(parseDetail('{oops')).toBeNull()
  })
  it('结构缺失（日期字段非数组）返回 null', () => {
    expect(parseDetail(JSON.stringify({ failedDates: 'x', unavailableDates: [] }))).toBeNull()
    expect(parseDetail(JSON.stringify({ foo: 1 }))).toBeNull()
  })
})
