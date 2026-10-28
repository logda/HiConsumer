import { describe, test, expect, vi } from 'vitest'

import { parseRetentionDays, createPrometheusRetentionProbe } from '../src/lib/metrics/retentionProbe'

/** 构造假 fetch：ok 决定 HTTP 状态，body 为 json() 结果，jsonThrows 模拟非 JSON 响应体。 */
function fakeFetch(opts: { ok: boolean; body?: unknown; jsonThrows?: boolean }): typeof fetch {
  return vi.fn(async () => ({
    ok: opts.ok,
    json: async () => {
      if (opts.jsonThrows) throw new SyntaxError('bad json')
      return opts.body
    },
  })) as unknown as typeof fetch
}

describe('parseRetentionDays — Prometheus storageRetention 时长串 → 天', () => {
  test('单一单位换算为天（向下取整，ms 用除法避免倒数乘法浮点误差）', () => {
    expect(parseRetentionDays('5184000000ms')).toBe(60) // = 60d
    expect(parseRetentionDays('45d')).toBe(45)
    expect(parseRetentionDays('15d')).toBe(15)
    expect(parseRetentionDays('1w')).toBe(7)
    expect(parseRetentionDays('24h')).toBe(1)
    expect(parseRetentionDays(' 45d ')).toBe(45) // 前后空白容错
  })

  test('复合 model.Duration 逐段累加（runtimeinfo 可返回 8w4d/1y2w 等，M-3）', () => {
    expect(parseRetentionDays('8w4d')).toBe(60) // Prometheus 60d 的复合写法
    expect(parseRetentionDays('2w')).toBe(14)
    expect(parseRetentionDays('1w2d')).toBe(9)
    expect(parseRetentionDays('1y2w')).toBe(379) // 365 + 14
    expect(parseRetentionDays('15d12h')).toBe(15) // 15.5d 向下取整
    expect(parseRetentionDays('1d12h')).toBe(1) // 1.5d → 1
  })

  test('不足 1 天 / 非法 / 空 / 段间杂字符 → null（best-effort，交回退到 configured）', () => {
    expect(parseRetentionDays('30m')).toBeNull() // 0.02d < 1
    expect(parseRetentionDays('0d')).toBeNull()
    expect(parseRetentionDays('1h30m')).toBeNull() // 复合但合计 0.0625d < 1
    expect(parseRetentionDays('abc')).toBeNull() // 无任何合法段
    expect(parseRetentionDays('')).toBeNull()
    expect(parseRetentionDays('15dx')).toBeNull() // 尾部杂字符
    expect(parseRetentionDays('x15d')).toBeNull() // 首部杂字符
    expect(parseRetentionDays('1d 2d')).toBeNull() // 段间空白（model.Duration 不留空白）
  })
})

describe('createPrometheusRetentionProbe — runtimeinfo 探测（best-effort，失败→null）', () => {
  test('2xx + storageRetention → 解析天数，并打正确 runtimeinfo URL（去尾斜杠 + 带超时 signal）', async () => {
    const f = fakeFetch({ ok: true, body: { status: 'success', data: { storageRetention: '45d' } } })
    const probe = createPrometheusRetentionProbe('http://prom/', f)
    await expect(probe.probe()).resolves.toBe(45)
    expect(f).toHaveBeenCalledWith(
      'http://prom/api/v1/status/runtimeinfo',
      expect.objectContaining({ signal: expect.anything() }),
    )
  })

  test('ms 形态 storageRetention → 换算天', async () => {
    const f = fakeFetch({ ok: true, body: { data: { storageRetention: '5184000000ms' } } })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBe(60)
  })

  test('非 2xx → null（不读 body）', async () => {
    const f = fakeFetch({ ok: false, body: {} })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('2xx 但缺 data.storageRetention → null', async () => {
    const f = fakeFetch({ ok: true, body: { data: {} } })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('storageRetention 不可解析（复合时长）→ null', async () => {
    const f = fakeFetch({ ok: true, body: { data: { storageRetention: '1h30m' } } })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('fetch 抛错（网络/DNS）→ null', async () => {
    const f = vi.fn(async () => {
      throw new Error('ENOTFOUND')
    }) as unknown as typeof fetch
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('响应体非 JSON（json() 抛错）→ null', async () => {
    const f = fakeFetch({ ok: true, jsonThrows: true })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('探测超时（AbortSignal.timeout → fetch reject TimeoutError）→ null', async () => {
    const f = vi.fn(async () => {
      throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })
    }) as unknown as typeof fetch
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('storageRetention 为非字符串（如数字 45）→ null（typeof 守卫）', async () => {
    const f = fakeFetch({ ok: true, body: { data: { storageRetention: 45 } } })
    await expect(createPrometheusRetentionProbe('http://prom', f).probe()).resolves.toBeNull()
  })

  test('错误信封（status:error / data:null / 缺 data）→ null', async () => {
    const f1 = fakeFetch({ ok: true, body: { status: 'error', data: null } })
    await expect(createPrometheusRetentionProbe('http://prom', f1).probe()).resolves.toBeNull()
    const f2 = fakeFetch({ ok: true, body: { status: 'error' } })
    await expect(createPrometheusRetentionProbe('http://prom', f2).probe()).resolves.toBeNull()
  })
})
