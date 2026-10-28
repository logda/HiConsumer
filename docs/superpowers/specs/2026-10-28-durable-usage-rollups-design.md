# 持久化用量日汇总 — 设计文档

- 日期：2026-10-28
- 状态：设计已确认，待实施
- 范围：Prometheus 用量采集 / SQLite 日汇总 / 自动与手工重建 / 看板查询 / 数据新鲜度 / 迁移与测试

## 1. 背景

当前数据看板直接对 Prometheus 原始 counter 执行 `increase(...[window])`。整体或单系统图表一次加载会触发多条即时与区间查询，自然月视图还会重复请求 summary 和按模型数据。窗口越长、序列越多，Prometheus 扫描与聚合成本越高，因此生产环境长周期查询会变慢甚至接近 30 秒出站超时。

当前方案还有三个长期问题：

- 历史受上游 retention 约束；目前 Higress 指标只保留约 45 天，无法形成永久统计历史。
- 缓存只能减少短时间重复查询，不能消除首次长周期扫描，也不能保证历史留存。
- 看板读取与上游健康强耦合；Prometheus 短暂故障会直接导致看板 502。

## 2. 目标

- 将 Prometheus 从“看板实时查询库”降为“原始统计采集源”。
- 将 SQLite 日汇总作为历史统计查询源，数据永久保留。
- 统计采用 T+1：只展示截至昨日的完整自然日数据，不保留今日实时拼接。
- 看板查询耗时不再随 Prometheus 原始采样量和 retention 增长。
- 保留当前统计维度：日期、消费者/业务系统、模型，以及 Token、请求数、服务时延、首 Token 时延。
- 首次上线自动回填，并支持配置回填天数。
- 支持管理员手工触发指定日期范围重建。
- 兼容上游当前 45 天及未来变化的 retention，不在业务逻辑中硬编码。
- 上游故障、应用重启、任务重复执行后均可自动收敛，不产生重复或半日数据。

## 3. 非目标

- 不引入 TimescaleDB、ClickHouse、Thanos、Mimir、Flink 等新基础设施。
- 不新增 `ai_route` 或动态标签维度。
- 不保留小时趋势；看板最小粒度改为天。
- 不恢复上游已经删除且本地从未归档的历史。
- 不改变权限、申请、消费者和模型目录的领域语义。
- 不支持多副本调度；继续遵守当前单副本硬约束。

## 4. 方案选择

选定“SQLite 日汇总事实表 + 后台物化任务”。

### 4.1 选定方案

每天从 Prometheus 读取已闭合自然日，按 `(usage_date, ai_consumer, ai_model)` 聚合五项累计指标，幂等写入 SQLite。看板之后只查询 SQLite。

优势：

- 复用现有单副本、SQLite、WAL、node-cron、备份和离线交付体系。
- 历史查询与 Prometheus 原始数据量、查询延迟和 retention 解耦。
- 日汇总是稀疏数据，适合当前中小规模。
- 无新增外部服务，运维边界清晰。

### 4.2 否决方案

- Prometheus recording rules：查询会变快，但历史仍受 retention 限制；永久保存仍需外部长存储。
- 独立分析数据库：扩展性更强，但当前规模下部署、备份和故障恢复成本过高。
- 仅扩大缓存：无法解决首次查询、永久历史和上游故障问题。

## 5. 总体架构

系统拆为相互独立的采集链路与读取链路。

### 5.1 采集链路

`UsageRollupScheduler → UsageRollupCollector → PrometheusClient → DailyUsageRepo → SQLite`

- `UsageRollupScheduler`：调度、缺口发现、防重入、自动追赶和手工任务协调。
- `UsageRollupCollector`：构造 PromQL、读取一个或一段闭合日期、合并五项指标。
- `DailyUsageRepo`：事务替换日事实、运行台账、状态与聚合查询。

### 5.2 读取链路

`Browser → API Route → MetricsService → DailyUsageRepo → SQLite`

- API Route 继续只负责鉴权、参数校验、调用 service 和响应。
- `MetricsService` 负责统计窗口、聚合口径和业务系统映射。
- 看板读取不再访问 Prometheus。

### 5.3 事实源边界

- 权限和有效期事实源仍是现有业务表。
- 历史用量事实源是 SQLite 日汇总。
- Prometheus 是可重放范围有限的上游采集源，不再是看板查询源。

## 6. 数据模型

Schema 从 v2 非破坏性升级至 v3；全新库的 `schema.sql` 直接包含新表，既有 v2 库通过白名单建表迁移。

### 6.1 `daily_usage_rollups`

```sql
CREATE TABLE daily_usage_rollups (
  usage_date             TEXT NOT NULL,
  consumer_name          TEXT NOT NULL,
  model                   TEXT NOT NULL,
  input_tokens           REAL NOT NULL,
  output_tokens          REAL NOT NULL,
  request_count          REAL NOT NULL,
  service_duration_ms    REAL NOT NULL,
  first_token_duration_ms REAL NOT NULL,
  collected_at           TEXT NOT NULL,
  PRIMARY KEY (usage_date, consumer_name, model)
);

CREATE INDEX idx_usage_rollups_consumer_date
  ON daily_usage_rollups(consumer_name, usage_date);
CREATE INDEX idx_usage_rollups_model_date
  ON daily_usage_rollups(model, usage_date);
```

设计规则：

- `usage_date` 是 `TIMEZONE` 下的 `YYYY-MM-DD` 自然日。
- 只写入存在用量的 consumer/model 组合，保持稀疏。
- 数值采用 `REAL`，保留 Prometheus `increase()` 的外推结果。
- 不存平均值；平均服务时延和首 Token 时延在查询时以累计时延除以累计请求数计算。
- 不对 `consumer_name` 和 `model` 建外键，以容纳未建档消费者和上游未知模型。
- 业务系统归属在查询时通过当前 `consumer_name → system_id` 映射解析；后补建档后历史自动归属，系统更名不改变统计主体。

### 6.2 `usage_rollup_runs`

```sql
CREATE TABLE usage_rollup_runs (
  usage_date      TEXT PRIMARY KEY,
  status          TEXT NOT NULL,
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  row_count       INTEGER,
  started_at      TEXT,
  completed_at    TEXT,
  last_error      TEXT,
  source_mode     TEXT,
  updated_at      TEXT NOT NULL
);
```

`status` 仅允许以下四种值：

- `running`：正在采集。
- `success`：采集成功，含合法零数据日。
- `failed`：本次采集失败，可重试。
- `source_unavailable`：日期超出当前上游可恢复范围。

运行台账用于区分“合法零数据”“尚未采集”和“源数据已过期”。

### 6.3 `usage_rollup_state`

固定使用单行状态表，`id` 恒为 1：

```sql
CREATE TABLE usage_rollup_state (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  bootstrap_status         TEXT NOT NULL CHECK (bootstrap_status IN ('pending','running','blocked','complete')),
  configured_backfill_days TEXT NOT NULL,
  source_retention_days    INTEGER,
  source_retention_mode    TEXT CHECK (source_retention_mode IN ('detected','configured')),
  actual_backfill_days     INTEGER,
  available_from           TEXT,
  data_through             TEXT,
  current_job_type         TEXT CHECK (current_job_type IN ('bootstrap','scheduled','retry','reconcile','manual')),
  job_from                 TEXT,
  job_to                   TEXT,
  job_total_days           INTEGER,
  job_completed_days       INTEGER,
  last_success_at          TEXT,
  last_error               TEXT,
  validation_detail        TEXT,
  updated_at               TEXT NOT NULL
);
```

`current_job_type` 及任务范围、进度在无任务时为 `NULL`；`validation_detail` 保存不含敏感信息的 JSON 校验摘要。

## 7. 采集口径

### 7.1 指标

继续使用现有五个 counter：

- `route_upstream_model_consumer_metric_input_token`
- `route_upstream_model_consumer_metric_output_token`
- `route_upstream_model_consumer_metric_llm_duration_count`
- `route_upstream_model_consumer_metric_llm_service_duration`
- `route_upstream_model_consumer_metric_llm_first_token_duration`

### 7.2 PromQL

每项指标按以下口径查询：

```promql
sum by (ai_consumer, ai_model) (increase(<metric>[1d]))
```

- 查询评估时刻对齐 `TIMEZONE` 下次日零点，覆盖前一完整自然日。
- 初次回填按 31 天分块，每块对五项指标分别执行 `query_range`，`step=1d`。
- 五项指标在块内并行，块间串行，避免对上游形成突发压力。
- 当前部署时区为 `Asia/Shanghai`，无夏令时。若未来改用存在 DST 的时区，必须通过手工重建重新生成受影响日期。

### 7.3 合并规则

- 以 `(usage_date, consumer_name, model)` 合并五项结果；缺失或空白的 `ai_consumer`、`ai_model` 统一规范化为 `未知`。
- 某个组合缺少单项指标时，该项记 0；整项查询失败则整块失败。
- 只有全部五项查询成功后才允许进入写事务。

### 7.4 幂等替换

对每个日期执行一个 SQLite 事务：

1. 删除该日期旧事实。
2. 批量插入完整新事实。
3. 将运行台账标记为 `success` 并写入行数。

Prometheus 查询发生在事务外。查询失败不会持有写锁；事务失败会整体回滚，不留下半日数据。

## 8. 上游 retention 兼容

### 8.1 保留期来源

保留期不写死在代码中，按以下优先级确定：

1. Prometheus 支持时，从 runtime metadata 自动读取当前 retention。
2. 无法探测时，使用 `METRICS_SOURCE_RETENTION_DAYS`。
3. 当前生产部署将该配置设为 `45`。

状态页必须显示来源是“自动探测”还是“配置值”，以及当前可恢复最早日期。

### 8.2 回填范围配置

新增：

```text
USAGE_ROLLUP_BACKFILL_DAYS=auto|N
```

- `auto`：回填上游当前全部可恢复历史，推荐作为默认值。
- `N`：只回填最近 N 个闭合日。
- 实际回填天数为配置目标与上游可恢复天数的较小值。
- 修改配置扩大目标范围后，后台自动发现并补齐新缺口。
- 缩小配置或上游 retention 时，不删除 SQLite 已归档历史。

### 8.3 retention 变化

- 45 天扩大到 90 天：任务重新计算边界，自动补录新增可恢复日期。
- retention 缩短：保留本地旧事实；不再反复请求已过期缺口。
- 先前标记 `source_unavailable` 的日期重新进入新可恢复边界时，允许再次尝试。

### 8.4 无法恢复的边界

上线前已超过上游 retention 的历史，以及应用连续停机超过 retention 后从未归档的数据，源头已不存在，无法恢复。系统必须明确展示该缺口，不伪造零值。

## 9. 自动调度

### 9.1 日常结算

- 每天 `TIMEZONE` 下 02:10 采集昨日。
- 成功后重算最近 7 个闭合日，以修正迟到采样和短暂抓取抖动。
- 后台按小时检查失败或缺失日期并重试。

### 9.2 启动追赶

- `instrumentation.register()` 启动同步器，但不阻塞应用就绪。
- 应用启动后立即检查配置目标范围内的缺失日期并继续回填。
- dev 热重载沿用 `globalThis` started guard。
- 所有入口共享 `inFlight` 锁；自动任务、启动追赶与手工重建不会并发执行。

### 9.3 断点续跑

- 首次回填按 31 天块推进。
- 每个成功日期立即落台账；失败后下一轮从缺口继续。
- 不依赖进程内队列保存进度，重启后从 SQLite 台账恢复。

## 10. 手工重建

### 10.1 管理接口

新增受管理员鉴权保护的接口：

```text
POST /api/admin/metrics/rollups/rebuild
GET  /api/admin/metrics/rollups/status
```

POST 请求包含起止日期，单次最长 366 天。

### 10.2 执行方式

- 接口只创建后台任务并立即返回任务状态，不保持长 HTTP 请求。
- 与自动任务共用 collector、repo 和锁。
- 已有任务运行时，重复提交返回 409 和当前任务信息。
- 日期参数按 `TIMEZONE` 校验，结束日期不得晚于昨日。

### 10.3 超出 retention

- 重建前计算可恢复范围。
- 对范围内日期执行重建；范围外日期报告 `source_unavailable`。
- 响应和状态页分别展示已重建、失败和上游已过期的日期数量。
- 上游无数据或超范围时不得删除已有 SQLite 事实。

### 10.4 管理页面

数据看板增加“统计数据状态”管理卡：

- 数据截至日期、可用历史起点。
- 来源 retention、探测方式、配置回填范围和实际范围。
- 当前任务、进度、最后成功和最后错误。
- 起止日期输入与“开始重建”操作。

## 11. 查询口径与 API

### 11.1 T+1 窗口

所有查询使用同一 `data_through`：

- `window=day`：最近 1 个已闭合日。
- `window=week`：最近 7 个已闭合日。
- `window=month`：最近 30 个已闭合日。

### 11.2 趋势

- `day`：最近 30 个闭合日。
- `week`：最近 12 个七日桶。
- `month`：最近 12 个自然月。
- 删除 `hour` 粒度及对应两日范围。

### 11.3 响应

全局和单系统用量 API 一次返回：

```ts
{
  summary,
  byModel,
  timeseries,
  monthSeries,
  freshness: {
    status,
    dataThrough,
    expectedThrough,
    availableFrom,
    lastSuccessAt,
    bootstrapProgress?,
    lastError?
  }
}
```

- 主要字段保持兼容，移除前端第二次自然月请求。
- 客户端不再传 `start/end`；服务端统一计算日期边界。
- 总览 API 的按业务系统 Token/请求数也改读日汇总。
- `expiringSoon` 继续读权限数据库，与统计链路无关。

### 11.4 降级行为

- 采集失败时继续返回最近成功事实，HTTP 200，并令 `freshness.status=stale`。
- 页面显示“数据截至 YYYY-MM-DD”，不把上游故障升级为整页 502。
- SQLite 自身查询失败仍返回 500；不回退到 Prometheus 慢查询。

## 12. 首次迁移与自动切换

### 12.1 双阶段上线

1. v2→v3 建表后，后台按配置回填历史。
2. 回填期间看板暂时沿用现有 Prometheus 查询，响应标记 `mode=live-bootstrap`。
3. 配置要求的实际日期范围全部完成并通过影子校验后，原子标记 `bootstrap_complete`。
4. 后续查询只读 SQLite，不再运行实时长周期 PromQL。

### 12.2 影子校验

- 对相同窗口比较 SQLite 汇总与旧 PromQL 的 Token、请求数和时延结果。
- 允许 `increase()` 分段边界外推造成偏差。每项指标满足“绝对差不超过 1，或相对差不超过 1%”即通过；阈值作为集中常量定义并记录实际偏差。
- 任一指标同时超过绝对和相对容差时，将 bootstrap 标记为 `blocked`，禁止自动切换，并在管理卡展示原因。
- 管理员修复或重建后重新校验。

### 12.3 初始历史展示

当前上游约 45 天 retention，因此首次最多恢复约 45 天。最近 12 个月视图只展示实际可用区间，之后每日自然积累，不补伪造零值。

## 13. 配置

新增可选环境变量：

```text
USAGE_ROLLUP_BACKFILL_DAYS=auto
METRICS_SOURCE_RETENTION_DAYS=45
```

规则：

- `USAGE_ROLLUP_BACKFILL_DAYS` 接受 `auto` 或正整数，非法值启动 fail-fast。
- `METRICS_SOURCE_RETENTION_DAYS` 接受正整数，仅在自动探测不可用时使用。
- `.env.example`、K8s ConfigMap、本地 compose 与 README 同步说明。
- 不新增敏感配置。

## 14. 错误处理与可观测性

- 日志统一使用 `[usage-rollup]` 前缀。
- 查询、合并、事务、保留期探测和影子校验错误分层记录。
- 运行台账不保存凭据或完整 PromQL，只保存可诊断错误摘要。
- 看板状态卡展示最后错误，但不泄露上游 URL、账号或内部响应体。
- 现有 SQLite 备份自动覆盖统计历史。

## 15. 测试计划

### 15.1 数据库与仓储

- v2→v3 非破坏性迁移和全新建库。
- 日事实插入、事务替换、失败回滚和稀疏数据。
- 合法零数据日与 `source_unavailable` 的区别。
- consumer、model、日期范围及业务系统聚合。
- 百万级稀疏事实数据下的索引查询。

### 15.2 Collector

- 五项 PromQL 的标签与日期边界。
- 分块 `query_range` 合并。
- counter reset、缺单项序列、整项失败和非数字值。
- 45 天、90 天及无法探测 retention 的行为。
- 超 retention 重建不删除已有事实。

### 15.3 Scheduler

- 启动追赶、日常结算、近 7 日重算和小时重试。
- 防重入、断点续跑、应用重启和任务冲突。
- 扩大/缩小 retention 与回填配置变更。

### 15.4 Service 与 API

- T+1 的 1/7/30 日窗口。
- 日、周、月趋势和自然月聚合。
- 全局、单系统、按模型、按业务系统结果。
- 平均时延用累计值重算。
- `fresh/stale/bootstrap` 响应。
- 重建鉴权、日期上限、366 天限制、409 冲突和后台进度。

### 15.5 前端

- 移除小时粒度。
- 图表只发一次用量请求。
- 回填、陈旧、可用范围和重建状态展示。
- 重建表单校验与冲突提示。

### 15.6 质量门禁

- `npx tsc --noEmit`
- `npm test`
- `npm run build`
- 稀疏百万级事实下常用看板 API 本地响应低于 1 秒。

## 16. 实施影响面

预计新增：

- `src/lib/db/dailyUsage.repo.ts`
- `src/lib/metrics/usageRollupCollector.ts`
- `src/lib/metrics/usageRollupScheduler.ts`
- `src/lib/services/usageQueryService.ts`
- `src/app/api/admin/metrics/rollups/status/route.ts`
- `src/app/api/admin/metrics/rollups/rebuild/route.ts`
- 对应测试文件

预计修改：

- `src/lib/db/schema.sql`
- `src/lib/db/index.ts`
- `src/lib/config.ts`
- `src/lib/deps.ts`
- `src/instrumentation.ts`
- `src/lib/metrics/metricsService.ts`
- 全局、消费者和 overview API
- `GlobalUsagePanel`、`SystemUsagePanel`、`UsageChartsPanel` 与数据看板页
- `.env.example`、部署配置和 README
- 现有 metrics、API、instrumentation、构建测试

具体文件拆分由实施计划确定，但必须保持 API 薄层、SQL 集中于 repo、Prometheus 调用集中于 metrics client/collector。

## 17. 验收标准

- Bootstrap 完成后，任何看板读取均不调用 Prometheus。
- 1/7/30 日概要、按模型、趋势和业务系统结果使用同一 `data_through`。
- 长周期查询在百万级稀疏事实数据下低于 1 秒。
- 上游不可用时仍展示已归档历史并标记 stale。
- 自动任务和手工重建均可幂等重复执行，不产生重复或半日数据。
- retention 从 45 天扩大或缩短时无需改代码或表结构。
- 回填天数支持 `auto` 与指定正整数。
- 管理员可手工发起最长 366 天重建并查看后台进度。
- 超出上游 retention 的重建不删除已有历史，不伪造零数据。
- SQLite 备份可完整恢复永久统计历史。
- 全量类型检查、测试和生产构建通过。
