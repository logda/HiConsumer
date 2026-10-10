import { verifyToken, type TokenPayload } from '../services/authService'

/**
 * 管理员路由守卫：从 `Authorization: Bearer <jwt>` 校验令牌。
 * 成功返回 {sub}；缺失/非法/过期返回 401 Response（调用方直接 return 该 Response）。
 */
export async function requireAdmin(request: Request, secret: string): Promise<TokenPayload | Response> {
  const header = request.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header)
  if (!match) return unauthorized()
  const payload = await verifyToken(match[1].trim(), secret)
  if (!payload || !payload.sub) return unauthorized()
  return payload
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })
}
