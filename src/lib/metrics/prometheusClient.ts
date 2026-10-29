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
  /** 出站超时（毫秒，I2）：缺省 30s；慢环境可经 PROM_TIMEOUT_MS 调大。超时抛错，由调用方（采集器/影子校验）自行处置。 */
  timeoutMs?: number
}

export class PrometheusClient {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(opts: PrometheusClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 30_000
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
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) })
    // 网关/LB 可能返回 502/504 HTML 或空体，json() 会抛 SyntaxError；
    // 兑底后统一按 HTTP 状态/信封判错，避免裸 SyntaxError 洄没真实原因。
    let body: Partial<PromEnvelope> = {}
    try {
      body = (await res.json()) as PromEnvelope
    } catch {
      // 非 JSON 响应体，交由下面按 HTTP 状态判错
    }
    // HTTP 失败，或信封显式声明非 success → 抛错（真实 Prom 恒有 status 字段；
    // 极简 fake 可能省略 status，此时仅在 !res.ok 时判失败）。
    if (!res.ok || (body.status !== undefined && body.status !== 'success')) {
      throw new PrometheusError(body.error ?? `prometheus query failed (${res.status})`, res.status)
    }
    return body.data ?? { resultType: '', result: [] }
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
  result: PromSeries[]
}

export interface PromSeries {
  metric: Record<string, string>
  /** vector: [unixTs, "value"] */
  value?: [number, string]
  /** matrix: [[unixTs, "value"], ...] */
  values?: [number, string][]
}
