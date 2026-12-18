/**
 * 生成用户端「CURL 验证示例」（纯函数，便于单测）：直连 Higress AI 网关的 OpenAI 兼容
 * chat/completions 接口，key-auth 以 `Authorization: Bearer <Key>` 携带。
 * 请求体 model 字段填 model_key（调用方实际传入的模型名，见 AGENTS.md「模型命名与路由绑定规范」）。
 */
export function buildCurlExample(opts: { gatewayUrl: string; apiKey: string; modelKey: string }): string {
  const base = opts.gatewayUrl.replace(/\/+$/, '')
  const body = JSON.stringify({ model: opts.modelKey, messages: [{ role: 'user', content: '你好' }] })
  return [
    `curl -X POST '${base}/v1/chat/completions' \\`,
    `  -H 'Authorization: Bearer ${opts.apiKey}' \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${body}'`,
  ].join('\n')
}
