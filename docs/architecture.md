# uom_map_capture 架构与开发笔记

> 面向维护者 / 开发 agent。本文描述 **2026-12-26 工作台改造、2026-12-27 真实上游抓取/坐标修复与渲染提速后的当前实现**，不是改造前基线，也不是未来方案。
> 用户安装与操作说明见 [`../README.md`](../README.md)；产品目标、验收与未完成的外部验证见主仓库 [`docs/uom-workbench-redesign.md`](../../../docs/uom-workbench-redesign.md)。

## 1. 定位与边界

这是主 Android 工程内嵌的独立 git 子模块，与 Android App 构建分离。它是本机 UOM 适飞空域抓取工作台：登录 UOM、框选范围、抓取 WMS、生成并校验 Drone Scanner 离线包，也支持导入 MBTiles / `.uomcap` 和导出通用 MBTiles。

- **Node.js ≥ 22.13**；后端运行时零第三方 npm 依赖，使用 Node 内置 `node:sqlite`、`node:zlib`、`node:http`、`worker_threads`、`fetch`/`AbortSignal.any` 等。
- 前端使用 Vite + Vue 3 + TypeScript + Tailwind CSS 4，**运行时由同一个本机 HTTP 服务托管构建产物 `dist/web`**；不再有 Nuxt 骨架，也没有 `npm run web`。
- Web 只监听 `127.0.0.1`，按“单人、单任务”设计。任何本机网页都不能绕过同源会话与 CSRF 防护调用写接口。
- 默认数据目录是 `data/`（`--data` 或 `UOMCAP_DATA_DIR` 可改）。`auth.json`、`basemap.json`、`logging.json`、`jobs/`、`logs/`、`workspaces/`、`exports/` 等均在本机数据目录；`data/`、`node_modules/`、`dist/`、`.npm-cache/` 已忽略。
- **真实 UOM 上游已连通；导出地理位置正确性仍在等待重新抓取验证**（2026-12-27）：真实账号登录、地图授权、WMS 抓取（9 个 z9 root、54 次 HTTP）成功；修复 bbox/PNG 后首次导出的 zip 确实含 13,248 张非空 PNG 瓦片（z3–15，4,510,275 字节）。但随后发现其 manifest bbox 为 `[113.203125, 15.46875, 115.3125, 16.5234375]`（南海约 15.5–16.5°N），而任务 bbox 为 `[113.6656…, 30.0144…, 115.1366…, 31.1875…]`（湖北约 30–31°N）：**有像素但整体南移约 15°，在框选区域不显示**。根因是 crawl 矢量化把 Web Mercator 的 z9 tileY 当成了等经纬网格 root 行号；已在 `core/vectorize.ts` / `fetch/crawl.ts` 修复并用 mock 回归覆盖，旧工作文件/旧导出包作废（旧工作文件在成功后已按保留策略删除，且当前保存的 UOM 会话已过期 `SESSION_EXPIRED`，修复后尚未重新真机/真实账号复验）。**Android 真机选文件 + `PackStore.importZip` 的完整导入仍未签收**；Honor 文件选择器看不到 zip 的事件后续定位为 MediaStore 未索引（见 §8）。天地图 Key 的实际可用性/配额、真机底图叠加仍未验证。

## 2. 目录与模块地图

```text
tools/uom_map_capture/
├─ README.md                      用户安装 / 启动 / 操作说明
├─ docs/architecture.md           本文：实现、契约、测试、风险
├─ src/
│  ├─ cli.ts                      命令入口；web/fetch/export/import/demo/selftest 等
│  ├─ auth/service.ts             flowId 隔离的登录状态机、冷却、地图授权状态、会话恢复
│  ├─ web/
│  │  ├─ server.ts                本地 HTTP API、静态托管、同源 Cookie + CSRF、错误归一
│  │  ├─ basemaps.ts              天地图矢量/影像（base+注记）、OSM 可选 provider
│  │  └─ open-browser.ts          成功监听后打开一次浏览器（可注入、失败不影响服务）
│  ├─ jobs/
│  │  ├─ model.ts                 JobRecord/OutputSpec、输入上限与校验、文件名/续传解析
│  │  ├─ store.ts                 jobs/*.json 原子持久化；启动时把非终态标为 interrupted
│  │  ├─ manager.ts               单任务状态机、crawl/export/verify 编排、取消/重试/关闭
│  │  └─ destinations.ts          默认导出目录；原生目录选择器签发的白名单 destinationId
│  ├─ logging/
│  │  ├─ logger.ts                logging.json 开关、JSONL、轮转/保留/清理、runId
│  │  ├─ redact.ts                手机号掩码、token/ticket/captcha/Cookie/图片脱敏
│  │  └─ diagnostics.ts           脱敏预览、对外诊断 zip、家目录/数据目录占位
│  ├─ fetch/
│  │  ├─ upstream.ts              UomClient；timeout+caller AbortSignal 合并；结构化错误
│  │  ├─ auth.ts                  图形码/短信/登录与会话文件（不含 flow 状态）
│  │  ├─ token.ts                 location SSO → pub SSO → getTokenV2，逐阶段日志
│  │  ├─ limiter.ts               令牌桶与可取消 sleep
│  │  ├─ wms.ts                   6 组 WMS、逐 HTTP 节流、回调请求数/重试/组结果
│  │  └─ crawl.ts                 root 检查点、续传校验、lease 续租、取消、实时进度
│  ├─ core/
│  │  ├─ bbox.ts / geo.ts / png.ts / vectorize.ts / demo.ts 等纯算法
│  │  ├─ workspace.ts             schema v1、root_checks、lease、inspect、metadata
│  │  ├─ zip.ts                   ZipWriter（兼容旧用法）+ FileZipWriter（流式写盘）
│  │  └─ errors.ts                AppError / ErrorPayload / 上游错误文案清洗
│  ├─ export/
│  │  ├─ drone-pack.ts            预检 → GCJ02 渲染（StyledTileRenderer）→ 流式 .part zip → 校验 → rename
│  │  ├─ manifest.ts              严格 manifest 校验（与 App 契约对齐）
│  │  ├─ verify.ts                逐条目读回 zip、CRC、PNG、路径、上限校验
│  │  ├─ worker.ts                在 worker thread 执行导出/校验并回传进度
│  │  └─ mbtiles.ts               通用 MBTiles（TMS），临时文件后 rename
│  ├─ render/grid-renderer.ts     网格 → XYZ mask；每 root 覆盖位图 O(1) 点查询
│  ├─ render/styled-tile.ts       样式瓦片渲染：GCJ 逆变换粗网格插值 + 边界精确回退 + 中心预分类
│  └─ import/mbtiles.ts           MBTiles → 工作文件
├─ web/
│  ├─ index.html / vite.config.ts / vitest.config.ts
│  └─ src/
│     ├─ App.vue / main.ts / style.css / store.ts / api.ts / geo.ts / types.ts / util.ts
│     ├─ views/LoginView.vue、WorkbenchView.vue
│     ├─ components/MapCanvas、StepBar、RangePanel、OutputPanel、JobPanel、
│     │              CompletionPanel、HistoryDrawer、DiagnosticsDrawer、LoggingToggle 等
│     └─ __tests__/app.test.ts    Vue + happy-dom 组件测试
├─ test/                          Node test runner：34 例（含 mock Web 集成、渲染一致性、地理位置/旧文件拒绝回归）
├─ dist/web/                      gitignore 的 Vite 构建产物
├─ data/                          gitignore 的运行数据
└─ archive/                      手动归档占位，无自动归档
```

## 3. 启动、静态托管与 HTTP API

### 启动

```powershell
npm install
npm run build:web
npm start
```

- `npm start` = `node src/cli.ts web`。交互式 TTY 且未设置 `UOMCAP_NO_OPEN=1`、未传 `--no-open` 时，`startWebServer` 在 `listen` 成功回调里调用一次注入的 `openBrowser`；打开失败只忽略，不影响服务，URL 始终打印。
- `--port 0` 实际监听随机端口，返回值用 `server.address().port` 组装 URL。端口占用抛出 `EADDRINUSE`，CLI 给 `--port` 提示，不打开浏览器。
- `startWebServer` 测试可注入 `createClient`、`directoryPicker`、`openBrowser`、`now`。`server.close()` 先 `jobs.shutdown()` 把运行中任务保存为 `interrupted`，再关 HTTP、写 server 日志并 `logger.shutdown()`。
- 根路径与 `/assets/*` 由 `dist/web` 提供；缺构建产物时根路径 503 并提示 `npm install && npm run build:web`。HTML 设置 CSP（脚本仅 self；底图图片允许天地图与 OSM；无 innerHTML 动态注入）。
- `npm run dev:web` 只是 Vite 5173 HMR 并代理 `/api` 到 4173；`npm run dev:server` 单独起后端。正式运行不需要 Vite。

### 边界安全

- 所有 `/api/*` 先校验 `Host` 必须是 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`。
- 服务为浏览器发 HttpOnly、SameSite=Strict 的 `uomcap_sid` 本地会话 Cookie，并在 `/api/v1/session` 返回绑定 CSRF token。非 GET API 必须同时有合法 `Origin`、`Sec-Fetch-Site`（若存在）和 `X-CSRF-Token`；否则 403。
- 请求体：JSON ≤1MB，上传 ≤512MB；读 JSON 做对象校验。错误统一 `{ok:false,error:{code,message,field?,retryAfter?,retryable?,stage?}}`，HTTP 状态语义化；500 不把上游原文直接暴露。
- `/api/v1/download` 旧任意文件接口已删除；成品下载只按 jobId 查找该任务可信的 `export.result.path`。诊断下载只允许 `dataDir/diagnostics/uom-diagnostics-*.zip`。
- 自定义输出目录只能在服务端通过原生选择器注册并获取随机 `destinationId`；请求里的 `destinationId` 不在注册表白名单就 400，不能直接提交任意本地路径。

### 路由总表

| 分组 | 路径 | 用途 |
|---|---|---|
| 会话 | `GET /api/health`、`GET /api/v1/session` | 健康检查、拿 CSRF + Cookie |
| 鉴权 | `GET /api/v1/auth/state`（`?verify=1` 强制探测） | `{authenticated,sessionStatus,mapAuthorization,mapAuthorizationError,username,notice}` |
| 鉴权 | `POST /api/v1/auth/flows`、`/flows/:id/captcha`、`/flows/:id/sms`、`/flows/:id/login` | 创建独立 flow、换图、发短信、校验账号 |
| 鉴权 | `POST /api/v1/auth/map-token`、`/api/v1/auth/logout` | 只重试地图授权、退出（有运行任务 409 `JOB_RUNNING`） |
| 工作台 | `GET /api/v1/workbench`、`/api/v1/basemaps`、`PUT /api/v1/basemaps/tianditu-key` | 数据路径、白名单目录、底图目录、保存/清除天地图 Key |
| 目录/文件名 | `POST /api/v1/destinations/pick`、`/api/v1/output/preview` | 原生目录选择、预计唯一文件名 |
| 任务 | `GET/POST /api/v1/jobs`、`GET /api/v1/jobs/:id`、`POST .../retry`、`POST .../cancel`、`GET .../download` | 新建、轮询、重试未完成/只重试生成、取消、下载可信成品 |
| 工作文件 | `GET /api/v1/workspaces`、`POST /api/v1/import?filename=...`、`POST /api/v1/demo` | 本地摘要、离线导入、演示文件（来源 demo） |
| 文件位置 | `POST /api/v1/reveal` | 只打开 data/exports/logs 或指定任务可信 output/workspace |
| 日志 | `GET/PUT /api/v1/logging`、`GET /api/v1/logging/events`、`GET .../files`、`GET .../files/:name`、`POST .../clear` | 开关和筛选、本机原始文件、确认清理 |
| 诊断 | `GET /api/v1/diagnostics/preview`、`POST /api/v1/diagnostics`、`GET /api/v1/diagnostics/:name/download` | 脱敏文本/zip 和下载 |

## 4. 鉴权状态机（`src/auth/service.ts`）

- 单个 `AuthService` 持有当前 `UomSession`、`sessionStatus: missing|unverified|valid|expired`、`mapAuthorization: pending|ready|failed`、`mapError`、`verifiedAt`、`notice`。本地 `auth.json` 只表示“有凭据”；服务启动时 `sessionStatus=unverified`，只有受控地图 token 探测成功才是 `valid`+`ready`。
- `GET /auth/state?verify=1` 强制走一轮 `ensureMapToken(force=true)`（location SSO → pub SSO → getTokenV2）；普通状态请求在验证 TTL（30s）内不反复打上游。`startValidation()` 在服务启动后台做一次探测。
- 登录流程：`createFlow()` 生成 UUID；每个 flow 独立保存 challenge `{id,image,expiresAt,answer?}`、phone、smsSent、cooldownUntil。图形码请求/换一张只影响该 flow；`loadCaptcha` 不清短信冷却。
- 图形码 TTL 5 分钟；短信冷却默认 60s 由服务端按 flow 强制；发送成功记录本次图形码答案供登录提交 `tcode`。短信码/手机号/图形码格式先在服务端校验，错误归一成 `field`。
- `POST /flows/:id/login` 只验证账号并保存 session（`sessionStatus=valid,mapAuthorization=pending`），保存摘要不把 token 给浏览器；随后前端调 `/auth/map-token`。地图授权失败保留已登录账号和错误，可只重试地图授权；401/403 统一过期并清内存/文件回到登录。
- 上游错误经 `normalizeAuthRejected` / `normalizeMapError` 转稳定 code（如 `INVALID_PHONE`、`CAPTCHA_EXPIRED`、`CAPTCHA_INVALID`、`SMS_COOLDOWN`、`SMS_CODE_INVALID`、`NETWORK_UNAVAILABLE`、`MAP_AUTH_FAILED`、`SESSION_EXPIRED`）。上游 `msg` 仅作受控分类，不直接进日志/响应。
- `logout(jobRunning)` 运行中 409；成功清 session/flow/auth.json。只清本地，不声称调用上游退出。`markSessionExpired()` 供 JobManager 在抓取发现 session 过期时通知 UI。
- `saveSession` 原子写并尝试 0600/chmod；Windows 上 chmod 不等于强 ACL，数据目录 ACL 仍需用户保护。日志/API/zip 不写 sessionToken、mapToken、pubToken、ticket、验证码或 Cookie 值。

## 5. 任务模型与持久化（`src/jobs`）

### 状态与字段

`JobRecord`（version 1，`jobs/<jobId>.json`）包含输入/输出、阶段、进度、错误与结果：

- 主状态：`queued → authorizing → fetching → exporting → verifying → completed | completed_empty`；运行中可 `cancelling → cancelled`；失败拆成 `fetch_failed`、`export_failed`、`failed`；服务关闭为 `interrupted`（保留 `previousStatus`、`errorPhase`）。
- `fetch`：`state pending|running|complete|failed|cancelled`、`done/total`、`rootsWithData`、`rootsEmpty`、`cells`、**`actualHttpRequests`**、`retries`、`rootAttempts`、`updatedAt`。HTTP 数是真实 WMS 组请求（重试、token 刷新后重发也计）；rootAttempts 是 root 级尝试，不是同一量纲。
- `export`：`state skipped|pending|running|verifying|complete|failed|empty|cancelled`、`scanned/planned/tilesDone/bytesWritten/verifyDone/verifyTotal`、`result`（kind/path/fileName/bytes/tiles/sha256/version/zooms/files/totalUncompressedBytes/warnings）。
- `outputSpec`：`format drone-pack|mbtiles|workspace-only`、name、version、keepWorkspace、zooms、可选 style。默认 drone-pack、keepWorkspace=true、qps=3、size=1024、retries=5、zooms=[3,15]。前端只让用户填写成品名称；缺失 `version` 时服务端自动使用本地时间戳（`YYYY-MM-DD-HHmmss`），仍满足 manifest 契约。
- `error` 是 `{code,message,field?,retryable?,stage?}`；`errorPhase` 区分 fetch/export，`completed_empty` 不是错误。

### 输入限制（`model.ts`，服务端强制）

- bbox 有限、经纬度范围合法（lng -180..180，lat -85.0511..85.0511）、min<max；面积下限 `1e-6 deg²`；最多 4096 个 z9 root、最多 24576 个理想 WMS 请求。第一步框选只提示超限；开始任务提交时硬性校验。
- qps 1..30；size 512/1024/2048；retries 整数 0..10；zoom 整数 0..22 且 min≤max；name/version 控制字符和长度校验。
- `resumeFrom`（旧接口/CLI 兼容）只允许 `workspaces/<文件名>.uomcap` 或等价单文件名并 `resolve` 防目录逃逸；检查 schema/source/bbox/size/qps/retries 一致，再复用该文件。
- `uniqueOutputPath(dir,name,.zip/.mbtiles)` 检查冲突后追加 `-2`,`-3`；`normalizePackName` 处理 Windows 非法字符和保留名；不静默覆盖。

### 生命周期

- `createJob` 要求 `auth.snapshot()` 已 `authenticated && mapAuthorization=ready` 且无 active；写入 queued 后 `launch`。
- `runJob`：先 `authorizing`（crawl 调 `ensureMapToken` 后再进入 fetching）；`crawlToWorkspace` 完成后写 fetch 状态并记 `job.fetch_completed`。若 `rootsWithData=0` → `completed_empty`，不导出；`workspace-only` 有数据时直接 completed；其它进入 `runExport`。
- `retryJob`：抓取失败/取消/中断且 fetch 未完成 → `resume=true`，只重试未完成 root；fetch 已完成且有数据、导出失败/中断/取消 → 只重新生成，不重抓。`error.retryable=false`（例如 `PACK_TOO_LARGE`）拒绝自动重试。
- `cancelJob`：置 `cancelling`、记录日志、abort signal；抓取在 root/limiter/sleep/HTTP 边界安全停下，当前 root 写 failed 检查点保留之前事务；导出 `worker.terminate()`，任务最终 cancelled 并保留工作文件。
- `shutdown`：服务关闭时把所有 active 标 interrupted/error code `JOB_INTERRUPTED`，保存后 abort/terminate，await handles。非优雅崩溃时下次 `JobStore.loadAll` 把磁盘非终态也标 interrupted 并返回 interruptedIds 记日志。
- 线上进度 `touch` 约 450ms 节流持久化；所有阶段/终态 `immediate` 原子写。内存 `records` 为最新真源，GET 用 `structuredClone` 输出。
- 导出在 `new Worker(new URL('../export/worker.ts', import.meta.url), {workerData})` 执行；主线程等 worker `done` 且退出码 0（确保 SQLite/lease 释放）后才清理工作文件，避免 Windows 文件句柄未关导致 unlink 失败。

## 6. 抓取流水线（`src/fetch/crawl.ts`、`wms.ts`）

- 枚举 bbox 覆盖的 z9 root（y→x）。`RateLimiter(qps)` 由 `fetchSupertileMask` 在**每组 WMS 请求前** acquire，故 QPS 约束真实请求节奏；token 刷新和 root 退避另行发生。
- 每组 6 组省代码层，`fetchSupertileMask` 对每次 `client.fetchBytes` 调 `onHttpRequest`；全局 `actualHttpRequests++`，每组的 `onGroup` 带 HTTP 状态、content-type、字节数、耗时、宽高与成败，失败还带真实 `message`（不含凭据），写结构化日志（不写带 token 的 URL）。一次群组失败只 `onGroup` 一次（`reported` guard），HTTP 200 JSON `code=401` 仍识别为 token 失效。
- `fetchWithRetry`：每次 root 尝试由 `onAttempt` 记 rootAttempts；401/403（HTTP 或 200 JSON code=401）最多只强制刷新一次 token 再试；其它可重试错误整 root 重来，`retries` 是重试次数（含 token 刷新重发），指数退避 `min(30s,1s*2^(n-1))+0..249ms`；不可重试 `rejected` 直接失败。`WMS_PNG_DECODE_FAILED`（PNG 解不了，如不支持的位深/非 PNG）固定 `retryable=false`：不进入退避循环、不增加 `retries`，该失败 root 的 `rootAttempts` 只记首次尝试；不会像旧实现那样把本地解码错误当网络错误空重试 6 次。`CrawlRootError.retryable` 会传回 JobRecord，UI 不再展示可重试。
- `UomClient.fetch` 用 `AbortSignal.any([callerSignal, AbortSignal.timeout(...)])`，取消不会被 timeout 覆盖；用 `DOMException AbortError`，limiter/sleep 可取消。外层信号与内部 lease-lost 信号合并。
- **矢量化/落盘（`uomcap:grid_version='2'`，2026-12-27 修复）**：`vectorizeMaskToGridRoots({size,mask,z:9,x,y})` 按 WMS mask 像素的真实 WGS-84 纬度/经度落进 2^18 等经纬网格，再按 `floor(gridX/512)` / `floor(gridY/512)` 聚合到 grid root。z9 瓦片 x 方向正好 512 个 GRID_STEP；y 方向一个 z9 tile（如武汉 417/209）覆盖约 879 个纬度行、跨 2–3 个 grid root（rootY 166–168），**绝不能把 z9 tileY=209 当 grid rootY**。每行 512×512 位图经 `bitmapToRects` 合并成矩形；一个 WMS tile 可写多个 `grid_roots`，相邻 tile 共享同一 grid root 时 `persistGridRootPatch` 先解码已有几何 OR 合并再写回，新增格数才计入本次 cells。`uomcap:grid_version` 写入 metadata；旧版无此标记（或 ≠'2'）的 `uom-wms` 工作文件：续传抛 `RESUME_WORKSPACE_OUTDATED`，`preflightDronePack`/`exportMbtiles` 抛 `WORKSPACE_GEOMETRY_OUTDATED`（提示重新抓取），不会悄悄混用或导出偏移的旧几何。
- 每 root（事务内）：有数据则对每个 grid root patch 合并写 `grid_roots`，并 `putRootCheck('has_data')`；无数据仅 `putRootCheck('empty')`。`root_checks` 仍用 z9 XYZ tile 坐标（续传/重试单位），`grid_roots` 用等经纬网格块坐标，两套 y 不同编号不可混用；`seedRootChecksFromLegacyGrid` 只在 `root_checks` 为空时迁移旧文件，避免再把 grid block 行反灌成 tile 检查点。失败/取消写 `root_checks.status='failed'` + error_code，抛 `CrawlRootError`（含 root、code、partialProgress）或中止异常。
- 成功后 `markCompleted` 并 `phase:'done'`。`CrawlProgress.phase` 为 `authorizing|fetching|done`；`onProgress` 约 100ms 节流、root 完成强制发，失败/取消 catch 也会发最终进度，JobManager 因此记录真实最后计数。
- 续传：`resume=true` 必须文件存在，且 `uomcap:grid_version='2'`（旧抓取文件拒绝）。先验 metadata（`uomcap:source='uom-wms'`、bbox 容差 1e-9、size、可选 qps/retries）不一致抛 `RESUME_BBOX_MISMATCH`/`RESUME_PARAM_MISMATCH`。已有检查点为 has_data/empty 的 z9 tile 跳过且计入 done/rootsWithData/rootsEmpty；`cells` 汇总全部已有 `grid_roots.cell_count`（grid root 与 tile 不是同一坐标，不能按 tile 坐标过滤）；failed 或未检查 root 重试，新 tile 的 patch 与已有网格块 OR 合并；再次续传 0 请求。
- `acquireLease(owner=随机 uomcap:pid:uuid)` 后，每 `LEASE_HEARTBEAT_MS`（TTL 30s 的 1/3）调用 `renewLease`；renew 0 行视为 lease 丢失，abort 任务并 `WORKSPACE_LEASE_LOST`。finally 释放自己的 lease、关 DB、清 interval。
- `wms.ts` 六组省代码不变（120000…650000 分组，style `QGSFKYFW:shifeikongyu`，`srs=EPSG:3857`，`format=image/png8`，transparent）。**`buildWmsPath` 的 bbox 必须来自真正的 EPSG:3857 米制坐标**：`tileToMercBBox` 返回 ±20037508.342789244 范围内的米（x 向东增、y 向北增，半开瓦片换算）。历史实现直接返回 `x * 256 * 2^z` 像素坐标且 y 方向反了，真实 UOM 对越界 bbox 仍回 HTTP 200 + 687 字节全透明 PNG，造成“抓取在 root 失败：unsupported PNG bit depth 1”的误诊；2026-12-27 已修复并用真实账号验证。真实上游有数据时返回 8-bit 调色板 PNG，空图层返回 1-bit 调色板 PNG（PLTE 2 项、tRNS 全 0、1024×1024 约 687 字节），二者都必须能解码。`decodePng` 现支持非隔行 1/2/4/8-bit 灰度/调色板/RGB/灰度+Alpha/RGBA、PLTE+tRNS、全部 5 种过滤（16-bit 和隔行仍明确不支持）；解码失败包成 `UpstreamError{code:'WMS_PNG_DECODE_FAILED', retryable:false, kind:'invalid-response'}` 并带原始原因。真实账号验证中 `UomClient` 无条件覆盖 Referer 为 `${base}/` 未阻塞抓取，保留现状。
- 任何非 canceled 的根失败会中止任务为 `fetch_failed`；不存在跳过失败 root 继续跑的逻辑，重试由用户/调用方从检查点继续。

## 7. 工作文件与租约（`src/core/workspace.ts`）

- schema v1 保持兼容：`metadata`、`uomcap_task`、`uomcap_review`、`uomcap_leases`、`tiles`、`grid_roots`，并新增 `root_checks(root_x,root_y,status,attempts,updated_at,error_code,PK(root_x,root_y))`。**两套编号不可混用**：`grid_roots` 的 `root_x/root_y` 是 2^18 等经纬网格的 512×512 块坐标（渲染器/`workspaceBounds`/demo/import MBTiles 都按此解释）；`root_checks` 的 `root_x/root_y` 是 WMS 抓取的 z9 XYZ tile 坐标。2026-12-27 前抓取的 `uom-wms` 文件把 z9 tileY 写进 `grid_roots.rootY`，是错误几何；新版以 `uomcap:grid_version='2'` 区分并拒绝旧文件导出/续传。旧版 demo/import 文件不受影响。
- `inspectWorkspace` 返回旧字段及 `rootChecks:{hasData,empty,failed,total}`；网格编码仍为每矩形 4×uint16LE `[x0,y0,x1,y1]`（8 字节），`GRID_LEVEL=18`、root 512×512 cell。旧工作文件没有 root_checks 时 hasData 以 gridRoots 兜底显示。
- `renewLease` 现在检查 changes>0，否则抛 `workspace lease lost`。抓取 renew；导出 worker 也 acquire/release lease 后读 DB。`acquireLease` 仍要求 TTL 未过且 owner 不同则报错。
- `putRootCheck` 在事务内与 grid geometry 同提交；失败检查点写在事务外单独 SQL，所以即使当前 root 失败，前面成功 root 已持久化。`uomcap_bbox` 仍是请求范围，实际几何包含完整边界 root。

## 8. 导出、校验与 App 契约

### Drone Scanner 离线包

- `preflightDronePack` 先算 `wcs bbox→GCJ 四角包围` 每级候选瓦片数与总候选；`renderer.empty` 抛 `WORKSPACE_EMPTY`。`PACK_LIMITS`：App 上限 entries 80,000、解压总量 300MB、单条目 8MB；当前 classic ZIP writer 实际上限 65,535 条（=> 最多 65,534 瓦片 + manifest），预检会提前用 `PACK_TOO_LARGE` 拦截并建议缩小范围/降低 maxZoom。实际写入时还按真实 PNG 字节数复核单文件和总数。
- 渲染仍是 256×256、2×2 超采样 GCJ→WGS 反查 2^18 网格、默认 fill `#7393F4F1`（α=0x73）、stroke `#FF3FA3B0`，空瓦片省略；`style.strokeWidth` 只写 manifest、不改变当前栅格描边粗细（已知近似）。实现已从 `drone-pack.ts` 的逐子像素暴力循环迁到 `render/styled-tile.ts:StyledTileRenderer`：
  - `GridRenderer` 构造时为每个 root 建 512×512 位图（`Uint32Array`），`covers()` / `coversCell()` 为 O(1)，不再每采样点线性扫约 500 个矩形；
  - 每个瓦片先在 17×17 粗网格上精确求 `gcj02ToWgs84`，其余采样点双线性插值（误差约 1e-9°），靠近网格单元边界或低 zoom 时回退精确逆变换；z≥13 先按像素中心分类，远离边界的像素直接得 0/4 命中，仅边界像素展开 4 个子采样；
  - PNG 解码增加 filter 0 整行拷贝和 8-bit RGBA 直出快路径，读回校验显著变快。
  - **性能实测（2026-12-27，本机单线程，真实工作区副本）**：原实现的真实取消任务 45.9 秒只处理 226/26,175 个候选（估算约 1.5 小时）；优化后完整导出 z3–15：26,175 候选 → 13,248 张非空瓦片、4,510,275 字节，**总计 51.0 秒（含读回校验）**；z15 单瓦片渲染约 1.2–2.7ms（旧算法约 120–150ms，部分空白/稀疏情形 300ms+）。与旧算法逐字节对照：真实工作区 z3–z15 的 29 个抽样瓦片全部一致；`test/render.test.ts` 另用 demo 工作区覆盖 13 个瓦片（含空白/边界）。**注意**：该次真实工作区副本的几何本身是旧矢量化错位 15° 的结果，上面的耗时/逐字节一致只证明渲染优化本身，不代表导出地理位置正确；地理位置由 `vectorizeMaskToGridRoots` 的回归测试（边界落在 z9 tile 真实经纬度、导出 bbox 与 z15 行号在 30–31°N/13393–13517）验证。
- `exportDronePack` 目标默认不覆盖（已存在 `OUTPUT_EXISTS`）；先写 `<output>.<pid>.<uuid>.part`：`FileZipWriter` 将 local header+deflate 数据直接 `writeSync` 到 fd，只在内存保留 central directory 小元数据，不累积全部瓦片。写 manifest 后 fsync/close。
- 读回校验 `verifyDronePack`：解析 EOCD/central、拒绝加密/不支持压缩/重复/不安全路径、逐条目 inflate + CRC + 解压长度检查、检查 manifest 严格 schema、tileSize=256、crs=GCJ02、bbox、style、layers 非空/id 唯一/安全 dir、所有 tile 路径合法且 zoom 在层声明内、PNG 256×256、实际瓦片数、每层实际 zoom 最小/最大必须等于声明、总解压/单文件上限。通过后才 `renameSync(part, output)`，并返回 `sha256`+`verification`。
- `validateManifest`（`export/manifest.ts`）是严格版：schema/name/version、crs（生成包仅 GCJ02，验证 App 旧包可 allowWgs84）、tileSize、zooms 整数 0..22 且 min≤max、bbox 有限合法、style 颜色/#RRGGBB|#AARRGGBB/宽 0..20、layers 非空/ID 正则/目录安全/唯一/zoom 不越包范围。
- Worker 上报 `exporting`（scanned/planned/tilesDone/bytesWritten）与 `verifying`（verifyDone/verifyTotal），主线程映射为任务状态 `exporting`/`verifying`。`PACK_TOO_LARGE`、`PACK_MANIFEST_INVALID`、`PACK_VERIFY_FAILED` 等非重试错误不展示重试按钮；临时 `.part` 在失败后清理，不会暴露给下载。

### MBTiles 与导入

- `exportMbtiles` 仍生成标准 metadata+tiles（TMS y），默认 z0..14，白/alpha mask；现在先写 `.part`，成功关闭/VACUUM 后 rename，返回真实 bytes，支持 `overwrite`（默认 false）和 onProgress。它在 worker 中执行，不阻塞 HTTP 事件循环；不适用 drone-pack 的 80k/300MB 预检。
- `importMbtiles` 逻辑未改：自动选 z12/最大≥9、256 PNG→2^18 网格→roots→工作文件，source `import:mbtiles`。HTTP 上传仍留在服务主线程（这是本地低频路径，未移 worker），`.uomcap` 上传检验 schema 后复制；上传原文件留在 imports/。

### 与 Android 的共享契约

- 工具输出 zip：`manifest.json` + `suitable/<z>/<x>/<y>.png`，schema=1、tileSize=256、crs=GCJ02、layers `[{id:'suitable',dir:'suitable',zooms:[min,max]}]`、WGS84 bbox、GCJ02 瓦片。
- 固定工具样例：`app/src/test/resources/fixtures/uom-tool-demo.zip`（demo 工作文件 z6..9 导出，4 瓦片）；根工程 `app/src/test/java/.../UomToolPackContractTest.kt` 用 `java.util.zip.ZipInputStream` 读取并调 `AirspaceManifest.parse`，检查 manifest/layers/zoom/安全路径/PNG 签名与 256 尺寸/上限。它是 JVM 契约回归，仍**不等于 `PackStore.importZip` 真机验收**。
- App `PackStore` 限制 80k/8MB/300MB，重复导入会新增 packId、不按名替换；用户仍需把 zip 人工传到手机并在图层设置导入、手动打开“适飞空域”开关。低 zoom（< nativeMin）无 GCJ 瓦片；WGS84 旧包范围外不 overzoom。真实对齐/边界风险需真机验证。
- **传 zip 到手机的真机坑（2026-12-27，Honor MagicOS / BKQ-AN00 / Android 16 实测；MagicOS 11.0.0.117 再次复现）**：文件已真实存在于 `/sdcard/Download/QQ/UOM适飞空域-...zip`（4,510,296 字节）并可由 `contentResolver` 读取，但 `content://media/external/file` 的 `Download/QQ/` 只有另外 9 条记录、没有 zip；系统 DocumentsUI 的“下载内容”目录只显示这 9 项，ZIP 完全不出现（不是灰色不可点）。此时 App 发出的 Intent 已是 `ACTION_OPEN_DOCUMENT + CATEGORY_OPENABLE + type="*/*"`、不带 `EXTRA_MIME_TYPES`（曾临时改成自定义契约验证后已回退）。执行 `adb shell content call --uri content://media --method scan_file --arg <zip绝对路径>` 后 MediaStore 出现 `mime_type=application/zip`，选择器立即显示该 zip（`ZIP 归档文件`，行 enabled/clickable=true）。结论：App/SAF 无法让未被系统索引的文件出现，不能靠改 MIME 或让用户手动 scan_file 根治；**App 侧已改为不依赖该索引的导入路径**——① `MainActivity` 处理分享 `ACTION_SEND(_MULTIPLE)` 与 `ACTION_VIEW` 的 content/file URI（`AirspaceExternalImport` 异步导入、自动选用新包）；② 「图层设置→导入→从文件夹查找 zip」用 `OpenDocumentTree` 授权具体文件夹后枚举 zip；③ 原系统选择器保留，取消/空白时 Toast 指引另两条路。用户文档（根 README、工具 README）只写用户可操作的办法与提示，MediaStore 原因、adb/content call 证据和实现细节只记在开发文档（根 `docs/AGENTS.md` §9、本文）。

## 9. 日志与诊断（`src/logging`）

- `logging.json` 在 `<dataDir>`，默认不存在=关闭。`DiagnosticLogger.init()` 读取；`setEnabled(true)` 落盘后首次打开 `<dataDir>/logs/uom-<ISO>-<pid>-<seq>.jsonl`，写 `logging.enabled`；关闭写 `logging.disabled`、fsync/close 后不再写；不删除已有日志。
- `GET /api/v1/logging` 返回 `updatedAt`（本次开启时间）与 `currentFile`（正在写入的 JSONL basename），抽屉用它们展示“记录中 / 开始于 / 当前文件”；关闭时两者为 null。抽屉内也直接提供 `LoggingToggle`，开启后立即补拉事件并每 2 秒轮询刷新。
- 同 dataDir 的 CLI 与 Web 都通过 `refreshStateIfNeeded` 最多每 500ms 重读开关，默认关闭时热路径只做布尔检查，不创建文件/目录。Web 开关修改立即生效；CLI fetch 持有 logger，web 里改状态可被后续事件感知。未显式开启时绝不写日志。
- 每条事件公共字段固定 `ts`(ISO带时区) + `schemaVersion:1` + `level` + `runId` + `flowId` + `jobId` + `scope` + `event` + `elapsedMs` + `result` + `errorCode` + 脱敏上下文。进程 runId 随启动变化，flowId/jobId 跨重启关联业务。
- 日志事件覆盖：logging enabled/disabled/cleared；auth flow/captcha/SMS/login/session restore/map authorization/SSO 三段/token refresh；job created/started/fetch_completed/retry/cancel/interrupt/export_verified/completed/failed；crawl authorizing/root attempt/retry/completed/failed/persist_failed；每组 WMS completed/failed/unauthorized 的 rootX/Y、attempt、groupIndex、HTTP、contentType、bytes、durationMs、width/height；导出/校验结果路径、tiles、bytes、sha256。状态轮询不记录；高频率由 UI 500-1000ms 轮询自然抽样，抓取进度 callback 约100ms节流、持久化~450ms。
- 轮转默认 10MB，保留14天，命名排序；`listFiles/readFile` 只认 `uom-*.jsonl`；`clearLogs` 先 close 当前句柄（轮转），再 unlink 旧文件，后续事件开新文件；开启状态会写 `logging.cleared` 到新文件。写失败经 `onFailure` 和 stderr 只提示一次“日志不可写”，不抛到业务。
- 活跃标记 `.active-<runId>.json` 在 ensureOpen 写，正常 shutdown 删除；下次开启如发现已死 PID 的旧标记，记 `runtime.started` + `runtime.previous_unclean`（不把并发存活 CLI 误判）。
- `redact.ts`：key 命中 token/ticket/cookie/authorization/password/secret/captcha/smscode/dcode/icode/auth.json/image/base64 必隐藏，`hasSessionToken/mapAuthorization/...` 布尔/枚举元数据保留；phone 掩码 `138****8000`；字符串再删 URL token 参数、Bearer、手机号、data:image base64。`diagnostics.ts` 对预览/导出再把 homedir→`[HOME]`、dataDir→`[DATA_DIR]`，写临时 zip `diagnostics/uom-diagnostics-*.zip`（events.jsonl + README + meta.json），不含凭据/offline pack；raw log 只允许本机查看。
- 注意：真实错误文案不能直接作为日志上下文字符串塞入；应走结构化 errorCode/status。`normalizeAuthRejected` 等会调用 `safeErrorMessage` 防 token/手机号泄露。

## 10. 前端（`web/src`）

- `App.vue` 的 `workspaceReady = auth.authenticated && auth.mapAuthorization==='ready'`；仅此条件渲染 `WorkbenchView`，否则 `LoginView`（不会同时有地图/工作台按钮）。`bootstrap()` 用 `/auth/state?verify=1` 做入口探测，取 logging/workbench/jobs；加载/致命错误有独立页面；Toast 全局。`main.ts`、`App.vue`、`ThemeToggle.vue` 调 `theme.ts:initTheme()`。
- **日/夜间主题（`theme.ts`）**：`themeState.resolved` 驱动 `html[data-theme="dark"]`/`.dark`/`color-scheme` 与 `meta[name=theme-color]`；首次加载跟随 `prefers-color-scheme`，系统变更在用户未手动选择时自动跟随。`ThemeToggle` 显示当前模式对应的月亮/太阳图标，点击切到相反模式并写 `localStorage['uomcap.theme']`（`light|dark`）。`index.html` 在样式加载前内联读取同一选择设置 `data-theme`，避免首帧闪白。语义色仍沿用 Tailwind `--color-*` 变量：深色在 `html[data-theme=dark]` 覆写全部颜色/shadow；Tailwind 对 `bg-surface/92` 等透明修饰编译成静态 hex，所以 style.css 里有一组 `html[data-theme=dark] .bg-…\/N` 的 color-mix 覆写，修改/新增这类类名时必须同步补。`text-on-status` 用于成功/警告色块上的图标（深色下改为深墨色以保对比度）。地图 Canvas 通过 `--map-*` token 在主题切换时重绘背景/经纬网/框选；夜间栅格瓦片只在绘制阶段应用 `brightness(.78) saturate(.88)`，经纬网/框选不压暗。
- `store.ts` 单例 `reactive app`：auth/logging/workbench/basemaps/jobs/currentJobId/step(1..4)/draft。草稿存 localStorage `uomcap.draft.v2`（bbox/view/providerId/format/name/keepWorkspace/destinationId/zooms/qps/size/retries），绝无 token/Key/手机号；默认 view 为中国全国 `[104.2,35.9] / zoom 4.2`，加载时把 view/bbox 限制在中国范围，旧 `uomcap.draft.v1` 不迁移；logout 清草稿。登录、工作区 persisting/logging/destination/Key API 均经 `api.ts`（自动 Cookie/CSRF，CSRF失效重取 session 重试一次，typings ApiError.code/field/retryAfter）。
- `LoginView`：flowId→captcha加载骨架/失败点击重试/换一张；手机号失焦校验；短信倒计时/服务端429字段；登录阶段“验证账号”→“准备地图授权”；地图失败 panel 单独重试或退出；成功短暂成功态后等 app.auth ready 才由 App 切工作台。登录页右侧是 `ThemeToggle` + `LoggingControls`（同一个记录开关与“日志与诊断”按钮成组），诊断抽屉未登录即可打开（受本机浏览器会话保护，不依赖 UOM 登录）。登录过期提示不使用会随 `app.auth.notice` 反复透出的模板条件：由本地 `sessionExpired` 仅在挂载时若 notice=SESSION_EXPIRED 显示；用户点击发送短信时先清除，`generalError` 不再被它占用。
- `WorkbenchView`：顶部左侧品牌与明显的“任务记录”入口（带数量）、右侧 `ThemeToggle` + 日志开关/诊断按钮同组、用户信息+退出同组（运行中禁退出）；StepBar 四阶段；草稿 deep watch 节流存 localStorage（key `uomcap.draft.v2`，默认中国全国视图）；每 700ms 仅在 currentJob running 时 refresh；每30s refreshAuth；左侧 MapCanvas 是主工作区，右侧按 step 渲染 RangePanel/OutputPanel/JobPanel/CompletionPanel；HistoryDrawer/DiagnosticsDrawer 全局 teleport，均从屏幕左侧滑入。
- `MapCanvas`：原生 Canvas + ResizeObserver + Pointer Events + wheel + 键盘；主题切换时重绘并读 `--map-*` CSS 变量。默认 `pan` 模式拖拽平移，选择“框选”工具后拖拽矩形/四角 resize；拖拽期间用 window 级 pointermove/up/cancel 监听（避免指针离开 canvas 后丢失 up 造成粘滞/跳区），第二个 pointerdown 不会重置正在进行的拖拽。wheel 累积目标 zoom，用 150ms ease-out rAF 动画围绕鼠标点缩放，按钮/加减号同样走短动画；整数瓦片级别 `tileZ` 在当前小数 `zoom` 下的屏幕边长必须是 `256 * 2^(zoom - tileZ)`（`geo.tileScreenSizeAtZoom`，确保 `2^tileZ * tileScreen == 256 * 2^zoom`，跨 tileZ 边界连续；此前误写为 `tileZ - zoom` 会导致跨级时尺寸翻倍跳变）。新级别瓦片未就绪时优先绘制已缓存父瓦片再替换，避免缩放闪空。最小 zoom 4；视图中心、拖拽/缩放与四至输入均限制在中国范围 `CHINA_BOUNDS={minLng:73,minLat:18,maxLng:135.5,maxLat:54.5}`；后端 `validateBBox` 同范围硬校验（`BBOX_OUTSIDE_CHINA`）。内部分析/持久化统一 WGS84，`geo.ts` 在 provider.crs=GCJ02 时只在显示边界转换；当前目录里的天地图 crs=CGCS2000、OSM=WGS84，均按内部兼容处理。WGS bbox 与 view 以 WGS 存草稿；provider 切换不丢框选。无底图仍画经纬网并允许精确四至。provider 目录来自 `/api/v1/basemaps`，天地图矢量/影像带 base+label 模板，`{s}` 取 (x+y)%8；Key 只通过服务端保存/环境变量，provider unavailable 时明确显示原因、不暗回退 OSM；瓦片失败有限重试、状态可见、重试重置缓存。草稿只留 providerId/view/bbox，不写 Key。
- 展开面板统一用 `CollapsePanel`：不再使用 CSS grid 0fr↔1fr；由 Web Animations 对明确的像素高度（打开先量 `auto` 目标高度，收起从当前高度到 0）做 280ms/210ms 缓动，内容再叠加 4px 位移动画；`prefers-reduced-motion` 或没有 `animate` 时直接落终态；关闭时 inert/aria-hidden，并消费 `animation.finished` 的取消拒绝。触发按钮使用 `chevronDown` 并旋转 180°，不再用原生 `<details>`。
- `RangePanel`：标题“框选范围”，紧凑显示中心/面积/四至/Root/WMS 请求/耗时估算；四至有效与最小面积错误会阻止下一步，root/请求超过单任务上限只在第一步提示（不阻止），开始任务时 OutputPanel 再硬校验。输入限制在中国范围，错误文案为“仅支持中国境内范围”。精确输入折叠用 `CollapsePanel`。
- `OutputPanel`：主推 drone-pack 大卡；MBTiles/workspace-only 收在“其他格式”；保留策略、目标绝对路径、`/output/preview` 得到最终冲突后缀名、可编辑字段只有成品名称（无版本输入，`version` 由服务端自动生成）、折叠高级设置（各参数带简短释义）；开始前校验与服务端一致。动作摘要长句已删除。`JobPanel`：标题/阶段色、Fetch 的 `role=progressbar` 用 done/total 真实比例（失败不拉满），有数据/无数据/HTTP 请求/重试四项统计；生成/校验显示已生成瓦片、已写字节、校验条目；耗时/更新时间/ETA 样本不足显示计算中；取消、续传/只重试生成；错误 code/message；无暂停承诺。`CompletionPanel`：完成/空结果、下载、在文件夹显示、导入指引折叠、继续另一区域、保持登录（step1，不删凭据）与退出；空结果不显示 zip 下载，导出失败留在 JobPanel。
- `DiagnosticsDrawer`：按 identity（job/flow）与级别查询 `/logging/events`、复制 `/diagnostics/preview` 脱敏文本、导出 diagnostics zip、打开日志目录、查看原始文件、清理二次确认（说明轮转）；`HistoryDrawer` 未完成任务可点开，运行中阻止切换到另一个任务；`LoggingToggle` role=switch aria，全站同一个 app.logging 状态。事件列表由 `displayEvents` 计算 `{event, uid}`，uid=事件 JSON 的 FNV 哈希+重复序号，不以数组下标作 key：2 秒刷新插入新事件时旧 article/已展开详情保持原 DOM；`toggleEvent(uid)` 使用 uid。动画期间取消会抛 AbortError 的 finished 已 catch。
- 日志抽屉页面信息分区：状态区（“记录原始日志”开关/记录中开始时间/当前文件名/占用与轮转保留/数据目录）→“诊断与分享”（脱敏副本用于反馈问题；复制脱敏日志、导出诊断包均按需生成，不是总开关触发）→“事件”（默认折叠的 CollapsePanel 菜单；展开后直接读取原始日志 + 自动刷新 + 筛选；单条事件的“详情”也可折叠）→“原始日志文件”（同样默认折叠、带数量与箭头，展开后列出文件/查看；打开目录与清理按钮保留在标题行，点清理会自动展开以显示确认）。已删除顶部解释副标题；`LoggingControls` 封装开关+诊断按钮，登录页与工作台共用。遮罩使用 `bg-black/40~45` 而非会在深色反转的 `bg-ink`。

## 11. 测试与验证

在 `tools/uom_map_capture`：

```powershell
npm test             # node --test --test-isolation=none test/*.test.ts，34 例
npm run test:web     # vitest + happy-dom（pool=threads），15 例
npm run typecheck    # 后端 tsc
npm run typecheck:web
npm run build:web
node src/cli.ts selftest
```

根仓库 Android：

```powershell
$env:JAVA_HOME = "$env:USERPROFILE\.gradle\jdks\eclipse_adoptium-21-amd64-windows.2" # 本机已有 JDK 路径示例
.\gradlew.bat testDebugUnitTest
```

覆盖（当前通过）：

- Node 34 例：原 core/import/mock fetch 测试；`core.test.ts` 含 EPSG:3857 米制 bbox/y 方向/相邻无缝/`buildWmsPath` 断言、1-bit 调色板空白 PNG、1/2/4-bit 调色板全部 5 种 filter、1/2/4-bit 灰度、越界调色板索引，以及 **mask 矢量化按真实经纬度跨 166–168 网格 root**、单像素落格验证；`render.test.ts` 2（`covers` 位图与矩形逐项一致、`StyledTileRenderer` 与逐子像素精确逆变换参考实现逐字节一致）；`crawl-resume.test.ts` 7（除原有 5 项外，新增**端到端抓取+导出预检 bbox 位于 30–31.5°N、z15 行号在湖北范围**，以及**旧版无 grid_version 工作文件拒绝续传/导出**）；`logging.test.ts` 3、`export.test.ts` 2、`fetch.test.ts` 1、`import.test.ts` 1、`startup.test.ts` 2、`server.test.ts` 2 等原有覆盖保留。
- 前端 15 例：登录流程/错误反馈（含未登录打开诊断、SESSION_EXPIRED 在重新发送短信后消失）、阶段面板诚实状态、默认命名与根范围提示（第一步仅提醒、第二步硬校验）、中国范围限制、折叠面板箭头/高度状态、左侧抽屉、事件刷新节点复用与原始日志清理自动展开、主题跟随系统/手动持久化、地图拖拽与缩放锚定/瓦片尺寸跨整数级别连续性。
- Android JVM：当前 **62 例**（2026-12-27 日志系统改造后；含 `UomToolPackContractTest` 1，固定 fixture 只校验 zip/manifest/PNG 契约，不调 `PackStore.importZip`；详见根 `docs/AGENTS.md` 与 `docs/log-system-design.md`）。文件选择器契约试验曾整体回退，后续已改用分享/打开、文件夹枚举与系统选择器三条路径。
- **真实上游验证（2026-12-27）**：真实 UOM 账号登录、地图授权、WMS 抓取、真实工作区导出均已发生。诊断包显示原失败 `unsupported PNG bit depth 1` 的根因是 bbox 像素当米；修复后同一范围 9 个 root 全部 `has_data`，54 次 HTTP、0 重试。导出实测数据见 §8。随后对导出 zip 的 manifest/像素复核发现：zip 含 13,248 张非空 8-bit RGBA PNG（z15 覆盖率 88.5%，填色 alpha=115），但 manifest bbox 为 `[113.203125,15.46875,115.3125,16.5234375]`，z15 瓦片 y=14858–14958（15.46–16.53°N）；而任务 bbox 为 30.014–31.187°N、预期 z15 y≈13393–13517，全部 9,504 张 z15 瓦片都在预期范围之外，所以手机在湖北附近看不到蓝色区域。根因修复见 §6；修复后 `npm test` 34 例全过（新增坐标/导出 bbox/旧文件拒绝用例），但当前保存的 UOM 会话已过期（`SESSION_EXPIRED`）且旧工作文件已按保留策略删除，**尚未用真实账号重新抓取复验**。天地图 Key 配额、Android 真机 `PackStore.importZip` 完整闭环、腾讯底图叠加对齐、跨平台 ACL 仍未人工签收；不得用单测全绿替代这些验收。旧导出 zip `UOM适飞空域-2026-12-26-180923.zip`（SHA-256 `dc14f784…`）为错位包，应作废，重新登录→新建任务→重新抓取导出；旧手机内已导入的包也应删除。

## 12. 已知边界 / 后续注意

1. **App 真机导入与叠加仍未验收**：固定 fixture 只验证 manifest/zip JVM 契约；2026-12-27 在 Honor MagicOS 16 上先因 MediaStore 未索引 zip 导致文件选择器不显示（见 §8 共享契约最后一条）；执行 `scan_file` 后旧 zip 已出现、行 enabled/clickable，但该旧 zip 地理位置错误（15–16°N，见 §6/§11），导入后在地图上也没有正确叠加。**“新版本重新抓取 → 导出正确位置 zip → 真机选中 → PackStore.importZip → 打开图层开关 → 地图蓝色区域出现在框选范围”全链路仍未签收**；另外 Map 图层默认 `airspaceVisible` 为空，导入只绑定包不会自动打开开关，需在图层菜单手动打开「适飞空域」。不要用 API/JVM 测试替代。
2. **暂停是 P2 未实现**：当前只有取消、续传、任务中断恢复；“保持登录（挂起）”不代表暂停，关闭终端会中断，重启后需用户点“继续”。
3. **临时失败与不可重试导出**：`PACK_TOO_LARGE` 等预检拒绝 `retryable=false`，UI 不给重试按钮；用户需返回选择输出调小 zoom/换范围新建任务。没有从已抓取工作文件 UI 重新导出并更改导出参数的一键入口（CLI 可 `export`），可作为后续改善。
4. **App 边界/布局**：GCJ 四角包围不扩边、2×2 采样/1px 邻域描边是近似；低 zoom 无 GCJ 瓦片；`strokeWidth` 仅 manifest 元数据；真实对齐需真机。
5. **ZIP 上限**：`FileZipWriter` 是 classic ZIP（无 Zip64），实际最多 65,535 entries，严格小于 App 的80,000；超限在预检/写入拒绝。
6. **WMS Referer**：`UomClient.fetch` 仍无条件覆盖 `Referer` 为 `${base}/`；2026-12-27 真实账号 WMS 抓取在该行为下成功，不再是阻塞项，若后续上游策略变化仍优先检查此处。
7. **性能**：导出渲染已在单 worker 线程内大幅优化（实测全量 51 秒，见 §8）；`GridRenderer.maskCache` 仍无淘汰上限（worker 内短命，单任务进程结束即释放）；导出校验仍读回并完整解码每张 PNG（已加快路径，但大范围 ZIP 校验仍有成本）；MBTiles 导出同 worker；上传导入使用主线程（低频本地操作）。除本次真实工作区外，极大/碎片极多的范围耗时仍需按实际样本评估。
8. **真实网络与凭据**：`basemap.json`/`auth.json` 明文本机；Key 请求在浏览器直连天地图；不把 Key/URL 写入草稿/日志；windows 0600 不等于 ACL。`data/` 不提交。
9. **文档与 ignore**：根仓库与子模块的 `/docs/` 自 2026-12-27 起按用户要求纳入版本跟踪（已从两处 `.gitignore` 移除），主 README、子模块 README/architecture、根 AGENTS 与改造方案均随仓库提交/推送；不得把真实密钥、口令、原始登录数据写入其中。**README 只面向最终用户，docs 只面向开发者；修改前先按根 `docs/AGENTS.md` §0 判断受众。** README 只保留安装/启动、操作入口、用户可见结果、首次使用建议、必要前置条件、常见注意事项及解决办法；用户可见的日志/诊断功能只写怎么用和隐私提醒。禁止写测试/mock/自检/验收、测试用例数/覆盖率/性能测量、开发调试方法/logcat/adb、日志字段/格式/日志文件命名/轮转/日志路径、模块/API/状态机/实现原理、重构历史、TODO、工程缺陷与开发限制，也不设“已知限制”栏目。上述内容和应用实现相关的验收状态只放开发文档（本文件、根 `docs/AGENTS.md`、`docs/log-system-design.md`、`docs/uom-workbench-redesign.md`）。
10. **开发规则**：新增算法放 `core` 并加 Node 测试；上游协议改 `fetch/*` 并加 mock；导出/契约改 `export/*` + `manifest.ts` + fixture + Android 契约；Web 改 `src/web/server.ts` 与 `web/src` 并加 API/组件测试；用户可见文本中文并保持 README 与实现同步。不要重新引入 Nuxt/旧 `page.ts`/`npm run web`。
