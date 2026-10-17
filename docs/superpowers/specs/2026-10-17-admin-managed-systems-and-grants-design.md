# 管理端建档与手动授权改造 — 设计文档

- 日期：2026-10-17
- 状态：设计已确认，待编写实施计划
- 范围：申请门户 / 管理端 / ApplicationService / MetricsService / 相关 API 路由与测试

## 1. 背景与目标

现行系统是「业务系统为稳定资产主体」的自助申请 + 管理员审批门户（见 `README.md`）。本次改造包含三项：

1. **建档权收归管理端**：新系统不再由申请人在申请门户「随单建档」，改为管理员在后台建档；申请人只能从已建档系统中选择归属。
2. **调用量视图增强**：Higress `ai-statistics` 已产出请求数指标 `route_upstream_model_consumer_metric_llm_duration_count`（下称「调用量」），系统已在概要层接入（`UsageSummary.requests`，展示为「请求数」）。本次将其扩展为趋势图、按模型拆分、全局 TopN 三种视图。
3. **管理员手动增删改权限**：管理员可直接对某系统的模型权限做新增、撤销、修改有效期，无需借道申请人提交申请单。

### 目标

- 申请门户不再具备建档能力；管理端提供建档入口。
- 调用量数据在系统详情与管理端总览以更丰富视图呈现。
- 管理员可对系统模型权限做全生命周期手动操作，且**全程留痕**（生成管理员发起的已通过申请单 + 前后快照 + 审计）。

### 非目标（YAGNI）

- 不引入 Token 配额 / 限流（可基于 Higress 插件另行挂载，本架构无需改动）。
- 不改动网关同步链路（`RouteGrantService`）与一致性巡检（`ConsistencyChecker`）的既有语义。
- 不做申请门户侧的「预约生效」等时间语义扩展。

## 2. 关键前提（已核实现有代码）

- 系统主数据 `business_systems` 状态：`pending` 待确认 / `active` 启用 / `disabled` 停用；`SystemsRepo.insert` 支持传入初始 `status`。
- 系统与消费者一对一，消费者名由 `generateConsumerName(system_code, systemId)` 稳定派生，Key 由 `generateCredential()` 在首次授权时生成一次并明文持久化，列表/公开路径仅透出掩码。
- 授权同步：任何 DB 期望态变更后调用 `RouteGrantService.trigger(actor)`；`grantPresence` 判定中 **`reserved` 消费者会被 `defer`**——即消费者必须 `activate`（生成 Key、`sync_state=pending`）后，其权限才会被下发到网关名单。故管理员直接授权时须复用审批的 `firstActivated` 逻辑先激活消费者。
- 现有 `ApplicationService.adminRevoke` 已确立「管理员手动权限变更走申请单留痕」的模式：生成 `initiated_by='admin'`、`status='approved'` 的申请单 + 明细 + 前后快照 + 审计，提交后触发同步。本次新增能力沿用同一模式。
- 用量指标前缀 `route_upstream_model_consumer_metric_`，其中 `llm_duration_count`=请求数、`input_token`/`output_token`=Token；均带 `ai_consumer`/`ai_model` 标签，用 `increase(...[window])` 聚合。

## 3. 贯穿性设计决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| 管理员手动增删改权限的实现方式 | **复用「管理员发起 + 已通过」申请单留痕模式**（非直接改 `grants` 表） | 与现有 `adminRevoke` 一致；保留前后快照/审计/申请历史；同步链路零改动；符合「申请单回答谁改了什么」的领域模型 |
| 管理端建档的新系统初始状态 | **`active`（已启用）** | 管理员已线下核实；申请人可立即选它提交申请。首次授权/审批时才生成网关 Key |
| 建档是否预建消费者 | **否**，沿用懒预留 | 首次申请或管理员首次授权时 `reserve`，避免产生无 Key 的空身份 |
| 管理员改期自由度 | **完全自由**：可设任意未来到期日或转长期，允许缩短、延长、限期↔长期互转 | 管理员为运营主体，覆盖申请人「续期不可缩短」限制；但仍拒绝设置已过期的到期日（会被 Reaper 立即回收） |
| 新增/改期接口形态 | **合并为单一 upsert 接口，系统级路径** | 授权目标由 `model_id` 唯一定位；系统级路径兼容「尚无消费者」的新系统 |

## 4. 任务1：建档权收归管理端

### 4.1 校验层 `src/lib/validation/applicationSchema.ts`

- `submitApplicationSchema`：移除 `new_system` 字段；`system_id` 改为**必填正整数**（去掉 `.optional()`）；删除 `system_id XOR new_system` 的 `.refine`。
- 保留导出 `newSystemSchema`（编码/名称/负责人姓名/负责人工号，均 trim + 长度约束），供管理端建档接口复用。

### 4.2 服务层 `src/lib/services/applicationService.ts`

- `submit`：删除 `new_system` 分支及 `SubmitInput.new_system` / `NewSystemInput`；`system_id` 必存在。`SubmitResult` 移除 `newSystem` 字段。系统未停用校验、消费者懒预留逻辑不变。
- 新增 `adminCreateSystem(input: NewSystemInput, admin: string): { id: number }`（单事务）：
  - `normalizeSystemCode(input.system_code)`；`systems.getByCode(code)` 存在 → 抛 `BusinessRuleError('系统编码已存在')`。
  - `systems.insert({..., status:'active'}, now)`。
  - `audit.log({actor:admin, action:'create_system', target_type:'system', target_id:id, detail:{...}})`。
  - **不** `reserve` 消费者。

### 4.3 API

- 新增 `POST /api/admin/systems`（`admin` 守卫，`force-dynamic`）：body 经 `newSystemSchema.safeParse` → 失败 400（透出首条 issue）→ 调 `adminCreateSystem` → 201 `{ id }`；`BusinessRuleError`（重复编码）→ 400；其它 → 500。
- `POST /api/applications` 成功响应移除 `newSystem` 字段（改为 `{ id, systemId, systemStatus }`）。

### 4.4 UI

- `src/app/page.tsx`：
  - 删除 `systemMode` state、「新系统」单选项与新系统表单块（`newSystem` state、`setNew`）。
  - 归属系统固定为下拉选择，`system_id` 必填。
  - `payload` 组装去掉 `new_system` 分支，恒为 `{ system_id: Number(systemId), ... }`。
  - 系统列表为空时：下拉禁用并提示「暂无可选系统，请联系管理员在后台建档」。
- `src/app/admin/systems/page.tsx`：
  - 顶部加「新建系统」按钮，展开表单（系统编码/名称/负责人姓名/负责人工号）→ `POST /api/admin/systems` → 成功后 `load()` 刷新列表并折叠表单；错误经 `alert alert-error` 展示（重复编码等）。

## 5. 任务2：调用量视图增强

### 5.1 指标层 `src/lib/metrics/metricsService.ts`

- `consumerTimeseries(name, g, start, end)`：在现有 `M_INPUT`/`M_OUTPUT` 两次 `queryRange` 基础上增查 `M_COUNT`；返回点结构由 `{ts,input,output}` 扩展为 `{ts,input,output,requests}`（三序列按 ts 合并，缺失补 0）。
- `consumerByModel(name, window)`：增查 `sum by (ai_model)(increase(M_COUNT[..]))`；返回行由 `{model,input,output}` 扩展为 `{model,input,output,requests}`。
- 新增 `overviewTopNByRequests(window, n)`：`sum by (ai_consumer)(increase(M_COUNT[..]))` → 降序取前 n，返回 `{consumerName, requests}[]`（与 `overviewTopN` 结构对齐，字段名用 `requests`）。

### 5.2 API

- `GET /api/admin/consumers/[id]/metrics`：`timeseries`/`byModel` 自动带上 `requests`（服务层已扩展，路由无需改动，仅类型透传）。
- `GET /api/admin/overview`：响应新增 `topNByRequests`（与现有 `topN` 并列，均来自 Prometheus，同一次 try 内并发查询；失败仍 502）。

### 5.3 UI

- `src/app/components/usage.ts`：`TsPoint` 加 `requests: number`；`ByModel` 加 `requests: number`；`bucketByMonth` 输出增加 `requests` 聚合。
- `src/app/components/UsageCharts.tsx`（调用量一律独立成图，不与 Token 同轴叠加）：
  - 新增 `RequestsTrendChart`：按桶展示 `requests` 折线；`TrendChart`（Token）保持不变。
  - 新增 `RequestsMonthChart`：按自然月展示 `requests` 柱图；`MonthChart`（Token 堆叠）保持不变。
  - 新增 `RequestsByModelChart`：按模型展示 `requests` 柱图；`ByModelChart`（Token 堆叠）保持不变。
- 新增 `src/app/components/ChartCard.tsx`（`'use client'`）：统一图表外壳组件，props `{ title, loading?, error?, empty?: boolean, hint?, children }`；内部按 `loading → error → empty → children` 优先级渲染占位（复用现有 `.card`/`.muted`/`.alert` 样式），消除各图重复的加载/空态/错误样板。本次新增的三张调用量图与既有 Token 图统一用 `ChartCard` 包裹。
- `src/app/admin/systems/[id]/page.tsx`：用量区用 `ChartCard` 渲染 Token 与调用量的趋势图/自然月图/按模型图。
- `src/app/admin/page.tsx`：总览新增「调用量 TopN」列表（结构对齐现有 Token TopN 展示）。

> 说明：调用量与 Token 分图而非同轴叠加，是为避免数量级差异导致某一曲线被压平；这是刻意的可读性取舍。

### 5.4 用量查询缓存（防查询放大）

- 新增缓存装饰器 `src/lib/metrics/cachingProm.ts`：`class CachingPromClient implements PromPort`，包裹底层 `PrometheusClient`，对 `query`/`queryRange` 结果做**进程内短 TTL 缓存**，键为 `方法 + promql + time/start/end/step` 的稳定序列化。
- TTL 由新增环境变量 `METRICS_CACHE_TTL_SEC` 控制（`config.ts` 解析，默认 `60`，`0` 表示禁用缓存直通底层）。基于**单副本硬约束**，进程内缓存天然一致，无跨副本失效问题。
- 过期条目惰性淘汰（读取时判定 + 写入时顺带清理过期键），避免无界增长；不引入外部依赖。
- 在 `deps.ts` 中把 `metricsService` 的 `prom` 依赖由裸 `PrometheusClient` 改为 `new CachingPromClient(prom, ttlSec)`；`metricsService` 与路由无需感知缓存（依赖 `PromPort` 端口不变，测试可注入直通 stub）。
- 收益：同一页面多张图/多次刷新在 TTL 内命中缓存，显著降低对 Prometheus 的并发查询压力，为后续视图扩展留余量。

## 6. 任务3：管理员手动增删改权限

### 6.1 服务层 `src/lib/services/applicationService.ts`

新增 `adminUpsertGrant(opts): Promise<{ applicationId: number; firstActivated: boolean }>`，参数 `{ systemId, model_id, requested_expires_at?: string|null, reason?: string, admin }`，单事务：

1. `systems.getById(systemId)` 不存在 → `BusinessRuleError`；`status==='disabled'` → `BusinessRuleError('系统已停用')`。
2. `modelCatalog.getById(model_id)` 不存在 / `!enabled` / `!route_name` → `BusinessRuleError`。
3. `expires = normalizeExpiry(requested_expires_at ?? null, tz)`；若 `expires !== null && expires <= now` → `BusinessRuleError('到期日已过期')`。
4. 消费者懒开通：`consumers.getBySystemId(systemId)`；无则 `reserve`；若 `status==='reserved'` → 生成 credential、`activate`（写明文 + 掩码 + issued_at），`firstActivated=true`。（复用审批同款逻辑。）
5. `current = grants.getByConsumerAndModel(consumer.id, model_id)`；据当前状态定 `requestType`：无 `active` 权限 → `'add'`，有 → `'renew'`。
6. `applications.insert({ system_id, request_type:requestType, applicant_name:admin, applicant_empno:'', scenario:'管理员手动调整', remark:reason??'', initiated_by:'admin', system_snapshot })` → `items.bulkInsert([{application_id, model_id, requested_expires_at:expires}])`。
7. `before` 快照取自 `current`（无则 null）；`grants.upsertActive(consumer.id, model_id, {expires_at:expires, item_id, nowIso})`（**不做缩短校验**）；`items.recordDecision(item_id, {before, after, grant_version})`。
8. `applications.setDecision(id,'approved',{decidedBy:admin,decidedAt:now})`；`audit.log({action:'admin_grant', ...})`。
9. 事务提交后 `triggerSync(admin, appId)`。

`adminRevoke` 保持不变，继续承担「删」。

### 6.2 API

- 新增 `POST /api/admin/systems/[id]/grants`（`admin` 守卫）：body `{ model_id, requested_expires_at?, reason? }`；`id`/`model_id` 非法 → 400；系统不存在 → 404；`BusinessRuleError` → 409；成功 → 200 `{ ok:true, applicationId, firstActivated }`。
- 撤销沿用现有 `POST /api/admin/consumers/[id]/grants/[grantId]/revoke`（不改）。

### 6.3 UI `src/app/admin/systems/[id]/page.tsx`

- 「当前模型权限」卡上方新增「新增/调整模型权限」面板：模型下拉（取公开/管理端模型目录）、到期日 `input[type=date]`（留空=长期）、原因输入 → `POST /api/admin/systems/[id]/grants` → 成功 `load()` 刷新。
- 每条 `active` 权限行操作列在「撤销」旁增「改期」按钮：`prompt` 输入新到期日（留空=转长期）→ 同接口（带该行 `model_id`）。
- 需要模型目录数据：复用管理端 `GET /api/admin/models`（已存在，含 enabled 项）；面板下拉仅列 `enabled && route_name` 的模型。

## 7. 测试

- `tests/applicationService.test.ts`：移除 `new_system` 提交用例；新增 `adminCreateSystem`（成功 / 重复编码 / 初始 active）、`adminUpsertGrant`（新增 / 改期缩短 / 转长期 / 懒开通消费者生成 Key / 停用系统拒绝 / 过期日拒绝 / 留痕快照）用例。
- `tests/api.applications.test.ts`：schema 改为必填 `system_id`；移除新系统随单建档断言；响应无 `newSystem`。
- `tests/api.admin.test.ts`：新增 `POST /api/admin/systems`（成功 201 / 重复编码 400 / 未授权 401）、`POST /api/admin/systems/[id]/grants`（新增/改期成功、系统不存在 404、冲突 409）、`GET /api/admin/overview` 含 `topNByRequests`。
- `tests/metricsService.test.ts`：`consumerTimeseries`/`consumerByModel` 带 `requests`；`overviewTopNByRequests` 聚合与排序。
- 新增 `tests/cachingProm.test.ts`：TTL 内命中缓存（底层只被调一次）、过期后重查、`ttl=0` 直通不缓存、不同 promql/时间参不串缓存。
- 验证命令：`npm test`、`npx tsc --noEmit`、`npm run build` 全通过。

## 8. 影响面与兼容性

- **破坏性变更**：`submitApplicationSchema` 不再接受 `new_system`；`POST /api/applications` 响应去掉 `newSystem`。前端与服务端同步更新，无外部消费者依赖该字段。
- 现有 DB schema **无需变更**（不新增表/列；`business_systems.status`、`consumers`、`consumer_model_grants`、`applications`、`application_items`、`audit_logs` 均复用）。故 `user_version` 不变，无迁移。
- 已存在的历史「新系统随单建档」申请单不受影响（其 `system_snapshot` 已固化）。
- 网关同步与一致性巡检语义不变：管理员手动授权最终仍由 `RouteGrantService` 按期望态下发，`ConsistencyScheduler` 照常对账。

## 9. 运维与文档

- `README.md` 相应更新：
  - §4 本地开发/管理端：新增「管理端建档」「管理员手动增删改权限」说明。
  - §7 运维：申请门户不再建档；管理员改期为全自由（可缩短/转长期），仍拒绝过期日。
  - §3 环境变量表新增 `METRICS_CACHE_TTL_SEC`（否 / 默认 `60` / 用量查询进程内缓存 TTL，`0` 禁用）。
  - §8 API 概览：新增 `POST /api/admin/systems`、`POST /api/admin/systems/[id]/grants`；`overview` 增 `topNByRequests`；申请响应字段调整。
