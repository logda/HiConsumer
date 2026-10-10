/**
 * Prometheus HTTP API 客户端（只读）。
 * 打 GET {baseUrl}/api/v1/query 与 /api/v1/query_range，解包统一信封
 * `{status:'success', data:{resultType, result}}` → 直接返回 data。
 */

/** Prometheus 查询失败（HTTP 非 2xx，或信封 status != 'success'）。 */
export class PrometheusError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'PrometheusError'
  }
}

export interface PrometheusClientOptions {
  baseUrl: string
  fetchImpl?: typeof fetch
}

export class PrometheusClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch

  constructor(opts: PrometheusClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  /** 即时查询。time 可选（RFC3339 或 unix 秒）。返回解包后的 data。 */
  async query(promql: string, time?: string): Promise<PromData> {
    const params = new URLSearchParams({ query: promql })
    if (time) params.set('time', time)
    return this.get('/api/v1/query', params)
  }

  /** 区间查询。start/end 为 unix 秒或 RFC3339，step 如 '1d'。返回解包后的 data。 */
  async queryRange(promql: string, start: string, end: string, step: string): Promise<PromData> {
    const params = new URLSearchParams({ query: promql, start, end, step })
    return this.get('/api/v1/query_range', params)
  }

  private async get(path: string, params: URLSearchParams): Promise<PromData> {
    const url = `${this.baseUrl}${path}?${params.toString()}`
    const res = await this.fetchImpl(url)
    const body = (await res.json()) as PromEnvelope
    // HTTP 失败，或信封显式声明非 success → 抛错（真实 Prom 恒有 status 字段；
    // 极简 fake 可能省略 status，此时仅在 !res.ok 时判失败）。
    if (!res.ok || (body.status !== undefined && body.status !== 'success')) {
      throw new PrometheusError(body.error ?? `prometheus query failed (${res.status})`, res.status)
    }
    return body.data
  }
}

/** Prometheus 统一响应信封。 */
export interface PromEnvelope {
  status?: string
  data: PromData
  errorType?: string
  error?: string
}

/** 解包后的 data：vector（即时）或 matrix（区间）。 */
export interface PromData {
  resultType: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: PromSeries[]
}

export interface PromSeries {
  metric: Record<string, string>
  /** vector: [unixTs, "value"] */
  value?: [number, string]
  /** matrix: [[unixTs, "value"], ...] */
  values?: [number, string][]
}
