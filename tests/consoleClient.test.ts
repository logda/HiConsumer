import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HigressConsoleClient, ConsumerConflictError } from '../src/lib/higress/consoleClient'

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
