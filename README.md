# Higress 消费者自助管理系统

轻量的「自助申请 + 管理员审批」系统，与生产环境的 **Higress AI 网关**联动：申请人在线填表 → 管理员审批 → 系统自动在 Higress 注册 consumer 并签发 APIKEY；支持长期/短期有效期，短期**到期自动失效**；并按消费者统计 Token 用量、绘图。

本系统是**纯控制面服务，不在数据面**：大模型请求流量仍直连 Higress，不经过本系统。系统宕机不影响已发放 Key 的正常使用（仅影响新建/自动失效/查看用量）。

---

## 1. 架构

```
申请人(免登:填表/查状态)        管理员(账号密码登录:审批/总览/失效/续期)
        │                                │
        ▼                                ▼
   Next.js 全栈单应用（App Router，单副本）
   ├─ 前端页面（申请门户 / 管理端 / recharts 用量图表）
   ├─ API Route Handlers（薄适配层）
   ├─ ApplicationService / ConsumerService / MetricsService
   ├─ HigressConsoleClient（封装 /v1/consumers，Basic Auth）
   ├─ Reaper（node-cron，内嵌进程，扫过期→删网关凭证）
   └─ instrumentation.register()（服务启动时拉起 Reaper）
        │ SQL                    │ HTTPS Basic Auth       │ HTTP
        ▼                        ▼                        ▼
   SQLite(PVC/WAL)         Higress Console           Prometheus
                           /v1/consumers ─▶ 数据面(Higress + ai-proxy/ai-statistics/key-auth)
```

- **技术栈**：Node 20 / TypeScript / Next.js 14（App Router）/ SQLite（better-sqlite3，WAL）/ node-cron / jose（JWT）/ recharts。
- **唯一事实源**：SQLite（有效期以此为准，Higress 无原生 TTL）。
- **单副本**是硬约束：Reaper 内嵌于该进程，多副本会重复扫描、重复删网关凭证。

---

## 2. 前置条件（务必先满足）

> ⚠️ **部署前必须人工验证清单**（对真实 Higress，Task0 的 e2e 交付项——本仓库无运行中的网关，尚未跑通）
> 下面 1~3 是本系统对 Higress 的**关键假设**，代码契约据此校准但**未在真实网关端到端验证**。上线前请在目标实例逐条打勾，任一不符都会导致签发/失效/用量对齐失败：
> - [ ] **key-auth = 实例级 `global_auth: true`、AI 路由无 `allow` 名单**（见下 1）：建 consumer 即可访问、删 consumer 即失效。
> - [ ] **Console `/v1/consumers` 字段契约**（见下 2）：`POST` body = `{name, credentials:[{type:"key-auth", source:"BEARER", values:[<sk>]}]}`；`addOrUpdate` 对已存在 name 静默 upsert；`DELETE` 返回 204、404 视为成功。若与实际 console 版本不符，仅需改 `src/lib/higress/consoleClient.ts`。
> - [ ] **Prometheus `ai_consumer` 标签值 == 本系统 `consumer_name`**（见下 3）：否则用量无法与消费者对齐。
>
> **验证方法**：手工建一个 consumer → 用其 credential 请求一次 AI 路由 → 在 Prometheus 查 `route_upstream_model_consumer_metric_input_token{ai_consumer="<name>"}` 是否有增量 → 删该 consumer → 再请求应得 `401 Invalid API key`。

1. **Higress 已启用 `ai-proxy` + `ai-statistics` + `key-auth` 插件**，且 key-auth 采用**实例级 `global_auth: true`、AI 路由无 `allow` 名单**的模式：
   - 建 consumer = 该 credential 立即可访问 AI 路由；删 consumer = credential 立即失效（返回 `401 Invalid API key`）。
   - 因此本系统**只管 consumer 本身，无需维护路由授权名单**。
2. **Higress Console REST API 可达**：`/v1/consumers`（增删查改），HTTP Basic Auth（管理员账号）。
3. **集群已有 Prometheus 在抓取 Higress 网关指标**。`ai-statistics` 依据网关注入的 `X-Mse-Consumer` 头产出带 `ai_consumer` 标签的指标，`ai_consumer` 值即本系统的 `consumer_name`，用于用量对齐。指标前缀 `route_upstream_model_consumer_metric_`（`input_token`/`output_token`/`llm_service_duration`/`llm_duration_count`/`llm_first_token_duration`）。
4. **Prometheus retention**：月维度统计（自然月分组）依赖历史数据，建议 retention ≥ 100 天。

---

## 3. 环境变量

| 变量 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `SQLITE_PATH` | 否 | `./data/app.sqlite` | SQLite 文件路径。K8s 下设为 `/data/app.sqlite`（PVC 挂载点）。`:memory:` 用于测试。 |
| `CONSOLE_URL` | 是 | — | Higress Console 基址，如 `http://higress-console.higress-system.svc.cluster.local:8080` |
| `CONSOLE_ADMIN_USER` | 是 | — | Console Basic Auth 用户名（敏感，走 Secret） |
| `CONSOLE_ADMIN_PASSWORD` | 是 | — | Console Basic Auth 密码（敏感，走 Secret） |
| `PROMETHEUS_URL` | 是 | — | Prometheus 基址，如 `http://prometheus-server.monitoring.svc.cluster.local:9090` |
| `ADMIN_USERNAME` | 是 | — | 本系统管理员登录名（敏感，走 Secret） |
| `ADMIN_PASSWORD` | 是 | — | 本系统管理员登录密码（敏感，走 Secret） |
| `JWT_SECRET` | 是 | — | 管理端 JWT 签名密钥，建议 `openssl rand -base64 48`（敏感，走 Secret） |
| `EXPIRY_SCAN_INTERVAL_MIN` | 否 | `5` | Reaper 到期扫描间隔（分钟）。**必须是 [1,59] 的整数**，越界启动即 fail-fast（cron `*/N` 约束）；配置笔误会令就绪探针失败而非静默不失效。 |
| `TIMEZONE` | 否 | `Asia/Shanghai` | 短期有效期「到期日 23:59:59」按此时区换算为 UTC |
| `NOTIFY_WEBHOOK_URL` | 否 | 空 | 审批/到期通知 webhook（默认关，可选） |

> 敏感项（Console 凭证、管理员账密、JWT 密钥）通过 K8s Secret 注入；非敏感项通过 ConfigMap。

---

## 4. 本地开发

```bash
npm install

# 备齐环境变量（示例）
export SQLITE_PATH="./data/app.sqlite"
export CONSOLE_URL="http://localhost:8001"
export CONSOLE_ADMIN_USER="admin"
export CONSOLE_ADMIN_PASSWORD="admin"
export PROMETHEUS_URL="http://localhost:9090"
export ADMIN_USERNAME="admin"
export ADMIN_PASSWORD="admin123"
export JWT_SECRET="dev-secret-change-me"

npm run dev      # http://localhost:3000（申请门户）；/admin/login（管理端）
```

- 申请门户：`/`（免登填表 + 凭 apply_code 查状态，**看不到明文 Key**）。
- 管理端：`/admin/login` 登录（JWT 存 localStorage）→ `/admin` 审批队列 + 总览、`/admin/consumers` 消费者管理、`/admin/consumers/[id]` 用量图表、`/admin/models` 模型目录。
- **APIKEY 只在审批通过弹层一次性展示**，数据库仅存掩码；关闭后无法再次查看，只能吊销重签。

### 测试

```bash
npm test              # vitest run（全量单测 + 冒烟）
npx tsc --noEmit      # 类型检查
npm run build         # Next 生产构建（页面静态、API 路由 force-dynamic）
```

---

## 5. 构建镜像

```bash
docker build -t <your-registry>/higress-consumer-portal:<tag> .
docker push <your-registry>/higress-consumer-portal:<tag>
```

多阶段构建（`node:20-alpine`）：`deps`（编译 better-sqlite3 原生模块）→ `builder`（`next build` 产出 `.next/standalone`）→ `runner`（最小运行时，非 root）。

> **注意**：Dockerfile 防御性地把 `src/lib/db/schema.sql` 显式复制到运行时 `cwd` 对应位置（`<cwd>/src/lib/db/schema.sql`）——Next 的 nft 通常已追踪 `readFileSync` 读取的它进 standalone，但不对其做跨版本假设；并用 deps 阶段完整编译的 better-sqlite3 覆盖 standalone 追踪结果，确保原生绑定 `build/Release/better_sqlite3.node` 存在。

---

## 6. Kubernetes 部署

```bash
# 1) 准备 Secret：复制示例并填真实值（secret.yaml 已在 .gitignore 中，勿提交）
cp deploy/secret.example.yaml deploy/secret.yaml
$EDITOR deploy/secret.yaml

# 2) 按需修改 configmap.yaml 中的 CONSOLE_URL / PROMETHEUS_URL / 时区等
$EDITOR deploy/configmap.yaml

# 3) 修改 deployment.yaml 中的 image 为你的镜像地址

# 4) 应用清单（PVC + ConfigMap + Secret + Deployment + Service）
kubectl apply -f deploy/pvc.yaml
kubectl apply -f deploy/configmap.yaml
kubectl apply -f deploy/secret.yaml
kubectl apply -f deploy/deployment.yaml
kubectl apply -f deploy/service.yaml

# 5) 校验
kubectl get pods -l app=higress-consumer-portal
kubectl logs -l app=higress-consumer-portal | grep reaper   # 应见 "[reaper] started, interval=5min"
```

- Deployment `replicas: 1` + `strategy: Recreate`（ReadWriteOnce PVC 同一时刻只能被一个 Pod 挂载，滚动更新会因卷独占而死锁）。
- Service 为 ClusterIP:80 → 容器 3000。对外发布请自行叠加 Ingress / Higress 路由（含 TLS 与访问控制）。
- 就绪探针打 `/api/models?enabled=1`（验证 config 已加载、SQLite 可打开）；存活探针打 `/`。

---

## 7. 运维注意

- **单副本硬约束**：切勿把 `replicas` 调大。Reaper 内嵌进程依赖 in-flight 锁防重入，多副本会重复删除网关凭证。
- **管理端登录限流（强制）**：`/api/admin/login` 自身不做限流；生产**必须**在 Ingress / Higress 层叠加 TLS、访问控制（IP 白名单/内网）与登录限流，否则管理员账密可被在线爆破。
- **`valid_from` 仅作登记**：到期自动失效只依据 `valid_to`（换算为到期日 23:59:59 时区时刻）；`valid_from` 不触发「到点才生效」的延迟激活，填过去日期也不会推迟签发。
- **Key 交付**：管理员审批通过后，明文 APIKEY 仅在弹层显示一次，由管理员线下转交申请人；申请人门户只能看到掩码与状态。
- **到期自动失效**：服务启动时 `instrumentation.register()` 拉起 Reaper，每 `EXPIRY_SCAN_INTERVAL_MIN` 分钟扫描一次，对到期的短期 consumer 调 Console 删除并置 `expired`。长期 consumer（`expires_at=NULL`）永不命中，仅管理员可手动吊销。
- **schema 迁移**：`openDb` 每次启动执行幂等迁移（`CREATE TABLE IF NOT EXISTS`），无需额外迁移步骤。
- **用量统计**：实时查 Prometheus，不落库。月维度支持滚动 30 天与自然月分组两种视图；自然月归属按桶起点回标，避免整桶错位。
- **数据备份**：SQLite 位于 PVC，按集群常规 PVC/快照策略备份即可。

---

## 8. API 概览

**申请人（免登）**
- `POST /api/applications` — 提交申请，返回 `{applyCode}`
- `GET /api/applications/status?code=` — 凭申请码查状态（**不含明文 Key**）
- `POST /api/applications/cancel` — 凭申请码 `{code}` 撤回**待审批**申请（仅 pending 可撤；未找到 404、非 pending 409）
- `GET /api/models?enabled=1` — 公开只读模型目录（仅 `model_key`/`display_name`），供申请表单多选

**管理员（`Authorization: Bearer <JWT>`）**
- `POST /api/admin/login` — 登录，返回 `{token}`（唯一免守卫）
- `GET /api/admin/applications?status=pending` — 待审批队列
- `POST /api/admin/applications/[id]/approve` — 通过，返回 `{credential, consumerName}`（**明文仅此一次**）
- `POST /api/admin/applications/[id]/reject` — 驳回 `{reason}`
- `GET /api/admin/consumers` — 消费者列表（仅掩码）
- `POST /api/admin/consumers/[id]/revoke` — 失效
- `POST /api/admin/consumers/[id]/renew` — 续期 `{validTo}`
- `GET /api/admin/consumers/[id]/metrics` — 用量聚合 `{summary, byModel[, timeseries]}`
- `GET|POST /api/admin/models`、`PATCH /api/admin/models/[id]` — 模型目录读写
- `GET /api/admin/overview` — `{topN, byBusinessSystem, expiringSoon}`
