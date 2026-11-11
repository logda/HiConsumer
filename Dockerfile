# 多阶段构建：deps(装依赖/编译原生模块) → builder(next build) → runner(standalone 最小运行时)

##### 1) deps：安装依赖。better-sqlite3 为原生模块，alpine(musl) 下需从源码编译 #####
FROM node:20-alpine AS deps
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

##### 2) builder：构建 Next.js standalone 产物（next.config.mjs 已开 output:'standalone'）#####
FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# basePath 是构建期行为：网关前缀（/{应用ID}/）必须在 next build 时经 BASE_PATH 注入，
# 运行期 env 无法改变已构建产物的路由前缀。由 make release BASE_PATH=/<应用ID> 透传至此；
# 缺省为空串 = 无前缀（本地/直连部署形态），与历史行为一致。
ARG BASE_PATH=
ENV BASE_PATH=$BASE_PATH
# 构建期无需真实业务 env：GET 路由均 force-dynamic（不预渲染），页面为客户端组件。
RUN npm run build

##### 3) runner：生产运行时最小镜像 #####
FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

# 保留 nextjs(1001) 账户仅用于 COPY --chown 的文件归属；运行时用户见文末 USER。
RUN addgroup -S nodejs -g 1001 && adduser -S nextjs -u 1001 -G nodejs

# standalone 产物（含 server.js 与精简 node_modules）+ 前端静态资源
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Carry-forward#3：防御性显式复制 schema.sql 到运行时 cwd 对应位置（resolveSchemaPath 首选
# <cwd>/src/lib/db/schema.sql）。Next 的 nft 通常已把 readFileSync 读取的它追踪进 standalone，
# 但对该行为不做跨版本假设，故再覆盖一次以保证存在（内容一致，幂等）。
COPY --from=builder --chown=nextjs:nodejs /app/src/lib/db/schema.sql ./src/lib/db/schema.sql

# better-sqlite3 原生绑定：以 deps 阶段完整编译产物覆盖 standalone 追踪结果，
# 确保 build/Release/better_sqlite3.node 存在（其 JS 依赖 bindings 已被 Next 追踪）。
COPY --from=deps --chown=nextjs:nodejs /app/node_modules/better-sqlite3 ./node_modules/better-sqlite3

# SQLite 数据目录（由 K8s PVC 挂载到 /data）。不声明 VOLUME：K8s 用 PVC 显式挂载，
# Dockerfile VOLUME 会创建匿名卷、干扰编排且有误删数据风险（M7）。
RUN mkdir -p /data && chown -R nextjs:nodejs /data

# 生产 deployment 未注入 securityContext（无 runAsUser / fsGroup），PVC 卷以 root 属主
# 挂载，非 root 进程写不了 /data/app.sqlite（SQLITE_CANTOPEN）。故以 root 运行直接写卷。
# 若后续 deployment 补上 fsGroup: 1001 + runAsUser: 1001，可回退为 USER nextjs。
USER root
EXPOSE 3000
# 启动 server.js 会触发 instrumentation.register()，进而拉起内嵌 Reaper（到期自动失效）。
CMD ["node", "server.js"]
