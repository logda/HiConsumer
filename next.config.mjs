/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  reactStrictMode: true,
  experimental: {
    // 原生/动态依赖不交给 webpack 打包，运行时以 require() 从 node_modules 加载，
    // 避免 better-sqlite3 原生绑定与 node-cron 在打包后解析失败。
    serverComponentsExternalPackages: ['better-sqlite3', 'node-cron'],
  },
}

export default nextConfig
