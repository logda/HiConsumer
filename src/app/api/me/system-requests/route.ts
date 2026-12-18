/**
 * POST /api/me/system-requests — 登录用户提交新建系统申请（薄适配：守卫 → 共享 Zod schema 校验 →
 *   注入提交人工号 → service → 201 {id}）。提交人不随单提交，由网关身份（requireUser）注入。
 *   业务规则冲突（编码已存在、同编码已有待审批申请）→ 400。
 * GET /api/me/system-requests — 本人提交的新建系统申请列表（按 id 倒序）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'
import { isBusinessRuleError } from '@/lib/services/applicationService'
import { systemRequestSchema } from '@/lib/validation/applicationSchema'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const deps = getDeps()
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = systemRequestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '请求体校验失败' }, { status: 400 })
  }

  try {
    const { id } = deps.applicationService.submitSystemRequest(parsed.data, user.empno)
    return NextResponse.json({ id }, { status: 201 })
  } catch (err) {
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] submit system request failed', err)
    return NextResponse.json({ error: '提交失败，请稍后重试' }, { status: 500 })
  }
}

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user
  return NextResponse.json({ requests: deps.systemRequests.listByApplicant(user.empno) })
}
