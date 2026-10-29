import { describe, test, expect } from 'vitest'
import { describeFreshness, type Freshness } from '../src/app/components/usage'

// 看板数据新鲜度提示的纯逻辑（不含 React），驱动「数据截至 / 回填中 / 已阻断」状态条。
const base: Freshness = {
  status: 'fresh',
  dataThrough: '2026-10-27',
  expectedThrough: '2026-10-27',
  availableFrom: '2026-09-13',
  lastSuccessAt: '2026-10-28T02:10:00.000Z',
  lastError: null,
}

describe('describeFreshness（看板数据新鲜度提示）', () => {
  test('fresh → 无需警示（level none），文案含数据截至日与可归档起始', () => {
    const r = describeFreshness(base)
    expect(r.level).toBe('none')
    expect(r.text).toContain('2026-10-27')
    expect(r.text).toContain('可归档起始')
  })

  test('fresh 且 availableFrom 为 null → 文案不出现「可归档起始」（无左端截断，避免误导）', () => {
    const r = describeFreshness({ ...base, status: 'fresh', availableFrom: null })
    expect(r.level).toBe('none')
    expect(r.text).not.toContain('可归档起始')
  })

  test('stale → 黄色警示（level warn），含数据截至/预期截至与左端截断标注', () => {
    const r = describeFreshness({ ...base, status: 'stale', dataThrough: '2026-10-25', expectedThrough: '2026-10-27' })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('2026-10-25')
    expect(r.text).toContain('2026-10-27')
    expect(r.text).toContain('不可恢复')
  })

  test('backfilling → 黄色警示，标注回填中/展示已归档数据', () => {
    const r = describeFreshness({ ...base, status: 'backfilling', dataThrough: '2026-10-20', expectedThrough: '2026-10-28' })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('回填中')
    expect(r.text).toContain('已归档数据')
    expect(r.text).toContain('2026-10-20')
  })

  test('backfilling 且 dataThrough=null → 文案含「暂无」，不出现 undefined', () => {
    const r = describeFreshness({ ...base, status: 'backfilling', dataThrough: null, availableFrom: null })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('暂无')
    expect(r.text).not.toContain('undefined')
  })

  test('blocked 带 lastError → 红色警示（level error），透出阻断原因与已归档数据口径', () => {
    const r = describeFreshness({ ...base, status: 'blocked', dataThrough: '2026-10-25', lastError: '影子校验未通过' })
    expect(r.level).toBe('error')
    expect(r.text).toContain('影子校验未通过')
    expect(r.text).toContain('已归档数据')
  })

  test('blocked 无 lastError → 仍 error，文案非空且不出现悬空「原因：」', () => {
    const r = describeFreshness({ ...base, status: 'blocked', dataThrough: '2026-10-25', lastError: null })
    expect(r.level).toBe('error')
    expect(r.text.length).toBeGreaterThan(0)
    expect(r.text).not.toContain('原因：')
  })

  test('stale 且 dataThrough 为 null → 用占位符「—」，不崩溃', () => {
    const r = describeFreshness({ ...base, status: 'stale', dataThrough: null })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('—')
  })

  test('未知 status → 保守警示（level warn），不失败开放为「正常」', () => {
    const r = describeFreshness({ ...base, status: 'weird' as Freshness['status'] })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('未知')
  })
})
