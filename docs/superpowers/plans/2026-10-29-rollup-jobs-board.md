# 重建任务历史看板（usage_rollup_jobs）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为用量日汇总的四类采集任务（bootstrap/scheduled/retry/manual）新增任务级执行历史表 `usage_rollup_jobs`（schema v3→v4），并提供管理端查询 API 与独立看板页 `/admin/rollups`。

**Architecture:** 调度器在任务开始/结束时写 jobs 行（running→终态，异常隔离绝不影响采集）；查询走薄适配 Route Handler + 新 repo `rollupJobs.repo.ts`（SQL 全部集中在 repo）；看板为客户端组件，复用 adminApi/fmtTime/badge 惯例；进度百分比仍读单行状态表，不写放大。

**Tech Stack:** Next.js 14 App Router / TypeScript strict / better-sqlite3 / Vitest。

**Spec:** `docs/superpowers/specs/2026-10-29-rollup-jobs-board-design.md`（计划与 spec 同行，实施者两份都读）。

## Global Constraints

- `REQUIRED_SCHEMA_VERSION = 4`；v3→v4 仅加表（同 v2→v3 模式），v1/v2 沿链路自动升级；v0 或 >4 fail-fast，绝不破坏性升级。
- jobs 枚举逐字：`job_type IN ('bootstrap','scheduled','retry','manual')`；`status IN ('running','success','partial','failed')`；自动任务 actor 恒为 `'system'`。
- 孤儿 running 行错误文案逐字：`'进程重启中断（自动标记）'`。
- jobs 行写入失败仅 `console.error`，绝不影响采集任务、单行状态表与 cron 回调（异常绝不冒泡）。
- detail JSON 结构固定：`{failedDates: string[≤10], failedTotal: number, unavailableDates: string[≤10], unavailableTotal: number}`；截断上限 10（同 `MAX_LISTED_FAILED_DATES`）。
- API：`pageSize` 默认 20、>100 夹取为 100；非整数或 <1 的 page/pageSize、非法 type/status → 400（fail-fast，不静默兜底）。
- SQL 只在 `src/lib/db/*.repo.ts`；Route Handler 是薄适配层；API 路由 `export const dynamic = 'force-dynamic'`。
- 时间戳均 UTC ISO（`deps.now()` / `toISOString()`）；注释中文，密度与现有代码一致。
- 提交信息 Conventional Commits；每任务独立提交。

## Review Focus

1. **生产 v3 库（WAL、含数据）升级**：升级后 jobs 表+索引存在、旧数据一行不丢、版本号=4 —— Task 1 迁移用例钉住。
2. **进程中途被杀留孤儿 running 行**：下次 `start()` 自动标 failed（固定文案），看板不再谎报进行中 —— Task 3 用例 7 钉住。
3. **collectRange 中途抛异常**：job 行终态 failed/partial、error 含原文案、已成功成果不回滚 —— Task 3 用例 2/3 钉住。
4. **API 非法参数**（type=xx、page=0、pageSize=abc）→ 400 而非 500 —— Task 4 用例钉住。
5. **jobs 表写入自身抛错**（DB busy 等）：采集任务照常完成、单行状态表照常更新 —— Task 3 用例 9（stub jobs 全抛错）钉住。

---

### Task 1: schema v4（jobs 表 DDL）与 v3→v4 迁移

**Files:**
- Create: `tests/fixtures/schema-v3.sql`（改 schema.sql **之前**的快照副本）
- Modify: `src/lib/db/schema.sql`（末尾追加 jobs 表 DDL + 索引）
- Modify: `src/lib/db/index.ts`（版本号、白名单、migrate 加 from===3 分支）
- Test: `tests/db.test.ts`

**Interfaces:**
- Consumes: 无（纯 DB 层）。
- Produces: 表 `usage_rollup_jobs`（列见下）与索引 `idx_rollup_jobs_started`；`REQUIRED_SCHEMA_VERSION = 4`。Task 2 的 repo 依赖此表存在。

DDL（逐字追加到 `schema.sql` 末尾，风格同现有 `CREATE TABLE IF NOT EXISTS`）：

```sql
CREATE TABLE IF NOT EXISTS usage_rollup_jobs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type    TEXT NOT NULL CHECK (job_type IN ('bootstrap','scheduled','retry','manual')),
  actor       TEXT NOT NULL,
  from_date   TEXT NOT NULL,
  to_date     TEXT NOT NULL,
  total_days  INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  succeeded   INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  unavailable INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  detail      TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rollup_jobs_started ON usage_rollup_jobs(started_at DESC);
```

- [ ] **Step 1: 快照 v3 fixture**

`cp src/lib/db/schema.sql tests/fixtures/schema-v3.sql`（必须发生在 Step 3 修改 schema.sql 之前）。

- [ ] **Step 2: 更新/新增 db.test.ts 失败测试**

同文件既有断言同步改：`EXPECTED_TABLES` 追加 `'usage_rollup_jobs'`；所有 `toBe(3)` 的版本断言改为 `toBe(4)`；「user_version=4 未知版本 → 抛版本不兼容」用例改用 `5`。新增：

```ts
describe('openDb v3→v4 加表迁移', () => {
  /** 构造真实 v3 库：schema-v3 fixture（无 jobs 表）+ user_version=3 + 存量数据。 */
  function makeV3Db(file: string): void {
    const raw = new Database(file)
    raw.exec(readFileSync(join(process.cwd(), 'tests/fixtures/schema-v3.sql'), 'utf8'))
    raw.pragma('user_version = 3')
    raw.prepare(
      `INSERT INTO business_systems (system_code,name,owner_name,owner_empno,status,origin,created_at,updated_at)
       VALUES ('S1','系统一','张三','E1','active','platform','t','t')`,
    ).run()
    raw.close()
  }

  test('v3 库升级前无 jobs 表，升级后补齐（含索引）且存量数据保留、版本=4', () => {
    // makeV3Db → 升级前 tableNames 不含 'usage_rollup_jobs'
    // openDb(file) → pragma user_version===4；tableNames 含 'usage_rollup_jobs'；
    // sqlite_master 含 name='idx_rollup_jobs_started' 的 index 行；
    // SELECT COUNT(*) FROM business_systems === 1（非破坏性）
  })

  test('v3→v4 幂等重开：版本仍为 4、不报重复表', () => {
    // makeV3Db → openDb().close() → 再 openDb：user_version===4 且 business_systems 行数 1
  })
})
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/db.test.ts` — Expected: FAIL（jobs 表不存在 / 版本仍 3）。

- [ ] **Step 4: 实现**

`schema.sql` 末尾追加上述 DDL；`index.ts`：
- `REQUIRED_SCHEMA_VERSION = 4`，顶部注释补一行「v3→v4 为仅加表的兼容迁移（usage_rollup_jobs）」，`>3` 表述改 `>4`；
- `openDb` 白名单：`if (currentVersion === 1 || currentVersion === 2 || currentVersion === 3)`；
- `migrate` 在 `from === 2` 分支后追加：

```ts
if (from === 3) {
  // v3→v4：仅新增 usage_rollup_jobs 表/索引。schema.sql 全为 CREATE ... IF NOT EXISTS，幂等 no-op。
  db.exec(readFileSync(resolveSchemaPath(), 'utf8'))
  db.pragma(`user_version = ${REQUIRED_SCHEMA_VERSION}`)
  return
}
```

- [ ] **Step 5: 运行确认通过 + 全量回归**

Run: `npx vitest run tests/db.test.ts` → PASS；`npm test` → 全绿（其余测试经 `openDb(':memory:')` 自动拿到 v4）。

- [ ] **Step 6: Commit**

```bash
git add src/lib/db/schema.sql src/lib/db/index.ts tests/db.test.ts tests/fixtures/schema-v3.sql
git commit -m "feat(db): schema v4 新增 usage_rollup_jobs 任务历史表与 v3→v4 加表迁移"
```

---

### Task 2: rollupJobs.repo.ts 仓储

**Files:**
- Create: `src/lib/db/rollupJobs.repo.ts`
- Test: `tests/rollupJobs.repo.test.ts`

**Interfaces:**
- Consumes: `openDb`（Task 1 的 v4 表）。
- Produces（Task 3/4 依赖，签名逐字）：

```ts
export type RollupJobType = 'bootstrap' | 'scheduled' | 'retry' | 'manual'
export type RollupJobStatus = 'running' | 'success' | 'partial' | 'failed'

export interface RollupJobRow {
  id: number
  job_type: RollupJobType
  actor: string
  from_date: string
  to_date: string
  total_days: number
  status: RollupJobStatus
  succeeded: number
  failed: number
  unavailable: number
  error: string | null
  detail: string | null // JSON 文本（RollupJobDetail 序列化）
  started_at: string
  finished_at: string | null
  updated_at: string
}

export interface RollupJobDetail {
  failedDates: string[]      // ≤10
  failedTotal: number
  unavailableDates: string[] // ≤10
  unavailableTotal: number
}

export interface RollupJobFilter { type?: RollupJobType; status?: RollupJobStatus }

export class RollupJobsRepo {
  constructor(private db: DB) {}
  insertRunning(input: {
    jobType: RollupJobType; actor: string; from: string; to: string
    totalDays: number; startedAt: string
  }): number // 返回新行 id（Number(lastInsertRowid)）
  finalize(id: number, patch: {
    status: Exclude<RollupJobStatus, 'running'>
    succeeded: number; failed: number; unavailable: number
    error: string | null
    detail: RollupJobDetail | null // 内部 JSON.stringify；null 存 NULL
    finishedAt: string             // updated_at 同取此值
  }): void
  listJobs(filter: RollupJobFilter & { limit: number; offset: number }): RollupJobRow[] // ORDER BY started_at DESC, id DESC
  countJobs(filter: RollupJobFilter): number
  markOrphansFailed(error: string, finishedAt: string): number // UPDATE status='running'→'failed'，返回受影响行数；updated_at=finishedAt
}
```

- [ ] **Step 1: 写失败测试** `tests/rollupJobs.repo.test.ts`

用 `openDb(':memory:')` + `new RollupJobsRepo(db)`（模式同 `dailyUsage.repo.test.ts`）。用例与关键断言：

```ts
test('insertRunning 返回自增 id，行为 running、finished_at NULL、计数全 0', ...)
test('finalize 写终态：计数/error/detail(JSON 文本)/finished_at/updated_at', () => {
  // finalize(id, {status:'partial', succeeded:3, failed:2, unavailable:0,
  //   error:'手工重建有 2 日采集失败',
  //   detail:{failedDates:['2026-10-20'], failedTotal:1, unavailableDates:[], unavailableTotal:0},
  //   finishedAt:'2026-10-29T02:00:00.000Z'})
  // → JSON.parse(row.detail).failedDates === ['2026-10-20']；row.updated_at === '2026-10-29T02:00:00.000Z'
})
test('listJobs 按 started_at DESC, id DESC 排序；type/status 过滤；limit/offset 分页', ...)
  // 插 3 行（started_at 分别 ...T01/T02/T03），listJobs({}) → id 顺序 3,2,1；
  // listJobs({type:'manual'}) 只含 manual；countJobs({status:'running'}) === 未 finalize 行数
test('markOrphansFailed 只改 running 行，返回受影响行数', ...)
  // 1 running + 1 success → markOrphansFailed('进程重启中断（自动标记）','...T09:00:00.000Z') 返回 1；
  // running 行 status='failed'、error=固定文案、finished_at=传入值；success 行不变
test('finalize detail=null 存 NULL', ...)
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/rollupJobs.repo.test.ts` — Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `rollupJobs.repo.ts`**

全部 SQL 集中本文件；`listJobs/countJobs` 的 WHERE 由 filter 动态拼接（`job_type=?` / `status=?`，参数数组），风格同 `dailyUsage.repo.ts` 的 where/params 写法；文件头中文注释说明「任务级执行历史（spec 2026-10-29-rollup-jobs-board-design §3）」。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run tests/rollupJobs.repo.test.ts` → PASS；`npx tsc --noEmit` 通过。

- [ ] **Step 5: Commit**

```bash
git add src/lib/db/rollupJobs.repo.ts tests/rollupJobs.repo.test.ts
git commit -m "feat(db): rollupJobs 仓储（任务历史 insert/finalize/list/count/孤儿标记）"
```

---

### Task 3: 调度器埋点 + actor 传递 + 孤儿行 + 装配

**Files:**
- Modify: `src/lib/metrics/usageRollupScheduler.ts`
- Modify: `src/lib/deps.ts`
- Modify: `src/app/api/admin/metrics/rollups/rebuild/route.ts`
- Test: `tests/usageRollupScheduler.test.ts`

**Interfaces:**
- Consumes: `RollupJobsRepo` / `RollupJobDetail`（Task 2）；`repo.listRuns(): RollupRunRow[]`（dailyUsage.repo 现有）。
- Produces（Task 4 依赖）：`SchedulerDeps.jobs: RollupJobsRepo`；`triggerRebuild(fromDate: string, toDate: string, actor: string): { accepted: boolean; reason?: string }`；`getDeps().rollupJobs: RollupJobsRepo`。

实现决策（实施者按此写，不再自行选择）：

- **安全写入助手**（jobs 写失败绝不影响任务）：

```ts
private insertJobSafe(input: {...insertRunning 参数}): number | null // try{...}catch(e){console.error('[usage-rollup] job row insert failed', e); return null}
private finalizeJobSafe(id: number | null, patch: {...}): void       // id 为 null 直接返回；同款 try/catch
```

- **异常日快照**（不改 collector，结束后读台账）：

```ts
private buildJobDetail(fromDate: string, toDate: string): RollupJobDetail
// this.deps.repo.listRuns() 过滤 usage_date∈[from,to]：
// status==='failed' → failedDates；status==='source_unavailable' → unavailableDates；
// 各 slice(0,10) 存 detail，总数存 failedTotal/unavailableTotal
```

- **终态判定**：`private jobStatus(succeeded, failed, unavailable): 'success'|'partial'|'failed'` — `succeeded===0 → 'failed'`；`failed===0 && unavailable===0 → 'success'`；否则 `'partial'`。异常路径不用它：显式 `succeeded>0 ? 'partial' : 'failed'`。
- **runManualRebuild(fromDate, toDate, actor)**：开头 `insertJobSafe({jobType:'manual', actor, from:fromDate, to:toDate, totalDays:daysInclusive(...), startedAt:nowIso()})`；闭包变量 `let doneDays = 0`，collectRange 的 onProgress 里 `doneDays = done`。成功路径 finalize：`status=jobStatus(r.succeeded,r.failed,r.unavailable)`；`error`：`r.failed>0 → '手工重建有 ${r.failed} 日采集失败'`，否则 `r.unavailable>0 → '手工重建有 ${r.unavailable} 日上游过期'`，否则 null；`detail=buildJobDetail(from,to)`。catch 路径 finalize：`succeeded=doneDays, failed=0, unavailable=0, status=doneDays>0?'partial':'failed', error=msg, detail=buildJobDetail(from,to)`。
- **triggerRebuild** 增第三参 `actor: string`，透传给 runManualRebuild；其余校验/锁逻辑不动。
- **runReconcile**：`jobId/okDays/min/max` 声明提升到 try 外（catch 可见）。dates 集合算完后：`dates.size===0 → jobId=null`（空转不落行）；否则 `insertJobSafe({jobType: recomputeRecent?'scheduled':'retry', actor:'system', from:min(dates), to:max(dates), totalDays:dates.size, ...})`。正常结束 finalize：`status=jobStatus(okDays, dates.size-okDays, 0)`，`error = failed>0 ? '${failed} 个目标日采集失败' : null`，`detail=buildJobDetail(min,max)`。外层 catch（含 dates 算出前的异常，如 earliestRecoverableDate 抛错）：若 `jobId!=null` → finalize `succeeded=okDays, failed=0, unavailable=0, status=okDays>0?'partial':'failed', error='结算异常：'+msg`；jobId==null（异常发生在目标集算出前）不落行。
- **runBootstrap**：`jobId/succeeded/failed/unavailable` 提升到 try 外。`hasRange && actualDays>0` 才 `insertJobSafe({jobType:'bootstrap', actor:'system', from:start, to:yesterday, totalDays:actualDays, ...})`（actualDays===0 不落行）。collectRange 循环与影子校验、setState 逻辑**全部不动**；在 setState 完成后 finalize：`status=jobStatus(succeeded,failed,unavailable)`，`error`：`failed>0 → '回填有 ${failed} 日采集失败'`，否则 `unavailable>0 → '回填有 ${unavailable} 日上游过期'`，否则 null，`detail=buildJobDetail(start,yesterday)`。catch：finalize `status=succeeded>0?'partial':'failed', error=msg`。
- **start()**：注册 cron 之前调 `this.finalizeOrphansSafe()`——内部 try/catch 包 `this.deps.jobs.markOrphansFailed('进程重启中断（自动标记）', this.deps.now().toISOString())`。
- **deps.ts**：`import { RollupJobsRepo } from './db/rollupJobs.repo'`；`const rollupJobs = new RollupJobsRepo(db)`（紧随 dailyUsage）；scheduler 构造参数加 `jobs: rollupJobs`；`Deps` 接口加 `rollupJobs: RollupJobsRepo`（注释：任务级执行历史仓储）；返回对象加 `rollupJobs`。
- **rebuild route**：`deps.usageRollupScheduler.triggerRebuild(from, to, g.admin)`（`admin()` 已返回 `{admin: 用户名}`）；文件头注释补一句 actor 记录。

- [ ] **Step 1: 更新测试骨架**

`makeScheduler` 中加 `const jobs = new RollupJobsRepo(db)`、SchedulerDeps 传 `jobs`、返回值加 `jobs`（import 自 `../src/lib/db/rollupJobs.repo`）。既有 `triggerRebuild` 相关用例补第三参（如 `'admin'`）。

- [ ] **Step 2: 写失败测试**（新 describe `'UsageRollupScheduler — 任务历史（usage_rollup_jobs）'`）

```ts
test('1. manual：triggerRebuild(from,to,actor) → running→success 行，字段齐备', async () => {
  // stubCollector 默认 collectRange 返回 {succeeded:1,failed:0,unavailable:0}
  // triggerRebuild('2026-10-23','2026-10-27','admin') → waitIdle()
  // jobs.listJobs({}) 恰 1 行：job_type='manual', actor='admin', from_date='2026-10-23',
  //   to_date='2026-10-27', total_days=5, status='success', succeeded=1, error=null,
  //   finished_at!=null, JSON.parse(detail).failedTotal===0
})
test('2. manual 异常：collectRange 抛错 → failed 行且 error 含原文案', async () => {
  // stub collectRange: async () => { throw new Error('prom down') }
  // → status='failed', error 含 'prom down', succeeded=0
})
test('3. manual 部分失败：{succeeded:3,failed:2,unavailable:0} → partial + error 摘要', async () => {
  // status='partial', failed=2, error==='手工重建有 2 日采集失败'
  // 先 repo.markRunFailed('2026-10-24','failed','x','...') 落台账 →
  // JSON.parse(detail).failedDates 含 '2026-10-24'，failedTotal===1
})
test('4. scheduled：reconcile 有目标日落 scheduled 行；单日 collectDay 抛错 → partial', async () => {
  // stub collectDay 对 '2026-10-25' throw；先 seedSuccess(repo, dateSeq('2026-09-13','2026-10-20'))
  // 把最近 7 日之外的缺口全部堵住，使目标集恰为最近 7 闭合日 10-21..10-27（FIXED_NOW 口径）
  // runReconcile() → 1 行 job_type='scheduled', actor='system', from_date='2026-10-21',
  //   to_date='2026-10-27', total_days=7, failed=1, status='partial', error==='1 个目标日采集失败'
})
test('5. retry 空转：全部 success 台账 → 不落行', async () => {
  // seedSuccess(repo, dateSeq('2026-09-13','2026-10-27')) 覆盖全部目标日；
  // runReconcile({recomputeRecent:false}) → jobs.countJobs({})===0
})
test('6. bootstrap：runBootstrap 落 bootstrap 行（actor=system，区间=earliest..昨日）', async () => {
  // stubCollector earliest='2026-09-13' → total_days=daysInclusive('2026-09-13','2026-10-27')=45
  // status='success'（stub 全成功且校验通过）
})
test('7. 孤儿行：预置 running 行 → 新 scheduler.start() 标记 failed（固定文案）', () => {
  // jobs.insertRunning({...}) 后 makeScheduler 新实例（同 db 不可行——makeScheduler 自建库；
  // 改为：const {scheduler, jobs} = makeScheduler(...); jobs.insertRunning(...)（模拟上个进程残留）;
  // scheduler.start() → 该行 status='failed', error==='进程重启中断（自动标记）'）
})
test('8. 空 bootstrap：actualDays=0（earliest>昨日）→ 不落行', async () => {
  // stub earliestRecoverableDate 返回 '2026-10-28'（=today）→ hasRange=false → countJobs===0
})
test('9. jobs 写入抛错不影响任务：stub jobs 全方法 throw → rebuild 照常完成、状态表照常', async () => {
  // makeScheduler(stub, { jobs: throwingStub as unknown as RollupJobsRepo })
  // triggerRebuild → waitIdle → repo.getState().current_job_type===null 且 last_error===null（采集成功）
})
```

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run tests/usageRollupScheduler.test.ts` — Expected: FAIL（jobs 未装配 / 行为未实现）。

- [ ] **Step 4: 按上方决策实现调度器、deps.ts、rebuild route**

- [ ] **Step 5: 运行确认通过 + 全量回归**

Run: `npx vitest run tests/usageRollupScheduler.test.ts` → PASS；`npm test` → 全绿；`npx tsc --noEmit` 通过。

- [ ] **Step 6: Commit**

```bash
git add src/lib/metrics/usageRollupScheduler.ts src/lib/deps.ts src/app/api/admin/metrics/rollups/rebuild/route.ts tests/usageRollupScheduler.test.ts
git commit -m "feat(rollup): 调度器四类任务写入 usage_rollup_jobs 历史（含 actor、孤儿行自愈、异常隔离）"
```

---

### Task 4: jobs 查询 API

**Files:**
- Create: `src/app/api/admin/metrics/rollups/jobs/route.ts`
- Test: `tests/api.admin.test.ts`

**Interfaces:**
- Consumes: `getDeps().rollupJobs`（Task 3 装配）；`admin(request)` 守卫；测试助手 `token()/authed()/asReq()`（api.admin.test.ts 现有）。
- Produces: `GET /api/admin/metrics/rollups/jobs?type=&status=&page=&pageSize=` → `200 {items: RollupJobRow[], total: number, page: number, pageSize: number}`（pageSize 为夹取后的生效值；items.detail 保持 JSON 字符串）。Task 5 UI 消费。

路由逻辑（薄适配，SQL 在 repo）：

```ts
export const dynamic = 'force-dynamic'
const TYPES = ['bootstrap', 'scheduled', 'retry', 'manual'] as const
const STATUSES = ['running', 'success', 'partial', 'failed'] as const

export async function GET(request: Request): Promise<Response> {
  // 1. admin 守卫（Response 直接 return）
  // 2. searchParams：type/status 存在但不在白名单 → 400 {error:'非法 type/status'}
  // 3. page/pageSize：缺省 1/20；Number 后非整数或 <1 → 400 {error:'page/pageSize 须为 ≥1 整数'}
  //    pageSize>100 → 夹取 100
  // 4. total = countJobs(filter)；items = listJobs({...filter, limit: pageSize, offset: (page-1)*pageSize})
  // 5. NextResponse.json({ items, total, page, pageSize })
}
```

- [ ] **Step 1: 写失败测试**（api.admin.test.ts 的 rollups describe 内追加；import `GET as rollupJobs` from `@/app/api/admin/metrics/rollups/jobs/route`）

```ts
test('GET rollups/jobs：未授权→401', ...) // 无 token 请求 → 401
test('GET rollups/jobs：种子 3 行 → 200 {items,total,page,pageSize} 按 started_at DESC', async () => {
  // deps.rollupJobs.insertRunning 三行（type 分别 manual/manual/scheduled，started_at T01/T02/T03）
  //   其中一行 finalize 为 partial
  // 200：total===3，items[0].started_at==='...T03...'，pageSize===20
})
test('GET rollups/jobs：type/status 过滤', ...)
  // ?type=manual → total===2；?status=partial → total===1 且 items[0].job_type==='manual'
test('GET rollups/jobs：非法参数→400', ...)
  // ?type=xx / ?status=yy / ?page=0 / ?page=abc / ?pageSize=0 → 均 400
test('GET rollups/jobs：pageSize 夹取与翻页', ...)
  // ?pageSize=500 → body.pageSize===100；种子 >1 页数据时 ?page=2&pageSize=1 → items[0] 是第 2 新行
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run tests/api.admin.test.ts -t "rollups/jobs"` — Expected: FAIL（路由不存在）。

- [ ] **Step 3: 实现路由**（按上方逻辑；文件头中文注释注明「任务历史查询（spec §5），薄适配层」）。

- [ ] **Step 4: 运行确认通过 + 全量回归**

Run: `npx vitest run tests/api.admin.test.ts` → PASS；`npm test` → 全绿。

- [ ] **Step 5: Commit**

```bash
git add src/app/api/admin/metrics/rollups/jobs/route.ts tests/api.admin.test.ts
git commit -m "feat(api): GET /api/admin/metrics/rollups/jobs 任务历史查询（过滤/分页/夹取）"
```

---

### Task 5: 看板 UI（/admin/rollups + 导航 + 状态卡链接）

**Files:**
- Create: `src/app/admin/rollups/page.tsx`（`'use client'`，页面级组件即看板，不再拆子组件）
- Modify: `src/app/admin/layout.tsx`（NAV 数组）
- Modify: `src/app/components/RollupStatusCard.tsx`（标题行加链接）
- Test: 无组件测试基础设施（spec §8）；typecheck + 全量回归 + 浏览器手工验证

**Interfaces:**
- Consumes: Task 4 API（`{items,total,page,pageSize}`，detail 为 JSON 字符串需 `JSON.parse`）；`adminApi/ApiError/clearToken`（components/api.ts）；`GET /api/admin/metrics/rollups/status`（进行中横幅）。
- Produces: `/admin/rollups` 页面。

实现决策：

- 类型/状态中文标签（spec §6 逐字）：`manual=手工重建、bootstrap=首次回填、scheduled=每日结算、retry=缺口重试`；`running=进行中、success=成功、partial=部分成功、failed=失败`。
- 徽章映射（复用 globals.css 现有类）：`running→badge-pending、success→badge-active、partial→badge-synced、failed→badge-failed`。
- 本地 `fmtTime`（同 RollupStatusCard 的 UTC 标注版）与 `fmtDuration(startIso, endIso|null): string`——null 返回 `'进行中'`；否则秒差 `<60 → '${s}s'`、`<3600 → '${m}m ${s}s'`、其余 `'${h}h ${m}m'`。
- 状态：`rows/total/page(从1)/typeF(''=全部)/statusF(''=全部)/expandedId(number|null)/runningState(取自 status 接口的 {current_job_type,job_from,job_to,job_total_days,job_completed_days}|null)/error`。
- 加载：`loadJobs()` 拼 query（type/status/page/pageSize=20，空过滤不传）；`loadStatus()` 读横幅。`runningState.current_job_type != null` 时 `setInterval 5000` 同时刷新两者（与状态卡同机制），任务结束自动停。
- 401 处理：`handleErr` 同 RollupStatusCard（clearToken + 跳 /admin/login）。
- 表格列（spec §6 顺序）：开始时间(UTC)/类型/触发者/区间(`${from_date} ~ ${to_date}`)/天数/`成功·失败·过期`(`${succeeded}·${failed}·${unavailable}`)/耗时/状态徽章；行 `onClick` 切换 `expandedId`；展开行（`<tr>` 内 `colSpan=8`）显示：error（有则 alert-error 样式文本）、失败日清单与过期日清单（`JSON.parse(detail)`，>10 已由后端截断，附 `（共 failedTotal 日）`/`（共 unavailableTotal 日）`）、结束时间 fmtTime。
- 进行中横幅（runningState 非空时，表格上方）：`正在执行：{JOB_LABEL[current_job_type] ?? current_job_type} {job_completed_days}/{job_total_days} 日（{pct}%）（{job_from} ~ {job_to}）`，pct 计算同 RollupStatusCard（total>0 才除）；横幅标签用回退写法（状态表 JobType 还含 scheduled/retry/reconcile，jobs 枚举之外不得崩溃）。
- 过滤行：类型 chips 用 `btn btn-sm`/`btn-ghost btn-sm`（选中态实底，同重建表单预设 chips 惯例）+ 状态 `<select>`；任一过滤变更 `setPage(1)`。
- 分页：`上一页/下一页` 按钮（边界禁用）+ `第 {page} / {Math.max(1,Math.ceil(total/20))} 页・共 {total} 条`。
- 空态：`<div className="muted">暂无任务记录。</div>`。
- layout.tsx NAV：`{ href: '/admin/dashboard', label: '数据看板' }` 之后插入 `{ href: '/admin/rollups', label: '重建记录' }`。
- RollupStatusCard 标题行：`row-between` 右侧改为按钮组——`<div style={{display:'flex',gap:8,alignItems:'center'}}>` 内加 `<a className="btn-ghost btn-sm" href="/admin/rollups">查看完整记录 →</a>`，原「刷新」按钮保持。

- [ ] **Step 1: 实现页面 + 导航 + 状态卡链接**（按上方决策）

- [ ] **Step 2: 类型检查与回归**

Run: `npx tsc --noEmit && npm test` — Expected: 全绿（UI 无自动化测试，此步防回归）。

- [ ] **Step 3: 浏览器手工验证**（dev 服务已在跑则热重载生效，否则 `make dev`）

清单：登录 → 导航出现「重建记录」→ 页面空态/记录渲染；状态卡出现「查看完整记录 →」且可跳转；在状态卡发起「近 5 天」重建 → 看板横幅显示进行中且 5s 刷新 → 结束后新行 status=success、耗时/区间正确；行点击展开明细；类型/状态过滤与翻页生效；登出后直访 /admin/rollups 被 layout 重定向登录页。

- [ ] **Step 4: Commit**

```bash
git add src/app/admin/rollups/page.tsx src/app/admin/layout.tsx src/app/components/RollupStatusCard.tsx
git commit -m "feat(admin): /admin/rollups 重建任务历史看板（过滤/分页/展开明细/进行中横幅）"
```

---

### Task 6: 文档同步 + 全量门禁

**Files:**
- Modify: `README.md`（API 清单补 `GET /api/admin/metrics/rollups/jobs` 条目，格式同现有 rollups 条目；schema 版本段落 3→4，补一句 v3→v4 仅加 `usage_rollup_jobs` 表自动迁移）
- Modify: `AGENTS.md`（「schema 版本守卫」段：`REQUIRED_SCHEMA_VERSION=4`，迁移链补 v3→v4；目录结构树补 `admin/rollups` 页面与 `rollupJobs.repo.ts`；「用量统计」约定段补一句：任务级历史见 `/admin/rollups`（`usage_rollup_jobs`，孤儿 running 行启动自愈））

**Interfaces:**
- Consumes: Task 1–5 全部产出（文档描述以已实现行为为准）。
- Produces: 文档与代码一致 + `make ci` 全绿。

- [ ] **Step 1: 更新 README.md 与 AGENTS.md**（按上述条目；中文、与现有行文密度一致）

- [ ] **Step 2: 全量门禁**

Run: `make ci` — Expected: typecheck + 全部测试 + build 全绿。

- [ ] **Step 3: Commit**

```bash
git add README.md AGENTS.md
git commit -m "docs: 任务历史看板（usage_rollup_jobs / schema v4 / jobs API）文档同步"
```
