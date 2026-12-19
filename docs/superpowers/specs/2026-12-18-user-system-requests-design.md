# 用户侧新建系统申请与管理端审批 设计文档

- 日期：2026-12-18
- 状态：追溯补写（实现已随提交 `06de8d1` 合入；本文按实现反推，作为设计记录）
- 关联：`docs/superpowers/specs/2026-11-09-gateway-auth-multi-owner-design.md`（`/api/me` 用户面、`system_owners` 多负责人）
- 依赖：schema v7 的 `system_requests` 表（迁移细节见 `2026-12-18-model-catalog-route-partial-unique-design.md` §3.2）

## 1. 背景与目标

接入网关登录后，一个新业务系统要用上模型，流程是「线下找管理员 → 管理员在管理端建档 → 管理员把工号录成负责人 → 负责人再自助申请模型」。建档这一步完全依赖管理员手工操作，申请人没有入口。

目标：

1. 登录用户可在「我的系统」页提交**新建系统申请**（编码、名称、负责人工号列表、申请理由）。
2. 管理员在「系统申请」页看到待审批队列，**通过即建档**，驳回须填原因。
3. 建档口径与管理端直接建档完全一致（`active`、负责人写入 `system_owners`），审批后申请人立刻具备负责人身份，可继续走模型申请流程。

### 非目标

- 不预建 `business_systems` 行或消费者身份（未审批的编码不得占用命名空间）。
- 不与模型申请单（`applications`）合并：两者状态机与审批语义不同。
- 不做通知（申请人需自行回页面查看结果）。
- 不允许申请人修改/撤回已提交的申请。

## 2. 关键决策

| # | 决策点 | 结论 |
|---|--------|------|
| 1 | 入口位置 | 「我的系统」页内表单，而非门户首页：该页已承载「我负责的系统」，建档是前置动作 |
| 2 | 提交人身份 | 路由层由 `requireUser` 注入网关工号，schema 不含身份字段 |
| 3 | 编码占用规则 | 提交时校验「编码未被建档 ∧ 无同编码待审批单」，提交即占用审批队列，避免重复单 |
| 4 | 审批时再校验 | 通过时若编码已被管理员手工建档占用 → 回滚 409，让管理员先处理冲突 |
| 5 | 通过即建档 | 与 `adminCreateSystem` 共用私有 `insertSystem`，不另写建档逻辑 |
| 6 | 驳回 | 原因必填（≤2000），写入 `reject_reason` |
| 7 | 审批后状态 | `approved` 回填 `system_id`；`rejected` 保留原因；均不可再变更 |

备选「用户提交时先建 `pending` 系统再由管理员激活」被否决：`pending` 系统会出现在编码空间里，且「申请随单建档」的旧模型已在 v6 方案中收归管理端。备选「申请并入 `applications` 加 `kind` 字段」被否决：申请单带模型明细与权限快照，字段差异过大。

## 3. 数据模型

```sql
CREATE TABLE IF NOT EXISTS system_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  system_code     TEXT NOT NULL,                 -- 归一化（去空格 + 大写）
  name            TEXT NOT NULL,
  owner_empnos    TEXT NOT NULL,                 -- JSON string[]，去重后的负责人工号
  applicant_empno TEXT NOT NULL,                 -- 提交人（网关身份注入）
  reason          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT,
  reject_reason   TEXT,
  system_id       INTEGER REFERENCES business_systems(id)
);
CREATE INDEX IF NOT EXISTS idx_system_requests_status ON system_requests(status);
CREATE INDEX IF NOT EXISTS idx_system_requests_applicant ON system_requests(applicant_empno);
```

状态机：`pending → approved | rejected`，终态不可逆。

### 3.1 `SystemRequestsRepo`（`src/lib/db/systemRequests.repo.ts`）

| 方法 | 说明 |
|------|------|
| `insert(row, nowIso)` | 写入 `pending`，`owner_empnos` 序列化为 JSON |
| `getById(id)` | 单条（`owner_empnos` 反序列化，损坏 JSON 归一为 `[]`） |
| `listPending()` | 审批队列，`id ASC` 先到先审 |
| `list(status?)` | 管理端列表，`id DESC` |
| `listByApplicant(empno)` | 「我的系统申请」，`id DESC` |
| `hasPendingForCode(code)` | 同编码是否已有待审批单 |
| `setDecision(id, decision)` | 审批落库：通过回填 `system_id`；驳回写 `reject_reason` |

## 4. 校验与服务层

### 4.1 共享 Zod schema（`src/lib/validation/applicationSchema.ts`）

- `systemRequestSchema`：复用建档字段 `newSystemSchema.shape`（编码、名称、负责人工号数组）+ `reason?: string`（trim，≤2000）。**不含提交人工号**。
- `rejectSystemRequestSchema`：`{ reason: string }`（trim，1–2000）。

### 4.2 `ApplicationService` 新增方法

```
submitSystemRequest(input, applicantEmpno) → {id}
  code = normalizeSystemCode(input.system_code)
  ownerEmpnos = 去空格 + 去重
  systems.getByCode(code) 存在      → BusinessRuleError("系统编码已存在")
  hasPendingForCode(code)           → BusinessRuleError("系统编码 X 已有待审批的申请")
  insert + 审计 submit_system_request（actor = 提交人工号）

approveSystemRequest(id, admin) → {systemId}   [单事务]
  申请须存在且 pending，否则 InvalidStateError
  systems.getByCode(code) 存在      → BusinessRuleError（提交后被手工建档占用）→ 回滚
  insertSystem(...)                 → 与 adminCreateSystem 共用：active + system_owners.replaceAll
  setDecision(approved, systemId) + 审计 approve_system_request

rejectSystemRequest(id, admin, reason)   [单事务]
  申请须存在且 pending，否则 InvalidStateError
  setDecision(rejected, rejectReason) + 审计 reject_system_request
```

`adminCreateSystem` 的建档写入抽为私有 `insertSystem`，两条入口共用，保证口径一致。

## 5. API

| 接口 | 守卫 | 成功 | 错误 |
|------|------|------|------|
| `POST /api/me/system-requests` | `requireUser` | 201 `{id}` | 校验 400；编码已存在/重复待审批 400 |
| `GET /api/me/system-requests` | `requireUser` | 200 `{requests: SystemRequestRow[]}`（仅本人提交） | 401 |
| `GET /api/admin/system-requests?status=` | `admin` | 200 `{requests}` | 401 |
| `POST /api/admin/system-requests/[id]/approve` | `admin` | 200 `{systemId}` | 不存在 404；非 pending / 编码冲突 409 |
| `POST /api/admin/system-requests/[id]/reject` | `admin` | 200 | 不存在 404；原因校验 400；非 pending 409 |

状态码口径：`InvalidStateError` → 409，`BusinessRuleError` → 400（用户侧）/ 409（审批侧冲突），与既有申请单审批接口一致。

### 5.1 审计

| action | actor | target_type | detail |
|--------|-------|-------------|--------|
| `submit_system_request` | 提交人工号 | `system_request` | 编码、名称、负责人列表 |
| `approve_system_request` | 管理员 | `system_request` | `systemId`、编码、名称 |
| `reject_system_request` | 管理员 | `system_request` | 驳回原因 |

## 6. 前端

### 6.1 用户端「我的系统」页（`src/app/my-systems/page.tsx`）

- 新增「申请新建系统」表单：编码、名称、负责人工号（多个）、理由；提交成功后清空并刷新「我的申请」列表。
- 新增「我的系统申请」列表：编码、名称、状态徽标；驳回显示原因；通过显示「已在系统列表」。
- 400 返回的可读信息直接展示。

### 6.2 管理端「系统申请」页（`src/app/admin/system-requests/page.tsx`，新）

- 侧栏新增「系统申请」入口（`admin/layout.tsx`）。
- 待审批队列表格：编码、名称、负责人、提交人、理由、提交时间；操作「通过」「驳回（填原因）」。
- 状态筛选：全部 / 待审批 / 已通过 / 已驳回。
- 409（编码被占用）提示管理员先处理冲突系统。

## 7. 测试计划（Vitest）

| 测试文件 | 覆盖 |
|----------|------|
| `tests/db.test.ts`（增补） | v6→v7 后 `system_requests` 表与索引存在 |
| `tests/applicationService.test.ts`（增补） | 提交：编码归一化、去重、编码已存在、重复待审批；通过：建档 `active` + 负责人、回填 `system_id`、提交后编码被占用 → 回滚；驳回：原因写入；非 pending 二次审批 → InvalidStateError |
| `tests/api.me.test.ts`（增补） | 提交 201 / 400 / 401；提交人工号来自网关头；`GET` 只返回本人申请 |
| `tests/api.admin.test.ts`（增补） | 列表与状态过滤；通过 200 / 404 / 409；驳回 200 / 400（原因缺失）/ 409 |

## 8. 兼容与风险

- 不新增后台任务，单副本约束不受影响。
- 编码归一化复用 `normalizeSystemCode`，与管理端建档同一规则，不会出现「用户申请 `abc`、管理员建过 `ABC`」却被判为不同编码。
- 提交人可填写任意负责人工号（含自己以外的），由管理员审批时把关；这是有意取舍——负责人通常是团队而非申请人本人。
- 待审批单占用编码：若申请人放弃而管理员不处理，编码会一直被锁；管理员驳回即可释放。
