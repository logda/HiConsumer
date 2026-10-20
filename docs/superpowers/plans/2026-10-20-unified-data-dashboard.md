# 数据看板统一页签整合 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增统一「数据看板」页签，整合分散在申请审批页与系统详情页的全局总览与单系统用量图表，并支持从全局下钻到单系统。

**Architecture:** 方案一（最小后端改动 + 全量复用）。新建客户端页面 `/admin/dashboard`，复用现有 `overview` / `systems` / `systems/[id]` / `consumers/[id]/metrics` 接口与 `UsageCharts` / `ChartCard` 组件；把系统详情页内联的下钻图表逻辑抽取为共享组件 `SystemUsagePanel`；唯一后端改动是给 `overviewByBusinessSystem` 返回行补 `system_id`。下钻状态用 URL query `?system=<id>` 承载。

**Tech Stack:** Next.js 14（App Router，客户端组件）、React 18、TypeScript、recharts、vitest、better-sqlite3。

**Spec:** `docs/superpowers/specs/2026-10-20-unified-data-dashboard-design.md`

## Global Constraints

- 测试命令：`npm run test`（vitest run）；类型检查：`npx tsc --noEmit`；构建：`npm run build`。
- 统计窗口取值固定为 `1d | 7d | 30d`；趋势粒度固定为 `hour | day | week | month`。
- metrics 请求的 `end` 必须对齐整分钟（`Math.floor(Date.now()/60_000)*60`），以命中 `CachingPromClient`（TTL 默认 60s）。
- 401 处理统一走 `adminApi` + `clearToken()` + `router.replace('/admin/login')`。
- 导航页签顺序：`系统管理 | 数据看板 | 申请审批 | 模型目录`。
- 授权同步异常卡片**不进看板**，留在申请审批页。
- 不新增聚合 API；不改 `UsageCharts.tsx` / `ChartCard.tsx` / `overview` route 逻辑（仅透传）。

## Review Focus

以下输入/失败态 spec 有隐含要求但单测无法覆盖（仓库无组件渲染测试框架），须在对应任务的手动验证步骤逐一钉住：

1. **选中系统未开通网关身份（consumer=null）** → 下钻区显示"该系统尚未开通网关身份，无用量数据"，不请求 metrics、不崩溃。（Task 2、Task 3）
2. **Prometheus 不可用（overview 返回 502）** → 全局区显示错误提示而非白屏，下钻区不受影响。（Task 3）
3. **`?system=` 为非法/不存在 id（systems/[id] 返回 404）** → 下钻区优雅显示错误，不崩。（Task 2、Task 3）
4. **byBusinessSystem 未知桶（system_id=null）行** → 系统名不可点击，点击不触发下钻。（Task 3）
5. **metrics 慢或 502** → 下钻区 loading/empty 由 `ChartCard` 承载，不卡死整页。（Task 2）

---

### Task 1: MetricsService.overviewByBusinessSystem 增加 system_id

**Files:**
- Modify: `src/lib/metrics/metricsService.ts:240-254`
- Test: `tests/metricsService.test.ts:177-229`

**Interfaces:**
- Consumes: 无（现有 `totalsByConsumer`、`deps.consumers.getByConsumerName`、`deps.systems.getById`）。
- Produces: `overviewByBusinessSystem(window: string): Promise<{ businessSystem: string; total: number; system_id: number | null }[]>`。Task 3 依赖返回行含 `system_id`（未知桶为 `null`）驱动行点击下钻。

- [ ] **Step 1: 更新 3 处单测断言为含 system_id（先失败）**

在 `tests/metricsService.test.ts` 中：
- L194-197 改为：
```js
    expect(rows).toEqual([
      { businessSystem: 'CRM', total: 100, system_id: 1 },
      { businessSystem: 'ERP', total: 50, system_id: 2 },
    ])
```
- L217-220 改为：
```js
    expect(rows).toEqual([
      { businessSystem: 'CRM', total: 100, system_id: 1 },
      { businessSystem: 'CRM', total: 50, system_id: 2 },
    ])
```
- L228 改为：
```js
    expect(rows).toEqual([{ businessSystem: '未知', total: 150, system_id: null }])
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test -- metricsService`
Expected: FAIL —— 3 处 `overviewByBusinessSystem` 用例因缺少 `system_id` 字段断言不通过。

- [ ] **Step 3: 实现返回行携带 system_id**

修改 `overviewByBusinessSystem`：`bySystem` 的 entry 类型由 `{ name: string; total: number }` 改为 `{ id: number | null; name: string; total: number }`；命中系统时 `id = system.id`，未知桶 `id = null`；`return` 的 `.map` 输出 `{ businessSystem: name, total, system_id: id }`；方法返回类型同步加 `system_id: number | null`。聚合键（`number | 'unknown'`）与降序排序逻辑不变。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm run test -- metricsService`
Expected: PASS。

- [ ] **Step 5: 补 overview API 结构断言**

在 `tests/api.admin.test.ts` 的 `describe('总览')` 内新增一个 `test`：请求 `overview(...'http://x/api/admin/overview?window=30d'...)`，断言 `r.status === 200` 且 `(await r.json()).byBusinessSystem.every((r: any) => 'system_id' in r)`（空数组亦成立）。

- [ ] **Step 6: 运行全量测试 + 类型检查**

Run: `npm run test && npx tsc --noEmit`
Expected: 全部 PASS，无类型错误。

- [ ] **Step 7: Commit**

```bash
git add src/lib/metrics/metricsService.ts tests/metricsService.test.ts tests/api.admin.test.ts
git commit -m "feat(metrics): overviewByBusinessSystem 返回行携带 system_id 以支持下钻"
```

---

### Task 2: 抽取 SystemUsagePanel 组件并精简系统详情页

**Files:**
- Create: `src/app/components/SystemUsagePanel.tsx`
- Modify: `src/app/admin/systems/[id]/page.tsx`（移除图表区 L662-688、粒度选择器、`RANGE_SEC` L106、`hasTs/hasMonth/hasByModel` L353-355、`loadMetrics` 精简 L193-215；保留 SummaryStats；新增跳转链接）

**Interfaces:**
- Consumes: `adminApi`、`UsageCharts`（`SummaryStats/TrendChart/MonthChart/ByModelChart/RequestsTrendChart/RequestsMonthChart/RequestsByModelChart` + `UsageSummary/ByModel/TsPoint/Granularity`）、`ChartCard`；`GET /api/admin/systems/<id>`、`GET /api/admin/consumers/<consumerId>/metrics`。
- Produces: `export function SystemUsagePanel(props: { systemId: number; window: string }): JSX.Element`。Task 3 在数据看板下钻区渲染 `<SystemUsagePanel systemId={selected} window={win} />`。

- [ ] **Step 1: 创建 SystemUsagePanel.tsx**

`'use client'` 组件。内部：
- state：`detail`（含 `consumer.id | null`、系统名、状态）、`metrics`、`monthSeries`、`granularity`（默认 `'day'`）、`error`。
- 迁入常量 `const RANGE_SEC: Record<Granularity, number> = { hour: 2*86400, day: 30*86400, week: 84*86400, month: 365*86400 }`。
- effect A：按 `systemId` 拉 `GET /api/admin/systems/<systemId>` → 存 `detail`；404 时置 `error`（对应 Review Focus 3）。
- effect B：`consumerId = detail?.consumer?.id ?? null`；`consumerId==null` → 清空 metrics 并 return；否则按现详情页 `loadMetrics` 逻辑（`end` 对齐整分钟、并发拉当前粒度 + day 粒度月视图）取数。`granularity/window` 变化重跑。
- 渲染：`error` → `alert alert-error`；`consumerId==null` → muted 空态"该系统尚未开通网关身份，无用量数据"（Review Focus 1）；否则粒度选择器 + `<SummaryStats s={metrics.summary} />` + 6 张 `ChartCard`（照搬详情页 L663-688 的组合，含 `hasTs/hasMonth/hasByModel` 局部计算）。metrics 未就绪时 loading 由 `ChartCard` 承载（Review Focus 5）。

- [ ] **Step 2: 精简系统详情页**

在 `src/app/admin/systems/[id]/page.tsx`：删除图表区 JSX（L662-688）、粒度选择器与其 `granularity` state、`RANGE_SEC`、`hasTs/hasMonth/hasByModel`、`monthSeries` state；`loadMetrics` 精简为只请求 summary（`GET .../metrics?window=<statsWindow>`，不传 granularity/start/end）；保留"用量概览"卡片渲染 `<SummaryStats s={metrics.summary} />`；移除不再使用的 `UsageCharts` 图表导入（仅保留 `SummaryStats` 及其所需类型）。

- [ ] **Step 3: 详情页新增跳转链接**

在"用量概览"卡片标题行加 `<a className="btn btn-ghost btn-sm" href={`/admin/dashboard?system=${id}`}>查看完整看板</a>`。

- [ ] **Step 4: 类型检查 + 构建**

Run: `npx tsc --noEmit && npm run build`
Expected: 无类型错误，构建成功（未使用变量/导入已清理）。

- [ ] **Step 5: 手动验证（Review Focus 1、3、5）**

Run: `npm run dev`，登录后进入任一系统详情页：
- 图表区已消失，仅保留用量概览摘要 + "查看完整看板"链接；
- 选一个未开通网关身份的系统 → 后续看板下钻显示空态（此步先确认详情页摘要不崩）；
- 临时把 `SystemUsagePanel` 渲染到一个已开通系统（Task 3 完成前可跳过完整下钻，仅确认组件在 `tsc`/`build` 无误）。

- [ ] **Step 6: Commit**

```bash
git add src/app/components/SystemUsagePanel.tsx "src/app/admin/systems/[id]/page.tsx"
git commit -m "refactor(admin): 抽取 SystemUsagePanel 并精简系统详情页图表"
```

---

### Task 3: 新建数据看板页 /admin/dashboard + 导航页签

**Files:**
- Create: `src/app/admin/dashboard/page.tsx`
- Modify: `src/app/admin/layout.tsx:9-13`（NAV 数组）

**Interfaces:**
- Consumes: `adminApi`；`GET /api/admin/overview?window=`（含 Task 1 的 `byBusinessSystem[].system_id`）、`GET /api/admin/systems`；`<SystemUsagePanel systemId window />`（Task 2）；`StatusBadge` 无关。
- Produces: 路由 `/admin/dashboard`，导航页签「数据看板」。

- [ ] **Step 1: NAV 新增页签**

`src/app/admin/layout.tsx` 的 `NAV` 在「系统管理」之后、「申请审批」之前插入 `{ href: '/admin/dashboard', label: '数据看板' }`。

- [ ] **Step 2: 创建 dashboard/page.tsx**

`'use client'`。结构：
- 用 `useSearchParams()` 读 `system` 初值（`number | null`）；`useRouter()` + `router.replace` 更新 `?system=`；`usePathname()` 保留路径。
- state：`statsWindow`（默认 `'30d'`）、`overview`、`systems`（选择器选项）、`selected`（number | null，与 query 同步）、`loading`、`error`。
- 拉取：`Promise.all([overview?window=, systems])`；401 走 `handleErr`（复用现 `/admin` 的 `handleErr` 模式）。
- 顶部工具条：标题 +「统计窗口」选择器（1d/7d/30d）+「系统」下拉（`<option value="">全部（不下钻）</option>` + `systems.map`）。
- 全局区：搬现 `/admin` 四张卡片（TopN、TopN by requests、按业务系统用量、即将到期）。**按业务系统用量表格**每行：`system_id != null` 时系统名渲染为可点击（`onClick` → `setSelected(system_id)` 且 `router.replace('?system='+id)`）；`system_id == null` 渲染纯文本（Review Focus 4）。即将到期保留"查看/续期"链接。overview 失败 → `alert alert-error`（Review Focus 2）。
- 下钻区：`selected != null` → `<SystemUsagePanel systemId={selected} window={statsWindow} />`；否则 muted 提示"从上方选择或点击系统查看明细"。

- [ ] **Step 3: 类型检查 + 构建**

Run: `npx tsc --noEmit && npm run build`
Expected: 无类型错误，构建成功。

- [ ] **Step 4: 手动验证（Review Focus 1-4）**

Run: `npm run dev`，登录后：
- 「数据看板」页签出现在正确位置并可进入；
- 切换统计窗口 → 全局区刷新；
- 点击"按业务系统用量"某行 → 下钻区加载该系统图表，URL 变为 `?system=<id>`；刷新页面下钻保持；
- 系统下拉选择与行点击状态同步；选「全部」→ 下钻区隐藏；
- 选一个未开通网关身份的系统 → 下钻区空态（Review Focus 1）；
- 未知桶行不可点击（Review Focus 4）；
- 从系统详情页"查看完整看板"跳入 → 自动选中该系统。

- [ ] **Step 5: Commit**

```bash
git add src/app/admin/dashboard/page.tsx src/app/admin/layout.tsx
git commit -m "feat(admin): 新增统一数据看板页与页签，支持全局总览与单系统下钻"
```

---

### Task 4: 清理申请审批页（移除总览卡片）

**Files:**
- Modify: `src/app/admin/page.tsx`（移除 overview 拉取 L97-102、`Overview` 接口 L36-41、`statsWindow` state 与选择器 L69/L180-187、四张总览卡片 L330-418）

**Interfaces:**
- Consumes: 无新增。
- Produces: `/admin` 回归纯审批 + 授权同步异常告警。

- [ ] **Step 1: 移除总览相关代码**

在 `src/app/admin/page.tsx`：删除 `Overview` 接口与 `overview` state；`load()` 精简为只拉 `applications`（去掉 overview 的 `Promise.all` 分支与 `statsWindow` 依赖）；删除顶部「统计窗口」选择器与 `statsWindow` state；删除 `overview && (...)` 整块（TopN×2 / 按业务系统 / 即将到期 四张卡片）。保留：授权同步异常卡片、待审批申请列表、审批通过弹窗、`handleErr`。标题改为「申请审批」。清理未使用的导入/类型。

- [ ] **Step 2: 类型检查 + 构建**

Run: `npx tsc --noEmit && npm run build`
Expected: 无类型错误（无残留未使用变量），构建成功。

- [ ] **Step 3: 运行全量测试**

Run: `npm run test`
Expected: 全部 PASS。

- [ ] **Step 4: 手动验证**

Run: `npm run dev`，登录后进入「申请审批」：总览卡片已消失；授权同步异常卡片、待审批列表、通过/驳回、审批通过弹窗均正常；统计窗口选择器已移除。

- [ ] **Step 5: Commit**

```bash
git add src/app/admin/page.tsx
git commit -m "refactor(admin): 申请审批页移除总览卡片，回归纯审批职责"
```

---

## Self-Review

**1. Spec coverage：**
- §4 导航 → Task 3 Step 1。§5 看板三区 → Task 3 Step 2。§6 SystemUsagePanel → Task 2 Step 1。§7 `?system=` 下钻 → Task 3 Step 2。§8 后端 system_id → Task 1。§9.1 审批页清理 → Task 4。§9.2 详情页精简 + 跳转 → Task 2 Step 2-3。§10 测试 → Task 1 Step 1-6 + 各任务 tsc/build/手动验证。§11 影响文件全覆盖。无遗漏。

**2. Step scan：** 每步为单一可检验动作；后端任务给出精确断言与返回类型；UI 任务给出 props/签名/组件职责与验证命令，未粘贴完整组件体（避免转录）。

**3. Type consistency：** `SystemUsagePanel({ systemId: number; window: string })` 在 Task 2 定义、Task 3 使用一致；`overviewByBusinessSystem` 返回 `{ businessSystem, total, system_id }` 在 Task 1 定义、Task 3 消费一致；`RANGE_SEC`/`Granularity`/`hasTs/hasMonth/hasByModel` 统一迁入 Task 2 的 panel。

**4. Review Focus：** 5 条失败态分别钉在 Task 2（1、3、5）与 Task 3（1、2、3、4）的手动验证步骤。

**5. Proportion：** 计划以签名、精确断言、验证命令为主，未转录组件实现体，长度与 spec 相称。
