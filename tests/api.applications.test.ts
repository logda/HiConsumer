import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps } from '../src/lib/deps'
import { POST, GET as listApplications } from '../src/app/api/applications/route'
import { GET as listPublicModels } from '../src/app/api/models/route'
import { GET as listPublicSystems } from '../src/app/api/systems/route'
import { GET as health } from '../src/app/api/health/route'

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

/** 管理端建档（active）并返回 systemId；owner 默认为 dev 模拟工号 DEV001，保证存量用例以负责人身份提交。 */
function seedSystem(code = 'ORDER', owners: string[] = ['DEV001']): number {
  const deps = getDeps()
  return deps.applicationService.adminCreateSystem(
    { system_code: code, name: '订单助手', owner_empnos: owners },
    'admin',
  ).id
}

/** 合法「新增」申请（已有系统 + 单模型 + 远期到期）；申请人由守卫注入，不再随单提交。 */
const baseAdd = (system_id: number) => ({
  request_type: 'add' as const,
  scenario: 's',
  remark: '',
  system_id,
  items: [{ model_id: turboId, requested_expires_at: '2027-12-31' }],
})

/** 提交并返回解析后的 JSON（便于取 systemId 复用为已有系统）。 */
async function postJson(body: unknown) {
  const res = await post(body)
  return { status: res.status, json: await res.json() }
}

describe('POST /api/applications', () => {
  test('已有系统合法申请 → 201 + systemStatus=active（不含 newSystem）', async () => {
    const sid = seedSystem()
    const { status, json } = await postJson(baseAdd(sid))
    expect(status).toBe(201)
    expect(json.id).toBeTruthy()
    expect(json.systemId).toBe(sid)
    expect(json.systemStatus).toBe('active')
    expect(json).not.toHaveProperty('newSystem')
  })

  test('同一系统再次提交 → 201（复用系统，不新建）', async () => {
    const sid = seedSystem()
    const first = await postJson(baseAdd(sid))
    const second = await postJson({
      ...baseAdd(sid),
      items: [{ model_id: turboId, requested_expires_at: null }],
    })
    expect(second.status).toBe(201)
    expect(second.json.systemId).toBe(first.json.systemId)
  })

  test('长期权限(requested_expires_at=null) → 201', async () => {
    const sid = seedSystem()
    const r = await postJson({ ...baseAdd(sid), items: [{ model_id: turboId, requested_expires_at: null }] })
    expect(r.status).toBe(201)
  })

  test('未知 model_id → 400（service BusinessRuleError）', async () => {
    const sid = seedSystem()
    const r = await postJson({ ...baseAdd(sid), items: [{ model_id: 999999, requested_expires_at: null }] })
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('模型不存在')
  })

  test('模型未绑定路由 → 400', async () => {
    const sid = seedSystem()
    const deps = getDeps()
    deps.modelCatalog.upsert(
      { model_key: 'no-route', display_name: 'No Route', enabled: 1, sort_order: 2 },
      deps.clock(),
    )
    const noRouteId = deps.modelCatalog.getByKey('no-route')!.id
    const r = await postJson({ ...baseAdd(sid), items: [{ model_id: noRouteId, requested_expires_at: null }] })
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('未绑定有效路由')
  })

  test('系统不存在 → 400', async () => {
    const r = await postJson(baseAdd(999999))
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('系统不存在')
  })

  test('缺必填字段 → 400', async () => {
    const sid = seedSystem()
    expect((await postJson({ ...baseAdd(sid), scenario: '' })).status).toBe(400)
    expect((await postJson({ ...baseAdd(sid), items: undefined })).status).toBe(400)
  })

  test('缺 system_id → 400（即便带 new_system 也不再随单建档）', async () => {
    const deps = getDeps()
    const r = await postJson({
      request_type: 'add',
      scenario: 's',
      remark: '',
      new_system: { system_code: 'NEWORDER', name: 'n', owner_empnos: ['e'] },
      items: [{ model_id: turboId, requested_expires_at: '2027-12-31' }],
    })
    expect(r.status).toBe(400)
    expect(deps.systems.getByCode('NEWORDER')).toBeUndefined()
  })

  test('空 items → 400', async () => {
    const sid = seedSystem()
    expect((await postJson({ ...baseAdd(sid), items: [] })).status).toBe(400)
  })

  test('非法 JSON body → 400', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await POST(new Request('http://x/api/applications', { method: 'POST', body: 'not-json' }) as any)
    expect(r.status).toBe(400)
  })

  test('requested_expires_at 为过去 → 400（C2 死权限防护）', async () => {
    const sid = seedSystem()
    const r = await postJson({ ...baseAdd(sid), items: [{ model_id: turboId, requested_expires_at: '2020-01-02' }] })
    expect(r.status).toBe(400)
  })

  test('畸形/伪日期 → 400', async () => {
    const sid = seedSystem()
    expect((await postJson({ ...baseAdd(sid), items: [{ model_id: turboId, requested_expires_at: 'not-a-date' }] })).status).toBe(400)
    expect((await postJson({ ...baseAdd(sid), items: [{ model_id: turboId, requested_expires_at: '2027-02-30' }] })).status).toBe(400)
  })

  test('字符串字段超长 → 400', async () => {
    const sid = seedSystem()
    expect((await postJson({ ...baseAdd(sid), scenario: 'x'.repeat(2001) })).status).toBe(400)
  })

  test('gateway 模式无 X-Employeenum → 401（绕过网关直连被拒）', async () => {
    process.env.AUTH_MODE = 'gateway'
    delete process.env.DEV_USER_EMPNO
    resetDeps()
    try {
      const r = await postJson(baseAdd(1))
      expect(r.status).toBe(401)
    } finally {
      process.env.AUTH_MODE = 'dev'
      process.env.DEV_USER_EMPNO = 'DEV001'
      resetDeps()
    }
  })

  test('dev 身份 DEV001 为负责人 → 201，applicant_empno 由守卫注入（入参遗留字段被忽略）', async () => {
    const sid = seedSystem()
    const { status, json } = await postJson(baseAdd(sid))
    expect(status).toBe(201)
    const deps = getDeps()
    expect(deps.applications.getById(json.id)!.applicant_empno).toBe('DEV001')
    // 旧客户端遗留的 applicant_empno 被剥离，以守卫注入为准，不可伪造他人身份
    const again = await postJson({ ...baseAdd(sid), applicant_empno: 'SPOOF' })
    expect(again.status).toBe(201)
    expect(deps.applications.getById(again.json.id)!.applicant_empno).toBe('DEV001')
  })

  test('dev 身份不是负责人 → 400 只有系统负责人可提交申请', async () => {
    const sid = seedSystem('OTHER', ['OW1']) // 负责人不含 DEV001
    const r = await postJson(baseAdd(sid))
    expect(r.status).toBe(400)
    expect(r.json.error).toContain('只有系统负责人可提交申请')
  })
})

describe('GET /api/applications（公开看板，剔除密钥/内部字段）', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list = (qs = '') => listApplications(new Request(`http://x/api/applications${qs}`) as any)

  test('免登可访问；倒序；含系统名与明细摘要；不含 credential/owner/审批内部字段', async () => {
    const sid = seedSystem()
    await postJson({ ...baseAdd(sid), scenario: 'A' })
    await postJson({ ...baseAdd(sid), scenario: 'B' })
    const res = await list()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.total).toBe(2)
    expect(body.page).toBe(1)
    expect(body.pageSize).toBe(20)
    // 后提交的 B 在前（created_at DESC, id DESC）；以 scenario 区分（applicant_name 已退场恒空串）
    expect(body.applications.map((a: { scenario: string }) => a.scenario)).toEqual(['B', 'A'])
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
    const sid = seedSystem()
    await postJson(baseAdd(sid))
    const pending = await (await list('?status=pending')).json()
    expect(pending.total).toBe(1)
    const approved = await (await list('?status=approved')).json()
    expect(approved.total).toBe(0)
    expect(approved.applications).toEqual([])
  })

  test('分页：pageSize/page 生效并给出 total', async () => {
    const sid = seedSystem()
    await postJson({ ...baseAdd(sid), scenario: 'A' })
    for (const name of ['B', 'C']) {
      await postJson({ ...baseAdd(sid), scenario: name })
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
    const sid = seedSystem()
    await postJson(baseAdd(sid))
    expect((await (await list('?pageSize=9999')).json()).pageSize).toBe(100)
    expect((await (await list('?pageSize=0')).json()).pageSize).toBe(1)
  })
})

describe('GET /api/models（公开只读, Ruling#17）', () => {
  test('免登可访问; 暴露 enabled 项的 {id, model_key, display_name}, 不含禁用项', async () => {
    const deps = getDeps()
    deps.modelCatalog.upsert({ model_key: 'gpt-4o', display_name: 'GPT-4o', enabled: 0, sort_order: 2 }, deps.clock())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await listPublicModels(new Request('http://x/api/models') as any)
    expect(res.status).toBe(200)
    const { models } = await res.json()
    expect(models).toEqual([{ id: turboId, model_key: 'qwen-turbo', display_name: 'Qwen Turbo' }])
    expect(JSON.stringify(models)).not.toContain('gpt-4o')
    expect(models[0]).not.toHaveProperty('enabled')
    expect(models[0]).not.toHaveProperty('sort_order')
  })
})

describe('GET 查询链路登录与「我的」过滤', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list = (qs = '') => listApplications(new Request(`http://x/api/applications${qs}`) as any)

  const otherSubmit = (system_id: number, scenario: string) => {
    const deps = getDeps()
    return deps.applicationService.submit({
      system_id,
      request_type: 'add',
      applicant_empno: 'OTHER1',
      scenario,
      remark: '',
      items: [{ model_id: turboId, requested_expires_at: '2027-12-31' }],
    })
  }

  test('GET /api/applications 只看自己的：自己提交 ∪ 自己负责系统的；不透出 applicant_name', async () => {
    // 系统A owner=['DEV001']：DEV001 提交 1 条
    const a = seedSystem('SYSA')
    await postJson(baseAdd(a)) // 守卫注入 DEV001
    // 系统B owner=['DEV001','OTHER1']：OTHER1 提交 2 条 → 我负责 B，命中
    const b = seedSystem('SYSB', ['DEV001', 'OTHER1'])
    otherSubmit(b, 'o1')
    otherSubmit(b, 'o2')
    // 系统C owner=['OTHER1']：OTHER1 提交 1 条 → 不可见
    const c2 = seedSystem('SYSC', ['OTHER1'])
    otherSubmit(c2, 'o3')
    const body = await (await list('')).json()
    expect(body.total).toBe(3)
    const scenarios: string[] = body.applications.map((x: { scenario: string }) => x.scenario)
    expect(scenarios).toEqual(expect.arrayContaining(['s', 'o1', 'o2']))
    expect(scenarios).not.toContain('o3')
    // 姓名退场：公开行不再透出 applicant_name（只用工号）
    expect(JSON.stringify(body)).not.toContain('applicant_name')
  })

  test('GET /api/applications 不负责任何系统（systemIds 空）→ 仅自己提交的；不拼空 IN ()', async () => {
    // DEV001 提交 1 条后移交负责人 → 无负责系统，但自己提交的仍可见
    const y = seedSystem('SYSY', ['DEV001'])
    await postJson(baseAdd(y))
    getDeps().applicationService.updateSystemProfile(y, { owner_empnos: ['OTHER1'] }, 'admin')
    otherSubmit(y, 'y2')
    const body = await (await list('')).json()
    expect(body.total).toBe(1)
    expect(body.applications[0].scenario).toBe('s')
  })

  test('GET /api/applications 自己未提交且不负责任何系统 → 空列表不报错', async () => {
    const x = seedSystem('SYSX', ['OTHER1'])
    otherSubmit(x, 'x1')
    const body = await (await list('')).json()
    expect(body.total).toBe(0)
    expect(body.applications).toEqual([])
  })

  test('GET /api/systems 只返回我负责的系统', async () => {
    seedSystem() // ORDER，owner=['DEV001']
    seedSystem('SYSC', ['OTHER1'])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await listPublicSystems(new Request('http://x/api/systems') as any)
    const { systems } = await res.json()
    expect(systems.map((s: { system_code: string }) => s.system_code)).toEqual(['ORDER'])
  })

  test('gateway 模式无 X-Employeenum：applications/systems/models 三 GET 均 401', async () => {
    process.env.AUTH_MODE = 'gateway'
    delete process.env.DEV_USER_EMPNO
    resetDeps()
    try {
      const r1 = await listApplications(new Request('http://x/api/applications'))
      expect(r1.status).toBe(401)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r2 = await listPublicSystems(new Request('http://x/api/systems') as any)
      expect(r2.status).toBe(401)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r3 = await listPublicModels(new Request('http://x/api/models') as any)
      expect(r3.status).toBe(401)
    } finally {
      process.env.AUTH_MODE = 'dev'
      process.env.DEV_USER_EMPNO = 'DEV001'
      resetDeps()
    }
  })

  test('GET /api/health → 200 {status:"ok"}（无鉴权，依赖可用性探针）', async () => {
    const r = await health()
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ status: 'ok' })
  })
})

describe('GET /api/systems（公开系统选择器, 方案§7）', () => {
  test('返回可选系统 {id, system_code, name, status}; 排除 disabled; 不含负责人', async () => {
    const sid = seedSystem() // 管理端建一个 active 系统 ORDER
    const deps = getDeps()
    deps.systems.insert(
      // repo 层签名不变：仍用 owner_name/owner_empno 两列（姓名退场写空串）。
      { system_code: 'DISABLED', name: '停用系统', owner_name: '', owner_empno: 'y', status: 'disabled' },
      deps.clock(),
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await listPublicSystems(new Request('http://x/api/systems') as any)
    expect(res.status).toBe(200)
    const { systems } = await res.json()
    expect(systems).toEqual([{ id: sid, system_code: 'ORDER', name: '订单助手', status: 'active' }])
    const raw = JSON.stringify(systems)
    expect(raw).not.toContain('DISABLED')
    expect(raw).not.toContain('owner_name')
    expect(raw).not.toContain('王负责')
  })
})
