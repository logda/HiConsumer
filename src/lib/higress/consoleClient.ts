/**
 * Higress Console 客户端 —— 对 Console REST `/v1/consumers` 的薄封装。
 *
 * 契约依据 higress-console(main) 源码校准，详见 SDD ledger Ruling#8~#12：
 *  - POST /v1/consumers  body: {name, credentials:[{type:"key-auth", source, key?, values:[secret]}]}
 *  - 响应统一信封 {success, message, data}；list 为 PaginatedResponse(data 是数组)
 *  - addOrUpdate 对已存在 name 静默 upsert（不返回 409），重名预检交调用方(Task8)
 *  - delete 返回 204；404 亦视为成功 no-op
 *
 * 所有 wire 细节（尤其字段映射）集中在 toConsoleConsumerPayload / unwrap，
 * 若 Task0 实跑 fixture 与本处不符，仅需改这里。
 */

/** 409 冲突（前向兼容防御；当前 console 版本重名走 upsert 不会触发）。 */
export class ConsumerConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConsumerConflictError'
  }
}

/** 非 2xx（除已特殊处理的 404/409）或 HTTP 200 但信封 success=false 时抛出，携带 status 与响应体。 */
export class HigressConsoleError extends Error {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown) {
    const msg = body && typeof body === 'object' && 'message' in body ? (body as { message?: unknown }).message : undefined
    super(
      typeof msg === 'string' && msg
        ? `Higress Console request failed with status ${status}: ${msg}`
        : `Higress Console request failed with status ${status}`,
    )
    this.name = 'HigressConsoleError'
    this.status = status
    this.body = body
  }
}

/** key-auth 凭证来源；BEARER = `Authorization: Bearer <sk-...>`（AI 网关默认）。见 Ruling#9。 */
const KEY_AUTH_CREDENTIAL_SOURCE = 'BEARER'

/** 出站超时（I2）：单副本下无超时的 fetch 可被上游 hang 死整个进程；超时抛错 → 调用方 502 分支接管。 */
const CONSOLE_TIMEOUT_MS = 10_000

export interface CreateConsumerParams {
  name: string
  credential: string
}

export interface HigressConsoleClientOptions {
  baseUrl: string
  username: string
  password: string
  fetchImpl?: typeof fetch
}

interface ConsoleEnvelope<T> {
  success?: boolean
  message?: string
  data?: T
}

/** 将内部 {name, credential} 映射为 Console 真实请求体。字段名变更只改此处（Ruling#8）。 */
function toConsoleConsumerPayload(p: CreateConsumerParams): unknown {
  return {
    name: p.name,
    credentials: [
      {
        type: 'key-auth',
        source: KEY_AUTH_CREDENTIAL_SOURCE,
        values: [p.credential],
      },
    ],
  }
}

function unwrap<T>(body: unknown): T | undefined {
  if (body && typeof body === 'object' && 'data' in body) {
    return (body as ConsoleEnvelope<T>).data
  }
  return body as T | undefined
}

export class HigressConsoleClient {
  private readonly baseUrl: string
  private readonly authHeader: string
  private readonly fetchImpl: typeof fetch

  constructor(opts: HigressConsoleClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.authHeader = 'Basic ' + Buffer.from(`${opts.username}:${opts.password}`).toString('base64')
    this.fetchImpl = opts.fetchImpl ?? fetch
  }

  private async request(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(CONSOLE_TIMEOUT_MS),
    })
    let json: unknown = {}
    // 204/无内容体时 json() 可能抛错，安全兜底
    try {
      json = await res.json()
    } catch {
      json = {}
    }
    // HTTP 2xx 但信封显式 success=false：视为业务失败（不影响 4xx/5xx 分支的特判）
    if (res.status >= 200 && res.status < 300 && json && typeof json === 'object' && (json as ConsoleEnvelope<unknown>).success === false) {
      throw new HigressConsoleError(res.status, json)
    }
    return { status: res.status, json }
  }

  /** 创建 consumer。409 → ConsumerConflictError；其它非 2xx → HigressConsoleError。 */
  async createConsumer(p: CreateConsumerParams): Promise<void> {
    const { status, json } = await this.request('POST', '/v1/consumers', toConsoleConsumerPayload(p))
    if (status === 409) {
      throw new ConsumerConflictError(`consumer "${p.name}" already exists`)
    }
    if (status < 200 || status >= 300) {
      throw new HigressConsoleError(status, json)
    }
  }

  /** 按名查询；404 或空 data → undefined。 */
  async getConsumer(name: string): Promise<unknown | undefined> {
    const { status, json } = await this.request('GET', `/v1/consumers/${encodeURIComponent(name)}`)
    if (status === 404) return undefined
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
    return unwrap<unknown>(json)
  }

  /** 列出全部 consumer（解包 PaginatedResponse.data）。 */
  async listConsumers(): Promise<unknown[]> {
    const { status, json } = await this.request('GET', '/v1/consumers')
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
    const data = unwrap<unknown[]>(json)
    return Array.isArray(data) ? data : []
  }

  /** 删除 consumer；204 成功，404 视为成功 no-op；其它非 2xx → HigressConsoleError。 */
  async deleteConsumer(name: string): Promise<void> {
    const { status, json } = await this.request('DELETE', `/v1/consumers/${encodeURIComponent(name)}`)
    if (status === 404) return
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
  }
}
