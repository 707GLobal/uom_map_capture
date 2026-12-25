# uom_map_capture

UOM 适飞空域本地工具：**登录 UOM 远程抓取 / 导入已有数据 / 导出 Drone Scanner 可用的离线包**。
独立 git 子模块，与 Android App 构建无关。要求 **Node.js ≥ 22.13**，直接运行 TypeScript，
**不需要 `npm install`、不需要构建**；零运行时依赖（`node:sqlite`、`node:zlib`、内置 `fetch`）。

> 行为参考 [uomtiles 0.1.1](https://www.npmjs.com/package/uomtiles/v/0.1.1)（All rights reserved），本项目独立实现。
> 当前抓取链路只通过本地 mock 测试，**尚未用真实 UOM 账号完成过一次验证**；首次使用请小范围、低 QPS。

## 目录

1. [三种操作的区别](#三种操作的区别)
2. [工作台](#工作台)
3. [数据在哪、怎么取、怎么装进 App](#数据在哪怎么取怎么装进-app)
4. [命令行](#命令行)
5. [App 离线包格式](#app-离线包格式)
6. [抓取实现、限制与合规](#抓取实现限制与合规)
7. [文件格式与归档](#文件格式与归档)
8. [已知限制与待办](#已知限制与待办)

---

## 三种操作的区别

| 操作 | 位置 | 需要登录/联网 | 做什么 | 产物 |
|---|---|---|---|---|
| **远程抓取** | 工作台「抓取设置」/ `fetch` | **需要登录并联网** | 按矩形范围请求 UOM 官方 WMS，合并 6 组省级图层，矢量化保存 | `data/workspaces/*.uomcap` |
| **导入已有文件** | 工作台「导入已有文件」/ `import` | 不联网、不登录 | 读取已有的 `.mbtiles`（优先 z12）或 `.uomcap` | `data/workspaces/*.uomcap` |
| **导出与下载** | 工作台「导出与下载」/ `export` | 不联网、不登录 | 把工作文件渲染成 App 离线包或 MBTiles | `data/exports/*.zip`、`*.mbtiles` |

「导入」和「导出」都不是抓取，只有「远程抓取」访问 UOM。
「生成演示数据」是离线假数据（长沙附近“回”字环），只用于验证流程。

---

## 工作台

```powershell
cd C:\Users\User\AndroidStudioProjects\Drone_scanner\tools\uom_map_capture
node src/cli.ts web
# 浏览器打开 http://127.0.0.1:4173
```

- 只监听 `127.0.0.1`；**终端窗口保持打开**，关掉即停止。端口冲突用 `node src/cli.ts web --port 4174`。
- 可用 `--data <目录>` 或 `UOMCAP_DATA_DIR` 改变数据目录。
- 当前工作台是 `src/web/server.ts` + `src/web/page.ts` 的零依赖版本。`app/`、`server/` 是未使用的 Nuxt 骨架，不影响运行。

### 1. 登录 UOM

1. 在登录卡片输入手机号 → 填图形验证码（点验证码图片换一张）→「发送短信」→ 填短信验证码 →「登录」。
2. 成功后顶部显示绿色「**已登录 · token 有效**」与 UOM 用户名，登录卡片自动收起；点顶部「登录」可重新展开。
3. 凭据保存在 `data/auth.json`（0600）。刷新页面不会掉登录（服务端从该文件加载会话）；换端口/数据目录则是另一份 `auth.json`。
4. 抓取前服务端用会话换取地图 token（`location/sso → pub/api/sso → getTokenV2`），token 不下发浏览器。

### 2. 地图框选与抓取

1. 地图占满整行：**按住左键拖拽框选**（或切「拖拽平移」），滚轮缩放；也可以直接修改四个经纬度输入框。
2. 底图可选 OpenStreetMap 或**天地图**：天地图需填自己的 `tk`，不填则只有空白底图（不会回退 OSM）；切换底图后重新绘制。
3. 「全国」「长沙示例」可快速设置范围。框选后自动填充 `minLng/minLat/maxLng/maxLat`，并显示预估的 z9 root 数、WMS 请求数、按 QPS 估算的耗时。
4. 「抓取设置」：

| 设置 | 说明 |
|---|---|
| 工作文件名 | 写入工作文件显示名（`uomcap:name`）；文件名仍为 `uom-<时间>.uomcap` |
| 尺寸 | supertile 像素：512 / 1024 / 2048（默认 1024） |
| QPS | 1–30，默认 30（参考默认）；**建议先用 3** |
| 重试 | 单 root 失败重试次数（默认 5） |
| 续传已有工作文件 | 选择之前的 `uom-wms` 工作文件继续，跳过已有几何的 root |
| 抓完自动导出 App 包 | 完成时自动生成 zip |
| 级别 | 导出 App 包的 minZoom–maxZoom（默认 3–15） |

5. 点「开始抓取」。右侧「抓取状态」卡片显示：大号百分比、进度条、
   `已处理 x/y 个 root · 有数据 n · cells c · 已发请求 r`；顶栏同时出现「抓取中 xx%」。
   「已发请求」统计的是 supertile 尝试次数（每次 supertile 实际会请求 6 组图层）。
6. 完成后状态卡片显示**工作文件绝对路径**；勾选自动导出时还显示 **App 包绝对路径 + 下载链接**。
   失败时显示错误原因（红色进度条）。
7. 抓取在服务进程内进行，页面轮询状态；关闭页面不影响抓取，关闭终端/服务则中止。

### 3. 导出并装到手机

1. 「工作文件」中点 **导出 App 包**（GCJ-02，z3–15）或「导出 MBTiles」；成品出现在 `data/exports/`，
   「导出与下载」显示下载链接，也可点「打开导出目录」用资源管理器打开 Windows 文件夹。
2. 把 `.zip` 传到手机（USB / 微信文件传输 / `adb push`）。
3. 手机 App：**设置 → 图层设置 → 适飞空域 → 导入**，选择该 zip。
4. 回到地图 → 左上角图层按钮 → 打开「适飞空域」开关。

---

## 数据在哪、怎么取、怎么装进 App

默认全部在 `tools/uom_map_capture/data/`（已 gitignore，可整体备份或删除；可用 `UOMCAP_DATA_DIR` 覆盖）：

```text
data/
├─ auth.json        # UOM 登录会话/地图 token（0600，勿分享/提交）
├─ captcha.jpg      # CLI 登录时的验证码图片，可删
├─ workspaces/      # ★ 工作文件 .uomcap（抓取/导入/演示的"源"）
├─ imports/         # 上传的原始 .mbtiles / .uomcap，仅留档
└─ exports/         # ★ 成品：App 包 .zip、MBTiles .mbtiles
```

| 想要 | 去哪 / 怎么用 |
|---|---|
| 给手机用的包 | `data/exports/*.zip` → 导入 App「图层设置 → 适飞空域」 |
| 重新导出（换级别/颜色）、续传、查看 | `data/workspaces/*.uomcap`，不随导出国丢失 |
| 通用 GIS 格式 | `data/exports/*.mbtiles` |
| 原始上传件 | `data/imports/`（工作文件已独立，可删） |
| 长期归档 | 手动复制到 `archive/<region>/<日期>/v<sha>/`，见[归档](#归档) |

- 命名：抓取 `uom-<ISO时间>.uomcap`；演示 `demo-<时间>.uomcap`；导入为原名改 `.uomcap`；导出为 `<工作文件名>-<时间戳>.zip|.mbtiles`。
- 工作文件不会过期；换样式/级别只需重新导出，不必重新抓。
- 备份：`cp -r tools/uom_map_capture/data /path/backup`（含凭据，注意保管）。
  仅清成品：`rm -rf data/exports/*`；完全重置：删除 `data/`（会丢登录和数据）。
- 工作台「数据目录结构」卡片常显以上目录的绝对路径；「抓取设置」下方也有「打开数据目录 / 打开导出目录」按钮。

---

## 命令行

```powershell
node src/cli.ts <命令> [参数]
```

| 命令 | 示例 / 说明 |
|---|---|
| `web` | `node src/cli.ts web [--port 4173] [--data ./data]` 本地工作台 |
| `captcha` | 请求图形验证码，写成 `data/captcha.jpg`，打印 `challengeId` |
| `sms` | `sms --phone 138xxxxxxxx --captcha ABCD --challenge <id>` 发送短信 |
| `login` | `login --phone ... --captcha ABCD --challenge <id> --sms 123456` 保存会话 |
| `whoami` | 读取会话、换取/复用地图 token，打印用户名与 TTL（会联网） |
| `fetch` | `fetch --bbox minLng,minLat,maxLng,maxLat [--qps 30] [--size 1024] [--retries 5] [--out file.uomcap] [--name 名称] [--resume] [--safe]` |
| `import` | `import <in.mbtiles> <out.uomcap> [--zoom 12] [--name 名称]` 离线导入（必须 z≥9） |
| `export` | `export <in.uomcap> <out> [--format drone-pack|mbtiles] [--zooms 3-15] [--bbox ...] [--name 名称] [--version 日期] [--layer suitable] [--fill #AARRGGBB] [--stroke #AARRGGBB]`；mbtiles 用 `--max-zoom 14` |
| `demo` | `demo <out.uomcap> [--center lng,lat] [--name 名称]` 假数据演示工作文件 |
| `inspect` | `inspect <file.uomcap>` 输出状态、root/单元格数、metadata、lease（JSON） |
| `selftest` | 离线端到端自检：demo → 导出 → 校验 zip 内容 |

- `--safe` = QPS 3；`--resume` 需要 `--out` 指向已有工作文件。
- 默认抓取输出 `data/workspaces/uom-<日期>.uomcap`（`--out` 可改）。
- `--format` 省略时：`.zip` 为 drone-pack，其余为 mbtiles。
- 退出码：0 成功；1 参数/文件/网络错误；2 未知命令。

```powershell
# 典型流程（登录后）
node src/cli.ts fetch --bbox 112.90,28.19,112.98,28.27 --safe --name "长沙"
node src/cli.ts export data/workspaces/uom-YYYY-MM-DD.uomcap data/exports/pack.zip --format drone-pack
node --test test/*.test.ts   # 11 例离线 + mock 测试
```

---

## App 离线包格式

App（Drone Scanner）的适飞空域图层**只读本地 zip**，导入后解压到应用私有目录
`filesDir/airspace/packs/<packId>/`，支持多包、每个图层独立选包。

```text
<pack>.zip
├─ manifest.json
└─ suitable/<z>/<x>/<y>.png     # 256×256 RGBA，XYZ 网格，z3–15
```

`manifest.json`（schema 1）：

```json
{
  "schema": 1,
  "name": "UOM适飞空域-长沙-2026-11-06",
  "version": "2026-11-06",
  "generatedAt": 1794000000000,
  "tileSize": 256,
  "crs": "GCJ02",
  "zooms": [3, 15],
  "bbox": [112.88, 28.16, 113.00, 28.30],
  "style": { "fill": "#7393F4F1", "stroke": "#FF3FA3B0", "strokeWidth": 2.5 },
  "attribution": "UOM 适飞空域（个人离线使用，请遵守数据来源条款）",
  "layers": [{ "id": "suitable", "dir": "suitable", "zooms": [3, 15] }]
}
```

| 字段 | 说明 |
|---|---|
| `schema` | 必须 `1` |
| `name` | 数据包显示名（图层菜单副标题、设置页下拉）；缺省回退 `version` |
| `version` | 数据版本；换包必须换版本（缓存按它失效） |
| `tileSize` | 必须 `256` |
| `crs` | **必须 `GCJ02`**；腾讯底图为 GCJ 网格，按同网格出图才零偏移、缩放不跳动（旧 WGS84 仅兼容，有偏移） |
| `zooms` | 包内实际级别范围；App 支持任意缩放（超出用父瓦片放大 overzoom） |
| `bbox` | 覆盖范围 `[minLng, minLat, maxLng, maxLat]`，WGS-84 |
| `style` | `#AARRGGBB`；仅图例参考，颜色已烘焙进 PNG |
| `layers[].id` | 当前只接受 `suitable`，未注册图层忽略并记日志 |
| `layers[].dir` | 相对路径，禁止 `..`、绝对路径 |

- 默认配色：填充 `#7393F4F1`（45% 青）+ 描边 `#FF3FA3B0`；2×2 超采样，空瓦片不写入。
- App 的安全限制：zip 条目 ≤ 80000、单文件 ≤ 8 MB、解压总量 ≤ 300 MB、路径必须在包目录内（防 zip-slip）。
- **GCJ 对齐原理**：UOM 几何是 WGS-84 的 2^18 经纬网格；导出时对输出瓦片的每个像素中心做
  `gcj02ToWgs84` 反查网格，得到 GCJ 网格上的直接栅格结果，不整体平移（避免随缩放漂移）。
- **测试用假包**（不属于抓取）：主仓库 `python tools/make_sample_airspace_pack.py` 生成
  `tools/sample-airspace-pack.zip`，长沙附近带洞矩形、GCJ02、z3–15；只用于验证导入/对齐/缩放，不是空域数据。

---

## 抓取实现、限制与合规

### 接口与流程

- Base：`https://uom.caac.gov.cn`；WMS：`GET /map/airspace/wms`。
- 登录：`GET /api/captcha/anon/captchaImage` → `POST /api/home/anon/sendSmsCode` → `POST /api/home/anon/login`
  （`telephone` 双层 base64，返回 session `token`）。
- 地图 token：`POST /api/nvwa-certification/v1/location/sso` → `POST /oapi/pub/api/sso` →
  `POST /oapi/pub/datang/getTokenV2`。`data.clientToken` 用作 WMS `token`；`data.timeout`（秒）仅用于本地判断过期，
  剩余不足 60 秒时刷新；WMS 401/403 时失效重取一次，仍失败则停止任务。**没有账号配额/余额概念**。
- WMS 参数：`service=WMS&request=GetMap&version=1.1.0&srs=EPSG:3857&format=image/png8&transparent=true`；
  6 组省代码图层 `QGSFKYFW:sf<省代码>`、样式 `QGSFKYFW:shifeikongyu`；`bbox` 由 XYZ 瓦片换算为 Web Mercator 米；
  `width=height=<size>`；带 `Referer: https://uom.caac.gov.cn/web_pub/spaceIndex` 与工具 UA。
- 抓取流程：bbox → 枚举覆盖的 **z9 root**（全国约 6030 个）→ 每个 root 各发 6 组 WMS（合并 alpha mask）→
  矢量化到 **2^18 经纬网格**矩形 → 每 root 事务写入 `grid_roots` 并提交；参考数据大小 1024 px 约等于 z12 细节。
- 重试：失败按 `1s, 2s, 4s…` 指数退避（封顶约 30s，带抖动），最多 `retries` 次。
- 续传：打开已有工作文件，跳过已写入几何的 root。无几何的空 root 不会被记录，下次仍会请求。
- 不做：目录扫描、接口探测、并发多账号、绕过验证码、伪造 UA；单账号、单任务。

### 限速参数（当前实现）

- 默认 `qps=30`（与参考项目相同），`--safe` 或工作台选 3；只是**本地固定令牌桶**间隔 `1000/qps` ms。
- 工作台 QPS 输入框限制 1–30。
- **尚未实现**参考项目里的自适应升降速/429 冷却/请求审计日志；遇到限流或错误会按重试次数退回后失败。
- 要有此意识：默认 30 QPS 比较激进，账号风控风险由使用者承担；建议先用 `--safe` + 小范围验证。

### 合规

- 仅使用**自己的**账号，仅个人离线使用；不公开分发原始数据、导出包或 MBTiles；遵守 UOM 使用条款。
- 凭据只写 `data/auth.json`（0600），不进入工作文件、导出包或归档元数据。
- 本项目与 UOM 官方无关，接口/鉴权可能变更，不保证长期可用。
- `archive/`、`data/` 内不得放手机号、token、Cookie。

---

## 文件格式与归档

### 工作文件 `.uomcap`（SQLite schema v1）

表：`metadata(name,value)`、`uomcap_task(id,schema_version,state,publisher,created_at,started_at,finished_at,tool_version)`、
`uomcap_review(kind,object_key,state,note,updated_at)`、
`uomcap_leases(resource,owner,pid,hostname,acquired_at,heartbeat_at,expires_at)`、
`tiles(zoom_level,tile_column,tile_row,tile_data,checksum)`、
`grid_roots(root_x,root_y,rectangles,cell_count)`。

- 几何：4 个 uint16LE 存 root 本地半开矩形 `[x0,x1) × [y0,y1)`，每 z9 root 覆盖 512×512 个 2^18 单元格；
  经度步长 `360/2^18`、纬度步长 `180/2^18`。当前抓取只写几何，`tiles` 表未使用（可选存档）。
- 状态：`incomplete` / `running` / `completed`；writer lease 用 `BEGIN IMMEDIATE` 抢占，租约 30s 过期；
  单写者（抓取/导出互斥）。`renewLease` 函数已存在但当前流程未定时调用，长任务可能超时（待办，见下）。
- 元数据键：`uomcap:name`、`uomcap:source`（`uom-wms`/`demo`/`import:mbtiles`）、`uomcap:created`、
  抓取时另有 `uomcap:bbox`、`uomcap:version`、`uomcap:source_zoom`/`supertile_size`。

### MBTiles 导出

标准 `metadata` + `tiles`（TMS：`tms_y = 2^z - 1 - xyz_y`），白色不透明 alpha mask，默认写 z0–14（`--max-zoom` 可调）。
从几何渲染：z<9 用子瓦片 OR 缩小，z≥9 网格逐像素栅格化（Web Mercator 逐行换算纬度）。

### 归档

`archive/` 位于本子仓库内（gitignore，仅保留 `.gitignore`/`.gitkeep`）；当前**没有自动归档代码**，手动复制：

```text
archive/
  <region>/<yyyy-MM-dd>/v<sha256前8位>/
    source.uomcap
    meta.json
    exports/*.mbtiles
    app/*.zip
    checksums.sha256
```

- region 用小写拼音/英文（`china`、`changsha`、`bbox-<hash>`）；`meta.json` 记区域/bbox/时间/tool/source/quality/artifacts，**不含凭据**。
- `data/workspaces/` 是当前工作区；`archive/` 是长期归档（手动挑选复制），归档包可直接给手机。
- 建议保留每区域最近 5 版，内容相同 sha256 去重；目前均由人工维护。

---

## 已知限制与待办

- **真实 UOM 未验证**：登录/抓取代码按公开接口实现，仅通过本地 mock 端到端测试；实际接口或反爬变更需以真实返回校准。
- 抓取按 root 串行；大范围/全国耗时很长（估计全国约 36,180 次 WMS 请求，默认 30 QPS 也需数小时、且有风控风险）。
- 未实现：自适应限速/冷却、请求审计日志、自动归档、版本对比、PMTiles、WMS 服务、按位置找最近适飞区、ADB 推送、局域网下载。
- App 包目前只导出 `suitable` 图层；逐像素 GCJ 反查 + 超采样较慢，可先用较小 `--zooms` 或 bbox 范围。
- 已实现检查：`node --test test/*.test.ts` 11 例（bbox/TMS、GCJ 往返、网格、PNG、ZIP、矢量化、导入、mock 抓取等）全过；`selftest` 离线自检通过。
