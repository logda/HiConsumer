import { describe, test, expect } from 'vitest'
import { buildCurlExample } from '../src/app/components/curlExample'
import { gatewayUrlSchema } from '../src/lib/validation/settingsSchema'

/** 与 my-systems 页一致的拼装：管理端未配置时取用户自填值（经共享 schema 校验）。 */
function resolveGatewayUrl(adminUrl: string | null, userInput: string): string | null {
  if (adminUrl) return adminUrl
  const parsed = gatewayUrlSchema.safeParse(userInput)
  return parsed.success ? parsed.data : null
}

describe('buildCurlExample', () => {
  test('生成直连网关的 chat/completions curl：Bearer 鉴权、model 取 model_key、尾斜杠归一', () => {
    const out = buildCurlExample({
      gatewayUrl: 'http://gw.example.com/',
      apiKey: 'sk-test-1234',
      modelKey: 'qwen-turbo',
    })
    expect(out).toBe(
      [
        `curl -X POST 'http://gw.example.com/v1/chat/completions' \\`,
        `  -H 'Authorization: Bearer sk-test-1234' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  -d '{"model":"qwen-turbo","messages":[{"role":"user","content":"你好"}]}'`,
      ].join('\n'),
    )
  })

  test('管理端未配置网关地址时：用户自填合法地址（去尾斜杠）即可生成示例；空或非法值不生成；管理端已配置则优先', () => {
    const base = { apiKey: 'sk-test-1234', modelKey: 'qwen-turbo' }
    const userUrl = resolveGatewayUrl(null, ' http://my-gw:8080/ ')
    expect(userUrl).toBe('http://my-gw:8080')
    expect(buildCurlExample({ ...base, gatewayUrl: userUrl! })).toContain(
      `curl -X POST 'http://my-gw:8080/v1/chat/completions' \\`,
    )
    expect(resolveGatewayUrl(null, '')).toBeNull()
    expect(resolveGatewayUrl(null, 'higress:8080')).toBeNull()
    expect(resolveGatewayUrl('http://admin-gw', 'http://my-gw')).toBe('http://admin-gw')
  })
})
