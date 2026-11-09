# 统一应用网关接入：用户登录、多负责人与「我的」用户面 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 接入统一应用网关实现用户登录（纯信任 `X-Employeenum` 头），申请人免填身份、负责人可自助查看负责系统的 API Key，系统支持多负责人（只用工号）。

**Architecture:** 方案 A——用户无应用级会话，每个请求经 `requireUser` 守卫从网关注入的 `X-Employeenum` 取工号（dev 模式用环境变量模拟）；新增 `system_owners` 多负责人表（schema v5→v6 兼容迁移）；新增 `/api/me/*` 用户面；姓名字段全链路退场（DB 列保留、新写入为 `''`）。管理端登录不动（本地账号密码 + JWT）。

**Tech Stack:** Next.js 14 App Router / TypeScript strict / better-sqlite3 / Zod / Vitest

**Spec:** `docs/superpowers/specs/2026-11-09-gateway-auth-multi-owner-design.md`（本计划从该 spec 推导，执行者须同时阅读）

## Global Constraints

- 管理端登录保持本地账号密码 + JWT（`ADMIN_USERNAME`/`ADMIN_PASSWORD`/`JWT_SECRET`），不走网关身份。
- 身份只用工号：`applicant_name`/`owner_name` DB 列保留（NOT NULL），新写入一律 `''`，UI 不再展示姓名。
- 配置 fail-fast：非法值启动即抛错，禁止静默兜底（风格对齐 `parseScanInterval`）。
- DB 迁移只允许加表/加列/改数据，绝不改列/删列/重建表；旧列保留。
- `system_owners` 工号统一 trim 后入库，唯一性由 `UNIQUE(system_id, owner_empno)` 兜底。
- API Route Handler 是薄适配层：鉴权、解析、调 service、返回；业务规则在 service。
- 所有测试用 `SQLITE_PATH=:memory:`；测试默认身份经 `vitest.config.ts` 注入 `AUTH_MODE=dev`、`DEV_USER_EMPNO=DEV001`。
- 每任务结束 `npx tsc --noEmit` 必须干净；合并门槛 `make ci`（typecheck + test + build）。
- 提交遵循 Conventional Commits；不提交 `secret.yaml`/`.env.local`/`data/*.sqlite`。
- `higress/` 是 vendored 上游仓库，不在本次改动范围。
- 单副本硬约束不受影响：本次不新增任何后台任务/调度器。

## Review Focus

spec 未显式覆盖、最可能咬人的五类输入（均已 pin 到对应任务的测试）：

1. **gateway 模式下头缺失/为空串**：用户绕过网关直连或网关免认证路径未清头 → 应用必须 401，绝不能放行（Task 1 路由级再验：Task 4 的 `gateway 401` 用例）。
2. **历史 `system_snapshot` JSON 无 `owner_empnos` 字段**（v6 前提交的申请）：hydrate 必须回退 `[owner_empno]`，不能让看板 500（Task 4）。
3. **「我的」过滤中 `systemIds` 为空数组**（用户既无申请又不负责任何系统）：SQL 不得拼出空 `IN ()`，应返回空集（Task 5）。
4. **揭示接口对不存在/非本人负责的 consumer**：404/403 语义正确且不泄露明文（Task 6）。
5. **`credential=null` 的旧消费者**（改造前签发、明文未存）：揭示接口仍 200 + null，前端可提示（Task 6）。

---

### Task 1: 配置与用户守卫

**Files:**
- Modify: `src/lib/config.ts`
- Create: `src/lib/auth/userGuard.ts`
- Modify: `vitest.config.ts`
- Test: `tests/userGuard.test.ts`（新）、`tests/config.test.ts`（增补）

**Interfaces:**
- Produces: `AppConfig` 新增 `authMode: 'gateway' | 'dev'`、`devUserEmpno: string`（dev 模式下非空）、`basePath: string`（默认 `''`）。
- Produces: `src/lib/auth/userGuard.ts` 导出 `requireUser(request: Request, cfg: Pick<AppConfig, 'authMode' | 'devUserEmpno'>): { empno: string } | Response`（同步函数；gateway 读 `X-Employeenum` 头并 trim，空/缺失返回 401 `{"error":"unauthorized"}`；dev 返回 `{empno: cfg.devUserEmpno}`）。401 Response 构造与 `guard.ts` 的 `unauthorized()` 一致。
- Consumes: 无（首个任务）。

- [ ] **Step 1: 在 `tests/config.test.ts` 写失败测试**

新增用例（直接传 env 对象调 `loadConfig`，风格与现有用例一致）：

```ts
test('AUTH_MODE 非法值 → 启动报错', () => {
  expect(() => loadConfig({ ...baseEnv, AUTH_MODE: 'sso' })).toThrow(/AUTH_MODE/)
})
test('dev 模式缺 DEV_USER_EMPNO → 报错', () => {
  expect(() => loadConfig({ ...baseEnv, DEV_USER_EMPNO: '' })).toThrow(/DEV_USER_EMPNO/)
})
test('gateway 模式配置 DEV_USER_EMPNO → 报错（防生产误用模拟身份）', () => {
  expect(() => loadConfig({ ...baseEnv, AUTH_MODE: 'gateway', DEV_USER_EMPNO: 'X' })).toThrow(/DEV_USER_EMPNO/)
})
test('BASE_PATH 非法（缺前导斜杠/多段/含空格）→ 报错', () => {
  expect(() => loadConfig({ ...baseEnv, BASE_PATH: 'myapp1' })).toThrow(/BASE_PATH/)
  expect(() => loadConfig({ ...baseEnv, BASE_PATH: '/a/b' })).toThrow(/BASE_PATH/)
})
test('合法 gateway 配置 → authMode=gateway、basePath 生效', () => {
  const c = loadConfig({ ...baseEnv, AUTH_MODE: 'gateway', BASE_PATH: '/myapp1' })
  expect(c.authMode).toBe('gateway')
  expect(c.basePath).toBe('/myapp1')
})
```

其中 `baseEnv` 沿用该文件现有构造合法 env 的写法（必填七项齐全；注意该文件现有 env 若未设 AUTH_MODE，`loadConfig` 修改后缺省 `dev` 需要 DEV_USER_EMPNO——baseEnv 显式加 `AUTH_MODE: 'dev', DEV_USER_EMPNO: 'DEV001'`）。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/config.test.ts`
Expected: FAIL（`authMode` 不存在 / 抛错断言不成立）

- [ ] **Step 3: 实现 `config.ts` 扩展**

新增 `parseAuthMode(raw)`（缺省 `'dev'`；只接受 `'gateway'|'dev'`，其它 throw `AUTH_MODE 必须是 gateway 或 dev`）、组合校验（`gateway && DEV_USER_EMPNO 非空 → throw`；`dev && DEV_USER_EMPNO 空 → throw`）、`parseBasePath(raw)`（缺省 `''`；非空必须匹配 `/^\/[A-Za-z0-9._-]+$/` 单段，否则 throw）。`AppConfig` 增三个字段并在 `loadConfig` 装配。注释说明各模式语义，风格对齐现有中文注释。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/config.test.ts`
Expected: PASS

- [ ] **Step 5: 写 `tests/userGuard.test.ts` 失败测试**

```ts
import { describe, test, expect } from 'vitest'
import { requireUser } from '../src/lib/auth/userGuard'

const gw = { authMode: 'gateway' as const, devUserEmpno: '' }
const dev = { authMode: 'dev' as const, devUserEmpno: 'DEV001' }
const req = (headers: Record<string, string> = {}) =>
  new Request('http://x/api/me', { headers })

describe('requireUser', () => {
  test('gateway 有头 → 返回工号', () => {
    const r = requireUser(req({ 'X-Employeenum': '20801' }), gw)
    expect(r).toEqual({ empno: '20801' })
  })
  test('gateway 头带空格 → trim 后返回', () => {
    const r = requireUser(req({ 'X-Employeenum': ' 20801 ' }), gw)
    expect(r).toEqual({ empno: '20801' })
  })
  test('gateway 无头 / 空头 → 401 Response', () => {
    for (const r of [requireUser(req(), gw), requireUser(req({ 'X-Employeenum': ' ' }), gw)]) {
      expect(r).toBeInstanceOf(Response)
      expect((r as Response).status).toBe(401)
    }
  })
  test('dev 模式 → 返回模拟工号', () => {
    expect(requireUser(req(), dev)).toEqual({ empno: 'DEV001' })
  })
})
```

- [ ] **Step 6: 运行确认失败**

Run: `npx vitest run tests/userGuard.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 7: 实现 `src/lib/auth/userGuard.ts`**

文件头注释说明「网关注入可信工号头（网关文档 5.3：伪造头被强制清除），应用 100% 信任，无需二次校验；gateway 模式前提是网络策略禁止绕过网关直连」。实现 `requireUser`（同步、纯函数，见 Interfaces 签名）。401 用与 `guard.ts` 相同的 JSON 体。

- [ ] **Step 8: 运行确认通过**

Run: `npx vitest run tests/userGuard.test.ts`
Expected: PASS

- [ ] **Step 9: `vitest.config.ts` 注入测试默认身份**

`test.env` 增加 `AUTH_MODE: 'dev'`、`DEV_USER_EMPNO: 'DEV001'`（在所有测试文件执行前注入 process.env；文件内显式赋值仍可覆盖；`config.test.ts` 直传 env 对象不受影响）。加注释「Task 1 起 /api/* 逐步加用户守卫，全部现有测试需要一个默认登录身份」。

- [ ] **Step 10: 全量回归 + 类型检查**

Run: `npx tsc --noEmit && npm test`
Expected: 全部 PASS（现有测试经 dev 模拟身份不受守卫影响）

- [ ] **Step 11: Commit**

```bash
git add src/lib/config.ts src/lib/auth/userGuard.ts vitest.config.ts tests/userGuard.test.ts tests/config.test.ts
git commit -m "feat: 用户守卫 requireUser 与 AUTH_MODE/DEV_USER_EMPNO/BASE_PATH 配置"
```

---

### Task 2: system_owners 表、v5→v6 迁移与仓储

**Files:**
- Modify: `src/lib/db/schema.sql`
- Modify: `src/lib/db/index.ts`
- Create: `src/lib/db/systemOwners.repo.ts`
- Create: `tests/fixtures/schema-v5.sql`
- Test: `tests/systemOwners.repo.test.ts`（新）、`tests/db.test.ts`（增补）

**Interfaces:**
- Produces: `REQUIRED_SCHEMA_VERSION = 6`。
- Produces: `src/lib/db/systemOwners.repo.ts` 导出：

```ts
export interface SystemOwnerRow { id: number; system_id: number; owner_empno: string; created_at: string }
export class SystemOwnersRepo {
  constructor(db: DB)
  listBySystem(systemId: number): string[]          // 工号数组，按 id 升序
  listOwnedSystemIds(empno: string): number[]       // 工号 → system_id 数组，按 id 升序
  isOwner(systemId: number, empno: string): boolean // trim 后精确匹配
  add(systemId: number, empno: string, nowIso: string): void      // trim + INSERT OR IGNORE
  remove(systemId: number, empno: string): void                   // 删除该 (system, empno) 行
  replaceAll(systemId: number, empnos: string[], nowIso: string): void // 全删 + 逐个 add（去重/trim）
}
```

- Consumes: 无（独立于 Task 1）。

- [ ] **Step 1: 建 `tests/fixtures/schema-v5.sql`**

将当前 `src/lib/db/schema.sql` 原样拷贝为 v5 基线（文件头注释「v5 时点 schema 快照，供 v5→v6 迁移测试」）。此步在改动 schema.sql **之前**完成。

- [ ] **Step 2: 写 `tests/db.test.ts` 失败测试（迁移）**

按该文件现有 fixture 测试风格（参考 v1 迁移用例的建库方式）：

```ts
test('v5 库 → openDb 自动迁移至 v6：system_owners 建表 + 存量 owner 迁入', () => {
  // 用 readFileSync 读 tests/fixtures/schema-v5.sql 建库，插入 2 个系统（owner_empno 各不同，
  // 其中一个 owner_empno=''），PRAGMA user_version=5，关闭后 openDb 重开
  // 断言：user_version=6；SystemOwnersRepo.listBySystem 迁入非空 owner_empno；
  //       owner_empno='' 的系统迁入 0 个负责人；重复 openDb 幂等
})
test('v6 库（schema.sql 新建）→ system_owners 可用且存量迁移 INSERT OR IGNORE 无重复', () => {
  // 全新 :memory: 库经 openDb → 插入系统 → 手工再执行一次迁移 INSERT 语句 → 仍唯一
})
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/db.test.ts`
Expected: FAIL（`system_owners` 表不存在 / user_version 仍 5 被拒）

- [ ] **Step 4: 实现 schema 与迁移**

`schema.sql` 末尾追加 spec §4.1 的 `system_owners` 表与索引（带中文注释：负责人多对多、工号唯一、v6）。`db/index.ts`：`REQUIRED_SCHEMA_VERSION = 6`；`from === 4` 分支去掉末尾 `return`（落 user_version=5 后继续）；新增 `from === 5` 分支：`db.exec(schema.sql)`（幂等）→ 存量迁移 `INSERT OR IGNORE INTO system_owners(system_id, owner_empno, created_at) SELECT id, owner_empno, created_at FROM business_systems WHERE owner_empno <> ''` → `user_version = 6`。更新文件头版本历史注释。

- [ ] **Step 5: 运行确认通过**

Run: `npx vitest run tests/db.test.ts`
Expected: PASS

- [ ] **Step 6: 写 `tests/systemOwners.repo.test.ts` 失败测试**

```ts
// 通用 setup：openDb(':memory:') + 建一个系统（经 SystemsRepo.insert）
test('add 后 listBySystem / listOwnedSystemIds / isOwner 可查', () => { /* 工号 ' 20801 ' trim 入库 */ })
test('add 重复工号 → 幂等无重复（UNIQUE 兜底）', () => { /* listBySystem 长度 1 */ })
test('remove 删除指定工号，其他保留', () => {})
test('replaceAll 整体替换并去重', () => { /* ['A','B','A'] → ['A','B'] */ })
test('isOwner 精确匹配：未录入工号 false', () => {})
```

- [ ] **Step 7: 运行确认失败**

Run: `npx vitest run tests/systemOwners.repo.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 8: 实现 `src/lib/db/systemOwners.repo.ts`**

见 Interfaces 签名；`replaceAll` = 事务外由调用方保证（service 事务内调用）；内部 SQL 直写（对齐其他 repo 风格，prepare 语句）。

- [ ] **Step 9: 运行确认通过 + 回归**

Run: `npx vitest run tests/systemOwners.repo.test.ts tests/db.test.ts && npm test`
Expected: PASS

- [ ] **Step 10: Commit**

```bash
git add src/lib/db/schema.sql src/lib/db/index.ts src/lib/db/systemOwners.repo.ts tests/fixtures/schema-v5.sql tests/systemOwners.repo.test.ts tests/db.test.ts
git commit -m "feat: system_owners 多负责人表与 v5→v6 迁移"
```

---

### Task 3: 建档/导入/负责人维护改为工号数组（service + admin API）

**Files:**
- Modify: `src/lib/validation/applicationSchema.ts`
- Modify: `src/lib/services/applicationService.ts`
- Modify: `src/lib/db/systems.repo.ts`
- Modify: `src/lib/deps.ts`
- Modify: `src/app/api/admin/systems/route.ts`
- Modify: `src/app/api/admin/systems/[id]/route.ts`
- Test: `tests/applicationService.test.ts`（增补）、`tests/systems.repo.test.ts`（改造）、`tests/api.admin.test.ts`（增补/改造）

**Interfaces:**
- Consumes: `SystemOwnersRepo`（Task 2 全部方法）。
- Produces: `newSystemSchema = { system_code, name, owner_empnos: z.array(z.string().trim().min(1).max(100)).min(1, '至少一名负责人').max(20) }`（`externalImportSchema` 经 `...newSystemSchema.shape` 自动继承）。
- Produces: `NewSystemInput` / `ExternalImportInput` 的 `owner_name`/`owner_empno` 替换为 `owner_empnos: string[]`。
- Produces: `ApplicationService.adminCreateSystem(input: NewSystemInput, admin: string): { id }`——建档时 `business_systems` 落 `owner_name=''`、`owner_empno=input.owner_empnos[0]`，同时 `systemOwners.replaceAll(id, owner_empnos, now)`；`importExternalConsumer` 同口径。
- Produces: `ApplicationService.updateSystemProfile(id: number, patch: { name?: string; owner_empnos?: string[] }, admin: string): void`——单事务：系统不存在 → BusinessRuleError；`name` 走 `SystemsRepo.updateProfile`（收窄后仅 name）；`owner_empnos` 走 `replaceAll`；审计 `action='update_system'`。
- Produces: `SystemsRepo.updateProfile(id, patch: { name?: string }, nowIso)`——删除 owner 两参数（owner 维护移交 SystemOwnersRepo）。
- Produces: `Deps.systemOwners: SystemOwnersRepo`；`GET /api/admin/systems` 与 `GET /api/admin/systems/[id]` 返回行新增 `owner_empnos: string[]`；`PATCH /api/admin/systems/[id]`（body `{ name?, owner_empnos? }` → 200；404 系统；400 校验）。

- [ ] **Step 1: 写 `tests/applicationService.test.ts` 失败测试**

```ts
test('adminCreateSystem 多负责人：system_owners 落全量，business_systems.owner_name 为空串', () => {
  // input.owner_empnos: ['20801', '20802']
  // 断言 systemOwners.listBySystem(id) === ['20801','20802']
  // 断言 systems.getById(id).owner_name === '' 且 owner_empno === '20801'
})
test('importExternalConsumer 多负责人同口径', () => { /* 同上断言 */ })
test('updateSystemProfile 改名 + 换负责人数组（整体替换）+ 审计落库', () => {})
test('updateSystemProfile 系统不存在 → BusinessRuleError', () => {})
```

同步改造该文件与 `tests/api.admin.test.ts` 中所有 `adminCreateSystem`/import 调用的入参（`owner_name`/`owner_empno` → `owner_empnos: [...]`），以及 `tests/systems.repo.test.ts` 中 `updateProfile` 用例（改为只改 name，断言 owner 字段不再可经此修改）。

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/applicationService.test.ts tests/api.admin.test.ts tests/systems.repo.test.ts`
Expected: FAIL（类型不匹配 / 断言失败）

- [ ] **Step 3: 实现 schema、service、repo、deps、admin API**

- `applicationSchema.ts`：`newSystemSchema` 按上述签名改造（注释：全链路只用工号，姓名退场）。
- `applicationService.ts`：`NewSystemInput`/`ExternalImportInput` 改 `owner_empnos`；`adminCreateSystem`/`importExternalConsumer` 按接口落 `system_owners`（同事务内）；新增 `updateSystemProfile`（见 Interfaces）。
- `systems.repo.ts`：`updateProfile` 收窄为 `{ name?: string }`；`insert` 签名不变（service 负责 owner 两列传 `''`/`empnos[0]`）。
- `deps.ts`：`new SystemOwnersRepo(db)` 装配为 `systemOwners`，加入 `Deps` 接口与单例。
- `GET /api/admin/systems`：行组装时 `owner_empnos: deps.systemOwners.listBySystem(s.id)`；`GET /api/admin/systems/[id]`：`system` 附 `owner_empnos`；`[id]/route.ts` 新增 `PATCH`（zod inline schema `{ name?: string().trim().min(1).max(100), owner_empnos?: array 同 newSystemSchema }` → `updateSystemProfile`；isBusinessRuleError → 400）。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/applicationService.test.ts tests/api.admin.test.ts tests/systems.repo.test.ts`
Expected: PASS

- [ ] **Step 5: 全量回归**

Run: `npx tsc --noEmit && npm test`
Expected: PASS（`api.applications.test.ts` 中 `seedSystem` 若经 `adminCreateSystem`，暂按新签名同步改为 `owner_empnos`，属机械适配）

- [ ] **Step 6: Commit**

```bash
git add -A src/lib src/app/api/admin tests
git commit -m "feat: 系统建档/导入/负责人维护改为工号数组（多负责人）"
```

---

### Task 4: 申请提交链路（工号由守卫注入 + 负责人校验 + 快照退姓名）

**Files:**
- Modify: `src/lib/validation/applicationSchema.ts`
- Modify: `src/lib/services/applicationService.ts`
- Modify: `src/lib/db/applications.repo.ts`
- Modify: `src/app/api/applications/route.ts`
- Test: `tests/applicationService.test.ts`（增补）、`tests/api.applications.test.ts`（改造+增补）

**Interfaces:**
- Consumes: `requireUser`（Task 1）、`SystemOwnersRepo.isOwner/listBySystem`（Task 2）。
- Produces: `submitApplicationSchema` 删除 `applicant_name`/`applicant_empno` 两个字段（Zod 默认 strip 多余字段）。
- Produces: `SubmitInput` 删 `applicant_name`，`applicant_empno: string` 必填由**调用方传入**；`submit(input)` 行为：事务内校验 `isOwner(system_id, applicant_empno)` → 否则 `BusinessRuleError('只有系统负责人可提交申请')`；快照 `{ system_code, name, owner_empnos: string[] }`；`applications.insert` 落 `applicant_name: ''`；审计 `actor` 从 `'applicant'` 改为 `input.applicant_empno`。
- Produces: `SystemSnapshot = { system_code: string; name: string; owner_empnos: string[] }`；`applications.repo.ts` 的 `hydrate` 对历史快照归一：`owner_empnos: Array.isArray(s.owner_empnos) ? s.owner_empnos : [s.owner_empno].filter(Boolean)`（历史快照含 `owner_name`/`owner_empno`，多余字段忽略）。
- Produces: `POST /api/applications` 先过 `requireUser`（401 直接 return），再 `applicant_empno = empno` 注入后调 service。

- [ ] **Step 1: 写 `tests/applicationService.test.ts` 失败测试**

```ts
test('非负责人提交 → BusinessRuleError("只有系统负责人可提交申请")', () => {
  // 建档 owner_empnos: ['20801']，submit applicant_empno: '99999'
})
test('负责人提交 → 快照含 owner_empnos 数组、applicant_name 落空串、审计 actor=工号', () => {
  // 断言 repo 取回的 system_snapshot.owner_empnos === ['20801','20802']（建档时两个负责人）
  // 断言 applicationRow.applicant_name === ''；audit_logs 最近一条 submit 的 actor === '20801'
})
test('submit 入参仍带 applicant_name 字段（类型已删，多余键被忽略）不报错', () => {
  // 以 { ...validInput, applicant_name: '遗留字段' } as any 提交 → 201 正常（防御旧客户端）
})
```

同步改造 `tests/api.applications.test.ts`：`baseAdd` 删除 `applicant_name`/`applicant_empno`；`seedSystem` 建档 `owner_empnos: ['DEV001']`（与 vitest 注入的 dev 模拟工号一致，保证存量用例继续通过）。新增路由级用例：

```ts
test('gateway 模式无 X-Employeenum → 401', async () => {
  // process.env.AUTH_MODE='gateway'; delete process.env.DEV_USER_EMPNO; resetDeps()
  // POST 合法 body → 401；结束后恢复 AUTH_MODE='dev'、DEV_USER_EMPNO='DEV001'（afterEach/finally）
})
test('dev 身份（DEV001）为负责人 → 201；建档负责人不含 DEV001 → 400 只有系统负责人可提交申请', async () => {})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/applicationService.test.ts tests/api.applications.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现四处改造**

按 Interfaces 逐项实现。`route.ts` POST 头部注释更新（免登→网关登录）：守卫 → schema 校验 → 注入 `applicant_empno` → 未来性校验 → `submit`。`applications.repo.ts` 顶部 `SystemSnapshot` 注释说明历史归一（Review Focus #2）。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/applicationService.test.ts tests/api.applications.test.ts`
Expected: PASS

- [ ] **Step 5: 全量回归 + 类型检查**

Run: `npx tsc --noEmit && npm test`
Expected: PASS（`GET /api/applications` 尚未加守卫/过滤——下一任务；本任务只动 POST 链路）

- [ ] **Step 6: Commit**

```bash
git add src/lib/validation/applicationSchema.ts src/lib/services/applicationService.ts src/lib/db/applications.repo.ts src/app/api/applications/route.ts tests/applicationService.test.ts tests/api.applications.test.ts
git commit -m "feat: 申请提交从网关身份注入工号并校验系统负责人"
```

---

### Task 5: 查询链路（「我的」过滤 + 守卫覆盖 + 健康端点）

**Files:**
- Modify: `src/lib/db/applications.repo.ts`
- Modify: `src/app/api/applications/route.ts`（GET）
- Modify: `src/app/api/systems/route.ts`
- Modify: `src/app/api/models/route.ts`
- Create: `src/app/api/health/route.ts`
- Test: `tests/api.applications.test.ts`（增补）、`tests/api.me.test.ts` 预留的 GET 过滤用例也在此（就写在 applications 测试内）

**Interfaces:**
- Consumes: `requireUser`、`SystemOwnersRepo.listOwnedSystemIds`。
- Produces: `ApplicationsRepo.listPage(opts: { status?: ApplicationStatus; limit: number; offset: number; empno?: string; systemIds?: number[] })` 与 `countAll(status?, scope?: { empno: string; systemIds: number[] })`——带 scope 时 `WHERE (applicant_empno = ? OR system_id IN (...))` 与 status 组合；`systemIds` 空数组的唯一效果是「仅看自己提交的」（不得拼空 `IN ()`，Review Focus #3）。
- Produces: `GET /api/applications`、`GET /api/systems`、`GET /api/models` 均先过 `requireUser`（401）；`/api/systems` 只返回我负责的系统（`listOwnedSystemIds` → 按 id 过滤，保持排除 disabled/external）；`GET /api/applications` 的 `toPublicView` 删除 `applicant_name` 字段（只透 `applicant_empno`）。
- Produces: `GET /api/health`——无鉴权；`try { getDeps() } catch → 503`，成功返回 `200 { status: 'ok' }`（就绪探针新目标；DB/依赖不可用 → 503）。

- [ ] **Step 1: 写失败测试**

`tests/api.applications.test.ts` 增补：

```ts
test('GET 看板只看自己的：自己提交 ∪ 自己负责系统的', async () => {
  // 系统A owner=['DEV001']，系统B owner=['OTHER1']（用例内直接以 OTHER1 为 applicant_empno 经 service.submit 落两条申请）
  // DEV001 对系统A提交1条；OTHER1 对系统B提交2条
  // GET（dev 身份 DEV001）→ 只含 DEV001 提交的1条 ∪ 系统B的2条（我负责系统B？不负责）——
  //   修正场景：系统B owner 含 DEV001 → 命中2条；再建系统C owner=['OTHER1'] 提交1条 → 不出现
})
test('GET 看板 systemIds 为空（不负责任何系统）→ 仅自己提交的；两者皆无 → 空列表不报错', async () => {})
test('GET /api/systems 只返回我负责的系统', async () => { /* A(DEV001) + C(OTHER1) → 只有 A */ })
test('GET /api/models 无身份（gateway 模式无头）→ 401；dev → 200 原有形状', async () => {})
test('GET /api/health → 200 {status:"ok"}', async () => { /* import health route 直接调用 */ })
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.applications.test.ts`
Expected: FAIL（systems/models 未过滤或 401 未实现）

- [ ] **Step 3: 实现**

按 Interfaces 实现。`listPage`/`countAll` 动态拼 WHERE（参数化占位符 `?` 逐个 push，不拼字符串值）；`/api/systems`、`/api/models`、GET `/api/applications` 接守卫；`health/route.ts` 新建（注释：就绪探针专用，与鉴权解耦，不透出业务数据）。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.applications.test.ts`
Expected: PASS

- [ ] **Step 5: 全量回归 + 类型检查**

Run: `npx tsc --noEmit && npm test`
Expected: PASS（凡匿名调 `/api/models`/`/api/systems` 的既有测试均已在 dev 模式下自然通过；若有显式断言匿名 200 的用例，改为断言 dev 身份 200）

- [ ] **Step 6: Commit**

```bash
git add src/lib/db/applications.repo.ts src/app/api/applications/route.ts src/app/api/systems/route.ts src/app/api/models/route.ts src/app/api/health/route.ts tests/api.applications.test.ts
git commit -m "feat: 申请看板/系统选择器/模型目录加登录与我的过滤，新增 /api/health 探针端点"
```

---

### Task 6: /api/me/* 用户面三端点

**Files:**
- Create: `src/app/api/me/route.ts`
- Create: `src/app/api/me/systems/route.ts`
- Create: `src/app/api/me/consumers/[id]/credential/route.ts`
- Test: `tests/api.me.test.ts`（新）

**Interfaces:**
- Consumes: `requireUser`、`SystemOwnersRepo.listOwnedSystemIds/listBySystem`、`ConsumersRepo.getBySystemId/getCredentialById`、`AuditRepo.log`。
- Produces:
  - `GET /api/me` → `200 { empno: string }`。
  - `GET /api/me/systems` → `200 { systems: Array<{ id, system_code, name, status, consumer: { id, consumer_name, status, credential_mask, issued_at, sync_state } | null }> }`（consumer 不含明文）。
  - `GET /api/me/consumers/[id]/credential` → 校验顺序：id 非法 400 → consumer 不存在 404 → `isOwner(consumer.system_id, empno)` false → 403 → `getCredentialById` 返回 `200 { consumer_name, credential: string | null }`（null 交前端提示，Review Focus #4/#5）；成功揭示时审计 `action='reveal_credential'`、`target_type='consumer'`、actor=工号、detail `{ by: 'owner' }`（不含明文）。

- [ ] **Step 1: 写 `tests/api.me.test.ts` 失败测试**

setup 同 `api.applications.test.ts` 风格（env + `:memory:` + beforeEach 建模型/系统）。场景：

```ts
test('GET /api/me → dev 身份 { empno: "DEV001" }', async () => {})
test('GET /api/me/systems → 仅我负责的系统 + consumer 摘要（无明文字段）', async () => {
  // 建 2 系统（A owner DEV001、B owner OTHER1），A 经审批开通消费者（或直接 consumers.reserve + 手工 activate）
  // 断言：仅 A 返回；consumer 含 credential_mask；JSON 序列化结果不含 'credential"' 明文键
})
test('credential 揭示：负责人 → 200 + 明文 + 审计 reveal_credential', async () => {})
test('credential 揭示：非负责人 → 403 且不返回明文', async () => {})
test('credential 揭示：consumer 不存在 → 404；id 非法 → 400', async () => {})
test('credential 揭示：credential=null（未开通）→ 200 { credential: null }', async () => {})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.me.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现三个 route**

均 `export const dynamic = 'force-dynamic'`，守卫 → 组装/校验 → 返回（薄适配层；负责人判定与审计语义见 Interfaces，注释对齐 spec §5.2/§5.4）。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/api.me.test.ts`
Expected: PASS

- [ ] **Step 5: 全量回归 + 类型检查**

Run: `npx tsc --noEmit && npm test`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/app/api/me tests/api.me.test.ts
git commit -m "feat: /api/me 用户面（身份/我的系统/负责人按需揭示 Key）"
```

---

### Task 7: 门户首页改造

**Files:**
- Modify: `src/app/page.tsx`
- Test: 以 `npx tsc --noEmit` + `npm run build` + dev 手工冒烟验证（项目对页面无组件测试；e2e smoke 不在本轮扩展）

**Interfaces:**
- Consumes: `GET /api/me`、改造后的 `GET /api/systems`、`GET /api/applications`、`submitApplicationSchema`（Task 4-5 已定型）；`GET /api/models` 形状不变。
- Produces: 门户首页新 UI（无新接口）。

- [ ] **Step 1: 改造 `page.tsx`**

- 顶部新增身份栏：`GET /api/me` 显示「工号 DEV001」（401 时展示「请通过统一应用网关访问」提示并隐藏表单）。
- 删除「申请人名称」「申请人工号」两个输入框及 `form.applicant_name/applicant_empno` 状态；payload 不再含身份字段。
- 系统选择器空列表文案改为「暂无你负责的系统，请联系管理员将你添加为系统负责人」。
- 看板「申请人」列只显 `applicant_empno`（接口已不回 `applicant_name`）。
- 「管理员登录 →」裸 `<a href="/admin/login">` 改为 `next/link` 的 `<Link href="/admin/login">`（basePath 兼容）；新增「我的系统」入口 `<Link href="/my-systems">`。

- [ ] **Step 2: 类型检查 + 构建验证**

Run: `npx tsc --noEmit && npm run build`
Expected: 均通过

- [ ] **Step 3: dev 手工冒烟**

Run: `AUTH_MODE=dev DEV_USER_EMPNO=DEV001 SQLITE_PATH=:memory: npm run dev`（内存库每次重启为空，仅验证页面渲染/接口连通/401 文案可另用 `AUTH_MODE=gateway` 短暂验证）
Expected: 首页显示工号身份栏、无身份输入框、表单可提交（建档需先经管理端把 DEV001 加为负责人）、看板仅显示自己的记录。

- [ ] **Step 4: Commit**

```bash
git add src/app/page.tsx
git commit -m "feat: 门户首页接入登录身份（免填工号）与我的看板"
```

---

### Task 8: 「我的系统」页面

**Files:**
- Create: `src/app/my-systems/page.tsx`
- Test: `npx tsc --noEmit` + `npm run build` + dev 手工冒烟

**Interfaces:**
- Consumes: `GET /api/me/systems`、`GET /api/me/consumers/[id]/credential`（Task 6 定型）。
- Produces: 新页面，无新接口。

- [ ] **Step 1: 创建 `my-systems/page.tsx`**

- 'use client' 页面（对齐现有页面风格：`container/card/表格` 等既有 className）。
- 列出 `me/systems`：系统名称/编码/状态徽章、消费者状态、Key 掩码、开通时间。
- 每行「查看 Key」按钮 → 调揭示接口 → 弹层展示 `consumer_name` + 明文 + 「复制」按钮（`navigator.clipboard.writeText`）；`credential=null` → 文案「该 Key 签发早于本次改造，无法在线找回，请联系管理员」；403 → 「你不是该系统负责人」。
- 401（未登录）→ 提示走网关访问。
- 复用现有 fetch helper 与 `StatusBadge` 类样式（从现有 admin 详情页借鉴展示结构，不复制管理端鉴权逻辑）。

- [ ] **Step 2: 类型检查 + 构建验证**

Run: `npx tsc --noEmit && npm run build`
Expected: 均通过

- [ ] **Step 3: dev 手工冒烟**

同 Task 7 方式启动，经管理端把 DEV001 加为负责人并开通 Key 后，页面可查看/复制明文。
Expected: 揭示、复制、null/403 文案均按设计。

- [ ] **Step 4: Commit**

```bash
git add src/app/my-systems
git commit -m "feat: 我的系统页面（负责人自助查看 API Key）"
```

---

### Task 9: 管理端前端改造（多负责人 + 姓名退场）

**Files:**
- Modify: `src/app/admin/systems/page.tsx`
- Modify: `src/app/admin/systems/[id]/page.tsx`
- Modify: `src/app/admin/page.tsx`
- Test: `npx tsc --noEmit` + `npm run build` + dev 手工冒烟

**Interfaces:**
- Consumes: Task 3 定型的 `POST /api/admin/systems`（body `owner_empnos`）、`PATCH /api/admin/systems/[id]`（`{ name?, owner_empnos? }`）、GET 返回行的 `owner_empnos: string[]`。
- Produces: 管理端 UI 改造，无新接口。

- [ ] **Step 1: 改造三个页面**

- `admin/systems/page.tsx`：新建系统与导入外部消费者表单的「负责人姓名」输入删除；「负责人工号」改为多值输入（逗号/空格分隔或逐个添加，前端 split 成数组提交 `owner_empnos`）；系统列表负责人列显示工号列表（过长截断 + title）。
- `admin/systems/[id]/page.tsx`：头部「负责人 姓名（工号）」改为「负责人工号列表」；新增负责人编辑区（输入工号 + 添加/移除按钮 → `PATCH { owner_empnos }` 整体提交）；申请历史行 `{applicant_name}（{applicant_empno}）` 改为只显工号。
- `admin/page.tsx`：申请卡片 `{applicant_name}（{applicant_empno}）` → 只显工号；`负责人 {owner_name}` → 不再显示（快照仅工号信息保留）。
- 全部 `next/link` 化站内跳转（basePath 兼容，Review 兜底）。

- [ ] **Step 2: 类型检查 + 构建**

Run: `npx tsc --noEmit && npm run build`
Expected: 均通过

- [ ] **Step 3: dev 手工冒烟**

管理端建档（多工号）→ 系统详情增删负责人 → 门户以该工号登录后可申请/查看 Key。
Expected: 全链路符合设计。

- [ ] **Step 4: Commit**

```bash
git add src/app/admin
git commit -m "feat: 管理端多负责人维护与姓名退场"
```

---

### Task 10: basePath 构建配置 + 部署清单 + 文档收尾

**Files:**
- Modify: `next.config.mjs`
- Modify: `deploy/deployment.yaml`、`deploy/configmap.yaml`
- Modify: `.env.example`
- Modify: `README.md`
- Test: `npm run build`（带与不带 `BASE_PATH` 两次）+ `make ci` 全绿

**Interfaces:**
- Consumes: `config.ts` 的 `basePath`/`authMode`/`devUserEmpno`（Task 1）。
- Produces: 网关可部署形态（统一前缀 + gateway 模式 + 探针新路径）。

- [ ] **Step 1: `next.config.mjs` 支持 basePath**

`basePath: process.env.BASE_PATH || undefined`（注释：统一应用网关按 `/{应用ID}/...` 前缀路由，应用 ID 即 AIP 平台应用 ID；不带该变量构建 = 现状无前缀，本地开发不变）。

- [ ] **Step 2: 部署清单与样例环境**

- `deploy/deployment.yaml`：就绪探针路径改为 `/api/health`（Next basePath 自动给 API 加前缀，探针路径同样带 basePath——在 configmap 显式配置后拼接说明写进注释，若 basePath 固定可直接写 `/<appid>/api/health`）、存活探针 `/`；env 增加 `AUTH_MODE=gateway`、`BASE_PATH`（值来自 configmap，部署时按 AIP 应用 ID 填写）。
- `deploy/configmap.yaml`：同步增补 `AUTH_MODE`、`BASE_PATH`（示例值 `/myapp1`）与注释（`DEV_USER_EMPNO` 禁止在生产设置）。
- `.env.example`：增补三个变量及中文注释（`AUTH_MODE` 本地默认 dev；`DEV_USER_EMPNO` 仅 dev；`BASE_PATH` 构建期与运行期一致）。

- [ ] **Step 3: README 更新**

- 第 2 节「部署前人工验证清单」增补：网关域名访问可达、`X-Employeenum` 注入验证、伪造头被网关清除验证、探针路径（`/<appid>/api/health`）、NetworkPolicy 禁止集群外直连的安全边界声明。
- 第 3 节环境变量表增补 `AUTH_MODE`/`DEV_USER_EMPNO`/`BASE_PATH`；登录相关说明改为「用户经统一应用网关 CAS 登录，应用信任 X-Employeenum；管理端仍为本地账号」。

- [ ] **Step 4: 双模式构建验证**

Run: `npm run build && BASE_PATH=/myapp1 npm run build`
Expected: 两次构建均成功；第二次产物路由以 `/myapp1` 为前缀（抽查 `.next` 输出或以 `BASE_PATH=/myapp1 npm run start` 起服后 `curl -H 'X-Employeenum: 1' localhost:3000/myapp1/api/health` 返回 200）。

- [ ] **Step 5: 质量门禁**

Run: `make ci`
Expected: typecheck + test + build 全绿。

- [ ] **Step 6: Commit**

```bash
git add next.config.mjs deploy .env.example README.md
git commit -m "feat: 统一应用网关部署形态（basePath 前缀/探针/配置）与文档"
```

---

## 收尾核对（对照 spec）

- spec §3 认证架构 → Task 1、10
- spec §4 数据模型（system_owners/v6/姓名退场/仓储）→ Task 2、3、4
- spec §5 API（四接口改造 + me 三端点 + 审计）→ Task 4、5、6
- spec §6 前端（门户/我的系统/管理端）→ Task 7、8、9
- spec §7 部署与配置 → Task 10
- spec §8 测试计划 → 各任务内嵌（文件名与 spec 表一致）
- spec §9 兼容与风险 → Task 10 `make ci` + 双构建验证；单副本无影响（未新增后台任务）
