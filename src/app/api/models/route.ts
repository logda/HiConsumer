/**
 * GET /api/models?enabled=1 — 登录用户的只读模型目录（Ruling#17）。
 * 身份由统一应用网关注入（X-Employeenum）；无头请求 = 绕过网关直连 → 401。
 * 此端点仅暴露 {id, model_key, display_name}（id 供申请表单以 model_id 提交明细），
 * 不含 enabled/sort_order/时间戳等后管字段。
 * 恒返回 enabled=1 项（不泄露禁用项）；模型是否绑定有效路由由提交时服务端最终校验。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { requireUser } from '@/lib/auth/userGuard'

// 依赖运行时 DB/config，禁止构建期静态预渲染（否则 loadConfig 缺 env 报错）。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  // 网关身份守卫：无 X-Employeenum（gateway 模式）= 绕过网关直连，401。
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user

  const models = deps.modelCatalog.listEnabled().map((m) => ({
    id: m.id,
    model_key: m.model_key,
    display_name: m.display_name,
  }))
  return NextResponse.json({ models })
}
