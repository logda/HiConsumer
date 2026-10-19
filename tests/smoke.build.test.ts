import { describe, test, expect } from 'vitest'
import { bucketByMonth } from '../src/app/components/usage'
import { ApiError } from '../src/app/components/api'

// 前端以 `next build` 为主要验证（见 Task14 Step3）；此处对可单测的纯逻辑做冒烟。
describe('bucketByMonth（月视图聚合）', () => {
  test('按自然月求和并升序', () => {
    const out = bucketByMonth([
      { ts: '2026-10-02T00:00:00.000Z', input: 3, output: 1, requests: 2 },
      { ts: '2026-09-30T00:00:00.000Z', input: 5, output: 2, requests: 4 },
      { ts: '2026-10-15T00:00:00.000Z', input: 4, output: 0, requests: 3 },
    ])
    expect(out).toEqual([
      { month: '2026-09', input: 5, output: 2, requests: 4 },
      { month: '2026-10', input: 7, output: 1, requests: 5 },
    ])
  })

  test('空输入→空数组', () => {
    expect(bucketByMonth([])).toEqual([])
  })
})

describe('ApiError', () => {
  test('携带 status 与文案', () => {
    const e = new ApiError(401, '未授权')
    expect(e.status).toBe(401)
    expect(e.message).toBe('未授权')
    expect(e).toBeInstanceOf(Error)
  })
})
