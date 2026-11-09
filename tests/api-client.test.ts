import { describe, test, expect, vi, afterEach } from 'vitest'
import { api } from '../src/app/components/api'

/**
 * 前端 fetch 助手（api.ts）：basePath 部署形态下，所有调用点的 path 均为
 * 以 `/` 开头的根相对路径（相对站点根解析、不继承页面前缀），必须由助手统一
 * 拼接 NEXT_PUBLIC_BASE_PATH（构建期由 BASE_PATH 注入）后再 fetch。
 */

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.NEXT_PUBLIC_BASE_PATH
})

describe('api() basePath 前缀拼接', () => {
  test('NEXT_PUBLIC_BASE_PATH 设置时给根相对路径加前缀', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    process.env.NEXT_PUBLIC_BASE_PATH = '/myapp1'
    await api('/api/me')
    expect(fetchMock).toHaveBeenCalledWith('/myapp1/api/me', expect.anything())
  })

  test('未设置前缀时保持原样（本地开发无前缀）', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    process.env.NEXT_PUBLIC_BASE_PATH = ''
    await api('/api/me')
    expect(fetchMock).toHaveBeenCalledWith('/api/me', expect.anything())
  })
})
