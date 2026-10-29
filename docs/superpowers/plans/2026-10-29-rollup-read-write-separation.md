# 用量日汇总读写分离实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看板永远只读 SQLite 日汇总（删除 live 回退），回填/重建采集改为逐日即时查询（失败隔离单日），杜绝 `overview failed: DOMException (timeout)` 与 `succeeded=0 failed=15` 整批连坐。

**Architecture:** 三条主线互不交叉：① `PROM_TIMEOUT_MS` 配置化（其余任务的基础）；② `collectRange` 逐日化（写侧，只动 collector 与其测试）；③ 读路径收敛（`usageQueryService` 删 live → `MetricsService` 收窄到 `globalSummary` → `CachingPromClient`/`METRICS_CACHE_TTL_SEC` 移除 → 路由删 502 分支 → UI 文案）。影子校验、调度器状态机、任务历史、schema 全部不动。

**Tech Stack:** Node 20 / TypeScript strict / Next.js 14 App Router / better-sqlite3 / Vitest。

**Spec:** `docs/superpowers/specs/2026-10-29-rollup-read-write-separation-design.md`（本计划由 spec 推导，执行者须先读 spec）。

## Global Constraints

- TypeScript `strict: true`；import 用 `@/*` 别名（lib 内部相对路径按现有文件惯例）；注释中文、密度与现有代码一致。
- 每个任务结束时 `npx tsc --noEmit` + 相关测试全绿；全部完成后 `make ci`（typecheck + test + build）必须全绿（AGENTS.md PR 门禁）。
- 提交信息 Conventional Commits（`feat:`/`refactor:`/`test:`/`docs:`）。
- DB 测试用 `SQLITE_PATH=:memory:`（现有测试基建已如此）。
- API Route 是薄适配层：只鉴权、解析、调 service、返回（AGENTS.md）。
- `usage_rollup_state`/`usage_rollup_jobs`/`usage_rollup_runs` 的语义与 scheduler 逻辑**不改**；影子校验（`validateAgainstLive` + scheduler 的 `live` 端口）**不改**。
- 单副本约束不变；勿动 `deploy/` 副本数。

## Review Focus

1. **blocked 且 `last_error=null`**：提示条不得出现悬空「原因：」尾巴 → Task 5 测试。
2. **backfilling 且 `dataThrough=null`**（一天未采到）：空 summary/空图表、不伪造零值、文案写「暂无」 → Task 3（服务层空响应）+ Task 5（文案）测试。
3. **`replaceDaily` 自身抛错**（非 Prometheus 错，如 DB 故障）：该日记 `failed`、其余日继续、不阻断循环 → Task 2 测试。
4. **单日查询超时/抛错**：仅该日 `failed`，区间其余日 `succeeded`（旧实现是整块连坐） → Task 2 测试。
5. **`PROM_TIMEOUT_MS` 非法值**（0/负/非整数）：启动即 fail-fast 报错，不静默回退 → Task 1 测试。

---

### Task 1: `PROM_TIMEOUT_MS` 出站超时配置化

**Files:**
- Modify: `src/lib/config.ts`（AppConfig 增字段 + 解析函数）
- Modify: `src/lib/metrics/prometheusClient.ts:23-33`
- Modify: `src/lib/deps.ts:89`
- Modify: `.env.example`
- Test: `tests/config.test.ts`

**Interfaces:**
- Produces: `AppConfig.promTimeoutMs: number`（默认 30000）；`PrometheusClientOptions.timeoutMs?: number`（缺省 30000）。后续任务不动此契约。

- [ ] **Step 1: 写失败测试**（`tests/config.test.ts` 追加）

```ts
test('PROM_TIMEOUT_MS：缺省 30000；正整数通过；0/负/非整数 fail-fast', () => {
  expect(loadConfig(baseEnv()).promTimeoutMs).toBe(30000)
  expect(loadConfig({ ...baseEnv(), PROM_TIMEOUT_MS: '120000' }).promTimeoutMs).toBe(120000)
  for (const bad of ['0', '-1', '3.5', 'abc']) {
    expect(() => loadConfig({ ...baseEnv(), PROM_TIMEOUT_MS: bad })).toThrow(/PROM_TIMEOUT_MS/)
  }
})
```

（`baseEnv` 沿用该文件现有测试的必填 env 组装方式。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/config.test.ts`
Expected: FAIL（`promTimeoutMs` 不存在 / toThrow 不命中）

- [ ] **Step 3: 实现**

- `config.ts`：仿 `parseTtl` 新增 `parseTimeoutMs(raw): number`——缺省/空串返回 30000，非正整数抛 `PROM_TIMEOUT_MS 必须是正整数，收到: ${raw}`；`AppConfig` 加 `promTimeoutMs: number`，`loadConfig` 中 `promTimeoutMs: parseTimeoutMs(env.PROM_TIMEOUT_MS)`。
- `prometheusClient.ts`：删除模块常量 `PROM_TIMEOUT_MS`；`PrometheusClientOptions` 加 `timeoutMs?: number`；构造器存 `this.timeoutMs = opts.timeoutMs ?? 30_000`；`get()` 中改用 `AbortSignal.timeout(this.timeoutMs)`。
- `deps.ts:89`：`new PrometheusClient({ baseUrl: config.prometheusUrl, timeoutMs: config.promTimeoutMs })`。
- `.env.example`：新增 `# Prometheus 出站查询超时（毫秒），默认 30000` + `PROM_TIMEOUT_MS=`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/config.test.ts && npx tsc --noEmit`
Expected: PASS / 无类型错误

- [ ] **Step 5: 提交**

```bash
git add src/lib/config.ts src/lib/metrics/prometheusClient.ts src/lib/deps.ts .env.example tests/config.test.ts
git commit -m "feat: PROM_TIMEOUT_MS 出站超时配置化（默认 30s）"
```

---

### Task 2: `collectRange` 逐日化（失败隔离单日）

**Files:**
- Modify: `src/lib/metrics/usageRollupCollector.ts:77-82,109-266`（`BLOCK_DAYS`、`collectRange`）
- Test: `tests/usageRollupCollector.test.ts`
- Test: `tests/usageRollupScheduler.test.ts`（仅「Review Focus #4 超 retention」端到端用例的断言适配，见 Step 5）

**Interfaces:**
- Produces（签名不变，行为变更）：`collectRange(fromDate, toDate, onProgress?): Promise<{succeeded: number; failed: number; unavailable: number}>`——内部改为「限并发 2 逐日 `collectDay`」，不再调用 `prom.queryRange`。调度器对返回值的用法不变。
- Consumes: `this.collectDay(usageDate)`（现成，勿改）。

- [ ] **Step 1: 改写/新增失败测试**（`tests/usageRollupCollector.test.ts`）

用例 a（替换现有 collectRange 断言 `queryRange` 的用例）：

```ts
test('collectRange 逐日即时查询：N 天 × 5 次 query（非 queryRange），逐日 replaceDaily', async () => {
  // fakeProm.query 记录 (promql, time) 调用；返回按 (ai_consumer,ai_model) 的 vector
  // collectRange('2026-10-20','2026-10-27') → expect(querySpy).toHaveBeenCalledTimes(8 * 5)
  // expect(queryRangeSpy).not.toHaveBeenCalled()
  // 每日 time 参数 = 次日 tz 零点 ISO；返回 succeeded=8, failed=0
})
```

用例 b（Review Focus #4 上面那条的新语义）：

```ts
test('单日查询抛错只影响该日：其余日 succeeded，该日 failed 且已记台账', async () => {
  // fakeProm.query：当 time === zonedMidnightIso('2026-10-24'+1) 时 throw new Error('boom')，其余正常
  // collectRange('2026-10-20','2026-10-27') → { succeeded: 7, failed: 1, unavailable: 0 }
  // repo.getRun('2026-10-24').status === 'failed'，last_error 含 'boom'
  // repo.getRun('2026-10-23').status === 'success'
})
```

用例 c（Review Focus 第 3 条）：

```ts
test('replaceDaily 抛错（DB 故障）：该日记 failed、循环不阻断', async () => {
  // 正常 fakeProm；repo.replaceDaily 对 '2026-10-22' throw（测试内包装 repo 或注入故障 repo）
  // → { succeeded: 7, failed: 1 }，且 2026-10-22 台账 status='failed'
})
```

现有 `source_unavailable`（早于 earliestRecoverableDate）用例保留不动（行为不变）。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/usageRollupCollector.test.ts`
Expected: FAIL（现实现走 queryRange、整块连坐）

- [ ] **Step 3: 重写 `collectRange`**

保留：开头 `dateSeq`/计数器/`earliestRecoverableDate`/`source_unavailable` 前置循环与 `tick()` 语义（`total` 含 unavailable 日）。
替换其后全部块循环为：对 `effective` 数组以**并发度 2** 的 worker 池逐日执行：

```ts
const runOne = async (d: string) => {
  try {
    await this.collectDay(d)   // 查询失败时 collectDay 内部已 markRunFailed 并 rethrow
    succeeded++
  } catch (e) {
    // collectDay 只在查询失败时记账；replaceDaily 等后续异常由这里补记（幂等：markRunFailed 覆写同状态）
    this.deps.repo.markRunFailed(d, 'failed', e instanceof Error ? e.message : String(e), this.deps.now().toISOString())
    failed++
  } finally {
    tick()
  }
}
```

worker 池实现自选（最简：索引游标 + `Array.from({length: Math.min(2, effective.length)}, () => worker()`）；串行语义（每次 ≤2 日在飞）即可，无需引入依赖。
删除：`BLOCK_DAYS` 常量、`query_range` 分支、`byDate` 合并矩阵（`zonedMidnightIso`/`DAY_MS`/`zonedDateOf` 中仅删不再使用者，`collectDay` 仍用 `zonedMidnightIso`）。函数头注释同步改写（「限并发逐日即时查询，失败隔离单日」）。
注意：`buildRollupExpr` 不动；`prom.queryRange` 方法保留。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/usageRollupCollector.test.ts && npx tsc --noEmit`
Expected: PASS

- [ ] **Step 5: 适配 scheduler 端到端用例并验证调度器无回归**

`tests/usageRollupScheduler.test.ts` 的「Review Focus #4：超 retention 重建不删已有事实」用例：其 fakeProm 同时提供 `query`/`queryRange`，断言不依赖调用形态即可保留；如有 `queryRange` 相关断言改为 `query`。手工重建/影子校验/blocked→complete 恢复等既有用例**必须不改语义全绿**（它们验证「非 complete 状态机不被本次重构破坏」）。

Run: `npx vitest run tests/usageRollupScheduler.test.ts`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add src/lib/metrics/usageRollupCollector.ts tests/usageRollupCollector.test.ts tests/usageRollupScheduler.test.ts
git commit -m "refactor: collectRange 逐日化采集，失败隔离到单日"
```

---

### Task 3: `usageQueryService` 只读本地 + freshness 语义更新

**Files:**
- Modify: `src/lib/services/usageQueryService.ts`（删 live 分支；Freshness 语义）
- Modify: `src/lib/deps.ts:156-164`（`usageQueryService` 装配去 `live`）
- Test: `tests/usageQueryService.test.ts`
- Test: `tests/api.admin.test.ts:404,462,539`（`live-bootstrap` → `backfilling` 断言）

**Interfaces:**
- Produces: `Freshness.status: 'fresh' | 'stale' | 'backfilling' | 'blocked'`（替换 `live-bootstrap`）；`UsageQueryDeps` 删除 `live` 字段。`view()`/`globalView()`/`consumerView()`/`byBusinessSystem()` 签名不变。Task 4 将删除 `MetricsService` 上不再被引用的方法；Task 5 更新前端 `Freshness` 类型。
- Consumes: Task 1 的 config 不相关；`aggregateBySystem` 等现有导入。

- [ ] **Step 1: 改写测试**（`tests/usageQueryService.test.ts`）

删除：全部 live 委托用例（「pending：globalView 调用 live…」「consumerView 非 complete 走 live.consumer*」及 byBusinessSystem 的 live 委托用例）。新增：

```ts
test('pending：globalView 返回已归档部分数据 + status=backfilling（不再触 live）', async () => {
  // repo 预置 data_through=2026-10-20（早于 expectedThrough），byConsumer/sumWindow 有值
  // view = await svc.globalView('30d','day')
  // expect(view.freshness.status).toBe('backfilling')
  // expect(view.summary.inputToken).toBe(归档值)（来自 repo.sumWindow，非 live stub）
  // expect(view.freshness.dataThrough).toBe('2026-10-20')
})
test('blocked：status=blocked 透传 last_error，仍返回归档数据', async () => { /* repo.setState bootstrap_status='blocked', last_error='x' → status='blocked', lastError='x' */ })
test('dataThrough=null：pending 期返回空 summary/空序列，不伪造零值', async () => { /* summary=EMPTY_SUMMARY, timeseries=[], status='backfilling' */ })
test('complete：fresh/stale 判定不变', async () => { /* 现有 complete 用例保留 */ })
```

`tests/api.admin.test.ts`：三处 `expect(body.freshness).toMatchObject({ status: 'live-bootstrap' })` 改为 `{ status: 'backfilling' }`，注释「未回填 → live 回退（spec §12.1.2）」改为「未回填 → 展示已归档部分数据（读写分离 spec §4.1）」。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/usageQueryService.test.ts tests/api.admin.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

- `UsageQueryDeps` 删 `live: MetricsService`；删 `LIVE_RANGE_DAYS` 常量；`view()` 删分支直接 `return this.repoView(window, granularity, consumerName, state, expectedThrough)`；`byBusinessSystem()` 删 live 分支（前 8 行 if 块），保留 complete 路径逻辑但不再依赖 `bootstrap_status==='complete'` 前置判断——任何状态都读 `repo.byConsumer`（`through` 为 null 时维持空数组返回）。
- freshness 统一为单一私有方法（合并 `repoFreshness`/`liveFreshness`）：

```ts
private buildFreshness(state: RollupState, through: string | null, expectedThrough: string, availableFrom: string | null): Freshness {
  const status: Freshness['status'] =
    state.bootstrap_status === 'blocked' ? 'blocked'
    : state.bootstrap_status === 'complete' ? (through !== null && through >= expectedThrough ? 'fresh' : 'stale')
    : 'backfilling'
  return { status, dataThrough: through, expectedThrough, availableFrom, lastSuccessAt: state.last_success_at, lastError: state.last_error }
}
```

- 文件头注释与 `Freshness` doc 注释改写为读写分离口径；`deps.ts` 装配删 `live: metricsService` 行及行尾注释。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/usageQueryService.test.ts tests/api.admin.test.ts && npx tsc --noEmit`
Expected: PASS（api.admin 502 相关用例此时仍应全绿——路由尚未改，PrometheusError 分支只是变成死代码）

- [ ] **Step 5: 提交**

```bash
git add src/lib/services/usageQueryService.ts src/lib/deps.ts tests/usageQueryService.test.ts tests/api.admin.test.ts
git commit -m "refactor: 看板读路径收敛为只读日汇总，freshness 增 backfilling"
```

---

### Task 4: `MetricsService` 收窄 + `CachingPromClient` 移除 + 路由删 502 分支

**Files:**
- Modify: `src/lib/metrics/metricsService.ts`（删 7 个看板 live 方法及其私有依赖）
- Delete: `src/lib/metrics/cachingProm.ts`、`tests/cachingProm.test.ts`
- Modify: `src/lib/config.ts`（删 `metricsCacheTtlSec`/`parseTtl`/`METRICS_CACHE_TTL_SEC`）、`tests/config.test.ts`（删对应用例）
- Modify: `src/lib/deps.ts`（删 CachingPromClient 装配；`metricsService` 直连 `prom`；依赖类型注释）
- Modify: `src/app/api/admin/overview/route.ts`、`src/app/api/admin/metrics/global/route.ts`、`src/app/api/admin/consumers/[id]/metrics/route.ts`（删 `PrometheusError` import 与 502 分支及头部注释中「live 回退」表述）
- Test: `tests/metricsService.test.ts`（删看板方法用例，保留 `globalSummary`/`aggregateBySystem`）、`tests/api.admin.test.ts`（删 502 用例）

**Interfaces:**
- Produces: `MetricsService` 仅剩 `globalSummary(window, atIso?)`（供 scheduler 影子校验 `LiveSummaryPort`）及导出的纯函数/类型 `aggregateBySystem`、`M_INPUT` 等、`UsageSummary`、`SystemUsageRow`、`ConsumersPort`、`SystemsPort`、`PromPort`、`buildGlobalExpr`（`globalSummary` 依赖）。`AppConfig` 不再有 `metricsCacheTtlSec`。
- Consumes: Task 3 已使 `usageQueryService` 不再引用 `MetricsService` 方法。

- [ ] **Step 1: 删改测试**

- `tests/metricsService.test.ts`：删除 `consumerSummary`/`consumerByModel`/`consumerTimeseries`/`globalByModel`/`globalTimeseries`/`overviewByBusinessSystem`/`overviewByBusinessSystemRequests` 用例；保留并确认 `globalSummary`（含 `atIso` 透传）与 `aggregateBySystem` 用例全绿。
- `tests/api.admin.test.ts`：删除「live 回退期 PrometheusError → 502」相关用例（若有 fake prom 注入故障的实现，一并移除该 helper）。
- `tests/config.test.ts`：删 `METRICS_CACHE_TTL_SEC` 用例。
- 删除 `tests/cachingProm.test.ts`。

- [ ] **Step 2: 跑测试确认失败/暴露引用**

Run: `npx vitest run tests/metricsService.test.ts tests/api.admin.test.ts tests/config.test.ts`
Expected: FAIL（引用已删成员）——同时 `npx tsc --noEmit` 列出 src 内所有残留引用，作为 Step 3 的清单。

- [ ] **Step 3: 实现删除**

- `metricsService.ts`：删 `consumerSummary`、`consumerByModel`、`consumerTimeseries`、`globalByModel`、`globalTimeseries`、`overviewByBusinessSystem`、`overviewByBusinessSystemRequests`、私有 `scalar`/`totalsByConsumer`/`rowsBySystem`，及仅被它们使用的 `buildConsumerExpr`/`escapeLabel`/`buildOverviewExpr`/`mergeByModel`/`mergeTimeseries`/`matrixToTsMap`/`monthBuckets`/`vectorPairs`/`STEP`/`STEP_MS`/`WINDOW`/`Granularity`（`normalizeWindow` 保留——`buildGlobalExpr`→`globalSummary` 仍用）。文件头注释改写为「仅影子校验供数」。**删前用 tsc 输出确认每个符号确无他处引用**（`usageQueryService` 已在 Task 3 解耦）。
- `config.ts`：删 `metricsCacheTtlSec` 字段、`parseTtl` 及调用；`.env.example` 删 `METRICS_CACHE_TTL_SEC` 行。
- `deps.ts`：删 `CachingPromClient` import 与 `cachingProm` 变量；`new MetricsService({ prom, consumers, systems })`；`AppDeps` 注释中「bootstrap 未 complete 时回退实时」表述删除。
- 三个路由：删 `PrometheusError` import、catch 中 502 分支；文件头注释的「未 complete 回退实时 → 502」表述改为「只读日汇总，异常一律 500」。

- [ ] **Step 4: 全量验证**

Run: `npx tsc --noEmit && npm test`
Expected: 全绿（`retentionProbe`/`usageRollupCollector`/`prometheusClient` 等测试不依赖被删代码）

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "refactor: MetricsService 收窄至影子校验口径，移除 CachingPromClient 与看板 live 路径 502 分支"
```

---

### Task 5: 前端 freshness 类型与提示文案

**Files:**
- Modify: `src/app/components/usage.ts:27-67`
- Test: `tests/usageFreshness.test.ts`

**Interfaces:**
- Consumes: Task 3 的后端 `Freshness.status` 取值集合（同形声明）。
- Produces: `Freshness.status: 'fresh' | 'stale' | 'backfilling' | 'blocked'`；`describeFreshness` 新文案（Task 5 后前端与后端取值一致）。

- [ ] **Step 1: 改写测试**（`tests/usageFreshness.test.ts`）

```ts
test('backfilling → 黄色警示，标注回填中/展示已归档数据', () => {
  const r = describeFreshness({ ...base, status: 'backfilling', dataThrough: '2026-10-20', expectedThrough: '2026-10-28' })
  expect(r.level).toBe('warn')
  expect(r.text).toContain('回填中')
  expect(r.text).toContain('2026-10-20')
})
test('backfilling 且 dataThrough=null → 文案含「暂无」不出现 undefined', () => { /* expect(r.text).toContain('暂无') */ })
test('blocked → 红色，标注受阻与已归档数据；lastError=null 不出现悬空「原因：」', () => {
  // 有 lastError → text 含 `原因：${lastError}`；lastError=null → text 不含 '原因：'
})
```

`fresh`/`stale` 现有用例保留（文案不变）。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/usageFreshness.test.ts`
Expected: FAIL（`backfilling` 未处理、blocked 文案仍写「展示实时数据」）

- [ ] **Step 3: 实现**

`usage.ts`：`Freshness.status` 联合类型改 `'fresh' | 'stale' | 'backfilling' | 'blocked'`（doc 注释同步：回填中/受阻均「展示已归档数据」）；`describeFreshness` switch：

- `blocked`：`level:'error'`，`text` = `历史日汇总回填受阻，当前展示已归档数据（截至 ${through}）。${f.lastError ? `原因：${f.lastError}` : ''}`.trim()
- `backfilling`：`level:'warn'`，`text` = `历史日汇总回填中，当前展示已归档数据（截至 ${f.dataThrough ?? '暂无'}，预期截至 ${f.expectedThrough}）。`

fail-safe default 分支保留。检查 `UsageChartsPanel.tsx`/`UsageCharts.tsx` 无对 `live-bootstrap` 的字面引用（grep 确认）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/usageFreshness.test.ts && npx tsc --noEmit`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/app/components/usage.ts tests/usageFreshness.test.ts
git commit -m "feat: 看板提示条适配 backfilling/blocked 读写分离语义"
```

---

### Task 6: 文档同步 + 全量门禁

**Files:**
- Modify: `README.md`（第 2 节部署前人工验证清单、第 3 节环境变量表）
- Modify: `AGENTS.md`（「用量统计（T+1 日汇总）」段落、「可选」env 列表、目录结构处 `metrics/` 描述）

**Interfaces:** Consumes: 前五个任务的最终行为。

- [ ] **Step 1: 更新 README**

- 环境变量表：新增 `PROM_TIMEOUT_MS`（可选，默认 30000，正整数 fail-fast）；删除 `METRICS_CACHE_TTL_SEC` 及其缓存描述。
- 第 2 节「部署前人工验证清单」：删除「未回填期看板实时查询」相关验证点，新增「看板仅读日汇总：回填期图表只显示已归档日期并提示 backfilling」「手工重建后单日失败不影响其余日（rollups 任务看板 succeeded/failed 逐日记数）」。

- [ ] **Step 2: 更新 AGENTS.md**

「用量统计（T+1 日汇总）」段落：删除「未 complete 回退实时」表述，改为「看板**只读日汇总**，回填期展示已归档部分数据（freshness=backfilling/blocked 如实标注）」；补一句「回填/重建采集为限并发逐日即时查询，失败隔离单日」。

- [ ] **Step 3: 全量门禁**

Run: `make ci`
Expected: typecheck + 全部测试 + build 全绿

- [ ] **Step 4: 提交**

```bash
git add README.md AGENTS.md
git commit -m "docs: 同步读写分离后的用量统计口径与环境变量说明"
```
