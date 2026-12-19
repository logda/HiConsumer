# AGENTS.md

## 项目概览

**Higress 系统级模型授权管理系统**（`higress-consumer-portal`）：轻量的「自助申请 + 管理员审批」控制面系统，与生产环境的 **Higress AI 网关**联动。申请人在线填表 → 管理员审批 → 系统自动在 Higress 开通**系统级消费者身份**并按模型下发路由准入名单；短期权限**到期自动回收**；并按**业务系统**统计 Token 与调用量。

- **纯控制面，不在数据面**：大模型请求流量直连 Higress，不经过本系统。系统宕机不影响已发放 Key 的正常使用（仅影响新建/自动回收/查看用量）。
- **技术栈**：Node 20 / TypeScript / Next.js 14（App Router，`output: 'standalone'`）/ SQLite（better-sqlite3，WAL）/ node-cron / jose（JWT）/ zod / recharts。测试用 Vitest。
- **唯一事实源**：SQLite（有效期与权限状态以此为准，Higress 无原生 TTL）。
- **单副本是硬约束**：Reaper、ConsistencyScheduler 与 UsageRollupScheduler 均内嵌于该进程，多副本会重复扫描、重复回收网关准入、重复采集/重算用量日汇总。切勿把 `deployment.yaml` 的 `replicas` 调大。

> ⚠️ `higress/` 目录是 vendored 的上游 Higress 仓库（已在 `tsconfig.json` 的 `exclude` 中），**不属于本应用代码**，除非明确要求，不要修改或将其纳入构建/类型检查。

## 领域模型

```
业务系统 ──1:1── 消费者 ──1:N── 当前模型权限 ──N:1── 模型目录
   │                              ▲
   └──1:N── 申请单 ──1:N── 申请明细 ┘ 记录变更来源及审批前后快照
```

- **系统**：稳定的业务资产与用量归属主体；状态为待确认 / 已启用 / 已停用。
- **消费者**：系统的稳定网关身份，系统级不可变名称 + 单 Key，创建一次后固定，不因申请、更名或同步重试而变化。Key 在首次审批事务中只生成一次。
- **当前权限**：每个「消费者×模型」只有一份当前权限，状态为有效 / 已撤销 / 已到期。有效期只依据 `expires_at`（长期权限为 `NULL`，永不回收）。
- **申请单及明细**：含审批前后快照；不参与日常权限判断。
- **网关同步**：执行当前权限，不独立决定权限。

## 目录结构

```
src/
├─ app/                    # Next.js App Router
│  ├─ (根 page.tsx)         # 申请门户（免登填表 + 公开申请记录看板）
│  ├─ admin/               # 管理端页面（login / dashboard / rollups / systems / system-requests / models / consumers）
│  ├─ api/                 # Route Handlers（薄适配层，共享 Zod schema 前后端一致校验）
│  └─ components/          # recharts 图表与面板组件
├─ lib/
│  ├─ config.ts            # 环境变量加载 + fail-fast 校验
│  ├─ db/                  # better-sqlite3 连接、schema.sql、各 *.repo.ts（含 rollupJobs / systemRequests / settings）
│  ├─ auth/                # adminRoute.ts / guard.ts（JWT 守卫）
│  ├─ services/            # applicationService / routeGrantService / consistencyChecker / identity / authService / usageQueryService（看板用量读取）
│  ├─ higress/consoleClient.ts  # 封装 /v1/consumers 与 /v1/ai/routes，Basic Auth
│  ├─ metrics/             # prometheusClient / metricsService / usageRollupCollector / usageRollupScheduler / usageDates / retentionProbe
│  ├─ reaper/              # reaper.ts（到期回收）/ consistencyScheduler.ts（一致性巡检）
│  ├─ validation/          # applicationSchema.ts（共享 Zod schema）
│  └─ deps.ts              # 依赖装配（惰性 import 原生模块）
└─ instrumentation.ts      # 服务启动钩子：拉起 Reaper / ConsistencyScheduler / UsageRollupScheduler（按 bootstrap 状态分流）/ 待办补偿
tests/                     # Vitest 测试（*.test.ts）
deploy/                    # K8s 清单 + 本地联调 compose + 离线安装脚本
```

## 环境搭建

```bash
nvm use                     # 读根目录 .nvmrc 锁定 Node 20（与生产镜像 node:20-alpine 一致）
make up                      # 一键起开发环境（自动 npm ci + 生成 .env.local + 本地 Higress 联调栈 + dev 服务）
```

- **Node 版本约束**：以 `.nvmrc`（20）为准；`package.json` 的 `engines.node`（`>=20 <23`）配合 `.npmrc` 的 `engine-strict=true`，版本不符时 `npm ci` 直接拒绝（Node 24+ 的 V8 API 与 `better-sqlite3@11` 不兼容）。
- `make up` 产出的 `.env.local` 是模板副本，`CONSOLE_URL`/`PROMETHEUS_URL` 需指向本地联调栈（`http://localhost:8001`、`http://localhost:19090`），并填写 `CONSOLE_ADMIN_PASSWORD`、`ADMIN_PASSWORD`、`JWT_SECRET` 后 `make down && make up`；敏感项勿提交。
- **Console 鉴权前提**：Console 的 Basic Auth 默认关闭，compose 已设 `HIGRESS_CONSOLE_ADMIN_BASIC_AUTH_ENABLED=true`；管理员账号不内置，`make up` 会调 `deploy/local/init-console-admin.sh` 按 `.env.local` 幂等初始化（Console 已初始化时密码须与之一致）。两者任一不满足，所有 `/v1/*` 调用都 401 `Login required.`（表现为模型目录「路由列表获取失败（网关同步异常）」、审批同步失败）。

关键环境变量（详见 README 第 3 节）：

- **必填**：`CONSOLE_URL`、`CONSOLE_ADMIN_USER`、`CONSOLE_ADMIN_PASSWORD`、`PROMETHEUS_URL`、`ADMIN_USERNAME`、`ADMIN_PASSWORD`、`JWT_SECRET`。
- **可选**：`SQLITE_PATH`（默认 `./data/app.sqlite`，测试用 `:memory:`）、`EXPIRY_SCAN_INTERVAL_MIN`（默认 5，**必须是 [1,59] 整数，越界启动即 fail-fast**）、`TIMEZONE`（默认 `Asia/Shanghai`）、`PROM_TIMEOUT_MS`（默认 30000，**必须正整数**，Prometheus 请求超时毫秒，越界启动即 fail-fast）、`NOTIFY_WEBHOOK_URL`。
- **e2e 冒烟**（默认不设=skip）：`RUN_E2E`、`E2E_CONSOLE_URL` 等。

配置加载采用 **fail-fast**：非法值启动即报错，不要在代码里静默兜底。

## 开发工作流

```bash
make up                     # 后台启动：依赖 + 本地 Higress 联调栈 + dev 服务（http://localhost:3000 申请门户；/admin/login 管理端）
make logs                   # 跟看 dev 服务与联调栈日志
make down                   # 一键停止
npm run dev                 # 不起联调栈、仅前台跑 dev（Ctrl-C 即停）
```

- Next 14 需在 `next.config.mjs` 保持 `experimental.instrumentationHook: true`，`instrumentation.register()` 才会拉起后台任务。
- `better-sqlite3`、`node-cron` 通过 `serverComponentsExternalPackages` 外置，运行时以 `require()` 从 `node_modules` 加载；改动原生/动态依赖时须同步维护该配置与 `webpack` edge external 逻辑。
- dev 热重载会多次执行 `register()`，已用 `globalThis.__higressReaperStarted` 保证只 start 一次。
- 页面为静态、API 路由为 `force-dynamic`。

## 测试

```bash
npm test                   # vitest run（全量单测 + 冒烟）
npm run test:watch         # vitest 监听模式
npx vitest run <文件路径>   # 只跑单个测试文件
npx vitest run -t "<用例名>" # 只跑匹配的用例
npx tsc --noEmit           # TypeScript 类型检查（strict）
```

- 测试文件位于 `tests/**/*.test.ts`（另有 `tests/e2e/**/*.smoke.ts`）。命名约定：`<模块>.test.ts`，与被测源文件对应。
- Vitest `environment: 'node'`、`globals: true`；`@` 别名指向 `src/`。
- DB 相关测试用 `SQLITE_PATH=:memory:`。
- **改动代码须同步增补/更新对应测试**，即使未被要求。

## 代码风格

- TypeScript `strict: true`，`target: ES2022`，`moduleResolution: bundler`。
- 路径别名 `@/*` → `src/*`（tsconfig 与 vitest 均已配置），import 优先使用别名。
- 前后端共享 Zod schema（如 `submitApplicationSchema`）做一致校验，勿在两端各写一套。
- API Route Handler 是薄适配层：只做鉴权、解析、调用 service、返回；业务逻辑放 `src/lib/services`。
- DB 访问集中在 `src/lib/db/*.repo.ts`，不要在 route/service 里散落 SQL。
- 对 Higress Console 的调用统一走 `src/lib/higress/consoleClient.ts`；若与实际 Console 版本字段不符，仅需改此文件。
- 注释与文档以中文为主，保持与现有代码一致的密度和语气。

## 构建与部署

```bash
make ci                     # 质量门禁：typecheck + test（合并前必须全绿）
make offline                # 一键出离线交付包到 dist/：ci + 构建生产镜像 + 组装 + SHA256 自检
make clean                  # 清理 .next 与 dist
```

- **交付模型（无 CI 服务器）**：本地 `make offline BASE_PATH=/<应用ID>` 打包 → 生成离线包 `tar.gz`（含 SHA256SUMS）→ 人工传到生产 Linux → 执行 `install.sh`。生产已自带 Higress 网关，本流水线只交付主应用。
- 生产镜像是多阶段 `node:20-alpine`、非 root、注入 OCI 溯源 label；`BASE_PATH` 在 `docker build` 的 `next build` 阶段烘进镜像，运行期不可改。
- **K8s 部署**：`Deployment replicas:1 + strategy: Recreate`（ReadWriteOnce PVC 独占，滚动更新会死锁）；Service ClusterIP:80 → 容器 3000。清单见 `deploy/`（`pvc/configmap/secret.example/deployment/service`），`secret.yaml` 已在 `.gitignore` 中，勿提交真实凭证。
- 就绪探针 `/api/models?enabled=1`，存活探针 `/`。启动日志应见 `[reaper] started`、`[consistency] started` 与 `[usage-rollup] started`。
- `deploy/local` 的网关三合一镜像仅供本地联调，**不进生产交付**。

## 关键约定与陷阱

- **审批与同步解耦**：审批结果、权限更新、待办标记、审计在同一 SQLite 事务提交；网络请求不在事务内。同步开通失败不退回待审批、不删已批记录，界面提供重试入口（`POST /api/admin/grants/retry`）。
- **schema 版本守卫**：`openDb` 读 `PRAGMA user_version`（当前要求 `REQUIRED_SCHEMA_VERSION=7`），全新库执行 `schema.sql` 建表并写 `user_version=7`；`user_version=1~6` 的旧库→**自动幂等迁移至 v7**（v1→v2 加 `origin` 列、v2→v3 加 `daily_usage_rollups`/`usage_rollup_runs`/`usage_rollup_state` 三表、v3→v4 加 `usage_rollup_jobs`、v4→v5 日汇总小数取整、v5→v6 加 `system_owners`、**v6→v7 按 SQLite 官方流程重建 `model_catalog`**（关外键→事务内建新表、整表拷贝含 id、删旧表、改名→外键检查→恢复外键）去掉 `route_name` 列级 UNIQUE 并建部分唯一索引，同时新增 `system_requests`/`app_settings` 两表；数据与主键保留）；其余版本不匹配（含 v0 旧库、未来版本 >7）→ **抛「schema 版本不兼容」，不自动清空或破坏性升级**。破坏性迁移须切换新 SQLite 文件并保留备份。
- **Key 交付安全**：审批响应与数据库均**不含明文 Key**（DB 仅存掩码）；明文只通过受保护接口 `GET /api/admin/consumers/[id]/credential` 按需揭示。公开看板剔除密钥与内部快照。
- **一致性巡检**：`ConsistencyScheduler` 每 10 分钟以 DB 有效授权为期望态比对路由 `authConfig` 名单：本地有网关无→自动补写（自愈，失败降级告警）；网关有本地无的**未知身份仅告警不删除**。结果落 `audit_logs` `action='consistency_check'`。
- **空名单默认拒绝**：`authConfig.enabled=true` 且 `allowedConsumers=[]` 时该模型对所有人 403。
- **用量统计（T+1 日汇总）**：用量按 **T+1 日汇总落 SQLite**（`daily_usage_rollups`），看板**只读日汇总**（任何 bootstrap 状态不回退实时），回填期展示已归档部分数据（freshness=`backfilling`/`blocked` 如实标注），Prometheus 降为**采集源**；回填/重建采集为限并发逐日即时查询，失败隔离单日。`UsageRollupScheduler`（内嵌单副本 cron）每日结算/近7日重算/缺口重试，首次启动 bootstrap 回填上游可恢复历史并经**影子校验**通过才置 `complete`（未通过则 `blocked` 并告警，绝不静默切换）。可回溯左端（available_from）受上游 retention 限制（`METRICS_SOURCE_RETENTION_DAYS`，探测优先），早于该日不可恢复。管理端「统计数据状态」卡可查进度并**手工重建**近 N 天（预设 5/15/30 + 自定义天数，服务端校验：结束≤昨日、跨度≤366 天，重建后重新影子校验，含 blocked→complete 恢复）。**任务级历史**见 `/admin/rollups`（`usage_rollup_jobs`：每次 bootstrap/scheduled/retry/manual 一行，含 actor、区间、成功/失败/过期计数、终态与异常日快照；写入 best-effort 不影响采集，孤儿 running 行启动自愈），仅作展示与排查，**不参与权限与读源判定**。按**系统 ID** 聚合、用系统名展示；同时统计 Token 与调用量（请求数）；粒度日/周/月（**已移除小时**）；趋势序列跟随统计窗口（day 逐日 / week、month 按窗口分桶），自然月视图仍为固定最近 12 月，看板统计窗口支持预设与自定义 1–366 天，图表面板可导出当前窗口+粒度的趋势 CSV（纯前端拼接，零依赖）。`ai_consumer` 标签值 == 本系统 `consumer_name`。日汇总五数值字段落库前四舍五入（Prometheus `increase()` 外推天然带小数，真值为整数，取整即最优估计且任意窗口切片都是整数纯求和，无累计漂移；均值类 avgServiceMs/avgFirstTokenMs 为派生指标仍可为小数）。
- **模型命名与路由绑定规范**：Higress 侧一次请求涉及三个「模型名」：①请求模型名（调用方 body `model` 字段）②路由的 Model Match Rule 匹配值 ③目标模型名（路由配置模型改写后才是上游实际收到的；未配改写时 ①②③ 同名）。**`model_key` 必须填 ①**（调用方实际传入的值），而非改写后的目标模型名——与调用方视角一致；关联路由 `route_name` 指向承接该模型的 AI 路由短名（② 是路由选路口，不参与统计与授权）。**授权看路由、统计看模型**：key-auth 准入名单挂路由级（`route_name` 是授权落地载体，不可省略），而 ai-statistics 指标的 `ai_model` 标签优先取**上游响应回显的模型名**（即目标模型名）、报错请求回退取请求模型名，故路由配了模型改写/fallback 时统计会归到目标模型名，与 `model_key` 对不上；本系统采集按 `sum by (ai_consumer, ai_model)` 聚合，`ai_route` 标签被丢弃（一路由前缀匹配多模型时用量仍按模型分桶）。`route_name` 的唯一性**只约束启用中的模型**（部分唯一索引 `idx_model_catalog_route_enabled`，启用条目之间不得同路由，防权限粒度退化；禁用条目保留路由绑定以派生存量权限但**不占用路由**，故「禁用写错 model_key 的条目 → 新建条目绑定同一路由」可行，服务层 `saveModel` 对启用条目撞路由返回可读 400）；反向「一路由多模型」允许但权限粒度退化为路由级（批其一=该路由全放行），需模型级隔离时须一模型一路由；网关侧若存在未纳管的同模型路由（灰度等），须收敛为单路由（upstream 权重）或改写为独立模型名纳入管控，否则本系统管不住。
- **新建系统申请**：用户在「我的系统」页提交（`POST /api/me/system-requests`，提交人工号由网关身份注入，不建档、不预建消费者）；管理员在「系统申请」页审批，**通过即建档**（与管理端直接建档同口径：active、负责人为申请填写的工号，审批时编码若已被占用则 409 回滚），驳回须填原因。
- **网关地址设置**：管理员在「模型目录」页配置 Higress 网关地址（`app_settings` 键 `higress_gateway_url`，`PUT /api/admin/settings`）；用户查看 Key 的弹层按该地址与系统已授权模型生成 CURL 示例（`GET /api/me/gateway` + `/api/me/systems` 的 `model_keys`），**管理端未配置时弹层留「网关地址」输入槽位由用户自行填写**（仅前端使用、不落库，复用 `gatewayUrlSchema` 校验，填合法地址后才生成示例），示例内嵌当前已揭示的明文 Key，仅供用户自行验证。
- **登录限流**：`/api/admin/login` 自身不做限流，生产**必须**在 Ingress/Higress 层叠加 TLS、访问控制与登录限流。

## PR 指南

- 合并前必须通过：`make ci`（= `npx tsc --noEmit` + `npm test`）。
- 提交信息遵循 Conventional Commits（`feat:` / `fix:` / `refactor:` / `docs:` / `test:` 等）。
- 改动业务逻辑须同步更新 `tests/` 下对应用例；改动对 Higress/Prometheus 的契约须同步更新 README 第 2 节的「部署前人工验证清单」。
- 不要把 `secret.yaml`、`.env.local`、`data/*.sqlite` 或 `dist/` 产物提交入库。
