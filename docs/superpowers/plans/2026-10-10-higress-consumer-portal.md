# Higress 消费者自助管理系统 Implementation Plan

> ⚠️ **历史实施计划，已被取代（2026-10-14）**：本计划对应重构前的「一单一消费者 / 模型仅登记 / 消费者级续期」设计，已随《系统、消费者与模型授权重构方案》落地而作废。现行架构与 API 以 `README.md` 为准，本文仅留档。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建一个轻量的"自助申请 + 管理员审批"控制面系统，直连 Higress Console 自动增删 consumer，支持长期/短期有效期与到期自动失效，并按消费者展示 Token 用量统计。

**Architecture:** Node/TS + Next.js（App Router）全栈单应用、单副本；业务逻辑写成不依赖 Next.js 的纯 TS 模块（repos / clients / services），用 Vitest 单测；API route handlers 只是薄适配层。SQLite（better-sqlite3，WAL，PVC）为唯一事实源；Reaper 用 node-cron 内嵌后端进程；用量数据实时查 Prometheus（不自行落库）。系统只在控制面，不在数据面。

**Tech Stack:** Next.js 14 (App Router), TypeScript, better-sqlite3, Vitest, node-cron, jose (JWT), date-fns-tz (时区), 原生 fetch。

**Spec:** `docs/superpowers/specs/2026-10-10-higress-consumer-portal-design.md`

## Global Constraints

- 所有时间戳以 **UTC ISO8601** 存储与比较；`valid_to` 若为日期(`YYYY-MM-DD`)则到期时刻为当天 `23:59:59`（时区默认 `Asia/Shanghai`）转 UTC。
- credential 格式 = `sk-` + 32 位随机字符；DB **只存后 4 位掩码**，明文任何地方都不落库；明文仅在管理员审批成功响应中一次性返回。
- `consumer_name` = `agent-<slug>-<短id>`，由 `application_id` **确定性派生**，DB UNIQUE 约束。
- key-auth 模式 A：**只管理 consumer 的 create/delete**，不碰路由 `allow` 名单。
- 失效动作 = **删除 consumer**（`DELETE /v1/consumers/{name}`）；删除返回 404 视为成功。
- 长期有效：`validity_type='long'`、`expires_at=NULL`，Reaper 永不命中，仅管理员可手动 revoke。
- 到期前续期：只更新 DB `expires_at`，**不调 Console**。
- 申请人免登：只能提交申请 + 凭 `apply_code`（不可预测 8 位短码）查状态；查不到明文 Key、查不到他人数据。
- 管理员登录：账号密码（来自 env）+ JWT（jose）。
- Prometheus retention 百多天；月维度支持"滚动 30 天"和"自然月分组"两种；counter 累计值区间用量一律用 `increase(...[range])`。
- 单副本部署；Reaper 内嵌进程需 in-flight 锁防重入。

## Review Focus

1. **Console 在审批时不可达** → 申请必须保持 `pending`、不产生孤儿 consumer 行、写审计 `sync_failed`、可安全重试。（Task 9）
2. **Console 已建 consumer 但响应丢失后重试** → 不能留下"我方展示的 Key 与 Higress 实际 credential 不一致"；create 遇 409 冲突时先 delete 再 create，使我方 credential 权威。（Task 8）
3. **Reaper 重入 / 重复删** → in-flight 锁生效；对已不存在(404)的 consumer 视为成功置 expired。（Task 11）
4. **长期 consumer 不被自动失效** → `expires_at IS NULL` 的 active consumer 永不出现在扫描结果。（Task 4/11）
5. **apply_code 防枚举 + 状态接口不泄密** → code 不可预测；status 接口只回状态/掩码，绝不回明文。（Task 9/15）
6. **valid_to 日期边界** → 到期是当天 23:59:59(tz) 而非 00:00，避免早失效一整天。（Task 2）

---

### Task 0: Spike — 本地 Higress 契约校准 + fixture + e2e 冒烟骨架

> 目的：在写任何客户端代码前，用一套真实 Higress 把 spec 第 10 节的三条假设验证掉，并把真实请求/响应固化成 fixture 喂给后续 mock，避免按错误假设返工。此任务产出物是 Task 6 / Task 11 的输入。

**Files:**
- Create: `docs/local-higress.md`（本地起 Higress + mock LLM 的确切步骤/命令）
- Create: `scripts/mock-llm.mjs`（极简 OpenAI 兼容上游，返回带 `usage.prompt_tokens/completion_tokens` 的假响应）
- Create: `tests/fixtures/console-create-consumer.json`, `console-get-consumer.json`, `console-list-consumers.json`, `console-delete-consumer.json`, `prom-query.json`, `prom-query-range.json`
- Create: `tests/e2e/higress.smoke.ts`（受 `RUN_E2E=true` gate，默认 skip）

**Interfaces:**
- Produces:
  - 6 个 fixture 文件（真实形状），供 Task 6 的 consoleClient 测试与 Task 11 的 prometheus 测试回放。
  - **校准结论**（写进 `docs/local-higress.md`）：Console create consumer 的 credential 字段名（`credential` vs `credentials`）、返回体结构、`ai_consumer` 是否等于 consumer_name。
  - `tests/e2e/higress.smoke.ts`：从 env（`E2E_CONSOLE_URL`/`E2E_CONSOLE_USER`/`E2E_CONSOLE_PASSWORD`/`E2E_AI_ROUTE_URL`/`E2E_PROMETHEUS_URL`）读地址，`RUN_E2E!=='true'` 时 `describe.skip`。

- [ ] **Step 1: 起本地 Higress** — 用官方 Docker quickstart / all-in-one 起网关 + Console，把确切命令记进 `docs/local-higress.md`。在一条测试 AI 路由上启用 `ai-proxy` + `ai-statistics` + `key-auth`（`global_auth: true`、**无 allow 名单**，即 spec 模式 A），上游指向 Step 2 的 mock LLM。
- [ ] **Step 2: 起 mock LLM** — 实现 `scripts/mock-llm.mjs`，`POST /v1/chat/completions` 返回 OpenAI 兼容响应且带 `usage`（用于触发 token 指标）。
- [ ] **Step 3: 探测 Console 并固化 fixture** — 手工/脚本调 `POST`/`GET`/`LIST`/`DELETE /v1/consumers`，把**真实请求体与响应体**存进 `tests/fixtures/console-*.json`；在 `docs/local-higress.md` 记明 credential 字段名与返回结构。
- [ ] **Step 4: 验证认证链路** — 用 Step 3 建的 credential 打 AI 路由应 200 且下游收到 `X-Mse-Consumer=<name>`；`DELETE` 该 consumer 后再打应 401。结论记入 `docs/local-higress.md`。
- [ ] **Step 5: 验证指标对齐** — 查 Prometheus `route_upstream_model_consumer_metric_input_token{ai_consumer="<name>"}` 确认 `ai_consumer` == consumer_name；把一条 `query` 与一条 `query_range` 的真实响应存进 `tests/fixtures/prom-*.json`。
- [ ] **Step 6: 写 e2e 冒烟骨架** — `tests/e2e/higress.smoke.ts`：`RUN_E2E!=='true'` 则 `describe.skip`；否则断言四件事（create→200 认证、delete→401、指标含 ai_consumer、query_range 可解析）对着真实 env 地址跑。
- [ ] **Step 7: 运行确认 gate 生效** — Run `npx vitest run tests/e2e/higress.smoke.ts`，Expected: SKIP（未设 RUN_E2E）；设 `RUN_E2E=true` 且本地环境在时能 PASS。
- [ ] **Step 8: Commit** — `git add -A && git commit -m "chore(spike): 本地 Higress 契约校准 + fixtures + e2e 冒烟骨架"`

---

### Task 1: 项目脚手架 + 配置 + DB schema/迁移

**Files:**
- Create: `package.json`, `tsconfig.json`, `next.config.mjs`, `vitest.config.ts`, `.env.example`
- Create: `src/lib/config.ts`
- Create: `src/lib/db/schema.sql`, `src/lib/db/index.ts`
- Test: `tests/config.test.ts`, `tests/db.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): AppConfig`，`AppConfig` 见下。
  - `openDb(path: string): Database`（better-sqlite3，开启 WAL，执行 `schema.sql` 建表，幂等 `CREATE TABLE IF NOT EXISTS`）。

`AppConfig` 字段（全部来自 env，带默认值）：`sqlitePath`(默认 `./data/app.sqlite`)、`consoleUrl`、`consoleAdminUser`、`consoleAdminPassword`、`prometheusUrl`、`adminUsername`、`adminPassword`、`jwtSecret`、`expiryScanIntervalMin`(默认 5)、`timezone`(默认 `Asia/Shanghai`)、`notifyWebhookUrl?`。

`schema.sql` 建 4 张表：`applications`、`consumers`、`model_catalog`、`audit_logs`，字段严格照 spec 第 4 节（含 `apply_code UNIQUE`、`consumers.consumer_name UNIQUE`、`applications.models TEXT`）。

- [ ] **Step 1: 写 config 失败测试** `tests/config.test.ts`

```ts
import { loadConfig } from '../src/lib/config'
test('loadConfig 应用默认值', () => {
  const c = loadConfig({ CONSOLE_URL:'http://x', CONSOLE_ADMIN_USER:'u', CONSOLE_ADMIN_PASSWORD:'p', PROMETHEUS_URL:'http://prom', ADMIN_USERNAME:'a', ADMIN_PASSWORD:'b', JWT_SECRET:'s' } as any)
  expect(c.expiryScanIntervalMin).toBe(5)
  expect(c.timezone).toBe('Asia/Shanghai')
  expect(c.sqlitePath).toBe('./data/app.sqlite')
})
test('loadConfig 缺必填项抛错', () => {
  expect(() => loadConfig({} as any)).toThrow()
})
```

- [ ] **Step 2: 运行测试确认失败** — `npx vitest run tests/config.test.ts`，预期 FAIL（模块不存在）。
- [ ] **Step 3: 实现 `src/lib/config.ts`** — 读 env、必填项(consoleUrl/consoleAdminUser/consoleAdminPassword/prometheusUrl/adminUsername/adminPassword/jwtSecret)缺失即抛错、其余给默认值。同时创建 `.env.example` 列出全部变量（对应 spec 第 9 节）。
- [ ] **Step 4: 运行测试确认通过** — `npx vitest run tests/config.test.ts`，预期 PASS。
- [ ] **Step 5: 写 DB 迁移失败测试** `tests/db.test.ts`

```ts
import { openDb } from '../src/lib/db'
test('openDb 建出 4 张表且幂等', () => {
  const db = openDb(':memory:')
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r:any)=>r.name)
  expect(names).toEqual(expect.arrayContaining(['applications','consumers','model_catalog','audit_logs']))
  openDb(':memory:') // 再次执行不报错
})
```

- [ ] **Step 6: 运行确认失败** — `npx vitest run tests/db.test.ts`，预期 FAIL。
- [ ] **Step 7: 实现 `schema.sql` + `src/lib/db/index.ts`** — `openDb` 用 better-sqlite3 打开、`PRAGMA journal_mode=WAL`（`:memory:` 跳过）、读取并 `db.exec(schema.sql)`。脚手架文件(package.json/tsconfig/next.config/vitest.config)一并创建，依赖含 better-sqlite3、vitest、node-cron、jose、date-fns-tz、next、react。
- [ ] **Step 8: 运行确认通过** — `npx vitest run tests/db.test.ts`，预期 PASS。
- [ ] **Step 9: Commit** — `git add -A && git commit -m "chore: 脚手架+配置+SQLite schema/迁移"`

---

### Task 2: 时间与有效期计算 `time.ts`

**Files:**
- Create: `src/lib/time.ts`
- Test: `tests/time.test.ts`

**Interfaces:**
- Produces:
  - `nowUtcIso(): string`
  - `computeExpiresAt(validityType:'long'|'short', validTo:string|null, tz:string): string|null`
  - `isExpired(expiresAt:string|null, nowIso:string): boolean`

规则：`long` → 返回 `null`。`short` → `validTo` 为 `YYYY-MM-DD` 时取当天 `23:59:59`（tz，用 date-fns-tz `zonedTimeToUtc`）；为完整 ISO 时直接归一化到 UTC。`isExpired(null, *)` 恒为 `false`。

- [ ] **Step 1: 写失败测试** `tests/time.test.ts`

```ts
import { computeExpiresAt, isExpired } from '../src/lib/time'
test('long → null', () => {
  expect(computeExpiresAt('long', null, 'Asia/Shanghai')).toBeNull()
})
test('short 日期按当天 23:59:59 (Asia/Shanghai) 转 UTC', () => {
  // 2026-10-20 23:59:59 +08:00 == 2026-10-20T15:59:59.000Z
  expect(computeExpiresAt('short','2026-10-20','Asia/Shanghai')).toBe('2026-10-20T15:59:59.000Z')
})
test('isExpired: null 永不过期, 过去时刻过期', () => {
  expect(isExpired(null,'2026-10-10T00:00:00.000Z')).toBe(false)
  expect(isExpired('2026-10-09T00:00:00.000Z','2026-10-10T00:00:00.000Z')).toBe(true)
  expect(isExpired('2026-10-11T00:00:00.000Z','2026-10-10T00:00:00.000Z')).toBe(false)
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/time.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 `src/lib/time.ts`** — 用 date-fns-tz 处理时区边界（Review Focus #6）。
- [ ] **Step 4: 运行确认通过** — `npx vitest run tests/time.test.ts`，预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: 有效期/时间计算(UTC+时区边界)"`

---

### Task 3: `applications` 仓储

**Files:**
- Create: `src/lib/db/applications.repo.ts`
- Test: `tests/applications.repo.test.ts`

**Interfaces:**
- Consumes: `openDb`（Task 1）。
- Produces:
  - `interface ApplicationRow`（照 spec 4.1，字段名下划线原样）
  - `interface NewApplication { applicant_name; applicant_empno; business_system; scenario; models:string[]; remark; validity_type:'long'|'short'; valid_from:string|null; valid_to:string|null }`
  - `class ApplicationsRepo { constructor(db); insert(a:NewApplication, applyCode:string, createdAt:string):number; getById(id):ApplicationRow|undefined; getByCode(code):ApplicationRow|undefined; listPending():ApplicationRow[]; setDecision(id, status:'approved'|'rejected'|'cancelled', opts:{decidedBy?:string|null; decidedAt?:string|null; rejectReason?:string|null}):void }`
  - `insert` 把 `models` 数组 `JSON.stringify` 存 TEXT；读取时 `getBy*`/`list*` 把 `models` 反序列化回 `string[]`（Row 类型里 `models:string[]`）。

- [ ] **Step 1: 写失败测试** `tests/applications.repo.test.ts`

```ts
import { openDb } from '../src/lib/db'
import { ApplicationsRepo } from '../src/lib/db/applications.repo'
const sample = { applicant_name:'张', applicant_empno:'E1', business_system:'订单助手', scenario:'客服', models:['qwen-turbo','qwen-max'], remark:'', validity_type:'short', valid_from:'2026-10-10', valid_to:'2026-10-20' } as const
test('insert→getByCode 往返, models 数组还原', () => {
  const repo = new ApplicationsRepo(openDb(':memory:'))
  const id = repo.insert(sample as any,'ABCD1234','2026-10-10T00:00:00.000Z')
  const row = repo.getByCode('ABCD1234')!
  expect(row.id).toBe(id); expect(row.models).toEqual(['qwen-turbo','qwen-max']); expect(row.status).toBe('pending')
})
test('listPending 只返回 pending; setDecision 改状态', () => {
  const repo = new ApplicationsRepo(openDb(':memory:'))
  const id = repo.insert(sample as any,'C1','2026-10-10T00:00:00.000Z')
  expect(repo.listPending()).toHaveLength(1)
  repo.setDecision(id,'approved',{decidedBy:'admin',decidedAt:'2026-10-10T01:00:00.000Z'})
  expect(repo.listPending()).toHaveLength(0)
  expect(repo.getById(id)!.status).toBe('approved')
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/applications.repo.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 `applications.repo.ts`** — 用 prepared statements；models JSON 序列化/反序列化。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: applications 仓储"`

---

### Task 4: `consumers` 仓储

**Files:**
- Create: `src/lib/db/consumers.repo.ts`
- Test: `tests/consumers.repo.test.ts`

**Interfaces:**
- Produces:
  - `interface ConsumerRow { id; application_id; consumer_name; credential_mask; validity_type:'long'|'short'; status:'active'|'expired'|'revoked'; issued_at; expires_at:string|null; revoked_at:string|null; higress_synced:number }`
  - `class ConsumersRepo { constructor(db); insert(c:{application_id;consumer_name;credential_mask;validity_type;status;issued_at;expires_at;higress_synced}):number; getById(id):ConsumerRow|undefined; getByApplicationId(appId):ConsumerRow|undefined; listActiveShortExpired(nowIso:string):ConsumerRow[]; setStatus(id,status:'expired'|'revoked',revokedAt:string):void; updateExpiresAt(id,expiresAt:string|null):void; listAll():ConsumerRow[] }`
  - `listActiveShortExpired` SQL 严格照 spec 6.3：`status='active' AND validity_type='short' AND expires_at IS NOT NULL AND expires_at <= ?`。

- [ ] **Step 1: 写失败测试** `tests/consumers.repo.test.ts`

```ts
import { openDb } from '../src/lib/db'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
function seed(repo:any, over:any){ return repo.insert({ application_id:1, consumer_name:'agent-x-1', credential_mask:'sk-****abcd', validity_type:'short', status:'active', issued_at:'2026-10-01T00:00:00.000Z', expires_at:'2026-10-05T00:00:00.000Z', higress_synced:1, ...over }) }
test('listActiveShortExpired 命中过期短期, 排除长期(null)与未过期', () => {
  const repo = new ConsumersRepo(openDb(':memory:'))
  seed(repo,{consumer_name:'a-expired'})                                             // 过期
  seed(repo,{consumer_name:'b-future', expires_at:'2026-12-01T00:00:00.000Z'})        // 未过期
  seed(repo,{consumer_name:'c-long', validity_type:'long', expires_at:null})          // 长期
  const hit = repo.listActiveShortExpired('2026-10-10T00:00:00.000Z').map((r:any)=>r.consumer_name)
  expect(hit).toEqual(['a-expired'])
})
test('updateExpiresAt 续期后不再被扫描命中', () => {
  const repo = new ConsumersRepo(openDb(':memory:'))
  const id = seed(repo,{consumer_name:'d'})
  repo.updateExpiresAt(id,'2026-12-01T00:00:00.000Z')
  expect(repo.listActiveShortExpired('2026-10-10T00:00:00.000Z')).toHaveLength(0)
})
```

- [ ] **Step 2: 运行确认失败** — 预期 FAIL。
- [ ] **Step 3: 实现 `consumers.repo.ts`**（Review Focus #4：长期 NULL 排除在扫描外）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: consumers 仓储(含到期扫描查询)"`

---

### Task 5: `model_catalog` + `audit_logs` 仓储

**Files:**
- Create: `src/lib/db/modelCatalog.repo.ts`, `src/lib/db/audit.repo.ts`
- Test: `tests/modelCatalog.repo.test.ts`, `tests/audit.repo.test.ts`

**Interfaces:**
- Produces:
  - `interface ModelRow { id; model_key; display_name; enabled:number; sort_order; created_at; updated_at }`
  - `class ModelCatalogRepo { constructor(db); listEnabled():ModelRow[]; listAll():ModelRow[]; upsert(m:{model_key;display_name;enabled:number;sort_order}, nowIso):void; setEnabled(id, enabled:number, nowIso):void }`（`upsert` 以 `model_key` 唯一冲突则更新）
  - `class AuditRepo { constructor(db); log(e:{actor;action;target_type;target_id:number|null;detail?:unknown;created_at}):void; listFor(target_type,target_id):AuditRow[] }`（`detail` JSON 存 TEXT，读时反序列化）

- [ ] **Step 1: 写失败测试**（两个文件）

```ts
// tests/modelCatalog.repo.test.ts
import { openDb } from '../src/lib/db'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
test('upsert 幂等 + listEnabled 过滤', () => {
  const r = new ModelCatalogRepo(openDb(':memory:'))
  r.upsert({model_key:'qwen-turbo',display_name:'通义千问-Turbo',enabled:1,sort_order:1},'t')
  r.upsert({model_key:'qwen-turbo',display_name:'改名',enabled:1,sort_order:1},'t2') // 不新增
  r.upsert({model_key:'gpt-4o',display_name:'GPT-4o',enabled:0,sort_order:2},'t')
  expect(r.listAll()).toHaveLength(2)
  expect(r.listEnabled().map(m=>m.model_key)).toEqual(['qwen-turbo'])
})
// tests/audit.repo.test.ts
import { openDb } from '../src/lib/db'
import { AuditRepo } from '../src/lib/db/audit.repo'
test('log→listFor 往返, detail 反序列化', () => {
  const a = new AuditRepo(openDb(':memory:'))
  a.log({actor:'admin',action:'approve',target_type:'application',target_id:7,detail:{k:1},created_at:'t'})
  expect(a.listFor('application',7)[0].detail).toEqual({k:1})
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/modelCatalog.repo.test.ts tests/audit.repo.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现两个仓储** — model_catalog `upsert` 用 `INSERT ... ON CONFLICT(model_key) DO UPDATE`。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: model_catalog + audit 仓储"`

---

### Task 6: Higress Console 客户端

**Files:**
- Create: `src/lib/higress/consoleClient.ts`
- Test: `tests/consoleClient.test.ts`

**Interfaces:**
- Produces:
  - `class HigressConsoleClient { constructor(opts:{baseUrl;username;password;fetchImpl?:typeof fetch}); createConsumer(p:{name;credential}):Promise<void>; getConsumer(name):Promise<unknown|undefined>; listConsumers():Promise<unknown[]>; deleteConsumer(name):Promise<void> }`
  - 所有请求带 `Authorization: Basic base64(user:pass)`；`createConsumer` → `POST {baseUrl}/v1/consumers`；`deleteConsumer` → `DELETE {baseUrl}/v1/consumers/{name}`，**404 视为成功 no-op**；`createConsumer` 遇 **409 冲突抛 `ConsumerConflictError`**（供 Task 8 处理）。
  - 请求体字段映射集中在一个 `toConsoleConsumerPayload()` 私有函数，**字段名以 Task 0 的校准结论为准**（`credential` vs `credentials`）；测试假 fetch **回放 `tests/fixtures/console-*.json`**（真实形状），而非手写臆测的响应。

- [ ] **Step 1: 写失败测试** `tests/consoleClient.test.ts`（注入假 fetch）

```ts
import { HigressConsoleClient, ConsumerConflictError } from '../src/lib/higress/consoleClient'
function fakeFetch(responses:{status:number;body?:any}[]){ let i=0; const calls:any[]=[]; const f=(async(url:any,init:any)=>{ calls.push({url,init}); const r=responses[i++]; return { ok:r.status<400, status:r.status, json:async()=>r.body??{} } }) as any; return {f,calls} }
test('createConsumer 带 Basic Auth 且 POST /v1/consumers', async () => {
  const {f,calls}=fakeFetch([{status:200}])
  await new HigressConsoleClient({baseUrl:'http://c',username:'u',password:'p',fetchImpl:f}).createConsumer({name:'agent-x-1',credential:'sk-abc'})
  expect(calls[0].url).toBe('http://c/v1/consumers')
  expect(calls[0].init.headers.Authorization).toBe('Basic '+Buffer.from('u:p').toString('base64'))
})
test('deleteConsumer 404 视为成功; createConsumer 409 抛 ConsumerConflictError', async () => {
  const {f}=fakeFetch([{status:404}])
  await expect(new HigressConsoleClient({baseUrl:'http://c',username:'u',password:'p',fetchImpl:f}).deleteConsumer('agent-x-1')).resolves.toBeUndefined()
  const {f:f2}=fakeFetch([{status:409}])
  await expect(new HigressConsoleClient({baseUrl:'http://c',username:'u',password:'p',fetchImpl:f2}).createConsumer({name:'a',credential:'k'})).rejects.toBeInstanceOf(ConsumerConflictError)
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/consoleClient.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 `consoleClient.ts`** — 定义并导出 `ConsumerConflictError`；404/409 语义如上；非 2xx（除已处理）抛通用错误带 status+body。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: Higress Console 客户端(create/get/list/delete + 404/409 语义)"`

---

### Task 7: 凭据/命名生成 + ConsumerService

**Files:**
- Create: `src/lib/services/consumerService.ts`
- Test: `tests/consumerService.test.ts`

**Interfaces:**
- Consumes: `ConsumersRepo`(Task4)、`AuditRepo`(Task5)、`HigressConsoleClient`+`ConsumerConflictError`(Task6)、`computeExpiresAt`(Task2)。
- Produces:
  - `generateConsumerName(applicationId:number, businessSystem:string):string` → `agent-<slug>-<applicationId>`，slug = businessSystem 转小写、非字母数字转 `-`、截断，保证确定性且合法（Higress consumer 名建议小写字母数字连字符）。
  - `generateCredential():string` → `sk-` + 32 位随机（base62）。
  - `maskCredential(cred:string):string` → `sk-****` + 后 4 位。
  - `class ConsumerService { constructor(deps:{consumers;audit;console;clock:()=>string;tz:string}); issue(app:ApplicationRow):Promise<{consumerName;credential}>; revoke(consumerId:number, actor:string):Promise<void>; renew(consumerId:number, newExpiresAt:string|null, actor:string):void; expire(consumer:ConsumerRow, actor:string):Promise<void> }`
  - `issue`：确定性算 name → 生成 credential → `console.createConsumer` → 成功后 `consumers.insert(status:'active', higress_synced:1, expires_at=computeExpiresAt(...))` + 审计 `issue` → 返回明文一次；**若已存在同 application 的 consumer 行则直接抛错（防重复发放）**；create 遇 `ConsumerConflictError` → `deleteConsumer(name)` 再 `createConsumer` 一次（Review Focus #2）；create 其它失败 → **不写 consumer 行**、审计 `sync_failed`、向上抛错（Review Focus #1 的一半）。
  - `expire`/`revoke`：调 `console.deleteConsumer` → 成功 `setStatus('expired'|'revoked', now)` + 审计；404 也置成功；失败保持 active + 审计 `sync_failed` + 抛错。
  - `renew`：只 `updateExpiresAt` + 审计 `renew`，**不调 console**。

- [ ] **Step 1: 写失败测试** `tests/consumerService.test.ts`（用内存 db + 假 console）

```ts
import { openDb } from '../src/lib/db'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { ConsumerService, generateConsumerName, generateCredential, maskCredential } from '../src/lib/services/consumerService'
const app:any = { id:7, business_system:'订单助手', validity_type:'short', valid_to:'2026-10-20' }
function mk(consoleStub:any){ const db=openDb(':memory:'); return { svc:new ConsumerService({consumers:new ConsumersRepo(db),audit:new AuditRepo(db),console:consoleStub,clock:()=>'2026-10-10T00:00:00.000Z',tz:'Asia/Shanghai'}), db } }
test('命名确定性 + credential 格式 + 掩码', () => {
  expect(generateConsumerName(7,'订单助手')).toBe(generateConsumerName(7,'订单助手'))
  expect(generateCredential()).toMatch(/^sk-[A-Za-z0-9]{32}$/)
  expect(maskCredential('sk-abcdefghijklmnopqrstuvwx1234')).toBe('sk-****1234')
})
test('issue 成功: 建 consumer + 落库 active + 返回明文一次', async () => {
  const calls:string[]=[]; const {svc,db}=mk({ createConsumer:async()=>{calls.push('create')}, deleteConsumer:async()=>{calls.push('delete')} })
  const r = await svc.issue(app)
  expect(r.credential).toMatch(/^sk-/); expect(calls).toEqual(['create'])
  expect(new ConsumersRepo(db).getByApplicationId(7)!.status).toBe('active')
})
test('issue create 失败: 不落 consumer 行, 抛错', async () => {
  const {svc,db}=mk({ createConsumer:async()=>{throw new Error('boom')}, deleteConsumer:async()=>{} })
  await expect(svc.issue(app)).rejects.toThrow('boom')
  expect(new ConsumersRepo(db).getByApplicationId(7)).toBeUndefined()
})
test('issue 遇 409: 先 delete 再 create', async () => {
  const { ConsumerConflictError } = await import('../src/lib/higress/consoleClient')
  let n=0; const calls:string[]=[]
  const {svc}=mk({ createConsumer:async()=>{ calls.push('create'); if(n++===0) throw new ConsumerConflictError('x') }, deleteConsumer:async()=>{calls.push('delete')} })
  await svc.issue(app); expect(calls).toEqual(['create','delete','create'])
})
test('renew 只改 expires_at 不调 console', async () => {
  let del=0; const {svc,db}=mk({ createConsumer:async()=>{}, deleteConsumer:async()=>{del++} })
  await svc.issue(app); const id = new ConsumersRepo(db).getByApplicationId(7)!.id
  svc.renew(id,'2026-12-01T00:00:00.000Z','admin')
  expect(del).toBe(0); expect(new ConsumersRepo(db).getById(id)!.expires_at).toBe('2026-12-01T00:00:00.000Z')
})
test('expire 遇 404 也置 expired', async () => {
  const {svc,db}=mk({ createConsumer:async()=>{}, deleteConsumer:async()=>{} }) // 客户端已把404吞成成功
  await svc.issue(app); const c = new ConsumersRepo(db).getByApplicationId(7)!
  await svc.expire(c,'system-reaper')
  expect(new ConsumersRepo(db).getById(c.id)!.status).toBe('expired')
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/consumerService.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 `consumerService.ts`** — 按上面语义；随机用 `node:crypto randomBytes`；slug 处理中文时可回退到 `agent-<applicationId>`（保证确定性即可）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: ConsumerService(签发/失效/续期/到期, 409冲突自愈)"`

---

### Task 8: ApplicationService（提交/审批/驳回/撤回/查状态）

**Files:**
- Create: `src/lib/services/applicationService.ts`
- Test: `tests/applicationService.test.ts`

**Interfaces:**
- Consumes: `ApplicationsRepo`(Task3)、`ConsumersRepo`(Task4)、`AuditRepo`(Task5)、`ConsumerService`(Task7)、`computeExpiresAt`(Task2)。
- Produces:
  - `class ApplicationService { constructor(deps:{applications;consumers;consumerService;audit;clock:()=>string;codeGen:()=>string;tz:string}); submit(input:NewApplication):{id:number;applyCode:string}; approve(id:number, admin:string):Promise<{credential:string;consumerName:string}>; reject(id:number, admin:string, reason:string):void; cancel(applyCode:string):void; getStatus(applyCode:string):{status:string;business_system:string;validity_type:string;expires_at:string|null;credential_mask:string|null}|null }`
  - `submit`：`codeGen()` 生成不可预测 8 位短码（base32，去易混字符），落 `pending` + 审计 `submit`。
  - `approve`：校验 `status==='pending'` 否则抛 `InvalidStateError`；调 `consumerService.issue` → 成功后 `applications.setDecision('approved', ...)` + 审计 `approve`；**issue 抛错则申请保持 pending**（不 setDecision），错误上抛（Review Focus #1）。
  - `reject`：校验 pending → setDecision('rejected', reason) + 审计。
  - `cancel`：按 code 取，校验 pending → setDecision('cancelled') + 审计。
  - `getStatus`：按 code 取；无则 null；**返回值绝不含明文 credential**（Review Focus #5）；若已发放，附 `credential_mask` 与 `expires_at`（从 consumers 取）。

- [ ] **Step 1: 写失败测试** `tests/applicationService.test.ts`

```ts
import { openDb } from '../src/lib/db'
import { ApplicationsRepo } from '../src/lib/db/applications.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { ApplicationService } from '../src/lib/services/applicationService'
const input:any = { applicant_name:'张', applicant_empno:'E1', business_system:'订单助手', scenario:'s', models:['qwen-turbo'], remark:'', validity_type:'short', valid_from:'2026-10-10', valid_to:'2026-10-20' }
function mk(issueImpl:any){ const db=openDb(':memory:'); const cons=new ConsumersRepo(db)
  const svc=new ApplicationService({ applications:new ApplicationsRepo(db), consumers:cons, audit:new AuditRepo(db), clock:()=>'2026-10-10T00:00:00.000Z', codeGen:()=>'ABCD1234', tz:'Asia/Shanghai',
    consumerService:{ issue:issueImpl, revoke:async()=>{}, renew:()=>{}, expire:async()=>{} } as any })
  return {svc,db,cons} }
test('submit 落 pending 并返回 applyCode', () => {
  const {svc,db}=mk(async()=>({credential:'sk-x',consumerName:'agent-7'}))
  const r = svc.submit(input); expect(r.applyCode).toBe('ABCD1234')
  expect(new ApplicationsRepo(db).getByCode('ABCD1234')!.status).toBe('pending')
})
test('approve 成功→approved, 返回明文一次', async () => {
  const {svc,db}=mk(async()=>({credential:'sk-plain',consumerName:'agent-订单助手-7'}))
  const {id}=svc.submit(input); const r=await svc.approve(id,'admin')
  expect(r.credential).toBe('sk-plain'); expect(new ApplicationsRepo(db).getById(id)!.status).toBe('approved')
})
test('approve 时 issue 抛错→保持 pending', async () => {
  const {svc,db}=mk(async()=>{throw new Error('console down')})
  const {id}=svc.submit(input); await expect(svc.approve(id,'admin')).rejects.toThrow('console down')
  expect(new ApplicationsRepo(db).getById(id)!.status).toBe('pending')
})
test('非 pending 再 approve 抛 InvalidStateError', async () => {
  const {svc}=mk(async()=>({credential:'sk-p',consumerName:'n'}))
  const {id}=svc.submit(input); await svc.approve(id,'admin')
  await expect(svc.approve(id,'admin')).rejects.toThrow()
})
test('getStatus 不含明文, 含掩码', async () => {
  const {svc,cons,db}=mk(async(app:any)=>{ cons.insert({application_id:app.id,consumer_name:'agent-7',credential_mask:'sk-****1234',validity_type:'short',status:'active',issued_at:'t',expires_at:'2026-10-20T15:59:59.000Z',higress_synced:1}); return {credential:'sk-plain',consumerName:'agent-7'} })
  const {applyCode}=svc.submit(input); const id=new ApplicationsRepo(db).getByCode(applyCode)!.id; await svc.approve(id,'admin')
  const st=svc.getStatus(applyCode)!; expect(JSON.stringify(st)).not.toContain('sk-plain'); expect(st.credential_mask).toBe('sk-****1234')
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/applicationService.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 `applicationService.ts`** — 定义并导出 `InvalidStateError`；`codeGen` 默认实现放 `src/lib/code.ts`（`crypto.randomBytes`→base32 8 位，去 `0O1lI`）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: ApplicationService(提交/审批/驳回/撤回/查状态)"`

---

### Task 9: 管理员认证（登录 + JWT + 守卫）

**Files:**
- Create: `src/lib/services/authService.ts`, `src/lib/auth/guard.ts`
- Test: `tests/authService.test.ts`

**Interfaces:**
- Produces:
  - `login(username:string, password:string, cfg:{adminUsername;adminPassword;jwtSecret}):Promise<string|null>` → 匹配返回 JWT（jose，`sub=username`，12h 过期），否则 null。
  - `verifyToken(token:string, secret:string):Promise<{sub:string}|null>` → 无效/过期返回 null。
  - `requireAdmin(request:Request, secret:string):Promise<{sub:string}|Response>` → 从 `Authorization: Bearer` 校验，失败返回 `401 Response`。

- [ ] **Step 1: 写失败测试** `tests/authService.test.ts`

```ts
import { login, verifyToken } from '../src/lib/services/authService'
const cfg={adminUsername:'a',adminPassword:'b',jwtSecret:'s'}
test('正确凭据→可验证的 JWT; 错误→null', async () => {
  const t = await login('a','b',cfg); expect(t).toBeTruthy()
  expect((await verifyToken(t!,'s')).sub).toBe('a')
  expect(await login('a','wrong',cfg)).toBeNull()
  expect(await verifyToken('garbage','s')).toBeNull()
})
```

- [ ] **Step 2: 运行确认失败** — 预期 FAIL。
- [ ] **Step 3: 实现 `authService.ts` + `guard.ts`**（jose `SignJWT`/`jwtVerify`）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: 管理员登录+JWT+守卫"`

---

### Task 10: Reaper（到期扫描 + 失效 + 防重入）

**Files:**
- Create: `src/lib/reaper/reaper.ts`
- Test: `tests/reaper.test.ts`

**Interfaces:**
- Consumes: `ConsumersRepo`(Task4)、`ConsumerService.expire`(Task7)。
- Produces:
  - `class Reaper { constructor(deps:{consumers;consumerService;clock:()=>string}); scanAndExpire():Promise<number>; start(intervalMin:number):void; stop():void }`
  - `scanAndExpire`：`listActiveShortExpired(now)` → 逐条 `consumerService.expire(c,'system-reaper')`；单条失败 catch 后继续（不中断整批）；返回成功失效数；**in-flight 锁**：正在跑时再次调用直接返回 0（不并发）。
  - `start`：node-cron `*/intervalMin * * * *` 调 `scanAndExpire`；`stop` 停止任务。

- [ ] **Step 1: 写失败测试** `tests/reaper.test.ts`

```ts
import { openDb } from '../src/lib/db'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { Reaper } from '../src/lib/reaper/reaper'
function setup(rows:any[], expireImpl:any){ const db=openDb(':memory:'); const cons=new ConsumersRepo(db); rows.forEach((r,i)=>cons.insert({application_id:i+1,consumer_name:r.name,credential_mask:'m',validity_type:r.vt??'short',status:'active',issued_at:'t',expires_at:r.exp,higress_synced:1})); return {cons, reaper:new Reaper({consumers:cons,consumerService:{expire:expireImpl} as any,clock:()=>'2026-10-10T00:00:00.000Z'})} }
test('只失效过期短期, 跳过长期与未过期', async () => {
  const expired:string[]=[]
  const {reaper}=setup([{name:'a',exp:'2026-10-01T00:00:00.000Z'},{name:'b',exp:'2026-12-01T00:00:00.000Z'},{name:'c',exp:null,vt:'long'}], async(c:any)=>{expired.push(c.consumer_name)})
  const n=await reaper.scanAndExpire(); expect(n).toBe(1); expect(expired).toEqual(['a'])
})
test('单条失败不中断整批', async () => {
  const {reaper}=setup([{name:'a',exp:'2026-10-01T00:00:00.000Z'},{name:'b',exp:'2026-10-02T00:00:00.000Z'}], async(c:any)=>{ if(c.consumer_name==='a') throw new Error('down') })
  const n=await reaper.scanAndExpire(); expect(n).toBe(1)
})
test('in-flight 锁: 并发第二次调用返回0', async () => {
  let release:()=>void; const gate=new Promise<void>(r=>release=r)
  const {reaper}=setup([{name:'a',exp:'2026-10-01T00:00:00.000Z'}], async()=>{await gate})
  const p1=reaper.scanAndExpire(); const p2=reaper.scanAndExpire(); release!()
  expect(await p2).toBe(0); await p1
})
```

- [ ] **Step 2: 运行确认失败** — 预期 FAIL。
- [ ] **Step 3: 实现 `reaper.ts`**（Review Focus #3）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: Reaper(到期扫描+失效+防重入)"`

---

### Task 11: Prometheus 客户端 + MetricsService（含自然月分桶）

**Files:**
- Create: `src/lib/metrics/prometheusClient.ts`, `src/lib/metrics/metricsService.ts`
- Test: `tests/prometheusClient.test.ts`, `tests/metricsService.test.ts`

**Interfaces:**
- Produces:
  - `class PrometheusClient { constructor(opts:{baseUrl;fetchImpl?:typeof fetch}); query(promql:string, time?:string):Promise<any>; queryRange(promql:string, start:string, end:string, step:string):Promise<any> }` → `GET {baseUrl}/api/v1/query[_range]`。测试假 fetch **回放 Task 0 抓取的 `tests/fixtures/prom-*.json`**（真实响应形状）。
  - `type Granularity='hour'|'day'|'week'|'month'`
  - `buildConsumerExpr(metric:string, consumerName:string, window:string, groupBy?:'ai_model'|'ai_route'):string` → 生成 `sum(increase(metric{ai_consumer="name"}[window]))` 或带 `by (...)`。
  - `monthBuckets(daily:{ts:string;value:number}[]):{month:'YYYY-MM';total:number}[]`（**纯函数**，按 UTC 月分组求和）。
  - `class MetricsService { constructor(deps:{prom;consumers;applications}); consumerSummary(name:string, window:string):Promise<UsageSummary>; consumerByModel(name:string, window:string):Promise<{model;input;output}[]>; consumerTimeseries(name:string, g:Granularity, start:string, end:string):Promise<{ts;input;output}[]>; overviewTopN(window:string, n:number):Promise<{consumerName;total}[]>; overviewByBusinessSystem(window:string):Promise<{businessSystem;total}[]> }`
  - `UsageSummary { inputToken;outputToken;requests;avgFirstTokenMs:number|null;avgServiceMs:number|null }`。
  - 窗口映射：`month` 默认滚动 `30d`；自然月视图 = `consumerTimeseries(...,'day',...)` 后 `monthBuckets`。

- [ ] **Step 1: 写失败测试**

```ts
// tests/prometheusClient.test.ts
import { PrometheusClient } from '../src/lib/metrics/prometheusClient'
test('query 打 /api/v1/query 且 url 编码 promql', async () => {
  let seen:any; const f=(async(u:any)=>{seen=u; return {ok:true,status:200,json:async()=>({data:{resultType:'vector',result:[]}})}}) as any
  await new PrometheusClient({baseUrl:'http://p',fetchImpl:f}).query('up')
  expect(seen).toContain('http://p/api/v1/query?'); expect(decodeURIComponent(seen)).toContain('query=up')
})
// tests/metricsService.test.ts
import { buildConsumerExpr, monthBuckets } from '../src/lib/metrics/metricsService'
test('buildConsumerExpr 生成 increase + by 分组', () => {
  expect(buildConsumerExpr('route_upstream_model_consumer_metric_input_token','agent-x','30d')).toBe('sum(increase(route_upstream_model_consumer_metric_input_token{ai_consumer="agent-x"}[30d]))')
  expect(buildConsumerExpr('m','agent-x','7d','ai_model')).toBe('sum by (ai_model) (increase(m{ai_consumer="agent-x"}[7d]))')
})
test('monthBuckets 按自然月求和', () => {
  const out = monthBuckets([{ts:'2026-09-30T00:00:00Z',value:5},{ts:'2026-10-01T00:00:00Z',value:2},{ts:'2026-10-15T00:00:00Z',value:3}])
  expect(out).toEqual([{month:'2026-09',total:5},{month:'2026-10',total:5}])
})
```

- [ ] **Step 2: 运行确认失败** — `npx vitest run tests/prometheusClient.test.ts tests/metricsService.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现两个文件** — `consumerSummary` 对 5 个指标各发一次 `query` 并解析标量；`overviewTopN` 用 `topk(n, sum by (ai_consumer)(increase(..._input_token[window])) + sum by (ai_consumer)(increase(..._output_token[window])))` 或分别查后应用层合并（择一实现，测试覆盖合并逻辑）；`overviewByBusinessSystem` 把 `ai_consumer` → consumers.repo → applications.business_system 应用层聚合。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: Prometheus 客户端 + MetricsService(滚动月/自然月/按模型/TopN/按业务系统)"`

---

### Task 12: 申请人 API 路由（提交 + 查状态）

**Files:**
- Create: `src/app/api/applications/route.ts`（POST）, `src/app/api/applications/status/route.ts`（GET ?code=）
- Create: `src/lib/deps.ts`（组装单例：config→db→repos→services，供 route 复用）
- Test: `tests/api.applications.test.ts`

**Interfaces:**
- Consumes: `ApplicationService`(Task8)、`ModelCatalogRepo`(Task5)、`loadConfig/openDb`(Task1)。
- Produces:
  - `POST /api/applications` body = `NewApplication`（models 必须是 model_catalog 中 enabled 的 key，否则 400）→ 201 `{applyCode}`。
  - `GET /api/applications/status?code=` → 200 `getStatus()` 结果；无则 404。**不返回明文**。
  - `src/lib/deps.ts` 导出 `getDeps()` 惰性单例（`globalThis` 缓存，避免热重载多实例）。

- [ ] **Step 1: 写失败测试** `tests/api.applications.test.ts`（直接调用 route 的 `POST`/`GET` 函数，注入 `Request`）

```ts
import { POST } from '../src/app/api/applications/route'
import { GET } from '../src/app/api/applications/status/route'
test('POST 合法申请→201+applyCode; 未知 model→400', async () => {
  const ok = await POST(new Request('http://x/api/applications',{method:'POST',body:JSON.stringify({applicant_name:'张',applicant_empno:'E1',business_system:'订单助手',scenario:'s',models:['qwen-turbo'],remark:'',validity_type:'short',valid_from:'2026-10-10',valid_to:'2026-10-20'})}) as any)
  expect(ok.status).toBe(201); expect((await ok.json()).applyCode).toBeTruthy()
  const bad = await POST(new Request('http://x/api/applications',{method:'POST',body:JSON.stringify({applicant_name:'张',applicant_empno:'E1',business_system:'b',scenario:'s',models:['不存在'],remark:'',validity_type:'long',valid_from:null,valid_to:null})}) as any)
  expect(bad.status).toBe(400)
})
```
> 测试前置：在 `deps` 初始化时用一个临时 sqlite 文件并预置 `model_catalog` 含 `qwen-turbo`（可通过 `SQLITE_PATH` env + 迁移后 seed，或在测试里直接 `getDeps()` 后 `modelCatalog.upsert`）。

- [ ] **Step 2: 运行确认失败** — 预期 FAIL。
- [ ] **Step 3: 实现 `deps.ts` + 两个 route**（薄适配：解析 body → service → NextResponse）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: 申请人 API(提交/查状态)"`

---

### Task 13: 管理员 API 路由（登录/审批/消费者/续期/失效/模型/统计/总览）

**Files:**
- Create: `src/app/api/admin/login/route.ts`
- Create: `src/app/api/admin/applications/route.ts`（GET pending）, `.../applications/[id]/approve/route.ts`, `.../applications/[id]/reject/route.ts`
- Create: `src/app/api/admin/consumers/route.ts`（GET list）, `.../consumers/[id]/revoke/route.ts`, `.../consumers/[id]/renew/route.ts`, `.../consumers/[id]/metrics/route.ts`
- Create: `src/app/api/admin/models/route.ts`（GET/POST）, `.../models/[id]/route.ts`（PATCH enabled）
- Create: `src/app/api/admin/overview/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: 全部 services + `requireAdmin`(Task9) + `MetricsService`(Task11)。
- Produces（除 `login` 外全部经 `requireAdmin` 守卫，未带/无效 token → 401）：
  - `POST /api/admin/login` `{username,password}` → 200 `{token}` / 401。
  - `GET /api/admin/applications?status=pending` → 列表。
  - `POST /api/admin/applications/[id]/approve` → 200 `{credential,consumerName}`（**明文仅此一次**）/ 409（非 pending）。
  - `POST /api/admin/applications/[id]/reject` `{reason}` → 200。
  - `GET /api/admin/consumers` → 全部 consumer（含 mask/status/expires_at）。
  - `POST /api/admin/consumers/[id]/revoke` → 200；`.../renew` `{validTo}` → 200。
  - `GET /api/admin/consumers/[id]/metrics?window=&granularity=` → MetricsService 聚合结果。
  - `GET/POST /api/admin/models`、`PATCH /api/admin/models/[id]` → 目录读写。
  - `GET /api/admin/overview?window=` → `{topN, byBusinessSystem, expiringSoon}`。

- [ ] **Step 1: 写失败测试** `tests/api.admin.test.ts`（覆盖守卫 + 审批返回明文一次 + 409）

```ts
import { POST as login } from '../src/app/api/admin/login/route'
import { POST as approve } from '../src/app/api/admin/applications/[id]/approve/route'
test('未带 token 的管理接口→401', async () => {
  const r = await approve(new Request('http://x/api/admin/applications/1/approve',{method:'POST'}) as any, {params:{id:'1'}} as any)
  expect(r.status).toBe(401)
})
test('登录→token; 带 token 审批 pending→200+credential', async () => {
  // 先经申请人 API 或 service 造一条 pending, 再 login 取 token, 带 Authorization 审批
  // 断言 200 且响应体含 credential（明文一次），二次审批→409
})
```
> 第二条测试需先 seed 一条 pending 申请（用 `getDeps()` 的 `applicationService.submit`），并在 model_catalog 预置模型。

- [ ] **Step 2: 运行确认失败** — 预期 FAIL。
- [ ] **Step 3: 实现所有 admin route**（每个都先 `requireAdmin`；approve 复用 `ApplicationService.approve`）。
- [ ] **Step 4: 运行确认通过** — 预期 PASS。
- [ ] **Step 5: Commit** — `git commit -am "feat: 管理员 API(登录/审批/消费者/续期/失效/模型/统计/总览)"`

---

### Task 14: 前端页面（申请门户 + 管理端）

**Files:**
- Create: `src/app/page.tsx`（申请门户：表单 + 凭 apply_code 查状态）
- Create: `src/app/admin/login/page.tsx`, `src/app/admin/page.tsx`（审批队列 + 总览）, `src/app/admin/consumers/page.tsx`, `src/app/admin/consumers/[id]/page.tsx`（详情 + 图表）, `src/app/admin/models/page.tsx`
- Create: `src/app/components/*`（申请表单、审批表、消费者表、用量图表用轻量图表库如 recharts）
- Test: `tests/smoke.build.test.ts`（或直接以 `next build` 作为验证步骤）

**Interfaces:**
- Consumes: Task12/13 的 API。
- Produces: 页面通过 `fetch` 调本地 API；管理端把 JWT 存 `localStorage`，请求带 `Authorization: Bearer`；审批成功页**一次性展示 credential**（提示仅显示一次）。

- [ ] **Step 1: 实现申请门户页** — 表单字段严格照 spec 4.1；模型多选来自 `GET /api/admin/models`（或新增一个公开只读 `GET /api/models?enabled=1`，二选一，实现时定）；提交后显示 `apply_code`；查状态框输入 code → 展示状态/掩码/到期。
- [ ] **Step 2: 实现管理端页面** — 登录、审批队列（通过/驳回，通过后弹一次性 Key）、消费者总览（失效/续期）、详情页（用量图表：趋势折线含粒度切换、按模型分布、月视图、TopN、按业务系统、即将到期）、模型目录管理。
- [ ] **Step 3: 验证构建** — Run `npm run build`，Expected: 构建成功、无类型错误。
- [ ] **Step 4: 手动冒烟** — Run `npm run dev`，浏览器走通"提交→审批→拿Key→查状态→看用量→续期→失效"全链路（用 `RunPreview`）。
- [ ] **Step 5: Commit** — `git commit -am "feat: 前端(申请门户+管理端+用量图表)"`

---

### Task 15: 打包与 K8s 部署清单

**Files:**
- Create: `Dockerfile`（多阶段：deps→build→runtime，node:20-alpine）
- Create: `deploy/deployment.yaml`（单副本 + PVC 挂载 SQLITE_PATH 目录 + env/Secret）、`deploy/service.yaml`、`deploy/secret.example.yaml`、`deploy/pvc.yaml`、`deploy/configmap.yaml`
- Create: `README.md`（部署步骤、env 说明、前置：启用 ai-proxy/ai-statistics、Prometheus 地址、Console 凭证）

**Interfaces:**
- Consumes: 全部 env（spec 第 9 节）。
- Produces: 可 `kubectl apply` 的清单；Deployment `replicas: 1`（Reaper 内嵌，单副本是硬约束）。

- [ ] **Step 1: 写 Dockerfile** — 多阶段构建，产物 `.next/standalone`（`next.config.mjs` 开 `output:'standalone'`）。
- [ ] **Step 2: 写 K8s 清单** — Deployment（单副本、PVC 挂 `/data`、`SQLITE_PATH=/data/app.sqlite`、envFrom Secret/ConfigMap）、Service、PVC(ReadWriteOnce)、Secret 示例、ConfigMap。
- [ ] **Step 3: 验证清单** — Run `kubectl apply --dry-run=client -f deploy/`（或 `kubeval`/`kubectl kustomize`），Expected: 无 schema 错误。
- [ ] **Step 4: 写 README** — 覆盖 spec 第 2 节前置条件（ai-proxy+ai-statistics 启用、Prometheus、Console 凭证）与运维注意（单副本、retention）。
- [ ] **Step 5: Commit** — `git commit -am "chore: Dockerfile + K8s 清单 + README"`

---

## Self-Review

**1. Spec coverage：**
- 架构/组件(§3)→Task0/1/6/7/10/11/12/13/15；数据模型(§4)→Task1(schema)/3/4/5；认证与Key交付(§5)→Task8/9/13/14；到期失效(§6)→Task2/4/7/10；审批流程(§7)→Task8/13/14；Token统计(§8)→Task11/13/14；技术栈配置(§9)→Task1/15；假设与风险(§10)→**Task0(本地真实 Higress 契约校准，把假设验证掉并固化 fixture)**/7(409自愈)/10(单副本)。均有对应任务。
- 通知(§7.4，可选默认关)：未在任务中实现——符合 spec"默认关、可选"。若要做，作为后续独立任务，不阻塞 MVP。

**2. Step scan：** 每个代码步给了签名/文件/spec 固定值，测试步给了断言，验证步给了命令与预期。无"处理边界情况"类空泛步。

**3. Type consistency：** `ApplicationRow/NewApplication`(T3)、`ConsumerRow`(T4)、`ModelRow`(T5)、`HigressConsoleClient`+`ConsumerConflictError`(T6)、`ConsumerService.issue/revoke/renew/expire`(T7)、`ApplicationService.submit/approve/reject/cancel/getStatus`+`InvalidStateError`(T8)、`Reaper.scanAndExpire/start/stop`(T10)、`MetricsService`/`monthBuckets`/`buildConsumerExpr`(T11) 在下游任务(T12/13/14)引用一致。

**4. Review Focus：** #1→T7/T8 测试；#2→T7(409)测试；#3→T10(in-flight+404)测试；#4→T4/T10 测试；#5→T8(getStatus 不含明文)测试 + T13(401 守卫)测试；#6→T2 测试。均已落到对应任务。

**5. Proportion：** 计划以签名 + 测试断言为主，未贴实现体（除少量必要算法说明），长度与 spec 相当，非逐行转录。
