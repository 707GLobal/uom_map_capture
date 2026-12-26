# uom_map_capture

UOM 适飞空域本地工具：登录 UOM、按范围抓取空域数据，并导出 Drone Scanner 可导入的离线包。也可以导入已有 MBTiles 或导出通用 MBTiles。

要求 **Node.js ≥ 22.13**。无需 `npm install`、无需构建；不包含手机 App 本身。

> 当前抓取链路只用本地 mock 验证过，**尚未验证真实 UOM 账号**。首次使用请选小范围、低 QPS，并遵守 UOM 使用条款。

## 快速开始

```powershell
cd C:\Users\User\AndroidStudioProjects\Drone_scanner\tools\uom_map_capture
node src/cli.ts web
```

终端会打印地址，通常为 <http://127.0.0.1:4173>，在浏览器打开即可。服务只监听本机；**保持终端窗口打开**，关闭即停止。端口冲突可加 `--port 4174`。

- 用 `--data <目录>` 或环境变量 `UOMCAP_DATA_DIR` 可切换数据目录。
- 不要使用 `npm run web`：那是尚未启用的 Nuxt 占位页，不是工作台。

## 使用流程

### 1. 登录 UOM

1. 输入手机号，填写图形验证码（点图片或「换一张」可刷新），点击「发送短信」。
2. 填入短信验证码，点击「登录」。成功后页面顶部会显示账号和登录状态。
3. 登录凭据保存在当前数据目录的 `auth.json`，刷新页面不用重新登录。

### 2. 框选范围并抓取

1. 在地图上按住左键拖框；也可以输入四至经纬度，或点「长沙示例」。切换「拖拽平移」后可移动地图，滚轮缩放。
2. 底图可选 OpenStreetMap，或填自己的 `tk` 使用天地图。天地图 `tk` 不填时没有底图；OSM 在国内可能加载很慢。
3. 在「抓取设置」选择 QPS、重试次数、抓取尺寸和导出级别。**默认 QPS 30 较激进，建议先用 3 和较小范围。**
4. 点击「开始抓取」。状态卡会显示进度；关闭页面不会中止服务端任务，但关闭终端/服务会中止抓取。
5. 勾选「抓完自动导出 App 包」时，完成后给出 App 包的路径和下载链接。

当前 Web 页面的「续传已有工作文件」不可靠，可能新建空文件而不是接着抓。需要续传时暂时使用命令行：

```powershell
node src/cli.ts fetch --bbox 112.90,28.19,112.98,28.27 --safe --resume --out data/workspaces/已有文件.uomcap
```

### 3. 传到安卓 App

只有 **`drone-pack` 的 `.zip`** 能导入 Drone Scanner，`.uomcap` 和 `.mbtiles` 都不能直接导入。

1. 在「工作文件」里点「导出 App 包」，或使用抓取完成时自动生成的文件；成品在 `data/exports/`。
2. 把 `.zip` 传到手机（USB、文件传输、`adb push` 均可）。
3. 打开 Drone Scanner：**设置 → 图层设置 → 适飞空域 → 导入**，选择这个 zip。
4. 回到地图，点左上角图层按钮，打开「适飞空域」开关。

## 产物怎么选

| 文件 | 用途 |
|---|---|
| `.uomcap`（`data/workspaces/`） | 内部工作文件：可以续传、换级别或颜色重新导出，不能给 App |
| `.zip`（`data/exports/`） | Drone Scanner 离线包，可以按上面的步骤导入 App |
| `.mbtiles`（`data/exports/`） | 通用 GIS 瓦片，供其他 GIS 软件使用，不能导入当前 App |

默认数据都放在 `tools/uom_map_capture/data/`：

```text
data/
├─ auth.json      登录凭据（不要分享或提交）
├─ workspaces/    抓取、导入、演示产生的工作文件
├─ imports/       上传的原始文件
└─ exports/       App 包和 MBTiles
```

## 常用命令行

| 命令 | 用途 |
|---|---|
| `node src/cli.ts web` | 启动网页工作台 |
| `node src/cli.ts whoami` | 检查登录并换取地图 token |
| `node src/cli.ts fetch --bbox 112.90,28.19,112.98,28.27 --safe` | 抓取一个范围 |
| `node src/cli.ts import in.mbtiles out.uomcap` | 导入已有 MBTiles（源级别需 ≥ 9） |
| `node src/cli.ts export in.uomcap out.zip --format drone-pack` | 导出 App 离线包 |
| `node src/cli.ts export in.uomcap out.mbtiles` | 导出通用 MBTiles |
| `node src/cli.ts inspect work.uomcap` | 查看工作文件状态、root 数和元数据 |
| `node src/cli.ts demo data/workspaces/demo.uomcap` | 生成假数据，验证流程用 |
| `node src/cli.ts selftest` | 离线自检 demo → 导出 |

`node src/cli.ts --help` 可查看全部参数。命令行登录可通过 `captcha` / `sms` / `login` 完成，网页登录后也可直接使用 `fetch`。

## 注意事项

- 仅使用自己的账号，仅作个人离线使用；不要公开分发原始数据、导出包或 MBTiles。本项目与 UOM 官方无关。
- 不要公开或提交 `auth.json`、手机号、验证码和 token。
- 当前没有自动归档功能；`archive/` 仅供手动保存长期版本。
- 抓取范围很大时耗时很长，App 包也可能超过导入大小限制。先用小范围验证。
