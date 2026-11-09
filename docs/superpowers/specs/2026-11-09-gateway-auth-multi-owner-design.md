# 统一应用网关接入：用户登录、多负责人与「我的」用户面 设计文档

- 日期：2026-11-09
- 状态：已与用户逐段确认（方案 A）
- 关联：`docs/统一应用网关说明文档.md`（网关接入契约）

## 1. 背景与目标

应用当前是「免登门户」：申请人手填姓名 + 工号提交申请，API Key 靠管理员线下转交，系统只有单负责人。接入行内统一应用网关后：

1. **用户登录由网关承担**：网关 CAS SSO 重定向处理登录，应用信任其注入的 `X-Employeenum` 工号头（100% 可信，防伪造由网关清除策略保证）。申请人不再手填身份。
2. **身份只用工号**：全链路（申请、负责人、展示）不再使用姓名，姓名字段退场。
3. **多负责人**：一个系统可配置多个负责人（工号列表），存量单负责人自动迁移。
4. **负责人自助**：登录用户可查看自己负责的系统，并按需揭示其 API Key 明文，替代线下转交。

### 非目标

- 不接入网关的 3 个用户/部门信息查询 API（姓名不需要了，不做全量用户落库，不新增后台任务）。
- 管理端登录方式不变（本地账号密码 + JWT）。
- 不为普通用户签发应用级会话/Cookie/JWT。

## 2. 关键决策（与用户确认记录）

| # | 决策点 | 结论 |
|---|--------|------|
| 1 | 用户登录 | 网关 CAS 重定向，应用纯信 `X-Employeenum` 头，不自建用户登录页 |
| 2 | 管理端登录 | 保留现有本地账号密码 + JWT，不动 |
| 3 | 身份标识 | 全链路只用工号，姓名字段全部去掉（DB 列保留但新写入为 `''`/不再展示） |
| 4 | 申请权限 | 登录用户只能为自己负责的系统提交申请 |
| 5 | 看板可见性 | 申请记录只看自己的（自己提交的 ∪ 自己负责系统的） |
| 6 | API Key | 负责人可在「我的系统」页按需揭示自己负责系统的明文 Key |
| 7 | 多负责人 | 管理端只录工号（可多个）；存量 owner 自动迁入 |

方案对比摘要：应用级会话（网关每请求注入头，会话冗余且有不一致风险）与每次调网关 API 二次校验（文档明确无需二次校验，徒增延迟故障点）均被否决，选定**方案 A：纯信任网关头 + 新增「我的」用户面**。

## 3. 认证架构

### 3.1 用户守卫 `requireUser`

新增 `src/lib/auth/userGuard.ts`（与 `requireAdmin` 对称）：

- `gateway` 模式（生产）：读 `X-Employeenum` 头；无头/空头 → 401 `{"error":"unauthorized"}`。
- `dev` 模式（本地开发）：返回 `DEV_USER_EMPNO` 模拟工号，脱离网关跑通全流程。
- 返回 `{empno: string}` 或 `Response`（调用方直接 return），风格与 `admin()` 包装一致。

### 3.2 配置（fail-fast，风格与 `parseScanInterval` 一致）

| 变量 | 必填 | 规则 |
|------|------|------|
| `AUTH_MODE` | 生产必填 | `gateway` / `dev`；非法值启动即报错。dev 下缺省为 `dev`（本地友好），gateway 漏配由部署清单强制 |
| `DEV_USER_EMPNO` | dev 模式必填 | 非空；`gateway` 模式下设置则启动报错（防生产误用模拟身份） |
| `BASE_PATH` | 否 | 网关统一前缀（AIP 应用 ID，如 `/myapp1`）；默认空 = 行为与现状一致 |

### 3.3 统一前缀（网关文档 2.1）

- `next.config.mjs` 构建期读 `process.env.BASE_PATH` 设 `basePath`。
- 已知坑：页面内裸 `<a href="/admin/login">` 不会自动带前缀，须改 `next/link` 或手动拼接（现有门户页一处，一并改）。
- 探针与文档同步：就绪探针 `GET ${BASE_PATH}/api/health`、存活探针 `${BASE_PATH}/`。

### 3.4 安全边界

应用信任 `X-Employeenum` 的前提是不可绕过网关直连（网关文档 5.3：伪造头会被强制清除；文档 ⚠️：业务系统不得对集群外暴露网络策略）。部署文档显式声明：K8s NetworkPolicy 必须禁止集群外直通本应用。

## 4. 数据模型

### 4.1 新表 `system_owners`

```sql
CREATE TABLE IF NOT EXISTS system_owners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  system_id   INTEGER NOT NULL REFERENCES business_systems(id),
  owner_empno TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  UNIQUE(system_id, owner_empno)
);
CREATE INDEX IF NOT EXISTS idx_system_owners_empno ON system_owners(owner_empno);
```

### 4.2 Schema v5 → v6 兼容迁移

- `REQUIRED_SCHEMA_VERSION = 6`，`migrate()` 增加 `from === 5` 分支：
  1. `db.exec(schema.sql)`（幂等补齐 `system_owners` 表与索引）；
  2. 存量迁移：`INSERT OR IGNORE INTO system_owners(system_id, owner_empno, created_at) SELECT id, owner_empno, created_at FROM business_systems WHERE owner_empno <> ''`（幂等，UNIQUE 防重）；
  3. 写 `user_version = 6`。
- v1–v4 旧库沿既有链路逐级升到 v5 后继续进 v6（`from===4` 分支不再提前 return）。
- v0 旧库与 >6 未来版本仍拒绝（不破坏性升级）。

### 4.3 姓名字段退场（只用工号）

| 位置 | 处理 |
|------|------|
| `business_systems.owner_name` | DB 列保留（NOT NULL 约束），新系统写 `''`，UI 不再展示 |
| `business_systems.owner_empno` | DB 列保留；新系统写首个负责人工号（兼容历史查询），权威数据在 `system_owners` |
| `SystemSnapshot` | 类型改为 `{system_code, name, owner_empnos: string[]}`（去掉姓名；历史快照含姓名字段，解析时容错） |
| `applications.applicant_name` | DB 列保留，新申请写 `''`；展示只用 `applicant_empno` |
| `submitApplicationSchema` | 删除 `applicant_name` / `applicant_empno` 入参，服务端从守卫结果填入 |
| 管理端建档/外部导入 schema | 只收工号（数组），删除 `owner_name` |
| `SystemsRepo.updateProfile` | 改为维护 `system_owners` 集合（整体替换或增删） |

### 4.4 新仓储 `systemOwners.repo.ts`

`listBySystem(systemId)` / `listByOwner(empno)` / `add(systemId, empno)`（工号去空格，UNIQUE 兜底）/ `remove(systemId, empno)` / `replaceAll(systemId, empnos)`。

## 5. API 变更与权限边界

### 5.1 现有接口改造

| 接口 | 改造 |
|------|------|
| `POST /api/applications` | 过 `requireUser`；工号从守卫结果填入（`applicant_name=''`）；**服务端校验工号是该系统负责人之一**，否则 400「只有系统负责人可提交申请」；schema 删两个身份入参 |
| `GET /api/applications` | 过 `requireUser`；只返回「自己提交的（`applicant_empno=me`）∪ 自己负责系统的（`system_id ∈ 我负责的系统`）」，分页/状态过滤保持 |
| `GET /api/systems` | 过 `requireUser`；只返回我负责的系统（申请门户选择器数据源） |
| `GET /api/models` | 过 `requireUser`（登录才可见；管理端页面经网关同样带头，无冲突） |
| 新增 `GET /api/health` | 无鉴权健康端点（就绪探针专用，不透出业务数据），`deployment.yaml` 就绪探针改指它 |

说明：`applicationService.submit()` 的工号由**调用方传入**（公开路由传守卫工号；`POST /api/admin/applications` 管理员代发起传管理员标识，不受负责人校验约束，行为不变）。负责人校验在 service 内做（单事务内查 `system_owners`），保证两条入口一致。

### 5.2 新增「我的」用户面 `/api/me/*`

| 接口 | 作用 |
|------|------|
| `GET /api/me` | 当前身份 `{empno}` |
| `GET /api/me/systems` | 我负责的系统列表：系统 id/编码/名称/状态 + 消费者状态（reserved/active/revoked）、掩码、开通时间 |
| `GET /api/me/consumers/[id]/credential` | 按需揭示：校验「consumer 所属 system 的负责人包含我」→ 不含 403、不存在 404、`credential=null`（旧数据/未开通）仍 200 交前端提示 |

「我的申请」不单独建端点，前端直接复用改造后的 `GET /api/applications`（口径一致）。

### 5.3 权限边界总表

| 资源 | 谁能看/操作 |
|------|------------|
| 申请提交 | 该系统负责人（工号匹配） |
| 申请看板 | 自己提交的 ∪ 自己负责系统的 |
| 系统选择器 | 只列我负责的 |
| 明文 Key | 管理员（既有）；系统负责人对自己负责的（新增） |
| 管理端 | 仅 JWT 管理员（本地密码登录，不变） |

### 5.4 审计

- 申请提交审计 `actor` 从 `'applicant'` 改为实际工号（可追溯）。
- 新增负责人 Key 揭示审计：`action='reveal_credential'`，actor=工号，target_type='consumer'，detail 不含明文。

## 6. 前端页面

### 6.1 门户首页（`src/app/page.tsx`）

- 顶部展示当前工号（`GET /api/me`）+「我的系统」入口（`next/link`，兼容 basePath）。
- 删除「申请人姓名/工号」两个输入框。
- 系统选择器只列我负责的系统；空时提示「联系管理员添加你为系统负责人」。
- 看板数据源不变，范围自动变为「我的」。

### 6.2 新页面「我的系统」（`src/app/my-systems/page.tsx`）

- 列出我负责的系统：名称/编码/状态、消费者状态、Key 掩码、开通时间。
- 「查看 Key」→ `me/consumers/[id]/credential` → 弹窗展示明文 + 复制（交互复用管理端现有揭示模式）。
- 403 → 「你不是该系统负责人」；`credential=null` → 「该 Key 签发早于本次改造，无法在线找回，请联系管理员」。

### 6.3 管理端

- 建档/外部导入表单：负责人改为「工号输入 + 添加」（多个工号），删姓名输入。
- 系统详情页：负责人区块改为工号列表 + 增删操作。
- 所有姓名展示位（申请列表、系统详情、快照）改为只显工号；系统列表负责人列显示工号列表（截断 + title）。

## 7. 部署与配置同步

- `.env.example` / `configmap.yaml` / `deployment.yaml`：增补 `AUTH_MODE`（生产 `gateway`）、`DEV_USER_EMPNO`、`BASE_PATH`；探针路径更新。
- README：第 2 节「部署前人工验证清单」增补网关接入验证（网关域名访问、`X-Employeenum` 注入、伪造头被清除、探针路径）；第 3 节环境变量表同步。
- 安全边界声明写入 README：必须 NetworkPolicy 禁止集群外直连。

## 8. 测试计划（Vitest）

| 测试文件 | 覆盖 |
|----------|------|
| `tests/userGuard.test.ts`（新） | gateway 有头/无头；dev 模拟工号；误配组合 fail-fast |
| `tests/config.test.ts`（增补） | `AUTH_MODE` 非法值、dev 缺 `DEV_USER_EMPNO`、gateway 配了 `DEV_USER_EMPNO` → 报错 |
| `tests/db.test.ts`（增补）+ `tests/fixtures/schema-v5.sql`（新） | v5→v6 迁移：建表、存量迁入、幂等重跑、v0/>6 拒绝 |
| `tests/systemOwners.repo.test.ts`（新） | 增删查、工号去空格、UNIQUE 去重、`listByOwner` 反查 |
| `tests/applicationService.test.ts`（增补） | 非负责人提交 → BusinessRuleError；快照 `owner_empnos` 数组；`applicant_name=''` |
| `tests/api.applications.test.ts`（增补） | 带头提交成功；无头 401；看板「自己的」过滤 |
| `tests/api.me.test.ts`（新） | me 身份、me/systems、揭示 200/403/404/null-200 |
| `tests/api.admin.test.ts`（增补） | 建档只收工号数组、多负责人增删、列表透出工号列表 |

## 9. 兼容与风险

- 旧申请记录 `applicant_name` 有历史值但不展示，无数据破坏；旧系统 owner 自动迁入。
- 单副本约束不受影响：无新增后台任务、无新增调度器。
- `make ci`（typecheck + test + build）全绿为合并门槛；build 需带 `BASE_PATH` 与不带两种方式各验一次（探针/链接正确性）。
- e2e 冒烟链路本地以 dev 模式跑通；生产验证清单更新（README 第 2 节）。
