'use client'

/**
 * 前端 fetch 助手：统一 JSON 处理、错误抛出、管理端 JWT 注入。
 * token 存于 localStorage（键 'higress_admin_token'），管理端请求自动带 Authorization: Bearer。
 */

export const TOKEN_KEY = 'higress_admin_token'

export function getToken(): string | null {
  if (typeof window === 'undefined') return null
  return window.localStorage.getItem(TOKEN_KEY)
}
export function setToken(t: string): void {
  window.localStorage.setItem(TOKEN_KEY, t)
}
export function clearToken(): void {
  window.localStorage.removeItem(TOKEN_KEY)
}

/** 非 2xx 抛 ApiError（携带 status 与后端 error 文案）。 */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'ApiError'
  }
}

interface CallOpts {
  method?: string
  body?: unknown
  auth?: boolean
}

/** 通用调用：auth=true 时注入 Bearer；返回已解析 JSON。 */
export async function api<T>(path: string, opts: CallOpts = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.auth) {
    const t = getToken()
    if (t) headers.Authorization = `Bearer ${t}`
  }
  // basePath 部署形态：调用点 path 均为根相对路径（`/api/...` 相对站点根解析、
  // 不继承页面前缀，Next basePath 不改写运行时 fetch），须显式拼上构建期
  // 由 BASE_PATH 注入的前缀；无前缀时为空串，本地开发行为不变。
  const base = process.env.NEXT_PUBLIC_BASE_PATH ?? ''
  const res = await fetch(base + path, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  let data: unknown = null
  try {
    data = await res.json()
  } catch {
    /* 无响应体 */
  }
  if (!res.ok) {
    const msg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : `请求失败 (${res.status})`
    throw new ApiError(res.status, msg)
  }
  return data as T
}

/** 管理端调用（自动带 token）。 */
export function adminApi<T>(path: string, opts: CallOpts = {}): Promise<T> {
  return api<T>(path, { ...opts, auth: true })
}
