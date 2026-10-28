/**
 * POST /api/admin/external-consumers/import — 将网关既有消费者认领为「外部接入系统」（仅用量归属，永久只读）。
 * body {consumer_name, system_code, name, owner_name, owner_empno} → 201 {id}；
 * JSON/schema 非法 → 400；消费者已认领或系统编码已存在 → 409；未授权 → 401。
 * 建档在 applicationService.importExternalConsumer 的单一事务内完成（systems+consumers+audit）；
 * 消费者以 synced/desired=0 落表，不进同步待办、不下发网关准入。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { externalImportSchema } from '@/lib/validation/applicationSchema'
import { isBusinessRuleError } from '@/lib/services/applicationService'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = externalImportSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '导入资料不合法' }, { status: 400 })
  }
  try {
    const { id } = deps.applicationService.importExternalConsumer(parsed.data, g.admin)
    return NextResponse.json({ id }, { status: 201 })
  } catch (err) {
    // 认领冲突（消费者已接入 / 系统编码已存在）→ 409，透出可读原因。
    // 跨 webpack 层类身份会复制，须用 err.name 判定（isBusinessRuleError），不能 instanceof。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 409 })
    }
    console.error('[api] import external consumer failed', err)
    return NextResponse.json({ error: '导入失败，请稍后重试' }, { status: 500 })
  }
}
