# 用量日汇总读写分离（看板只读本地 + 采集逐日化）— 设计文档

- 日期：2026-10-29
- 状态：设计已确认，待实施
- 范围：usageQueryService 读路径收敛 / MetricsService live 端口收窄 / collectRange 逐日化 / freshness 语义与 UI 文案 / 测试与文档同步

## 1. 背景与问题

生产事故：管理端总览与整体看板报 `overview failed: DOMException: The operation was aborted due to timeout`，手工重建 `succeeded=0 failed=15`。根因链路：

- `bootstrap_status ≠ complete` 时，看板 API（overview / metrics/global / systems metrics）**实时回退查询 Prometheus**（`increase(metric[30d])` 等），单查询 30s 出站超时（`PROM_TIMEOUT_MS`）→ 前端报错；
- 手工重建走 `collectRange` 的**大区间 `query_range`**（31 天块 × step=1d，每条序列算 32 次增量），单块任一查询超时 → 整块 15/31 天全部 `failed`，整批连坐；
- 系统内本已有轻量采集形态：`collectDay`（即时查询，单时刻求值，reconcile 每小时 cron 在用）从未成为回填/重建的实现路径。

## 2. 目标与非目标

目标：

1. **读写分离**：看板（总览、整体、单系统）永远只读 SQLite 日汇总，不因回填状态实时回退 Prometheus；回填期间展示**已成功归档的部分数据**（锚定 `data_through`，早于 `available_from` 不伪造零值的既有口径不变）；
2. **采集可靠性**：回填/重建的取数继续把计算压在 Prometheus 侧（increase/sum 不进应用），但改为**逐日即时查询**（方案 A），失败隔离到单日，杜绝整批连坐；
3. 影子校验保留（后台跑，超时只延迟 bootstrap 翻转，不影响看板）。

非目标：

- 不改 SQLite schema 与迁移（无新表新列）；
- 不改 bootstrap 状态机、影子校验判定、手工重建 API 契约、任务历史语义；
- 不引入 Prometheus recording rule（生产 Prometheus 随 Higress 交付、不可改，已确认）；
- 不做「今日实时」小看板（YAGNI）。

## 3. 关键决策记录

| 决策点 | 结论 | 理由 |
|---|---|---|
| 生产 Prometheus 可否加 recording rule | **否** | 随 Higress 网关交付、不归本系统管 |
| 回填期间看板展示 | **部分已归档数据** | 信息不丢失；repo 路径夹取逻辑天然支持 |
| 影子校验 | **保留，后台跑** | 保住「绝不静默切换读源」安全设计 |
| 采集形态 | **方案 A：逐日化** | 复用每小时 cron 已验证的轻查询；单查询负载降 ~30 倍；删复杂度而非加机制 |

## 4. 读路径重构（看板只读本地）

### 4.1 usageQueryService

- `view()` 删除 `bootstrap_status` 分支与 `liveView`/`liveFreshness`，一律 `repoView`；
- `byBusinessSystem()` 删除 live 回退分支（`live.overviewByBusinessSystem(Requests)` 委托移除），直接走 `byConsumer` → `aggregateBySystem`；
- `data_through=null`（一天未采到）时维持现有空响应 + 状态条如实说明；
- `Freshness.status` 取值集合：`'fresh' | 'stale' | 'backfilling' | 'blocked'`。
  - `backfilling`：`bootstrap_status ∈ {pending, running}`；
  - `blocked`：`bootstrap_status = blocked`（附 `last_error`）；
  - `fresh`/`stale` 判定不变（`data_through` 是否追上 tz 昨日）。

### 4.2 MetricsService live 端口收窄

- **保留**：`globalSummary(window, atIso?)`——影子校验 `LiveSummaryPort` 唯一依赖；
- **删除**：`overviewByBusinessSystem`、`overviewByBusinessSystemRequests`、`globalByModel`、`globalTimeseries`、`consumerSummary`、`consumerByModel`、`consumerTimeseries` 及配套 `buildOverviewExpr` 等仅服务看板 live 路径的代码；
- `CachingPromClient` 随主要消费者消失而**整体移除**（含 `deps.ts` 装配与 `cachingProm` 注入），影子校验直连裸 `PrometheusClient`。

### 4.3 API 路由

- `/api/admin/overview`、`/api/admin/metrics/global`、`/api/admin/systems/[id]/metrics`：删除 `PrometheusError → 502` 分支（不可再触达），保留 400/500；响应 JSON 结构不变，仅 `freshness.status` 取值集合更新（前后端同仓同步改，无兼容窗口）。

## 5. 写路径逐日化（方案 A）

### 5.1 collectRange 重写

- 保留前置：`earliestRecoverableDate()` 之前的日期标 `source_unavailable`（不查询、不删已有事实）；
- 其余日期改为**限并发逐日 `collectDay`**（并发度 2；每日本身仍是 5 指标即时查询 `Promise.all`，形态与 reconcile cron 完全一致）；
- `onProgress(done, total)` 语义保留（每完成一天 +1，`total` 含 source_unavailable 日）；
- 失败粒度单日：某日查询失败仅该日记 `failed`，不阻断其余日期；返回值 `{succeeded, failed, unavailable}` 计数口径不变；
- 删除 `BLOCK_DAYS=31` 与 `query_range` 采集实现（`buildRollupExpr` 不变，继续表达「计算在 Prometheus」）；`PrometheusClient.queryRange` 方法保留（仅测试/未来使用）。

### 5.2 超时配置化

- `PROM_TIMEOUT_MS` 由常量改为 env（`.env.example` 同步），默认 `30000`，fail-fast 校验正整数（沿用 `config.ts` 风格）；
- 即时查询本身很轻（reconcile 每小时在跑），配置化仅为慢环境留调节口，不改默认行为。

### 5.3 不动的部分

- `collectDay` 本体、影子校验（`runBootstrap`/`runManualRebuild` 末尾的双口径对比与 blocked 禁切）、调度器互斥锁/进度落库/任务历史埋点、reconcile/scheduled/retry cron 路径（本就逐日）。

## 6. UI 提示语义（describeFreshness）

| status | level | 文案 |
|---|---|---|
| `fresh` | none | 不变：「数据截至 X（已归档，读日汇总）…」 |
| `stale` | warn | 不变：「数据截至 X，落后于预期 Y（采集延迟，展示已归档事实）…」 |
| `backfilling` | warn | 「历史日汇总回填中，当前展示已归档数据（截至 {dataThrough ?? '暂无'}，预期截至 {expectedThrough}）。」 |
| `blocked` | error | 「历史日汇总回填受阻，当前展示已归档数据（截至 …）。原因：{lastError}」 |

- `backfilling` 且 `dataThrough=null`：空 summary/空图表 + 提示条如实说明，不伪造零值；
- 未知 status 的 fail-safe 分支保留；
- `/admin/rollups` 任务看板与「统计数据状态」卡不受影响（本就不走 live）。

## 7. 测试与文档

测试（同步增补/改写，遵循 AGENTS.md 约定）：

- `usageQueryService.test.ts`：删 live 委托用例；新增「非 complete → 部分归档数据 + `backfilling`」「`dataThrough=null` → 空集不伪造」；
- `usageRollupCollector.test.ts`：`collectRange` 断言从 `queryRange` 改为逐日 `query`；新增「单日失败只影响该日、其余日成功」；`source_unavailable` 用例保留；
- `usageRollupScheduler.test.ts`：整块失败断言改单日粒度；影子校验用例不动；
- `metricsService.test.ts`：删看板 live 方法用例，保留 `globalSummary`；
- `api.admin.test.ts`：删 502 分支用例；`freshness` 断言 `live-bootstrap` → `backfilling`；
- `cachingProm.test.ts`：随实现移除而删除；`config.test.ts` 增 `PROM_TIMEOUT_MS` 校验用例。

文档：

- README 第 2 节「部署前人工验证清单」：新增 `PROM_TIMEOUT_MS` 说明与「看板只读日汇总、回填期展示部分数据」验证点；
- AGENTS.md「用量统计（T+1 日汇总）」段落：删除「未 complete 回退实时」表述，改为「看板只读日汇总，回填期展示已归档部分数据」。

## 8. 风险与缓解

- **逐日请求数放大**（N 天 × 5）：即时查询毫秒~秒级，且并发度仅 2；极端 366 天重建 = 1830 个轻请求，串行块间推进，可接受；
- **回填期看板只有部分历史**：提示条如实标注「截至 X/预期截至 Y」，口径透明；
- **影子校验仍可能超时**：属后台一次性动作，失败按「无法判定」不切换读源、可重试，看板不受影响（既有语义）。
