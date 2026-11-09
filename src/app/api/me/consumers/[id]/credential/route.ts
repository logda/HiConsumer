/**
 * GET /api/me/consumers/[id]/credential — 负责人按需揭示自己系统的明文 API Key（方案§5.4）。
 * 校验顺序：id 非法 400 → consumer 不存在 404 → 非负责人 403 → 200 揭示并审计。
 * credential 为 null（未开通 reserved / 改造前签发未存明文）→ 仍 200，交前端提示。
 * 揭示必写审计：action='reveal_credential'、actor=工号、detail={by:'owner'}（不含明文）。
 * 身份由统一应用网关注入（X-Employeenum）；无头请求 = 绕过网关直连 → 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const deps = getDeps()
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })

  const consumer = deps.consumers.getById(id)
  if (!consumer) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })

  if (!deps.systemOwners.isOwner(consumer.system_id, user.empno)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 })
  }

  const row = deps.consumers.getCredentialById(id)!
  // 揭示动作审计（detail 不落明文）；credential 为 null 也算揭示成功，照记。
  deps.audit.log({
    actor: user.empno,
    action: 'reveal_credential',
    target_type: 'consumer',
    target_id: id,
    detail: { by: 'owner' },
    created_at: deps.clock(),
  })
  return NextResponse.json({ consumer_name: row.consumerName, credential: row.credential })
}
