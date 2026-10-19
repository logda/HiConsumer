import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps } from '../src/lib/deps'
import { POST, GET as listApplications } from '../src/app/api/applications/route'
import { GET as listPublicModels } from '../src/app/api/models/route'
import { GET as listPublicSystems } from '../src/app/api/systems/route'

// route 内部惰性调 getDeps()→loadConfig()，故须在调用前备齐必需 env；用内存库隔离。
process.env.SQLITE_PATH = ':memory:'
process.env.CONSOLE_URL = 'http://console'
process.env.CONSOLE_ADMIN_USER = 'u'
process.env.CONSOLE_ADMIN_PASSWORD = 'p'
process.env.PROMETHEUS_URL = 'http://prom'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pw'
process.env.JWT_SECRET = 'test-secret'

let turboId: number

beforeEach(() => {
  resetDeps()
  const deps = getDeps()
  // 绑定路由 → 可申请（新增/续期要求 enabled 且 route_name 非空）。
  deps.modelCatalog.upsert(
    { model_key: 'qwen-turbo', display_name: 'Qwen Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 },
    deps.clock(),
  )
  turboId = deps.modelCatalog.getByKey('qwen-turbo')!.id
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const post = (body: unknown) =>
  POST(new Request('http://x/api/applications', { method: 'POST', body: JSON.stringify(body) }) as any)

const newSystem = () => ({ system_code: 'ORDER', name: '订单助手', owner_name: '王负责', owner_empno: 'OW1' })

/** 合法「新增」申请（新系统 + 单模型 + 远期到期）；turboId 在 beforeEach 后才有效，故用工厂。 */
const baseAdd = () => ({
  request_type: 'add' as const,
  applicant_name: '张',
  applicant_empno: 'E1',
  scenario: 's',
  remark: '',
  new_system: newSystem(),
  items: [{ model_id: turboId, requested_expires_at: '2027-12-31' }],
})

/** 提交并返回解析后的 JSON（便于取 systemId 复用为已有系统）。 */
async function postJson(body: unknown) {
  const res = await post(body)
  return { status: res.status, json: await res.json() }
}

describe('POST /api/applications', () => {
  test('新系统合法申请 → 201 + newSystem/systemStatus=pending', async () => {
    const { status, json } = await postJson(baseAdd())
    expect(status).toBe(201)
    expect(json.id).toBeTruthy()
    expect(json.newSystem).toBe(true)
    expect(json.systemStatus).toBe('pending')
    expect(json.systemId).toBeTruthy()
  })

  test('已有系统(system_id) → 201 + newSystem=false', async () => {
    const first = await postJson(baseAdd())
    const second = await postJson({
      ...baseAdd(),
      new_system: undefined,
      system_id: first.json.systemId,
      items: [{ model_id: turboId, requested_expires_at: null }],
    })
    expect(second.status).toBe(201)
    expect(second.json.newSystem).toBe(false)
  })

  test('长期权限(requested_expires_at=null) → 201', async () => {
    const r = await postJson({ ...baseAdd(), items: [{ model_id: turboId, requested_expires_at: null }] })
    expect(r.status).toBe(201)
  })

  test('未知 model_id → 400（service BusinessRuleError）', async () => {
    const r = await postJson({ ...baseAdd(), items: [{ model_id: 999999, requested_expires_at: null }] })
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('模型不存在')
  })

  test('模型未绑定路由 → 400', async () => {
    const deps = getDeps()
    deps.modelCatalog.upsert(
      { model_key: 'no-route', display_name: 'No Route', enabled: 1, sort_order: 2 },
      deps.clock(),
    )
    const noRouteId = deps.modelCatalog.getByKey('no-route')!.id
    const r = await postJson({ ...baseAdd(), items: [{ model_id: noRouteId, requested_expires_at: null }] })
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('未绑定有效路由')
  })

  test('重复系统编码 → 400', async () => {
    expect((await postJson(baseAdd())).status).toBe(201)
    const dup = await postJson(baseAdd())
    expect(dup.status).toBe(400)
    expect(dup.json.error).toContain('系统编码已存在')
  })

  test('缺必填字段 → 400', async () => {
    expect((await postJson({ ...baseAdd(), applicant_name: '' })).status).toBe(400)
    expect((await postJson({ ...baseAdd(), scenario: '' })).status).toBe(400)
  })

  test('system_id 与 new_system 二选一（都缺/都给）→ 400', async () => {
    const neither = { ...baseAdd(), new_system: undefined }
    expect((await postJson(neither)).status).toBe(400)
    const both = { ...baseAdd(), system_id: 1 }
    expect((await postJson(both)).status).toBe(400)
  })

  test('空 items → 400', async () => {
    expect((await postJson({ ...baseAdd(), items: [] })).status).toBe(400)
  })

  test('非法 JSON body → 400', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await POST(new Request('http://x/api/applications', { method: 'POST', body: 'not-json' }) as any)
    expect(r.status).toBe(400)
  })

  test('requested_expires_at 为过去 → 400（C2 死权限防护）', async () => {
    const r = await postJson({ ...baseAdd(), items: [{ model_id: turboId, requested_expires_at: '2020-01-02' }] })
    expect(r.status).toBe(400)
  })

  test('畸形/伪日期 → 400', async () => {
    expect((await postJson({ ...baseAdd(), items: [{ model_id: turboId, requested_expires_at: 'not-a-date' }] })).status).toBe(400)
    expect((await postJson({ ...baseAdd(), items: [{ model_id: turboId, requested_expires_at: '2027-02-30' }] })).status).toBe(400)
  })

  test('字符串字段超长 → 400', async () => {
    expect((await postJson({ ...baseAdd(), scenario: 'x'.repeat(2001) })).status).toBe(400)
    expect((await postJson({ ...baseAdd(), applicant_name: 'n'.repeat(101) })).status).toBe(400)
  })
})

describe('GET /api/applications（公开看板，剔除密钥/内部字段）', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list = (qs = '') => listApplications(new Request(`http://x/api/applications${qs}`) as any)

  test('免登可访问；倒序；含系统名与明细摘要；不含 credential/owner/审批内部字段', async () => {
    const first = await postJson({ ...baseAdd(), applicant_name: 'A' })
    await postJson({
      ...baseAdd(),
      applicant_name: 'B',
      new_system: undefined,
      system_id: first.json.systemId,
    })
    const res = await list()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(2)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    // 后提交的 B 在前（created_at DESC, id DESC）
    expect(body.applications.map((a: { applicant_name: string }) => a.applicant_name)).toEqual(['B', 'A'])
    expect(body.applications[0].system).toMatchObject({ system_code: 'ORDER', name: '订单助手' })
    expect(body.applications[0].request_type).toBe('add')
    expect(body.applications[0].status).toBe('pending')
    expect(body.applications[0].items[0]).toMatchObject({ model_key: 'qwen-turbo', display_name: 'Qwen Turbo' })
    const raw = JSON.stringify(body)
    expect(raw).not.toContain('credential')
    expect(raw).not.toContain('apply_code')
    expect(raw).not.toContain('owner_name')
    expect(raw).not.toContain('decided_by')
    expect(raw).not.toContain('before_snapshot')
  })

  test('status 过滤：仅返回匹配状态', async () => {
    await postJson(baseAdd())
    const pending = await (await list('?status=pending')).json()
    expect(pending.total).toBe(1)
    const approved = await (await list('?status=approved')).json()
    expect(approved.total).toBe(0)
    expect(approved.applications).toEqual([])
  })

  test('分页：pageSize/page 生效并给出 total', async () => {
    const first = await postJson({ ...baseAdd(), applicant_name: 'A' })
    for (const name of ['B', 'C']) {
      await postJson({ ...baseAdd(), applicant_name: name, new_system: undefined, system_id: first.json.systemId })
    }
    const p1 = await (await list('?pageSize=2&page=1')).json()
    expect(p1.applications).toHaveLength(2)
    expect(p1.total).toBe(3)
    const p2 = await (await list('?pageSize=2&page=2')).json()
    expect(p2.applications).toHaveLength(1)
  })

  test('非法 status → 400', async () => {
    expect((await list('?status=bogus')).status).toBe(400)
  })

  test('pageSize 越界被钳制到 [1,100]', async () => {
    await postJson(baseAdd())
    expect((await (await list('?pageSize=9999')).json()).pageSize).toBe(100)
    expect((await (await list('?pageSize=0')).json()).pageSize).toBe(1)
  })
})

describe('GET /api/models（公开只读, Ruling#17）', () => {
  test('免登可访问; 暴露 enabled 项的 {id, model_key, display_name}, 不含禁用项', async () => {
    const deps = getDeps()
    deps.modelCatalog.upsert({ model_key: 'gpt-4o', display_name: 'GPT-4o', enabled: 0, sort_order: 2 }, deps.clock())
    const res = await listPublicModels()
    expect(res.status).toBe(200)
    const { models } = await res.json()
    expect(models).toEqual([{ id: turboId, model_key: 'qwen-turbo', display_name: 'Qwen Turbo' }])
    expect(JSON.stringify(models)).not.toContain('gpt-4o')
    expect(models[0]).not.toHaveProperty('enabled')
    expect(models[0]).not.toHaveProperty('sort_order')
  })
})

describe('GET /api/systems（公开系统选择器, 方案§7）', () => {
  test('返回可选系统 {id, system_code, name, status}; 排除 disabled; 不含负责人', async () => {
    await postJson(baseAdd()) // 建一个 pending 系统 ORDER
    const deps = getDeps()
    deps.systems.insert(
      { system_code: 'DISABLED', name: '停用系统', owner_name: 'x', owner_empno: 'y', status: 'disabled' },
      deps.clock(),
    )
    const res = await listPublicSystems()
    expect(res.status).toBe(200)
    const { systems } = await res.json()
    expect(systems).toEqual([{ id: expect.any(Number), system_code: 'ORDER', name: '订单助手', status: 'pending' }])
    const raw = JSON.stringify(systems)
    expect(raw).not.toContain('DISABLED')
    expect(raw).not.toContain('owner_name')
    expect(raw).not.toContain('王负责')
  })
})
