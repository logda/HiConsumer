import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps, type Deps } from '@/lib/deps'
import { POST as login } from '@/app/api/admin/login/route'
import { GET as listApplications } from '@/app/api/admin/applications/route'
import { POST as approve } from '@/app/api/admin/applications/[id]/approve/route'
import { POST as reject } from '@/app/api/admin/applications/[id]/reject/route'
import { GET as listConsumers } from '@/app/api/admin/consumers/route'
import { POST as revoke } from '@/app/api/admin/consumers/[id]/revoke/route'
import { POST as renew } from '@/app/api/admin/consumers/[id]/renew/route'
import { GET as consumerMetrics } from '@/app/api/admin/consumers/[id]/metrics/route'
import { GET as listModels, POST as createModel } from '@/app/api/admin/models/route'
import { PATCH as patchModel } from '@/app/api/admin/models/[id]/route'
import { GET as overview } from '@/app/api/admin/overview/route'

// route 惰性调 getDeps()→loadConfig()；备齐 env + 内存库隔离。
process.env.SQLITE_PATH = ':memory:'
process.env.CONSOLE_URL = 'http://console'
process.env.CONSOLE_ADMIN_USER = 'u'
process.env.CONSOLE_ADMIN_PASSWORD = 'p'
process.env.PROMETHEUS_URL = 'http://prom'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pw'
process.env.JWT_SECRET = 'test-secret'

/* eslint-disable @typescript-eslint/no-explicit-any */
const asReq = (r: Request) => r as any
const ctx = (id: string | number) => ({ params: { id: String(id) } }) as any

beforeEach(() => {
  // 单一 fetch mock 同时服务 Console(/v1/consumers) 与 Prometheus(/api/v1/query)。
  globalThis.fetch = (async (url: string, opts?: { method?: string }) => {
    const u = typeof url === 'string' ? url : String(url)
    if (u.includes('/api/v1/query')) {
      return { ok: true, status: 200, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }) }
    }
    // 签发前重名预检（C1）：单个 consumer GET 默认 404=不存在 → 不误触 name_conflict 审计。
    if (u.includes('/v1/consumers/') && (opts?.method ?? 'GET') === 'GET') {
      return { ok: false, status: 404, json: async () => ({ success: true, message: '', data: null }) }
    }
    return { ok: true, status: 200, json: async () => ({ success: true, message: '', data: {} }) }
  }) as any
  resetDeps()
  const deps = getDeps()
  deps.modelCatalog.upsert({ model_key: 'qwen-turbo', display_name: 'Qwen Turbo', enabled: 1, sort_order: 1 }, deps.clock())
})

async function token(user = 'admin', pass = 'pw'): Promise<string> {
  const r = await login(asReq(new Request('http://x/api/admin/login', { method: 'POST', body: JSON.stringify({ username: user, password: pass }) })))
  const body = await r.json()
  return body.token
}
const authed = (url: string, method: string, tk: string, body?: unknown) =>
  asReq(new Request(url, { method, headers: { Authorization: `Bearer ${tk}` }, body: body === undefined ? undefined : JSON.stringify(body) }))

function seedPending(deps: Deps) {
  return deps.applicationService.submit({
    applicant_name: '李',
    applicant_empno: 'E2',
    business_system: '客服助手',
    scenario: 's',
    models: ['qwen-turbo'],
    remark: '',
    validity_type: 'short',
    valid_from: '2026-10-10',
    valid_to: '2026-12-10',
  })
}
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('守卫', () => {
  test('未带 token 的管理接口→401', async () => {
    const r = await approve(asReq(new Request('http://x/api/admin/applications/1/approve', { method: 'POST' })), ctx(1))
    expect(r.status).toBe(401)
  })
  test('无效 token→401', async () => {
    const r = await listConsumers(authed('http://x/api/admin/consumers', 'GET', 'garbage'))
    expect(r.status).toBe(401)
  })
})

describe('登录', () => {
  test('错误密码→401', async () => {
    expect(await token('admin', 'wrong')).toBeFalsy()
  })
  test('正确凭据→token', async () => {
    expect(await token()).toBeTruthy()
  })
})

describe('审批', () => {
  test('登录→token; 带 token 审批 pending→200+credential(明文一次); 二次审批→409', async () => {
    const deps = getDeps()
    const { id } = seedPending(deps)
    const tk = await token()

    const r1 = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctx(id))
    expect(r1.status).toBe(200)
    const b1 = await r1.json()
    expect(b1.credential).toMatch(/^sk-/)
    expect(b1.consumerName).toBeTruthy()

    const r2 = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctx(id))
    expect(r2.status).toBe(409)
  })

  test('GET applications?status=pending 列出待审批', async () => {
    const deps = getDeps()
    seedPending(deps)
    const tk = await token()
    const r = await listApplications(authed('http://x/api/admin/applications?status=pending', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.applications.length).toBe(1)
  })

  test('驳回 pending→200; 二次驳回→409', async () => {
    const deps = getDeps()
    const { id } = seedPending(deps)
    const tk = await token()
    const r1 = await reject(authed(`http://x/api/admin/applications/${id}/reject`, 'POST', tk, { reason: '信息不全' }), ctx(id))
    expect(r1.status).toBe(200)
    const r2 = await reject(authed(`http://x/api/admin/applications/${id}/reject`, 'POST', tk, { reason: 'x' }), ctx(id))
    expect(r2.status).toBe(409)
  })

  test('审批/驳回不存在的申请→404', async () => {
    const tk = await token()
    expect((await approve(authed('http://x/a/999999/approve', 'POST', tk), ctx(999999))).status).toBe(404)
    expect((await reject(authed('http://x/a/999999/reject', 'POST', tk, { reason: 'x' }), ctx(999999))).status).toBe(404)
  })

  test('签发时网关 createConsumer 失败 → approve 502 且申请仍 pending（可重试）（I9）', async () => {
    // consoleClient 在构造时捕获 fetch 引用（fetchImpl = opts.fetchImpl ?? fetch），
    // 故须先装好失败 mock 再 resetDeps()+getDeps()，新 deps 才会捕获该 mock。
    globalThis.fetch = (async (url: string, opts?: { method?: string }) => {
      const u = String(url)
      const method = opts?.method ?? 'GET'
      if (u.includes('/api/v1/query')) return { ok: true, status: 200, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }) }
      if (u.includes('/v1/consumers') && method === 'POST') return { ok: false, status: 500, json: async () => ({ success: false, message: 'console down' }) }
      if (u.includes('/v1/consumers/') && method === 'GET') return { ok: false, status: 404, json: async () => ({ success: true, data: null }) }
      return { ok: true, status: 200, json: async () => ({ success: true, message: '', data: {} }) }
    }) as any
    resetDeps()
    const deps = getDeps()
    const { id } = seedPending(deps)
    const tk = await token()
    const r = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctx(id))
    expect(r.status).toBe(502)
    expect(deps.applications.getById(id)!.status).toBe('pending') // 未落 approved → 可重试
    expect(deps.consumers.getByApplicationId(id)).toBeUndefined() // 未落 consumer 行
  })
})

describe('消费者管理', () => {
  test('列表不含明文; 吊销→200, 不存在→404; 续期→200, 缺 validTo→400', async () => {
    const deps = getDeps()
    const { id } = seedPending(deps)
    const tk = await token()
    const apr = await (await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctx(id))).json()

    const list = await listConsumers(authed('http://x/api/admin/consumers', 'GET', tk))
    expect(list.status).toBe(200)
    const listBody = await list.json()
    expect(listBody.consumers.length).toBe(1)
    expect(JSON.stringify(listBody)).not.toContain(apr.credential) // 只有掩码

    const consumerId = listBody.consumers[0].id

    expect((await renew(authed(`http://x/a/${consumerId}/renew`, 'POST', tk, { validTo: '2027-01-01' }), ctx(consumerId))).status).toBe(200)
    expect((await renew(authed(`http://x/a/${consumerId}/renew`, 'POST', tk, {}), ctx(consumerId))).status).toBe(400)
    // 过去时刻的 validTo → 400（不得变相吊销）
    expect((await renew(authed(`http://x/a/${consumerId}/renew`, 'POST', tk, { validTo: '2000-01-01' }), ctx(consumerId))).status).toBe(400)

    expect((await revoke(authed(`http://x/a/${consumerId}/revoke`, 'POST', tk), ctx(consumerId))).status).toBe(200)
    expect(deps.consumers.getById(consumerId)!.status).toBe('revoked')
    expect((await revoke(authed('http://x/a/999/revoke', 'POST', tk), ctx(999))).status).toBe(404)
  })

  test('metrics→200 {summary, byModel}', async () => {
    const deps = getDeps()
    const { id } = seedPending(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctx(id))
    const consumerId = deps.consumers.getByApplicationId(id)!.id
    const r = await consumerMetrics(authed(`http://x/api/admin/consumers/${consumerId}/metrics?window=30d`, 'GET', tk), ctx(consumerId))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.summary).toHaveProperty('inputToken')
    expect(Array.isArray(body.byModel)).toBe(true)

    // 非法 start/end → 400（而非误报 502）
    const bad = await consumerMetrics(
      authed(`http://x/api/admin/consumers/${consumerId}/metrics?granularity=day&start=abc&end=def`, 'GET', tk),
      ctx(consumerId),
    )
    expect(bad.status).toBe(400)
  })

  test('renew 守卫: 长期 consumer→400, 已吊销→409（I5）', async () => {
    const deps = getDeps()
    const tk = await token()
    // 长期申请 → approve → validity_type=long
    const longId = deps.applicationService.submit({
      applicant_name: '王', applicant_empno: 'E9', business_system: '长期系统', scenario: 's',
      models: ['qwen-turbo'], remark: '', validity_type: 'long', valid_from: null, valid_to: null,
    }).id
    await approve(authed(`http://x/a/${longId}/approve`, 'POST', tk), ctx(longId))
    const longCid = deps.consumers.getByApplicationId(longId)!.id
    expect((await renew(authed(`http://x/a/${longCid}/renew`, 'POST', tk, { validTo: '2030-01-01' }), ctx(longCid))).status).toBe(400)

    // 短期 → approve → revoke → renew 应 409
    const { id: shortId } = seedPending(deps)
    await approve(authed(`http://x/a/${shortId}/approve`, 'POST', tk), ctx(shortId))
    const shortCid = deps.consumers.getByApplicationId(shortId)!.id
    await revoke(authed(`http://x/a/${shortCid}/revoke`, 'POST', tk), ctx(shortCid))
    expect((await renew(authed(`http://x/a/${shortCid}/renew`, 'POST', tk, { validTo: '2030-01-01' }), ctx(shortCid))).status).toBe(409)
  })
})

describe('模型目录', () => {
  test('POST 新增→201; GET 含新项; PATCH 禁用→200 且 enabled=0', async () => {
    const tk = await token()
    expect((await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'gpt-4o', display_name: 'GPT-4o' }))).status).toBe(201)
    expect((await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: '', display_name: '' }))).status).toBe(400)

    const listR = await listModels(authed('http://x/api/admin/models', 'GET', tk))
    const models = (await listR.json()).models
    const gpt = models.find((m: { model_key: string }) => m.model_key === 'gpt-4o')
    expect(gpt).toBeTruthy()

    expect((await patchModel(authed(`http://x/api/admin/models/${gpt.id}`, 'PATCH', tk, { enabled: false }), ctx(gpt.id))).status).toBe(200)
    expect((await patchModel(authed(`http://x/api/admin/models/${gpt.id}`, 'PATCH', tk, { enabled: 'no' }), ctx(gpt.id))).status).toBe(400)
    expect((await patchModel(authed('http://x/api/admin/models/999999', 'PATCH', tk, { enabled: true }), ctx(999999))).status).toBe(404)
    const after = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    expect(after.find((m: { model_key: string }) => m.model_key === 'gpt-4o').enabled).toBe(0)
  })

  test('POST 已禁用模型仅改显示名（不传 enabled）→ 保持禁用, 不重新上架（I8）', async () => {
    const tk = await token()
    await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'legacy', display_name: 'Legacy', enabled: false }))
    let models = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    expect(models.find((m: { model_key: string }) => m.model_key === 'legacy').enabled).toBe(0)
    // 仅改显示名，不带 enabled/sort_order → 应沿用旧值（仍禁用）
    expect((await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'legacy', display_name: 'Legacy v2' }))).status).toBe(201)
    models = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    const legacy = models.find((m: { model_key: string }) => m.model_key === 'legacy')
    expect(legacy.display_name).toBe('Legacy v2')
    expect(legacy.enabled).toBe(0)
  })
})

describe('总览', () => {
  test('GET overview→200 {topN, byBusinessSystem, expiringSoon}', async () => {
    const tk = await token()
    const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(Array.isArray(body.topN)).toBe(true)
    expect(Array.isArray(body.byBusinessSystem)).toBe(true)
    expect(Array.isArray(body.expiringSoon)).toBe(true)
  })
})
