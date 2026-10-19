# Higress 消费者自助管理系统 — 设计文档

> ⚠️ **历史文档，已被取代（2026-10-14）**：本文描述的是重构前的「一单一消费者 / 模型仅登记不绑定路由 / 消费者级整体续期与吊销 / key-auth 实例级 global_auth 无 allow 名单」设计。现行设计改为**系统级稳定身份**（系统与消费者一对一、消费者与模型多对多、申请单与系统多对一）、**每模型独立路由 + 路由级 `authConfig` 允许名单**、**单模型续期统一走申请审批**、**按系统 ID 聚合用量**。以现行 `README.md` 与《系统、消费者与模型授权重构方案》为准，本文仅留档，不再维护。

- 日期：2026-10-10
- 状态：~~设计已确认，待编写实施计划~~ 已被 2026-10-14 重构方案取代（见上方横幅）
- 方案：A（直连 Higress Console API 管理 consumer + 定时清理过期）

## 1. 背景与目标

生产环境使用 Higress 作为大模型 AI 网关。当前"别人申请大模型服务消费者"的流程是：管理员手动在 Higress 上注册 consumer、把 APIKEY 发给申请人。存在两个痛点：

1. 缺乏合理管控（谁申请的、用途、有效期、用量都无记录）。
2. 短期消费者到期需要手动失效，易遗漏。

**目标**：建一个轻量的自助申请 + 管理员审批系统，与 Higress 联动：

- 申请人自助填表申请 → 管理员审批 → 系统自动在 Higress 注册 consumer 并生成 APIKEY。
- 支持长期 / 短期（时间区间）两种有效期，短期到期**自动失效**。
- 按消费者统计 Token 用量并绘图（复用 Higress 现成可观测能力）。

**非目标（YAGNI，本次不做）**：Token 配额上限、速率限流、模型访问强制鉴权、指标长期留档。这些将来可基于 Higress 现有插件（`ai-quota`/`ai-token-ratelimit`）随时挂载，本系统架构无需改动。

## 2. 关键前提（已核实）

- 部署形态：Kubernetes + Higress Console。
- Higress Console 提供 REST API：`/v1/consumers`（增删查改消费者），HTTP Basic Auth（管理员账号）。
- key-auth 采用**实例级 `global_auth: true`、AI 路由无 `allow` 名单**的模式（模式 A）：
  - 建 consumer = 该 credential 立即可访问 AI 路由；删 consumer = credential 立即失效（请求返回 `401 Invalid API key`）。
  - 因此注册/失效**只需管 consumer 本身，无需管理路由授权名单**。
- key-auth 认证通过后，网关覆盖写入请求头 `X-Mse-Consumer=<consumer名>`；`ai-statistics` 据此产出带 `ai_consumer` 标签的 Prometheus 指标，`ai_consumer` 值即本系统的 `consumer_name`，可用于用量对齐。
- 集群已有 Prometheus 在抓取 Higress 网关指标。

## 3. 系统架构与组件

本系统是**纯控制面服务，不在数据面**。大模型请求流量仍直连 Higress，不经过本系统。系统宕机不影响线上已发放 Key 的正常使用（仅影响新建/自动失效/查看）。

```
申请人(免登:填表/查状态)      管理员(账号密码登录:审批/总览/失效)
        │                              │
        ▼                              ▼
  前端 Next.js (SSR) —— 申请门户 / 管理端
        │ REST(JSON)
        ▼
  后端 API (Node/TS)
   ├─ ApplicationController  申请/审批/查询
   ├─ ConsumerService        生成 name+credential、编排建/删
   ├─ HigressConsoleClient   封装 /v1/consumers (Basic Auth)
   ├─ MetricsService         封装 Prometheus 查询 + 聚合
   ├─ AuditLogger            所有写操作留痕
   └─ Reaper (node-cron)     内嵌后端进程、单副本，扫过期→删除
        │ SQL                     │ HTTPS Basic Auth      │ HTTP
        ▼                         ▼                        ▼
     SQLite(PVC/WAL)        Higress Console          Prometheus
                            /v1/consumers ─▶ 数据面(Higress + ai-proxy/ai-statistics/key-auth)
```

| 组件 | 职责 | 依赖 |
|---|---|---|
| 前端门户 | 申请人免登填表 + 凭申请编号查状态；管理员审批队列、消费者总览、用量图表、手动失效/续期 | 后端 API |
| 后端 API | 唯一业务入口，编排全流程，所有状态写库 | SQLite、Console、Prometheus |
| HigressConsoleClient | 薄封装层，隔离 Console 鉴权/接口细节，仅做 consumer 的 create/get/list/delete | Console REST + 管理员凭证(Secret) |
| ConsumerService | 生成 `consumer_name`/`credential`，编排建/删/续期，处理幂等与失败重试 | HigressConsoleClient、DB |
| MetricsService | 按 `consumer_name` 查 Prometheus、聚合出趋势/按模型/Top N | Prometheus |
| Reaper | 定时扫描过期短期 consumer → 调 Console 删除 → 改状态 + 审计 | ConsumerService |
| SQLite | 申请、消费者、模型目录、审计的**唯一事实源**（有效期以此为准，Higress 无原生 TTL） | PVC(ReadWriteOnce) + WAL |

**部署形态（K8s）**：前端 + 后端合并为 1 个 Next.js 全栈 Deployment（单副本）；Reaper 内嵌该进程（node-cron）；SQLite 挂 ReadWriteOnce PVC；Console 地址/管理员账号、Prometheus 地址通过 Secret/ConfigMap 注入环境变量。

## 4. 数据模型（SQLite）

时间字段统一以 **UTC ISO8601** 存储与比较。

### 4.1 `applications` — 申请单

| 字段 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | 自增 |
| apply_code | TEXT UNIQUE | 对外申请编号，不可预测的 8 位短码（防遍历），申请人凭此免登查状态 |
| applicant_name | TEXT | 申请人名称 |
| applicant_empno | TEXT | 申请人工号 |
| business_system | TEXT | 业务系统名称 |
| scenario | TEXT | 业务场景简述 |
| models | TEXT(JSON) | 申请的模型型号数组，如 `["qwen-turbo","qwen-max"]`，取自 model_catalog（**仅登记，不做强制鉴权**） |
| remark | TEXT | 备注 |
| validity_type | TEXT | `long`(长期有效) / `short`(短期) |
| valid_from | TEXT | 短期生效起（长期可空） |
| valid_to | TEXT | 短期到期止（**长期为 NULL**）；按日期选择时取当天 23:59:59（时区默认 Asia/Shanghai，可配）转 UTC |
| status | TEXT | `pending`/`approved`/`rejected`/`cancelled` |
| created_at | TEXT | 提交时间 |
| decided_at | TEXT | 审批时间 |
| decided_by | TEXT | 审批人 |
| reject_reason | TEXT | 驳回原因（可空） |

### 4.2 `consumers` — 发放记录（有效期事实源）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | |
| application_id | INTEGER FK UNIQUE | 与申请 1:1 |
| consumer_name | TEXT UNIQUE | 推给 Higress 的 consumer 名，`agent-<slug>-<短id>`，由 application_id 确定性派生 |
| credential_mask | TEXT | 仅存后 4 位掩码（如 `sk-****abcd`）；**明文任何地方都不落库** |
| validity_type | TEXT | `long`/`short`（从申请带入） |
| status | TEXT | `active`/`expired`/`revoked` |
| issued_at | TEXT | 建 consumer 成功时间 |
| expires_at | TEXT | 到期时间；**长期为 NULL** → Reaper 跳过 |
| revoked_at | TEXT | 失效/撤销时间 |
| higress_synced | INTEGER(bool) | 是否已成功同步到 Console（失败重试用） |

### 4.3 `model_catalog` — 模型型号（后管可配置）

| 字段 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | |
| model_key | TEXT UNIQUE | 实际型号标识，须与 Higress/ai-statistics 的 `ai_model` 一致，用于统计对齐 |
| display_name | TEXT | 展示名 |
| enabled | INTEGER(bool) | 是否在申请表单可选 |
| sort_order | INTEGER | 排序 |
| created_at / updated_at | TEXT | |

申请表单的"模型型号"多选下拉 = 此表 `enabled=1` 项。管理员可在后管增删改。

### 4.4 `audit_logs` — 审计

| 字段 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | |
| actor | TEXT | 操作人（apply_code/管理员/`system-reaper`） |
| action | TEXT | `submit`/`approve`/`reject`/`cancel`/`issue`/`renew`/`revoke`/`expire`/`sync_failed`/`model_catalog_change` |
| target_type | TEXT | `application`/`consumer`/`model_catalog` |
| target_id | INTEGER | 关联 id |
| detail | TEXT(JSON) | 附加上下文 |
| created_at | TEXT | 时间 |

**设计取舍**：`applications.models` 用 JSON 数组而非关联表（读多写少、无需复杂 join）；将来若需"按模型统计申请数"再抽关联表。

## 5. 身份认证与 Key 交付

- **管理员**：账号密码（存 K8s Secret）+ JWT 会话。仅管理员可见明文 APIKEY。
- **申请人**：**免登**。只能提交申请表单，并凭 `apply_code` 查询状态（pending/approved/rejected/expired）。**申请人门户看不到 APIKEY**，从根本上消除 Key 泄露面。
- **Key 交付方式（a）管理员转交**：明文 credential 仅在管理员审批通过的成功页**一次性显示**，由管理员复制/截图线下转交申请人。系统 DB 全程只存掩码，明文不落库；丢失只能重新签发。

## 6. 到期失效机制

### 6.1 失效动作：删除 consumer（推荐并已选定）

采用 `DELETE /v1/consumers/{name}` 彻底删除，而非"改无效 credential"。理由：Higress 无残留、不累积僵尸 consumer；历史/审计以本系统 SQLite 为准；幂等易实现。

> 删除 consumer **不影响已采集的 Token 统计**：Prometheus 中历史指标已落库，删除仅停止产生新数据，历史用量在 Prometheus 保留期内仍可查。

### 6.2 续期 / 重发语义

- **到期前续期**：管理员延长 `valid_to` → 仅更新 `consumers.expires_at`，**不调 Console**（consumer 持续存活，Reaper 不再命中）。
- **已过期后重新申请**：视为重新签发 → 走审批 → 新建 consumer（可复用同名，因已删除）。
- **长期有效**：`validity_type=long`、`expires_at=NULL`，Reaper 永不命中，仅管理员可手动 `revoke`。

### 6.3 Reaper 运行细节（内嵌 + 单副本）

- node-cron，随后端进程启动；默认每 **5 分钟**扫一次（`EXPIRY_SCAN_INTERVAL_MIN` 可配）。
- 扫描 SQL：
  ```sql
  SELECT * FROM consumers
  WHERE status='active' AND validity_type='short'
    AND expires_at IS NOT NULL AND expires_at <= :nowUtc
  ```
- 逐条处理，调 `DELETE`：
  - 成功 → `status=expired`、`revoked_at=now`、审计 `action=expire, actor=system-reaper`；
  - 失败（Console 不可达）→ **保持 `active`**、审计 `sync_failed`，下一轮重试（幂等）；
  - 返回 404（Higress 已无此 consumer）→ 视为成功，置 `expired`。
- **并发保护**：进程内 in-flight 锁，上一轮未结束不重复触发（单副本天然无跨实例竞争）。
- **手动失效**：管理端 `revoke` 复用同一 DELETE 代码路径，`actor=管理员`、`status=revoked`。

## 7. 审批流程

### 7.1 状态机

```
申请: pending ──approve(建consumer成功)──▶ approved/已发放
        │            └──(建consumer失败)──▶ 保持 pending，可重试
        ├──reject──▶ rejected
        └──cancel(申请人撤回，仅 pending)──▶ cancelled
```

### 7.2 主流程

1. **提交**：申请人填表 → 落 `applications(status=pending)` + 生成 `apply_code` + 审计 `submit` →（可选）通知管理员。
2. **审批队列**：管理端列出 `pending`，查看完整详情 + 该业务系统历史申请。
3. **通过（同步事务）**：
   - a. 由 `application_id` 确定性派生 `consumer_name`（重试复用同名，天然幂等）；
   - b. 随机生成 `credential`（`sk-` + 32 位）；
   - c. 调 Console `POST /v1/consumers {name, credential}`；
   - d. 成功 → 写 `consumers(active, expires_at)` + `applications(approved, decided_by, decided_at)` + 审计 `approve`/`issue` → 一次性返回明文 Key；
   - e. 失败 → 不改申请状态，返回错误 + 审计 `sync_failed`，管理员点"重试"（确定性名字不会建重）。
4. **驳回**：填 `reject_reason` → `applications(rejected)` + 审计 `reject`。
5. **撤回**：申请人仅 `pending` 可撤 → `cancelled`。

### 7.3 幂等/防重

- `consumer_name` 由 `application_id` 确定性派生 + DB UNIQUE 约束 → 双击/重试不产生重复 consumer。
- 审批动作前校验 `applications.status==pending`，非 pending 直接拒绝。

### 7.4 通知（可选，默认关）

- 起步：管理端"待审批"红点计数，不接外部通知。
- 可选开关：企业微信/钉钉/邮件 webhook，在 `submit`（提醒管理员）与 `approve/reject`（告知结果）时推送。配置项，默认关闭。

## 8. Token 用量统计

### 8.1 数据来源（零自研埋点）

复用 `ai-statistics` 插件产出的 Prometheus counter，按 `ai_consumer="<consumer_name>"` 过滤，join 到申请单/业务系统/申请人。

前置条件（基础设施侧一次性配置，非本系统代码）：AI 路由启用 `ai-proxy` + `ai-statistics`；Prometheus 抓取网关指标（已具备）；本系统配 `PROMETHEUS_URL`。

### 8.2 查询方式

`MetricsService` + `PrometheusClient` 调用：
- `GET /api/v1/query` —— 即时值 / 区间增量；
- `GET /api/v1/query_range` —— 时间序列（画图）。

指标自带 label 维度：`ai_consumer`(=consumer_name)、`ai_model`(模型)、`ai_route`(路由)、`ai_cluster`(上游服务)。**时间粒度（时/天/周/月）不是指标维度**，而是通过 `increase(...[窗口])`（区间增量）或 `query_range(step=...)`（趋势）在查询时算出，改窗口参数即可，开发成本≈0。

counter 为累计值，**区间用量一律用 `increase(...[range])`**；按维度拆分用 `sum by (ai_model)` / `sum by (ai_route)`。

| 用途 | 指标 | 示例 |
|---|---|---|
| 输入 Token | `route_upstream_model_consumer_metric_input_token` | `sum(increase(..._input_token{ai_consumer="agent-x"}[30d]))` |
| 输出 Token | `route_upstream_model_consumer_metric_output_token` | `sum by (ai_model)(increase(..._output_token{ai_consumer="agent-x"}[7d]))` |
| 调用次数 | `route_upstream_model_consumer_metric_llm_duration_count` | `sum(increase(..._llm_duration_count{ai_consumer="agent-x"}[1d]))` |
| 服务总时长 | `route_upstream_model_consumer_metric_llm_service_duration` | 平均 = service_duration / duration_count |
| 首 Token 延时 | `route_upstream_model_consumer_metric_llm_first_token_duration` | 平均 = first_token_duration / stream_duration_count |

### 8.3 时间粒度与月维度（retention 百多天，均支持）

- **粒度切换**：小时 / 天 / 周 / 月，均由 `increase` 窗口 + `query_range` step 实现。
- **月维度两种语义（都支持）**：
  - **滚动 30 天**：`increase(指标{ai_consumer="x"}[30d])`，直接查。
  - **自然月分组**（本月至今 / 按月汇总）：`query_range` 按天取 `increase(...[1d])`，在应用层按自然月分桶求和。
- **可回溯范围**：受 retention 限制，当前百多天 → 支持月维度及近约 3 个自然月历史；超出保留期的更早历史查不到。

### 8.4 图表

- **单消费者详情**：
  - Token 用量趋势折线（输入/输出，粒度可切 小时/天/周/月）；
  - 月视图：滚动30天总量 + 自然月分组柱状；
  - 按模型分布（饼/柱，呼应申请单登记模型）；可选按路由；
  - 累计调用次数、平均首 Token 延时、平均服务总时长。
- **管理端总览**：
  - Top N 消费者 Token 用量（横向柱，窗口可选 天/周/月）；
  - 按业务系统聚合用量（consumer_name → application → business_system 应用层聚合）；
  - "即将到期"列表 + 各自近期用量。

### 8.5 取舍（YAGNI）

- 本系统**不存指标**，实时查 Prometheus + 短期结果缓存（约 60s）。
- 历史受 **Prometheus retention** 限制（当前百多天）；已过期/删除 consumer 的历史指标在保留期内仍可查。
- 月/多月长窗口若查询变重，可选引入 Prometheus **recording rules** 预聚合每日增量（基础设施配置，数据量大再加）。
- 超长期留档/账单级审计（VictoriaMetrics/Thanos 或定时汇总落库）**不在本次 MVP**。

## 9. 技术栈与配置

- **前端 + 后端**：Node/TypeScript，Next.js 全栈（SSR），单 Deployment 单副本。
- **存储**：SQLite（better-sqlite3 + Prisma 或 Drizzle），ReadWriteOnce PVC，WAL 模式。
- **定时**：node-cron（内嵌后端进程）。
- **配置项（环境变量 / Secret）**：
  - `CONSOLE_URL`、`CONSOLE_ADMIN_USER`、`CONSOLE_ADMIN_PASSWORD`
  - `PROMETHEUS_URL`
  - `ADMIN_USERNAME`、`ADMIN_PASSWORD`、`JWT_SECRET`
  - `EXPIRY_SCAN_INTERVAL_MIN`（整数分钟，[1,59]，默认 5）、`TIMEZONE`（默认 Asia/Shanghai）
  - `SQLITE_PATH`（指向 PVC）
  - 可选：`NOTIFY_WEBHOOK_URL`（默认空=关闭）

## 10. 假设与风险

- **假设**：AI 路由为 key-auth 模式 A（实例级 global_auth、无 allow 名单）。若实际为模式 B（路由级 allow），ConsumerService 需补"路由授权名单增删"逻辑；架构不变。实施第一步应先验证此假设。
- **假设**：Console `/v1/consumers` 的 create/delete 接口语义与字段在实施时以 Higress Console Swagger 为准做最终对齐。
- **风险**：Console 短暂不可达 → 建/删失败。缓解：失败不改状态 + 审计 `sync_failed` + 重试（审批重试 / Reaper 下轮重试），保证最终一致。
- **风险**：单副本后端宕机期间到期 consumer 不会被删除。缓解：恢复后 Reaper 立即补删（基于 `expires_at<=now` 扫描，幂等）；对可用性要求不高。

## 11. 未来可扩展点（本次不做）

- Token 配额上限：挂 `ai-quota` 插件，本系统在审批时下发 quota。
- 速率限流：挂 `ai-token-ratelimit`。
- 模型访问强制鉴权：改为 key-auth 模式 B + 按 consumer 配置 allow / 按模型路由授权。
- 指标长期留档：VictoriaMetrics/Thanos 或定时汇总落库。
