/**
 * GET /api/me/systems — 「我的系统」（方案§5.2）：登录用户负责的系统 + 各自 consumer 摘要。
 * 负责人集合以 system_owners 为权威数据源；consumer 摘要仅含掩码等安全字段，
 * 明文 Key 一律不随列表透出，负责人经 /api/me/consumers/[id]/credential 按需揭示。
 * model_keys 为该系统当前有效权限对应的模型名，供用户端生成 CURL 验证示例。
 * 身份由统一应用网关注入（X-Employeenum）；无头请求 = 绕过网关直连 → 401。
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

  const owned = new Set(deps.systemOwners.listOwnedSystemIds(user.empno))
  const systems = deps.systems
    .list()
    .filter((s) => owned.has(s.id))
    .map((s) => {
      // 摘要投影：显式列名，绝不携带 credential 明文。
      const c = deps.consumers.getBySystemId(s.id)
      const consumer = c
        ? {
            id: c.id,
            consumer_name: c.consumer_name,
            status: c.status,
            credential_mask: c.credential_mask,
            issued_at: c.issued_at,
            sync_state: c.sync_state,
          }
        : null
      const model_keys = c ? deps.grants.listActiveModelKeys(c.id) : []
      return { id: s.id, system_code: s.system_code, name: s.name, status: s.status, consumer, model_keys }
    })
  return NextResponse.json({ systems })
}
