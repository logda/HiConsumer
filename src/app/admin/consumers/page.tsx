'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

/**
 * 旧「消费者管理」入口重定向到系统管理（方案§7）：消费者不再是独立管理对象，
 * 而是系统详情中的技术身份。保留此路由只为兼容旧书签/链接。
 */
export default function ConsumersRedirect() {
  const router = useRouter()
  useEffect(() => {
    router.replace('/admin/systems')
  }, [router])
  return <div className="container muted">正在跳转到系统管理…</div>
}
