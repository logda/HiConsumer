# 看板窗口自定义 + 趋势跟随窗口 + 趋势 CSV 导出 — 设计文档

- 日期：2026-11-03
- 状态：设计已确认，待实施
- 范围：usageQueryService 趋势窗口化 / 看板窗口选择器扩展 / UsageChartsPanel 导出按钮 + 纯前端 CSV / 测试与 README 同步

## 1. 背景与问题

用户希望查看「近六个月」的数据趋势并导出数据表格，当前看板存在两层缺口：

- **窗口选择器只有 近1/7/30天 预设**（dashboard 与 systems 详情页），后端 `windowDays` 虽已接受任意 `Nd`（≤366），但 UI 无入口；
- **趋势序列长度与窗口解耦**：`buildTrend` 按粒度写死固定规格（day=最近 30 闭合日、week=最近 12 个七日桶、month=最近 12 自然月，spec §11.2），`window` 只影响 `summary`/`byModel`。窗口一旦超过 30 天，概览卡与趋势图口径脱节；「近 6 个月趋势」在 day 粒度下根本不可见。

导出需求（「整体、单系统、任意窗口周期、任意趋势粒度」）若直接搭在现有查询上，导出的趋势表与概览口径对不上。

## 2. 目标与非目标

目标：

1. **趋势序列跟随窗口**：概览合计、按模型分布、趋势序列、导出表格四者使用同一段窗口，口径自洽；
2. **窗口可自定义**：预设 + 任意天数 N（1–366），锚定数据截止日（`data_through`）往前推 N 天；
3. **导出 CSV**：整体与单系统看板均可按当前窗口 + 粒度导出趋势序列，纯前端生成、零新依赖。

非目标：

- 不支持任意起止日期区间（窗口始终锚定 `data_through`，已确认选方案 A 形态）；
- 不改 SQLite schema、API 契约（`window`/`granularity` 参数语义不变，仅取值范围放开）；
- 不做窗口与粒度强制联动（day × 365d = 365 个点由用户自担，CSV 导出恰好受益）；
- `monthSeries`（固定最近 12 自然月「自然月视图」图）保持不变，作为长程参考视图；
- 导出不含概要、按模型分布、按业务系统表（已确认仅趋势序列）。

## 3. 关键决策记录

| 决策点 | 结论 | 理由 |
|---|---|---|
| 趋势序列长度 | **跟随窗口**（方案 A） | 概览/分布/趋势/导出同窗口同口径，语义自洽 |
| 窗口交互 | 预设 + 自定义天数 Nd（1–366） | 服务端 `windowDays` 现有口径直接可用，改动最小 |
| 导出格式 | **CSV**（UTF-8 + BOM，`\r\n`） | 零新依赖，契合离线交付模型；Excel/WPS 双击直开 |
| 导出内容 | **仅趋势序列**，单文件 | 用户确认；面板已有数据，纯前端拼接即可 |
| 导出实现位置 | 纯前端（UsageChartsPanel 内） | 数据已经过 admin 鉴权拉取，无需新 API、无新审计面 |
| 整体导出含按业务系统表 | **不含** | 用户确认，单一服务方法复用 |

## 4. 服务端：趋势窗口化（usageQueryService）

`buildTrend` 重写为按窗口 `[from, through]`（`from = through − (N−1)`，N = `windowDays(window)`）切桶，桶数由窗口决定；删除 `DAY_TREND_DAYS`/`WEEK_BUCKETS`/`MONTH_BUCKETS` 固定规格常量：

- **day**：`dateSeq(from, through)` 逐日，一点一天；
- **week**：以 `through` 为终点往回切 `ceil(N/7)` 个桶，末桶 7 天整、首桶可能不足 7 天（部分桶）；
- **month**：窗口覆盖的自然月桶（`YYYY-MM` 序列），首尾月为部分月。

**原样保留的口径**（读写分离 spec §8.4/§12.3）：

- 起点夹取 `availableFrom`（`clampFrom = max(from, availableFrom)`）；
- 整桶早于归档区间 → 跳过不输出，不伪造零值；
- `[availableFrom, through]` 区间内缺口为合法零流量日，照常补零；
- 跨越 `availableFrom` 的边缘桶只累加已归档日（部分桶口径与既有末桶一致）。

`summary`/`byModel`/`freshness` 本就窗口驱动，不动；`buildMonths` 中「固定 12 自然月」的 `monthSeries` 逻辑保留（供自然月视图与 granularity=month 的趋势共用，趋势调用时改为窗口界定的月序列，`monthSeries` 响应字段仍为固定 12 自然月）。

## 5. UI：窗口选择器扩展

[dashboard/page.tsx] 与 [systems/[id]/page.tsx] 的窗口下拉：

- 预设追加：近 90 天、近 180 天、近 365 天；
- 新增「自定义…」选项：选中后出现数字输入框（1–366），前端校验非法值（空/越界）时禁用请求并提示；
- `statsWindow` state 驱动方式不变；两页交互一致。

服务端 `windowDays` 已支持任意 `Nd`，`/api/admin/metrics/global` 与 `/api/admin/consumers/[id]/metrics` 的参数校验（400 分支）无需改动。

## 6. UI：导出按钮（UsageChartsPanel）

- 概览卡操作区（粒度选择器旁）新增「导出 CSV」按钮；
- 数据源：当前已加载的 `timeseries`（与图表同源），`window`/`scope` 两个新 props 由 GlobalUsagePanel（`scope='整体'`）与 SystemUsagePanel（`scope=系统名`）传入；
- CSV 生成抽纯函数 `trendToCsv(points): string`（新文件 `src/app/components/usageCsv.ts`）：
  - 表头 `日期,输入Token,输出Token,调用量`；日期取 `ts` 的 `YYYY-MM-DD`；
  - UTF-8 带 BOM + `\r\n` 行尾（Excel 直开不乱码）；
  - 数值列直接输出（无千分位、无转义需求；字段不含逗号/引号）；
- 下载：`Blob` + `URL.createObjectURL` + `<a download>` 触发，文件名 `用量趋势_{scope}_{window}_{granularity}_{YYYYMMDD}.csv`；
- `timeseries` 为空或加载中 → 按钮禁用；
- 导出失败（理论仅 Blob 异常）静默 console.error，不打断页面。

## 7. 测试与文档

测试（遵循 AGENTS.md「改动须同步增补/更新测试」约定）：

- `tests/usageQueryService.test.ts`：
  - 新增：day/week/month 桶数随窗口（如 `window=180d` 时 day=180 点、week=ceil(180/7)=26 桶、month 覆盖 from 所在月至 through 所在月，具体桶数随具体日期为 6 或 7，断言按首末月份界定而非写死桶数）；
  - 新增：week 首桶不足 7 天（`window=10d` → 2 桶）、month 首尾部分月；
  - 新增：`window=1d` 边界（三粒度均 1 桶/1 点）；
  - 回归：availableFrom 夹取、整桶早于归档区间不伪造、缺口补零；
  - 改写：原固定规格断言（30 点/12 桶/12 月）改为窗口化断言；
- `tests/usageCsv.test.ts`（新增）：BOM 存在、表头、日期截取、多行数据、空数组输出仅表头；
- 既有 `api.admin.test.ts` 用例不受影响（API 契约不变），如含固定规格断言则同步更新。

文档：

- README 看板章节：窗口自定义（1–366 天）、趋势跟随窗口、导出 CSV 说明；「部署前人工验证清单」不涉及（无 Higress/Prometheus 契约变更）；
- AGENTS.md「用量统计」段落：现有表述未提及趋势固定规格，无需删改；补充一句「趋势序列跟随统计窗口（day 逐日 / week、month 按窗口分桶），自然月视图仍为固定最近 12 月」。

## 8. 风险与缓解

- **day × 大窗口图表密集**（365 点）：recharts 可渲染；粒度选择权在用户，CSV 导出场景恰好需要逐日明细；不做强制联动（YAGNI）；
- **`window` 超长拖垮查询**：`windowDays` 已封顶 366 天（fail-fast），SQLite 日汇总查询本身轻量，风险可控；
- **`buildMonths` 双职责**（固定 12 月视图 + 窗口化趋势）：实现时拆为两个私有方法或显式传参，避免隐式分支；测试分别覆盖两条路径。
