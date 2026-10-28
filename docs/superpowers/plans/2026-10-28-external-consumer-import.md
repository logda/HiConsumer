# 外部消费者接入管控台（仅用量归属展示）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 管理员可把 Higress 上已存在的消费者「认领」为只读外部系统，使其用量在数据看板从「未知」桶归入系统行并可下钻。

**Architecture:** `business_systems` / `consumers` 各加 `origin` 列（schema v1→v2 仅加列迁移）；外部消费者以 `status='active'`、`credential=NULL`、`sync_state='synced'` 落表，看板读路径（`getByConsumerName → system_id`）零改动即生效；所有写路径（申请/授权/撤销/停用同步）按 `origin='external'` 显式短路。

**Tech Stack:** Next.js 14 App Router / TypeScript strict / better-sqlite3 / zod / Vitest。

**Spec:** `docs/superpowers/specs/2026-10-27-external-consumer-import-design.md`（执行者须同时阅读 spec 与本计划）

## Global Constraints

- 外部系统**永久只读**：不生成/揭示 Key、不管理模型权限、不做到期回收；停用仅本地语义，绝不动网关（spec §1 边界、§5）。
- 外部消费者的 `consumer_name` 必须使用 Higress 原名（与 `ai_consumer` 标签精确一致），**不套用** `agent-<slug>` 生成规则（spec §3.3）。
- 迁移守卫哲学不变：仅白名单加列迁移 v1→v2；`user_version=0` 旧库、`>2` 未知版本、有版本号却无表 → 仍 fail-fast 抛错（spec §3.2）。
- `REQUIRED_SCHEMA_VERSION = 2`；`schema.sql` 直接包含 origin 列（全新库一步到位）。
- 事务内不调网关、导入不触发任何同步（spec §4.2）。
- 路径别名 `@/*` → `src/*`；DB 访问只在 `*.repo.ts`；Route Handler 薄适配；前后端共享 Zod schema（AGENTS.md 代码风格）。
- 导入冲突（消费者已认领 / 系统编码已存在）→ HTTP 409；schema 校验失败 → 400；未授权 → 401；Console 异常 → 502（spec §4）。
- 每个任务提交遵循 Conventional Commits；合并前 `make ci` 全绿。

## Review Focus

1. **半迁移状态重开**：加列执行到一半（如进程中断）后重开 openDb，须幂等补列而非报错重复列 → Task 1 测试「v1→v2 迁移幂等」。
2. **停用外部系统误动网关**：disable 外部系统若走 `markRevoked` + 同步，会把外部消费者从网关删除、打断其业务 → Task 2 测试「停用外部系统不 markRevoked 不触发同步」+ Task 4 测试「syncConsumers 跳过 external」。
3. **外部系统被授权/申请**：任何 grant 写入都会让同步机器开始管理外部身份的准入名单 → Task 2 测试「submit / adminUpsertGrant / adminRevoke 对外部系统拒绝」。
4. **公开门户挂单到外部系统**：申请人把申请挂到外部系统会绕过只读边界 → Task 3 测试「GET /api/systems 不含外部系统」。
5. **Console 列表脏数据**：`listConsumers()` 返回条目缺 `name` 或为非对象时不得崩溃 → Task 3 测试「列表接口跳过无 name 条目」。

---

### Task 1: schema v2 加列迁移 + repo 透出 origin

**Files:**
- Modify: `src/lib/db/index.ts`（版本守卫与迁移，现 66 行全文件）
- Modify: `src/lib/db/schema.sql`（`business_systems`、`consumers` 两个 CREATE TABLE 各加 origin 列）
- Modify: `src/lib/db/systems.repo.ts`
- Modify: `src/lib/db/consumers.repo.ts`
- Create: `tests/fixtures/schema-v1.sql`（v1 schema 快照，供迁移测试建旧库）
- Test: `tests/db.test.ts`、`tests/systems.repo.test.ts`、`tests/consumers.repo.test.ts`

**Interfaces:**
- Consumes: 现有 `openDb(path): DB`、`SystemsRepo.insert(s: NewSystem, nowIso): number`、`ConsumersRepo.reserve(c: NewConsumer): number`。
- Produces（后续任务依赖）:
  - `export type SystemOrigin = 'platform' | 'external'`（systems.repo.ts）；`SystemRow.origin: SystemOrigin`；`NewSystem.origin?: SystemOrigin`（insert 写入，默认 `'platform'`）。
  - `export type ConsumerOrigin = 'platform' | 'external'`（consumers.repo.ts）；`ConsumerRow.origin: ConsumerOrigin`；`NewConsumer.origin?: ConsumerOrigin`（reserve 写入，默认 `'platform'`）。
  - `REQUIRED_SCHEMA_VERSION = 2`（db/index.ts，值变更）。

- [ ] **Step 1: 制作 v1 schema 快照 fixture**

把当前 `src/lib/db/schema.sql` 的完整内容复制为 `tests/fixtures/schema-v1.sql`（即不含 origin 列的 v1 结构；fixture 是历史快照，之后不随 schema.sql 演进）。

- [ ] **Step 2: 写迁移失败测试（tests/db.test.ts 追加 describe）**

测试名与断言（复用文件内既有的临时文件建库辅助方式；若无则用 `mkdtempSync` + 文件路径）：

```ts
// 1) v1 库 → openDb 自动升 v2：存量行保留且 origin 默认 'platform'
//    建库：new Database(file); exec(readFileSync('tests/fixtures/schema-v1.sql'));
//    pragma user_version=1; INSERT 一条 business_systems 与一条 consumers（按 v1 列）; 关闭。
//    重开 openDb(file)：不抛错；user_version===2；
//    SELECT origin FROM business_systems → 'platform'；consumers 同。
// 2) 幂等重开：对已迁移库再次 openDb → 不抛错、user_version 仍为 2。
// 3) 半迁移幂等：建 v1 库后手工只加 business_systems.origin 列（user_version 仍=1），
//    openDb → 不抛错，consumers.origin 被补上，user_version===2。
// 4) 全新库：openDb(':memory:') → user_version===2 且两表含 origin 列（PRAGMA table_info）。
// 5) fail-fast 保持：user_version=0 且有表 → 抛「不兼容」；user_version=3 → 抛「不兼容」；
//    user_version=1 但无 business_systems 表 → 抛「状态异常」。
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/db.test.ts`
Expected: 新增用例 FAIL（当前 `REQUIRED_SCHEMA_VERSION=1`，v1 库直接通过、无 origin 列）。

- [ ] **Step 4: 实现迁移与 schema/repo 变更**

`src/lib/db/index.ts`：
- `REQUIRED_SCHEMA_VERSION` 改为 `2`，更新其 doc 注释（v1→v2 为仅加列的兼容迁移）。
- 新增私有函数 `columnExists(db: DB, table: string, column: string): boolean`（`PRAGMA table_info(${table})` 查 `name`）。
- 新增私有函数 `migrate(db: DB, from: number): void`：`from === 1` 时对 `business_systems`、`consumers` 各执行（列不存在才执行，保证幂等）：

```sql
ALTER TABLE <table> ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
  CHECK (origin IN ('platform','external'));
```

  然后 `db.pragma('user_version = 2')`。`from` 为其他值 → 抛既有「版本不兼容」错误。
- `openDb` 尾部判定改为：`currentVersion === REQUIRED_SCHEMA_VERSION` → 直接复用；`currentVersion === 1` → `migrate(db, 1)` 后返回；其余 → 抛版本不兼容（保留原错误文案格式）。

`src/lib/db/schema.sql`：两个 CREATE TABLE 在 `status` 列之后各加一行（含中文注释「来源：platform 平台创建 / external 外部接入只读」）：
`origin TEXT NOT NULL DEFAULT 'platform' CHECK (origin IN ('platform','external')),`

`systems.repo.ts` / `consumers.repo.ts`：按 Produces 声明加类型与字段；`insert` / `reserve` 的 INSERT 语句加 `origin` 列，绑定值 `s.origin ?? 'platform'` / `c.origin ?? 'platform'`。`listAll`（consumers）投影列清单补 `origin`。

- [ ] **Step 5: 运行全部 DB/repo 测试确认通过**

Run: `npx vitest run tests/db.test.ts tests/systems.repo.test.ts tests/consumers.repo.test.ts`
Expected: 全部 PASS（repo 测试可顺带各加一条断言：insert/reserve 不传 origin 时行值为 `'platform'`，传 `'external'` 时正确落库）。

- [ ] **Step 6: 全量测试 + 类型检查（迁移影响所有开库测试）**

Run: `npx tsc --noEmit && npm test`
Expected: 全绿。若既有测试因 `SystemRow`/`ConsumerRow` 新增字段断言过严而失败，按「新字段默认 platform」修正断言。

- [ ] **Step 7: Commit**

```bash
git add src/lib/db tests/db.test.ts tests/systems.repo.test.ts tests/consumers.repo.test.ts tests/fixtures/schema-v1.sql
git commit -m "feat(db): schema v2 加列迁移，systems/consumers 透出 origin"
```

---

### Task 2: ApplicationService 导入建档 + 写路径守卫

**Files:**
- Modify: `src/lib/validation/applicationSchema.ts`（尾部追加）
- Modify: `src/lib/services/applicationService.ts`（`submit` ≈L150 事务内、`adminRevoke` ≈L370、`adminUpsertGrant` ≈L445、`disableSystem` ≈L547、`restoreSystem` ≈L574，及新方法）
- Test: `tests/applicationService.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `NewSystem.origin` / `NewConsumer.origin`；既有 `normalizeSystemCode(raw): string`、`BusinessRuleError`、`AuditRepo.log`。
- Produces:
  - `export const externalImportSchema`（applicationSchema.ts）：`z.object({ consumer_name: z.string().trim().min(1, 'consumer_name 必填').max(100, 'consumer_name 过长'), system_code/name/owner_name/owner_empno: 复用 newSystemSchema.shape })`；`export type ExternalImportInput = z.infer<typeof externalImportSchema>`。
  - `ApplicationService.importExternalConsumer(input: ExternalImportInput, admin: string): { id: number }`（同步方法，单事务，不调网关不触发同步）。

- [ ] **Step 1: 写失败测试（tests/applicationService.test.ts 追加 describe「外部消费者导入与只读守卫」）**

复用文件内既有 setup（内存库 + repos + stub sync）。用例与断言：

```ts
// 1) 导入成功：importExternalConsumer({consumer_name:'ext-agent', system_code:' ext1 ',
//    name:'外部系统', owner_name:'王', owner_empno:'E1'}, 'admin')
//    → 系统行 origin='external', status='active', system_code='EXT1'；
//      消费者行 origin='external', status='active', credential=null, credential_mask=null,
//      sync_state='synced', desired_version=0, synced_version=0；
//      audit_logs 有 action='import_external_consumer'；sync stub 零调用。
// 2) 重复认领：同名再导 → 抛 BusinessRuleError（消息含「已接入」）。
// 3) 编码冲突：不同 consumer_name + 相同 system_code → 抛 BusinessRuleError（消息含「编码已存在」）。
// 4) submit 拒绝：对外部系统 submit add 申请 → 抛 BusinessRuleError（消息含「外部接入系统」）。
// 5) adminUpsertGrant 拒绝 → 同上；adminRevoke 拒绝 → 同上。
// 6) disableSystem：外部系统停用成功（status='disabled'、审计落库），但消费者仍
//    status='active'、sync_state='synced'（未 markRevoked），sync stub 零调用。
// 7) restoreSystem：恢复为 active，消费者状态不变，sync stub 零调用。
// 8) 平台系统回归：disableSystem 对 origin='platform' 系统仍 markRevoked 且触发 sync（对照既有用例）。
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/applicationService.test.ts`
Expected: 新用例 FAIL（`importExternalConsumer` 不存在；守卫未加，4/5/6 会走原逻辑）。

- [ ] **Step 3: 实现 schema、导入方法与守卫**

`applicationSchema.ts` 追加：

```ts
export const externalImportSchema = z.object({
  consumer_name: z.string().trim().min(1, 'consumer_name 必填').max(100, 'consumer_name 过长'),
  ...newSystemSchema.shape,
})
export type ExternalImportInput = z.infer<typeof externalImportSchema>
```

`applicationService.ts`：
- 模块级常量：`const EXTERNAL_READONLY_MSG = '外部接入系统不支持权限管理'`。
- 新方法 `importExternalConsumer`（放在 `adminCreateSystem` 之后）：单事务内 ① `consumers.getByConsumerName(name)` 命中 → `BusinessRuleError('该消费者已接入或已由平台管理: '+name)`；② `normalizeSystemCode` + `getByCode` 命中 → `BusinessRuleError('系统编码已存在: '+code)`；③ `systems.insert({..., status:'active', origin:'external'})`；④ `consumers.reserve({system_id, consumer_name, status:'active', origin:'external', created_at:now})` 后紧跟 `consumers.markSynced(cid, now)`（desired=0 下 markSynced 即置 synced 且不动版本）；⑤ 审计 `action:'import_external_consumer'`, `target_type:'system'`, `target_id:newId`, `detail:{consumer_name, system_code:code, name}`。返回 `{ id: newId }`。
- 守卫：`submit` 事务内取到 system 后、`adminUpsertGrant` 与 `adminRevoke` 事务内 `getById` 后，加 `if (system.origin === 'external') throw new BusinessRuleError(EXTERNAL_READONLY_MSG)`（adminRevoke 放在「系统不存在」判定之后、消费者判定之前）。
- `disableSystem`：`markRevoked` 一行改为仅 `system.origin !== 'external'` 时执行；末尾 `triggerSync` 同样仅对非外部系统调用。审计 detail 加 `origin: system.origin`。
- `restoreSystem`：`reactivate` 一行与末尾 `triggerSync` 同样按 origin 短路。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/applicationService.test.ts && npx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/lib/validation/applicationSchema.ts src/lib/services/applicationService.ts tests/applicationService.test.ts
git commit -m "feat(service): 外部消费者导入建档与外部系统只读守卫"
```

---

### Task 3: API 路由（列表 / 导入 / 门户过滤 / 详情透出）

**Files:**
- Create: `src/app/api/admin/external-consumers/route.ts`（GET 可认领列表）
- Create: `src/app/api/admin/external-consumers/import/route.ts`（POST 导入）
- Modify: `src/app/api/systems/route.ts`（公开下拉过滤 external）
- Modify: `src/app/api/admin/systems/[id]/route.ts:28-42`（consumer 投影补 `origin: consumerRow.origin`）
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `deps.console.listConsumers(): Promise<unknown[]>`（既有）、`deps.consumers.getByConsumerName(name)`、Task 2 的 `externalImportSchema` 与 `importExternalConsumer`、既有 `admin(request)` 守卫与 `isBusinessRuleError`。
- Produces:
  - `GET /api/admin/external-consumers` → 200 `{ consumers: [{ name: string }] }`；未授权 401；Console 异常 502 `{error:'拉取网关消费者列表失败'}`。
  - `POST /api/admin/external-consumers/import` → 201 `{id}`；400（JSON/schema）；409（BusinessRuleError 冲突）；401。
  - `GET /api/systems` 响应形状不变，仅不再包含 external 系统。

- [ ] **Step 1: 写失败测试（tests/api.admin.test.ts 追加 describe）**

复用文件内既有 `token()` / `authed()` / asReq / ctxId 辅助。用例：

```ts
// 1) GET external-consumers 未授权 → 401。
// 2) GET 成功过滤：stub deps.console.listConsumers 返回
//    [{name:'ext-a'},{name:'agent-x'}(已入库),{displayName:'无name'},{},'x']
//    → 200 consumers 仅 [{name:'ext-a'}]（缺 name / 非对象条目跳过，不崩溃）。
// 3) GET Console 抛错 → 502。
// 4) POST import 未授权 → 401；body 非法 JSON → 400；schema 缺字段 → 400。
// 5) POST 成功 → 201 {id}，落库形态同 Task 2 用例 1（抽查 origin/consumer_name）。
// 6) POST 重复认领 → 409；编码冲突 → 409。
// 7) GET /api/systems（公开）：先导入一个外部系统 + 建一个平台系统 →
//    响应 systems 只含平台系统。
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.admin.test.ts`
Expected: 新用例 FAIL（路由不存在 → 404）。

- [ ] **Step 3: 实现两个新路由与两处修改**

`external-consumers/route.ts`（GET）：`admin` 守卫 → `await deps.console.listConsumers()`（try/catch，异常 `console.error` 后 502）→ 条目过滤 `typeof item==='object' && item!==null && typeof (item as {name?:unknown}).name==='string' && name非空` → 再过滤 `deps.consumers.getByConsumerName(name)` 已存在者 → `NextResponse.json({ consumers: names.map(name=>({name})) })`。`export const dynamic = 'force-dynamic'`。

`external-consumers/import/route.ts`（POST）：`admin` 守卫 → `request.json()` try/catch 400 → `externalImportSchema.safeParse` 失败 400（取 `issues[0].message`）→ try `deps.applicationService.importExternalConsumer(parsed.data, g.admin)` → 201 `{id}`；catch `isBusinessRuleError` → 409 `{error: err.message}`；其余 → `console.error` + 500 `'导入失败，请稍后重试'`。`export const dynamic = 'force-dynamic'`。

`api/systems/route.ts`：filter 条件改为 `s.status !== 'disabled' && s.origin !== 'external'`，更新头注释（外部接入系统不接受申请，不出现在门户下拉）。

`api/admin/systems/[id]/route.ts`：consumer 投影对象补一行 `origin: consumerRow.origin`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.admin.test.ts && npx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/app/api tests/api.admin.test.ts
git commit -m "feat(api): 外部消费者认领列表与导入接口，门户下拉过滤外部系统"
```

---

### Task 4: 同步兜底防御 + 读路径归属验证

**Files:**
- Modify: `src/lib/services/routeGrantService.ts:130`（`syncConsumers` 循环体开头）
- Test: `tests/routeGrantService.test.ts`、`tests/metricsService.test.ts`、`tests/consistencyChecker.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ConsumerRow.origin`；既有 `RouteGrantService.processAll(actor)`、`MetricsService.rowsBySystem`（私有，经 `overviewByBusinessSystem` 验证）。
- Produces: 无新接口；行为保证——`origin='external'` 的消费者即使处于 pending/failed 同步态也不会触发任何网关调用。

- [ ] **Step 1: 写失败测试**

`tests/routeGrantService.test.ts` 追加：构造 external 消费者并人为置为待同步（reserve 后 `db.prepare("UPDATE consumers SET sync_state='failed', desired_version=1 WHERE id=?")`），`processAll` 后断言 console stub 零调用（createConsumer/deleteConsumer/addToRouteAllow/removeFromRouteAllow 均未发生），且该消费者同步态未被改写。

`tests/metricsService.test.ts` 追加：`consumers.getByConsumerName('ext-agent')` 返回 `{system_id: 9}`、`systems.getById(9)` 返回 `{id:9, name:'外部系统'}` 时，`overviewByBusinessSystem('30d')` 把该消费者用量归入 `{businessSystem:'外部系统', total:…, system_id:9}` 行（读路径零改动生效的显式回归）。

`tests/consistencyChecker.test.ts` 追加：外部消费者（无 grants）存在时运行巡检，断言其名字既不进入期望态补写（console stub 无 addToRouteAllow），也不因出现在网关名单中而被删除（无 removeFromRouteAllow）。

- [ ] **Step 2: 运行确认失败/通过基线**

Run: `npx vitest run tests/routeGrantService.test.ts tests/metricsService.test.ts tests/consistencyChecker.test.ts`
Expected: routeGrantService 新用例 FAIL（当前无 origin 短路，failed 态会触发网关调用）；metricsService 与 consistencyChecker 新用例应直接 PASS（读路径与巡检本就零改动，此为回归钉桩）。

- [ ] **Step 3: 实现 syncConsumers 兜底短路**

`routeGrantService.ts` `syncConsumers` 的 `for (const c of consumers.listPendingSync())` 循环体第一行加：

```ts
// 外部接入消费者只读：永不产生同步待办，此处为兜底防御（spec §5）。
if (c.origin === 'external') continue
```

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/routeGrantService.test.ts tests/metricsService.test.ts tests/consistencyChecker.test.ts && npx tsc --noEmit`
Expected: 全部 PASS。

- [ ] **Step 5: Commit**

```bash
git add src/lib/services/routeGrantService.ts tests/routeGrantService.test.ts tests/metricsService.test.ts tests/consistencyChecker.test.ts
git commit -m "feat(sync): 外部消费者同步兜底短路，钉桩看板归属与巡检回归"
```

---

### Task 5: 前端（系统列表导入入口 + 详情页只读模式）

**Files:**
- Modify: `src/app/admin/systems/page.tsx`（SystemRow 接口 L8-18、按钮区 L99-121、表单区、表格行 L191-214）
- Modify: `src/app/admin/systems/[id]/page.tsx`（DetailResp 接口、网关身份卡 ≈L363、授权模型操作区、申请记录区、用量概览 L598-623）
- Test: 无组件级测试（仓库无组件测试基建）；以 `npx tsc --noEmit` + 构建 + 手工冒烟验证

**Interfaces:**
- Consumes: Task 3 的 `GET /api/admin/external-consumers`、`POST /api/admin/external-consumers/import`；`GET /api/admin/systems` 与详情接口透出的 `origin` 字段；既有 `adminApi`、`SystemStatusBadge`。
- Produces: 无（终端 UI）。

- [ ] **Step 1: 系统列表页**

- `SystemRow` 接口加 `origin: 'platform' | 'external'`。
- 名称列：`s.origin === 'external'` 时在系统名旁渲染灰色小 badge「外部」（复用 `muted` 样式类，不新建组件）。
- 头部按钮区加「导入外部消费者」按钮，展开/收起导入卡片（模式与「新建系统」卡片一致）：
  - 卡片展开时拉取 `GET /api/admin/external-consumers`，`<select>` 单选可认领消费者（空态提示「无可认领的外部消费者」；请求失败显示 alert-error，含 502 文案）；
  - 表单字段：系统编码/系统名称/负责人姓名/负责人工号（校验口径与新建系统表单一致）；
  - 顶部 field-hint 文案：「导入后该系统为只读外部接入：仅归属展示用量，平台不管理其权限与凭证。」
  - 提交 `POST /api/admin/external-consumers/import` → 成功后收起卡片、按 onCreate 相同的筛选回退逻辑刷新列表；409/400 错误消息显示在卡片内 alert-error。

- [ ] **Step 2: 系统详情页只读模式**

`system.origin === 'external'` 时（DetailResp 的 system 接口加 `origin` 字段）：
- 标题行：系统名旁加「外部」badge；副标题追加「· 外部接入（只读）」。
- 网关身份卡：显示 `consumer_name`；不显示 Key 揭示按钮与同步态错误提示，替换为 muted 文案「外部接入：凭证由外部持有，平台不管理。」
- 隐藏「授权模型」操作入口（grantable/授权表单区整块条件渲染）；权限列表为空时文案显示「外部接入系统的权限由 Higress 侧管理，平台不展示。」
- 申请记录区：空态文案「外部接入系统不产生平台申请记录。」
- 用量概览卡与「查看完整看板」跳转保持不变（external consumer 为 active，metrics 接口正常）。
- 停用/恢复按钮保留；`disable` 的 confirm/prompt 文案对外部系统改为「停用仅影响本平台展示，不会改动网关侧消费者。」

- [ ] **Step 3: 类型检查 + 构建 + 手工冒烟**

Run: `npx tsc --noEmit && npm run build`
Expected: 通过。手工冒烟（`npm run dev`，可用 `.env.local` 指向联调网关；无网关环境时仅验证页面渲染与空态）：列表页出现导入卡片、详情页外部系统为只读形态、看板中导入的系统行可下钻。

- [ ] **Step 4: Commit**

```bash
git add src/app/admin/systems
git commit -m "feat(admin-ui): 外部消费者导入入口与外部系统只读详情"
```

---

### Task 6: 质量门禁与文档同步

**Files:**
- Modify: `README.md`（管理端功能说明 + 第 2 节「部署前人工验证清单」）
- Modify: `docs/superpowers/specs/2026-10-27-external-consumer-import-design.md`（如实现中有偏差，回写修正）

**Interfaces:**
- Consumes: 全部前序任务产物。
- Produces: 可合并的完整变更（`make ci` 全绿）。

- [ ] **Step 1: 全量质量门禁**

Run: `make ci`
Expected: typecheck + test + build 全绿。

- [ ] **Step 2: README 同步**

- 管理端功能小节：补一段「外部消费者导入」——入口（系统管理页）、只读语义（仅用量归属展示，不管理权限/凭证/回收）、停用仅本地。
- 第 2 节部署前人工验证清单：补一行——验证 `GET {CONSOLE_URL}/v1/consumers`（Basic Auth）返回条目含 `name` 字段（spec §8 假设的落地验证项）。
- 数据库小节（如有 schema 版本描述）：更新为 v2，说明 v1→v2 为自动加列迁移、无需换库。

- [ ] **Step 3: Commit**

```bash
git add README.md docs/superpowers/specs/2026-10-27-external-consumer-import-design.md
git commit -m "docs: 外部消费者导入的 README 与验证清单同步"
```
