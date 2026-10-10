/**
 * GET /api/models?enabled=1 — 公开只读模型目录（Ruling#17）。
 * 申请门户免登，无法调守卫的 /api/admin/models；此端点仅暴露 {model_key, display_name}，
 * 不含 enabled/sort_order/时间戳等后管字段。恒返回 enabled=1 项（公开面不泄露禁用项）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'

// 依赖运行时 DB/config，禁止构建期静态预渲染（否则 loadConfig 缺 env 报错）。
export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  const deps = getDeps()
  const models = deps.modelCatalog.listEnabled().map((m) => ({
    model_key: m.model_key,
    display_name: m.display_name,
  }))
  return NextResponse.json({ models })
}
