/**
 * 普通用户路由守卫（与 requireAdmin 对称）：从统一应用网关注入的可信身份头取工号。
 *
 * 网关契约（docs/统一应用网关说明文档.md §5.3）：`X-Employeenum` 由网关注入、100% 可信，
 * 客户端伪造的头会被网关强制清除，业务系统无需二次校验。信任前提是网络策略禁止
 * 绕过网关直连本应用（部署清单要求 NetworkPolicy 禁止集群外直通）。
 *
 * 两种模式（config.ts fail-fast 校验）：
 *  - gateway（生产）：读 `X-Employeenum` 头；缺失/空白 → 401（免认证路径网关已强制清头，
 *    出现无头请求只可能是绕过网关直连，必须拒绝）。
 *  - dev（本地开发）：返回 DEV_USER_EMPNO 模拟工号，脱离网关跑通全流程。
 *
 * 用户无应用级会话/Cookie/JWT：网关每个请求都注入可信头，无需缓存登录态。
 */
import type { AppConfig } from '../config'

/** 守卫所需的最小配置切片（便于单测直传）。 */
export type UserGuardConfig = Pick<AppConfig, 'authMode' | 'devUserEmpno'>

/** 校验通过的用户身份。 */
export interface UserIdentity {
  empno: string
}

/**
 * 用户守卫（同步、纯函数）：成功返回 {empno}；gateway 模式无有效头返回 401 Response
 * （调用方直接 return，风格与 admin() 一致）。
 */
export function requireUser(request: Request, cfg: UserGuardConfig): UserIdentity | Response {
  if (cfg.authMode === 'dev') return { empno: cfg.devUserEmpno }
  const empno = (request.headers.get('X-Employeenum') ?? '').trim()
  if (!empno) return unauthorized()
  return { empno }
}

function unauthorized(): Response {
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })
}
