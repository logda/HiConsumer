'use client'

import { useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../../components/api'

interface ConsumerRow {
  id: number
  system_id: number
}

/**
 * 旧「消费者详情」重定向到所属系统详情（方案§7）：身份/Key、当前权限、申请历史与用量
 * 已统一到系统详情页。据 consumer→system_id 映射跳转；找不到则回系统列表。
 */
export default function ConsumerDetailRedirect() {
  const { id } = useParams<{ id: string }>()
  const router = useRouter()

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const r = await adminApi<{ consumers: ConsumerRow[] }>('/api/admin/consumers')
        const c = r.consumers.find((x) => String(x.id) === String(id))
        if (!cancelled) router.replace(c ? `/admin/systems/${c.system_id}` : '/admin/systems')
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearToken()
          if (!cancelled) router.replace('/admin/login')
          return
        }
        if (!cancelled) router.replace('/admin/systems')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [id, router])

  return <div className="container muted">正在跳转到系统详情…</div>
}
