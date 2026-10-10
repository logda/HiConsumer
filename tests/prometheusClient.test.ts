import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PrometheusClient } from '../src/lib/metrics/prometheusClient'

const fx = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakeFetch(body: any, init: { ok?: boolean; status?: number } = {}) {
  const seen: string[] = []
  const f = (async (u: string) => {
    seen.push(u)
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      json: async () => body,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  }) as any
  return { f, seen }
}

describe('PrometheusClient', () => {
  test('query 打 /api/v1/query 且 url 编码 promql', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let seen: any
    const f = (async (u: any) => {
      seen = u
      return { ok: true, status: 200, json: async () => ({ data: { resultType: 'vector', result: [] } }) }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any
    await new PrometheusClient({ baseUrl: 'http://p', fetchImpl: f }).query('up')
    expect(seen).toContain('http://p/api/v1/query?')
    expect(decodeURIComponent(seen)).toContain('query=up')
  })

  test('query 解包信封返回 data', async () => {
    const { f } = fakeFetch(fx('prom-vector-single.json'))
    const data = await new PrometheusClient({ baseUrl: 'http://p', fetchImpl: f }).query('x')
    expect(data).toEqual({ resultType: 'vector', result: [{ metric: {}, value: [1790812800, '12345'] }] })
  })

  test('status != success 抛错', async () => {
    const { f } = fakeFetch({ status: 'error', errorType: 'bad_data', error: 'parse error' })
    await expect(new PrometheusClient({ baseUrl: 'http://p', fetchImpl: f }).query('x')).rejects.toThrow(
      /parse error/,
    )
  })

  test('HTTP 非 2xx 抛错', async () => {
    const { f } = fakeFetch({ status: 'success', data: {} }, { ok: false, status: 503 })
    await expect(new PrometheusClient({ baseUrl: 'http://p', fetchImpl: f }).query('x')).rejects.toThrow()
  })

  test('queryRange 打 /api/v1/query_range 且带 start/end/step', async () => {
    const { f, seen } = fakeFetch(fx('prom-matrix.json'))
    await new PrometheusClient({ baseUrl: 'http://p/', fetchImpl: f }).queryRange('up', '1790726400', '1790812800', '1d')
    expect(seen[0]).toContain('http://p/api/v1/query_range?')
    const decoded = decodeURIComponent(seen[0])
    expect(decoded).toContain('start=1790726400')
    expect(decoded).toContain('end=1790812800')
    expect(decoded).toContain('step=1d')
  })

  test('query 带 time 参数', async () => {
    const { f, seen } = fakeFetch(fx('prom-vector-single.json'))
    await new PrometheusClient({ baseUrl: 'http://p', fetchImpl: f }).query('up', '1790812800')
    expect(decodeURIComponent(seen[0])).toContain('time=1790812800')
  })
})
