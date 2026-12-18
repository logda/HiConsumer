import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps } from '../src/lib/deps'
import { GET as me } from '../src/app/api/me/route'
import { GET as mySystems } from '../src/app/api/me/systems/route'
import { GET as revealCredential } from '../src/app/api/me/consumers/[id]/credential/route'
import { GET as myGateway } from '../src/app/api/me/gateway/route'
import { GET as mySystemRequests, POST as submitSystemRequest } from '../src/app/api/me/system-requests/route'
import { GATEWAY_URL_SETTING_KEY } from '../src/lib/validation/settingsSchema'

// route 内部惰性调 getDeps()→loadConfig()，故须在调用前备齐必需 env；用内存库隔离。
// vitest test.env 注入 AUTH_MODE=dev、DEV_USER_EMPNO=DEV001（test.env 注入见 Task 1）。
process.env.SQLITE_PATH = ':memory:'
process.env.CONSOLE_URL = 'http://console'
process.env.CONSOLE_ADMIN_USER = 'u'
process.env.CONSOLE_ADMIN_PASSWORD = 'p'
process.env.PROMETHEUS_URL = 'http://prom'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pw'
process.env.JWT_SECRET = 'test-secret'

/* eslint-disable @typescript-eslint/no-explicit-any */
const ctxId = (id: string | number) => ({ params: { id: String(id) } }) as any
/* eslint-enable @typescript-eslint/no-explicit-any */

beforeEach(() => {
  resetDeps()
})

/** 建档 + 预留并手工激活消费者（绕过审批链路，专注 /api/me 行为）。 */
function seedSystemWithConsumer(code: string, owners: string[]) {
  const deps = getDeps()
  const { id: systemId } = deps.applicationService.adminCreateSystem(
    { system_code: code, name: `${code}系统`, owner_empnos: owners },
    'admin',
  )
  const consumerId = deps.consumers.reserve({
    system_id: systemId,
    consumer_name: `c-${code}`,
    created_at: deps.clock(),
  })
  deps.consumers.activate(consumerId, {
    credential: `sk-test-${code}`,
    credential_mask: `sk-****${code.slice(-4)}`,
    issued_at: deps.clock(),
  })
  return { systemId, consumerId }
}

describe('GET /api/me', () => {
  test('dev 身份 → 200 { empno: "DEV001" }', async () => {
    const r = await me(new Request('http://x/api/me'))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ empno: 'DEV001' })
  })
})

describe('GET /api/me/systems', () => {
  test('仅我负责的系统 + consumer 摘要（无明文字段）', async () => {
    const a = seedSystemWithConsumer('MINEA', ['DEV001'])
    seedSystemWithConsumer('OTHERB', ['OTHER1']) // 他人负责的系统
    const r = await mySystems(new Request('http://x/api/me/systems'))
    expect(r.status).toBe(200)
    const body = await r.json()
    const codes = body.systems.map((s: { system_code: string }) => s.system_code)
    expect(codes).toEqual(['MINEA']) // 只有我负责的
    const sys = body.systems[0]
    expect(sys.id).toBe(a.systemId)
    expect(sys.name).toBe('MINEA系统')
    expect(sys.status).toBe('active')
    // consumer 摘要有掩码、无明文
    expect(sys.consumer).toMatchObject({ id: a.consumerId, consumer_name: 'c-MINEA', status: 'active' })
    expect(sys.consumer.credential_mask).toMatch(/^sk-\*\*\*\*/)
    expect(sys.consumer.issued_at).toBeTruthy()
    expect(sys.consumer.sync_state).toBe('pending')
    const raw = JSON.stringify(body)
    expect(raw).not.toContain('"credential"') // 明文键绝不出现（credential_mask 是另一键）
    expect(raw).not.toContain('sk-test-MINEA')
  })

  test('我负责但未开通消费者 → consumer: null', async () => {
    const deps = getDeps()
    const { id } = deps.applicationService.adminCreateSystem(
      { system_code: 'NOC', name: '未开通', owner_empnos: ['DEV001'] },
      'admin',
    )
    const r = await mySystems(new Request('http://x/api/me/systems'))
    const body = await r.json()
    expect(body.systems).toHaveLength(1)
    expect(body.systems[0].id).toBe(id)
    expect(body.systems[0].consumer).toBeNull()
  })
})

describe('GET /api/me/consumers/[id]/credential（负责人按需揭示）', () => {
  test('负责人 → 200 { consumer_name, credential } + 审计 reveal_credential（detail 不含明文）', async () => {
    const { consumerId } = seedSystemWithConsumer('REVEAL', ['DEV001'])
    const r = await revealCredential(new Request(`http://x/api/me/consumers/${consumerId}/credential`), ctxId(consumerId))
    expect(r.status).toBe(200)
    const body = await r.json()
    expect(body).toEqual({ consumer_name: 'c-REVEAL', credential: 'sk-test-REVEAL' })

    const deps = getDeps()
    const logs = deps.audit.listFor('consumer', consumerId)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ actor: 'DEV001', action: 'reveal_credential', target_type: 'consumer', target_id: consumerId })
    expect(logs[0].detail).toEqual({ by: 'owner' })
    expect(JSON.stringify(logs[0].detail)).not.toContain('sk-test')
  })

  test('非负责人 → 403 且不返回明文、不写审计', async () => {
    const { consumerId } = seedSystemWithConsumer('NOTMINE', ['OTHER1'])
    const r = await revealCredential(new Request(`http://x/api/me/consumers/${consumerId}/credential`), ctxId(consumerId))
    expect(r.status).toBe(403)
    const body = await r.json()
    expect(JSON.stringify(body)).not.toContain('sk-test-NOTMINE')
    const deps = getDeps()
    expect(deps.audit.listFor('consumer', consumerId)).toHaveLength(0)
  })

  test('consumer 不存在 → 404；id 非法 → 400', async () => {
    expect(
      (await revealCredential(new Request('http://x/api/me/consumers/999999/credential'), ctxId(999999))).status,
    ).toBe(404)
    expect(
      (await revealCredential(new Request('http://x/api/me/consumers/abc/credential'), ctxId('abc'))).status,
    ).toBe(400)
  })

  test('credential=null（未开通 reserved）→ 200 { credential: null }（前端据此提示）', async () => {
    const deps = getDeps()
    const { id: systemId } = deps.applicationService.adminCreateSystem(
      { system_code: 'RESERVED', name: '仅预留', owner_empnos: ['DEV001'] },
      'admin',
    )
    const consumerId = deps.consumers.reserve({
      system_id: systemId,
      consumer_name: 'c-RESERVED',
      created_at: deps.clock(),
    })
    const r = await revealCredential(new Request(`http://x/api/me/consumers/${consumerId}/credential`), ctxId(consumerId))
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ consumer_name: 'c-RESERVED', credential: null })
  })
})

describe('GET /api/me/systems 的 model_keys', () => {
  test('仅返回该系统当前有效权限的模型名（按目录排序），已撤销的不含', async () => {
    const deps = getDeps()
    const { systemId, consumerId } = seedSystemWithConsumer('KEYS', ['DEV001'])
    const now = deps.clock()
    deps.modelCatalog.upsert({ model_key: 'qwen-turbo', display_name: 'Qwen Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, now)
    deps.modelCatalog.upsert({ model_key: 'qwen-vl', display_name: 'Qwen VL', route_name: 'r-vl', enabled: 1, sort_order: 0 }, now)
    deps.modelCatalog.upsert({ model_key: 'revoked-model', display_name: 'R', route_name: 'r-r', enabled: 1, sort_order: 5 }, now)
    const m1 = deps.modelCatalog.getByKey('qwen-turbo')!
    const m2 = deps.modelCatalog.getByKey('qwen-vl')!
    const m3 = deps.modelCatalog.getByKey('revoked-model')!
    deps.grants.upsertActive(consumerId, m1.id, { expires_at: null, item_id: null, nowIso: now })
    deps.grants.upsertActive(consumerId, m2.id, { expires_at: null, item_id: null, nowIso: now })
    deps.grants.upsertActive(consumerId, m3.id, { expires_at: null, item_id: null, nowIso: now })
    deps.grants.revoke(consumerId, m3.id, { item_id: null, nowIso: now })

    const r = await mySystems(new Request('http://x/api/me/systems'))
    const sys = (await r.json()).systems[0]
    expect(sys.id).toBe(systemId)
    expect(sys.model_keys).toEqual(['qwen-vl', 'qwen-turbo'])
  })
})

describe('GET /api/me/gateway', () => {
  test('未配置 → { gateway_url: null }；管理端写入后 → 返回网关地址（去尾斜杠）', async () => {
    expect(await (await myGateway(new Request('http://x/api/me/gateway'))).json()).toEqual({ gateway_url: null })
    getDeps().settings.set(GATEWAY_URL_SETTING_KEY, 'http://gw:8080', getDeps().clock())
    expect(await (await myGateway(new Request('http://x/api/me/gateway'))).json()).toEqual({
      gateway_url: 'http://gw:8080',
    })
  })

  test('gateway 模式无身份头 → 401', async () => {
    const prevAuthMode = process.env.AUTH_MODE
    const prevEmpno = process.env.DEV_USER_EMPNO
    process.env.AUTH_MODE = 'gateway'
    delete process.env.DEV_USER_EMPNO
    resetDeps()
    try {
      expect((await myGateway(new Request('http://x/api/me/gateway'))).status).toBe(401)
    } finally {
      if (prevAuthMode === undefined) delete process.env.AUTH_MODE
      else process.env.AUTH_MODE = prevAuthMode
      if (prevEmpno === undefined) delete process.env.DEV_USER_EMPNO
      else process.env.DEV_USER_EMPNO = prevEmpno
      resetDeps()
    }
  })
})

describe('/api/me/system-requests', () => {
  test('POST 提交 → 201，编码归一化为大写、负责人去重；GET 仅返回本人申请', async () => {
    const r = await submitSystemRequest(
      new Request('http://x/api/me/system-requests', {
        method: 'POST',
        body: JSON.stringify({
          system_code: 'new_sys',
          name: '新系统',
          owner_empnos: ['DEV001', 'DEV001', 'E2'],
          reason: '业务需要',
        }),
      }),
    )
    expect(r.status).toBe(201)
    const { id } = await r.json()

    const list = await mySystemRequests(new Request('http://x/api/me/system-requests'))
    const body = await list.json()
    expect(body.requests).toHaveLength(1)
    expect(body.requests[0]).toMatchObject({
      id,
      system_code: 'NEW_SYS',
      name: '新系统',
      owner_empnos: ['DEV001', 'E2'],
      applicant_empno: 'DEV001',
      reason: '业务需要',
      status: 'pending',
      system_id: null,
    })
  })

  test('编码已存在 / 同编码已有待审批申请 → 400；缺少负责人 → 400；不建档', async () => {
    getDeps().applicationService.adminCreateSystem({ system_code: 'TAKEN', name: '已占用', owner_empnos: ['X'] }, 'admin')
    const dupTaken = await submitSystemRequest(
      new Request('http://x/api/me/system-requests', {
        method: 'POST',
        body: JSON.stringify({ system_code: 'taken', name: 'A', owner_empnos: ['DEV001'] }),
      }),
    )
    expect(dupTaken.status).toBe(400)
    expect((await dupTaken.json()).error).toMatch(/系统编码已存在/)

    const first = await submitSystemRequest(
      new Request('http://x/api/me/system-requests', {
        method: 'POST',
        body: JSON.stringify({ system_code: 'pending1', name: 'A', owner_empnos: ['DEV001'] }),
      }),
    )
    expect(first.status).toBe(201)
    const dupPending = await submitSystemRequest(
      new Request('http://x/api/me/system-requests', {
        method: 'POST',
        body: JSON.stringify({ system_code: 'PENDING1', name: 'B', owner_empnos: ['DEV001'] }),
      }),
    )
    expect(dupPending.status).toBe(400)
    expect((await dupPending.json()).error).toMatch(/已有待审批/)

    const noOwner = await submitSystemRequest(
      new Request('http://x/api/me/system-requests', {
        method: 'POST',
        body: JSON.stringify({ system_code: 'ok', name: 'C', owner_empnos: [] }),
      }),
    )
    expect(noOwner.status).toBe(400)
    // 提交阶段绝不建档
    expect(getDeps().systems.getByCode('PENDING1')).toBeUndefined()
  })
})
