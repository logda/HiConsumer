/**
 * Higress Console 客户端 —— 对 Console REST `/v1/consumers`、`/v1/routes`、`/v1/ai/routes` 及
 * 路由级 plugin-instance（key-auth allow 名单）的薄封装。
 *
 * 契约依据 higress-console(main) 源码校准，详见 SDD ledger Ruling#8~#12：
 *  - POST /v1/consumers  body: {name, credentials:[{type:"key-auth", source, key?, values:[secret]}]}
 *  - 响应统一信封 {success, message, data}；list 为 PaginatedResponse(data 是数组)
 *  - addOrUpdate 对已存在 name 静默 upsert（不返回 409），重名预检交调用方(Task8)
 *  - delete 返回 204；404 亦视为成功 no-op
 *  - GET/PUT /v1/routes/{route}/plugin-instances/{plugin}：读取/回写路由插件配置；
 *    GET 404 视为“尚未创建”，返回 undefined 由调用方决定是否 PUT 首次创建。
 *
 * 所有 wire 细节（尤其字段映射）集中在 toConsoleConsumerPayload / unwrap，
 * 若 Task0 实跑 fixture 与本处不符，仅需改这里。
 *
 * allow 名单 read-merge-write 通过 withRouteLock（同 routeName 串行）避免
 * 并发场景下丢失更新；不同 routeName 之间不互相阻塞。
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

/**
 * Console 路由实体（GET /v1/routes 单条，Ingress 视图）。Console 返回字段可能随版本演进，
 * 这里只显式声明本模块用到的 name/domain/path，其余字段以索引签名透传。
 */
export interface HigressRoute {
  name: string
  domain?: string
  path?: string
  [key: string]: unknown
}

/**
 * Console AI 路由实体（GET /v1/ai/routes 单条）。name 为与「AI Route Config」页一致的短名；
 * modelPredicates 即页面上的 Model Match Rule，供模型目录下拉做提示展示。
 */
export interface HigressAiRoute {
  name: string
  domains?: string[]
  modelPredicates?: { matchType?: string; matchValue?: string; [key: string]: unknown }[]
  [key: string]: unknown
}

/** GET/PUT /v1/ai/routes/{name} 的鉴权配置（RouteAuthConfig）。授权名单唯一正确载体，见 ledger Task 1 根因。 */
export interface RouteAuthConfig {
  enabled: boolean
  allowedCredentialTypes: string[]
  allowedConsumers: string[]
  [key: string]: unknown
}

/** key-auth 凭证类型常量：authConfig.allowedCredentialTypes 用它启用 key-auth 鉴权。 */
const KEY_AUTH_CREDENTIAL_TYPE = 'key-auth'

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

/** 两个名单集合是否相等（忽略顺序与重复）。 */
function sameSet(a: string[], b: string[]): boolean {
  const sa = new Set(a)
  const sb = new Set(b)
  if (sa.size !== sb.size) return false
  for (const x of sa) if (!sb.has(x)) return false
  return true
}

export class HigressConsoleClient {
  private readonly baseUrl: string
  private readonly authHeader: string
  private readonly fetchImpl: typeof fetch

  /**
   * 路由级互斥锁：同 routeName 上的 read-merge-write 串行执行，避免并发丢失更新。
   * value = 当前队尾 Promise（resolve 即释放锁）。空闲时 map 不含该 key。
   */
  private readonly routeLocks = new Map<string, Promise<void>>()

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

  /** 列出全部路由（Ingress 视图，解包 PaginatedResponse.data）。 */
  async listRoutes(): Promise<HigressRoute[]> {
    const { status, json } = await this.request('GET', '/v1/routes')
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
    const data = unwrap<HigressRoute[]>(json)
    return Array.isArray(data) ? data : []
  }

  /** 列出全部 AI 路由（短名，与 Console「AI Route Config」页一致；解包 PaginatedResponse.data）。 */
  async listAiRoutes(): Promise<HigressAiRoute[]> {
    const { status, json } = await this.request('GET', '/v1/ai/routes')
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
    const data = unwrap<HigressAiRoute[]>(json)
    return Array.isArray(data) ? data : []
  }

  /**
   * 读取 AI 路由实体（短名，与 Console「AI Route Config」页一致）；404 → undefined。
   * 授权名单读写必须先取完整 route 再整体回写，避免丢失其它字段。
   */
  async getAiRoute(routeName: string): Promise<HigressAiRoute | undefined> {
    const { status, json } = await this.request('GET', `/v1/ai/routes/${encodeURIComponent(routeName)}`)
    if (status === 404) return undefined
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
    return unwrap<HigressAiRoute | undefined>(json)
  }

  /** 回写 AI 路由实体（PUT，整体替换）；非 2xx → HigressConsoleError。 */
  async putAiRoute(routeName: string, body: unknown): Promise<void> {
    const { status, json } = await this.request('PUT', `/v1/ai/routes/${encodeURIComponent(routeName)}`, body)
    if (status < 200 || status >= 300) throw new HigressConsoleError(status, json)
  }

  /**
   * 读取路由 authConfig.allowedConsumers（授权名单）；路由不存在或未启用鉴权 → 空数组。
   * 仅保留 string 元素，防御 Console 返回异常结构。
   */
  async getRouteAllowList(routeName: string): Promise<string[]> {
    const route = await this.getAiRoute(routeName)
    const cfg = route?.authConfig as RouteAuthConfig | undefined
    const allow = cfg?.allowedConsumers
    if (!Array.isArray(allow)) return []
    return allow.filter((x): x is string => typeof x === 'string')
  }

  /**
   * 幂等设置路由授权名单为 names（read-merge-write 整个 route，仅覆盖 authConfig）。
   * 始终 enabled=true + allowedCredentialTypes=['key-auth']：空名单即默认拒绝（Task 1 验证 403）。
   * 保留 route 其它字段与 authConfig 内其它键；同 routeName 并发经 withRouteLock 串行化。
   * 路由不存在（getAiRoute 返回 undefined）→ 抛错，由调用方记为同步失败（不误建路由）。
   */
  async setRouteAllowList(routeName: string, names: string[]): Promise<void> {
    await this.withRouteLock(routeName, async () => {
      const route = await this.getAiRoute(routeName)
      if (!route) throw new HigressConsoleError(404, { message: `ai route not found: ${routeName}` })
      const prev: Partial<RouteAuthConfig> = (route.authConfig as RouteAuthConfig | undefined) ?? {}
      const deduped = Array.from(new Set(names))
      // 名单未变则不发 PUT（幂等，减少无谓写与配置传播抖动）。
      const cur = Array.isArray(prev.allowedConsumers) ? prev.allowedConsumers.filter((x): x is string => typeof x === 'string') : []
      if (prev.enabled === true && sameSet(cur, deduped)) return
      await this.putAiRoute(routeName, {
        ...route,
        authConfig: {
          ...prev,
          enabled: true,
          allowedCredentialTypes: Array.isArray(prev.allowedCredentialTypes) && prev.allowedCredentialTypes.length
            ? prev.allowedCredentialTypes
            : [KEY_AUTH_CREDENTIAL_TYPE],
          allowedConsumers: deduped,
        },
      })
    })
  }

  /** 幂等追加单个消费者到路由授权名单。 */
  async addToRouteAllow(routeName: string, consumerName: string): Promise<void> {
    await this.withRouteLock(routeName, async () => {
      const existing = await this.getRouteAllowListUnlocked(routeName)
      if (existing.includes(consumerName)) return
      await this.applyAllow(routeName, [...existing, consumerName])
    })
  }

  /** 幂等移除单个消费者出路由授权名单（保留其它条目）。 */
  async removeFromRouteAllow(routeName: string, consumerName: string): Promise<void> {
    await this.withRouteLock(routeName, async () => {
      const existing = await this.getRouteAllowListUnlocked(routeName)
      if (!existing.includes(consumerName)) return
      await this.applyAllow(routeName, existing.filter((n) => n !== consumerName))
    })
  }

  /** 内部：不加锁读名单（调用方已持锁）。 */
  private async getRouteAllowListUnlocked(routeName: string): Promise<string[]> {
    const route = await this.getAiRoute(routeName)
    const cfg = route?.authConfig as RouteAuthConfig | undefined
    const allow = cfg?.allowedConsumers
    if (!Array.isArray(allow)) return []
    return allow.filter((x): x is string => typeof x === 'string')
  }

  /** 内部：不加锁整体回写 authConfig（调用方已持锁）。 */
  private async applyAllow(routeName: string, names: string[]): Promise<void> {
    const route = await this.getAiRoute(routeName)
    if (!route) throw new HigressConsoleError(404, { message: `ai route not found: ${routeName}` })
    const prev: Partial<RouteAuthConfig> = (route.authConfig as RouteAuthConfig | undefined) ?? {}
    await this.putAiRoute(routeName, {
      ...route,
      authConfig: {
        ...prev,
        enabled: true,
        allowedCredentialTypes: Array.isArray(prev.allowedCredentialTypes) && prev.allowedCredentialTypes.length
          ? prev.allowedCredentialTypes
          : [KEY_AUTH_CREDENTIAL_TYPE],
        allowedConsumers: Array.from(new Set(names)),
      },
    })
  }

  /**
   * Promise 链互斥：同 routeName 上 fn 串行执行；不同 routeName 互不阻塞。
   * fn 抛错时锁在 finally 中释放，后续等待者继续推进（错误仅向本次调用方传播）。
   */
  private async withRouteLock<T>(routeName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.routeLocks.get(routeName) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    this.routeLocks.set(routeName, next)
    try {
      await prev
      return await fn()
    } finally {
      release()
      // 队尾未被新等待者替换 → 清理，避免长期驻留 map。
      if (this.routeLocks.get(routeName) === next) {
        this.routeLocks.delete(routeName)
      }
    }
  }
}
