'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { clearToken, getToken } from '../components/api'

// 导航：系统管理 / 系统申请 / 数据看板 / 重建记录 / 申请审批 / 模型目录（方案§7）。消费者不再是独立入口，
// 而是系统详情中的技术身份。/admin 仅承载申请审批（+ 同步异常卡），总览已迁至 /admin/dashboard。
const NAV = [
  { href: '/admin/systems', label: '系统管理' },
  { href: '/admin/system-requests', label: '系统申请' },
  { href: '/admin/dashboard', label: '数据看板' },
  { href: '/admin/rollups', label: '重建记录' },
  { href: '/admin', label: '申请审批' },
  { href: '/admin/models', label: '模型目录' },
]

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const isLogin = pathname === '/admin/login'
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (isLogin) {
      setReady(true)
      return
    }
    if (!getToken()) {
      router.replace('/admin/login')
      return
    }
    setReady(true)
  }, [isLogin, pathname, router])

  function onLogout() {
    clearToken()
    router.replace('/admin/login')
  }

  if (isLogin) return <>{children}</>
  if (!ready) return null

  return (
    <div>
      <nav className="admin-nav">
        <span className="brand">Higress 管理后台</span>
        {NAV.map((n) => (
          <Link key={n.href} href={n.href}>
            {n.label}
          </Link>
        ))}
        <span className="spacer" />
        <Link href="/" target="_blank" rel="noreferrer">
          申请门户
        </Link>
        <button className="btn-ghost btn-sm" style={{ marginLeft: 8 }} onClick={onLogout}>
          登出
        </button>
      </nav>
      <div className="container">{children}</div>
    </div>
  )
}
