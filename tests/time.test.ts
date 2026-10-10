import { describe, test, expect } from 'vitest'
import { computeExpiresAt, isExpired } from '../src/lib/time'

describe('computeExpiresAt', () => {
  test('long → null', () => {
    expect(computeExpiresAt('long', null, 'Asia/Shanghai')).toBeNull()
  })

  test('short 日期按当天 23:59:59 (Asia/Shanghai) 转 UTC', () => {
    // 2026-10-20 23:59:59 +08:00 == 2026-10-20T15:59:59.000Z
    expect(computeExpiresAt('short', '2026-10-20', 'Asia/Shanghai')).toBe('2026-10-20T15:59:59.000Z')
  })

  test('short 完整 ISO 归一化到 UTC', () => {
    expect(computeExpiresAt('short', '2026-10-20T10:00:00+08:00', 'Asia/Shanghai')).toBe('2026-10-20T02:00:00.000Z')
  })

  test('short 缺 validTo 抛错', () => {
    expect(() => computeExpiresAt('short', null, 'Asia/Shanghai')).toThrow()
  })
})

describe('isExpired', () => {
  test('null 永不过期, 过去时刻过期, 未来未过期', () => {
    expect(isExpired(null, '2026-10-10T00:00:00.000Z')).toBe(false)
    expect(isExpired('2026-10-09T00:00:00.000Z', '2026-10-10T00:00:00.000Z')).toBe(true)
    expect(isExpired('2026-10-11T00:00:00.000Z', '2026-10-10T00:00:00.000Z')).toBe(false)
  })
})
