# Higress 系统级模型授权管理系统

轻量的「自助申请 + 管理员审批」系统，与生产环境的 **Higress AI 网关**联动：申请人在线填表 → 管理员审批 → 系统自动在 Higress 开通**系统级消费者身份**并按模型下发路由准入名单；支持长期/短期有效期，短期**到期自动回收**；并按**业务系统**统计 Token 用量、绘图。

本系统是**纯控制面服务，不在数据面**：大模型请求流量仍直连 Higress，不经过本系统。系统宕机不影响已发放 Key 的正常使用（仅影响新建/自动回收/查看用量）。

> **本次重构取代范围**：以「业务系统」为稳定资产主体，系统与消费者一对一、消费者与模型多对多、申请单与系统多对一。取代旧版的「一张申请发一个新消费者」「模型仅登记不绑定路由」「消费者级整体续期/吊销」等设计。旧设计文档见 `docs/superpowers/`（已标注为历史，被本方案取代）。

---

## 1. 架构

```
申请人(经统一应用网关登录)       管理员(账号密码登录:审批/系统管理/失效/用量)
        │                                │
        ▼                                ▼
   Next.js 全栈单应用（App Router，单副本）
   ├─ 前端页面（申请门户 / 管理端 / 系统列表与详情 / recharts 用量图表）
   ├─ API Route Handlers（薄适配层，共享 Zod schema 前后端一致校验）
   ├─ ApplicationService（审批事务：建档/新增/续期/撤销/停用/恢复 + 前后快照）
   ├─ RouteGrantService（统一授权同步：按最新期望态写 Higress 路由 authConfig 名单）
   ├─ MetricsService（日汇总影子校验的 live 对比口径：全体标量聚合，不做看板供数）
   ├─ UsageQueryService（看板用量读取：只读 SQLite 日汇总，回填期展示已归档部分数据）
   ├─ HigressConsoleClient（封装 /v1/consumers 与 /v1/ai/routes，Basic Auth）
   ├─ Reaper（node-cron，内嵌进程，扫到期权限→移除网关准入）
   ├─ ConsistencyScheduler（node-cron */10，DB 期望态 vs 路由 allow 名单对账→自愈补写/告警）
   ├─ UsageRollupScheduler（node-cron，T+1 用量日汇总落 SQLite：每日结算/近7日重算/缺口重试/首次回填+影子校验/手工重建）
   └─ instrumentation.register()（服务启动时拉起 Reaper、ConsistencyScheduler、UsageRollupScheduler（按 bootstrap 状态分流）与待办补偿）
        │ SQL                    │ HTTPS Basic Auth       │ HTTP
        ▼                        ▼                        ▼
   SQLite(PVC/WAL)         Higress Console           Prometheus
                           /v1/consumers + /v1/ai/routes ─▶ 数据面(Higress + ai-proxy/ai-statistics/key-auth)
```

### 领域模型

```
业务系统 ──1:1── 消费者 ──1:N── 当前模型权限 ──N:1── 模型目录
   │                              ▲
   └──1:N── 申请单 ──1:N── 申请明细 ┘ 记录变更来源及审批前后快照
```

- **系统**：稳定的业务资产与用量归属主体；状态为待确认 / 已启用 / 已停用。
- **消费者**：系统的稳定网关身份（不是一次申请的产物），系统级不可变名称 + 单 Key，创建一次后固定，不因申请、更名或同步重试而变化。
- **当前权限**：回答「系统现在是否可用某模型、何时到期」；每个「消费者×模型」只有一份当前权限，状态为有效 / 已撤销 / 已到期。
- **申请单及明细**：回答「谁申请、为何、谁批、改了什么」，含审批前后快照；不参与日常权限判断。
- **网关同步**：执行当前权限，不独立决定权限。

不另外维护「系统—模型」表：该关系通过系统唯一消费者推导，避免双重写入。

- **技术栈**：Node 20 / TypeScript / Next.js 14（App Router）/ SQLite（better-sqlite3，WAL）/ node-cron / jose（JWT）/ zod / recharts。
- **唯一事实源**：SQLite（有效期与权限状态以此为准，Higress 无原生 TTL）。
- **单副本**是硬约束：Reaper、ConsistencyScheduler 与 UsageRollupScheduler 均内嵌于该进程，多副本会重复扫描、重复回收网关准入、重复采集/重算用量日汇总（污染台账与状态行）。

---

## 2. 前置条件（务必先满足）

> ⚠️ **部署前必须人工验证清单**（对真实 Higress）——本系统对 Higress 的关键假设，代码契约据此校准。上线前请在目标实例逐条打勾，任一不符都会导致签发/回收/用量对齐失败：
> - [ ] **每模型独立 AI 路由 + 路由级 `authConfig` 允许名单**（见下 1）：授权=把系统消费者名写入该模型路由的 `allowedConsumers`，撤权=移出。
> - [ ] **空允许名单 = 默认拒绝**（见下 1）：`authConfig.enabled=true` 且 `allowedConsumers=[]` 时，任何身份调用该模型均被拒（HTTP 403）。
> - [ ] **Console REST 字段契约**（见下 2）：`/v1/consumers` 与 `/v1/ai/routes`。
> - [ ] **Console Basic Auth 已开启且管理员已初始化**（见下 2）：`curl -u "$CONSOLE_ADMIN_USER:$CONSOLE_ADMIN_PASSWORD" "$CONSOLE_URL/v1/ai/routes"` 返回 200 而非 401 `Login required.`。
> - [ ] **Prometheus `ai_consumer` 标签值 == 本系统 `consumer_name`**（见下 3）。
> - [ ] **外部消费者导入依赖 `/v1/consumers` 列表项含 `name` 字段**（见下 2）：`GET {CONSOLE_URL}/v1/consumers`（Basic Auth）返回的每个消费者条目须含非空字符串 `name`，作为可认领列表与导入后 `consumer_name`（== Prometheus `ai_consumer`）对齐的依据；缺失将导致外部用量无法归属。
> - [ ] **上游指标 retention 与 `METRICS_SOURCE_RETENTION_DAYS` 一致**（见下 4）：日汇总首次回填只能归档上游仍留存的历史，配置值应与实际 retention 相符（生产约 45 天），否则看板可回溯左端（available_from）与预期不符。
> - [ ] **启动日志见 `[usage-rollup] started`**：确认日汇总调度器已随 `instrumentation.register()` 拉起（与 `[reaper] started`、`[consistency] started` 并列）。
> - [ ] **看板仅读日汇总**：看板任何阶段都不回退实时 Prometheus；回填期图表只显示已归档日期，提示条标注 `backfilling`（回填中）或 `blocked`（受阻透出原因）。
> - [ ] **手工重建后单日失败不影响其余日**：限并发逐日采集失败隔离单日，`/admin/rollups` 任务看板 `succeeded/failed` 逐日记数可核。
> - [ ] **网关域名访问可达**：经统一应用网关以 `/<应用ID>/` 前缀访问可打开申请门户。
> - [ ] **`X-Employeenum` 注入验证**：经网关 CAS 登录后，后端收到的请求携带非空白 `X-Employeenum`（应用以该头作为用户工号）。
> - [ ] **伪造头被网关清除验证**：带伪造 `X-Employeenum` 请求经网关转发，后端收到的头为网关注入值（伪造被覆盖/清除）；无登录态请求不携带该头。
> - [ ] **探针路径**：`/<应用ID>/api/health` 返回 200（构建时 `BASE_PATH` 与网关前缀一致，Next basePath 同时作用于 API）。
> - [ ] **NetworkPolicy 禁止集群外直连**：绕过网关直连 Pod/Service 的请求被网络策略拒绝（无头请求在应用层一律 401，网络层应直接不可达；这是信任 `X-Employeenum` 头的前提安全边界）。
>
> **验证方法**：给某模型路由写入一个消费者名 → 用其 Key 请求该模型应放行、请求未授权模型应 403 → 从名单移除 → 再请求应 403。

1. **Higress 已启用 `ai-proxy` + `ai-statistics` + `key-auth`，且采用「每模型独立路由 + 路由级 `authConfig` 允许名单」模式**：
   - 授权即把系统消费者名加入目标模型路由 `authConfig.allowedConsumers`（落地为 `key-auth` 的 internal 允许名单）；撤权即移出。
   - **空名单默认拒绝**：`enabled=true` 且名单为空时该模型对所有人 403，杜绝「无授权记录=放行」的绕过。
   - 生产环境每模型精确路由、无通配兜底路由；本地 all-in-one 模板可能自动播种 `.*`/前缀兜底路由，会遮蔽精确路由，验收时需临时移除（属开发环境产物，不代表生产）。
2. **Higress Console REST API 可达**：`/v1/consumers`（增删查改）与 `/v1/ai/routes`（读写路由及其 `authConfig`），HTTP Basic Auth（管理员账号）。Console 的 Basic Auth **默认关闭**，须显式开启 `higress-console.admin.basic-auth.enabled=true`（all-in-one 容器即环境变量 `HIGRESS_CONSOLE_ADMIN_BASIC_AUTH_ENABLED=true`，本地联调栈已配置）；且管理员须已初始化（本地由 `make up` 调 `deploy/local/init-console-admin.sh` 按 `.env.local` 幂等创建；生产经 Console 首启向导创建）。验证：`curl -u "$CONSOLE_ADMIN_USER:$CONSOLE_ADMIN_PASSWORD" "$CONSOLE_URL/v1/ai/routes"` 返回 200——若返回 401 `Login required.`，即 Basic Auth 未开启或管理员未初始化/密码不符。若与实际 Console 版本不符，仅需改 `src/lib/higress/consoleClient.ts`。
3. **集群已有 Prometheus 在抓取 Higress 网关指标**。`ai-statistics` 依据网关注入的 `X-Mse-Consumer` 头产出带 `ai_consumer` 标签的指标，`ai_consumer` 值即本系统的 `consumer_name`，用于用量对齐。指标前缀 `route_upstream_model_consumer_metric_`（`input_token`/`output_token`/`llm_service_duration`/`llm_duration_count`/`llm_first_token_duration`）。
4. **Prometheus retention 与 `METRICS_SOURCE_RETENTION_DAYS`**：日汇总首次回填（bootstrap）只能归档上游仍留存的历史，故看板可回溯左端（available_from）受上游 retention 限制。`METRICS_SOURCE_RETENTION_DAYS` 应与上游实际 retention 一致（生产 Higress 当前约 45 天）；未配置时由启动探测（RetentionProbe）自动识别，探测失败回退该配置值。bootstrap 完成后月维度统计可展示超过 retention 的已归档历史——看板始终只读 SQLite 日汇总（左端以 available_from 为准，早于该日的数据已过保留期、不可恢复，看板会标注「可归档起始」而非误显示为「当期无用量」）。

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
| `EXPIRY_SCAN_INTERVAL_MIN` | 否 | `5` | Reaper 到期扫描间隔（分钟）。**必须是 [1,59] 的整数**，越界启动即 fail-fast（cron `*/N` 约束）。 |
| `TIMEZONE` | 否 | `Asia/Shanghai` | 短期有效期「到期日 23:59:59」按此时区换算为 UTC 存储 |
| `NOTIFY_WEBHOOK_URL` | 否 | 空 | 审批/到期通知 webhook（默认关，可选） |
| `PROM_TIMEOUT_MS` | 否 | `30000` | 对 Prometheus 的 HTTP 请求超时（毫秒）。**必须是正整数**，非法值启动即 fail-fast。作用于日汇总采集（逐日即时查询）与影子校验对比查询；看板读侧不触 Prometheus，无此依赖。 |
| `USAGE_ROLLUP_BACKFILL_DAYS` | 否 | `auto` | 用量日汇总首次回填范围。`auto`=回填上游当前可恢复的全部历史；正整数 `N`=只回填最近 N 个闭合日。**必须是 `auto` 或正整数**，非法值启动即 fail-fast。 |
| `METRICS_SOURCE_RETENTION_DAYS` | 否 | 空（探测优先） | 上游 Prometheus 指标保留期（天），用于计算可恢复边界（available_from）。未设时由启动探测（RetentionProbe）自动识别、探测失败回退此值；生产 ConfigMap 设 `45`。**设置时必须是正整数**，非法值启动即 fail-fast。探测与配置均缺失时无法确定保留期，bootstrap 将置 `blocked`（看板仍只读已归档部分数据并提示回填受阻，状态卡显示该错误），故生产务必显式配置。 |
| `AUTH_MODE` | 否 | `dev` | 用户身份模式：`gateway`=生产（信任网关注入的 `X-Employeenum` 头，无头请求一律 401）；`dev`=本地（返回 `DEV_USER_EMPNO` 模拟工号）。**必须为二者之一**，非法值启动即 fail-fast。 |
| `DEV_USER_EMPNO` | dev 必填 | — | 仅 `AUTH_MODE=dev` 生效：模拟登录工号；**生产禁止设置**。 |
| `BASE_PATH` | 否 | 空 | 统一应用网关前缀（`/{应用ID}`）：**构建期与运行期必须一致**（Next basePath 同时作用于页面与 API/探针路径）。不设=无前缀（本地开发）。 |

> 敏感项（Console 凭证、管理员账密、JWT 密钥）通过 K8s Secret 注入；非敏感项通过 ConfigMap。
>
> **登录体系**：用户经统一应用网关 CAS 登录，应用信任网关注入的 `X-Employeenum` 头作为工号（无应用级会话）；管理端仍为本地账号密码（JWT）不变。

---

## 4. 本地开发

```bash
# 一键：安装依赖 → 生成 .env.local（首次，模板副本）→ 拉起本地 Higress 联调栈（deploy/local）→ 后台启动 dev 服务
make up              # http://localhost:3000（申请门户）；/admin/login（管理端）
make logs            # 跟看 dev 服务与联调栈日志
make down            # 一键停止
```

首次 `make up` 生成的 `.env.local` 需按本地联调栈填写后再重启（`make down && make up`），关键项示例：

```bash
export SQLITE_PATH="./data/app.sqlite"
export CONSOLE_URL="http://localhost:8001"
export CONSOLE_ADMIN_USER="admin"
export CONSOLE_ADMIN_PASSWORD="change-me"      # make up 用它初始化本地 Console 管理员；Console 已初始化时须与其现有密码一致
export PROMETHEUS_URL="http://localhost:19090"
export ADMIN_USERNAME="admin"
export ADMIN_PASSWORD="admin123"
export JWT_SECRET="dev-secret-change-me"
```

不用联调栈时也可直接 `npm run dev` 前台运行（Ctrl-C 即停）。

- 申请门户：`/`（经统一应用网关登录后填表，申请人免填姓名/工号；看板**只看自己的**（自己提交的 ∪ 自己负责系统的）；**看不到明文 Key**）。归属系统仅可选**自己负责的系统**（新系统建档已收归管理端，申请门户不再随单建档），申请类型三选一（新增 / 续期 / 撤销），逐模型可设不同到期日（留空=长期）。
- 「我的系统」：`/my-systems`（登录用户查看自己负责的系统与消费者状态，按需揭示/复制自己系统的明文 Key，并按已授权模型生成 **CURL 验证示例**一键复制——网关地址由管理员在「模型目录」页配置，未配置时弹层留输入槽位由用户自行填写；替代管理员线下转交）。页面下方可**申请新建系统**（管理员在「系统申请」页审批，通过即建档）。
- 管理端：`/admin/login` 登录（JWT 存 localStorage）→
  - `/admin`：审批队列（展示「系统当前权限 → 本次变更」+ 新系统待确认提示）+ 同步异常卡（总览已迁至「数据看板」）。
  - `/admin/dashboard`：**数据看板**（导航位于系统管理与申请审批之间）——统计窗口支持预设（近 1/7/30/90/180/365 天）与**自定义 1–366 天**（锚定数据截止日）；全局总览（Token 与**调用量** TopN 消费者、按业务系统用量、即将到期）+ 单系统下钻（点击系统名或经系统选择器，URL `?system=<id>` 承载，展示该系统完整用量图表：趋势/自然月/按模型，趋势随窗口与粒度取数）；图表面板可**导出当前窗口+粒度的趋势 CSV**（UTF-8 BOM，Excel/WPS 直开）。
  - `/admin/rollups`：**重建记录**（导航位于数据看板与申请审批之间）——任务级执行历史看板：每次用量采集任务（首次回填 / 每日结算 / 缺口重试 / 手工重建）一行，含开始时间与耗时、触发者（`system` 或管理员用户名）、区间与天数、成功·失败·过期计数、终态徽章；支持类型/状态过滤与分页，行点击展开错误文案与当次异常日快照；有任务在跑时顶部显示进度横幅并每 5s 自动刷新。
  - `/admin/systems`：系统列表（状态过滤 + **新建系统** + **导入外部消费者**）；`/admin/systems/[id]`：系统详情（基本资料 + 网关身份/Key 按需揭示 + 当前模型权限含**管理员手动新增/改期**与逐模型撤销 + 申请历史含前后快照 + 同步异常 + 用量概览摘要（窗口可自定义，完整图表「查看完整看板」跳转数据看板）+ 停用/恢复）。
    - **外部消费者导入（只读外部接入）**：从 Higress 拉取尚未认领的现有消费者（`GET /api/admin/external-consumers`），管理员勾选并补系统编码/名称/负责人建档（`POST /api/admin/external-consumers/import`）。导入后该系统为**只读外部接入**：仅按业务系统归属展示用量，平台**不管理其模型权限、不生成/揭示 Key、不做到期回收**；列表与详情页均标记「外部」，详情页隐藏授权入口、网关身份卡仅显示消费者名与「凭证由外部持有，平台不管理」提示。停用/恢复**仅影响本平台展示，不改动网关侧消费者**。外部系统**永久只读**，不可升级为平台纳管系统。
  - `/admin/models`：模型目录（每模型绑定唯一路由）。
  - `/admin/consumers`、`/admin/consumers/[id]`：**已重定向**到所属系统详情（消费者不再独立管理）。
- **APIKEY 交付**：审批响应**不返回明文 Key**；系统负责人在「我的系统」页自助按需揭示（`GET /api/me/consumers/[id]/credential`，仅限自己负责的系统），管理员在系统详情页亦可揭示（走受保护接口 `GET /api/admin/consumers/[id]/credential`）。数据库仅存掩码。

### 测试

```bash
npm test              # vitest run（全量单测 + 冒烟）
npx tsc --noEmit      # 类型检查
make ci               # 以上两项一键执行（合并前门禁）
npm run build         # Next 生产构建（页面静态、API 路由 force-dynamic）
```

---

## 5. 构建镜像

```bash
# 一键离线交付包：质量门禁 → 构建生产镜像 → 组装离线包 + SHA256 自检 → dist/higress-consumer-portal-<版本>-offline.tar.gz
# 部署到统一应用网关时须带 BASE_PATH=/<应用ID>（构建期烘进镜像，运行期不可改）
make offline

# 仅构建镜像（不打包）
docker build -t <your-registry>/higress-consumer-portal:<tag> .
docker push <your-registry>/higress-consumer-portal:<tag>
```

多阶段构建（`node:20-alpine`）：`deps`（编译 better-sqlite3 原生模块）→ `builder`（`next build` 产出 `.next/standalone`）→ `runner`（最小运行时，非 root）。

> **注意**：Dockerfile 防御性地把 `src/lib/db/schema.sql` 显式复制到运行时 `cwd` 对应位置（`<cwd>/src/lib/db/schema.sql`）——`openDb` 通过 `readFileSync` 读取它，按 `process.cwd()` 探测而非 `import.meta.url`（避免 Next webpack 打包注入独立 URL 类导致校验失败）。并用 deps 阶段完整编译的 better-sqlite3 覆盖 standalone 追踪结果，确保原生绑定存在。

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
kubectl logs -l app=higress-consumer-portal | grep reaper        # 应见 "[reaper] started"
kubectl logs -l app=higress-consumer-portal | grep consistency   # 应见 "[consistency] started"
kubectl logs -l app=higress-consumer-portal | grep usage-rollup  # 应见 "[usage-rollup] started"
```

- Deployment `replicas: 1` + `strategy: Recreate`（ReadWriteOnce PVC 同一时刻只能被一个 Pod 挂载，滚动更新会因卷独占而死锁）。
- Service 为 ClusterIP:80 → 容器 3000。对外发布请自行叠加 Ingress / Higress 路由（含 TLS 与访问控制）。
- 就绪/存活探针均打 `/<应用ID>/api/health`（免鉴权健康端点：验证 config 已加载、SQLite 可打开；basePath 部署下首页 `/` 会 404，不能作存活依据，见 deployment.yaml 注释）。

---

## 7. 运维注意

- **单副本硬约束**：切勿把 `replicas` 调大。Reaper、ConsistencyScheduler 与 UsageRollupScheduler 均为内嵌进程（各自依赖 in-flight 锁防重入），多副本会重复回收网关准入、重复对账补写、重复采集/重算日汇总（污染台账与状态行）。
- **管理端登录限流（强制）**：`/api/admin/login` 自身不做限流；生产**必须**在 Ingress / Higress 层叠加 TLS、访问控制（IP 白名单/内网）与登录限流，否则管理员账密可被在线爆破。
- **有效期只依据 `expires_at`**：长期权限 `expires_at=NULL` 永不命中回收；短期权限按 `TIMEZONE` 换算到期日 23:59:59 时刻。无「预约生效」，审批通过即开通。
- **Key 交付**：明文 APIKEY 仅按需揭示：系统负责人经「我的系统」页（`/api/me/consumers/[id]/credential`，限自己负责的系统）或管理员经受保护接口（系统详情页）查看；看板只展示审批状态，不含密钥。Key 在首次审批事务中只生成一次，超时/重启/重试复用同一身份与 Key，不因同步重试重签。
- **用户登录与访问控制**：用户经统一应用网关 CAS 登录，应用信任网关注入的 `X-Employeenum` 头（100% 可信：伪造头被网关强制清除）；无头请求=绕过网关直连，一律 401。**必须配置 NetworkPolicy 禁止集群外直连 Pod**，否则信任前提被破坏。看板只展示自己提交的与自己所负责系统的申请（且不含姓名，全链路仅工号）；申请只能为自己负责的系统提交（服务端校验）。管理端仍为本地账号密码，登录限流见上条。
- **到期自动回收**：服务启动时 `instrumentation.register()` 拉起 Reaper，每 `EXPIRY_SCAN_INTERVAL_MIN` 分钟扫描到期权限，从对应模型路由名单移除并置 `expired`；**不删除系统消费者身份**。回收为最终一致（受扫描间隔与网关配置传播延迟影响），回收失败会展示并告警，本期不承诺秒级或控制面宕机时强制 TTL。
- **一致性巡检**：`ConsistencyScheduler` 每 10 分钟以 DB 中有效授权为期望态，比对各受管模型路由（**含当前授权数为零的路由**）的 `authConfig` 名单：本地有而网关无→自动补写（自愈，失败降级告警）；网关有而本地无的**未知身份仅告警不删除**（不按名称前缀批量删，可能是运维手工添加）。**已认领的外部接入消费者**虽已在本地 `consumers` 表（故属「已知身份」），但因其只读、由 Higress 侧管理，巡检**绝不将其从路由名单移除**（否则共享路由上的外部业务流量会被每 10 分钟切断）。结果落 `audit_logs` `action='consistency_check'`，有漂移时日志级别 `warn`。
- **审批与同步解耦**：审批结果、权限更新、待办标记、审计在同一 SQLite 事务提交，网络请求不在事务内。批准后触发统一同步服务；同步开通失败不退回待审批、不删已批记录，界面提供重试入口（`/api/admin/grants/retry`）。
- **schema 版本守卫**：`openDb` 读 `PRAGMA user_version`（当前要求 `REQUIRED_SCHEMA_VERSION=7`）。全新库→执行 `schema.sql` 建表并写 `user_version=7`；旧库按链路逐版自动迁移（均幂等、数据与主键保留、无需换库）：v1→v2 加 `origin` 列 → v3 加日汇总三表 → v4 加任务历史表 → v5 存量日汇总取整 → v6 新增 `system_owners` 多负责人表（从 `business_systems.owner_empno` 首工号回填）→ **v7 重建 `model_catalog`**（`route_name` 由列级 UNIQUE 改为仅约束启用模型的部分唯一索引，解决「禁用写错 model_key 的条目后新建条目无法绑定同一路由」）并新增 `system_requests`、`app_settings` 两表。其余版本不匹配（含更早的 v0 旧结构、未来版本 >7）→**抛「schema 版本不兼容」，不自动清空或破坏性升级**。
- **用量统计（T+1 日汇总）**：用量按 **T+1 日汇总落 SQLite**（`daily_usage_rollups`），看板只读日汇总；Prometheus 降为**采集源**。`UsageRollupScheduler`（node-cron，内嵌单副本进程）每日结算前一闭合日、近 7 日重算吸收迟到数据、缺口重试；首次启动 **bootstrap** 回填上游可恢复的全部历史（受 retention 限制），经**影子校验**（与实时 Prometheus 对比、容差内）通过后才置 `complete` 并切换看板读源；校验未通过则 `blocked`、看板回退实时数据并告警，绝不静默切换。**retention 兼容**：可回溯左端（available_from）受上游保留期限制，早于该日的数据已过保留期、不可恢复（看板标注「可归档起始」，不会把不可恢复误显示为「当期无用量」）。**手工重建**：管理端「统计数据状态」卡（`/admin/dashboard` 底部）展示 bootstrap 进度/数据截至/可归档起始/来源保留期/最后错误，并支持手工重建**近 N 天**（预设 5/15/30 + 自定义天数，前端按状态带回的 `rebuild_to` 锚点换算为截止昨日的 from/to 区间；服务端校验结束日不晚于昨日、跨度 ≤366 天），重建成功后重新影子校验、通过则恢复自动读日汇总（含 blocked→complete 恢复）。**若某采集失败日已滑出上游保留期**（早于可恢复边界，bootstrap 与每日结算均以该边界为下界、不再重采），台账级门控会持续压住 `blocked`；此时对该日发起手工重建，`collectRange` 会将其标记为 `source_unavailable`（不再计为失败），门控随即放行。**任务级执行历史**：每次采集任务（bootstrap/scheduled/retry/manual）另落一行 `usage_rollup_jobs`（起止时间、触发者 actor、区间、天数、成功/失败/过期计数、终态、错误文案、当次异常日快照），仅供管理端 `/admin/rollups` 展示与排查，**不参与权限与读源判定**（有效期与状态仍以 `usage_rollup_state`/台账为唯一事实源）；写入为 best-effort（落库失败仅 `console.error`，不影响采集与结算）；进程重启遗留的 running 行由调度器启动时自愈标记为失败。除 Token 外同时统计**调用量（请求数）**：趋势、按模型与全局 TopN。粒度为日/周/月（**已移除小时粒度**）；月维度按自然月分组、归属按桶起点回标。不做申请单级归因，避免多张申请重复计算同一份用量。
- **系统建档与手动授权**：新系统建档已收归管理端（`POST /api/admin/systems`，支持多负责人工号数组），申请门户只能基于**自己负责的系统**提交、不再随单建档。管理员可在系统详情页手动**新增/改期/撤销**模型权限，每次变更同样生成 `admin` 发起的申请单 + 前后快照留痕，并在首次授权时懒开通该系统唯一消费者与 Key。管理员改期不受「不得缩短」限制（可缩短、可转长期），但仍拒绝**已过期**的到期日。
- **数据备份**：SQLite 位于 PVC，按集群常规 PVC/快照策略备份即可。

---

## 8. API 概览

**用户面（统一应用网关注入 `X-Employeenum`，无头→401；工号由服务端从可信头注入，身份字段不随单提交）**
- `GET /api/me` — 当前登录用户 `{empno}`。
- `GET /api/me/systems` — 自己负责的系统 + 各自 consumer 摘要（掩码，无明文）+ `model_keys`（当前有效权限的模型名，供 CURL 示例选择）。
- `GET /api/me/gateway` — 管理端配置的 Higress 网关地址 `{gateway_url|null}`（未配置为 null）。
- `POST /api/me/system-requests` — 提交新建系统申请 `{system_code, name, owner_empnos: string[], reason?}` → 201 `{id}`；编码已存在或同编码已有待审批申请→400。审批通过前不建档。
- `GET /api/me/system-requests` — 本人提交的系统申请列表 `{requests}`（含状态、驳回原因、通过后的 `system_id`）。
- `GET /api/me/consumers/[id]/credential` — 负责人按需揭示自己系统的明文 Key：id 非法→400、不存在→404、非负责人→403、成功 200 `{consumer_name, credential|null}` 并审计 `reveal_credential`。
- `POST /api/applications` — 提交申请（仅限自己负责的系统，服务端校验），返回 `{id, systemId, systemStatus}`（**不含 Key**）。body 经共享 `submitApplicationSchema` 校验：归属系统 `system_id` **必填**（正整数；不再接受 `new_system`，建档收归管理端）、`request_type`（add/renew/revoke）、逐模型 `items[{model_id, requested_expires_at|null}]`。
- `GET /api/applications?status=&page=&pageSize=` — 「我的」看板（自己提交的 ∪ 自己负责系统的；不含姓名，仅工号；剔除密钥与内部快照）。
- `GET /api/systems` — 系统选择器（只列自己负责的，排除已停用与外部）。
- `GET /api/models?enabled=1` — 只读模型目录（`id`/`model_key`/`display_name`），供申请表单多选。
- `GET /api/health` — 免鉴权健康探针 `{status:'ok'}`（config 加载失败/SQLite 不可用→503）。

**管理员（`Authorization: Bearer <JWT>`）**
- `POST /api/admin/login` — 登录，返回 `{token}`（唯一免守卫）。
- `GET /api/admin/applications?status=pending` — 待审批队列（内嵌 system_status/items/current_grants 供预览）。
- `POST /api/admin/applications/[id]/approve` — 通过，返回 `{applicationId, systemId, consumerName, firstActivated, syncPending}`（**不含 credential**）；非 pending 或明细与当前权限冲突→409。
- `POST /api/admin/applications/[id]/reject` — 驳回 `{reason}`；非 pending→409。
- `GET /api/admin/systems?status=` — 系统列表。
- `POST /api/admin/systems` — 管理端建档 `{system_code, name, owner_empnos: string[]}`（多负责人工号数组）→ 201 `{id}`；字段非法或编码重复→400。新系统建档即为 `active`（申请门户不再随单建档）。
- `PATCH /api/admin/systems/[id]` — 维护系统档案 `{name?, owner_empnos?}`（负责人整体替换）→ 200；不存在→404、字段非法→400。
- `GET /api/admin/systems/[id]` — 系统详情（system + consumer 掩码不含明文 + grants 含 model_key/route_name + applications 含 items 快照）。
- `POST /api/admin/systems/[id]/status` — `{action:'disable'|'restore', reason?}`；disable 缺原因→400、不存在→404、非法跃迁→409。停用撤销网关身份并清理受管路由准入（保留历史与本地身份）；恢复复用原身份与 Key、仅恢复仍有效权限。
- `POST /api/admin/systems/[id]/grants` — 管理员手动**新增/改期**单模型权限 `{model_id, requested_expires_at|null, reason?}` → 200 `{ok, applicationId, firstActivated}`；生成 `admin` 发起的申请单 + 前后快照，首次授权触发懒开通消费者/Key。业务规则冲突（系统停用、模型不存在、模型停用或未绑路由、到期日已过期）→409；`id`/`model_id` 非法→400；系统不存在→404。
- `GET /api/admin/external-consumers` — 列出 Higress 上尚未被本平台认领的消费者 `{consumers:[{name}]}`（供导入下拉）；仅透出 `name`，Console 异常→502。
- `POST /api/admin/external-consumers/import` — 认领建档外部消费者 `{consumer_name, system_code, name, owner_empnos: string[]}` → 201 `{id}`；消费者已接入/已由平台管理或系统编码重复→409、字段非法→400。建档为 `origin='external'`、`status='active'` 的**只读外部系统**（消费者无凭证、`desired=synced=0` 永不产生同步待办）。
- `GET /api/admin/consumers` — 消费者列表（仅掩码）。
- `GET /api/admin/consumers/[id]/credential` — 受保护取回明文 Key。
- `GET /api/admin/consumers/[id]/grants` — 该消费者当前模型权限列表（含 status/expires_at/sync_state）。
- `POST /api/admin/consumers/[id]/grants/[grantId]/revoke` — 管理员紧急撤销单模型权限 `{reason?}`，走同一授权变更服务生成撤销单+前后快照；无有效权限→409。
- `GET /api/admin/consumers/[id]/metrics?window=&granularity=` — 单系统用量视图 `{summary, byModel, timeseries, monthSeries, freshness}`（各序列含 Token 与调用量 `requests`；`freshness` 标注数据新鲜度与可归档起始）。`window` 默认 `30d`；`granularity` 仅 `day|week|month`（默认 day，**`hour` 返回 400**）；`start/end` 已废弃忽略。只读 SQLite 日汇总（回填期返回已归档部分数据，`freshness` 如实标注 `backfilling`/`blocked`）；参数非法→400、其余（SQLite 等）→500。
- `GET /api/admin/metrics/global?window=&granularity=` — 整体看板用量，契约与单系统一致（`{summary, byModel, timeseries, monthSeries, freshness}`、同 window/granularity/错误码口径）。
- `GET /api/admin/metrics/rollups/status` — 用量日汇总单行状态（看板「统计数据状态」卡数据源）：`bootstrap_status`（pending/running/blocked/complete）、数据截至/可归档起始、来源保留期+模式、回填配置、当前任务进度、最后成功/错误、校验详情、更新时间，另附 `rebuild_to`（tz 下昨日，管理卡「近 N 天」换算 from/to 的结束日锚点）。
- `POST /api/admin/metrics/rollups/rebuild` — 手工重建指定区间日汇总 `{from,to}`（`YYYY-MM-DD`）：受理→202（fire-and-forget，附当前状态行）、已有任务运行→409、日历日/跨度≤366/结束≤昨日(tz) 校验失败→400。重建成功后重新影子校验、通过则恢复自动读日汇总（含 blocked→complete 恢复）。
- `GET /api/admin/metrics/rollups/jobs?type=&status=&page=&pageSize=` — 任务级执行历史（`/admin/rollups` 看板数据源）：`{items,total,page,pageSize}`，`items` 为 `usage_rollup_jobs` 行原样返回（`detail` 是异常日快照的 JSON **字符串**，由前端展开时解析），按 `started_at DESC` 排序。`type` 仅 `bootstrap|scheduled|retry|manual`、`status` 仅 `running|success|partial|failed`（缺省=不过滤；非白名单值含空串→400）；`page`/`pageSize` 须为 ≥1 整数（默认 1/20，`pageSize` 上限 100 并回传生效值，非法→400）。
- `GET /api/admin/grants/failed` — 待补偿/失败的同步项（含 consumer_name/model_key/route_name/system）。
- `POST /api/admin/grants/retry` — 触发统一同步服务处理全部待办，返回 SyncResult。
- `GET|POST /api/admin/models`、`PATCH /api/admin/models/[id]` — 模型目录读写。路由唯一性只约束**启用中**的模型：与另一启用模型撞路由→400（可读错误）；已禁用模型占用的路由可直接复用。
- `GET|PUT /api/admin/settings` — 平台设置读写 `{gateway_url|null}`（用户端 CURL 示例使用的网关地址；PUT 传 null/空串=清除；非法 URL→400）。
- `GET /api/admin/system-requests?status=` — 新建系统申请列表（审批队列，`status` 可选 pending|approved|rejected）。
- `POST /api/admin/system-requests/[id]/approve` — 审批通过并建档（`active`、负责人为申请填写的工号）→ 200 `{ok, systemId}`；非 pending 或编码已被占用→409、不存在→404。
- `POST /api/admin/system-requests/[id]/reject` — 驳回 `{reason}`（必填）→ 200；非 pending→409、缺原因→400、不存在→404。
- `GET /api/admin/routes` — 代理 Console 列出全部 AI 路由（供模型目录绑定 `route_name` 下拉）；网关异常→502。
- `GET /api/admin/overview` — `{topN, topNByRequests, byBusinessSystem, expiringSoon}`（`topN`=Token 用量、`topNByRequests`=调用量，均按消费者排名；其余按系统聚合）。
