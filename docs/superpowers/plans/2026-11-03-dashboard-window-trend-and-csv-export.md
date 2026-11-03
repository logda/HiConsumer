# 看板窗口自定义 + 趋势跟随窗口 + 趋势 CSV 导出 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看板趋势序列改为跟随统计窗口（任意 1–366 天），窗口选择器支持自定义天数，图表面板新增趋势 CSV 导出（纯前端）。

**Architecture:** 服务端只改 `UsageQueryService.buildTrend`（窗口化切桶，删固定规格常量）；导出为 `UsageChartsPanel` 内纯前端 CSV 拼接（`trendToCsv` 纯函数），无新 API、无新依赖；窗口交互抽共享组件 `StatsWindowSelect`。

**Tech Stack:** Next.js 14 App Router / TypeScript strict / better-sqlite3 / Vitest。

**Spec:** `docs/superpowers/specs/2026-11-03-dashboard-window-trend-and-csv-export-design.md`

## Global Constraints

- TypeScript `strict: true`；import 优先 `@/*` 别名（组件间相对 import 与现状一致即可，src/app/components 内部现状为相对路径）。
- **零新 npm 依赖**（CSV 纯手拼，不引 xlsx 库）。
- 测试用 `SQLITE_PATH=:memory:`（现有 `makeService()` 已如此）；Vitest `environment: 'node'`，无 React 组件测试基建——UI 改动以 `npx tsc --noEmit` + `npm run build` 验证。
- 注释与文档中文，密度与现有代码一致；提交遵循 Conventional Commits。
- 不改 SQLite schema、API 路由与参数契约（`window`/`granularity` 取值范围放开由既有 `windowDays` 天然支持）。
- 测试时钟约定（沿用 `tests/usageQueryService.test.ts`）：`FIXED_NOW = () => new Date('2026-10-28T05:00:00Z')`、tz `Asia/Shanghai` → `through = data_through = 2026-10-27`，`expectedThrough = 2026-10-27`。

## Review Focus

1. **N 非 7 倍数的 week 首桶**：`window=10d` → 2 桶，首桶 `[10-18,10-20]` 仅 3 天（部分桶），不得让首桶越窗延伸到 10-14。→ Task 1 测试「week 部分首桶」。
2. **availableFrom 夹取与整桶跳过回归**：窗口起点早于归档区间时夹取、整桶早于归档区间跳过不伪造零值。→ Task 1 保留 §12.3 全部既有用例 + month 趋势新增跳过断言。
3. **自定义天数非法输入**（空 / `0` / `367` / 非整数）：不得拼出非法 window 发请求。→ Task 4 `parseCustomWindow` 用例。
4. **空 timeseries 导出**：仅表头 CSV，不抛错。→ Task 2「空数组仅表头」用例（按钮禁用属 UI 行为，无组件测试基建，靠 typecheck/build 门禁）。
5. **month 趋势整月早于 availableFrom**：整月跳过、不伪造零月，且 `monthSeries`（固定 12 月视图）不受影响。→ Task 1「§12.3 month 用例扩展」+「monthSeries 仍固定 12 月」用例。

---

### Task 1: 服务端趋势窗口化（usageQueryService.buildTrend）

**Files:**
- Modify: `src/lib/services/usageQueryService.ts`
- Test: `tests/usageQueryService.test.ts`

**Interfaces:**
- Consumes: 既有 `repo.daySeries(from, to, consumerName?)` / `repo.monthSeries(from, to, consumerName?)` / `usageDates` 的 `windowDays/addDays/dateSeq/maxDateStr`；模块内已有 `minusMonths/dayTs`。
- Produces: `UsageView` 形状不变（`timeseries` 语义变为「窗口内按粒度分桶」）；`monthSeries` 语义不变（固定最近 12 自然月）。后续任务不依赖本任务新符号。

- [ ] **Step 1: 写失败测试（新增 + 改写既有固定规格断言）**

在 `tests/usageQueryService.test.ts` 新增 describe「趋势跟随窗口」（复用 `makeService`/`seedSuccessRange`/`seedComplete`/`fact`）：

```ts
test('window=90d day → 90 点，首点=from', async () => {
  const { repo, svc } = makeService()
  seedSuccessRange(repo, '2026-07-30', '2026-10-27') // 90 个闭合日全部已归档
  seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 100 })])
  const view = await svc.globalView('90d', 'day')
  expect(view.timeseries).toHaveLength(90)
  expect(view.timeseries[0]).toEqual({ ts: '2026-07-30T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  expect(view.timeseries[89]).toEqual({ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 0, requests: 0 })
})

test('window=10d week → 2 桶：首桶 [10-18,10-20] 部分桶、末桶 [10-21,10-27]', async () => {
  const { repo, svc } = makeService()
  seedSuccessRange(repo, '2026-10-18', '2026-10-27')
  seedComplete(repo, [fact('2026-10-19', 'c1', 'm1', { input: 40 }), fact('2026-10-27', 'c1', 'm1', { input: 100 })])
  const view = await svc.globalView('10d', 'week')
  expect(view.timeseries).toHaveLength(2)
  expect(view.timeseries[0]).toEqual({ ts: '2026-10-18T00:00:00.000Z', input: 40, output: 0, requests: 0 })
  expect(view.timeseries[1]).toEqual({ ts: '2026-10-21T00:00:00.000Z', input: 100, output: 0, requests: 0 })
})

test('window=180d month → 6 个自然月桶（2026-05..10，首月部分）；monthSeries 仍固定 12 月', async () => {
  const { repo, svc } = makeService()
  // 种子从 2025-11-01 起（非 2026-05-01）：否则 availableFrom=2026-05 会让固定 12 月视图跳过前 6 个月，断言变 6。
  seedSuccessRange(repo, '2025-11-01', '2026-10-27') // availableFrom=2025-11-01，12 月全部已归档；窗口 from=2026-05-01（through-179）
  seedComplete(repo, [fact('2026-09-30', 'c1', 'm1', { input: 40 }), fact('2026-10-27', 'c1', 'm1', { input: 100 })])
  const view = await svc.globalView('180d', 'month')
  expect(view.timeseries).toHaveLength(6)
  expect(view.timeseries[0]).toEqual({ ts: '2026-05-01T00:00:00.000Z', input: 0, output: 0, requests: 0 })
  expect(view.timeseries[4]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 40, output: 0, requests: 0 })
  expect(view.timeseries[5]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 100, output: 0, requests: 0 })
  expect(view.monthSeries).toHaveLength(12) // 固定 12 自然月视图不受窗口影响
})

test('window=45d month → 2 桶（09/10 均部分月）', async () => {
  const { repo, svc } = makeService()
  seedSuccessRange(repo, '2026-09-13', '2026-10-27') // from=09-13
  seedComplete(repo, [fact('2026-09-20', 'c1', 'm1', { input: 30 }), fact('2026-10-05', 'c1', 'm1', { input: 8 })])
  const view = await svc.globalView('45d', 'month')
  expect(view.timeseries).toHaveLength(2)
  expect(view.timeseries[0]).toEqual({ ts: '2026-09-01T00:00:00.000Z', input: 30, output: 0, requests: 0 })
  expect(view.timeseries[1]).toEqual({ ts: '2026-10-01T00:00:00.000Z', input: 8, output: 0, requests: 0 })
})

test('window=1d 三粒度均 1 点/1 桶', async () => {
  const { repo, svc } = makeService()
  seedComplete(repo, [fact('2026-10-27', 'c1', 'm1', { input: 7 })])
  expect((await svc.globalView('1d', 'day')).timeseries).toEqual([{ ts: '2026-10-27T00:00:00.000Z', input: 7, output: 0, requests: 0 }])
  expect((await svc.globalView('1d', 'week')).timeseries).toHaveLength(1)
  expect((await svc.globalView('1d', 'month')).timeseries).toHaveLength(1)
})
```

改写既有用例（同文件，改断言不改 seed）：

- `timeseries week=最近12个七日桶（末桶含 through）` → 改名 `timeseries week 跟随窗口：30d → 5 桶`；`seedSuccessRange(repo, '2026-09-28', '2026-10-27')`；断言 `toHaveLength(5)`、末桶 `[4].ts='2026-10-21T00:00:00.000Z'` 含 100、首桶 `[0].ts='2026-09-28T00:00:00.000Z'`。
- `timeseries month 与 monthSeries 均为最近12自然月` → 拆两断言组：`timeseries`（granularity=month, window=30d）为 **2 桶**（`[0].ts='2026-09-01...'` input 40、`[1].ts='2026-10-01...'` input 100）；`monthSeries` 保持原 12 月断言不动。
- `week 多桶各得其所` → 断言 `toHaveLength(5)`；`[4].ts='2026-10-21...'` input 100（10-27 落末桶）、`[3].ts='2026-10-14...'` input 40（10-14 落 `[10-14,10-20]` 桶）、`[0].ts='2026-09-28...'`。
- `§12.3 month：availableFrom=当月` 用例追加一行：`expect((await svc.globalView('30d', 'month')).timeseries).toHaveLength(1)`（09 月整月早于 availableFrom=10-27 → 跳过，仅 10 月部分桶）。

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/usageQueryService.test.ts`
Expected: 新增用例 FAIL（趋势仍为固定 30 点/12 桶/12 月），改写用例 FAIL。

- [ ] **Step 3: 实现 buildTrend 窗口化**

`src/lib/services/usageQueryService.ts`：

- 删常量 `DAY_TREND_DAYS`/`WEEK_BUCKETS`（`MONTH_BUCKETS` 保留，供固定 12 月视图）。
- `repoView` 中已算 `const from = addDays(through, -(windowDays(window) - 1))`，把它传入 `buildTrend(from, granularity, through, availableFrom, consumerName)`。
- `buildTrend` 重写（`N = daysInclusive(from, through)` 或由 windowDays 取，二者等价）：
  - **day**：`clampFrom = availableFrom ? maxDateStr(from, availableFrom) : from`，`dateSeq(clampFrom, through)` 逐日（既有逻辑仅把 `rawFrom` 从常量换成 `from`）。
  - **week**：`buckets = Math.ceil(N / 7)`；`k` 从 `buckets-1` 降到 `0`：`bEnd = addDays(through, -7k)`、`bStart = maxDateStr(addDays(bEnd, -6), from)`；`availableFrom && bEnd < availableFrom` → `continue`；桶内 `dateSeq(bStart, bEnd)` 累加（`byDate` 取数区间 `[clampFrom, through]`，`clampFrom` 同 day）。
  - **month**：调新私有方法 `windowMonths(from, through, availableFrom, consumerName)`——月序列 `startMonth=from.slice(0,7)` 至 `endMonth=through.slice(0,7)`（复用 `minusMonths(endMonth, n)` 生成，`n = 月数差`，月数差用 `y*12+m` 算术）；`availMonth && m < availMonth` → 跳过；查询区间 `queryFrom = maxDateStr(startMonth+'-01', availableFrom ?? startMonth+'-01')`，复用 `repo.monthSeries` + `byMonth` 映射补零（与既有 `buildMonths` 同构）。
- `buildMonths`（固定 `MONTH_BUCKETS=12`）不动，继续供 `monthSeries` 使用；`buildTrend` 的 month 分支从 `buildMonths(...)` 改调 `windowMonths(...)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/usageQueryService.test.ts`
Expected: 全部 PASS（含未改动的 §12.3 回归与其余 describe）。

- [ ] **Step 5: Commit**

```bash
git add src/lib/services/usageQueryService.ts tests/usageQueryService.test.ts
git commit -m "feat: 看板趋势序列改为跟随统计窗口"
```

### Task 2: CSV 纯函数（trendToCsv / trendCsvFilename）

**Files:**
- Create: `src/app/components/usageCsv.ts`
- Test: `tests/usageCsv.test.ts`

**Interfaces:**
- Consumes: `TsPoint`（`import type { TsPoint } from './UsageCharts'`，`{ ts: string; input: number; output: number; requests: number }`）。
- Produces: `trendToCsv(points: TsPoint[]): string`、`trendCsvFilename(scope: string, window: string, granularity: string): string`——Task 3 的导出按钮按这两个签名调用。

- [ ] **Step 1: 写失败测试**

`tests/usageCsv.test.ts`：

```ts
import { describe, test, expect } from 'vitest'
import { trendToCsv, trendCsvFilename } from '../src/app/components/usageCsv'

describe('trendToCsv', () => {
  test('BOM + 表头 + 数据行，CRLF 行尾', () => {
    const csv = trendToCsv([{ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 50, requests: 10 }])
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv.slice(1)).toBe('日期,输入Token,输出Token,调用量\r\n2026-10-27,100,50,10\r\n')
  })
  test('多行按序输出', () => {
    const csv = trendToCsv([
      { ts: '2026-10-26T00:00:00.000Z', input: 1, output: 2, requests: 3 },
      { ts: '2026-10-27T00:00:00.000Z', input: 4, output: 5, requests: 6 },
    ])
    expect(csv.slice(1).split('\r\n')).toEqual(['日期,输入Token,输出Token,调用量', '2026-10-26,1,2,3', '2026-10-27,4,5,6', ''])
  })
  test('空数组 → 仅表头', () => {
    expect(trendToCsv([]).slice(1)).toBe('日期,输入Token,输出Token,调用量\r\n')
  })
})

describe('trendCsvFilename', () => {
  test('用量趋势_{scope}_{window}_{granularity}_{YYYYMMDD}.csv', () => {
    expect(trendCsvFilename('整体', '30d', 'day')).toMatch(/^用量趋势_整体_30d_day_\d{8}\.csv$/)
    expect(trendCsvFilename('SysA', '180d', 'month')).toMatch(/^用量趋势_SysA_180d_month_\d{8}\.csv$/)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/usageCsv.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 src/app/components/usageCsv.ts**

纯函数无副作用：`trendToCsv` 拼 `\uFEFF` + 表头 + 逐行 `ts.slice(0,10),input,output,requests`，行尾 `\r\n`（末行带换行）；`trendCsvFilename` 用 `new Date().toISOString().slice(0, 10).replace(/-/g, '')` 取当日。文件头注释注明「导出 CSV（UTF-8 BOM + CRLF，Excel 双击直开）；spec §6」。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/usageCsv.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/app/components/usageCsv.ts tests/usageCsv.test.ts
git commit -m "feat: 趋势序列 CSV 导出纯函数"
```

### Task 3: UsageChartsPanel 导出按钮 + scope/window 传参

**Files:**
- Modify: `src/app/components/UsageChartsPanel.tsx`
- Modify: `src/app/components/GlobalUsagePanel.tsx`
- Modify: `src/app/components/SystemUsagePanel.tsx`

**Interfaces:**
- Consumes: Task 2 的 `trendToCsv`/`trendCsvFilename`；`UsageChartsPanel` 既有 props。
- Produces: `UsageChartsPanelProps` 新增必填 `window: string`、`scope: string`（文件名用，整体='整体'，单系统=系统名）。

- [ ] **Step 1: UsageChartsPanel 增加 props 与导出按钮**

`UsageChartsPanelProps` 增加 `window: string`（当前统计窗口，如 `'30d'`）与 `scope: string`（导出文件名范围标识）。概览卡 `row-between` 右侧（粒度选择器旁）加按钮：

- 文案「导出 CSV」，`className="btn btn-ghost btn-sm"`，`disabled={!hasTs || loading}`；
- onClick：`trendToCsv(timeseries)` → `new Blob([csv], { type: 'text/csv;charset=utf-8' })` → `URL.createObjectURL` → 建临时 `<a download={trendCsvFilename(scope, window, granularity)}>` 触发点击 → `URL.revokeObjectURL`；整体包 try/catch，失败 `console.error('[usage] export csv failed', err)` 不打断页面。

- [ ] **Step 2: GlobalUsagePanel / SystemUsagePanel 传参**

- `GlobalUsagePanel`（已有 `window` prop）：`<UsageChartsPanel ... window={window} scope="整体" />`。
- `SystemUsagePanel`（已有 `window` prop）：`DetailResp` 接口补 `system: { name: string }`（API `/api/admin/systems/[id]` 已返回 `system.name`）；新增 `const [systemName, setSystemName] = useState<string | null>(null)`，`loadConsumer` 成功后 `setSystemName(d.system?.name ?? `系统${systemId}`)`；传 `scope={systemName ?? `系统${systemId}`}`。

- [ ] **Step 3: 类型与构建验证**

Run: `npx tsc --noEmit && npm test`
Expected: 类型 0 错误；测试全绿（本任务无新单测，纯 UI 接线）。

- [ ] **Step 4: 生产构建验证**

Run: `npm run build`
Expected: 构建成功（standalone 产出正常）。

- [ ] **Step 5: Commit**

```bash
git add src/app/components/UsageChartsPanel.tsx src/app/components/GlobalUsagePanel.tsx src/app/components/SystemUsagePanel.tsx
git commit -m "feat: 用量图表面板新增趋势 CSV 导出"
```

### Task 4: 共享窗口选择器 StatsWindowSelect（预设 + 自定义天数）

**Files:**
- Create: `src/app/components/StatsWindowSelect.tsx`
- Test: `tests/statsWindowSelect.test.ts`
- Modify: `src/app/admin/dashboard/page.tsx:176-184`（「统计窗口」下拉）
- Modify: `src/app/admin/systems/[id]/page.tsx:639-646`（「窗口」下拉）

**Interfaces:**
- Consumes: 无（纯前端组件）。
- Produces: `StatsWindowSelect({ value, onChange }: { value: string; onChange: (window: string) => void })`——只在 window 合法（1–366 天）时回调；导出纯函数 `parseCustomWindow(raw: string): string | null`。

- [ ] **Step 1: 写失败测试**

`tests/statsWindowSelect.test.ts`：

```ts
import { describe, test, expect } from 'vitest'
import { parseCustomWindow } from '../src/app/components/StatsWindowSelect'

describe('parseCustomWindow', () => {
  test.each(['45', '1', '366', ' 30 '])('%s → Nd', (raw) => {
    expect(parseCustomWindow(raw)).toBe(`${raw.trim()}d`)
  })
  test.each(['', '0', '367', 'abc', '4.5', '-7'])('%s → null（不发起请求）', (raw) => {
    expect(parseCustomWindow(raw)).toBeNull()
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx vitest run tests/statsWindowSelect.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 StatsWindowSelect.tsx**

- `parseCustomWindow(raw)`：trim 后匹配 `/^([1-9]\d{0,2})$/` 且数值 1–366 → `` `${n}d` ``，否则 `null`。
- 组件（`'use client'`）：预设 `['1d','7d','30d','90d','180d','365d']`（label 近 1/7/30/90/180/365 天）+ `<option value="custom">自定义…</option>`；内部 state `mode: 'preset' | 'custom'`（初值依 `value` 是否预设）与 `customRaw: string`（初值 = 预设时 `''`、自定义时去掉 `d` 后缀的数字）。
  - select 值 = `mode === 'custom' ? 'custom' : value`；选预设 → `setMode('preset')` + `onChange(预设)`；选自定义 → 仅 `setMode('custom')`（不回调）。
  - `mode === 'custom'` 时渲染 `<input type="number" min={1} max={366}>`（值 `customRaw`）+ 提示「请输入 1–366 的整数天数」仅当 `parseCustomWindow(customRaw) === null` 且 `customRaw !== ''`；输入变化时 `setCustomRaw(v)`，`parseCustomWindow` 合法才 `onChange(结果)`——非法期间父级保持上一个合法窗口（不发起非法请求）。
- 外层保留 `<label>统计窗口 …</label>` 结构替换原 `<select>`（systems 详情页 label 文案为「窗口」）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx vitest run tests/statsWindowSelect.test.ts`
Expected: PASS。

- [ ] **Step 5: 两页替换接入**

- `dashboard/page.tsx`：删除 176–184 行的内联 `<select>`（含三个 option），替换为 `<StatsWindowSelect value={statsWindow} onChange={setStatsWindow} />`；`statsWindow` state 与请求链路不动。
- `systems/[id]/page.tsx`：同理替换 639–646 行（label 文案「窗口」保留）。

- [ ] **Step 6: 类型与构建验证**

Run: `npx tsc --noEmit && npm test && npm run build`
Expected: 全绿。

- [ ] **Step 7: Commit**

```bash
git add src/app/components/StatsWindowSelect.tsx tests/statsWindowSelect.test.ts src/app/admin/dashboard/page.tsx "src/app/admin/systems/[id]/page.tsx"
git commit -m "feat: 看板统计窗口支持自定义天数（1–366）"
```

### Task 5: 文档同步 + 质量门禁

**Files:**
- Modify: `README.md:126`（`/admin/dashboard` 页面描述）与 `README.md:128`（`/admin/systems/[id]` 描述）
- Modify: `AGENTS.md`（「用量统计（T+1 日汇总）」段落）

**Interfaces:**
- Consumes: 无。Produces: 无。

- [ ] **Step 1: 更新文档**

- README 第 126 行 `/admin/dashboard` 描述追加：统计窗口支持自定义 1–366 天（锚定数据截止日），趋势/自然月/分布图随窗口与粒度取数，图表面板可导出当前窗口+粒度的趋势 CSV。
- README 第 128 行 `/admin/systems/[id]` 用量概览摘要描述同步「窗口可自定义」。
- AGENTS.md「用量统计（T+1 日汇总）」段（原「粒度日/周/月（已移除小时）」处）补一句：「趋势序列跟随统计窗口（day 逐日 / week、month 按窗口分桶），自然月视图仍为固定最近 12 月；看板支持导出当前窗口+粒度的趋势 CSV（纯前端拼接，零依赖）」。

- [ ] **Step 2: 全量门禁**

Run: `make ci`
Expected: `npx tsc --noEmit` + `npm test` + `npm run build` 全绿（AGENTS.md PR 要求）。

- [ ] **Step 3: Commit**

```bash
git add README.md AGENTS.md
git commit -m "docs: 看板窗口自定义与趋势导出说明"
```
