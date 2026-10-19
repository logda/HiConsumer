/**
 * GET /api/admin/consumers/[id]/credential — 管理员按需揭示单个 consumer 的明文 APIKEY。
 * 与同级 metrics/renew/revoke 采用完全一致的 admin 鉴权（未授权返回同样的 401/403）。
 * 200 {credential: string | null}；consumer 不存在 → 404；
 * 改造前签发的旧数据明文未保存 → 仍 200 且 credential 为 null（前端据此提示无法找回）。
 * 明文只经此接口与审批弹窗响应两处出现，绝不进列表/申请人/公开路径。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request, { params }: { params: { id: string } }): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const id = Number(params.id)
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: 'invalid id' }, { status: 400 })

  const row = deps.consumers.getCredentialById(id)
  if (!row) return NextResponse.json({ error: 'consumer not found' }, { status: 404 })
  // credential 为 null 表示该密钥在本次改造前签发、明文未保存，仍 200 交由前端提示。
  return NextResponse.json({ credential: row.credential })
}
