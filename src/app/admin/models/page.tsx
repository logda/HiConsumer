'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'

interface ModelRow {
  id: number
  model_key: string
  display_name: string
  enabled: number
  sort_order: number
  route_name: string | null
  created_at: string
  updated_at: string
}

interface RouteModelPredicate {
  matchType?: string
  matchValue?: string
}

/** AI 路由下拉项：name 为与 Console「AI Route Config」页一致的短名（即落库的 route_name）。 */
interface RouteOption {
  name: string
  domains?: string[]
  modelPredicates?: RouteModelPredicate[]
}

export default function ModelsPage() {
  const router = useRouter()
  const [rows, setRows] = useState<ModelRow[]>([])
  const [routes, setRoutes] = useState<RouteOption[]>([])
  const [routesLoading, setRoutesLoading] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [ok, setOk] = useState<string | null>(null)
  const [form, setForm] = useState({ model_key: '', display_name: '', sort_order: '0', route_name: '' })
  const [busyId, setBusyId] = useState<number | null>(null)
  // 网关地址（app_settings）：用户端「我的系统」据此生成 CURL 验证示例。
  const [gatewayUrl, setGatewayUrl] = useState('')
  const [gatewaySaving, setGatewaySaving] = useState(false)

  const handleErr = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setError(err instanceof ApiError ? err.message : '操作失败')
    },
    [router],
  )

  const loadSettings = useCallback(async () => {
    try {
      const r = await adminApi<{ gateway_url: string | null }>('/api/admin/settings')
      setGatewayUrl(r.gateway_url ?? '')
    } catch (err) {
      handleErr(err)
    }
  }, [handleErr])

  async function onSaveGateway(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setOk(null)
    setGatewaySaving(true)
    try {
      const r = await adminApi<{ gateway_url: string | null }>('/api/admin/settings', {
        method: 'PUT',
        body: { gateway_url: gatewayUrl.trim() || null },
      })
      setGatewayUrl(r.gateway_url ?? '')
      setOk(r.gateway_url ? '网关地址已保存' : '网关地址已清除')
    } catch (err) {
      handleErr(err)
    } finally {
      setGatewaySaving(false)
    }
  }

  const loadRoutes = useCallback(async () => {
    setRoutesLoading(true)
    try {
      const r = await adminApi<{ routes: RouteOption[] }>('/api/admin/routes')
      setRoutes(r.routes)
    } catch (err) {
      handleErr(err)
    } finally {
      setRoutesLoading(false)
    }
  }, [handleErr])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await adminApi<{ models: ModelRow[] }>('/api/admin/models')
      setRows(r.models)
    } catch (err) {
      handleErr(err)
    } finally {
      setLoading(false)
    }
  }, [handleErr])

  useEffect(() => {
    void load()
    void loadRoutes()
    void loadSettings()
  }, [load, loadRoutes, loadSettings])

  async function onAdd(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setOk(null)
    try {
      await adminApi('/api/admin/models', {
        method: 'POST',
        body: {
          model_key: form.model_key,
          display_name: form.display_name,
          sort_order: Number(form.sort_order) || 0,
          route_name: form.route_name || null,
        },
      })
      setForm({ model_key: '', display_name: '', sort_order: '0', route_name: '' })
      setOk('模型已保存')
      await load()
    } catch (err) {
      handleErr(err)
    }
  }

  async function onToggle(m: ModelRow) {
    setBusyId(m.id)
    setError(null)
    try {
      await adminApi(`/api/admin/models/${m.id}`, { method: 'PATCH', body: { enabled: m.enabled === 0 } })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  async function onRouteChange(m: ModelRow, routeName: string) {
    setBusyId(m.id)
    setError(null)
    try {
      await adminApi(`/api/admin/models/${m.id}`, {
        method: 'PATCH',
        body: { route_name: routeName || null },
      })
      await load()
    } catch (err) {
      handleErr(err)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <h1>模型目录</h1>
      <p className="subtitle">此处配置的启用模型即申请表单可选项（仅登记，不做强制鉴权）。</p>
      {error && <div className="alert alert-error">{error}</div>}
      {ok && <div className="alert alert-ok">{ok}</div>}

      <div className="card">
        <h2>网关地址</h2>
        <div className="field-hint" style={{ marginBottom: 8 }}>
          用户在「我的系统」查看 Key 时，会按此地址生成 CURL 验证示例（直连 Higress AI 网关）。留空 = 暂不提供示例。
        </div>
        <form onSubmit={onSaveGateway}>
          <div className="row-between">
            <input
              type="text"
              inputMode="url"
              value={gatewayUrl}
              onChange={(e) => setGatewayUrl(e.target.value)}
              placeholder="如 http://higress-gateway.higress-system.svc.cluster.local:8080"
              style={{ flex: 1, marginRight: 12 }}
            />
            <button type="submit" className="btn-stable" disabled={gatewaySaving}>
              <span className="btn-face" data-hidden={gatewaySaving}>保存</span>
              <span className="btn-face" data-hidden={!gatewaySaving}>保存中…</span>
            </button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>新增 / 更新模型</h2>
        <form onSubmit={onAdd}>
          <div className="grid-2">
            <div>
              <label>model_key</label>
              <input type="text" value={form.model_key} onChange={(e) => setForm((f) => ({ ...f, model_key: e.target.value }))} required placeholder="如 qwen-turbo" />
            </div>
            <div>
              <label>显示名</label>
              <input type="text" value={form.display_name} onChange={(e) => setForm((f) => ({ ...f, display_name: e.target.value }))} required placeholder="如 Qwen Turbo" />
            </div>
            <div>
              <label>排序</label>
              <input type="number" value={form.sort_order} onChange={(e) => setForm((f) => ({ ...f, sort_order: e.target.value }))} />
            </div>
            <div>
              <label>关联路由</label>
              <select
                value={form.route_name}
                onChange={(e) => setForm((f) => ({ ...f, route_name: e.target.value }))}
                disabled={routesLoading}
              >
                <option value="">{routesLoading ? '加载中…' : '（不关联）'}</option>
                {routes.map((r) => {
                  const models = (r.modelPredicates ?? [])
                    .map((p) => p.matchValue)
                    .filter((v): v is string => Boolean(v))
                    .join(', ')
                  return (
                    <option key={r.name} value={r.name}>
                      {r.name}
                      {models ? ` — 模型 ${models}` : ''}
                    </option>
                  )
                })}
              </select>
              <div className="field-hint">
                名称与 Console「AI Route Config」页一致；绑定后模型调用经该 AI 路由的 key-auth 名单鉴权。
                同一路由同一时间只能被一个启用中的模型占用，已禁用模型占用的路由可直接复用。
              </div>
            </div>
          </div>
          <div className="actions">
            <button type="submit">保存</button>
          </div>
        </form>
      </div>

      <div className="card">
        <h2>已配置模型（{rows.length}）</h2>
        {loading ? (
          <div className="muted">加载中…</div>
        ) : rows.length === 0 ? (
          <div className="muted">暂无模型，请先新增。</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>model_key</th>
                <th>显示名</th>
                <th>关联路由</th>
                <th>排序</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td>{m.model_key}</td>
                  <td>{m.display_name}</td>
                  <td>
                    {m.route_name ? (
                      <span className="badge badge-active">{m.route_name}</span>
                    ) : (
                      <span className="badge badge-unbound">未关联</span>
                    )}
                  </td>
                  <td>{m.sort_order}</td>
                  <td>
                    <span className={`badge ${m.enabled ? 'badge-active' : 'badge-expired'}`}>{m.enabled ? '启用' : '禁用'}</span>
                  </td>
                  <td>
                    <div className="actions" style={{ marginTop: 0 }}>
                      <button className="btn-ghost btn-sm" disabled={busyId === m.id} onClick={() => onToggle(m)}>
                        {m.enabled ? '禁用' : '启用'}
                      </button>
                      <select
                        className="btn-ghost btn-sm"
                        style={{ padding: '4px 8px', fontSize: 12 }}
                        disabled={busyId === m.id || routesLoading}
                        value={m.route_name ?? ''}
                        onChange={(e) => onRouteChange(m, e.target.value)}
                      >
                        <option value="">解绑路由</option>
                        {routes.map((r) => (
                          <option key={r.name} value={r.name}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
