# htmlvideo-green 绿色版架构与文件说明（RepoWiki）

> 面向开发者与大模型的精简架构手册：本目录为已清理个人数据、日志与开发测试文件的 **Windows 绿色便携发行版**（内置 `runtime/`，零第三方 npm 依赖）。

---

## 1. 工程定位与设计原则

- **零第三方 npm 依赖**：全部服务端与构建端使用 Node.js 内置模块，前端为原生 HTML/CSS/JS（无打包器）。
- **开箱即用**：`runtime/` 内置 `node.exe`（`v24.15.0`）与 gyan.dev 精简静态版 `ffmpeg.exe` / `ffprobe.exe`（`9.1-essentials_build`），拷到任意 64 位 Windows 10/11 电脑双击 `start.cmd` 即可运行。
- **双核心运行模式**：
  - `serve.js`：常驻 HTTP 服务（静态资源、Range 视频流、用户数据增量合并、媒体库/扫描任务管理、配置原子写盘、局域网/本机权限边界）。
  - `build.js`：扫描构建引擎，由 `serve.js` 以 `spawn(process.execPath, [build.js, '--config', ..., '--out', ...])` 子进程调用（**必须保留，勿删**）。
- **三前端模式**：`local`（完整功能）/ `lan`（隐藏并服务端拦截本机操作，仅网页播放）/ `mobile`（手机自动启用，触屏适配 + 隐藏本机操作）。
- **数据安全**：所有 JSON 落盘均走 `.tmp` + `renameSync` 原子写；用户数据默认软保留；外部命令一律 `spawn(cmd, argsArray)` 无 shell 拼接。

---

## 2. 目录与逐文件职责

| 路径 | 职责与关键符号 |
| --- | --- |
| `runtime/node.exe` | 内置 Node.js 运行时（`87.4 MB`） |
| `runtime/ffmpeg.exe` | 内置静态版 FFmpeg（`105.5 MB`，用于截取缩略图） |
| `runtime/ffprobe.exe` | 内置静态版 FFprobe（`105.3 MB`，用于探测元数据与旋转角） |
| `start.cmd` | 主启动脚本：优先用 `runtime\node.exe`，注入 `FFMPEG_PATH`/`FFPROBE_PATH`，执行 `serve.js --lan`（监听 `0.0.0.0:8787`），自动打开浏览器并保留控制台窗口 |
| `start-lan.cmd` | 同 `start.cmd`，启动后直接打开 `http://localhost:8787/?mode=lan` |
| `start.vbs` | 静默后台启动（优先用 `runtime\node.exe`，仅监听 `127.0.0.1:8787`），配合 `stop.cmd` 关闭 |
| `stop.cmd` | 查找监听 `8787` 端口或命令行含 `serve.js` 的 `node.exe` 进程并结束 |
| `serve.js` | HTTP 服务入口：支持 `--port`/`-p`、`--host`/`-H`、`--lan`（`0.0.0.0`）、`--out`/`-o`。提供静态文件防穿越服务与全部 `/api/*` 端点；非本机回环 IP 调用 `/api/open` 与 `/api/libraries/pick` 自动拦截返回 `403` |
| `build.js` | 扫描构建引擎：扫描目录 → 内容哈希增量比对 → `ffprobe`/`ffmpeg` 探测与抽帧 → 同步生成 `index.json` + `index.js` → 清理孤立缩略图。支持 `--dir`/`--config`/`--out`/`--hash`/`--thumb-*`/`--min-size`/`--ext`/`--concurrency`/`--tags`/`--force`/`--prune-userdata`/`--sync-roots`/`--clean`/`--remove-dir`/`--verbose`/`--help` |
| `lib/config.js` | 配置合成（CLI > `config.json` > 默认值）、`DEFAULT_EXTENSIONS`、`DEFAULTS`、`parseHumanSize`、`HELP_TEXT` |
| `lib/ffmpeg.js` | 二进制解析顺序：`FFMPEG_PATH`/`FFPROBE_PATH` 环境变量 → `runtime/` 内置 → 系统 `PATH`；封装 `checkTools`/`probe`/`generateThumbnails`/`normalizeMeta`（含 rotation 宽高互换） |
| `lib/hash.js` | `fastHash`（文件大小 + 首/中/尾采样，不含 mtime）、`fullHash`（SHA-256）、`computeHash` |
| `lib/scan.js` | `checkRoots`（缺失根目录保护）、`scanAll`（显式栈迭代扫描，单目录失败不中断） |
| `lib/index-store.js` | `loadIndex`/`saveIndex`（同步生成防 XSS 的 `index.js`）、`loadUserData`/`saveUserData`、`cleanOrphanThumbnails`/`pruneUserData`/`removeRootFromIndex`、`writeJson` 原子写 |
| `lib/logger.js` | 彩色控制台日志、错误收集与按需写 `video_cache/build.log` |
| `index.html` | 主浏览页骨架：紧凑顶栏（含 `#modeSwitch`、搜索、排序、标签/分组筛选、归类、四视图、批量操作、清除筛选、chip 同排双栏）、目录树侧栏、主区快捷排序与分页、`#modal` 详情弹窗、`#ninePlayModal` 9格同播弹窗、`#libraryModal` 四选项卡设置中心（媒体库 / 扫描与缩略图 / 播放与快捷键 / 数据与维护）、`#dirPickerModal` 网页目录选择器 |
| `player.html` | 独立新标签页网页播放器：支持 `?hash=` 与 `?mode=`，屏蔽拖拽瞬时 abort/network 误报，远端/手机模式下隐藏外部播放器与本地文件夹入口并提供返回按钮 |
| `app.js` | 两层结构：`LVMCore` 纯函数核心（`buildDirTree`/`getBreadcrumbs` 完整保留 SMB/UNC `//server/...` 双斜杠；`filterVideos` 支持 `tagSel`/`groupSel`/`activeTags` 等；`sortVideos`；`getQuadFrameIndices`/`getNineFrameIndices`/`getScrubFrameIndex`；`paginate`/`getPageNumbers`；`isMobileUA`/`isLoopbackHost`/`resolveAppMode`）+ 浏览器交互层（四视图、刮擦预览、卡片小窗单路直播、9格同播 `?chunk=1`、目录树整行点击选/收、局域网提示条 `#lanInfoBar`、动态 `--header-h` `ResizeObserver`、清除全部筛选、扫描阶段动态进度条与耗时提示） |
| `style.css` | 深色主题样式：紧凑顶栏与 `224px` 左栏、2 列卡片操作条、卡片小窗播放器、分页条、9格同播窗口、`.local-only` 远端隐藏、`body.mode-mobile` 全量触屏适配 |
| `config.example.json` | 默认配置模板（首次保存设置或添加媒体库时自动写入 `config.json`） |
| `package.json` | 包信息（`"type": "commonjs"`，零依赖，`engines.node >= 16`） |
| `video_cache/` | 初始为空索引（`index.json` + `index.js`，0 条视频）与空 `thumbnails/` 目录；运行后保存真实缓存、`userdata.json` 及按需生成的 `build.log` |

---

## 3. HTTP API 一览

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/userdata` | `GET` / `POST` / `PATCH` | 读取、全量覆盖（导入）、增量合并（日常编辑，以磁盘最新为基准，`null` 删除空条目）；体上限 `10MB` |
| `/api/userdata/prune` | `POST` | 自动备份 `userdata.bak.json` 后清理索引中已不存在的失效哈希 |
| `/api/cache/clean` | `POST` | 清理 `thumbnails/` 中未被索引引用的孤立缩略图（扫描中返回 `409`） |
| `/api/libraries` | `GET` / `POST` / `DELETE` | 查询（含 `playerPath`/`scanSettings`/`orphanDirs`）、添加（可选 `scanNow`）、移除（可选 `removeFromIndex`）媒体库 |
| `/api/libraries/scan` | `POST` | 触发单目录或全量扫描（`--sync-roots`），运行中返回 `409` |
| `/api/libraries/status` | `GET` | 实时扫描进度、阶段与最近 200 行日志 |
| `/api/libraries/clean-orphans` | `POST` | 清理未在 `config.json` 中的历史索引目录 |
| `/api/libraries/pick` | `POST` | 服务端原生文件夹选择框（**非本机 IP 返回 `403`**；前端主路径为 `/api/fs/list`） |
| `/api/open` | `POST` | 本机直连外部播放器/定位文件/打开目录（**非本机 IP 返回 `403`**；校验存在性/类型/后缀白名单） |
| `/api/stream` | `GET` / `HEAD` | 按 `?hash=` 的安全视频流（禁传磁盘路径）；支持 `Range`（`206`/`416`、EOF 钳制）、缓存头/`ETag`；带 `&chunk=1` 时单次 `206` 上限 `2MB`（供 9 格同播释放 HTTP/1.1 连接池） |
| `/api/fs/list` | `GET` | 网页内置目录选择器后端（盘符/子目录列表） |
| `/api/settings` | `GET` / `POST` | 读写 `playerPath` 与 `scanSettings`（`hashMode`/`thumbFrames`/`thumbWidth`/`thumbQuality`/`minSizeMB`/`extensions`/`concurrency`/`ignoreHidden`）及 `resetScanSettings` |
| `/api/network` | `GET` | 返回 `{ ok, host, port, lanEnabled, clientIsLoopback, lanUrls }` |

---

## 4. 关键不变量与维护注意

1. **勿删 `build.js` 和 `lib/`**：`serve.js` 扫描媒体库依赖它们作为子进程引擎。
2. **零外部依赖 & 原子写盘**：新代码只用 Node 内置模块；写 JSON 沿用 `.tmp` + `renameSync`。
3. **`spawn` 禁止 shell 拼接**：所有外部进程（ffmpeg / ffprobe / 播放器 / build.js）一律数组参数启动。
4. **SMB/UNC 路径双斜杠**：`buildDirTree` 与 `getBreadcrumbs` 必须保留 `//server/...` 前缀，否则无法筛选 SMB 目录。
5. **局域网安全边界**：非回环 IP 禁止访问 `/api/open` 与 `/api/libraries/pick`（返回 `403`）；`/api/stream` 只接受索引 `hash`。
6. **DOM ID 一致性**：修改 `index.html` 的控件 `id` 时必须同步更新 `app.js` 的 `el` 引用表。
