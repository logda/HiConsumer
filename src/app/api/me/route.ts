/**
 * GET /api/me — 当前登录用户身份（方案§5.2 用户面入口）。
 * 身份由统一应用网关注入（X-Employeenum，见 docs/统一应用网关说明文档.md）；
 * 无头请求 = 绕过网关直连 → 401。全链路只用工号（姓名退场），故仅返回 {empno}。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user
  return NextResponse.json({ empno: user.empno })
}
