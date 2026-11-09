/**
 * GET /api/systems — 「系统选择器」（方案§7）：登录用户提交申请时选择归属的已有系统，只列自己负责的。
 * 仅返回 {id, system_code, name, status}（status 即必要建档状态：pending 待确认 / active 已启用）；
 * 停用系统不可作为新增/续期归属，外部接入系统（origin='external'）为只读用量归属、不接受申请，均排除。
 * 身份由统一应用网关注入（X-Employeenum，见 docs/统一应用网关说明文档.md）；无头请求 = 绕过网关直连 → 401。
 * 绝不公开凭证、负责人联系方式、完整权限或内部同步错误。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  // 网关身份守卫：无 X-Employeenum（gateway 模式）= 绕过网关直连，401。
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user

  // 只列我负责的系统（system_owners 权威数据源）；保持排除 disabled/external。
  const owned = new Set(deps.systemOwners.listOwnedSystemIds(user.empno))
  const systems = deps.systems
    .list()
    .filter((s) => owned.has(s.id) && s.status !== 'disabled' && s.origin !== 'external')
    .map((s) => ({ id: s.id, system_code: s.system_code, name: s.name, status: s.status }))
  return NextResponse.json({ systems })
}
