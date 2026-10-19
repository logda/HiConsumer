/**
 * 进程内短 TTL 用量查询缓存装饰器。
 *
 * 包装 PrometheusClient（实现 PromPort），对 query/queryRange 结果按参数做键缓存：
 * TTL 内命中直接返回，过期则重查底层并写入；写入时顺带淘汰过期键，避免 Map 无界增长。
 * 单副本部署下进程内缓存即可（Global Constraint：单副本），ttlSec<=0 时完全直通不缓存。
 */
import type { PromData } from './prometheusClient'
import type { PromPort } from './metricsService'

interface Entry {
  /** 写入时刻（由注入的 now() 提供，测试可固定时钟）。 */
  at: number
  data: PromData
}

export class CachingPromClient implements PromPort {
  private readonly cache = new Map<string, Entry>()

  constructor(
    private readonly inner: PromPort,
    private readonly ttlSec: number,
    private readonly now: () => number = Date.now,
  ) {}

  async query(promql: string, time?: string): Promise<PromData> {
    return this.wrap(`q|${promql}|${time ?? ''}`, () => this.inner.query(promql, time))
  }

  async queryRange(promql: string, start: string, end: string, step: string): Promise<PromData> {
    return this.wrap(`qr|${promql}|${start}|${end}|${step}`, () =>
      this.inner.queryRange(promql, start, end, step),
    )
  }

  /** ttl<=0 直通；命中且未过期返回缓存，否则查底层、写入并顺带淘汰过期键。 */
  private async wrap(key: string, load: () => Promise<PromData>): Promise<PromData> {
    if (this.ttlSec <= 0) return load()
    const now = this.now()
    const ttlMs = this.ttlSec * 1000
    const hit = this.cache.get(key)
    if (hit && now - hit.at < ttlMs) return hit.data
    const data = await load()
    this.cache.set(key, { at: now, data })
    for (const [k, e] of this.cache) {
      if (now - e.at >= ttlMs) this.cache.delete(k)
    }
    return data
  }
}
