import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps } from '../src/lib/deps'
import { GET as me } from '../src/app/api/me/route'
import { GET as mySystems } from '../src/app/api/me/systems/route'
import { GET as revealCredential } from '../src/app/api/me/consumers/[id]/credential/route'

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
