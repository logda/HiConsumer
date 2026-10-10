'use client'

import { useEffect, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { clearToken, getToken } from '../components/api'

const NAV = [
  { href: '/admin', label: '审批 / 总览' },
  { href: '/admin/consumers', label: '消费者' },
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
          <a key={n.href} href={n.href}>
            {n.label}
          </a>
        ))}
        <span className="spacer" />
        <a href="/" target="_blank" rel="noreferrer">
          申请门户
        </a>
        <button className="btn-ghost btn-sm" style={{ marginLeft: 8 }} onClick={onLogout}>
          登出
        </button>
      </nav>
      <div className="container">{children}</div>
    </div>
  )
}
