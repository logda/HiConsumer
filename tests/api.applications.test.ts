import { describe, test, expect, beforeEach } from 'vitest'
import { getDeps, resetDeps } from '../src/lib/deps'
import { POST } from '../src/app/api/applications/route'
import { GET } from '../src/app/api/applications/status/route'
import { GET as listPublicModels } from '../src/app/api/models/route'

// route 内部惰性调 getDeps()→loadConfig()，故须在调用前备齐必需 env；用内存库隔离。
process.env.SQLITE_PATH = ':memory:'
process.env.CONSOLE_URL = 'http://console'
process.env.CONSOLE_ADMIN_USER = 'u'
process.env.CONSOLE_ADMIN_PASSWORD = 'p'
process.env.PROMETHEUS_URL = 'http://prom'
process.env.ADMIN_USERNAME = 'admin'
process.env.ADMIN_PASSWORD = 'pw'
process.env.JWT_SECRET = 'test-secret'

beforeEach(() => {
  resetDeps()
  const deps = getDeps()
  deps.modelCatalog.upsert(
    { model_key: 'qwen-turbo', display_name: 'Qwen Turbo', enabled: 1, sort_order: 1 },
    deps.clock(),
  )
})

const req = (body: unknown) =>
  new Request('http://x/api/applications', { method: 'POST', body: JSON.stringify(body) })
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const post = (body: unknown) => POST(req(body) as any)

const validShort = {
  applicant_name: '张',
  applicant_empno: 'E1',
  business_system: '订单助手',
  scenario: 's',
  models: ['qwen-turbo'],
  remark: '',
  validity_type: 'short',
  valid_from: '2026-10-10',
  valid_to: '2026-10-20',
}

describe('POST /api/applications', () => {
  test('POST 合法申请→201+applyCode; 未知 model→400', async () => {
    const ok = await post(validShort)
    expect(ok.status).toBe(201)
    expect((await ok.json()).applyCode).toBeTruthy()
    const bad = await post({ ...validShort, business_system: 'b', models: ['不存在'], validity_type: 'long', valid_from: null, valid_to: null })
    expect(bad.status).toBe(400)
  })

  test('长期申请(无 valid_from/to)→201', async () => {
    const res = await post({ ...validShort, validity_type: 'long', valid_from: null, valid_to: null })
    expect(res.status).toBe(201)
  })

  test('缺必填字段→400', async () => {
    expect((await post({ ...validShort, applicant_name: '' })).status).toBe(400)
    expect((await post({ ...validShort, business_system: undefined })).status).toBe(400)
  })

  test('短期缺 valid_to→400', async () => {
    expect((await post({ ...validShort, valid_to: null })).status).toBe(400)
  })

  test('空 models→400', async () => {
    expect((await post({ ...validShort, models: [] })).status).toBe(400)
  })

  test('非法 JSON body→400', async () => {
    const r = await POST(
      new Request('http://x/api/applications', { method: 'POST', body: 'not-json' }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    )
    expect(r.status).toBe(400)
  })
})

describe('GET /api/applications/status', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const get = (code: string | null) =>
    GET(
      new Request(`http://x/api/applications/status${code === null ? '' : `?code=${encodeURIComponent(code)}`}`),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ) as any

  test('提交后凭 code 查状态→200 pending, 不含明文', async () => {
    const { applyCode } = await (await post(validShort)).json()
    const res = await get(applyCode)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.status).toBe('pending')
    expect(body.business_system).toBe('订单助手')
    expect(body.consumer_status).toBeNull()
    expect(JSON.stringify(body)).not.toContain('credential_mask":"sk-') // pending 尚无凭证
  })

  test('未知 code→404', async () => {
    expect((await get('NOPE1234')).status).toBe(404)
  })

  test('缺 code→400', async () => {
    expect((await get(null)).status).toBe(400)
  })
})

describe('GET /api/models (公开只读, Ruling#17)', () => {
  test('免登可访问; 仅暴露 enabled 项的 {model_key, display_name}', async () => {
    const deps = getDeps()
    // 追加一个禁用项，验证公开端点不泄露禁用模型
    deps.modelCatalog.upsert({ model_key: 'gpt-4o', display_name: 'GPT-4o', enabled: 0, sort_order: 2 }, deps.clock())
    const res = await listPublicModels()
    expect(res.status).toBe(200)
    const { models } = await res.json()
    expect(models).toEqual([{ model_key: 'qwen-turbo', display_name: 'Qwen Turbo' }])
    // 不含后管字段，也不含禁用项
    expect(JSON.stringify(models)).not.toContain('gpt-4o')
    expect(models[0]).not.toHaveProperty('enabled')
    expect(models[0]).not.toHaveProperty('sort_order')
  })
})
