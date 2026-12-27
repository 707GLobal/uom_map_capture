# uom_map_capture

UOM 适飞空域本地工作台：独立登录页、地图框选、四步抓取/导出流程、Drone Scanner 离线包生成与校验、可恢复任务、受控诊断日志。也可以导入已有 MBTiles / `.uomcap`，或使用 CLI 导出通用 MBTiles。

要求 **Node.js ≥ 22.13**。前端依赖只用于构建/开发，运行时不启动 Nuxt 或 Vue 服务端。

实现模块、状态机、数据契约、日志事件与已知边界见 [`docs/architecture.md`](docs/architecture.md)。

> **首次使用建议**：先选择小范围、较低 QPS；请遵守 UOM 数据条款，不要公开分发原始数据或导出包。

## 安装与启动

```powershell
cd C:\Users\User\AndroidStudioProjects\Drone_scanner\tools\uom_map_capture
npm install
npm run build:web
npm start
```

- 正式入口是 `npm start`，等价于 `node src/cli.ts web`；前端产物在 `dist/web/`，由同一个本机 HTTP 服务托管。
- 在交互式终端里，服务**成功监听后**才自动打开系统默认浏览器，且一次启动只打开一次。
- 无法自动打开时，终端始终打印地址，通常为 <http://127.0.0.1:4173>。服务只监听 `127.0.0.1`，**保持终端打开**；关闭服务会中断运行中任务，重启后可在任务记录中继续。
- `--no-open` 或 `UOMCAP_NO_OPEN=1` 禁止自动打开。无 TTY 的环境不会尝试打开浏览器。
- 端口被占用时不会打开错误页，终端会提示用 `--port <其他端口>`，例如 `npm start -- --port 4174`。
- `--data <目录>` 或 `UOMCAP_DATA_DIR` 可切换数据目录；每个数据目录各自保存凭据、任务、日志开关和输出。
- `npm run dev:web` 只用于前端 HMR；同时另开终端运行 `npm run dev:server`（固定在 4173）作为 API。

首次运行前如果 `dist/web` 不存在，根路径会返回 503 并提示先执行 `npm install && npm run build:web`；CLI 的 inspect/export/demo 等命令不受影响。

## 工作台流程

### 1. 独占登录

- 有效登录且地图授权就绪后，刷新页面会直接进入工作台；未登录、已退出、会话过期时只显示登录页，不暴露工作台侧栏或地图。
- 手机号失焦校验、图形码加载/失败重试、发送短信倒计时、提交 loading 与字段级错误都在页面上就近显示。多个标签页各有独立登录流程 `flowId`，不会互相覆盖图形挑战。
- 登录接口只确认账号；随后“正在准备地图授权”调用地图授权接口。账号成功但地图授权失败时，页面提供**只重试地图授权**或退出登录，不会假装已可用。
- 原始登录凭据只保存在服务端当前数据目录的 `auth.json`，不会返回浏览器，也不会写入诊断日志。`auth.json` 不进入任何离线包或诊断包。
- 运行中任务存在时禁止退出登录。

### 2. 四步工作台

1. **框选范围**：地图为主工作区（桌面最小高度 560px），默认定位中国全国视图（中心约 `104.2°E, 35.9°N`、zoom `4.2`，草稿 key `uomcap.draft.v2`）。默认是**平移工具**，按住拖拽即可移动地图；点「框选」后拖拽绘制范围、拖动四角调整。仅支持中国境内（`73–135.5°E / 18–54.5°N`）范围，框选、拖动四角、缩放/平移和开始任务都会限制，国外数据不会被抓取。默认推荐天地图 WMTS（矢量/影像 + 注记），没有 Key 时明确显示“底图不可用”，仍可用无底图网格或“精确输入四至”完成 WGS-84 框选；没有静默回退到 OSM。OSM 只在“底图来源”里由用户显式选择。拖拽使用 window 级 pointermove/up/cancel，滚轮/按钮缩放使用围绕鼠标的短动画并优先复用父瓦片；瓦片屏幕边长按 `256 * 2^(zoom - tileZ)` 计算，跨整数级别连续。触摸 Pointer Events、键盘方向键/加减号/空格/Esc 均可用。底部常显底图状态、重试、署名与坐标系。
2. **选择输出**：默认且主推 Drone Scanner 离线包 `.zip`；MBTiles 和“仅保存工作文件”收在“其他格式”。选择保留策略（默认保留工作文件）与保存位置（显示真实绝对路径；自定义目录只能来自服务端原生目录选择器，浏览器不能任意指定路径）。高级设置默认折叠，展开后参数带简短释义：QPS=每秒请求数、重试次数=失败后重试轮数、Supertile=单张瓦片边长、Zoom=导出瓦片级别范围。界面只填成品名称；默认名称精确到秒，同名自动加后缀，manifest 的 `version` 自动生成，不需要用户填写。
3. **抓取与生成**：分开展示授权、root 抓取、渲染打包、读回校验。实时显示已检查 root、有数据/无数据、实际 WMS HTTP 请求数、重试次数、已生成瓦片、已写字节、耗时/更新时间与剩余估算；失败不会把进度拉满。
4. **完成**：成功展示成品名、大小、实际路径、有效 root/瓦片数/Zoom、SHA-256 与校验通过（技术信息可折叠）；提供下载、在文件夹中显示、导入 App 指引（折叠）与“继续抓取另一区域”。“保持登录（挂起）”只表示关闭完成提示并回到工作台，不表示暂停网络请求。空结果显示“未发现可导出的空域数据”，不生成成功包；导出失败只提供“只重试生成”。

范围上限由服务端强制：至少约 `0.000001 deg²`，单任务最多 4096 个 z9 root（约 24576 次理想 WMS 请求）；第一步框选只提示超限，开始任务前才硬性校验；QPS 1–30，默认 3；supertile 512/1024/2048；重试 0–10；zoom 0–22。默认导出 zoom 为 3–15。界面只填写成品名称；默认名称带本地日期和时间（精确到秒），同一秒内重名时再自动追加 `-2` 等后缀。manifest 仍需要的 `version` 由服务端自动使用同一时间戳，不需要用户填写。大范围或降低 maxZoom 前就会被预检拦截；实际导出还会按 App 的 80,000 条目 / 300 MB 解压总量 / 单文件 8 MB 限制计数（当前 ZIP 写入器对总条目数另有更保守上限）。

### 3. 配合 Drone Scanner 使用

只有 **`drone-pack` 的 `.zip`** 能给 Drone Scanner 导入。`.uomcap` 是内部工作文件，`.mbtiles` 是通用 GIS 瓦片；两者都不能直接导入当前 App。

1. 在工作台选择 Drone Scanner 离线包并开始任务；默认保存到 `<dataDir>/exports/`，同名不覆盖，自动追加 `-2`、`-3`。
2. 完成后点“下载 App 包”作为额外副本，或把保存路径中的 zip 传到手机。**传输提醒**：部分 Android 文件选择器（实测 Honor MagicOS 的“下载内容”）只显示系统已经建立索引的文件；直接把 zip `adb push` 到 `/sdcard/Download/` 后可能暂时看不到它，这不代表包不能用。优先用手机浏览器、QQ/微信的文件接收或手机文件管理器复制；也可以从文件选择器的“手机存储/本机存储 → Download → 对应目录”进入。如果确实用 adb 传输，可在手机已授权时执行一次媒体扫描再导入：
   ```powershell
   adb shell content call --uri content://media --method scan_file --arg "/sdcard/Download/你的离线包.zip"
   ```
3. 打开 Drone Scanner：**设置 → 图层设置 → 适飞空域 → 导入**，选择该 zip。
4. 回到地图，点左上角图层按钮，打开「适飞空域」开关。

> **位置核对提醒（2026-12-27）**：旧版抓取曾把 Web Mercator 的 z9 瓦片行号误当成等经纬网格行号，导致 30–31°N 的抓取数据被导出到约 15.5–16.5°N（可检查 zip 内 `manifest.json` 的 `bbox` 是否与所选范围相交，或看 z15 瓦片行号是否在约 13393–13517；落在约 14858–14958 的是错位包）。旧包在框选区域不会出现蓝色，请删除手机里已导入的旧包，更新代码并重新登录后**新建任务重新抓取、重新导出**（旧工作文件会提示过期，不能续传或只重试生成）。导入新包后还要确认回到地图已打开「适飞空域」开关（默认关闭，导入只绑定数据包）。

## 底图与 Key

- 天地图 Key（`tk`）可在工作台地图右上角底图设置的密钥面板填入，保存在当前数据目录的 `basemap.json`（创建时按 0600 模式写入，Windows 上需依赖数据目录 ACL，不写浏览器草稿/日志）；也可用环境变量 `UOMCAP_TIANDITU_TK` 提供。
- `basemap.json` 仅在设置时创建；Key 不提交仓库。请求 URL 会由浏览器直接发往天地图，因此不要分享带 Key 的浏览器网络记录。
- 未配置 Key 时天地图 provider 显示不可用，仍可无底图框选；OSM 是可选回退，公共瓦片无 SLA，不要批量预取。替换底图不会改变 UOM 的登录/WMS 网络与授权链路。

## 任务、续传与中断

- 任务元数据保存在 `<dataDir>/jobs/<jobId>.json`。阶段为 `queued → authorizing → fetching → exporting → verifying → completed | completed_empty`；失败独立为 `fetch_failed`（抓取未完成）/ `export_failed`（已抓到但生成失败）/ `failed`，运行中可取消，服务关闭后标为 `interrupted`。
- 每个 root 完成或确认无数据都会写 `root_checks` 检查点。失败/中断/取消后“重试未完成部分”只重试失败或未完成的 root；已经成功且无数据的 root 也不重复请求。续传会校验来源、bbox、supertile 尺寸、QPS、重试次数一致。
- 抓取期间按 lease TTL 的约 1/3 续租；取消只在当前 root 边界保留完整事务。导出/读回校验在 worker thread 中执行，先写 `.part` 临时文件，通过校验后才原子重命名；临时文件和半成品不会出现在下载/完成结果里。
- 当前版本不提供“暂停网络请求”；“保持登录（挂起）”不是暂停。关闭浏览器页面不会取消任务；关闭终端/服务会中断。
- 默认保留工作文件；选择“仅保存成品包”时只有成功校验后才清理中间工作文件。空结果不会被自动导出成 zip。

## 日志与诊断（默认关闭）

- 登录页和工作台顶部、抽屉内共用同一个“记录原始日志”开关；**它只控制原始日志是否记录，不会生成诊断包**。只有用户在浏览器显式开启后才写日志；诊断包仅点击“复制脱敏日志/导出诊断包”时按需生成。开关保存在 `<dataDir>/logging.json`，刷新/重开浏览器/重启服务保持；同一数据目录的 CLI 与 Web 读取同一开关。
- 日志写入 `<dataDir>/logs/uom-*.jsonl`，UTF-8 JSON Lines，默认单文件轮转 10 MB、保留 14 天。关闭开关不删除旧日志；关闭后不再记录。日志写入失败只提示一次“日志不可写”，不会让抓取/导出失败。
- 事件公共字段含 `ts/schemaVersion/level/runId/flowId/jobId/scope/event/elapsedMs/result/errorCode`；覆盖登录各阶段、地图授权三段 SSO 与 token 刷新、root 重试、6 组 WMS 结果、导出/校验、任务取消/中断/恢复。状态轮询不记日志，高频事件节流。
- 手机号只写掩码；图形/短信验证码、session/map/pub token、ticket、Cookie、Authorization、验证码图片绝不记录；WMS 带 token URL 不原样落盘。
- 顶栏和“日志与诊断”抽屉内共用一个开关：开启后立即写入并显示“记录中 / 开始时间 / 当前文件名”，关闭即停止写入，已有日志保留。文件名形如 `uom-<启动时间>-<pid>-<序号>.jsonl`，轮转时序号递增。
- 抽屉里的“事件”是默认折叠、带箭头展开动画的菜单；内容不是二次同步的数据，而是直接读取原始 JSONL 日志；记录开启且事件展开时每 2 秒自动刷新。原始日志仅保存在本机；需要对外反馈问题时使用“诊断与分享”里的脱敏副本（复制脱敏日志或导出诊断包 zip），复制/导出会把家目录与数据目录替换为占位符。可查看原始本机日志、清理日志。
- 日志只留本机，不上传，也不进入任何 Drone Scanner 离线包或 `.uomcap`。

## 数据目录

```text
<dataDir>/
├─ auth.json             登录/地图 token（明文，勿分享/勿提交）
├─ basemap.json          可选，天地图 Key（设置后才创建，勿提交）
├─ logging.json          日志开关（用户开启后才创建）
├─ destinations.json     用户通过服务端目录选择器注册的输出目录
├─ workspaces/           .uomcap 工作文件（可续传、重新导出，不给 App）
├─ exports/              默认导出目录：App 离线包 zip / MBTiles
├─ imports/              上传的原始文件留档
├─ jobs/                 任务元数据 JSON
├─ logs/                 原始 JSONL 日志（仅开启后）
└─ diagnostics/          脱敏诊断包 zip（仅手动导出后）
```

默认数据目录是 `tools/uom_map_capture/data/`（相对启动时工作目录）。不要公开或提交 `auth.json`、手机号、验证码和 token。本工具与 UOM 官方无关；仅使用自己的账号，仅作个人离线使用，不要公开分发原始数据或导出包。

## 命令行

| 命令 | 用途 |
|---|---|
| `npm start` | 正式启动本机工作台并（交互式时）打开浏览器 |
| `node src/cli.ts web --port 4174 --data ./data --no-open` | 指定端口/数据目录/不自动打开 |
| `node src/cli.ts whoami` | 检查登录并刷新地图 token |
| `node src/cli.ts fetch --bbox 112.90,28.19,112.98,28.27 --safe` | 抓取一个范围；支持 `--resume --out 已有文件.uomcap` |
| `node src/cli.ts import in.mbtiles out.uomcap` | 导入已有 MBTiles（源级别需 ≥ 9） |
| `node src/cli.ts export in.uomcap out.zip --format drone-pack` | 导出 App 离线包；默认不覆盖，已有目标加 `--overwrite` |
| `node src/cli.ts export in.uomcap out.mbtiles` | 导出通用 MBTiles |
| `node src/cli.ts inspect work.uomcap` | 查看工作文件状态、root 检查点与元数据 |
| `node src/cli.ts demo data/workspaces/demo.uomcap` | 生成标注来源的演示工作文件（非真实 UOM 数据） |
| `node src/cli.ts selftest` | 离线自检 demo → 导出 |

`node src/cli.ts --help` 可查看全部参数。CLI 命令行登录仍通过 `captcha` / `sms` / `login` 完成；网页登录后可直接使用 `fetch`。已有工作文件可在 API 以 `resumeFrom: "workspaces/<文件名>.uomcap"` 提交（服务端只接受工作目录内的文件并校验来源/参数）；工作台日常续传优先用任务记录中的“继续上次任务 / 重试未完成部分”。
