import { describe, test, expect } from 'vitest'
import { CachingPromClient } from '../src/lib/metrics/cachingProm'
import type { PromData } from '../src/lib/metrics/prometheusClient'
// 注：返回值显式标注 PromData，使 `value: [1, v]` 按元组 [number,string] 做上下文推断
// （否则数组字面量会宽化为 (string|number)[] 而与 PromSeries.value 不兼容）；测试值/断言不变。
const data = (v: string): PromData => ({ resultType: 'vector', result: [{ metric: {}, value: [1, v] }] })
function inner() { let n = 0; return { n: () => n, query: async () => { n++; return data('1') }, queryRange: async () => { n++; return { resultType: 'matrix', result: [] } } } }
describe('CachingPromClient', () => {
  test('TTL 内命中缓存(底层只调一次)', async () => {
    const i = inner(); let t = 0; const c = new CachingPromClient(i, 60, () => t)
    await c.query('q1'); await c.query('q1'); expect(i.n()).toBe(1)
  })
  test('过期后重查', async () => {
    const i = inner(); let t = 0; const c = new CachingPromClient(i, 60, () => t)
    await c.query('q1'); t = 61_000; await c.query('q1'); expect(i.n()).toBe(2)
  })
  test('ttl=0 直通不缓存', async () => {
    const i = inner(); const c = new CachingPromClient(i, 0)
    await c.query('q1'); await c.query('q1'); expect(i.n()).toBe(2)
  })
  test('不同 promql / queryRange 参数不串缓存', async () => {
    const i = inner(); const c = new CachingPromClient(i, 60, () => 0)
    await c.query('q1'); await c.query('q2'); await c.queryRange('q1', '1', '2', '1d'); expect(i.n()).toBe(3)
  })
})
