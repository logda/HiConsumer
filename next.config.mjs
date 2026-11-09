/** @type {import('next').NextConfig} */
import { builtinModules } from 'node:module'

// node 内置模块名集合（同时覆盖裸名与 node: 前缀），用于 edge 构建外置。
const NODE_BUILTINS = new Set(builtinModules)
const isNodeBuiltin = (request) =>
  request?.startsWith('node:') || NODE_BUILTINS.has(request)

const nextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  // 统一应用网关按 /{应用ID}/... 前缀路由（应用 ID 即 AIP 平台应用 ID）：
  // 构建时置 BASE_PATH=/<应用ID>，Next 会给页面与 API 路由统一加前缀；
  // 不带该变量构建 = 现状无前缀，本地开发不变。注意构建期与运行期 BASE_PATH 必须一致。
  basePath: process.env.BASE_PATH || undefined,
  // basePath 只改写页面/路由 URL，不改写运行时 fetch()：前端代码里的 `/api/...`
  // 根相对路径不会自动带前缀。构建期把 BASE_PATH 透传给浏览器代码，由前端
  // fetch 助手（components/api.ts）统一拼接；须与上方 basePath 同时设置。
  env: { NEXT_PUBLIC_BASE_PATH: process.env.BASE_PATH ?? '' },
  experimental: {
    // 启用 instrumentation.ts 的 register() 服务启动钩子（Next 14 需显式开启），
    // 用于拉起内嵌的到期回收器 Reaper。
    instrumentationHook: true,
    // 原生/动态依赖不交给 webpack 打包，运行时以 require() 从 node_modules 加载，
    // 避免 better-sqlite3 原生绑定与 node-cron 在打包后解析失败。
    serverComponentsExternalPackages: ['better-sqlite3', 'node-cron'],
  },
  webpack: (config, { nextRuntime }) => {
    // instrumentation.ts 也会为 edge 运行时编译一份；register() 里的 `import('./lib/deps')`
    // 会被 webpack 静态展开成整条依赖链（better-sqlite3 原生模块 + node:fs/path/crypto 等内置模块），
    // 这些在 edge 运行时均无法解析。将它们标为 external，令 edge 构建跳过打包。
    // edge 变体因 register() 的 NEXT_RUNTIME==='nodejs' 守卫永不真正执行该 import，只需能编译通过。
    if (nextRuntime === 'edge') {
      const NATIVE_PKGS = ['better-sqlite3', 'bindings', 'file-uri-to-path', 'node-cron']
      config.externals = [
        ...(config.externals ?? []),
        ({ request }, callback) => {
          if (isNodeBuiltin(request) || NATIVE_PKGS.includes(request)) {
            return callback(null, `commonjs ${request}`)
          }
          callback()
        },
      ]
    }
    return config
  },
}

export default nextConfig
