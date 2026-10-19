import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HigressConsoleClient, ConsumerConflictError, HigressConsoleError } from '../src/lib/higress/consoleClient'

function fixture(name: string): unknown {
  const p = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
  return JSON.parse(readFileSync(p, 'utf8'))
}

function fakeFetch(responses: { status: number; body?: unknown }[]) {
  let i = 0
  const calls: { url: string; init: RequestInit }[] = []
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init })
    const r = responses[i++] ?? { status: 200 }
    return { ok: r.status < 400, status: r.status, json: async () => r.body ?? {} }
  }) as unknown as typeof fetch
  return { f, calls }
}

describe('HigressConsoleClient', () => {
  test('createConsumer 带 Basic Auth 且 POST /v1/consumers', async () => {
    const { f, calls } = fakeFetch([{ status: 200 }])
    await new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).createConsumer({
      name: 'agent-x-1',
      credential: 'sk-abc',
    })
    expect(calls[0].url).toBe('http://c/v1/consumers')
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Basic ' + Buffer.from('u:p').toString('base64'))
  })

  test('createConsumer 请求体映射为 key-auth credentials 列表(BEARER)', async () => {
    const { f, calls } = fakeFetch([{ status: 200 }])
    await new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).createConsumer({
      name: 'agent-x-1',
      credential: 'sk-abc',
    })
    const body = JSON.parse(String(calls[0].init.body))
    expect(body).toEqual({
      name: 'agent-x-1',
      credentials: [{ type: 'key-auth', source: 'BEARER', values: ['sk-abc'] }],
    })
    expect(calls[0].init.method).toBe('POST')
  })

  test('deleteConsumer 404 视为成功; createConsumer 409 抛 ConsumerConflictError', async () => {
    const { f } = fakeFetch([{ status: 404 }])
    await expect(
      new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).deleteConsumer('agent-x-1'),
    ).resolves.toBeUndefined()
    const { f: f2 } = fakeFetch([{ status: 409 }])
    await expect(
      new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f2 }).createConsumer({ name: 'a', credential: 'k' }),
    ).rejects.toBeInstanceOf(ConsumerConflictError)
  })

  test('deleteConsumer DELETE /v1/consumers/{name}, 204 成功', async () => {
    const { f, calls } = fakeFetch([{ status: 204 }])
    await new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).deleteConsumer('agent-x-1')
    expect(calls[0].url).toBe('http://c/v1/consumers/agent-x-1')
    expect(calls[0].init.method).toBe('DELETE')
  })

  test('getConsumer 解包 Response.data; 404 → undefined', async () => {
    const { f } = fakeFetch([{ status: 200, body: fixture('console-get-consumer.json') }])
    const c = await new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).getConsumer('agent-x-1')
    expect(c).toEqual({ name: 'agent-x-1', credentials: [{ type: 'key-auth', source: 'BEARER', values: ['sk-replayed-secret'] }] })

    const { f: f404 } = fakeFetch([{ status: 404 }])
    await expect(
      new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f404 }).getConsumer('nope'),
    ).resolves.toBeUndefined()
  })

  test('listConsumers 解包 PaginatedResponse.data 为数组', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: fixture('console-list-consumers.json') }])
    const list = await new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).listConsumers()
    expect(calls[0].url).toBe('http://c/v1/consumers')
    expect(Array.isArray(list)).toBe(true)
    expect(list.map((x) => (x as { name: string }).name)).toEqual(['agent-x-1', 'agent-x-2'])
  })

  test('非 2xx(非 404/409) 抛通用错误带 status', async () => {
    const { f } = fakeFetch([{ status: 500, body: { success: false, message: 'boom' } }])
    await expect(
      new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).createConsumer({ name: 'a', credential: 'k' }),
    ).rejects.toThrow(/500/)
  })

  test('HTTP 200 但信封 success=false 视为失败, 错误消息透出 message', async () => {
    const { f } = fakeFetch([{ status: 200, body: { success: false, message: 'Consumer is still in use' } }])
    await expect(
      new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl: f }).createConsumer({ name: 'a', credential: 'k' }),
    ).rejects.toThrow(/Consumer is still in use/)
  })
})

// 便捷构造：所有用例共享同一 baseUrl/账号，只换 fetchImpl。
function client(fetchImpl: typeof fetch): HigressConsoleClient {
  return new HigressConsoleClient({ baseUrl: 'http://c', username: 'u', password: 'p', fetchImpl })
}

// 授权名单唯一正确载体是 AI 路由的 authConfig.allowedConsumers（ledger Task 1 根因）；
// 不再用非 internal 的 /v1/routes/{r}/plugin-instances/key-auth。
const aiRoute = (allow: string[], extra: Record<string, unknown> = {}) => ({
  success: true,
  data: { name: 'r1', authConfig: { enabled: true, allowedCredentialTypes: ['key-auth'], allowedConsumers: allow }, ...extra },
})

describe('HigressConsoleClient 路由与 authConfig 授权名单', () => {
  test('listRoutes 解包 data 数组; GET /v1/routes', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: { success: true, data: [{ name: 'r1' }, { name: 'r2' }] } }])
    const routes = await client(f).listRoutes()
    expect(calls[0].url).toBe('http://c/v1/routes')
    expect(calls[0].init.method).toBe('GET')
    expect(routes.map((r) => r.name)).toEqual(['r1', 'r2'])
  })

  test('listRoutes data 非数组 → 归一为空数组', async () => {
    const { f } = fakeFetch([{ status: 200, body: { success: true, data: null } }])
    await expect(client(f).listRoutes()).resolves.toEqual([])
  })

  test('listRoutes API 错误抛 HigressConsoleError', async () => {
    const { f } = fakeFetch([{ status: 500, body: { success: false, message: 'boom' } }])
    await expect(client(f).listRoutes()).rejects.toBeInstanceOf(HigressConsoleError)
  })

  test('listAiRoutes 解包 data 数组; GET /v1/ai/routes（短名）', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: { success: true, data: [{ name: 'aliyun', modelPredicates: [{ matchValue: 'qwen' }] }] } },
    ])
    const routes = await client(f).listAiRoutes()
    expect(calls[0].url).toBe('http://c/v1/ai/routes')
    expect(routes.map((r) => r.name)).toEqual(['aliyun'])
  })

  test('listAiRoutes data 非数组 → 归一为空数组', async () => {
    const { f } = fakeFetch([{ status: 200, body: { success: true, data: null } }])
    await expect(client(f).listAiRoutes()).resolves.toEqual([])
  })

  test('getAiRoute 解包 data（短名直接作为资源名）; 404 → undefined', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: aiRoute(['a']) }])
    const route = await client(f).getAiRoute('r1')
    expect(calls[0].url).toBe('http://c/v1/ai/routes/r1')
    expect(route?.name).toBe('r1')
    const { f: f404 } = fakeFetch([{ status: 404 }])
    await expect(client(f404).getAiRoute('nope')).resolves.toBeUndefined()
  })

  test('putAiRoute PUT /v1/ai/routes/{name} 带 body; 非 2xx 抛 HigressConsoleError', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: { success: true } }])
    await client(f).putAiRoute('r1', { name: 'r1' })
    expect(calls[0].url).toBe('http://c/v1/ai/routes/r1')
    expect(calls[0].init.method).toBe('PUT')
    const { f: f500 } = fakeFetch([{ status: 500, body: { success: false, message: 'x' } }])
    await expect(client(f500).putAiRoute('r1', {})).rejects.toBeInstanceOf(HigressConsoleError)
  })

  test('getRouteAllowList 读 authConfig.allowedConsumers, 只保留 string 元素', async () => {
    const { f } = fakeFetch([
      { status: 200, body: { success: true, data: { authConfig: { enabled: true, allowedConsumers: ['a', 1, 'b', null] } } } },
    ])
    await expect(client(f).getRouteAllowList('r1')).resolves.toEqual(['a', 'b'])
  })

  test('getRouteAllowList 无 authConfig → 空数组', async () => {
    const { f } = fakeFetch([{ status: 200, body: { success: true, data: { name: 'r1' } } }])
    await expect(client(f).getRouteAllowList('r1')).resolves.toEqual([])
  })

  test('getRouteAllowList 路由不存在(404) → 空数组', async () => {
    const { f } = fakeFetch([{ status: 404 }])
    await expect(client(f).getRouteAllowList('r1')).resolves.toEqual([])
  })

  test('setRouteAllowList 写 authConfig（enabled=true, key-auth, 去重名单）并保留 route 其它字段', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: { success: true, data: { name: 'r1', domains: ['d'] } } }, // GET（无 authConfig）
      { status: 200, body: { success: true } }, // PUT
    ])
    await client(f).setRouteAllowList('r1', ['a', 'b', 'a'])
    expect(calls).toHaveLength(2)
    expect(calls[1].init.method).toBe('PUT')
    expect(calls[1].url).toBe('http://c/v1/ai/routes/r1')
    const body = JSON.parse(String(calls[1].init.body))
    expect(body.authConfig).toEqual({ enabled: true, allowedCredentialTypes: ['key-auth'], allowedConsumers: ['a', 'b'] })
    expect(body.domains).toEqual(['d']) // 保留 route 其它字段
  })

  test('setRouteAllowList 名单未变且已 enabled → 幂等不发 PUT', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: aiRoute(['b', 'a']) }])
    await client(f).setRouteAllowList('r1', ['a', 'b'])
    expect(calls).toHaveLength(1) // 仅 GET
  })

  test('setRouteAllowList 路由不存在(404) → 抛 HigressConsoleError（不误建路由）', async () => {
    const { f } = fakeFetch([{ status: 404 }])
    await expect(client(f).setRouteAllowList('r1', ['a'])).rejects.toBeInstanceOf(HigressConsoleError)
  })

  test('addToRouteAllow 追加: read→merge→write（authConfig.allowedConsumers）', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: aiRoute(['existing']) }, // GET（unlocked read）
      { status: 200, body: aiRoute(['existing']) }, // GET（applyAllow 再读）
      { status: 200, body: { success: true } }, // PUT
    ])
    await client(f).addToRouteAllow('r1', 'agent-new')
    expect(calls).toHaveLength(3)
    expect(calls[2].init.method).toBe('PUT')
    expect(JSON.parse(String(calls[2].init.body)).authConfig.allowedConsumers).toEqual(['existing', 'agent-new'])
  })

  test('addToRouteAllow 已存在 → 幂等 no-op（仅 1 次 GET, 不发 PUT）', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: aiRoute(['agent-x']) }])
    await client(f).addToRouteAllow('r1', 'agent-x')
    expect(calls).toHaveLength(1)
    expect(calls[0].init.method).toBe('GET')
  })

  test('addToRouteAllow 路由不存在(404) → 抛 HigressConsoleError 且不 PUT', async () => {
    const { f, calls } = fakeFetch([{ status: 404 }, { status: 404 }])
    await expect(client(f).addToRouteAllow('r1', 'agent-x')).rejects.toBeInstanceOf(HigressConsoleError)
    expect(calls.every((c) => c.init.method === 'GET')).toBe(true)
  })

  test('removeFromRouteAllow 正常移除: 保留其它条目', async () => {
    const { f, calls } = fakeFetch([
      { status: 200, body: aiRoute(['a', 'target', 'b']) }, // GET
      { status: 200, body: aiRoute(['a', 'target', 'b']) }, // GET（applyAllow 再读）
      { status: 200, body: { success: true } }, // PUT
    ])
    await client(f).removeFromRouteAllow('r1', 'target')
    expect(calls[2].init.method).toBe('PUT')
    expect(JSON.parse(String(calls[2].init.body)).authConfig.allowedConsumers).toEqual(['a', 'b'])
  })

  test('removeFromRouteAllow 不在名单 → 幂等 no-op（仅 1 次 GET）', async () => {
    const { f, calls } = fakeFetch([{ status: 200, body: aiRoute(['a']) }])
    await client(f).removeFromRouteAllow('r1', 'ghost')
    expect(calls).toHaveLength(1)
  })

  test('并发: 同一路由两次 addToRouteAllow 串行执行（锁生效，无丢失更新）', async () => {
    // 有状态后端：GET 返回当前 allowedConsumers，PUT 覆盖。若无路由锁，两次并发读都看到旧值 → 丢失更新。
    let allow: string[] = []
    const f = (async (_url: string, init: RequestInit) => {
      if (init.method === 'PUT') {
        allow = (JSON.parse(String(init.body)) as { authConfig: { allowedConsumers: string[] } }).authConfig.allowedConsumers
        return { ok: true, status: 200, json: async () => ({ success: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: { authConfig: { enabled: true, allowedConsumers: allow } } }) }
    }) as unknown as typeof fetch
    const c = client(f) // 锁为实例级：并发调用必须共享同一 client 才走同一把路由锁
    await Promise.all([c.addToRouteAllow('r1', 'a'), c.addToRouteAllow('r1', 'b')])
    expect([...allow].sort()).toEqual(['a', 'b'])
  })

  test('并发: 不同路由互不阻塞，各自独立完成', async () => {
    const state: Record<string, string[]> = { r1: [], r2: [] }
    const f = (async (url: string, init: RequestInit) => {
      const route = String(url).endsWith('/r1') ? 'r1' : 'r2'
      if (init.method === 'PUT') {
        state[route] = (JSON.parse(String(init.body)) as { authConfig: { allowedConsumers: string[] } }).authConfig.allowedConsumers
        return { ok: true, status: 200, json: async () => ({ success: true }) }
      }
      return { ok: true, status: 200, json: async () => ({ success: true, data: { authConfig: { enabled: true, allowedConsumers: state[route] } } }) }
    }) as unknown as typeof fetch
    const c = client(f)
    await Promise.all([c.addToRouteAllow('r1', 'a'), c.addToRouteAllow('r2', 'b')])
    expect(state.r1).toEqual(['a'])
    expect(state.r2).toEqual(['b'])
  })
})
