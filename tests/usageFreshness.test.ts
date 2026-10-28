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
  test('fresh → 无需警示（level none），文案含数据截至日', () => {
    const r = describeFreshness(base)
    expect(r.level).toBe('none')
    expect(r.text).toContain('2026-10-27')
  })

  test('fresh 且有 availableFrom → 文案标注可归档起始（更早不可恢复，非当期无用量）', () => {
    const r = describeFreshness({ ...base, status: 'fresh', availableFrom: '2026-09-13' })
    expect(r.level).toBe('none')
    expect(r.text).toContain('2026-09-13')
  })

  test('stale → 黄色警示（level warn），含数据截至与预期截至', () => {
    const r = describeFreshness({ ...base, status: 'stale', dataThrough: '2026-10-25', expectedThrough: '2026-10-27' })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('2026-10-25')
    expect(r.text).toContain('2026-10-27')
  })

  test('live-bootstrap → 黄色警示，标注回填中/展示实时数据', () => {
    const r = describeFreshness({ ...base, status: 'live-bootstrap', dataThrough: null, availableFrom: null })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('回填')
  })

  test('blocked 带 lastError → 红色警示（level error），透出阻断原因', () => {
    const r = describeFreshness({ ...base, status: 'blocked', lastError: '影子校验未通过' })
    expect(r.level).toBe('error')
    expect(r.text).toContain('影子校验未通过')
  })

  test('blocked 无 lastError → 仍 error，文案非空不崩溃', () => {
    const r = describeFreshness({ ...base, status: 'blocked', lastError: null })
    expect(r.level).toBe('error')
    expect(r.text.length).toBeGreaterThan(0)
  })

  test('stale 且 dataThrough 为 null → 用占位符「—」，不崩溃', () => {
    const r = describeFreshness({ ...base, status: 'stale', dataThrough: null })
    expect(r.level).toBe('warn')
    expect(r.text).toContain('—')
  })
})
