# 管理端建档与手动授权改造 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将新系统建档收归管理端、增强调用量数据看板、并让管理员可手动增删改系统模型权限与有效期。

**Architecture:** 纯控制面 Next.js 单应用（App Router）+ SQLite + Higress Console + Prometheus。所有授权变更沿用「申请单留痕」模式（生成 `initiated_by='admin'`、`status='approved'` 的申请单 + 前后快照 + 审计），提交后由既有 `RouteGrantService` 按 DB 期望态同步网关，不改同步/巡检语义。用量仍实时查 Prometheus，本次加进程内短 TTL 缓存装饰器。

**Tech Stack:** Node 20 / TypeScript / Next.js 14 / better-sqlite3 / zod / recharts / vitest。

**Spec:** `docs/superpowers/specs/2026-10-17-admin-managed-systems-and-grants-design.md`

## Global Constraints

- 单副本硬约束：不得引入依赖多副本一致性的状态；用量缓存为进程内。
- DB schema 不变：不新增表/列，不改 `PRAGMA user_version`（复用 `business_systems`/`consumers`/`consumer_model_grants`/`applications`/`application_items`/`audit_logs`）。
- 授权变更一律留痕：不直接裸改 `consumer_model_grants`，须经 `ApplicationService` 生成申请单 + 前后快照 + 审计。
- 明文 Key 只在首次开通事务生成一次并经 `activate` 持久化；列表/公开路径仅掩码，任何响应不得含明文。
- 到期日语义：`normalizeExpiry(raw, tz)` 归一化；`null`=长期；拒绝设置已过期（`<= now`）的到期日。
- 系统编码归一化经 `normalizeSystemCode`（trim+大写，仅 `[A-Z0-9._-]`），唯一性由 DB UNIQUE 强制。
- 破坏性变更：`submitApplicationSchema` 不再接受 `new_system`；`POST /api/applications` 响应去掉 `newSystem`。
- 跨 webpack 层错误判定用 `isBusinessRuleError`/`isInvalidStateError`（靠 `err.name`），不用 `instanceof`。
- 验证命令：`npm test`、`npx tsc --noEmit`、`npm run build`。

## Review Focus

1. 申请人提交缺 `system_id`（或仍带 `new_system`）→ 400，不再随单建档。（Task 2）
2. 管理员建档编码重复/非法 → 400，不产生半成品系统。（Task 1/3）
3. 管理员改期设成过去日期或给已停用系统授权 → 拒绝（409/BusinessRuleError），不产生即被回收的死权限。（Task 4/5）
4. 用量缓存 `ttl=0` 直通不缓存、过期后重查、不同 promql/时间参不串缓存。（Task 7）
5. Prometheus 空结果时 `requests=0`、图表走空态占位而非报错/NaN。（Task 6/9）

---

## File Structure

**任务1（建档收归管理端）**
- `src/lib/services/applicationService.ts`：新增 `adminCreateSystem`；`submit` 去 `new_system`；`SubmitInput`/`SubmitResult` 调整。
- `src/lib/validation/applicationSchema.ts`：`submitApplicationSchema` 去 `new_system`、`system_id` 必填；保留 `newSystemSchema`。
- `src/app/api/applications/route.ts`：响应去 `newSystem`。
- `src/app/api/admin/systems/route.ts`：新增 `POST`（建档）。
- `src/app/admin/systems/page.tsx`：新建系统表单。
- `src/app/page.tsx`：移除新系统入口。

**任务2（调用量看板）**
- `src/lib/metrics/metricsService.ts`：`consumerTimeseries`/`consumerByModel` 带 `requests`；新增 `overviewTopNByRequests`。
- `src/lib/metrics/cachingProm.ts`：新增 `CachingPromClient`。
- `src/lib/config.ts`：新增 `metricsCacheTtlSec`（`METRICS_CACHE_TTL_SEC`）。
- `src/lib/deps.ts`：以缓存装饰器包裹 `prom`。
- `src/app/api/admin/overview/route.ts`：响应加 `topNByRequests`。
- `src/app/components/usage.ts`：`TsPoint`/`ByModel`/`bucketByMonth` 加 `requests`。
- `src/app/components/UsageCharts.tsx`：新增 `RequestsTrendChart`/`RequestsMonthChart`/`RequestsByModelChart`。
- `src/app/components/ChartCard.tsx`：新增统一外壳。
- `src/app/admin/systems/[id]/page.tsx`、`src/app/admin/page.tsx`：渲染新图/TopN。

**任务3（管理员手动授权）**
- `src/lib/services/applicationService.ts`：新增 `adminUpsertGrant`。
- `src/app/api/admin/systems/[id]/grants/route.ts`：新增 `POST`。
- `src/app/admin/systems/[id]/page.tsx`：新增/调整权限面板 + 改期按钮。

**测试**：`tests/applicationService.test.ts`、`tests/api.applications.test.ts`、`tests/api.admin.test.ts`、`tests/metricsService.test.ts`、`tests/cachingProm.test.ts`（新）、`tests/config.test.ts`、`tests/smoke.build.test.ts`。

---

### Task 1: `adminCreateSystem` 服务方法

**Files:**
- Modify: `src/lib/services/applicationService.ts`
- Test: `tests/applicationService.test.ts`

**Interfaces:**
- Consumes: `NewSystemInput`（现有导出接口，保留）、`normalizeSystemCode`、`SystemsRepo.insert/getByCode`、`AuditRepo.log`。
- Produces: `adminCreateSystem(input: NewSystemInput, admin: string): { id: number }`（同步，非 async；内部单事务）。

- [ ] **Step 1: 写失败测试**（追加到 `tests/applicationService.test.ts` 末尾新 describe）

```ts
describe('ApplicationService.adminCreateSystem', () => {
  test('建 active 系统 + 审计, 不预建消费者, 编码归一化', () => {
    const c = mk()
    const r = c.svc.adminCreateSystem({ system_code: ' order-helper ', name: '订单助手', owner_name: '张三', owner_empno: 'E1' }, 'root')
    const sys = c.systems.getById(r.id)!
    expect(sys.status).toBe('active')
    expect(sys.system_code).toBe('ORDER-HELPER')
    expect(c.consumers.getBySystemId(r.id)).toBeUndefined()
    expect(c.audit.listFor('system', r.id).some((a) => a.action === 'create_system')).toBe(true)
  })
  test('重复编码(大小写归一后) → BusinessRuleError', () => {
    const c = mk()
    c.svc.adminCreateSystem({ system_code: 'DUP', name: 'x', owner_name: 'y', owner_empno: 'z' }, 'root')
    expect(() => c.svc.adminCreateSystem({ system_code: 'dup', name: 'x2', owner_name: 'y', owner_empno: 'z' }, 'root')).toThrow(BusinessRuleError)
  })
  test('非法编码 → BusinessRuleError', () => {
    const c = mk()
    expect(() => c.svc.adminCreateSystem({ system_code: '订单', name: 'x', owner_name: 'y', owner_empno: 'z' }, 'root')).toThrow(BusinessRuleError)
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npx vitest run tests/applicationService.test.ts -t adminCreateSystem`
Expected: FAIL（`adminCreateSystem is not a function`）

- [ ] **Step 3: 实现 `adminCreateSystem`**（加在 `ApplicationService` 类内，`submit` 之后）

单事务：`normalizeSystemCode(input.system_code)` → `systems.getByCode(code)` 命中则抛 `BusinessRuleError('系统编码已存在: '+code)` → `systems.insert({ system_code: code, name: input.name.trim(), owner_name: input.owner_name, owner_empno: input.owner_empno, status: 'active' }, now)` → `audit.log({ actor: admin, action: 'create_system', target_type: 'system', target_id: id, detail: { system_code: code, name: input.name.trim() }, created_at: now })` → 返回 `{ id }`。**不** `reserve` 消费者。

- [ ] **Step 4: 运行测试确认通过**

Run: `npx vitest run tests/applicationService.test.ts -t adminCreateSystem`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/lib/services/applicationService.ts tests/applicationService.test.ts
git commit -m "feat(service): adminCreateSystem 管理端建档(active, 不预建消费者)"
```

---

### Task 2: 移除申请侧 `new_system`（schema + submit + 测试迁移）

**Files:**
- Modify: `src/lib/validation/applicationSchema.ts`
- Modify: `src/lib/services/applicationService.ts`
- Modify: `src/app/api/applications/route.ts`
- Test: `tests/applicationService.test.ts`、`tests/api.applications.test.ts`、`tests/api.admin.test.ts`

**Interfaces:**
- Produces: `submitApplicationSchema`（`system_id` 必填正整数，无 `new_system`）；`SubmitInput.system_id: number`（必填）、无 `new_system`；`SubmitResult = { id, systemId, systemStatus }`（去 `newSystem`）；`NewSystemInput` 保留（供 Task 1）。

- [ ] **Step 1: 改共享 schema**

`submitApplicationSchema`：`system_id: z.number().int().positive('必须选择已有系统')`（去 `.optional()`）；删除 `new_system` 字段与末尾 `.refine(...)`。保留 `newSystemSchema` 导出不动。

- [ ] **Step 2: 改 `SubmitInput`/`SubmitResult`/`submit`**

- `SubmitInput`：`system_id: number`（必填），删除 `new_system?`。
- `SubmitResult`：删除 `newSystem`。
- `submit`：删除 `else if (input.new_system)` 与 `else throw` 分支，改为直接 `const s = systems.getById(input.system_id); if (!s) throw new BusinessRuleError('系统不存在: '+input.system_id); const systemId = s.id`。删除局部 `newSystem` 变量与审计 `detail.newSystem`。其余（懒预留消费者、明细、审计）不变。

- [ ] **Step 3: 改申请 POST 路由响应**

`src/app/api/applications/route.ts` 成功分支改为 `NextResponse.json({ id: r.id, systemId: r.systemId, systemStatus: r.systemStatus }, { status: 201 })`（去 `newSystem`）。

- [ ] **Step 4: 迁移 `tests/applicationService.test.ts`**

把 `submitInput` 工厂改为不含 `new_system`、`system_id` 由参数注入；新增 `seedSystem(c)` 辅助（调 `adminCreateSystem` 返回 id）。示例：

```ts
function seedSystem(c: Ctx, code = 'ORDER-HELPER'): number {
  return c.svc.adminCreateSystem({ system_code: code, name: '订单助手', owner_name: '张三', owner_empno: 'E1' }, 'root').id
}
function submitInput(system_id: number, over: Partial<SubmitInput> = {}): SubmitInput {
  return { system_id, request_type: 'add', applicant_name: '张三', applicant_empno: 'E1', scenario: '客服', remark: '', items: [{ model_id: 1, requested_expires_at: '2026-12-31' }], ...over }
}
```

逐处更新调用点：原先依赖随单建档的用例先 `const sid = seedSystem(c)` 再 `submit(submitInput(sid, ...))`。删除/改写以下断言：
- `expect(r.newSystem).toBe(true)` → 删除；改断言 `c.systems.getById(r.systemId)!.status` 为 `'active'`（建档即 active，`submit` 不再改状态）。
- 「新系统首次提交建 pending 系统」用例改名为「已有系统提交：懒预留 reserved 消费者 + 申请 + 明细」，断言消费者 `reserved`、`consumer_name='agent-order-helper'`、快照、明细 tz 归一化不变。
- 「重复系统编码」用例移到 Task 1 的 `adminCreateSystem`（已有）；此处删除或改为「重复建档」由 `adminCreateSystem` 覆盖。
- 其余 `submit(submitInput({ system_id, new_system: undefined, ... }))` 调用去掉 `new_system: undefined`，改为 `submitInput(sid, ...)`。

- [ ] **Step 5: 迁移 `tests/api.applications.test.ts` 与 `tests/api.admin.test.ts`**

- `api.applications.test.ts`：`baseAdd()`/相关工厂去 `new_system`，改为先 `deps.applicationService.adminCreateSystem({system_code:'ORDER',...},'admin')` 拿 `systemId` 再随 body 传 `system_id`；删除「响应含 newSystem」断言；新增用例「缺 system_id → 400」。
- `api.admin.test.ts`：`seedApplication(deps,...)` 改为先 `adminCreateSystem` 建唯一编码系统（`SYS${++codeSeq}`）得 `systemId`，再 `submit({ system_id, request_type:'add', ... })`。

- [ ] **Step 6: 运行全量测试确认通过**

Run: `npx vitest run tests/applicationService.test.ts tests/api.applications.test.ts tests/api.admin.test.ts`
Expected: PASS（无 `new_system` 相关残留失败）

- [ ] **Step 7: 确认后端类型自洽（不含前端页面）**

Run: `npx tsc --noEmit`
Expected: 仅剩 `src/app/page.tsx` 因仍引用已删除的 `newSystem`/`systemMode` 报错（该文件在 Task 10 修复）；`src/lib/**`、`src/app/api/**` 与测试文件**不得**有类型错误。若后端文件报错则本任务未完成，须先修复。

- [ ] **Step 8: 提交**

```bash
git add src/lib/validation/applicationSchema.ts src/lib/services/applicationService.ts src/app/api/applications/route.ts tests/applicationService.test.ts tests/api.applications.test.ts tests/api.admin.test.ts
git commit -m "feat!: 申请侧移除 new_system, system_id 必填(建档收归管理端)"
```

---

### Task 3: `POST /api/admin/systems` 建档接口

**Files:**
- Modify: `src/app/api/admin/systems/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `newSystemSchema`（`@/lib/validation/applicationSchema`）、`deps.applicationService.adminCreateSystem`、`admin` 守卫、`isBusinessRuleError`。
- Produces: `POST(request)` → 201 `{ id }`；重复/非法编码 → 400；未授权 → 401。

- [ ] **Step 1: 写失败测试**（追加到 `tests/api.admin.test.ts`）

```ts
import { POST as createSystem } from '@/app/api/admin/systems/route'
describe('POST /api/admin/systems', () => {
  test('建档成功 → 201 {id}, 系统 active', async () => {
    const tk = await token()
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'NEWSYS', name: '新系统', owner_name: '王', owner_empno: 'W1' }))
    expect(r.status).toBe(201)
    const { id } = await r.json()
    expect(getDeps().systems.getById(id)!.status).toBe('active')
  })
  test('重复编码 → 400', async () => {
    const tk = await token()
    await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'DUP', name: 'a', owner_name: 'b', owner_empno: 'c' }))
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'dup', name: 'a2', owner_name: 'b', owner_empno: 'c' }))
    expect(r.status).toBe(400)
  })
  test('缺字段 → 400', async () => {
    const tk = await token()
    const r = await createSystem(authed('http://x/api/admin/systems', 'POST', tk, { system_code: 'X' }))
    expect(r.status).toBe(400)
  })
  test('未授权 → 401', async () => {
    const r = await createSystem(asReq(new Request('http://x/api/admin/systems', { method: 'POST', body: JSON.stringify({ system_code: 'Y', name: 'y', owner_name: 'o', owner_empno: 'e' }) })))
    expect(r.status).toBe(401)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.admin.test.ts -t "POST /api/admin/systems"`
Expected: FAIL（405/无 POST 导出）

- [ ] **Step 3: 实现 `POST`**（加到 `src/app/api/admin/systems/route.ts`）

`admin(request)` 守卫 → 解析 JSON（失败 400）→ `newSystemSchema.safeParse(body)`（失败取首条 issue → 400）→ try `adminCreateSystem(parsed.data, g.admin)` → 201 `{ id }`；catch `isBusinessRuleError` → 400 `{error}`；其它 → 500。文件顶部补 `export const dynamic = 'force-dynamic'`（已存在则略）与 import。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.admin.test.ts -t "POST /api/admin/systems"`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/app/api/admin/systems/route.ts tests/api.admin.test.ts
git commit -m "feat(api): POST /api/admin/systems 管理端建档"
```

---

### Task 4: `adminUpsertGrant` 服务方法（增/改期）

**Files:**
- Modify: `src/lib/services/applicationService.ts`
- Test: `tests/applicationService.test.ts`

**Interfaces:**
- Consumes: `normalizeExpiry`、`generateConsumerName`/`generateCredential`/`maskCredential`、`SystemsRepo`/`ConsumersRepo`/`GrantRepo`/`ApplicationsRepo`/`ApplicationItemsRepo`/`AuditRepo`、`triggerSync`。
- Produces: `adminUpsertGrant(opts: { systemId: number; model_id: number; requested_expires_at?: string | null; reason?: string; admin: string }): Promise<{ applicationId: number; firstActivated: boolean }>`。

- [ ] **Step 1: 写失败测试**（追加 describe）

```ts
describe('ApplicationService.adminUpsertGrant', () => {
  test('无消费者的 active 系统直接授权: 懒开通生成 Key + grant active + admin add 单', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'ORDER-HELPER', name: '订单助手', owner_name: '张三', owner_empno: 'E1' }, 'root')
    const res = await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    expect(res.firstActivated).toBe(true)
    const consumer = c.consumers.getBySystemId(sid.id)!
    expect(consumer.status).toBe('active')
    expect(consumer.credential).toBe('sk-DETERMINISTIC-KEY-0001')
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.status).toBe('active')
    const app = c.applications.getById(res.applicationId)!
    expect(app.initiated_by).toBe('admin'); expect(app.status).toBe('approved'); expect(app.request_type).toBe('add')
    expect(c.items.listByApplication(res.applicationId)[0].before_snapshot).toBeNull()
  })
  test('对已有 active 权限改期(缩短也允许): request_type=renew, version+1, 前快照 active', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S1', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'root')
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    const res = await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-11-01', admin: 'root' })
    const consumer = c.consumers.getBySystemId(sid.id)!
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.version).toBe(2)
    expect(g.expires_at).toBe('2026-11-01T15:59:59.000Z')
    const app = c.applications.getById(res.applicationId)!
    expect(app.request_type).toBe('renew')
    expect(c.items.listByApplication(res.applicationId)[0].before_snapshot?.status).toBe('active')
  })
  test('转长期(null): expires_at 置空', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S2', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'root')
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: null, admin: 'root' })
    const consumer = c.consumers.getBySystemId(sid.id)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)!.expires_at).toBeNull()
  })
  test('停用系统授权 → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S3', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'root')
    c.systems.setStatus(sid.id, 'disabled', NOW, 'x')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
  test('过期到期日(<=now) → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S4', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'root')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2020-01-01', admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
  test('模型未绑定路由 → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S5', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'root')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.noroute, admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/applicationService.test.ts -t adminUpsertGrant`
Expected: FAIL（方法不存在）

- [ ] **Step 3: 实现 `adminUpsertGrant`**（加在 `adminRevoke` 之后）

按 spec §6.1 九步：事务内校验系统（存在/未停用）、模型（存在/enabled/route_name）、`expires=normalizeExpiry(...)`（非空且 `<= now` → 抛 `BusinessRuleError('到期日已过期')`）；懒开通消费者（无则 `reserve` 用 `generateConsumerName(system.system_code, systemId)`；`reserved` 则 `activate` 生成 credential/掩码/issued_at，`firstActivated=true`）；`current=grants.getByConsumerAndModel`，`requestType = current?.status==='active' ? 'renew' : 'add'`；`applications.insert({..., request_type:requestType, applicant_name:admin, applicant_empno:'', scenario:'管理员手动调整', remark:reason??'', initiated_by:'admin', system_snapshot})` → `items.bulkInsert([{application_id, model_id, requested_expires_at:expires}])` → `before` 快照（有 current 则 `{status,expires_at,version}` 否则 null）→ `grants.upsertActive(consumer.id, model_id, {expires_at:expires, item_id, nowIso:now})` → `items.recordDecision(item_id,{before,after:{status,expires_at,version},grant_version})` → `applications.setDecision(id,'approved',{decidedBy:admin,decidedAt:now})` → `audit.log({actor:admin, action:'admin_grant', target_type:'application', target_id:id, detail:{systemId, model:model_key, expires_at:expires, requestType}})`；返回 `{applicationId:id, firstActivated}`。事务后 `await this.triggerSync(admin, id)`。**不做缩短校验。**

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/applicationService.test.ts -t adminUpsertGrant`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/lib/services/applicationService.ts tests/applicationService.test.ts
git commit -m "feat(service): adminUpsertGrant 管理员手动新增/改期(留痕+懒开通)"
```

---

### Task 5: `POST /api/admin/systems/[id]/grants` 接口

**Files:**
- Create: `src/app/api/admin/systems/[id]/grants/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `admin` 守卫、`deps.systems.getById`、`deps.applicationService.adminUpsertGrant`、`isBusinessRuleError`。
- Produces: `POST(request, {params:{id}})` → 200 `{ ok:true, applicationId, firstActivated }`；id/model_id 非法 → 400；系统不存在 → 404；业务冲突 → 409；未授权 → 401。

- [ ] **Step 1: 写失败测试**

```ts
import { POST as upsertGrant } from '@/app/api/admin/systems/[id]/grants/route'
const ctxSys = (id: number) => ({ params: { id: String(id) } }) as any
describe('POST /api/admin/systems/[id]/grants', () => {
  test('管理员直接授权 → 200 firstActivated', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT1', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, requested_expires_at: '2099-12-31' }), ctxSys(sid))
    expect(r.status).toBe(200)
    const b = await r.json(); expect(b.ok).toBe(true); expect(b.firstActivated).toBe(true)
  })
  test('系统不存在 → 404', async () => {
    const tk = await token()
    const r = await upsertGrant(authed('http://x/api/admin/systems/99999/grants', 'POST', tk, { model_id: 1 }), ctxSys(99999))
    expect(r.status).toBe(404)
  })
  test('过期到期日 → 409', async () => {
    const tk = await token()
    const deps = getDeps()
    const { id: sid } = deps.applicationService.adminCreateSystem({ system_code: 'GRANT2', name: 'n', owner_name: 'o', owner_empno: 'e' }, 'admin')
    const modelId = deps.modelCatalog.getByKey('qwen-turbo')!.id
    const r = await upsertGrant(authed(`http://x/api/admin/systems/${sid}/grants`, 'POST', tk, { model_id: modelId, requested_expires_at: '2000-01-01' }), ctxSys(sid))
    expect(r.status).toBe(409)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.admin.test.ts -t "systems/[id]/grants"`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现路由**（参照 `.../[id]/status/route.ts` 结构）

`admin(request)` → 校验 `id` 整数>0（否 400）→ `deps.systems.getById(id)` 无 → 404 → 解析 JSON（失败 400）→ `model_id` 整数>0（否 400）→ `requested_expires_at`（string|null|undefined）、`reason`（string?）→ try `adminUpsertGrant({ systemId:id, model_id, requested_expires_at, reason, admin:g.admin })` → 200 `{ok:true, applicationId, firstActivated}`；catch `isBusinessRuleError` → 409；其它 → 500。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.admin.test.ts -t "systems/[id]/grants"`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add "src/app/api/admin/systems/[id]/grants/route.ts" tests/api.admin.test.ts
git commit -m "feat(api): POST /api/admin/systems/[id]/grants 管理员增/改期"
```

---

### Task 6: MetricsService 调用量增强

**Files:**
- Modify: `src/lib/metrics/metricsService.ts`
- Test: `tests/metricsService.test.ts`

**Interfaces:**
- Produces: `consumerTimeseries(...)` 返回点含 `requests: number`；`consumerByModel(...)` 返回行含 `requests: number`；`overviewTopNByRequests(window: string, n: number): Promise<{ consumerName: string; requests: number }[]>`。

- [ ] **Step 1: 更新/新增测试**

- 改 `consumerTimeseries` 用例：给 fakeProm 增 `[M_COUNT]` matrix fixture，断言点含 `requests`（如 `{ ts:'2026-09-29T00:00:00.000Z', input:5, output:0, requests:<值> }`）。
- 改 `consumerByModel` 用例：断言行含 `requests`。
- 新增：

```ts
test('overviewTopNByRequests 按 ai_consumer 聚合 M_COUNT 降序取前 N', async () => {
  const prom = fakeProm({ [M_COUNT]: { resultType: 'vector', result: [
    { metric: { ai_consumer: 'agent-a' }, value: [1790812800, '30'] },
    { metric: { ai_consumer: 'agent-b' }, value: [1790812800, '70'] },
  ] } })
  const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
  expect(await svc.overviewTopNByRequests('30d', 1)).toEqual([{ consumerName: 'agent-b', requests: 70 }])
})
test('consumerByModel 空结果 → requests 0', async () => {
  const prom = fakeProm({})
  const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
  expect(await svc.consumerByModel('agent-x', '30d')).toEqual([])
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/metricsService.test.ts`
Expected: FAIL（`requests` 缺失 / `overviewTopNByRequests` 不存在）

- [ ] **Step 3: 实现**

- `consumerTimeseries`：并发第三次 `queryRange(buildConsumerExpr(M_COUNT, name, step), start, end, step)`；`matrixToTsMap` 得 `reqMap`；tsSet 并入；每点 `requests: reqMap.get(ts) ?? 0`。
- `consumerByModel`：并发第三次 `query(buildConsumerExpr(M_COUNT, name, window, 'ai_model'))`；用 `vectorPairs(..., 'ai_model')` 合并到 map 的 `requests` 字段（默认 0）。
- 新增 `overviewTopNByRequests(window, n)`：`this.deps.prom.query(buildOverviewExpr(M_COUNT, window, 'ai_consumer'))` → `vectorPairs(data,'ai_consumer')` → map `{consumerName:key, requests:value}` → 按 `requests` 降序 → `slice(0, Math.max(0,n))`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/metricsService.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/lib/metrics/metricsService.ts tests/metricsService.test.ts
git commit -m "feat(metrics): 调用量趋势/按模型/全局TopN"
```

---

### Task 7: 用量查询缓存 `CachingPromClient` + 配置

**Files:**
- Create: `src/lib/metrics/cachingProm.ts`
- Modify: `src/lib/config.ts`、`src/lib/deps.ts`
- Test: `tests/cachingProm.test.ts`（新）、`tests/config.test.ts`

**Interfaces:**
- Consumes: `PromPort`（`metricsService` 导出）、`PromData`。
- Produces: `class CachingPromClient implements PromPort { constructor(inner: PromPort, ttlSec: number, now?: () => number) }`；`AppConfig.metricsCacheTtlSec: number`。

- [ ] **Step 1: 写失败测试 `tests/cachingProm.test.ts`**

```ts
import { describe, test, expect } from 'vitest'
import { CachingPromClient } from '../src/lib/metrics/cachingProm'
const data = (v: string) => ({ resultType: 'vector', result: [{ metric: {}, value: [1, v] }] })
function inner() { let n = 0; return { n: () => n, query: async () => { n++; return data('1') }, queryRange: async () => { n++; return { resultType: 'matrix', result: [] } } } }
describe('CachingPromClient', () => {
  test('TTL 内命中缓存(底层只调一次)', async () => {
    const i = inner(); let t = 0; const c = new CachingPromClient(i, 60, () => t)
    await c.query('q1'); await c.query('q1'); expect(i.n()).toBe(1)
  })
  test('过期后重查', async () => {
    const i = inner(); let t = 0; const c = new CachingPromClient(i, 60, () => t)
    await c.query('q1'); t = 61_000; await c.query('q1'); expect(i.n()).toBe(2)
  })
  test('ttl=0 直通不缓存', async () => {
    const i = inner(); const c = new CachingPromClient(i, 0)
    await c.query('q1'); await c.query('q1'); expect(i.n()).toBe(2)
  })
  test('不同 promql / queryRange 参数不串缓存', async () => {
    const i = inner(); const c = new CachingPromClient(i, 60, () => 0)
    await c.query('q1'); await c.query('q2'); await c.queryRange('q1', '1', '2', '1d'); expect(i.n()).toBe(3)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/cachingProm.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `CachingPromClient`**

`Map<string,{at:number; data:PromData}>`；key = `q|${promql}|${time??''}` 或 `qr|${promql}|${start}|${end}|${step}`；`now()` 默认 `Date.now`；`ttlSec<=0` 直通；命中且 `now-at < ttlSec*1000` 返回缓存，否则查底层并写入；写入时顺带删除过期键（遍历 map 淘汰 `now-at>=ttl*1000`）。

- [ ] **Step 4: 加配置 + 写 config 测试**

`config.ts`：`AppConfig` 加 `metricsCacheTtlSec: number`；`loadConfig` 解析 `METRICS_CACHE_TTL_SEC`（缺省 `60`；须为非负整数，非法抛错，参照 `parseScanInterval` 风格新增 `parseTtl`）。在 `tests/config.test.ts` 加：默认 60、显式 `0`、非法负数/非整数抛错。

- [ ] **Step 5: deps 接线**

`deps.ts`：`const prom = new PrometheusClient(...)` 后 `const cachingProm = new CachingPromClient(prom, config.metricsCacheTtlSec)`；`new MetricsService({ prom: cachingProm, consumers, systems })`。`Deps.prom` 保持裸 `PrometheusClient`（其它用途不变）。

- [ ] **Step 6: 运行确认通过**

Run: `npx vitest run tests/cachingProm.test.ts tests/config.test.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add src/lib/metrics/cachingProm.ts src/lib/config.ts src/lib/deps.ts tests/cachingProm.test.ts tests/config.test.ts
git commit -m "feat(metrics): 进程内短TTL用量查询缓存 + METRICS_CACHE_TTL_SEC"
```

---

### Task 8: overview 路由加 `topNByRequests`

**Files:**
- Modify: `src/app/api/admin/overview/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `deps.metricsService.overviewTopNByRequests`。
- Produces: overview 响应新增 `topNByRequests: {consumerName, requests}[]`。

- [ ] **Step 1: 写失败测试**（在既有 overview 用例基础上）

```ts
test('overview 含 topNByRequests', async () => {
  const tk = await token()
  const r = await overview(authed('http://x/api/admin/overview?window=30d', 'GET', tk))
  expect(r.status).toBe(200)
  const b = await r.json(); expect(Array.isArray(b.topNByRequests)).toBe(true)
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.admin.test.ts -t topNByRequests`
Expected: FAIL（字段 undefined）

- [ ] **Step 3: 实现**

在既有 `Promise.all([overviewTopN, overviewByBusinessSystem])` 中并发加 `deps.metricsService.overviewTopNByRequests(window, n)`；响应体加 `topNByRequests`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.admin.test.ts -t topNByRequests`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/app/api/admin/overview/route.ts tests/api.admin.test.ts
git commit -m "feat(api): overview 增 topNByRequests"
```

---

### Task 9: 前端用量类型/图表/ChartCard

**Files:**
- Modify: `src/app/components/usage.ts`、`src/app/components/UsageCharts.tsx`
- Create: `src/app/components/ChartCard.tsx`
- Test: `tests/smoke.build.test.ts`

**Interfaces:**
- Produces: `TsPoint = { ts; input; output; requests }`；`ByModel = { model; input; output; requests }`；`bucketByMonth` 输出 `{ month; input; output; requests }`；`ChartCard(props:{title;loading?;error?;empty?;hint?;children})`；`RequestsTrendChart/RequestsMonthChart/RequestsByModelChart`。

- [ ] **Step 1: 更新 smoke 测试**

`tests/smoke.build.test.ts` 的 `bucketByMonth` 用例输入点加 `requests`，断言输出含按月聚合的 `requests`（如 `{ month:'2026-09', input:5, output:2, requests:<和> }`）。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/smoke.build.test.ts`
Expected: FAIL（类型/字段不符）

- [ ] **Step 3: 实现 usage.ts**

`TsPoint`/`ByModel` 加 `requests: number`；`bucketByMonth` 累加 `requests`，返回对象含 `requests`。

- [ ] **Step 4: 实现 ChartCard.tsx**

`'use client'`；按 `loading → error → empty → children` 优先级渲染：loading `<div className="muted">加载中…</div>`、error `<div className="alert alert-error">{error}</div>`、empty `<div className="muted">无数据。</div>`、否则 `children`；外层 `<div className="card">` 带 `<h2>{title}</h2>` 与可选 `hint`（`<div className="field-hint">`）。

- [ ] **Step 5: 实现三张调用量图**

在 `UsageCharts.tsx` 新增 `RequestsTrendChart`（LineChart，`dataKey="requests"`，name「调用量」）、`RequestsMonthChart`（BarChart，先 `bucketByMonth` 再 `dataKey="requests"`）、`RequestsByModelChart`（BarChart，`dataKey="requests"`）；从 `usage.ts` 导入更新后的类型；不改既有 Token 图。

- [ ] **Step 6: 运行确认通过 + 类型检查**

Run: `npx vitest run tests/smoke.build.test.ts && npx tsc --noEmit`
Expected: PASS（`tsc` 若报页面未消费新字段属正常，Task 12/13 修复；此处组件自身须无错）

- [ ] **Step 7: 提交**

```bash
git add src/app/components/usage.ts src/app/components/UsageCharts.tsx src/app/components/ChartCard.tsx tests/smoke.build.test.ts
git commit -m "feat(ui): ChartCard 外壳 + 调用量图表组件 + 用量类型加 requests"
```

---

### Task 10: 申请门户移除新系统入口

**Files:**
- Modify: `src/app/page.tsx`

**Interfaces:**
- Consumes: 更新后的 `submitApplicationSchema`/`SubmitApplicationInput`（Task 2）。

- [ ] **Step 1: 改 UI**

删除 `systemMode` state、「新系统」radio 与新系统表单块、`newSystem` state 与 `setNew`；`SystemOption.status` 类型去掉 `'pending'` 之外不受影响（保留）。归属系统固定 `<select>`（必填），`systems.length===0` 时禁用并显示「暂无可选系统，请联系管理员在后台建档」。`payload` 恒为 `{ system_id: Number(systemId), request_type, applicant_name, applicant_empno, scenario, remark, items }`（类型断言对齐 `SubmitApplicationInput`）。

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无 `page.tsx` 相关错误

- [ ] **Step 3: 提交**

```bash
git add src/app/page.tsx
git commit -m "feat(ui): 申请门户移除新系统随单建档, 仅选已有系统"
```

---

### Task 11: 管理端系统列表新建系统表单

**Files:**
- Modify: `src/app/admin/systems/page.tsx`

**Interfaces:**
- Consumes: `POST /api/admin/systems`（Task 3）、`adminApi`。

- [ ] **Step 1: 改 UI**

顶部加「新建系统」按钮切换 `showForm`；表单含系统编码/名称/负责人姓名/负责人工号四输入 + 提交/取消；提交调 `adminApi('/api/admin/systems',{method:'POST',body:{...}})`，成功 `load()` 并折叠表单、清空输入，失败经 `alert alert-error` 展示 `ApiError.message`。

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 3: 提交**

```bash
git add src/app/admin/systems/page.tsx
git commit -m "feat(ui): 管理端系统列表新建系统表单"
```

---

### Task 12: 系统详情页（调用量图 + ChartCard + 授权面板 + 改期）

**Files:**
- Modify: `src/app/admin/systems/[id]/page.tsx`

**Interfaces:**
- Consumes: `RequestsTrendChart`/`RequestsMonthChart`/`RequestsByModelChart`/`ChartCard`（Task 9）、`POST /api/admin/systems/[id]/grants`（Task 5）、`GET /api/admin/models`、metrics 响应新增 `requests`（Task 6）。

- [ ] **Step 1: 用量区改造**

`MetricsResp` 的 `timeseries`/`byModel` 类型加 `requests`。用量区各图统一用 `ChartCard` 包裹（loading/error/empty 交给 ChartCard）；在 Token 趋势/自然月/按模型图旁增调用量对应图（`RequestsTrendChart` 用 `metrics.timeseries`、`RequestsMonthChart` 用 `monthSeries`、`RequestsByModelChart` 用 `metrics.byModel`）。

- [ ] **Step 2: 授权面板 + 改期**

「当前模型权限」卡上方加面板：加载 `GET /api/admin/models` 得模型列表，下拉仅列 `enabled && route_name` 项；到期日 `input[type=date]`（留空=长期）；原因输入；提交 `adminApi('/api/admin/systems/${id}/grants',{method:'POST',body:{model_id, requested_expires_at: date||null, reason}})` → 成功 `load()`。每条 `active` 权限行操作列在「撤销」旁加「改期」按钮：`prompt` 输入新到期日（留空转长期）→ 同接口带该行 `model_id`。

- [ ] **Step 3: 类型检查 + 构建**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 4: 提交**

```bash
git add "src/app/admin/systems/[id]/page.tsx"
git commit -m "feat(ui): 系统详情调用量图表+ChartCard+管理员增改期面板"
```

---

### Task 13: 管理端总览调用量 TopN

**Files:**
- Modify: `src/app/admin/page.tsx`

**Interfaces:**
- Consumes: overview 响应 `topNByRequests`（Task 8）。

- [ ] **Step 1: 改 UI**

`Overview` 接口加 `topNByRequests: { consumerName: string; requests: number }[]`；在既有 Token TopN 展示旁增「调用量 TopN」列表（结构对齐，值显示 `requests`）。

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 3: 提交**

```bash
git add src/app/admin/page.tsx
git commit -m "feat(ui): 总览调用量 TopN"
```

---

### Task 14: README 更新

**Files:**
- Modify: `README.md`

- [ ] **Step 1: 改文档**

- §3 环境变量表加 `METRICS_CACHE_TTL_SEC`（否 / 默认 `60` / 用量查询进程内缓存 TTL，`0` 禁用）。
- §4：申请门户改为「归属系统仅可选已有系统」；管理端 `/admin/systems` 增「新建系统」；系统详情增「管理员手动新增/改期/撤销模型权限」；用量增「调用量趋势/按模型/全局 TopN」。
- §7：申请门户不再建档；管理员改期全自由（可缩短/转长期），仍拒绝过期日。
- §8：新增 `POST /api/admin/systems`、`POST /api/admin/systems/[id]/grants`；`overview` 增 `topNByRequests`；`POST /api/applications` 响应去 `newSystem`、body `system_id` 必填。

- [ ] **Step 2: 提交**

```bash
git add README.md
git commit -m "docs: README 同步建档/手动授权/调用量看板/缓存env"
```

---

### Task 15: 全量验证

**Files:** 无（仅验证）

- [ ] **Step 1: 全量测试**

Run: `npm test`
Expected: 全绿

- [ ] **Step 2: 类型检查**

Run: `npx tsc --noEmit`
Expected: 无错误

- [ ] **Step 3: 生产构建**

Run: `npm run build`
Expected: 构建成功（页面静态、API force-dynamic）

- [ ] **Step 4: 若上述任一失败**

定位失败任务修复后重跑；全绿后如有零散改动一并提交：

```bash
git add -A && git commit -m "chore: 全量验证修复"
```

---

## Self-Review

**Spec coverage：** §4.1→T2、§4.2(adminCreateSystem)→T1、§4.2(submit去new_system)→T2、§4.3(POST systems)→T3、§4.3(applications响应)→T2、§4.4(page.tsx)→T10、§4.4(admin systems页)→T11、§5.1→T6、§5.2(metrics路由)→T6透传/overview→T8、§5.3(usage/charts/ChartCard)→T9、§5.3(详情页图)→T12、§5.3(总览TopN)→T13、§5.4(缓存)→T7、§6.1(adminUpsertGrant)→T4、§6.2(POST grants)→T5、§6.3(详情页面板/改期)→T12、§7(测试)→各任务内嵌 + T15、§8/§9(README/env)→T7/T14。全覆盖。

**Type consistency：** `adminUpsertGrant` 返回 `{applicationId, firstActivated}`（T4 定义，T5 消费一致）；`adminCreateSystem` 返回 `{id}`（T1 定义，T3/T12 消费一致）；`overviewTopNByRequests` 返回 `{consumerName, requests}[]`（T6 定义，T8/T13 消费一致）；`TsPoint`/`ByModel` 加 `requests`（T9 定义，T6 服务层产出、T12 消费一致）；`CachingPromClient implements PromPort`（T7，deps 注入 MetricsService 一致）。

**Review Focus 落点：** (1)→T2 Step5「缺 system_id→400」；(2)→T1/T3 重复&非法编码；(3)→T4/T5 过期日&停用系统；(4)→T7 缓存测试；(5)→T6 空结果 + T9 ChartCard 空态。均已绑定测试。

**Proportion：** 计划以签名/断言/关键值为主，未逐字转写业务体与既有测试全量迁移（T2 给迁移模式与代表性断言，其余按模式类推），长度与 spec 相当。
