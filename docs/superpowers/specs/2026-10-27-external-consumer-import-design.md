# 外部消费者接入管控台设计（仅用量归属展示）

日期：2026-10-27
状态：已与需求方确认（方案 A：origin 字段 + 加列迁移）

## 1. 背景与目标

数据看板以**业务系统（system ID）**为统计单位：Prometheus 按 `ai_consumer` 标签聚合 →
`consumers.consumer_name` 反查 `system_id` → `business_systems.name` 展示。
只有本平台建档的消费者才能归属到系统；Higress 上已存在的、非本平台创建的消费者
全部归入单一「未知」桶（`system_id: null`），无法下钻、无法归属展示。

**目标**：允许管理员把 Higress 上已存在的消费者「认领」为平台系统，使其用量
从「未知」桶移入对应系统行，可下钻查看完整趋势图。

**边界（已确认的三条决策）**：

1. **仅用量归属展示**：平台不管理外部消费者的模型权限、不生成/揭示 Key、不做到期回收；
   其网关准入仍由 Higress 侧原有方式管理。
2. **录入方式**：从 Higress Console 拉取现有消费者列表，管理员勾选尚未归属者建档，
   避免手输名称出错。
3. **永久只读**：外部接入的系统不允许升级为平台纳管系统；如将来需要纳管，
   另建平台系统走正常申请/审批流程。

## 2. 方案选型

- **方案 A（采纳）**：`business_systems` / `consumers` 各加 `origin` 列 +
  仅加列的 v1→v2 增量迁移。看板读路径零改动，写路径按 `origin` 显式短路。
- 方案 B（否决）：零迁移、用 `system_code` 保留前缀（如 `EXT-`）标识。
  约定散落各处、无 DB 约束、与编码归一化规则纠缠，隐性复杂度高。
- 方案 C（否决）：独立 `external_consumers` 表物理隔离。看板、下钻、系统选择器、
  到期提醒等所有按 `system_id` 聚合的读路径都要适配两套来源，改动面最大。

采纳 A 的关键依据：同步待办完全由 `sync_state='pending'` + `desired_version` 驱动
（`RouteGrantService.syncConsumers` 只处理 `listPendingSync()`），外部消费者以
`synced` 态落表且永不产生 grants，同步机器天然不会碰它。

## 3. 数据模型与 schema 迁移

### 3.1 加列（均带 DEFAULT，存量行自动回填）

```sql
ALTER TABLE business_systems ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
  CHECK (origin IN ('platform','external'));
ALTER TABLE consumers ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'
  CHECK (origin IN ('platform','external'));
```

`schema.sql` 同步包含这两列（全新库一步到位建出 v2 结构）。

### 3.2 迁移机制（`src/lib/db/index.ts`）

- `REQUIRED_SCHEMA_VERSION` 升为 `2`。
- `openDb` 新增**白名单式加列迁移**：`user_version=1` 且已有表 → 依次执行 v1→v2
  的 `ALTER TABLE ADD COLUMN`（执行前用 `PRAGMA table_info` 检查列是否已存在，
  保证幂等重跑），成功后写 `user_version=2`。
- 守卫哲学不变：`user_version=0` 的旧库、`user_version>2` 的未知版本，
  以及「有版本号却无表」的异常态，仍然 fail-fast 抛错，绝不破坏性升级或清空。
- SQLite 加列带常量默认值不重写表，迁移是低成本、可重复的。

### 3.3 外部消费者行的形态

| 列 | 值 | 说明 |
|---|---|---|
| `consumer_name` | Higress 原名 | 必须与 `ai_consumer` 标签精确一致，**不套用** `agent-<slug>` 生成规则 |
| `origin` | `'external'` | |
| `status` | `'active'` | 使 `grantPresence` 等既有判定不因身份状态出异常分支 |
| `credential` / `credential_mask` / `issued_at` | `NULL` | 平台不持有外部 Key |
| `sync_state` | `'synced'` | 永不产生同步待办 |
| `desired_version` / `synced_version` | `0` / `0` | 无期望态变更 |

外部系统行：`origin='external'`、`status='active'`（建档即启用，与
`adminCreateSystem` 一致）、`system_code` 走既有 `normalizeSystemCode` 归一化并唯一。

## 4. 建档流程与 API

### 4.1 GET /api/admin/external-consumers（admin）

- 调 `consoleClient.listConsumers()`（已有封装，解包 PaginatedResponse.data），
  从每个条目提取 `name`（Higress consumer 的固有字段；提取不到 `name` 的条目跳过）。
- 过滤掉 `consumers` 表中已存在的 `consumer_name`（含平台创建与已认领的），
  返回 `{ consumers: [{ name }] }` 可认领列表。
- Console 异常 → 502（与其他网关代理接口口径一致）。

### 4.2 POST /api/admin/external-consumers/import（admin）

入参（Zod 共享 schema，前后端一致校验，放 `src/lib/validation/`）：

```ts
{ consumer_name: string, system_code: string, name: string,
  owner_name: string, owner_empno: string }
```

单事务（`ApplicationService.importExternalConsumer`，事务内不调网关、不触发同步）：

1. `consumer_name` 非空且未入库（`getByConsumerName` 命中 → BusinessRuleError「该消费者已接入或已由平台管理」）；
2. `normalizeSystemCode(system_code)` 后唯一校验（重复 → BusinessRuleError）；
   两类冲突在路由层均映射为 409（区别于既有建档接口的 400，突出「认领冲突」语义）；
3. 插入 `business_systems`（`origin='external'`, `status='active'`）；
4. 插入 `consumers`（形态见 §3.3）；
5. 审计 `action='import_external_consumer'`，detail 含 consumer_name 与系统编码。

返回 `{ id: <systemId> }`。

### 4.3 既有接口调整

- `GET /api/systems`（公开申请门户下拉）：过滤 `origin='external'`，
  申请人不能把申请挂到外部系统下。
- `GET /api/admin/systems`（管理端列表）与 `GET /api/admin/systems/[id]`（详情）：
  透出 `origin` 字段供前端渲染 badge 与只读模式。

## 5. 写路径守卫（外部系统永久只读）

| 路径 | 守卫 |
|---|---|
| `ApplicationService.submit` | 系统 `origin='external'` → BusinessRuleError「外部接入系统不支持权限管理」 |
| `ApplicationService.adminUpsertGrant` / 管理员撤销改期 | 同上拒绝 |
| `POST /api/admin/systems/[id]/status`（停用） | 允许，但仅本地 `setStatus('disabled')` + 审计；**跳过** `markRevoked` 与同步触发，绝不动网关 |
| 恢复系统 | 仅本地置回 `active`，同样不触发任何同步 |
| `RouteGrantService.syncConsumers` | 循环内 `origin='external'` 直接 continue（兜底防御；正常情况下外部消费者永远不在 `listPendingSync()` 结果中） |
| `ConsistencyChecker` | `check()` step2 加 `known?.origin='external'` 短路（**实现勘误**）：原假设「外部身份在网关名单中走『未知身份仅告警不删除』路径、零改动」不成立——认领后外部消费者已在 `consumers` 表（属**已知身份**），本地又无 grants，若不短路会被判 `stale_in_higress` 而从名单**移除**、切断其业务流量。显式跳过后合法保留、不告警，对齐 §7「名单中的外部身份不被删除」。外部消费者无 grants，也不会进入期望态补写路径。 |
| `Reaper` | 零改动：只扫 grants 到期，外部系统无 grants |
| 删除系统 | 不提供（与现有平台系统一致，只可停用） |

**停用外部系统的语义**：仅停止其在管理端的活跃展示；看板「按业务系统」聚合中
其用量仍会归属到该系统行（`rowsBySystem` 不过滤系统状态，与现有平台系统口径一致）。

## 6. 前端交互

- **系统列表页（/admin/systems）**：
  - 外部系统显示「外部」badge；
  - 新增「导入外部消费者」按钮 → 弹窗两步：① 拉取 `GET /api/admin/external-consumers`
    展示可认领列表（单选，空态提示「无可认领的外部消费者」）；② 填系统信息表单
    （编码/名称/负责人/工号，复用建档表单校验）→ 提交导入 → 刷新列表。
- **系统详情页（/admin/systems/[id]，external）**：只读模式——
  - 网关身份卡显示 `consumer_name` + 提示「外部接入：凭证由外部持有，平台不管理」；
  - 隐藏「授权模型」操作、隐藏 Key 揭示按钮；申请记录区显示空态文案；
  - 保留用量概览与「查看完整看板」跳转；停用/恢复按钮可用（仅本地语义）。
- **数据看板（/admin/dashboard）**：零改动。导入后该消费者用量自动从「未知」桶
  移入系统行，可点击下钻单系统视图。
- **消费者列表页**：不存在（`/admin/consumers` 已重定向到系统管理），无需改动；
  外部消费者身份仅在系统详情页展示。

## 7. 测试计划

- `tests/db.test.ts`：v1 库 → openDb 自动加列升 v2（存量数据保留、默认值回填）；
  重复打开幂等；v0 旧库 / v3 未知版本 / 有版本号无表 → 仍 fail-fast；全新库 user_version=2 且含 origin 列。
- `tests/applicationService.test.ts`：导入建档事务成功（系统+消费者+审计落库，形态符合 §3.3）；
  重复认领、编码冲突 → BusinessRuleError；外部系统 submit / adminUpsertGrant / 撤销 → 拒绝；
  停用外部系统不产生 markRevoked、不触发同步。
- `tests/api.admin.test.ts`：external-consumers 列表过滤已认领、未授权 401、Console 异常 502；
  import 接口 400（schema）/409（冲突）/200；`GET /api/systems` 不含外部系统。
- `tests/metricsService.test.ts`：外部消费者用量经 `rowsBySystem` 归属到其系统行（读路径零改动生效）。
- `tests/consistencyChecker.test.ts`：外部消费者不进入期望态、名单中的外部身份不被删除。
- `tests/systems.repo.test.ts` / `tests/consumers.repo.test.ts`：origin 列默认值与查询透出。

## 8. 假设与风险

- **假设**：Higress Console `/v1/consumers` 列表条目含 `name` 字段（与
  `getConsumer`/`createConsumer` 使用的资源名一致）。若实际字段不符，仅需调整
  `consoleClient.ts` 的提取逻辑（契约变化集中在单文件的既有约定）。
- **风险：认领后外部改名**——Higress 侧消费者被删除重建或改名后，平台内的
  `consumer_name` 失配，用量重新落入「未知」桶。属可接受的展示降级，不做自动追踪；
  管理员可停用旧系统、重新认领新名称。
- **风险：同名冲突**——外部消费者名恰与平台生成的 `agent-<slug>` 重名：导入时
  `consumer_name UNIQUE` 约束兜底报错，不会产生双重归属。
- **迁移风险**：加列迁移失败（如文件只读）时 openDb 抛错 fail-fast，
  不会出现半迁移状态被静默使用（两条 ALTER 与写 user_version 在同一执行序列中，
  任一失败即启动报错）。
