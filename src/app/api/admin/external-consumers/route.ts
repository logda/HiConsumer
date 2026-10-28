/**
 * GET /api/admin/external-consumers — 列出 Higress 网关上「尚未被本平台认领」的消费者，供管理员勾选接入。
 * 数据来自 Console /v1/consumers（listConsumers），逐条校验形状（须为含非空字符串 name 的对象），
 * 再剔除已在 consumers 表登记者（无论 platform/external）。仅透出 name，不含凭证等敏感字段。
 * 未授权 → 401；Console 拉取异常 → 502（区别于建档接口的 400/409）。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'

// 依赖运行时 DB/config 与网关，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let raw: unknown[]
  try {
    raw = await deps.console.listConsumers()
  } catch (err) {
    console.error('[api] list external consumers failed', err)
    return NextResponse.json({ error: '拉取网关消费者列表失败' }, { status: 502 })
  }

  // 只保留形状合法（含非空字符串 name）且尚未入库的消费者；仅透出 name。
  const consumers = raw
    .filter(
      (item): item is { name: string } =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { name?: unknown }).name === 'string' &&
        (item as { name: string }).name.trim() !== '',
    )
    .map((item) => item.name)
    .filter((name) => !deps.consumers.getByConsumerName(name))
    .map((name) => ({ name }))

  return NextResponse.json({ consumers })
}
