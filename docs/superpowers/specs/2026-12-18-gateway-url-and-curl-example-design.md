# 网关地址设置与用户端 CURL 示例 设计文档

- 日期：2026-12-18
- 状态：追溯补写（实现已随提交 `06de8d1` 合入；本文按实现反推，作为设计记录）
- 关联：`docs/superpowers/specs/2026-11-09-gateway-auth-multi-owner-design.md`（「我的系统」页与按需揭示 Key）
- 依赖：schema v7 的 `app_settings` 表（迁移细节见 `2026-12-18-model-catalog-route-partial-unique-design.md` §3.2）

## 1. 背景与目标

负责人在「我的系统」页揭示 API Key 后，还要自己拼请求地址、请求头和请求体才能验证 Key 是否可用，经常漏 `Authorization` 格式或把模型名写成目标模型名。

目标：

1. 管理员在「模型目录」页配置一次 Higress 网关地址（面向调用方的入口地址）。
2. 负责人在「查看 Key」弹层按该系统**当前已授权模型**直接得到可复制、可直接执行的 CURL 示例，`model` 字段填 `model_key`（调用方实际传入的请求模型名）。
3. 管理员未配置网关地址时，弹层留输入槽位由用户自行填写，仍能生成示例。

### 非目标

- 不在本系统代理或探测模型请求（纯控制面，不进数据面）。
- 不把用户自填的网关地址落库（仅前端内存态）。
- 不生成 SDK / Python 等其他语言示例。

## 2. 关键决策

| # | 决策点 | 结论 |
|---|--------|------|
| 1 | 网关地址存放位置 | SQLite 新表 `app_settings`（键 `higress_gateway_url`），不新增环境变量：改地址不应重新部署镜像 |
| 2 | 谁能配置 | 仅管理员（`PUT /api/admin/settings`，JWT） |
| 3 | 用户读取方式 | `GET /api/me/gateway`（`requireUser`）返回 `{gateway_url \| null}` |
| 4 | 未配置时的用户体验 | 弹层留「网关地址」输入槽位，用户自填并通过同一校验后才生成示例；不落库 |
| 5 | 示例中的模型 | 取「该系统消费者当前有效权限对应的 `model_key`」（按目录排序），而非模型目录全量 |
| 6 | 示例内容 | 直连 Higress OpenAI 兼容接口 `POST {gateway}/v1/chat/completions`，`Authorization: Bearer <Key>`，body `model=model_key` + 一条用户消息 |

备选「网关地址放 `configmap` 环境变量」被否决：`CONSOLE_URL` 是管理面地址，与调用方入口地址不同；且环境变量改一次要走一次部署。备选「示例按模型目录全量列出」被否决：会把未授权模型放进示例，用户执行即 403，徒增困惑。

## 3. 数据模型

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

键值对设计：后续若再增加平台级设置（如通知文案）可直接复用，无需再迁 schema。

### 3.1 `SettingsRepo`（`src/lib/db/settings.repo.ts`）

`get(key): string | undefined` / `set(key, value, nowIso)`（`INSERT ... ON CONFLICT DO UPDATE`）/ `delete(key)`（不存在时 no-op）。

## 4. 校验与 API

### 4.1 共享 Zod schema（`src/lib/validation/settingsSchema.ts`）

```
GATEWAY_URL_SETTING_KEY = 'higress_gateway_url'
gatewayUrlSchema：trim → 空串 或 /^https?:\/\/\S+$/ → 去尾部斜杠；空串归一为 null
updateSettingsSchema = { gateway_url?: string | null }
```

管理端写入与用户端自填复用同一份 `gatewayUrlSchema`，保证两端规则一致。

### 4.2 管理端 `GET/PUT /api/admin/settings`

| 情形 | 行为 |
|------|------|
| `GET` | 200 `{gateway_url: string \| null}` |
| `PUT` 未传 `gateway_url` | 200 返回当前值，不写库、不审计 |
| `PUT` 传 `null`/空串 | 删除设置项（回到未配置态），审计 `update_settings` |
| `PUT` 传合法 URL | 写库，审计 `update_settings`（detail 含 `before`/`after`） |
| 校验失败 / 非 JSON | 400 |
| 未登录 | 401 |

「未配置不落库」：读取侧统一以 `null` 表达未配置，避免空串与缺行两种状态并存。

### 4.3 用户端 `GET /api/me/gateway`

`requireUser` 通过后返回 `{gateway_url: string | null}`；无头 401。

### 4.4 `GET /api/me/systems` 增补字段

每条系统新增 `model_keys: string[]`：该系统消费者当前 `status='active'` 的权限关联的 `model_key`，按 `sort_order, id` 排序；无消费者或无有效权限 → `[]`。新增仓储方法 `GrantRepo.listActiveModelKeys(consumerId)`。

## 5. CURL 示例生成（`src/app/components/curlExample.ts`）

纯函数 `buildCurlExample({gatewayUrl, apiKey, modelKey})`，输出：

```bash
curl -X POST '{gatewayUrl}/v1/chat/completions' \
  -H 'Authorization: Bearer {apiKey}' \
  -H 'Content-Type: application/json' \
  -d '{"model":"{modelKey}","messages":[{"role":"user","content":"你好"}]}'
```

- 纯字符串拼接，不发起任何网络请求，便于单测。
- 网关地址尾部斜杠统一去掉。
- `model` 字段按 AGENTS.md「模型命名与路由绑定规范」填 `model_key`。

## 6. 前端

### 6.1 管理端「模型目录」页（`src/app/admin/models/page.tsx`）

新增「网关地址」区块：读取 `GET /api/admin/settings` 回显；输入框 + 保存（`PUT`）；清空保存即清除配置。校验失败显示 400 返回的可读信息。

### 6.2 用户端「我的系统」页（`src/app/my-systems/page.tsx`）

「查看 Key」弹层扩展：

1. 进入弹层时并行请求 `GET /api/me/gateway` 与 `GET /api/me/systems`（取该系统的 `model_keys`）。
2. `gateway_url` 非空 → 直接按每个 `model_key` 生成示例，提供下拉切换模型与一键复制。
3. `gateway_url` 为 `null` → 显示「网关地址」输入槽位，用户填写并通过 `gatewayUrlSchema` 校验后生成示例；地址只保存在组件状态，刷新即失。
4. `model_keys` 为空 → 提示「该系统暂无有效模型权限」，不生成示例。

安全口径不变：示例内嵌的是**当前已揭示**的明文 Key，仅供用户自行验证，不落库、不进审计 detail。

## 7. 测试计划（Vitest）

| 测试文件 | 覆盖 |
|----------|------|
| `tests/db.test.ts`（增补） | v6→v7 后 `app_settings` 表存在 |
| `tests/curlExample.test.ts`（新） | 拼接格式、尾部斜杠去除、`model` 取 `model_key`、Key 内嵌 |
| `tests/api.admin.test.ts`（增补） | settings GET/PUT：合法写入、空串清除、非法 URL 400、未登录 401、未传字段不写库 |
| `tests/api.me.test.ts`（增补） | `/api/me/gateway` 有配置/未配置/401；`/api/me/systems` 的 `model_keys` 只含有效权限 |

## 8. 兼容与风险

- 不新增后台任务，单副本约束不受影响。
- 网关地址若配错（如填了 Console 管理地址），示例会执行失败但不会泄露任何额外信息；由管理员在「模型目录」页修正即可。
- 用户自填地址不落库：换浏览器/刷新需重填，属有意取舍（避免为非管理员开写权限）。
