/**
 * 管理员路由守卫包装：从 getDeps() 取 jwtSecret 校验 Bearer 令牌。
 * 校验通过返回 {admin}（sub）；否则返回应被 route 直接 return 的 401 Response。
 */
import { getDeps } from '@/lib/deps'
import { requireAdmin } from './guard'

export async function admin(request: Request): Promise<{ admin: string } | Response> {
  const deps = getDeps()
  const res = await requireAdmin(request, deps.config.jwtSecret)
  if (res instanceof Response) return res
  return { admin: res.sub }
}
