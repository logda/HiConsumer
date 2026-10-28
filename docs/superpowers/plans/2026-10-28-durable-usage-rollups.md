# 持久化用量日汇总 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把数据看板从「实时扫描 Prometheus 原始 counter」改为「后台每日物化到 SQLite 日汇总、看板只读 SQLite」，让长周期查询耗时与上游数据量和 retention 解耦，并形成永久统计历史。

**Architecture:** 采集链路 `UsageRollupScheduler → UsageRollupCollector → PrometheusClient → DailyUsageRepo → SQLite` 与读取链路 `Browser → API Route → UsageQueryService → DailyUsageRepo → SQLite` 完全分离。T+1 结算：每天只采集已闭合的自然日，按 `(usage_date, consumer_name, model)` 幂等替换写入。上游故障、重启、重复执行都通过运行台账（`usage_rollup_runs`）与单行状态表（`usage_rollup_state`）自动收敛。

**Tech Stack:** Node 20 / TypeScript(strict) / Next.js 14 App Router / better-sqlite3(WAL) / node-cron / Vitest。不引入任何新依赖或外部服务。

**Spec:** `docs/superpowers/specs/2026-10-28-durable-usage-rollups-design.md`

## Global Constraints

- **T+1 口径**：只统计已闭合自然日；看板不展示「今日实时」，不与实时 PromQL 拼接。
- **永久保留**：日汇总写入 SQLite 后永不删除；无历史清理任务。
- **单副本硬约束**：调度器内嵌进程运行，全部入口共用 `inFlight` 锁，禁止并发采集；`deployment.yaml` replicas 保持 1。
- **Schema 非破坏性升级**：`REQUIRED_SCHEMA_VERSION` 2 → 3；v2→v3 仅 `CREATE TABLE IF NOT EXISTS`/`CREATE INDEX IF NOT EXISTS`，绝不改列、删列、重建表或清空数据。
- **五项指标名固定**（前缀 `route_upstream_model_consumer_metric_`）：`input_token`、`output_token`、`llm_duration_count`、`llm_service_duration`、`llm_first_token_duration`。
- **采集 PromQL 口径**：`sum by (ai_consumer, ai_model) (increase(<metric>[1d]))`，评估时刻对齐 `TIMEZONE` 次日零点。
- **影子校验容差**：集中常量 `ROLLUP_TOLERANCE = { abs: 1, rel: 0.01 }`；每项指标满足「绝对差 ≤ 1 或相对差 ≤ 1%」即通过。
- **回填配置**：`USAGE_ROLLUP_BACKFILL_DAYS=auto|正整数`，默认 `auto`；`METRICS_SOURCE_RETENTION_DAYS` 正整数，仅自动探测不可用时使用。非法值启动 fail-fast。
- **手工重建上限**：单次最长 366 天；结束日期不得晚于昨日。
- **移除小时粒度**：看板 `Granularity` 删除 `hour`，最小粒度为 `day`；API 不再接受 `granularity=hour`。
- **API 薄层 / SQL 入 repo / Prom 调用入 collector**：Route 只做鉴权+解析+调 service+返回；SQL 只在 `dailyUsage.repo.ts`；Prometheus 调用只在 collector。
- **不存平均值**：只存累计时延与请求数，平均在查询时用累计时延 ÷ 累计请求数计算（分母 0 → null）。
- **提交规范**：Conventional Commits；每任务一次提交。合并前 `make ci`（`npx tsc --noEmit` + `npm test` + `npm run build`）全绿。

## Review Focus

1. **上游 200 但当日无序列**（retention 内的合法零调用日）：必须记为 `success` 零数据日，而非缺口或失败。→ Task 5 测试 `collectDay 无序列记为零数据日`。
2. **回填中途应用重启**：从台账恢复缺口，已成功日期不重复采集、不产生半日数据。→ Task 7 测试 `重启后从缺口续跑`。
3. **上游 retention 由 45 天扩大到 90 天**：下一轮自动发现更早缺口并补录，无需改配置或代码。→ Task 7 测试 `retention 扩大后补录更早日期`。
4. **手工重建范围部分超出 retention**：重建可恢复部分、对超范围日期记 `source_unavailable`，绝不删除已有 SQLite 事实。→ Task 7 测试 `重建超范围不删已有事实`。
5. **上游 Prometheus 故障**：看板仍返回最近成功事实（HTTP 200，`freshness.status='stale'`），不回退实时慢查询、不整页 502。→ Task 8 测试 `stale 时返回已归档数据`。

---

### Task 1: Schema v3 — 日汇总表、运行台账、状态表

**Files:**
- Modify: `src/lib/db/schema.sql`（文件末尾追加三表）
- Modify: `src/lib/db/index.ts:13`（`REQUIRED_SCHEMA_VERSION = 2` → `3`）、`migrate()`（新增 v2→v3 分支）
- Test: `tests/db.test.ts`

**Interfaces:**
- Produces: 三张表 `daily_usage_rollups`、`usage_rollup_runs`、`usage_rollup_state`（列定义见 spec §6，逐字照抄），`openDb()` 对全新库与 v2 库均产出 `user_version=3` 且三表存在。

- [ ] **Step 1: 写失败测试**（追加到 `tests/db.test.ts`，沿用现有 `openDb(':memory:')` 风格）

```ts
test('全新库含用量汇总三表且 user_version=3', () => {
  const db = openDb(':memory:')
  const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as {name:string}[]).map(r=>r.name)
  expect(names).toEqual(expect.arrayContaining(['daily_usage_rollups','usage_rollup_runs','usage_rollup_state']))
  expect(db.pragma('user_version',{simple:true})).toBe(3)
})
```

- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/db.test.ts -t "用量汇总三表"`，预期 FAIL（无表 / version=2）。
- [ ] **Step 3: 在 `schema.sql` 末尾追加 spec §6.1/§6.2/§6.3 的三张表定义与两个索引**（逐字照抄 spec 中 SQL）。`usage_rollup_state` 用 `id INTEGER PRIMARY KEY CHECK (id = 1)` 单行约束。
- [ ] **Step 4: 改 `index.ts`** — `REQUIRED_SCHEMA_VERSION = 3`；`migrate(db, from)` 增加 `if (from === 2) { db.exec(<三表 CREATE ... IF NOT EXISTS 语句>); db.pragma('user_version = 3'); return }`，并让 `from===1` 分支先补齐 v1→v2 列后再继续 v2→v3（链式）。v2→v3 建表语句用 `CREATE TABLE IF NOT EXISTS`/`CREATE INDEX IF NOT EXISTS` 保证幂等重跑。
- [ ] **Step 5: 补 v2→v3 迁移测试**：构造一个 `user_version=2` 的旧库（建 business_systems 等 v2 表 + 写 `user_version=2`），`openDb` 后断言三表存在且 `user_version=3`、原有数据保留。
- [ ] **Step 6: 运行验证通过** — `npx vitest run tests/db.test.ts`，预期 PASS。
- [ ] **Step 7: 提交** — `git add src/lib/db/schema.sql src/lib/db/index.ts tests/db.test.ts && git commit -m "feat(db): add v3 usage rollup tables and non-destructive migration"`

---

### Task 2: 配置项 — 回填天数与来源保留期

**Files:**
- Modify: `src/lib/config.ts`（`AppConfig` 接口 + `loadConfig` + 新增解析函数）
- Modify: `.env.example`、`deploy/configmap.yaml`、`deploy/local/docker-compose.yml`（新增两个 env 说明；configmap/compose 设 `METRICS_SOURCE_RETENTION_DAYS=45`）
- Test: `tests/config.test.ts`

**Interfaces:**
- Produces: `AppConfig` 新增两字段
  - `usageRollupBackfillDays: 'auto' | number`（默认 `'auto'`）
  - `metricsSourceRetentionDays: number | undefined`（未设时 undefined）

- [ ] **Step 1: 写失败测试**（`tests/config.test.ts`）

```ts
test('USAGE_ROLLUP_BACKFILL_DAYS 默认 auto', () => {
  expect(loadConfig(baseEnv()).usageRollupBackfillDays).toBe('auto')
})
test('USAGE_ROLLUP_BACKFILL_DAYS 接受正整数', () => {
  expect(loadConfig({...baseEnv(), USAGE_ROLLUP_BACKFILL_DAYS:'30'}).usageRollupBackfillDays).toBe(30)
})
test('非法回填天数 fail-fast', () => {
  expect(()=>loadConfig({...baseEnv(), USAGE_ROLLUP_BACKFILL_DAYS:'0'})).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
  expect(()=>loadConfig({...baseEnv(), USAGE_ROLLUP_BACKFILL_DAYS:'x'})).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
})
test('METRICS_SOURCE_RETENTION_DAYS 未设=undefined, 非法抛错', () => {
  expect(loadConfig(baseEnv()).metricsSourceRetentionDays).toBeUndefined()
  expect(()=>loadConfig({...baseEnv(), METRICS_SOURCE_RETENTION_DAYS:'0'})).toThrow(/METRICS_SOURCE_RETENTION_DAYS/)
})
```

> `baseEnv()` 复用现有 config 测试里的最小合法 env 构造（含 CONSOLE_URL 等必填项）。

- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/config.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现** — 加 `parseBackfillDays(raw): 'auto'|number`（`undefined|''|'auto'`→`'auto'`；否则须为正整数，非法抛 `USAGE_ROLLUP_BACKFILL_DAYS 必须是 auto 或正整数，收到: ${raw}`）与 `parseRetentionDays(raw): number|undefined`（未设→undefined；否则正整数，非法抛 `METRICS_SOURCE_RETENTION_DAYS 必须是正整数，收到: ${raw}`）；在 `loadConfig` 装配两字段。风格对齐现有 `parseScanInterval`/`parseTtl`。
- [ ] **Step 4: 同步 env 文档** — `.env.example` 增两行注释说明；`deploy/configmap.yaml` 与 `deploy/local/docker-compose.yml` 的环境块加 `USAGE_ROLLUP_BACKFILL_DAYS: "auto"`、`METRICS_SOURCE_RETENTION_DAYS: "45"`（compose 用 `KEY=value` 形式，与该文件既有写法一致）。
- [ ] **Step 5: 运行验证通过** — `npx vitest run tests/config.test.ts`，预期 PASS。
- [ ] **Step 6: 提交** — `git add src/lib/config.ts .env.example deploy/configmap.yaml deploy/local/docker-compose.yml tests/config.test.ts && git commit -m "feat(config): add usage rollup backfill and source retention env"`

---

### Task 3: DailyUsageRepo — 写入、台账与状态

**Files:**
- Create: `src/lib/db/dailyUsage.repo.ts`
- Test: `tests/dailyUsage.repo.test.ts`

**Interfaces:**
- Consumes: `DB`（`openDb` 产物，Task 1 三表已存在）
- Produces（供 Task 4/5/7/8 使用，全部同文件导出）：

```ts
export interface DailyUsageFact {
  usage_date: string; consumer_name: string; model: string
  input_tokens: number; output_tokens: number; request_count: number
  service_duration_ms: number; first_token_duration_ms: number
}
export type RollupRunStatus = 'running' | 'success' | 'failed' | 'source_unavailable'
export interface RollupRunRow { usage_date: string; status: RollupRunStatus; attempt_count: number; row_count: number|null; started_at: string|null; completed_at: string|null; last_error: string|null; source_mode: string|null; updated_at: string }
export type JobType = 'bootstrap' | 'scheduled' | 'retry' | 'reconcile' | 'manual'
export type BootstrapStatus = 'pending' | 'running' | 'blocked' | 'complete'
export interface RollupState { id: 1; bootstrap_status: BootstrapStatus; configured_backfill_days: string; source_retention_days: number|null; source_retention_mode: 'detected'|'configured'|null; actual_backfill_days: number|null; available_from: string|null; data_through: string|null; current_job_type: JobType|null; job_from: string|null; job_to: string|null; job_total_days: number|null; job_completed_days: number|null; last_success_at: string|null; last_error: string|null; validation_detail: string|null; updated_at: string }

export class DailyUsageRepo {
  constructor(db: DB)
  // 事务替换某日全部事实并标记 success；返回写入行数（0=合法零数据日）
  replaceDay(usageDate: string, facts: DailyUsageFact[], collectedAt: string): number
  markRunFailed(usageDate: string, status: 'failed'|'source_unavailable', error: string, nowIso: string): void
  getRun(usageDate: string): RollupRunRow | undefined
  listRuns(): RollupRunRow[]
  // [from,to] 闭区间内没有 success 台账的日期，升序
  missingDates(fromDate: string, toDate: string): string[]
  dataThrough(): string | null      // 最大 success usage_date
  availableFrom(): string | null    // 最小 success usage_date
  getState(): RollupState           // 单行，缺失时惰性插入 pending 初值后返回
  setState(patch: Partial<RollupState>, nowIso: string): void
}
```

- [ ] **Step 1: 写失败测试** — `tests/dailyUsage.repo.test.ts`，`setup()` 用 `openDb(':memory:')` + `new DailyUsageRepo(db)`（三表由 schema 建好）。覆盖：
  - `replaceDay` 幂等：同一天写两次不同 facts，最终只剩最后一次、无重复行；返回行数正确。
  - `replaceDay` 空数组 → `success` 且 `row_count=0`（合法零数据日）。
  - `markRunFailed` 递增 `attempt_count` 并写 `last_error`、状态 `failed`/`source_unavailable`。
  - `missingDates('2026-10-01','2026-10-05')`：只返回无 success 台账的日期。
  - `dataThrough`/`availableFrom`：无 success → null；有则返回边界日期。
  - `getState` 首次返回 `bootstrap_status='pending'`、`id=1`；`setState` 局部更新并刷新 `updated_at`。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/dailyUsage.repo.test.ts`，预期 FAIL（模块不存在）。
- [ ] **Step 3: 实现 `DailyUsageRepo`** — `replaceDay` 用 `db.transaction(() => { delete by usage_date; 批量 insert（prepared run in loop）; upsert usage_rollup_runs status='success',row_count,completed_at })()`。台账 upsert 用 `INSERT ... ON CONFLICT(usage_date) DO UPDATE`。`getState` 用 `INSERT OR IGNORE INTO usage_rollup_state(id,...) VALUES(1,'pending',...)` 后 `SELECT`。`setState` 动态拼 `SET` 列（仅允许白名单列，参照 `systems.repo.updateProfile` 写法）。`missingDates` 用日期序列在 JS 侧生成后与 success 台账差集（避免依赖 SQLite 递归 CTE）。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/dailyUsage.repo.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/db/dailyUsage.repo.ts tests/dailyUsage.repo.test.ts && git commit -m "feat(db): add DailyUsageRepo write/ledger/state operations"`

---

### Task 4: DailyUsageRepo — 读取与聚合查询

**Files:**
- Modify: `src/lib/db/dailyUsage.repo.ts`（追加只读方法）
- Test: `tests/dailyUsage.repo.test.ts`（追加）

**Interfaces:**
- Consumes: Task 3 类型与 `replaceDay`（测试造数用）
- Produces:

```ts
export interface UsageTotals { input: number; output: number; requests: number; serviceMs: number; firstMs: number }
// 追加到 DailyUsageRepo：
sumWindow(fromDate: string, toDate: string, consumerName?: string): UsageTotals
byModel(fromDate: string, toDate: string, consumerName?: string): { model: string; input: number; output: number; requests: number }[]
byConsumer(fromDate: string, toDate: string, metric: 'token'|'requests'): { consumer_name: string; total: number }[]
daySeries(fromDate: string, toDate: string, consumerName?: string): { usage_date: string; input: number; output: number; requests: number }[]
monthSeries(fromDate: string, toDate: string, consumerName?: string): { usage_date: string; input: number; output: number; requests: number }[]  // usage_date = 'YYYY-MM-01'，按 substr(usage_date,1,7) 分组
```

- [ ] **Step 1: 写失败测试** — 造 3 天 × 2 consumer × 2 model 事实后断言：
  - `sumWindow` 全量与按 `consumerName` 过滤求和正确。
  - `byModel` 按 model 聚合 input/output/requests 正确、降序或稳定序。
  - `byConsumer('token')` = input+output；`byConsumer('requests')` = request_count。
  - `daySeries` 升序按日、缺失日为 0 或不出现（约定：只返回有事实的日期，service 层负责补零——在测试中固定此约定）。
  - `monthSeries` 跨月分组正确，`usage_date` 归一为当月 `-01`。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/dailyUsage.repo.test.ts -t "聚合"`，预期 FAIL。
- [ ] **Step 3: 实现只读方法** — 全部 `SELECT ... WHERE usage_date BETWEEN ? AND ?`（+ 可选 `AND consumer_name=?`）`GROUP BY`；SQL 仅在本文件。`monthSeries` 用 `substr(usage_date,1,7)||'-01'`。范围闭区间 `[from,to]`。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/dailyUsage.repo.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/db/dailyUsage.repo.ts tests/dailyUsage.repo.test.ts && git commit -m "feat(db): add DailyUsageRepo aggregation read queries"`

---

### Task 5: UsageRollupCollector — PromQL 采集与合并

**Files:**
- Create: `src/lib/metrics/usageRollupCollector.ts`
- Test: `tests/usageRollupCollector.test.ts`

**Interfaces:**
- Consumes: `PromPort`（`src/lib/metrics/metricsService.ts` 已导出：`query(promql,time?)`、`queryRange(promql,start,end,step)`）；`DailyUsageRepo`（Task 3）；指标常量 `M_INPUT/M_OUTPUT/M_COUNT/M_SERVICE/M_FIRST`（`metricsService.ts` 已导出）
- Produces:

```ts
export interface RetentionProbe { probe(): Promise<number | null> }  // 返回 retention 天数；不可探测→null
export interface CollectorDeps {
  prom: PromPort; repo: DailyUsageRepo; probe: RetentionProbe
  tz: string; configuredBackfillDays: 'auto' | number; configuredRetentionDays?: number
  now: () => Date
}
export const ROLLUP_TOLERANCE = { abs: 1, rel: 0.01 }
export function buildRollupExpr(metric: string): string  // `sum by (ai_consumer, ai_model) (increase(${metric}[1d]))`
export class UsageRollupCollector {
  constructor(deps: CollectorDeps)
  resolveRetention(): Promise<{ days: number; mode: 'detected'|'configured' }>  // 探测优先，其次配置，皆无则抛错
  earliestRecoverableDate(): Promise<string>   // 'YYYY-MM-DD'（tz），= 今日(不含) - days
  collectDay(usageDate: string): Promise<number>       // 采集单日并 replaceDay；返回行数
  collectRange(fromDate: string, toDate: string, onProgress?: (done: number, total: number) => void): Promise<{ succeeded: number; failed: number; unavailable: number }>
}
```

- [ ] **Step 1: 写失败测试** — `tests/usageRollupCollector.test.ts`，用 fake `PromPort`（回放按指标名返回的 vector/matrix，参照 `metricsService.test.ts` 的 `fakeProm`）与 `openDb(':memory:')` 的真 repo：
  - `buildRollupExpr(M_INPUT)` 精确等于 `sum by (ai_consumer, ai_model) (increase(route_upstream_model_consumer_metric_input_token[1d]))`。
  - `collectDay('2026-10-27')`：5 指标各返回若干 `(ai_consumer,ai_model)` 序列，合并后写入的 `DailyUsageFact` 五值正确、缺失组合按 0 补齐、`ai_consumer`/`ai_model` 空白归一为 `未知`；台账 `success`、`row_count` 正确。
  - **Review Focus #1** `collectDay 无序列记为零数据日`：5 指标全返回空 result → `replaceDay([])`，台账 `success`、`row_count=0`，不抛错、不标记缺口。
  - 单项查询 reject → `collectDay` 走 `markRunFailed(status='failed')`，不写半日事实（`sumWindow` 该日仍为 0 且无 success 台账）。
  - `resolveRetention`：probe 返回 90 → `{days:90,mode:'detected'}`；probe 返回 null 且 `configuredRetentionDays=45` → `{days:45,mode:'configured'}`；两者皆无 → 抛错。
  - `earliestRecoverableDate`：固定 `now` 与 retention，断言返回正确日期（tz=Asia/Shanghai）。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/usageRollupCollector.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 collector** —
  - `collectDay`：对 5 指标 `Promise.all(prom.query(buildRollupExpr(metric), nextMidnightIso))`；`nextMidnightIso` = `usageDate` 次日在 tz 的零点对应时刻（用 `Intl.DateTimeFormat`/手工 tz 偏移，与 `now()` 一致）。按 `(consumer,model)` 合并五项到 `DailyUsageFact[]`，`repo.replaceDay`。任一 reject → `repo.markRunFailed(...,'failed',msg)` 并 rethrow 由 scheduler 捕获计数。
  - `collectRange`：按 31 天分块；每块对 5 指标 `prom.queryRange(buildRollupExpr(metric), blockStartIso, blockEndIso, '1d')`（块内 5 指标并行、块间串行）；matrix `values` 每个 `[ts,val]` 的 `ts` 为桶结束（次日零点）→ `usage_date = ts - 1d`（tz）。逐日合并后 `replaceDay`；对早于 `earliestRecoverableDate()` 的日期直接 `markRunFailed(...,'source_unavailable')` 并计入 `unavailable`，不查询、不删除已有事实。回调 `onProgress`。
  - `resolveRetention`/`earliestRecoverableDate`：按签名；日期计算集中在一个 `tzDate` 私有 helper。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/usageRollupCollector.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/metrics/usageRollupCollector.ts tests/usageRollupCollector.test.ts && git commit -m "feat(metrics): add UsageRollupCollector promql collection and merge"`

---

### Task 6: UsageRollupCollector — 影子校验

**Files:**
- Modify: `src/lib/metrics/usageRollupCollector.ts`（追加方法 + 常量已在 Task 5 定义）
- Test: `tests/usageRollupCollector.test.ts`（追加）

**Interfaces:**
- Consumes: Task 5 collector；`MetricsService` 的 live 查询（用于对比）
- Produces:

```ts
export interface ValidationMetricDelta { metric: 'input'|'output'|'requests'|'serviceMs'|'firstMs'; rollup: number; live: number; absDiff: number; relDiff: number; pass: boolean }
export interface ValidationResult { ok: boolean; window: string; deltas: ValidationMetricDelta[] }
// 追加：
validateAgainstLive(live: { globalSummary(window: string): Promise<{inputToken:number;outputToken:number;requests:number;avgServiceMs:number|null;avgFirstTokenMs:number|null}> }, window: string): Promise<ValidationResult>
```

- [ ] **Step 1: 写失败测试** —
  - 完全一致 → `ok=true`，每项 `pass=true`。
  - 某项绝对差 0.5（≤1）→ `pass=true`。
  - 某项相对差 0.5%（≤1%）→ `pass=true`。
  - 某项绝对差 5 且相对差 3% → 该项 `pass=false`，`ok=false`。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/usageRollupCollector.test.ts -t "影子校验"`，预期 FAIL。
- [ ] **Step 3: 实现** — 从 repo `sumWindow(最近 window 对应闭合日区间)` 计算 rollup 五值（平均用累计÷请求数，分母 0→null 与 live 口径一致），对 `live.globalSummary(window)` 逐指标算 `absDiff`/`relDiff`，`pass = absDiff<=ROLLUP_TOLERANCE.abs || relDiff<=ROLLUP_TOLERANCE.rel`；`ok = 全部 pass`。`relDiff` 分母为 0 时按 `absDiff` 判定。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/usageRollupCollector.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/metrics/usageRollupCollector.ts tests/usageRollupCollector.test.ts && git commit -m "feat(metrics): add shadow validation for usage rollup bootstrap"`

---

### Task 7: UsageRollupScheduler — 调度、追赶、手工重建

**Files:**
- Create: `src/lib/metrics/usageRollupScheduler.ts`
- Test: `tests/usageRollupScheduler.test.ts`

**Interfaces:**
- Consumes: `UsageRollupCollector`（Task 5/6）、`DailyUsageRepo`（Task 3/4）
- Produces:

```ts
export interface SchedulerDeps { collector: UsageRollupCollector; repo: DailyUsageRepo; tz: string; now: () => Date }
export const ROLLUP_SETTLE_CRON = '10 2 * * *'   // 每日 02:10 结算昨日
export const ROLLUP_RETRY_CRON = '0 * * * *'      // 每小时补缺口/重试
export class UsageRollupScheduler {
  constructor(deps: SchedulerDeps)
  start(): void      // 注册两个 cron（均传 { timezone: tz }）；重复调用先 stop
  stop(): void
  runReconcile(): Promise<void>   // 结算昨日 + 重算最近7闭合日 + 补 recoverable 范围内缺口；inFlight 锁
  runBootstrap(): Promise<void>   // 首次/扩大范围回填 + 完成后影子校验并置 bootstrap_status
  triggerRebuild(fromDate: string, toDate: string): { accepted: boolean; reason?: string }  // 校验≤366天、toDate≤昨日、无并发；后台异步执行 collectRange
  status(): RollupState
}
```

- [ ] **Step 1: 写失败测试** — `tests/usageRollupScheduler.test.ts`，注入 stub collector（记录调用）与真 repo：
  - `start()` 调用 `cron.schedule` 两次，pattern 分别为 `ROLLUP_SETTLE_CRON`、`ROLLUP_RETRY_CRON`（`vi.mock('node-cron')` 同 `instrumentation.test.ts`）。
  - `runReconcile()`：对昨日与最近 7 闭合日调用 `collectDay`；对 recoverable 范围内 `missingDates` 补齐。
  - **Review Focus #2** `重启后从缺口续跑`：预先写入部分 success 台账，`runBootstrap` 只对 `missingDates` 采集，不重复已成功日期。
  - **Review Focus #3** `retention 扩大后补录更早日期`：stub `earliestRecoverableDate` 先返回近 45 天、再返回近 90 天，第二次 `runReconcile` 采集新增的更早缺口。
  - **Review Focus #4** `重建超范围不删已有事实`：`triggerRebuild` 范围部分早于 `earliestRecoverableDate`，断言已有 success 日事实仍在、超范围日期记 `source_unavailable`。
  - `inFlight` 锁：`runReconcile` 执行中再调 `triggerRebuild` → `{accepted:false, reason:'busy'}`；`triggerRebuild` 超 366 天 → `{accepted:false}`；`toDate>昨日` → `{accepted:false}`。
  - `runBootstrap` 全部完成且校验通过 → `getState().bootstrap_status='complete'`、写 `data_through/available_from`；校验失败 → `'blocked'` 且写 `validation_detail`。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/usageRollupScheduler.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现 scheduler** —
  - 私有 `inFlight` 布尔锁；`runReconcile`/`runBootstrap`/`triggerRebuild` 入口同步获取锁，忙则跳过或返回 `{accepted:false,reason:'busy'}`。所有异常在方法内 catch（对齐 Reaper/ConsistencyScheduler：绝不冒泡 rejection，cron 回调 `void ...catch(console.error)`）。
  - `runBootstrap`：`resolveRetention`→算 `earliestRecoverableDate` 与目标起点（`configuredBackfillDays==='auto'` 用最早可恢复日，否则 `昨日 - N + 1` 与最早可恢复日取较晚者）→ 写 state `bootstrap_status='running'`、`actual_backfill_days`、`available_from` → `collector.collectRange(start, 昨日, onProgress→setState job_*)` → 完成后 `validateAgainstLive` → `ok` 则 `bootstrap_status='complete'` 否则 `'blocked'`+`validation_detail`。
  - `runReconcile`：`collectDay(昨日)`；对最近 7 闭合日 `collectDay`；对 `[max(earliestRecoverable,targetStart), 昨日]` 内 `missingDates` 逐日 `collectDay`；刷新 `data_through`。
  - `triggerRebuild`：参数校验后 fire-and-forget `collectRange`（内部更新 state `current_job_type='manual'` + 进度）。
  - `start()` 用 `cron.schedule(pattern, cb, { timezone: tz })`。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/usageRollupScheduler.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/metrics/usageRollupScheduler.ts tests/usageRollupScheduler.test.ts && git commit -m "feat(metrics): add UsageRollupScheduler reconcile, bootstrap and manual rebuild"`

---

### Task 8: UsageQueryService — 看板读取（SQLite + bootstrap 期 live 回退）

**Files:**
- Create: `src/lib/services/usageQueryService.ts`
- Test: `tests/usageQueryService.test.ts`

**Interfaces:**
- Consumes: `DailyUsageRepo`（Task 3/4）、`MetricsService`（live 回退，已有）、`ConsumersPort`/`SystemsPort`（`metricsService.ts` 已导出的最小读端口，用于 consumer→system 映射）
- Produces:

```ts
export type Granularity = 'day' | 'week' | 'month'          // 无 hour
export interface Freshness { status: 'fresh'|'stale'|'live-bootstrap'|'blocked'; dataThrough: string|null; expectedThrough: string; availableFrom: string|null; lastSuccessAt: string|null; lastError?: string|null }
export interface UsageView { summary: UsageSummary; byModel: {model:string;input:number;output:number;requests:number}[]; timeseries: TsPoint[]; monthSeries: TsPoint[]; freshness: Freshness }
export interface SystemUsageRow { businessSystem: string; total: number; system_id: number|null }
export class UsageQueryService {
  constructor(deps: { repo: DailyUsageRepo; live: MetricsService; consumers: ConsumersPort; systems: SystemsPort; now: () => Date; tz: string })
  globalView(window: string, granularity: Granularity): Promise<UsageView>
  consumerView(consumerName: string, window: string, granularity: Granularity): Promise<UsageView>
  byBusinessSystem(window: string): Promise<{ byBusinessSystem: SystemUsageRow[]; byBusinessSystemRequests: SystemUsageRow[]; freshness: Freshness }>
}
```

> `TsPoint`/`UsageSummary` 复用 `src/app/components/UsageCharts` 与 `metricsService` 既有类型（`TsPoint={ts,input,output,requests}`）。

- [ ] **Step 1: 写失败测试** — `tests/usageQueryService.test.ts`，真 repo（`:memory:`）+ stub live + stub consumers/systems：
  - `bootstrap_status='complete'` 时 `globalView` 全程只读 repo（stub live 断言未被调用）；`summary` 平均值 = 累计时延÷请求数；`window=day/week/month` 分别取最近 1/7/30 闭合日；`timeseries` 按 granularity 产出（day=最近30日、week=最近12个七日桶、month=最近12自然月）；`monthSeries` 来自 repo.monthSeries。
  - `bootstrap_status!=='complete'` 时委托 live（stub live 被调用），`freshness.status='live-bootstrap'`。
  - **Review Focus #5** `stale 时返回已归档数据`：`data_through` 早于 `expectedThrough`（昨日）→ `freshness.status='stale'`，仍返回已归档数字、不抛错。
  - `consumerView` 按 `consumerName` 过滤；`byBusinessSystem` 用 repo.byConsumer + consumers/systems 映射，未知消费者归 `system_id=null`、名 `未知`，降序。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/usageQueryService.test.ts`，预期 FAIL。
- [ ] **Step 3: 实现** —
  - 私有 `windowDays(window)`：day=1/week=7/month=30；`expectedThrough` = 昨日（tz）。
  - `bootstrap_status==='complete'` → repo 路径：`sumWindow`→summary；`byModel`；`daySeries`/week 桶/`monthSeries`→timeseries（补零到连续桶）；`freshness` 由 `data_through` vs `expectedThrough` 判 `fresh`/`stale`，`blocked` 时 `status='blocked'`。否则 → live 路径（调用 `MetricsService` 对应方法，服务端按 window/granularity 自行推导 start/end），`freshness.status='live-bootstrap'`。
  - `byBusinessSystem` 复用 `metricsService` 中既有的 consumer→system 归并逻辑（如为私有则在 service 内重写同构映射，保持 `rowsBySystem` 语义）。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/usageQueryService.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/lib/services/usageQueryService.ts tests/usageQueryService.test.ts && git commit -m "feat(services): add UsageQueryService reading rollups with bootstrap live fallback"`

---

### Task 9: 依赖装配与启动接线

**Files:**
- Modify: `src/lib/deps.ts`（新增 repo/collector/scheduler/queryService 装配 + `Deps` 接口字段）
- Modify: `src/instrumentation.ts`（启动 `usageRollupScheduler` + 触发 `runBootstrap`）
- Modify: `tests/instrumentation.test.ts`（`cron.schedule` 计数 2 → 4，新增两条 rollup pattern 断言）
- Test: `tests/instrumentation.test.ts`

**Interfaces:**
- Consumes: Task 3/5/7/8 全部产物、`PrometheusClient`（默认 `RetentionProbe` 实现基于其 baseUrl + fetch）
- Produces: `Deps` 新增 `dailyUsage: DailyUsageRepo`、`usageRollupCollector: UsageRollupCollector`、`usageRollupScheduler: UsageRollupScheduler`、`usageQueryService: UsageQueryService`。

- [ ] **Step 1: 改 `tests/instrumentation.test.ts`（失败测试）** — 现有断言 `expect(scheduleMock).toHaveBeenCalledTimes(2)` 改为 `4`；新增 `expect(scheduleMock.mock.calls.map(c=>c[0])).toEqual(expect.arrayContaining(['*/5 * * * *','*/10 * * * *','10 2 * * *','0 * * * *']))`（reaper 间隔随用例可变，用 arrayContaining）。补一条：`register()` 调用 `usageRollupScheduler.start()` 且异步触发 `runBootstrap`（用 spy/stub deps 或断言 `getDeps().usageRollupScheduler` 存在）。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/instrumentation.test.ts`，预期 FAIL（仍 2 次 schedule）。
- [ ] **Step 3: 改 `deps.ts`** — 建 `dailyUsage = new DailyUsageRepo(db)`；`retentionProbe`（默认实现：`fetch(`${promBaseUrl}/api/v1/status/runtimeinfo`)` 解析 `storageRetention`，失败→null；baseUrl 从 `config.prometheusUrl` 取）；`usageRollupCollector = new UsageRollupCollector({ prom, repo: dailyUsage, probe: retentionProbe, tz: config.timezone, configuredBackfillDays: config.usageRollupBackfillDays, configuredRetentionDays: config.metricsSourceRetentionDays, now: () => new Date() })`；`usageRollupScheduler = new UsageRollupScheduler({ collector: usageRollupCollector, repo: dailyUsage, tz: config.timezone, now: () => new Date() })`（仅构造不启动）；`usageQueryService = new UsageQueryService({ repo: dailyUsage, live: metricsService, consumers, systems, now: clock, tz: config.timezone })`；全部加入返回对象与 `Deps` 接口。
- [ ] **Step 4: 改 `instrumentation.ts`** — 在 reaper/consistency 之后新增独立 try/catch 块：`deps.usageRollupScheduler.start()`；`void deps.usageRollupScheduler.runBootstrap().catch(err=>console.error('[usage-rollup] bootstrap failed', err))`；`console.log('[usage-rollup] started')`。内层 try 隔离，启动失败不影响 reaper。
- [ ] **Step 5: 运行验证通过** — `npx vitest run tests/instrumentation.test.ts`，预期 PASS。
- [ ] **Step 6: 提交** — `git add src/lib/deps.ts src/instrumentation.ts tests/instrumentation.test.ts && git commit -m "feat: wire usage rollup scheduler into deps and instrumentation"`

---

### Task 10: API — 全局与单系统用量切到 UsageQueryService

**Files:**
- Modify: `src/app/api/admin/metrics/global/route.ts`
- Modify: `src/app/api/admin/consumers/[id]/metrics/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `deps.usageQueryService`（Task 8/9）
- Produces: 两路由新契约 `GET ...?window=&granularity=`（`granularity∈{day,week,month}`，默认 `day`；不再接受 `start/end/hour`），响应 `{ summary, byModel, timeseries, monthSeries, freshness }`。

- [ ] **Step 1: 改 `tests/api.admin.test.ts`（失败测试）** — 更新/新增用例：
  - `granularity=hour` → 400；`start/end` 被忽略（不报错，服务端自算日期）。
  - 响应含 `monthSeries` 与 `freshness`；`bootstrap_status='complete'`（造 repo 数据）时数值来自 SQLite。
  - 未授权 → 401；`window` 非法 → 400（保留既有语义）。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/api.admin.test.ts -t "metrics"`，预期 FAIL。
- [ ] **Step 3: 改两路由** — 删除 `start/end/isTimeParam`；`GRANULARITIES = new Set(['day','week','month'])`；`global` 调 `deps.usageQueryService.globalView(window, granularity)`，`consumers/[id]` 先 `deps.consumers.getById(id)` 取 `consumer_name` 再 `consumerView(name, window, granularity)`；`window` 仍走既有非法校验；返回 service 结果对象。错误处理：`invalid promql window` → 400；其余查询异常 → 500（不再默认 502，因为主路径不访问 Prometheus；仅 bootstrap live 回退期的上游异常可映射 502，用 `instanceof PrometheusError` 判定）。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/api.admin.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/app/api/admin/metrics/global/route.ts "src/app/api/admin/consumers/[id]/metrics/route.ts" tests/api.admin.test.ts && git commit -m "refactor(api): serve usage metrics from rollups with new granularity contract"`

---

### Task 11: API — overview 按业务系统改读日汇总

**Files:**
- Modify: `src/app/api/admin/overview/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `deps.usageQueryService.byBusinessSystem(window)`（Task 8）
- Produces: 响应 `{ byBusinessSystem, byBusinessSystemRequests, expiringSoon, freshness }`（`expiringSoon` 逻辑不变，仍读 DB 权限）。

- [ ] **Step 1: 改 `tests/api.admin.test.ts`（失败测试）** — overview 用例断言三数组仍返回、新增 `freshness`；按业务系统数值在 `bootstrap complete` 时来自 SQLite；未授权 401。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/api.admin.test.ts -t "overview"`，预期 FAIL。
- [ ] **Step 3: 改路由** — 将 `Promise.all([overviewByBusinessSystem, overviewByBusinessSystemRequests])` 替换为 `deps.usageQueryService.byBusinessSystem(window)`；`expiringSoon` 段保持不变；响应加 `freshness`；错误映射同 Task 10。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/api.admin.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/app/api/admin/overview/route.ts tests/api.admin.test.ts && git commit -m "refactor(api): serve overview by-business-system from rollups"`

---

### Task 12: API — 汇总状态查询与手工重建

**Files:**
- Create: `src/app/api/admin/metrics/rollups/status/route.ts`
- Create: `src/app/api/admin/metrics/rollups/rebuild/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `deps.usageRollupScheduler.status()/triggerRebuild()`（Task 7）
- Produces:
  - `GET /api/admin/metrics/rollups/status` → `{ ...RollupState }`（不含敏感信息）。
  - `POST /api/admin/metrics/rollups/rebuild` body `{ from, to }`（`YYYY-MM-DD`）→ 接受 `202 { accepted:true, state }`；校验失败 `400`；并发忙 `409 { accepted:false, reason:'busy' }`。

- [ ] **Step 1: 写失败测试** — `tests/api.admin.test.ts`：
  - status：未授权 401；授权返回含 `bootstrap_status`、`data_through`。
  - rebuild：未授权 401；`from>to` 或跨度 >366 天 或 `to>昨日` → 400；合法且空闲 → 202 且调用 `triggerRebuild`；scheduler 忙 → 409（stub `triggerRebuild` 返回 `{accepted:false,reason:'busy'}`）。
- [ ] **Step 2: 运行验证失败** — `npx vitest run tests/api.admin.test.ts -t "rollups"`，预期 FAIL。
- [ ] **Step 3: 实现两路由** — 均 `admin(request)` 守卫 + `dynamic='force-dynamic'`。status 直接返回 `scheduler.status()`。rebuild 解析 JSON body（复用项目既有 zod 或手写校验，保持与 `applications/route.ts` 一致风格）、日期格式与跨度校验（≤366 天、`to`≤昨日，用 `deps.config.timezone`）、调 `scheduler.triggerRebuild`，按返回值映射 202/409，校验错 400。
- [ ] **Step 4: 运行验证通过** — `npx vitest run tests/api.admin.test.ts`，预期 PASS。
- [ ] **Step 5: 提交** — `git add src/app/api/admin/metrics/rollups tests/api.admin.test.ts && git commit -m "feat(api): add usage rollup status and manual rebuild endpoints"`

---

### Task 13: 前端 — 移除小时粒度、单次取数、汇总状态卡

**Files:**
- Modify: `src/app/components/UsageChartsPanel.tsx`（`Granularity` 去 `hour`、`RANGE_SEC` 去 `hour`、粒度下拉去「小时」）
- Modify: `src/app/components/GlobalUsagePanel.tsx`、`src/app/components/SystemUsagePanel.tsx`（单次请求、删除 `start/end` 拼装、`monthSeries` 取自同一响应、渲染 `freshness`）
- Modify: `src/app/admin/dashboard/page.tsx`（挂载统计状态卡）
- Create: `src/app/components/RollupStatusCard.tsx`（展示 freshness/bootstrap 进度 + 手工重建表单）
- Test: 无组件测试框架；`npx tsc --noEmit` + `npm run build`（`tests/smoke.build.test.ts`）+ `npm run dev` 手动预览

**Interfaces:**
- Consumes: Task 10/11/12 API 契约
- Produces: `MetricsResp` 前端类型改为 `{ summary, byModel, timeseries, monthSeries, freshness }`；`RollupStatusCard` 读 `GET .../rollups/status`、提交 `POST .../rollups/rebuild`。

- [ ] **Step 1: 改 `UsageChartsPanel.tsx`** — `export type Granularity = 'day'|'week'|'month'`；`RANGE_SEC` 删除 `hour` 键；粒度 `<select>` 删除「小时」`<option>`；默认粒度保持 `day`。
- [ ] **Step 2: 改两个 Panel** — `loadMetrics` 改为单次 `adminApi<MetricsResp>(base&granularity=${granularity})`（去掉 `end/start/monthStart` 与第二个 `mm` 请求）；`setMonthSeries(m.monthSeries ?? [])`；`MetricsResp` 加 `monthSeries`、`freshness`；将 `freshness` 透传给 `UsageChartsPanel`（新增可选 prop）或就地渲染「数据截至 {dataThrough}」提示；`stale/blocked/live-bootstrap` 显示黄色提示条。
- [ ] **Step 3: 建 `RollupStatusCard.tsx`** — `useEffect` 拉 `GET /api/admin/metrics/rollups/status`；展示 `bootstrap_status`、`data_through`、`available_from`、来源 retention/模式、当前任务进度、最后错误；两个日期 `input` + 「开始重建」按钮 → `POST .../rollups/rebuild`，409 提示「已有任务运行中」，202 后刷新 status；401 复用 `adminApi`+`clearToken`+跳登录。
- [ ] **Step 4: 挂载** — 在 `dashboard/page.tsx` 合适位置（整体视图底部）渲染 `<RollupStatusCard />`。
- [ ] **Step 5: 验证** — `npx tsc --noEmit` 无错；`npm run build` 成功；`npm run dev` 手动核对：无「小时」选项、切换粒度只发一次用量请求、状态卡显示与重建可用、`stale` 提示可见。
- [ ] **Step 6: 提交** — `git add src/app/components src/app/admin/dashboard/page.tsx && git commit -m "feat(ui): drop hour granularity, single-fetch usage panels and rollup status card"`

---

### Task 14: 运维文档与部署前验证清单

**Files:**
- Modify: `README.md`（第 2 节「部署前人工验证清单」+ 第 3 节环境变量 + 用量统计说明段）
- Modify: `AGENTS.md`（「用量统计」关键约定：由「实时查 Prometheus」改为「T+1 日汇总落 SQLite，看板只读汇总；Prometheus 降为采集源」）

**Interfaces:**
- Consumes: 全部前序任务落地行为
- Produces: 文档与实际契约一致。

- [ ] **Step 1: 改 README** — 环境变量表新增 `USAGE_ROLLUP_BACKFILL_DAYS`（默认 auto）、`METRICS_SOURCE_RETENTION_DAYS`（当前 45）；用量统计段改为 T+1 日汇总口径 + retention 兼容 + 手工重建入口；「部署前人工验证清单」新增：确认上游 retention 与 `METRICS_SOURCE_RETENTION_DAYS` 一致、启动日志见 `[usage-rollup] started`、bootstrap 完成后看板不再打 Prometheus。
- [ ] **Step 2: 改 AGENTS.md** — 更新「用量统计」约定与单副本段（新增 UsageRollupScheduler 也受单副本约束）。
- [ ] **Step 3: 验证** — `make ci` 全绿（`npx tsc --noEmit` + `npm test` + `npm run build`）。
- [ ] **Step 4: 提交** — `git add README.md AGENTS.md && git commit -m "docs: document T+1 usage rollups, retention config and manual rebuild"`

---

## Self-Review

**1. Spec coverage**
- §5 架构分离 → Task 3–9；§6 数据模型 → Task 1；§7 采集口径 → Task 5；§8 retention 兼容 → Task 2/5/7；§9 调度 → Task 7/9；§10 手工重建 → Task 7/12/13；§11 查询与 API → Task 4/8/10/11/13；§12 迁移与切换 → Task 1/6/7/8；§13 配置 → Task 2；§14 可观测性 → Task 7（日志/state）/12/13；§15 测试计划 → 各任务 TDD + Task 13/14 门禁；§16 影响面 → Task 1–14 文件清单；§17 验收 → Global Constraints + 各任务测试。
- 移除 `hour`：Task 10（API 400）+ Task 13（UI）。
- 平均时延累计重算：Task 4（不存平均）+ Task 8（查询计算）。

**2. Step scan**：每步为单一动作（写测试/跑测试/实现/提交）；实现步只给签名+关键算法（tz 日期推导、matrix 桶结束回标、分块并行、锁），不写完整函数体。

**3. Type consistency**：`DailyUsageFact/RollupState/RollupRunStatus/JobType`（Task 3）被 Task 5/7/8 一致引用；`Granularity='day'|'week'|'month'`（Task 8）与 Task 10/13 一致；`buildRollupExpr`（Task 5）与 Task 6 校验共用；`ROLLUP_TOLERANCE`（Task 5 定义）Task 6 使用；`triggerRebuild/status`（Task 7）与 Task 12 路由一致；`UsageView/Freshness`（Task 8）与 Task 10/11/13 契约一致。

**4. Review Focus**：5 条均已绑定到 Task 5(#1)、Task 7(#2/#3/#4)、Task 8(#5) 的具名测试。

**5. Proportion**：14 任务对应 spec 17 节，计划以签名+测试断言为主、极少函数体，长度与 spec 相当，非程序誊写。
