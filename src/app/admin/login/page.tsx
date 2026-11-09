'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { api, ApiError, setToken } from '../../components/api'

export default function AdminLogin() {
  const router = useRouter()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const r = await api<{ token: string }>('/api/admin/login', { method: 'POST', body: { username, password } })
      setToken(r.token)
      router.push('/admin')
      router.refresh()
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? '用户名或密码错误' : '登录失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="container" style={{ maxWidth: 420, paddingTop: 80 }}>
      <div className="card">
        <h1 style={{ fontSize: 20 }}>管理员登录</h1>
        <p className="subtitle">Higress 消费者管理后台</p>
        {error && <div className="alert alert-error">{error}</div>}
        <form onSubmit={onSubmit}>
          <label>用户名</label>
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
          <label>密码</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          <div className="actions">
            <button type="submit" disabled={busy} className="btn-stable">
              <span className="btn-face" data-hidden={busy}>登录</span>
              <span className="btn-face" data-hidden={!busy}>登录中…</span>
            </button>
            <Link className="btn btn-ghost" href="/">
              返回申请门户
            </Link>
          </div>
        </form>
      </div>
    </div>
  )
}
