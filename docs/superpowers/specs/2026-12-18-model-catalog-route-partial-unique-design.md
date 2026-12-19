# 模型目录路由唯一性放宽为「仅约束启用条目」设计文档

- 日期：2026-12-18
- 状态：追溯补写（实现已随提交 `06de8d1` 合入；本文按实现反推，作为设计记录）
- 关联：`docs/superpowers/specs/2026-10-10-higress-consumer-portal-design.md`（`model_catalog.route_name` 列级 UNIQUE 的由来）

## 1. 背景与目标

`model_catalog.route_name` 自初版起带列级 `UNIQUE`：一个路由只能绑定一个模型条目。实际运营中暴露一个死角：

- 管理员把条目的 `model_key` 填错（填了目标模型名而非调用方传入的请求模型名），路由已经被这个错误条目占用；
- 修正方式只能是「改原条目的 model_key」（`model_key` 也 UNIQUE，且历史权限按 `model_id` 关联，改 key 会把存量权限挂到语义不同的模型上）；
- 想「禁用错误条目 → 新建正确条目绑定同一路由」做不到：禁用条目仍然占着路由。

目标：**禁用的条目保留路由绑定（存量权限仍可派生），但不再占用路由**；路由唯一性只在启用条目之间生效。

### 非目标

- 不改变「授权看路由、统计看模型」的总体口径（AGENTS.md「模型命名与路由绑定规范」）。
- 不放宽 `model_key` 的唯一性。
- 不自动清理或改写任何存量条目的 `model_key` / `route_name`。

## 2. 关键决策

| # | 决策点 | 结论 |
|---|--------|------|
| 1 | 唯一性范围 | 仅约束 `route_name IS NOT NULL AND enabled = 1` 的行（部分唯一索引） |
| 2 | 禁用条目的路由绑定 | 保留，不置空：启用时存量权限按 `model_id` 派生到路由，置空会让权限失去落地载体 |
| 3 | 重新启用撞路由 | DB 部分唯一索引直接拒绝；服务层 `saveModel` 先查再报可读错误 |
| 4 | 迁移方式 | 按 SQLite 官方「表重建」流程重建 `model_catalog`，数据与主键原样保留 |

备选方案「加一张 `enabled_routes` 影子表做唯一约束」被否决：多一张表要维护双写一致性，且约束语义不直观；「应用层校验、DB 不约束」也被否决：并发与手工 SQL 都可能绕过。

## 3. 数据模型

### 3.1 `schema.sql`（v7）

```sql
CREATE TABLE IF NOT EXISTS model_catalog (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key    TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  route_name   TEXT,                              -- 原 TEXT UNIQUE，改为无列级约束
  enabled      INTEGER NOT NULL DEFAULT 1,
  sort_order   INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_model_catalog_route_enabled
  ON model_catalog(route_name) WHERE route_name IS NOT NULL AND enabled = 1;
```

- 部分唯一索引允许多个 `route_name = NULL` 行，也允许多个禁用行绑定同一路由。
- 反向「一路由多模型」在**启用条目之间仍被禁止**；禁用条目与一个启用条目共用同一路由是允许的（禁用条目不参与路由准入名单派生的新申请）。

### 3.2 Schema v6 → v7 迁移（`src/lib/db/index.ts`）

SQLite 不支持 `DROP CONSTRAINT`，只能重建表。流程：

1. `PRAGMA foreign_keys = OFF`（事务内无法关闭外键，须在事务外）；
2. 事务内：建 `model_catalog_v7`（无列级 UNIQUE）→ `INSERT ... SELECT` 整表拷贝（**含 `id`**）→ `DROP TABLE model_catalog` → `ALTER TABLE ... RENAME TO model_catalog` → `PRAGMA foreign_key_check`，有违规即抛错回滚；
3. `finally` 恢复 `foreign_keys = ON`；
4. 执行 `schema.sql`（对已存在表幂等 no-op，补齐部分唯一索引与 `system_requests` / `app_settings` 两表）；
5. `user_version = 7`。

兼容性：`consumer_model_grants.model_id` 等子表引用的是 `model_catalog(id)`，主键原样保留，重建后引用不受影响。v1–v5 旧库沿既有链路逐级升到 v6 后继续进 v7；v0 旧库与 >7 未来版本仍拒绝（不破坏性升级）。

## 4. 仓储与服务层

### 4.1 `ModelCatalogRepo.getByRouteName(routeName)`

只返回 `enabled = 1` 的持有者；禁用行不算占用。供服务层冲突预检使用。

### 4.2 `ApplicationService.saveModel(input)`（新增，`POST /api/admin/models` 与 `PATCH /api/admin/models/[id]` 共用）

```
若 input.route_name 非空：
  holder = modelCatalog.getByRouteName(input.route_name)
  若 holder 存在且 holder.model_key !== input.model_key
    → BusinessRuleError("路由 X 已被启用中的模型 Y 占用，请先禁用或解绑该模型")
modelCatalog.upsert(input)
```

路由层把 `BusinessRuleError` 映射为 400（可读信息直接透出）。DB 部分唯一索引是最终防线：若预检与写入之间有并发（单副本 better-sqlite3 同步写，实际不会出现），由约束抛错而非写入脏数据。

说明：以 `model_key` 判定「是否自己」而不是 `id`，是因为 `POST` upsert 语义按 `model_key` 更新，路由层不掌握稳定的 `id`。

## 5. API 影响

| 接口 | 变化 |
|------|------|
| `POST /api/admin/models` / `PATCH /api/admin/models/[id]` | 启用条目撞路由 → 400 带可读信息（原来 DB 约束报错为 500/泛化信息） |
| 其余接口 | 无变化；`GET /api/models?enabled=1` 只列启用条目，不受影响 |

## 6. 测试计划（Vitest）

| 测试文件 | 覆盖 |
|----------|------|
| `tests/db.test.ts` + `tests/fixtures/schema-v6.sql`（新） | v6→v7：表重建后行数/`id`/各列原样；列级 UNIQUE 已去掉（两个禁用行同路由可写入）；部分唯一索引生效（两个启用行同路由被拒）；幂等重跑；v0/>7 拒绝 |
| `tests/modelCatalog.repo.test.ts`（增补） | `getByRouteName` 只返回启用行 |
| `tests/applicationService.test.ts`（增补） | `saveModel`：启用撞他人路由 → BusinessRuleError；禁用条目占路由时新建启用条目同路由 → 成功；自己更新自己 → 成功 |
| `tests/api.admin.test.ts`（增补） | 撞路由 400 透出可读信息 |

## 7. 兼容与风险

- 迁移只重建一张表，启动期毫秒级；失败整体回滚，旧表原样保留。
- 禁用条目保留路由意味着「禁用 → 再启用」可能因路由已被新条目占用而失败，这是预期行为（需先解绑其一）。
- `README` 部署前验证清单无需变更（网关契约不变）；AGENTS.md「模型命名与路由绑定规范」同步补充部分唯一索引口径。
