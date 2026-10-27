# 数据看板统一页签整合 — 设计文档

- 日期：2026-10-20
- 状态：设计已确认并实施；§12 为「整体看板（全局聚合）」增补，已实施
- 范围：管理端导航 / 新建数据看板页 / 系统详情页 / 申请审批页 / MetricsService / 总览 API / 全局用量 API / 相关测试

## 1. 背景与目标

当前管理端的数据看板是**分散**的：

- **`/admin`（申请审批 / 总览）**：审批功能与全局统计混在同一页——用量 TopN 消费者、调用量 TopN 消费者、按业务系统用量、即将到期（7 天内）四张卡片，加一个统计窗口选择器（1d/7d/30d），另外还有「授权同步异常」运维卡片。
- **`/admin/systems/[id]`（系统详情）**：单系统的完整用量图表（用量概览 SummaryStats、Token/调用量趋势、自然月视图、按模型分布）埋在详情页底部，需先进入某个系统才能看到。

全局视角与单系统视角被割裂在不同页面，缺少一个统一的看板入口。

### 目标

- 新增统一「数据看板」页签，承载**全局总览**，并支持从全局**下钻到单系统**查看其完整用量图表。
- 申请审批页回归纯审批职责（保留运维告警）；系统详情页图表精简为摘要 + 跳转。
- 最大化复用现有接口与图表组件，改动面最小。

### 非目标（YAGNI）

- 不新增聚合 API（沿用现有 overview / systems / metrics 接口）。**（已被 §12 超越：整体看板新增了全局聚合接口 `/api/admin/metrics/global`。）**
- 不引入新的统计维度或指标（沿用现有 Token / 调用量口径）。**（已被 §12 超越：整体看板引入「全体消费者聚合」这一新范围口径，但指标本身仍是现有 Token / 调用量。）**
- 不把看板改造为 Server Component（沿用现有客户端组件 + `adminApi` fetch 模式）。
- 不改动授权同步异常卡片的位置与语义（留在申请审批页）。

## 2. 关键前提（已核实现有代码）

- **系统与消费者一对一**：`deps.consumers.getBySystemId(id)` 可解析系统的网关身份；未开通时 `consumer` 为 `null`。
- **metrics 接口按 consumer id 取数**：`GET /api/admin/consumers/[id]/metrics?window=&granularity=&start=&end=`，返回 `{summary, byModel}`，带 `granularity+start+end` 时附 `{timeseries}`。
- **总览接口**：`GET /api/admin/overview?window=&topN=&soonDays=` 返回 `{topN, topNByRequests, byBusinessSystem, expiringSoon}`；前三者来自 Prometheus（失败 502），`expiringSoon` 来自 DB。
- **`overviewByBusinessSystem` 内部以系统 ID 为聚合键，但返回时只透出系统名**（`{businessSystem, total}`），丢弃了 `system_id`。这是支撑"按系统行点击下钻"的唯一后端缺口。
- **系统列表接口**：`GET /api/admin/systems?status=` 返回 `SystemRow[]`（`id/system_code/name/owner_*/status/...`），**不含** consumer id。
- **现有图表资产**：`UsageCharts.tsx`（`SummaryStats/TrendChart/MonthChart/ByModelChart` 及对应 Requests* 变体 + `UsageSummary/ByModel/TsPoint` 类型）、`ChartCard.tsx`（承载 loading/empty）均为纯展示组件，可直接复用。
- **下钻图表逻辑内联在系统详情页**：`RANGE_SEC`、`Granularity`、metrics 加载（`end` 对齐整分钟以命中 `CachingPromClient`）、`hasTs/hasMonth/hasByModel` 可用性判断当前都是详情页局部代码。

## 3. 方案选择

选定**方案一：最小后端改动 + 全量复用**（详见设计过程）。

- 新建 `/admin/dashboard` 客户端页面，导航加「数据看板」页签。
- 复用现有 `overview` / `systems` / `systems/[id]` / `consumers/[id]/metrics` 接口。
- 复用现有 `UsageCharts` / `ChartCard` 组件，并把详情页的下钻图表逻辑抽取为共享组件。
- 唯一后端改动：给 `overviewByBusinessSystem` 返回行补 `system_id`。

**已否决的替代方案**：
- 方案二（新增 `/api/admin/dashboard` 聚合接口）：减少一次往返，但新增 route + service 方法 + 测试，与既有 overview/metrics 逻辑重复，属过度设计。
- 方案三（RSC 服务端组件重构）：背离现有全客户端 + `adminApi` 401 处理模式，牵动认证/错误链路，风险最大。

## 4. 导航

`src/app/admin/layout.tsx` 的 `NAV` 数组新增一项，位置在「系统管理」之后、「申请审批」之前：

```
系统管理 | 数据看板 | 申请审批 | 模型目录
```

- 新增路由：`{ href: '/admin/dashboard', label: '数据看板' }`。

## 5. 数据看板页面结构（`/admin/dashboard`，单页）

自上而下三区：

### 5.1 顶部工具条
- 标题「数据看板」。
- **统计窗口选择器**（1d / 7d / 30d），与现有 `/admin` 一致，驱动全局区 overview 查询。
- **系统选择器**（下拉）：选项来自 `GET /api/admin/systems`（展示 `name`，值 `id`），含默认项「全部（不下钻）」。

### 5.2 全局区（始终展示）
数据来自 `GET /api/admin/overview?window=`，只保留两类**按业务系统**聚合卡片 + 到期提醒（消费者级 TopN 不上看板：消费者只是系统的网关身份，未建档消费者如探针会污染消费者视图，统一归入「未知」桶按系统归属展示）：
- 按业务系统 TOKEN 使用量（`byBusinessSystem`，Token 总量）——**每行系统名可点击 → 选中该系统下钻**；`system_id` 为 `null`（未知桶）的行不可点击。
- 按业务系统调用量（`byBusinessSystemRequests`，请求数）——下钻规则同上。
- 即将到期（7 天内）（`expiringSoon`）——保留"查看 / 续期"跳系统详情链接。

### 5.3 下钻区（选中某系统后才展示）
- 渲染 `<SystemUsagePanel systemId={selected} window={win} />`（见 §6），展示该系统的用量概览 SummaryStats + Token/调用量趋势、自然月视图、按模型分布，含独立的"趋势粒度"选择器（hour/day/week/month）。
- 未选中系统时该区隐藏，仅显示一行提示"从上方选择或点击系统查看明细"。

> **授权同步异常卡片不进看板**：它带重试操作且属运维告警，留在申请审批页。

## 6. 组件抽取：`SystemUsagePanel`

新建 `src/app/components/SystemUsagePanel.tsx`，把系统详情页现有的"下钻图表块"抽成自包含组件，供看板下钻区复用（避免约 100 行重复）：

- **props**：`systemId: number`、`window: string`。
- **内部数据流**：
  1. `GET /api/admin/systems/<systemId>` → 解析 `consumer.id`、系统名、状态；
  2. `consumer` 为 `null` → 渲染"该系统尚未开通网关身份，无用量数据"，不再请求 metrics；
  3. 否则 `GET /api/admin/consumers/<consumerId>/metrics?window=&granularity=&start=&end=`（含 month 视图所需的第二次 day 粒度请求，沿用详情页现有做法）；`end` 对齐整分钟以命中缓存。
- **内聚**：`RANGE_SEC`、`Granularity` 类型、`hasTs/hasMonth/hasByModel` 可用性判断随组件迁入本文件。
- **渲染**：粒度选择器 + `SummaryStats` + 6 张 `ChartCard`（Token/调用量 × 趋势/自然月/按模型），loading/empty 交由 `ChartCard`。
- 复用 `UsageCharts` 与 `ChartCard`，不改这两个文件。
- 401 处理复用 `adminApi` + `clearToken` + 跳登录。

## 7. 下钻状态与数据流

- **URL query `?system=<id>` 承载下钻状态**：从系统详情页跳转、或点击"按系统用量"行时写入；支持分享/刷新保持。页面用 `useSearchParams` 读取初值，切换时 `router.replace` 更新。
- 系统选择器与"按系统用量"行点击都写同一个 `?system=` 状态，二者保持同步。
- 全局区（overview）仅与统计窗口联动；下钻区（SystemUsagePanel）仅与选中系统 + 窗口 + 粒度联动，互不干扰。

## 8. 后端改动

- **`MetricsService`**（`src/lib/metrics/metricsService.ts`）：
  - `overviewByBusinessSystem`（Token 总量）返回行由 `{businessSystem, total}` 增加为 `{businessSystem, total, system_id}`；聚合本就以系统 ID 为键，仅需把已持有的 id 透出；'未知'桶 `system_id` 为 `null`。
  - 新增 `overviewByBusinessSystemRequests`：按 `ai_consumer` 聚合 M_COUNT 后经同一 consumer→system 映射（与 Token 聚合共用私有 `rowsBySystem`），返回同构行。
  - 移除 `overviewTopN` / `overviewTopNByRequests`：消费者级 TopN 卡片下线后无调用方。
- **`/api/admin/overview`**：响应改为 `{byBusinessSystem, byBusinessSystemRequests, expiringSoon}`，移除 `topN` 参数与两次 TopN 查询。

## 9. 迁移改动

### 9.1 `/admin`（申请审批）
- **移除**：overview 拉取、`statsWindow` 选择器、`Overview` 类型、TopN×2 / 按业务系统 / 即将到期 四张卡片。
- **保留**：授权同步异常卡片（含重试）、待审批申请列表、审批通过弹窗。
- 页面回归纯审批 + 运维告警。

### 9.2 `/admin/systems/[id]`（系统详情）
- **移除**：下钻图表区（6 张 ChartCard + 粒度选择器 + timeseries/month 加载 + `RANGE_SEC`/`hasTs`/`hasMonth`/`hasByModel` 等，已迁入 `SystemUsagePanel`）。
- **保留**：轻量"用量概览 SummaryStats"——`loadMetrics` 精简为只取 `summary`（不再请求 timeseries/month）。
- **新增**：`查看完整看板` 链接 → `/admin/dashboard?system=<id>`。

## 10. 测试计划

- **单测（必改）**：`tests/metricsService.test.ts` 中 3 处 `overviewByBusinessSystem` 的 `toEqual` 断言补上 `system_id`（CRM/ERP 用对应真实 id，未知桶用 `null`）；原 TopN 两例改为 `overviewByBusinessSystemRequests`（含未知桶归入用例）。
- **API**：`tests/api.admin.test.ts` 总览用例断言改为 `byBusinessSystem` / `byBusinessSystemRequests` / `expiringSoon` 三个数组，并断言响应不再含 `topN` / `topNByRequests`；保留 `byBusinessSystem` 行含 `system_id` 的用例。
- **构建/类型**：`tests/smoke.build.test.ts` + `tsc` 覆盖新页面与新组件的类型正确性（仓库无组件渲染测试框架，看板 UI 走预览手动验证）。
- **手动验证**（`npm run dev` 预览）：页签跳转、窗口切换刷新全局区、点击"按系统用量"行下钻、系统选择器与 `?system=` 同步、刷新保持下钻、未开通网关身份系统的空态、系统详情页"查看完整看板"跳转链路、申请审批页移除卡片后审批流程正常。

## 11. 影响文件清单

- 新增：`src/app/admin/dashboard/page.tsx`、`src/app/components/SystemUsagePanel.tsx`。
- 修改：`src/app/admin/layout.tsx`（导航）、`src/app/admin/page.tsx`（移除总览卡片）、`src/app/admin/systems/[id]/page.tsx`（图表精简 + 跳转）、`src/lib/metrics/metricsService.ts`（`system_id`）、`tests/metricsService.test.ts`、`tests/api.admin.test.ts`。
- 不改：`src/app/components/UsageCharts.tsx`、`src/app/components/ChartCard.tsx`、`src/app/api/admin/overview/route.ts`（仅透传）、metrics/systems 相关接口。

## 12. 增补：整体看板（全局聚合）

> 本节为 §1–§11 落地后的扩展需求，已实施。原设计的看板只按业务系统聚合展示，缺少一个跨全部系统的「整体」视角；本节补齐。

### 12.1 目标与形态

在数据看板内新增「整体」视角，展示**全体消费者聚合**的 TOKEN 使用量与系统调用量：概览数字 + 趋势 + 自然月 + 按模型分布（与单系统下钻图表同构，仅取数范围从「单消费者」变为「全体、不按 `ai_consumer` 过滤」）。

### 12.2 交互：整体 / 单系统分段切换（取代原 §5 的「全局区常驻 + 下钻区堆叠」）

原 §5 把全局区与下钻区上下堆叠在同一页；选中系统后会同时看到整体图与该系统图，页面过长且范围易混淆。改为**互斥的分段视图**：

- 顶部工具条：`[ 整体 | 单系统 ]` 分段控件 + `统计窗口`（两视图共享）；`系统`选择器仅「单系统」视图展示。
- **整体视图**：`GlobalUsagePanel`（整体用量概览 + 6 张图）→ 按业务系统 TOKEN/调用量表格 → 即将到期。
- **单系统视图**：`系统`选择器 + `SystemUsagePanel`（该系统完整图表）+「← 返回整体」面包屑。
- **下钻**：整体视图点击表格行系统名 → 切到单系统视图并选中它。
- **URL 状态复用 `?system=`**：缺失=整体视图，存在=单系统视图；不新增 URL 参数。刷新/分享保持下钻。
- 数据加载拆分：`systems`（下拉选项，轻量、仅取一次）与 `overview`（仅整体视图触发，随窗口刷新）相互独立，一侧故障不阻断另一侧。

### 12.3 后端：全局聚合

- **`MetricsService`** 新增全体消费者聚合方法（PromQL 不带 `ai_consumer` 过滤）：
  - `buildGlobalExpr(metric, window, groupBy?)`：`groupBy ? sum by (groupBy)(increase(metric[win])) : sum(increase(metric[win]))`；`buildOverviewExpr` 改为委托它，保持单一 PromQL 生成口径。
  - `globalSummary(window)` → `UsageSummary`；`globalByModel(window)` → `{model,input,output,requests}[]`；`globalTimeseries(g, start, end)` → `{ts,input,output,requests}[]`（桶起点回标同 `consumerTimeseries`）。
  - 去重：byModel / timeseries / summary 的合并逻辑抽为模块级 `mergeByModel` / `mergeTimeseries` / `summarize`，消费者版与全局版共用。
- **新增路由 `GET /api/admin/metrics/global?window=&granularity=&start=&end=`**：返回 `{summary, byModel, timeseries?}`，校验/400/502 处理与 `consumers/[id]/metrics` 完全一致。
- **不改** `overview` 接口与 `consumers/[id]/metrics` 接口。

### 12.4 前端组件

- 抽取纯展示组件 `UsageChartsPanel`（概览卡 + 粒度选择器 + 6 张 `ChartCard`），并集中 `Granularity` / `RANGE_SEC`；`SystemUsagePanel` 改为薄封装复用它（行为不变），`GlobalUsagePanel` 同样复用它、只负责拉取 `/api/admin/metrics/global`。
- `UsageCharts.tsx` / `ChartCard.tsx` 不改。

### 12.5 测试

- `tests/metricsService.test.ts`：新增 `buildGlobalExpr` 与 `globalSummary/globalByModel/globalTimeseries` 用例，断言 PromQL **不含** `ai_consumer=` 过滤且聚合结果正确。
- `tests/api.admin.test.ts`：新增 `/api/admin/metrics/global` 用例（缺省 window、带 granularity+start+end 附 timeseries、非法 granularity/start/end → 400、未授权 → 401）。
- `tsc --noEmit` + `next build` + `tests/smoke.build.test.ts` 覆盖新页面/组件/路由类型；UI 走 `npm run dev` 预览手动验证（分段切换、下钻、返回整体、刷新保持）。

### 12.6 影响文件清单（增补）

- 新增：`src/app/api/admin/metrics/global/route.ts`、`src/app/components/GlobalUsagePanel.tsx`、`src/app/components/UsageChartsPanel.tsx`。
- 修改：`src/lib/metrics/metricsService.ts`（全局聚合方法 + 合并逻辑抽取）、`src/app/components/SystemUsagePanel.tsx`（改薄封装）、`src/app/admin/dashboard/page.tsx`（分段切换视图）、`tests/metricsService.test.ts`、`tests/api.admin.test.ts`。
