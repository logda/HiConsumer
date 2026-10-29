# 重建任务历史看板（usage_rollup_jobs）— 设计文档

- 日期：2026-10-29
- 状态：设计已确认，待实施
- 范围：任务历史持久化与 v3→v4 迁移 / 调度器埋点 / 管理端查询 API / `/admin/rollups` 看板 / 重建表单精简（已实施）

## 1. 背景与目标

现状缺口：

- 单行状态表 `usage_rollup_state` 只保留「当前/最近一次」任务；任务结束后仅存 job_from/job_to 等痕迹，**历史任务无任何持久化载体**；
- 逐日台账 `usage_rollup_runs` 有数据但无界面，且无法回答「哪一次任务重建的、当次结果如何」；
- 管理端「统计数据状态」卡只能看到当前任务与失败日汇总。

目标：

- 每次采集任务（手工重建/首次回填/每日结算/缺口重试）一条记录：起止时间、触发者、区间、总天数、成功/失败/过期日数、终态、错误、**当次异常日快照**；
- 独立管理页 `/admin/rollups`：过滤、分页、展开明细；进行中任务可见；
- 重建表单精简为仅「近 N 天」（预设 5/15/30 + 自定义）。

非目标：

- 不做 jobs 表清理/保留策略（全量保留，估算 <1k 行/年）；
- 不在 jobs 行写逐日进度（进度百分比仍读单行状态表，避免写放大）；
- 任务终态不耦合影子校验结果（校验归属仍为状态卡 `bootstrap_status` / `validation_detail`）。

## 2. 既有行为变更（已实施，存档）

「统计数据状态」卡重建表单仅保留「近 N 天」模式：预设 **近 5 天 / 近 15 天 / 近 30 天** + 自定义天数输入（1~366 整数），按 status 接口带回的 `rebuild_to` 锚点（tz 下昨日）换算 from/to 后 POST 重建接口；「指定区间」模式与日期选择器已剔除。服务端契约（`{from,to}` + `triggerRebuild` 单一校验口径）不变。

## 3. 数据模型与迁移

### 3.1 新表

```sql
CREATE TABLE IF NOT EXISTS usage_rollup_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type    TEXT NOT NULL CHECK (job_type IN ('bootstrap','scheduled','retry','manual')),
  actor       TEXT NOT NULL,              -- manual=管理员用户名（守卫 sub）；自动任务='system'
  from_date   TEXT NOT NULL,              -- YYYY-MM-DD（tz 自然日）
  to_date     TEXT NOT NULL,
  total_days  INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  succeeded   INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  unavailable INTEGER NOT NULL DEFAULT 0,
  error       TEXT,                       -- 终态错误文案（异常/部分失败摘要）
  detail      TEXT,                       -- JSON 快照：{failedDates[≤10], failedTotal, unavailableDates[≤10], unavailableTotal}
  started_at  TEXT NOT NULL,              -- UTC ISO
  finished_at TEXT,                       -- UTC ISO；running 时为 NULL
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rollup_jobs_started ON usage_rollup_jobs(started_at DESC);
```

终态语义（纯采集层）：

- `running`：进行中；
- `success`：结束且 failed==0 且 unavailable==0；
- `partial`：结束且有成功但 failed>0 或 unavailable>0（含异常抛出但 succeeded>0）；
- `failed`：结束且 succeeded==0（全日失败或立即抛错）。

detail 为**当次任务快照**：结束后由调度器读台账 `[from,to]` 内 status=failed / source_unavailable 的日期生成，各截断 ≤10 条并附总数；不被后续重建改写。

### 3.2 迁移 v3→v4

- 仅加表迁移（同 v2→v3 模式）：`user_version=3` → 执行上述 CREATE + 索引并写 4；`REQUIRED_SCHEMA_VERSION=4`；
- v1/v2 旧库沿现有链路逐级自动升级至 v4，数据保留；v0 或 >4 → fail-fast 报「schema 版本不兼容」（语义不变）；
- 保留策略：全量保留，不清理。

### 3.3 仓储

新文件 `src/lib/db/rollupJobs.repo.ts`：

- `insertRunning({jobType, actor, from, to, totalDays, startedAt}): number`（返回行 id）；
- `finalize(id, {status, succeeded, failed, unavailable, error, detail, finishedAt, updatedAt})`；
- `listJobs({type?, status?, limit, offset}): RollupJobRow[]`（`started_at DESC, id DESC`）；
- `countJobs({type?, status?}): number`；
- `markOrphansFailed(error, finishedAt)`：启动时孤儿 running 行处理。

## 4. 写入侧（调度器埋点）

### 4.1 任务类型映射与噪声控制

- 每日 02:10 结算（含近 7 闭合日重算）→ `scheduled`；每小时缺口重试 → `retry`；首次回填 → `bootstrap`；手工重建 → `manual`；
- **空转不落行**：retry/scheduled 目标日集合为空且无异常；bootstrap `actualDays==0`；
- inFlight 锁不变 → 全表同时最多 1 行 running。

### 4.2 写入时机与终态

- 任务开始插 running 行（started_at=now）；结束按采集结果 finalize：计数来自 collectRange 返回值/逐日循环计数；detail 快照读台账生成；
- 计数口径：scheduled/retry 的逐日采集无「过期」概念，unavailable 恒为 0；unavailable 仅由 bootstrap/manual 的 collectRange 产生；
- 异常抛出：succeeded==0 → `failed`，否则 `partial`；error=异常文案；已成功成果保留；
- jobs 行写入全部包在 try/catch：写失败仅 `console.error`，绝不影响采集任务与单行状态表（与 cron 回调同隔离级别）。

### 4.3 actor 传递

- `triggerRebuild(from, to, actor)` 增参；rebuild 路由传 admin 守卫返回的用户名（`g.admin`）；
- 自动任务 actor=`'system'`。

### 4.4 孤儿 running 行

- `scheduler.start()` 内调用 `markOrphansFailed('进程重启中断（自动标记）', now)`；
- 与台账断点续跑机制独立，互不影响。

### 4.5 装配

- `SchedulerDeps` 增 `jobs: RollupJobsRepo`；deps.ts 装配 `jobs` 并在 Deps 暴露 `rollupJobs`（供 API 路由读取）。

## 5. 读取侧 API

`GET /api/admin/metrics/rollups/jobs?type=&status=&page=&pageSize=`（admin 守卫、`force-dynamic`）：

- `type` ∈ {bootstrap,scheduled,retry,manual}，缺省=全部；`status` ∈ {running,success,partial,failed}，缺省=全部；非法值 → 400；
- `page` ≥1 默认 1；`pageSize` 默认 20、夹取 [1,100]；非法 → 400；
- 响应 `{items, total, page, pageSize}`；items 为 RollupJobRow 数组（detail 保持 JSON 字符串，前端解析）；
- 不新增写接口（写入只来自调度器埋点）。

## 6. 看板 UI

- 新页面 `/admin/rollups`（客户端组件 `RollupJobsBoard`），管理端导航加「重建记录」入口；
- 页面结构（自上而下）：
  1. **进行中横幅**：`current_job_type != null` 时显示「正在执行：{类型} {done}/{total} 日（{pct}%）（{from} ~ {to}）」，5s 轮询（与状态卡同机制，无任务即停）；
  2. **过滤行**：类型 chips（全部/手工重建/首次回填/每日结算/缺口重试）+ 状态下拉（全部/进行中/成功/部分成功/失败）；过滤变更重置到第 1 页；
  3. **记录表**：开始时间(UTC) / 类型 / 触发者 / 区间 / 天数 / 成功·失败·过期 / 耗时 / 状态徽章；**行点击展开** → 错误文案、失败日清单、过期日清单（含「…等 N 日」截断说明）、结束时间；耗时=finished_at−started_at 前端计算，running 行显示「进行中」；
  4. **分页**：上一页/下一页 + 「第 x / y 页・共 N 条」；
- 「统计数据状态」卡加跳转链接「查看完整记录 →」；
- 复用 `fmtTime`（显式 UTC 标注）、badge 类族、adminApi + 401 跳登录逻辑；
- 中文标签：manual=手工重建、bootstrap=首次回填、scheduled=每日结算、retry=缺口重试；running=进行中、success=成功、partial=部分成功、failed=失败。

## 7. 错误处理与边界

- 401/400 映射与现有管理端 API 口径一致（fail-fast，不静默兜底）；
- 孤儿 running、异常终态、detail 截断见 §3/§4；
- 时间口径：started_at/finished_at/updated_at 均 UTC ISO（`deps.now()`）；
- 迁移边界见 §3.2；
- jobs 表写入失败不回滚采集成果（隔离见 §4.2）。

## 8. 测试策略

- `tests/db.test.ts`：新增 v3→v4 迁移用例（构造 v3 旧库+既有数据 → openDb 后 jobs 表与索引存在、user_version=4、旧数据保留），沿用现有迁移测试手法；
- `tests/rollupJobs.repo.test.ts`（新）：insertRunning / finalize / listJobs 过滤与排序 / 分页 / countJobs / markOrphansFailed；
- `tests/usageRollupScheduler.test.ts`：manual 重建写 running→终态且 actor 传递；scheduled 有目标落行/空目标不落；retry 空转不落；collector 抛错且 succeeded==0 → failed 行；failed>0 → partial；启动时孤儿 running 被自动标记；bootstrap 落行；
- `tests/api.admin.test.ts`：jobs 接口 401 / 200 形状 / type 过滤 / 非法参数 400 / pageSize 夹取 / 翻页；
- UI 无组件测试基础设施（现状如此）：typecheck + 浏览器手工验证（沿用本轮验证流程）；
- 全量门禁：`make ci`（typecheck + test + build）。

## 9. 文档同步

- README：API 清单新增 jobs 接口；schema 版本段更新为 v4（含 v3→v4 迁移说明）；
- AGENTS.md：schema 守卫段更新 `REQUIRED_SCHEMA_VERSION=4`；目录结构补 `/admin/rollups` 页面与 `rollupJobs.repo.ts`。
