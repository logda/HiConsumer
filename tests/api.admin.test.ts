import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps, type Deps } from '@/lib/deps'
import { POST as login } from '@/app/api/admin/login/route'
import { GET as listApplications } from '@/app/api/admin/applications/route'
import { POST as approve } from '@/app/api/admin/applications/[id]/approve/route'
import { POST as reject } from '@/app/api/admin/applications/[id]/reject/route'
import { GET as listConsumers } from '@/app/api/admin/consumers/route'
import { GET as consumerMetrics } from '@/app/api/admin/consumers/[id]/metrics/route'
import { GET as globalMetrics } from '@/app/api/admin/metrics/global/route'
import { GET as getCredential } from '@/app/api/admin/consumers/[id]/credential/route'
import { POST as revokeGrant } from '@/app/api/admin/consumers/[id]/grants/[grantId]/revoke/route'
import { GET as listModels, POST as createModel } from '@/app/api/admin/models/route'
import { PATCH as patchModel } from '@/app/api/admin/models/[id]/route'
import { GET as overview } from '@/app/api/admin/overview/route'
import { GET as listSystems, POST as createSystem } from '@/app/api/admin/systems/route'
import { GET as systemDetail, PATCH as patchSystem } from '@/app/api/admin/systems/[id]/route'
import { POST as systemStatus } from '@/app/api/admin/systems/[id]/status/route'
import { POST as upsertGrant } from '@/app/api/admin/systems/[id]/grants/route'
import { GET as failedGrants } from '@/app/api/admin/grants/failed/route'
import { POST as retryGrants } from '@/app/api/admin/grants/retry/route'
import { GET as listExternalConsumers } from '@/app/api/admin/external-consumers/route'
import { POST as importExternalConsumer } from '@/app/api/admin/external-consumers/import/route'
import { GET as getSettings, PUT as putSettings } from '@/app/api/admin/settings/route'
import { GET as listSystemRequests } from '@/app/api/admin/system-requests/route'
import { POST as approveSystemRequest } from '@/app/api/admin/system-requests/[id]/approve/route'
import { POST as rejectSystemRequest } from '@/app/api/admin/system-requests/[id]/reject/route'
import { GET as publicSystems } from '@/app/api/systems/route'
import { GET as rollupStatus } from '@/app/api/admin/metrics/rollups/status/route'
import { GET as rollupJobs } from '@/app/api/admin/metrics/rollups/jobs/route'
import { POST as rollupRebuild } from '@/app/api/admin/metrics/rollups/rebuild/route'
import type { DailyUsageFact } from '@/lib/db/dailyUsage.repo'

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
const ctxId = (id: string | number) => ({ params: { id: String(id) } }) as any
const ctxGrant = (id: string | number, grantId: string | number) =>
  ({ params: { id: String(id), grantId: String(grantId) } }) as any

beforeEach(() => {
  // 单一 fetch mock 同时服务 Console 与 Prometheus(/api/v1/query)。同步 best-effort，全放行即可。
  globalThis.fetch = (async (url: string) => {
    const u = typeof url === 'string' ? url : String(url)
    if (u.includes('/api/v1/query')) {
      return { ok: true, status: 200, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }) }
    }
    return { ok: true, status: 200, json: async () => ({ success: true, message: '', data: {} }) }
  }) as any
  resetDeps()
  const deps = getDeps()
  // add/renew 要求模型绑定路由；测试统一给 qwen-turbo 配置一条路由名。
  deps.modelCatalog.upsert(
    { model_key: 'qwen-turbo', display_name: 'Qwen Turbo', route_name: 'ai-route-qwen-turbo', enabled: 1, sort_order: 1 },
    deps.clock(),
  )
})

async function token(user = 'admin', pass = 'pw'): Promise<string> {
  const r = await login(asReq(new Request('http://x/api/admin/login', { method: 'POST', body: JSON.stringify({ username: user, password: pass }) })))
  const body = await r.json()
  return body.token
}
const authed = (url: string, method: string, tk: string, body?: unknown) =>
  asReq(new Request(url, { method, headers: { Authorization: `Bearer ${tk}` }, body: body === undefined ? undefined : JSON.stringify(body) }))

let codeSeq = 0
/** 管理端建档（唯一 system_code）后提交一张 add 申请，返回 SubmitResult。 */
function seedApplication(deps: Deps, expiresIn = '2099-12-10') {
  const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
  const { id: systemId } = deps.applicationService.adminCreateSystem(
    { system_code: `SYS${++codeSeq}`, name: '客服助手', owner_empnos: ['E1'] },
    'admin',
  )
  return deps.applicationService.submit({
    system_id: systemId,
    request_type: 'add',
    applicant_empno: 'E1', // 建档负责人之一（姓名退场：只用工号）
    scenario: 's',
    remark: '',
    items: [{ model_id: modelId, requested_expires_at: expiresIn }],
  })
}
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('守卫', () => {
  test('未带 token 的管理接口→401', async () => {
    const r = await approve(asReq(new Request('http://x/api/admin/applications/1/approve', { method: 'POST' })), ctxId(1))
    expect(r.status).toBe(401)
  })
  test('无效 token→401', async () => {
    const r = await listConsumers(authed('http://x/api/admin/consumers', 'GET', 'garbage'))
    expect(r.status).toBe(401)
  })
})

describe('登录', () => {
  test('错误密码→无 token', async () => {
    expect(await token('admin', 'wrong')).toBeFalsy()
  })
  test('正确凭据→token', async () => {
    expect(await token()).toBeTruthy()
  })
})

describe('审批', () => {
  test('审批 pending→200 {applicationId,systemId,consumerName,firstActivated,syncPending}（不返回 credential）; 二次→409', async () => {
    const deps = getDeps()
    const { id } = seedApplication(deps)
    const tk = await token()

    const r1 = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctxId(id))
    expect(r1.status).toBe(200)
    const b1 = await r1.json()
    expect(b1).toMatchObject({ applicationId: id, firstActivated: true, syncPending: true })
    expect(b1.consumerName).toBeTruthy()
    expect(b1.systemId).toBeGreaterThan(0)
    expect(b1).not.toHaveProperty('credential') // 方案§7：审批响应不再返回明文 Key

    const r2 = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctxId(id))
    expect(r2.status).toBe(409)
  })

  test('GET applications?status=pending 列出待审批', async () => {
    const deps = getDeps()
    seedApplication(deps)
    const tk = await token()
    const r = await listApplications(authed('http://x/api/admin/applications?status=pending', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.applications.length).toBe(1)
    // 姓名退场：管理端 API 契约不得透出姓名键（历史行可能含真名）。
    expect(JSON.stringify(body)).not.toContain('"applicant_name"')
  })

  test('GET applications?status=pending 内嵌 items/current_grants/system_status（审批预览，方案§7）', async () => {
    const deps = getDeps()
    seedApplication(deps)
    const tk = await token()
    const r = await listApplications(authed('http://x/api/admin/applications?status=pending', 'GET', tk))
    const app = (await r.json()).applications[0]
    expect(app.system_status).toBe('active') // 系统由管理端建档，提交时即 active
    expect(app.items[0].model_key).toBe('qwen-turbo')
    expect(app.items[0].display_name).toBe('Qwen Turbo')
    expect(String(app.items[0].requested_expires_at)).toContain('2099-12-10')
    expect(app.current_grants).toEqual([]) // 尚未批准 → 无当前权限
  })

  test('驳回 pending→200; 二次驳回→409', async () => {
    const deps = getDeps()
    const { id } = seedApplication(deps)
    const tk = await token()
    const r1 = await reject(authed(`http://x/api/admin/applications/${id}/reject`, 'POST', tk, { reason: '信息不全' }), ctxId(id))
    expect(r1.status).toBe(200)
    const r2 = await reject(authed(`http://x/api/admin/applications/${id}/reject`, 'POST', tk, { reason: 'x' }), ctxId(id))
    expect(r2.status).toBe(409)
  })

  test('审批/驳回不存在的申请→404', async () => {
    const tk = await token()
    expect((await approve(authed('http://x/a/999999/approve', 'POST', tk), ctxId(999999))).status).toBe(404)
    expect((await reject(authed('http://x/a/999999/reject', 'POST', tk, { reason: 'x' }), ctxId(999999))).status).toBe(404)
  })

  test('审批冲突（add 已有有效权限）→409', async () => {
    const deps = getDeps()
    const tk = await token()
    const first = seedApplication(deps)
    await approve(authed(`http://x/a/${first.id}/approve`, 'POST', tk), ctxId(first.id))
    // 同一系统再提一张 add（同模型已有有效权限）→ 批准整体冲突
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const second = deps.applicationService.submit({
      system_id: first.systemId,
      request_type: 'add',
      applicant_empno: 'E1',
      scenario: 's2',
      remark: '',
      items: [{ model_id: modelId, requested_expires_at: '2099-12-10' }],
    })
    const r = await approve(authed(`http://x/a/${second.id}/approve`, 'POST', tk), ctxId(second.id))
    expect(r.status).toBe(409)
    expect(deps.applications.getById(second.id)!.status).toBe('pending') // 未落 approved
  })

  test('网关同步失败不回退审批：approve 仍 200、申请 approved、消费者 active（方案§5）', async () => {
    globalThis.fetch = (async (url: string, opts?: { method?: string }) => {
      const u = String(url)
      if (u.includes('/api/v1/query')) return { ok: true, status: 200, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }) }
      // 网关全 500：createConsumer/allow 写入都失败
      return { ok: false, status: 500, json: async () => ({ success: false, message: 'console down' }) }
    }) as any
    resetDeps()
    const deps = getDeps()
    // 重置后是全新空库，须重新播种模型目录（beforeEach 的播种已随旧库丢弃）。
    deps.modelCatalog.upsert(
      { model_key: 'qwen-turbo', display_name: 'Qwen Turbo', route_name: 'ai-route-qwen-turbo', enabled: 1, sort_order: 1 },
      deps.clock(),
    )
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    const r = await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctxId(id))
    expect(r.status).toBe(200)
    expect(deps.applications.getById(id)!.status).toBe('approved')
    expect(deps.consumers.getBySystemId(systemId)!.status).toBe('active')
  })
})

describe('系统管理', () => {
  test('GET systems→200 含新系统', async () => {
    const deps = getDeps()
    const { systemId } = seedApplication(deps)
    const tk = await token()
    const r = await listSystems(authed('http://x/api/admin/systems', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    const row = body.systems.find((s: { id: number }) => s.id === systemId)
    expect(row).toBeTruthy()
    expect(row.owner_empnos).toEqual(['E1']) // 多负责人数组透出
    // 姓名退场：列表不得透出 owner_name 键。
    expect(JSON.stringify(body)).not.toContain('"owner_name"')
  })

  test('GET systems/[id] 详情→200 {system, consumer(掩码不含明文), grants, applications}', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))

    const r = await systemDetail(authed(`http://x/api/admin/systems/${systemId}`, 'GET', tk), ctxId(systemId))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.system.id).toBe(systemId)
    expect(body.system.owner_empnos).toEqual(['E1']) // 多负责人数组透出
    // 姓名退场：system 与内嵌 applications 均不得透出姓名键。
    expect(JSON.stringify(body)).not.toContain('"owner_name"')
    expect(JSON.stringify(body)).not.toContain('"applicant_name"')
    expect(body.consumer).toBeTruthy()
    expect(body.consumer).not.toHaveProperty('credential') // 明文绝不进详情
    expect(body.consumer.credential_mask).toMatch(/^sk-\*\*\*\*/)
    expect(body.grants.length).toBe(1)
    expect(body.grants[0].model_key).toBe('qwen-turbo')
    expect(body.applications.length).toBe(1)
    expect(Array.isArray(body.applications[0].items)).toBe(true)

    // 明文经 credential 接口可取回，且与详情掩码尾号一致
    const cred = await (await getCredential(authed(`http://x/api/admin/consumers/${body.consumer.id}/credential`, 'GET', tk), ctxId(body.consumer.id))).json()
    expect(cred.credential).toMatch(/^sk-/)
    expect(body.consumer.credential_mask.slice(-4)).toBe(cred.credential.slice(-4))
  })

  test('GET systems/[id] 不存在→404', async () => {
    const tk = await token()
    expect((await systemDetail(authed('http://x/api/admin/systems/999999', 'GET', tk), ctxId(999999))).status).toBe(404)
  })

  test('PATCH systems/[id] 改名+换负责人→200 且整体替换; 不存在→404; 空负责人→400; 未授权→401', async () => {
    const deps = getDeps()
    const { systemId } = seedApplication(deps)
    const tk = await token()

    const r = await patchSystem(authed(`http://x/api/admin/systems/${systemId}`, 'PATCH', tk, { name: '新名字', owner_empnos: ['E2', 'E3'] }), ctxId(systemId))
    expect(r.status).toBe(200)
    expect(deps.systems.getById(systemId)!.name).toBe('新名字')
    expect(deps.systemOwners.listBySystem(systemId)).toEqual(['E2', 'E3']) // 整体替换：原 E1 移除

    expect((await patchSystem(authed('http://x/api/admin/systems/999999', 'PATCH', tk, { name: 'x' }), ctxId(999999))).status).toBe(404)
    expect((await patchSystem(authed(`http://x/api/admin/systems/${systemId}`, 'PATCH', tk, { owner_empnos: [] }), ctxId(systemId))).status).toBe(400)
    expect((await patchSystem(asReq(new Request(`http://x/api/admin/systems/${systemId}`, { method: 'PATCH' })), ctxId(systemId))).status).toBe(401)
  })

  test('停用系统：缺原因→400; 有原因→200+disabled; 再停→409', async () => {
    const deps = getDeps()
    const { systemId } = seedApplication(deps)
    const tk = await token()
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'disable' }), ctxId(systemId))).status).toBe(400)
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'disable', reason: '违规' }), ctxId(systemId))).status).toBe(200)
    expect(deps.systems.getById(systemId)!.status).toBe('disabled')
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'disable', reason: 'again' }), ctxId(systemId))).status).toBe(409)
  })

  test('恢复系统：未停用→409; 停用后恢复→200+active', async () => {
    const deps = getDeps()
    const { systemId } = seedApplication(deps)
    const tk = await token()
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'restore' }), ctxId(systemId))).status).toBe(409)
    await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'disable', reason: 'x' }), ctxId(systemId))
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'restore' }), ctxId(systemId))).status).toBe(200)
    expect(deps.systems.getById(systemId)!.status).toBe('active')
  })

  test('停用/恢复不存在系统→404; 未知 action→400', async () => {
    const tk = await token()
    expect((await systemStatus(authed('http://x/a/999999/status', 'POST', tk, { action: 'disable', reason: 'x' }), ctxId(999999))).status).toBe(404)
    const deps = getDeps()
    const { systemId } = seedApplication(deps)
    expect((await systemStatus(authed(`http://x/a/${systemId}/status`, 'POST', tk, { action: 'bogus' }), ctxId(systemId))).status).toBe(400)
  })
})

describe('授权撤销（管理员紧急撤销走审批链）', () => {
  test('撤销有效授权→200 {ok,applicationId}+grant revoked; 再撤→409; 归属不符→404', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumer = deps.consumers.getBySystemId(systemId)!
    const grant = deps.grants.listByConsumer(consumer.id)[0]

    const r = await revokeGrant(authed(`http://x/a/${consumer.id}/grants/${grant.id}/revoke`, 'POST', tk, { reason: '滥用' }), ctxGrant(consumer.id, grant.id))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.ok).toBe(true)
    expect(body.applicationId).toBeGreaterThan(0)
    expect(deps.grants.getById(grant.id)!.status).toBe('revoked')

    // 已撤销，无有效权限 → 409
    const r2 = await revokeGrant(authed(`http://x/a/${consumer.id}/grants/${grant.id}/revoke`, 'POST', tk, { reason: 'x' }), ctxGrant(consumer.id, grant.id))
    expect(r2.status).toBe(409)

    // grantId 不属于该 consumer → 404
    const r3 = await revokeGrant(authed(`http://x/a/${consumer.id}/grants/999999/revoke`, 'POST', tk, { reason: 'x' }), ctxGrant(consumer.id, 999999))
    expect(r3.status).toBe(404)
  })
})

describe('补偿重试', () => {
  test('GET grants/failed→200 数组，含 consumer_name/model_key/system（同步异常可读）', async () => {
    // 网关全 500：approve 后权限停在 sync failed，落入 listPendingSync。
    globalThis.fetch = (async (url: string) => {
      const u = String(url)
      if (u.includes('/api/v1/query')) return { ok: true, status: 200, json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }) }
      return { ok: false, status: 500, json: async () => ({ success: false, message: 'console down' }) }
    }) as any
    resetDeps()
    const deps = getDeps()
    deps.modelCatalog.upsert(
      { model_key: 'qwen-turbo', display_name: 'Qwen Turbo', route_name: 'ai-route-qwen-turbo', enabled: 1, sort_order: 1 },
      deps.clock(),
    )
    const { id } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/api/admin/applications/${id}/approve`, 'POST', tk), ctxId(id))
    const r = await failedGrants(authed('http://x/api/admin/grants/failed', 'GET', tk))
    expect(r.status).toBe(200)
    const grants = (await r.json()).grants
    expect(Array.isArray(grants)).toBe(true)
    expect(grants.length).toBeGreaterThan(0)
    expect(grants[0].model_key).toBe('qwen-turbo')
    expect(grants[0].system).toBe('客服助手')
    expect(typeof grants[0].consumer_name).toBe('string')
  })

  test('POST grants/retry→200 SyncResult 形状', async () => {
    const deps = getDeps()
    const { id } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const r = await retryGrants(authed('http://x/api/admin/grants/retry', 'POST', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body).toHaveProperty('grantsAdded')
    expect(body).toHaveProperty('failed')
  })
})

describe('消费者', () => {
  test('列表不含明文', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const cred = (await (await getCredential(authed(`http://x/api/admin/consumers/${deps.consumers.getBySystemId(systemId)!.id}/credential`, 'GET', tk), ctxId(1))).json()).credential

    const list = await listConsumers(authed('http://x/api/admin/consumers', 'GET', tk))
    expect(list.status).toBe(200)
    const listBody = await list.json()
    expect(listBody.consumers.length).toBe(1)
    expect(JSON.stringify(listBody)).not.toContain(cred) // 只有掩码
  })

  test('揭示接口: 未授权→401; consumer 不存在→404', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumerId = deps.consumers.getBySystemId(systemId)!.id

    const unauth = await getCredential(
      asReq(new Request(`http://x/api/admin/consumers/${consumerId}/credential`, { method: 'GET' })),
      ctxId(consumerId),
    )
    expect(unauth.status).toBe(401)
    const nf = await getCredential(authed('http://x/api/admin/consumers/999999/credential', 'GET', tk), ctxId(999999))
    expect(nf.status).toBe(404)
  })

  test('揭示接口: 未开通(reserved)消费者 credential 为 null→200 {credential:null}', async () => {
    const deps = getDeps()
    const tk = await token()
    const systemId = deps.systems.insert(
      // repo 层签名不变：仍用 owner_name/owner_empno 两列（姓名退场写空串）。
      { system_code: 'NOCRED', name: '未开通', owner_name: '', owner_empno: 'E9', status: 'pending' },
      deps.clock(),
    )
    const consumerId = deps.consumers.reserve({ system_id: systemId, consumer_name: 'agent-nocred', created_at: deps.clock() })
    const r = await getCredential(authed(`http://x/api/admin/consumers/${consumerId}/credential`, 'GET', tk), ctxId(consumerId))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ credential: null })
  })

  test('metrics→200 新契约 {summary,byModel,timeseries,monthSeries,freshness}；start/end 被忽略', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumerId = deps.consumers.getBySystemId(systemId)!.id
    const r = await consumerMetrics(
      authed(`http://x/api/admin/consumers/${consumerId}/metrics?window=30d&start=abc&end=def`, 'GET', tk),
      ctxId(consumerId),
    )
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.summary).toHaveProperty('inputToken')
    expect(Array.isArray(body.byModel)).toBe(true)
    expect(Array.isArray(body.timeseries)).toBe(true)
    expect(Array.isArray(body.monthSeries)).toBe(true)
    expect(body.freshness).toMatchObject({ status: 'backfilling' }) // 未回填 → 展示已归档部分数据（读写分离 spec §4.1）
  })

  test('metrics bootstrap complete→数值来自 SQLite 日汇总（按 consumer_name 过滤）', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumerId = deps.consumers.getBySystemId(systemId)!.id
    const name = deps.consumers.getById(consumerId)!.consumer_name
    const fact = (consumer_name: string, input_tokens: number): DailyUsageFact => ({
      usage_date: '2026-10-27',
      consumer_name,
      model: 'qwen-turbo',
      input_tokens,
      output_tokens: 50,
      request_count: 10,
      service_duration_ms: 2000,
      first_token_duration_ms: 500,
    })
    deps.dailyUsage.replaceDaily('2026-10-27', [fact(name, 100), fact('other-consumer', 999)], '2026-10-27T23:00:00.000Z')
    deps.dailyUsage.setState({ bootstrap_status: 'complete', last_success_at: '2026-10-28T02:10:00.000Z', last_error: null }, '2026-10-28T02:10:00.000Z')

    const r = await consumerMetrics(authed(`http://x/api/admin/consumers/${consumerId}/metrics?window=30d`, 'GET', tk), ctxId(consumerId))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.summary).toMatchObject({ inputToken: 100, outputToken: 50, requests: 10 }) // other-consumer 的 999 不计入
    expect(body.freshness).toMatchObject({ dataThrough: '2026-10-27', availableFrom: '2026-10-27' })
    expect(body.byModel).toEqual([{ model: 'qwen-turbo', input: 100, output: 50, requests: 10 }])
  })

  test('metrics granularity=hour→400；非法 granularity→400；非法 window→400；未授权→401', async () => {
    const deps = getDeps()
    const { id, systemId } = seedApplication(deps)
    const tk = await token()
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumerId = deps.consumers.getBySystemId(systemId)!.id
    const base = `http://x/api/admin/consumers/${consumerId}/metrics`
    expect((await consumerMetrics(authed(`${base}?granularity=hour`, 'GET', tk), ctxId(consumerId))).status).toBe(400)
    expect((await consumerMetrics(authed(`${base}?granularity=bogus`, 'GET', tk), ctxId(consumerId))).status).toBe(400)
    expect((await consumerMetrics(authed(`${base}?window=99999d`, 'GET', tk), ctxId(consumerId))).status).toBe(400)
    expect((await consumerMetrics(authed(`${base}?window=abc`, 'GET', tk), ctxId(consumerId))).status).toBe(400)
    expect(
      (await consumerMetrics(asReq(new Request(base, { method: 'GET' })), ctxId(consumerId))).status,
    ).toBe(401)
  })
})

describe('全局用量（整体看板）', () => {
  test('GET metrics/global→200 新契约 {summary,byModel,timeseries,monthSeries,bySystemTrend,freshness}；start/end 被忽略', async () => {
    const tk = await token()
    const r = await globalMetrics(authed('http://x/api/admin/metrics/global?window=30d&start=abc&end=def', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.summary).toHaveProperty('inputToken')
    expect(Array.isArray(body.byModel)).toBe(true)
    expect(Array.isArray(body.timeseries)).toBe(true)
    expect(Array.isArray(body.monthSeries)).toBe(true)
    expect(Array.isArray(body.bySystemTrend)).toBe(true) // 各系统趋势（未回填 → 空数组）
    expect(body.freshness).toMatchObject({ status: 'backfilling' }) // 未回填 → 展示已归档部分数据（读写分离 spec §4.1）

    const r2 = await globalMetrics(authed('http://x/api/admin/metrics/global?granularity=week', 'GET', tk))
    expect(r2.status).toBe(200)
    expect(Array.isArray((await r2.json()).timeseries)).toBe(true)
  })

  test('metrics/global bootstrap complete→数值来自 SQLite 日汇总，bySystemTrend 含已建档系统、排除未知桶', async () => {
    const deps = getDeps()
    const tk = await token()
    // 建一个真实系统+消费者（审批后建档），其 consumer 归属该系统；c1 无档案 → 未知桶
    const { id, systemId } = seedApplication(deps)
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumer = deps.consumers.getBySystemId(systemId)!
    const system = deps.systems.getById(systemId)!
    deps.dailyUsage.replaceDaily(
      '2026-10-27',
      [
        { usage_date: '2026-10-27', consumer_name: consumer.consumer_name, model: 'qwen-turbo', input_tokens: 100, output_tokens: 50, request_count: 10, service_duration_ms: 2000, first_token_duration_ms: 500 },
        { usage_date: '2026-10-27', consumer_name: 'c1', model: 'qwen-turbo', input_tokens: 999, output_tokens: 0, request_count: 9, service_duration_ms: 0, first_token_duration_ms: 0 },
      ],
      '2026-10-27T23:00:00.000Z',
    )
    deps.dailyUsage.setState({ bootstrap_status: 'complete', last_success_at: '2026-10-28T02:10:00.000Z', last_error: null }, '2026-10-28T02:10:00.000Z')
    const r = await globalMetrics(authed('http://x/api/admin/metrics/global?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.summary).toMatchObject({ inputToken: 1099, outputToken: 50, requests: 19 })
    expect(body.freshness).toMatchObject({ dataThrough: '2026-10-27', availableFrom: '2026-10-27' })
    expect(body.monthSeries.at(-1)).toMatchObject({ ts: '2026-10-01T00:00:00.000Z', input: 1099 })
    // 各系统趋势：仅已建档系统一条（未知桶 c1 不输出），序列末点含当日该系统全部用量
    expect(body.bySystemTrend).toHaveLength(1)
    expect(body.bySystemTrend[0]).toMatchObject({ systemId, name: system.name })
    expect(body.bySystemTrend[0].series.at(-1)).toMatchObject({ input: 100, output: 50, requests: 10 })
  })

  test('metrics/global granularity=hour→400; 非法 granularity→400; 非法 window→400; 未授权→401', async () => {
    const tk = await token()
    const base = 'http://x/api/admin/metrics/global'
    expect((await globalMetrics(authed(`${base}?granularity=hour`, 'GET', tk))).status).toBe(400)
    expect((await globalMetrics(authed(`${base}?granularity=bogus`, 'GET', tk))).status).toBe(400)
    expect((await globalMetrics(authed(`${base}?window=abc`, 'GET', tk))).status).toBe(400)
    expect((await globalMetrics(authed(`${base}?window=99999d`, 'GET', tk))).status).toBe(400)
    expect(
      (await globalMetrics(asReq(new Request(base, { method: 'GET' })))).status,
    ).toBe(401)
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

    expect((await patchModel(authed(`http://x/api/admin/models/${gpt.id}`, 'PATCH', tk, { enabled: false }), ctxId(gpt.id))).status).toBe(200)
    expect((await patchModel(authed(`http://x/api/admin/models/${gpt.id}`, 'PATCH', tk, { enabled: 'no' }), ctxId(gpt.id))).status).toBe(400)
    expect((await patchModel(authed('http://x/api/admin/models/999999', 'PATCH', tk, { enabled: true }), ctxId(999999))).status).toBe(404)
    const after = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    expect(after.find((m: { model_key: string }) => m.model_key === 'gpt-4o').enabled).toBe(0)
  })

  test('POST 已禁用模型仅改显示名（不传 enabled）→ 保持禁用（I8）', async () => {
    const tk = await token()
    await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'legacy', display_name: 'Legacy', enabled: false }))
    let models = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    expect(models.find((m: { model_key: string }) => m.model_key === 'legacy').enabled).toBe(0)
    expect((await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'legacy', display_name: 'Legacy v2' }))).status).toBe(201)
    models = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    const legacy = models.find((m: { model_key: string }) => m.model_key === 'legacy')
    expect(legacy.display_name).toBe('Legacy v2')
    expect(legacy.enabled).toBe(0)
  })

  test('路由占用：禁用条目不占路由可被新条目复用；与启用条目撞路由 → 400 可读错误', async () => {
    const tk = await token()
    // beforeEach 已让 qwen-turbo（启用）绑定 ai-route-qwen-turbo；先禁用它模拟「写错 model_key」
    const turboId = getDeps().modelCatalog.getByKey('qwen-turbo')!.id
    expect((await patchModel(authed(`http://x/api/admin/models/${turboId}`, 'PATCH', tk, { enabled: false }), ctxId(turboId))).status).toBe(200)

    // 新建正确条目绑定同一路由 → 201（此前为 UNIQUE constraint → 500 请求失败）
    const fixed = await createModel(
      authed('http://x/api/admin/models', 'POST', tk, { model_key: 'qwen-turbo-fixed', display_name: 'Turbo Fixed', route_name: 'ai-route-qwen-turbo' }),
    )
    expect(fixed.status).toBe(201)
    const models = (await (await listModels(authed('http://x/api/admin/models', 'GET', tk))).json()).models
    expect(models.find((m: { model_key: string }) => m.model_key === 'qwen-turbo-fixed').route_name).toBe('ai-route-qwen-turbo')
    expect(models.find((m: { model_key: string }) => m.model_key === 'qwen-turbo').route_name).toBe('ai-route-qwen-turbo')

    // 再启用旧条目 → 与新条目撞路由 → 400（非 500），文案可读
    const reEnable = await patchModel(authed(`http://x/api/admin/models/${turboId}`, 'PATCH', tk, { enabled: true }), ctxId(turboId))
    expect(reEnable.status).toBe(400)
    expect((await reEnable.json()).error).toMatch(/已被启用中的模型 qwen-turbo-fixed 占用/)

    // POST 两个启用条目绑同一路由 → 400
    const dup = await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'dup', display_name: 'Dup', route_name: 'ai-route-qwen-turbo' }))
    expect(dup.status).toBe(400)
    // 同一 model_key 再次保存（更新自身）不视为冲突
    expect((await createModel(authed('http://x/api/admin/models', 'POST', tk, { model_key: 'qwen-turbo-fixed', display_name: 'Renamed', route_name: 'ai-route-qwen-turbo' }))).status).toBe(201)
  })
})

describe('总览', () => {
  test('GET overview→200 {byBusinessSystem, byBusinessSystemRequests, expiringSoon, freshness}', async () => {
    const tk = await token()
    const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(Array.isArray(body.byBusinessSystem)).toBe(true)
    expect(Array.isArray(body.byBusinessSystemRequests)).toBe(true)
    expect(Array.isArray(body.expiringSoon)).toBe(true)
    expect(body.freshness).toMatchObject({ status: 'backfilling' }) // 未回填 → 展示已归档部分数据（读写分离 spec §4.1）
  })

  test('overview bootstrap complete→按业务系统数值来自 SQLite 日汇总', async () => {
    const deps = getDeps()
    const tk = await token()
    const { id, systemId } = seedApplication(deps)
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const name = deps.consumers.getBySystemId(systemId)!.consumer_name
    deps.dailyUsage.replaceDaily(
      '2026-10-27',
      [
        { usage_date: '2026-10-27', consumer_name: name, model: 'qwen-turbo', input_tokens: 100, output_tokens: 50, request_count: 10, service_duration_ms: 0, first_token_duration_ms: 0 },
        { usage_date: '2026-10-27', consumer_name: 'unknown-probe', model: 'qwen-turbo', input_tokens: 7, output_tokens: 0, request_count: 3, service_duration_ms: 0, first_token_duration_ms: 0 },
      ],
      '2026-10-27T23:00:00.000Z',
    )
    deps.dailyUsage.setState({ bootstrap_status: 'complete', last_success_at: '2026-10-28T02:10:00.000Z', last_error: null }, '2026-10-28T02:10:00.000Z')

    const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const row = body.byBusinessSystem.find((x: any) => x.system_id === systemId)
    expect(row).toMatchObject({ businessSystem: '客服助手', total: 150 }) // token: 100+50，归并到所属系统
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reqRow = body.byBusinessSystemRequests.find((x: any) => x.system_id === systemId)
    expect(reqRow).toMatchObject({ total: 10 })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(body.byBusinessSystem.some((x: any) => x.system_id === null && x.businessSystem === '未知')).toBe(true) // 未建档探针归未知桶
    expect(body.freshness).toMatchObject({ dataThrough: '2026-10-27', availableFrom: '2026-10-27' })
  })

  test('overview 非法 window→400；未授权→401', async () => {
    const tk = await token()
    expect((await overview(authed('http://x/api/admin/overview?window=abc', 'GET', tk))).status).toBe(400)
    expect((await overview(authed('http://x/api/admin/overview?window=99999d', 'GET', tk))).status).toBe(400)
    expect(
      (await overview(asReq(new Request('http://x/api/admin/overview', { method: 'GET' })))).status,
    ).toBe(401)
  })

  test('overview 不再返回消费者级 topN/topNByRequests（看板只按系统聚合）', async () => {
    const tk = await token()
    const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const b = await r.json()
    expect('topN' in b).toBe(false)
    expect('topNByRequests' in b).toBe(false)
  })

  test('overview byBusinessSystem 每行携带 system_id（供看板下钻，读日汇总）', async () => {
    const deps = getDeps()
    const tk = await token()
    // seed 一个系统并审批出 consumer，把其网关身份名写入日汇总，供按系统聚合对齐。
    const { id, systemId } = seedApplication(deps)
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))
    const consumerName = deps.consumers.getBySystemId(systemId)?.consumer_name ?? ''
    expect(consumerName).toBeTruthy()
    deps.dailyUsage.replaceDaily(
      '2026-10-27',
      [{ usage_date: '2026-10-27', consumer_name: consumerName, model: 'qwen-turbo', input_tokens: 100, output_tokens: 0, request_count: 0, service_duration_ms: 0, first_token_duration_ms: 0 }],
      '2026-10-27T23:00:00.000Z',
    )

    const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
    expect(r.status).toBe(200)
    const b = await r.json()
    expect(b.byBusinessSystem.length).toBeGreaterThan(0)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(b.byBusinessSystem.every((row: any) => 'system_id' in row)).toBe(true)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const row = b.byBusinessSystem.find((x: any) => x.system_id === systemId)
    expect(row).toBeTruthy()
    expect(row.businessSystem).toBe('客服助手')
  })

  test('expiringSoon 基于当前权限到期日派生（含系统名）', async () => {
    const deps = getDeps()
    const tk = await token()
    // 3 天后到期 → 落入默认 7 天窗口
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
    const { id, systemId } = seedApplication(deps, soon)
    await approve(authed(`http://x/a/${id}/approve`, 'POST', tk), ctxId(id))

    const r = await overview(authed('http://x/api/admin/overview?soonDays=7', 'GET', tk))
    const body = await r.json()
    expect(body.expiringSoon.length).toBe(1)
    expect(body.expiringSoon[0].system).toBe('客服助手')
    expect(body.expiringSoon[0].system_id).toBe(systemId)
  })
})

describe('POST /api/admin/systems', () => {
  test('建档成功 → 201 {id}, 系统 active', async () => {
    const tk = await token()
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'NEWSYS', name: '新系统', owner_empnos: ['W1'] }))
    expect(r.status).toBe(201)
    const { id } = await r.json()
    expect(getDeps().systems.getById(id)!.status).toBe('active')
  })
  test('重复编码 → 400', async () => {
    const tk = await token()
    await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'DUP', name: 'a', owner_empnos: ['c'] }))
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'dup', name: 'a2', owner_empnos: ['c'] }))
    expect(r.status).toBe(400)
  })
  test('缺字段 → 400', async () => {
    const tk = await token()
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'X' }))
    expect(r.status).toBe(400)
  })
  test('未授权 → 401', async () => {
    const r = await createSystem(asReq(new Request('http://x/api/admin/systems', { method: 'POST', body: JSON.stringify({ system_code: 'Y', name: 'y', owner_empnos: ['e'] }) })))
    expect(r.status).toBe(401)
  })
})

describe('POST /api/admin/systems/[id]/grants', () => {
  test('管理员直接授权 → 200 firstActivated', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT1', name: 'n', owner_empnos: ['e'] }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, requested_expires_at: '2099-12-31' }), ctxId(sid))
    expect(r.status).toBe(200)
    const b = await r.json(); expect(b.ok).toBe(true); expect(b.firstActivated).toBe(true)
  })
  test('系统不存在 → 404', async () => {
    const tk = await token()
    const r = await upsertGrant(authed('http://x/api/admin/systems/99999/grants', 'POST', tk, { model_id: 1 }), ctxId(99999))
    expect(r.status).toBe(404)
  })
  test('过期到期日 → 409', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT2', name: 'n', owner_empnos: ['e'] }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, requested_expires_at: '2000-01-01' }), ctxId(sid))
    expect(r.status).toBe(409)
  })
  test('缺 model_id → 400', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT3', name: 'n', owner_empnos: ['e'] }, 'admin')
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, {}), ctxId(sid))
    expect(r.status).toBe(400)
  })
  test('未授权 → 401', async () => {
    const r = await upsertGrant(asReq(new Request('http://x/api/admin/systems/1/grants', { method: 'POST', body: JSON.stringify({ model_id: 1 }) })), ctxId(1))
    expect(r.status).toBe(401)
  })
  test('畸形到期日(非严格 YYYY-MM-DD) → 400(不再 500 或静默错误语义)', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT4', name: 'n', owner_empnos: ['e'] }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    // 'abc' 不可解析; '2026-1-5' 非零填充(旧路径会静默当本地午夜); '2027-02-30' 伪日期
    for (const bad of ['abc', '2026-1-5', '2027-02-30']) {
      const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, requested_expires_at: bad }), ctxId(sid))
      expect(r.status).toBe(400)
    }
  })
  test('reason 超长(>2000) → 400', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT5', name: 'n', owner_empnos: ['e'] }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, reason: 'x'.repeat(2001) }), ctxId(sid))
    expect(r.status).toBe(400)
  })
})

describe('外部消费者导入接口', () => {
  test('GET external-consumers 未授权 → 401', async () => {
    const r = await listExternalConsumers(asReq(new Request('http://x/api/admin/external-consumers')))
    expect(r.status).toBe(401)
  })

  test('GET 成功过滤：已入库/缺 name/非对象/空 name 条目均剔除', async () => {
    const deps = getDeps()
    // 先平台建档一个系统并预留 agent-x，确保它作为已入库被过滤
    deps.applicationService.adminCreateSystem({ system_code: 'PLAT1', name: 'p', owner_empnos: ['e'] }, 'admin')
    const sysId = deps.systems.getByCode('PLAT1')!.id
    deps.consumers.reserve({ system_id: sysId, consumer_name: 'agent-x', created_at: deps.clock() })
    ;(deps.console as any).listConsumers = async () => [
      { name: 'ext-a' },
      { name: 'agent-x' },      // 已入库 → 过滤
      { displayName: '无name' }, // 缺 name → 跳过
      {},                        // 缺 name → 跳过
      'x',                       // 非对象 → 跳过
      { name: '' },              // 空 name → 跳过
    ]
    const tk = await token()
    const r = await listExternalConsumers(authed('http://x/api/admin/external-consumers', 'GET', tk))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ consumers: [{ name: 'ext-a' }] })
  })

  test('GET Console 抛错 → 502', async () => {
    const deps = getDeps()
    ;(deps.console as any).listConsumers = async () => { throw new Error('console down') }
    const tk = await token()
    const r = await listExternalConsumers(authed('http://x/api/admin/external-consumers', 'GET', tk))
    expect(r.status).toBe(502)
  })

  test('POST import 未授权 → 401', async () => {
    const r = await importExternalConsumer(asReq(new Request('http://x/api/admin/external-consumers/import', { method: 'POST', body: JSON.stringify({ consumer_name: 'e' }) })))
    expect(r.status).toBe(401)
  })

  test('POST body 非法 JSON → 400', async () => {
    const tk = await token()
    const r = await importExternalConsumer(asReq(new Request('http://x/api/admin/external-consumers/import', { method: 'POST', headers: { Authorization: `Bearer ${tk}` }, body: '{bad' })))
    expect(r.status).toBe(400)
  })

  test('POST schema 缺字段 → 400', async () => {
    const tk = await token()
    const r = await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, { consumer_name: 'ext-a' }))
    expect(r.status).toBe(400)
  })

  test('POST 成功 → 201 {id}，落库 external 形态', async () => {
    const deps = getDeps()
    const tk = await token()
    const r = await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, {
      consumer_name: 'ext-a', system_code: 'EXTA', name: '外部A', owner_empnos: ['e'],
    }))
    expect(r.status).toBe(201)
    const { id } = await r.json()
    expect(deps.systems.getById(id)!.origin).toBe('external')
    const consumer = deps.consumers.getByConsumerName('ext-a')!
    expect(consumer.origin).toBe('external')
    expect(consumer.sync_state).toBe('synced')
  })

  test('POST 重复认领同名消费者 → 409', async () => {
    const tk = await token()
    const body = { consumer_name: 'ext-dup', system_code: 'EXTDUP', name: 'n', owner_empnos: ['e'] }
    const r1 = await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, body))
    expect(r1.status).toBe(201)
    const r2 = await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, { ...body, system_code: 'EXTDUP2' }))
    expect(r2.status).toBe(409)
  })

  test('POST 系统编码冲突 → 409', async () => {
    const tk = await token()
    await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, { consumer_name: 'ext-c1', system_code: 'EXTC', name: 'n', owner_empnos: ['e'] }))
    const r = await importExternalConsumer(authed('http://x/api/admin/external-consumers/import', 'POST', tk, { consumer_name: 'ext-c2', system_code: 'EXTC', name: 'n', owner_empnos: ['e'] }))
    expect(r.status).toBe(409)
  })

  test('GET /api/systems（门户选择器）只列我负责的系统且不含外部系统', async () => {
    const deps = getDeps()
    // dev 身份为 DEV001：PLATPUB 由我负责才可见；外部系统即使被负责也排除。
    deps.applicationService.adminCreateSystem({ system_code: 'PLATPUB', name: '平台系统', owner_empnos: ['DEV001'] }, 'admin')
    deps.applicationService.importExternalConsumer({ consumer_name: 'ext-pub', system_code: 'EXTPUB', name: '外部系统', owner_empnos: ['DEV001'] }, 'admin')
    deps.applicationService.adminCreateSystem({ system_code: 'OTHERPUB', name: '他人系统', owner_empnos: ['OTHER1'] }, 'admin')
    const r = await publicSystems(asReq(new Request('http://x/api/systems')))
    const { systems } = await r.json()
    expect(systems.some((s: any) => s.system_code === 'PLATPUB')).toBe(true)
    expect(systems.some((s: any) => s.system_code === 'EXTPUB')).toBe(false)
    expect(systems.some((s: any) => s.system_code === 'OTHERPUB')).toBe(false)
  })
})

describe('用量日汇总状态与手工重建（rollups）', () => {
  test('GET rollups/status：未授权→401；授权→200 含 bootstrap_status/data_through', async () => {
    const deps = getDeps()
    const tk = await token()
    expect(
      (await rollupStatus(asReq(new Request('http://x/api/admin/metrics/rollups/status', { method: 'GET' })))).status,
    ).toBe(401)
    deps.dailyUsage.replaceDaily('2026-10-27', [], '2026-10-27T23:00:00.000Z')
    // data_through 是状态行列，由调度器写；测试直接 setState 模拟一次结算后的状态
    deps.dailyUsage.setState({ data_through: '2026-10-27', available_from: '2026-10-27' }, '2026-10-28T02:10:00.000Z')
    const r = await rollupStatus(authed('http://x/api/admin/metrics/rollups/status', 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.bootstrap_status).toBe('pending') // 新库惰性初始状态
    expect(body.data_through).toBe('2026-10-27')
    expect(body).toHaveProperty('configured_backfill_days')
    // 「近 N 天」结束日锚点：tz 下昨日（测试用真实时钟，仅断言格式不硬编码日期）
    expect(body.rebuild_to).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  test('POST rollups/rebuild：未授权→401；非法 body/日期/范围→400', async () => {
    const tk = await token()
    const url = 'http://x/api/admin/metrics/rollups/rebuild'
    expect((await rollupRebuild(asReq(new Request(url, { method: 'POST' })))).status).toBe(401)
    // 非 JSON body
    expect((await rollupRebuild(authed(url, 'POST', tk, undefined))).status).toBe(400)
    // 缺字段 / 非字符串
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: '2026-10-01' }))).status).toBe(400)
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: 123, to: '2026-10-27' }))).status).toBe(400)
    // 非法日历日 / from>to / 跨度>366 / to>昨日（今日=2026-10-28 真实时钟，用相对昨日稳健构造）
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: '2026-02-30', to: '2026-03-05' }))).status).toBe(400)
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: '2026-10-27', to: '2026-10-20' }))).status).toBe(400)
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: '2024-01-01', to: '2026-01-01' }))).status).toBe(400)
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    expect((await rollupRebuild(authed(url, 'POST', tk, { from: '2026-10-01', to: tomorrow }))).status).toBe(400)
  })

  test('POST rollups/rebuild：合法且空闲→202 {accepted:true,state} 并调 triggerRebuild；忙→409', async () => {
    const deps = getDeps()
    const tk = await token()
    const url = 'http://x/api/admin/metrics/rollups/rebuild'
    const calls: { from: string; to: string; actor: string }[] = []
    const real = deps.usageRollupScheduler.triggerRebuild.bind(deps.usageRollupScheduler)
    try {
      deps.usageRollupScheduler.triggerRebuild = ((from: string, to: string, actor: string) => {
        calls.push({ from, to, actor })
        return { accepted: true }
      }) as typeof real
      const r = await rollupRebuild(authed(url, 'POST', tk, { from: '2026-10-01', to: '2026-10-20' }))
      expect(r.status).toBe(202)
      const body = await r.json()
      expect(body.accepted).toBe(true)
      expect(body.state).toHaveProperty('bootstrap_status')
      // actor 为 admin 守卫返回的用户名（写入任务历史行）
      expect(calls).toEqual([{ from: '2026-10-01', to: '2026-10-20', actor: 'admin' }])

      deps.usageRollupScheduler.triggerRebuild = (() => ({ accepted: false, reason: 'busy' })) as typeof real
      const busy = await rollupRebuild(authed(url, 'POST', tk, { from: '2026-10-01', to: '2026-10-20' }))
      expect(busy.status).toBe(409)
      expect(await busy.json()).toMatchObject({ accepted: false, reason: 'busy' })
    } finally {
      deps.usageRollupScheduler.triggerRebuild = real // 断言失败也不泄漏 stub 给后续用例
    }
  })
})

describe('任务历史查询（rollups/jobs）', () => {
  const url = 'http://x/api/admin/metrics/rollups/jobs'

  /** 种子三行：manual(T01,partial) / manual(T02,running) / scheduled(T03,running)，返回各自 id。 */
  function seedJobs(deps: Deps) {
    const a = deps.rollupJobs.insertRunning({
      jobType: 'manual',
      actor: 'admin',
      from: '2026-10-01',
      to: '2026-10-05',
      totalDays: 5,
      startedAt: '2026-10-28T01:00:00.000Z',
    })
    const b = deps.rollupJobs.insertRunning({
      jobType: 'manual',
      actor: 'admin',
      from: '2026-10-10',
      to: '2026-10-12',
      totalDays: 3,
      startedAt: '2026-10-28T02:00:00.000Z',
    })
    const c = deps.rollupJobs.insertRunning({
      jobType: 'scheduled',
      actor: 'system',
      from: '2026-10-21',
      to: '2026-10-27',
      totalDays: 7,
      startedAt: '2026-10-28T03:00:00.000Z',
    })
    deps.rollupJobs.finalize(a, {
      status: 'partial',
      succeeded: 3,
      failed: 2,
      unavailable: 0,
      error: '手工重建有 2 日采集失败',
      detail: { failedDates: ['2026-10-02'], failedTotal: 1, unavailableDates: [], unavailableTotal: 0 },
      finishedAt: '2026-10-28T01:10:00.000Z',
    })
    return { a, b, c }
  }

  test('GET rollups/jobs：未授权→401', async () => {
    expect((await rollupJobs(asReq(new Request(url, { method: 'GET' })))).status).toBe(401)
  })

  test('GET rollups/jobs：种子 3 行 → 200 {items,total,page,pageSize} 按 started_at DESC', async () => {
    const deps = getDeps()
    const { a, b, c } = seedJobs(deps)
    const tk = await token()
    const r = await rollupJobs(authed(url, 'GET', tk))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body.total).toBe(3)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    expect(body.items.map((x: any) => x.id)).toEqual([c, b, a]) // started_at DESC
    expect(body.items[0].started_at).toBe('2026-10-28T03:00:00.000Z')
    // detail 保持 JSON 字符串（Task 5 UI 自行 parse）
    const partial = body.items.find((x: any) => x.id === a)
    expect(typeof partial.detail).toBe('string')
    expect(JSON.parse(partial.detail).failedDates).toEqual(['2026-10-02'])
    expect(partial.status).toBe('partial')
    expect(partial.error).toBe('手工重建有 2 日采集失败')
  })

  test('GET rollups/jobs：type/status 过滤', async () => {
    const deps = getDeps()
    seedJobs(deps)
    const tk = await token()
    const byType = await (await rollupJobs(authed(`${url}?type=manual`, 'GET', tk))).json()
    expect(byType.total).toBe(2)
    expect(byType.items.every((x: any) => x.job_type === 'manual')).toBe(true)
    const byStatus = await (await rollupJobs(authed(`${url}?status=partial`, 'GET', tk))).json()
    expect(byStatus.total).toBe(1)
    expect(byStatus.items[0].job_type).toBe('manual')
    const both = await (await rollupJobs(authed(`${url}?type=scheduled&status=partial`, 'GET', tk))).json()
    expect(both.total).toBe(0)
    expect(both.items).toEqual([])
  })

  test('GET rollups/jobs：非法 type/status/page/pageSize → 400', async () => {
    const tk = await token()
    for (const qs of ['?type=xx', '?status=yy', '?page=0', '?page=abc', '?pageSize=0', '?page=1.5']) {
      const r = await rollupJobs(authed(`${url}${qs}`, 'GET', tk))
      expect(r.status, qs).toBe(400)
      expect(await r.json()).toHaveProperty('error')
    }
  })

  test('GET rollups/jobs：pageSize>100 夹取；page/pageSize 翻页取第 2 新行', async () => {
    const deps = getDeps()
    const { a, b, c } = seedJobs(deps)
    const tk = await token()
    const clamped = await (await rollupJobs(authed(`${url}?pageSize=500`, 'GET', tk))).json()
    expect(clamped.pageSize).toBe(100)
    expect(clamped.total).toBe(3)
    const page2 = await (await rollupJobs(authed(`${url}?page=2&pageSize=1`, 'GET', tk))).json()
    expect(page2.page).toBe(2)
    expect(page2.pageSize).toBe(1)
    expect(page2.total).toBe(3)
    expect(page2.items.map((x: any) => x.id)).toEqual([b]) // 排序 c,b,a 的第 2 行
  })
})

describe('平台设置（网关地址）', () => {
  test('未配置 → null；PUT 合法地址 → 200 并持久化（去尾斜杠）；非法值 → 400；PUT null → 清除', async () => {
    const tk = await token()
    expect(await (await getSettings(authed('http://x/api/admin/settings', 'GET', tk))).json()).toEqual({ gateway_url: null })

    const put = await putSettings(authed('http://x/api/admin/settings', 'PUT', tk, { gateway_url: 'http://gw.example.com/' }))
    expect(put.status).toBe(200)
    expect(await put.json()).toEqual({ gateway_url: 'http://gw.example.com' })
    expect(await (await getSettings(authed('http://x/api/admin/settings', 'GET', tk))).json()).toEqual({
      gateway_url: 'http://gw.example.com',
    })
    const audit = getDeps().db.prepare(`SELECT actor, action FROM audit_logs WHERE target_type='settings'`).all()
    expect(audit[0]).toMatchObject({ actor: 'admin', action: 'update_settings' })

    const bad = await putSettings(authed('http://x/api/admin/settings', 'PUT', tk, { gateway_url: 'ftp://gw' }))
    expect(bad.status).toBe(400)
    const still = await getSettings(authed('http://x/api/admin/settings', 'GET', tk))
    expect((await still.json()).gateway_url).toBe('http://gw.example.com')

    const cleared = await putSettings(authed('http://x/api/admin/settings', 'PUT', tk, { gateway_url: '' }))
    expect(await cleared.json()).toEqual({ gateway_url: null })

    expect((await getSettings(new Request('http://x/api/admin/settings'))).status).toBe(401)
  })
})

describe('系统申请审批', () => {
  /** 用户侧提交一张新建系统申请，返回申请 id。 */
  async function seedRequest(body: Record<string, unknown> = {}) {
    const deps = getDeps()
    return deps.applicationService.submitSystemRequest(
      {
        system_code: 'NEWAPP',
        name: '新应用',
        owner_empnos: ['DEV001', 'E2'],
        reason: '业务需要',
        ...body,
      } as never,
      'DEV001',
    ).id
  }

  test('列表默认全部、可按 status 过滤；通过 → 建档（active、负责人随申请）并回填 system_id；重复审批 → 409', async () => {
    const tk = await token()
    const id = await seedRequest()
    expect((await listSystemRequests(authed('http://x/api/admin/system-requests?status=bogus', 'GET', tk))).status).toBe(400)

    const pending = await (await listSystemRequests(authed('http://x/api/admin/system-requests?status=pending', 'GET', tk))).json()
    expect(pending.requests.map((x: { id: number }) => x.id)).toEqual([id])

    const approved = await approveSystemRequest(authed(`http://x/api/admin/system-requests/${id}/approve`, 'POST', tk), ctxId(id))
    expect(approved.status).toBe(200)
    const { systemId } = await approved.json()

    const deps = getDeps()
    const sys = deps.systems.getById(systemId)!
    expect(sys).toMatchObject({ system_code: 'NEWAPP', name: '新应用', status: 'active', origin: 'platform' })
    expect(deps.systemOwners.listBySystem(systemId)).toEqual(['DEV001', 'E2'])
    expect(deps.systemRequests.getById(id)).toMatchObject({ status: 'approved', decided_by: 'admin', system_id: systemId })

    const all = await (await listSystemRequests(authed('http://x/api/admin/system-requests', 'GET', tk))).json()
    expect(all.requests).toHaveLength(1)
    expect((await approveSystemRequest(authed(`http://x/api/admin/system-requests/${id}/approve`, 'POST', tk), ctxId(id))).status).toBe(409)
    expect((await approveSystemRequest(authed(`http://x/api/admin/system-requests/999999/approve`, 'POST', tk), ctxId(999999))).status).toBe(404)
  })

  test('提交后编码被管理端占用 → 审批 409 且不建档；驳回需原因 → 200 并记录原因；非 pending 驳回 → 409', async () => {
    const tk = await token()
    const id1 = await seedRequest({ system_code: 'RACE' })
    getDeps().applicationService.adminCreateSystem({ system_code: 'RACE', name: '抢先建档', owner_empnos: ['admin'] }, 'admin')
    const conflict = await approveSystemRequest(authed(`http://x/api/admin/system-requests/${id1}/approve`, 'POST', tk), ctxId(id1))
    expect(conflict.status).toBe(409)
    expect((await conflict.json()).error).toMatch(/系统编码已存在/)
    expect(getDeps().systems.list()).toHaveLength(1)

    const id2 = await seedRequest({ system_code: 'REJ' })
    expect((await rejectSystemRequest(authed(`http://x/api/admin/system-requests/${id2}/reject`, 'POST', tk, {}), ctxId(id2))).status).toBe(400)
    const rejected = await rejectSystemRequest(authed(`http://x/api/admin/system-requests/${id2}/reject`, 'POST', tk, { reason: '重复系统' }), ctxId(id2))
    expect(rejected.status).toBe(200)
    expect(getDeps().systemRequests.getById(id2)).toMatchObject({ status: 'rejected', reject_reason: '重复系统' })
    expect(getDeps().systems.getByCode('REJ')).toBeUndefined()
    expect((await rejectSystemRequest(authed(`http://x/api/admin/system-requests/${id2}/reject`, 'POST', tk, { reason: 'x' }), ctxId(id2))).status).toBe(409)
  })
})
