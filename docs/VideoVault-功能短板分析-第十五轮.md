# VideoVault 功能短板分析（第十五轮 · 基线 `2fb13a6` + 未提交 WIP）

> **评估基线**：HEAD 仍停在 `2fb13a6`（第十四轮的基线），但工作区有一批**未提交的改动**，覆盖 27 个文件、约 436 行新增 / 57 行删除，正在落实第十四轮的整改建议（CI 矩阵、类型检查、错误中间件、健康检查、长路径、id 碰撞、首屏瘦身、迁移修正、时区）。
> **方法**：① 逐文件核验这批 WIP 是否完整、能否提交；② 在前十四轮没碰过的维度取证——安全纵深再一层、内存镜像与写放大、性能热点、移动端播放、API 一致性、测试工程可持续性。
> **排版**：全文不使用表格。

---

## 0. 一句话结论

**第十四轮的建议基本都被落实成了未提交的代码，质量普遍在线**（CI 矩阵、类型检查、错误中间件、健康检查、长路径、id 碰撞、首屏瘦身、迁移修正都到位），但**这批 WIP 有两个阻断性 bug，直接提交就会让 CI 红掉**：`/api/health` 写了却**从未被注册**（`server/index.ts` 没有 import），而它自己 `import express` 未使用又会撞上新加的 `noUnusedLocals` 类型检查——等于「门修好了，但锁在门里」。

本轮的新发现换到了此前从未被审计过的「数据与资源成本」层，三条最值得先修：

**一、缩略图与封面接口在无口令模式下对全 LAN 敞开**，`POST /api/thumbnails/:videoId` 与 `PUT /api/videos/:videoId/cover` 只有格式校验，没有本机/可信来源守卫——任何人能给不存在的 id 反复写文件填满磁盘，或覆盖任意视频的缩略图。

**二、观看进度每次上报都会让整个 facet 缓存失效**，下一次 `/api/videos` 就全量重算计数 + 对每一行跑剧集解析——看一晚上视频，每次翻页都付一次全库成本。

**三、片单是整表 DELETE+INSERT 重写**，且被挂在「单视频永久删除」的路径上——删一个视频 = 把整个片单库重写一遍，N 个视频删 N 遍。

---

## 1. 第十四轮建议的落地情况（WIP 核验）

以下行号均取当前工作区文件。

### 已闭环，质量达标

**CI 补齐 —— 达标。** `.github/workflows/ci.yml:14-33` 改成 `ubuntu-latest + windows-latest` 矩阵，加了 `npm run typecheck` 与 `npx vite build`；`package.json:11` 新增 `"typecheck": "tsc -b --pretty false"`，`test` 从手写清单改成 glob（新测试文件自动纳入）。**lint 仍未加。**

**进程兜底 —— 达标。** `server/index.ts:106-113` 加了 `unhandledRejection` / `uncaughtException`，只记录不退出；exit 与 SIGINT/SIGTERM/SIGBREAK 都串上 `killAllHlsTranscodes() + stopDlna()`（`:117-120,126-132`）。**注意**：Express 错误中间件加在这里（`:47-64`）而不是 app.ts，位置在所有路由注册之后，是对的，返回 `{success:false,error}`。

**后台 tick 护栏 —— 达标。** `face-pipeline.ts:549-559` 把 `loadData`/`computePending` 移进 `tickOnce()`（try 范围内），catch 里清理 `processing/currentVideoId`；`meta-backfill.ts:101-108` 同款包裹。`void tick()` 各调用点不再逃逸 rejection。

**迁移修正 —— 达标。** `data.ts:290` 定义 `LEGACY_FACE_ENGINE_ID='faceapi'`，`:292-303` 做表迁移，`:1035,1068` 的 `persistAllData` 增加 `faceEngine` 参数，`:1249` 的 legacy JSON 迁移显式传 `'faceapi'`；`:350` 的读侧只认当前引擎。`server/app-data-backup.test.cjs:473-494` 补了断言。

**长路径 —— 达标。** `paths.ts:91-104` 新增 `toExternalPath`/`toExternalArgs`（阈值 240、UNC 处理齐全）；ffmpeg 全链路接入（`media.ts:114,157,249`、`stream.ts:219,562,575,577,1525-1526`）；Explorer 与回收站对超长路径直接 400 并说明原因（`library.ts:115-120,1015-1019`）。

**id 碰撞 —— 达标（保守实现）。** `scan.ts:38-63` 新增 `disambiguateIds`，同 id 分组后字典序第一保留原 id、其余追加 FNV-1a 路径指纹并 `console.warn`；两条扫描路径都接上。主哈希算法没换（注释说明为兼容既有记录），碰撞只能被检测与缓解，不能根除。

**首屏瘦身 —— 达标。** pinyin-pro 改动态导入（`pinyin.ts:32`），`main.tsx:18` 首屏后 warm；`vite.config.ts:26-29` 拆 react/react-router/lucide 成独立 chunk；Google Fonts 从 CSS `@import` 改成 `media="print" onload` + preconnect（`index.html:13-14`）；SW 的 install 不再依赖 `cache.add('/')`（`sw.js:31-35` 包 try/catch，服务器不可达也能注册）。

**其它配套**：`auth.ts:181-183` 把 `/api/health` 免认证放行（为监控）；`library.ts:937-940` 的 scanPaths 去重改成大小写不敏感；`data.ts:795-797` 把统计分桶从 UTC 改成本地午夜、周一为周首；`data.ts:571-586` 加了 ENOSPC/SQLITE_FULL 特判与 `lastDiskFullAt`。

### 两个阻断性 bug（提交前必须修）

**`/api/health` 从未被注册。** `server/routes/health.ts:16-38` 写了完整实现（DB 可写、磁盘 statfs、ffmpeg、faceModels、scanPaths、两个队列、`lastDiskFullAt`），但 `server/index.ts:28-40` 的路由注册清单里**没有 import 它**，全仓搜 `routes/health` 零命中——这个端点目前 404，`auth.ts` 的豁免是死代码。

**`health.ts:2` 的 `import express` 未使用。** 在 `noUnusedLocals` 下，这会让刚加进 CI 的 `npm run typecheck` **直接失败**——等于「为了装门，把锁装反了」。删掉这行即可。

### 零测试覆盖的新行为

这批 WIP 的新行为里，**健康检查、id 碰撞消歧、长路径、ENOSPC、scanPaths 大小写去重全部无测试**；补的只有 `app-data-backup.test.cjs` 的 legacy 引擎标记断言与 `pinyin.test.mjs` 的 3 个用例。测试密度还是上一轮那个问题，只是这次框架变了。

---

## 2. 本轮核心发现（全新维度）

### 2.1 🔴 缩略图与封面接口没有写守卫，无口令模式下全 LAN 可写

`server/routes/stream.ts:1120-1137` 的 `POST /api/thumbnails/:videoId` 只校验 `^\w+$` 与 `data:image/` 前缀，**没有 `isLocalControlRequest`、没有 `isTrustedWriteRequest`、不校验 videoId 是否存在**：`Buffer.from(base64)` 直接 `writeFileSync(THUMB_DIR/…)`。`PUT /api/videos/:videoId/cover`（`stream.ts:1025-1076`）同样零守卫，还会顺带 `persistVideoMeta` 写库。

在无口令部署（默认配置）下，同网段任何脚本都能给不存在的 id 反复写文件（每次最高约 24 MB，32 MB body 上限内），**填满磁盘**；或覆盖任意视频的缩略图/封面。这是「可信写面」没有覆盖到的一组端点。

相关联的一个设计口径问题：`server/core/access.ts:29-30` 的 `isTrustedWriteRequest` 在「无 Origin 头」时直接 `return true`——浏览器 fetch/form 都带 Origin，但 curl、Python、LAN 内任何脚本不带，于是**整个元数据写面在无口令模式下对全 LAN 敞开**（与「浏览器 Origin 校验」的安全叙事不一致，README 未点明）。做对的：`Origin: null`（file://、sandbox iframe）经 `new URL('null')` 抛异常被拒（`:36-38`）。

### 2.2 🔴 观看进度每次上报都击穿 facet 缓存，下一次查询全库重算

`server/core/data.ts:693-706` 的 `persistWatch` 每次进度上报都调 `noteFacetsChanged()`（`:694`）。而 facet census 的 memo 键含 facetVersion（`server/routes/library.ts:296-305`），于是下一次 `/api/videos` 请求就会**全量重算 `buildLibraryCounts`**：O(全库) 计数 **外加对每一行跑 `parseSeriesInfo`**（`:232-241`）。

播放器几秒上报一次进度（节流约 4.5s），意味着**看一晚上视频，期间每次翻页/刷新都付一次全库 census + 全库剧集解析**。这是「缓存有效但失效键太宽」的典型。

### 2.3 🔴 片单是整表 DELETE+INSERT，且挂在「删一个视频」的路径上

`server/core/data.ts:841-858` 的 `persistCollections` 每次片单变更（哪怕加一个条目）都 `DELETE FROM collections` + `DELETE FROM collection_items` 后**全量重插**——50 个片单 × 200 个条目 = 一次点击一万行写、等量 WAL 增长。

更糟的是 `persistVideoPurge`（`:1007-1010`）在结尾**无条件**调 `persistCollections()`，所以 N 个视频永久删除 = **N 次全片单表重写**。这是一个「小操作触发大写」的写放大，且藏在删除路径里。

对比：单视频的 `persistVideoMeta` / `persistVideoTags` / `persistWatch` 都已是增量 UPSERT（`data.ts:575-577,601-616,639-648`），片单是唯一的整表重写者。

### 2.4 🔴 自动备份只由「元数据写」触发，纯观看用户永远等不到备份

`maybeAutoBackupDatabase` 只挂在 `persistSetting` / `persistTags` / `persistCollections` / `persistFaces` / `persistSuppressedFaces` / `persistFaceMergeState` 上（`data.ts:616,626,664,857,882,923,943`）。

而 `persistWatch`（`:693-706`）、`recordPlayEvent`（`:753-769`）、`persistSettingScalar`（`:1687-1692`）都不触发（`persistVideoMeta` / `persistVideoTags` 的单行写路径同样没有备份调用，备份入口只在 `:664` 的批量包装层里）。**只看片、只打进度、只转码的库，WAL 在两次备份间无界增长**——灾难时丢的恰恰是最活跃写的观看历史与进度。

相关：备份是主线程同步 `wal_checkpoint(TRUNCATE)` + `fs.copyFileSync`（`data.ts:478-494`），且触发点在请求路径内，一次改标签可能阻塞事件循环数百毫秒；运行期没有周期性 WAL checkpoint（全仓仅备份时与 `closeDatabase` 两处）。

### 2.5 🟠 移动端播放：没有任何滑动手势，侧栏固定占掉半屏

**没有任何滑动手势**：全仓 `onTouchStart`/`onTouchMove` 零命中，`video-player.tsx` 只有 click/double-tap（`:391-417`），`player/controls.tsx` 全是桌面式悬停菜单。手机上 seek 只能靠原生控制条拖小圆点——好在 `<video controls>` 原生属性在（`:502`）提供了底线体验，所以这是功能缺口而非故障，但在「局域网手机端访问」是主要场景的前提下，这个缺口足够大。

**PlaylistSidebar 固定 `w-48` 且无响应式隐藏**：`player/playlist-sidebar.tsx:16` 是 `<aside className="w-48 shrink-0">`，没有 `hidden md:block`；390px 竖屏里 192px 给了 6 张竖排缩略图，视频区被挤到约 200px 宽。`video-player.tsx:497` 的 flex 行布局无断点处理。

**没有系统级全屏/旋转处理**：无双击以外的全屏入口、无 `screen.orientation.lock('landscape')`；竖屏看横屏视频时视频区夹在 PlayerHeader 与 MetaEditor 底栏之间。`index.html:7` 没开 `viewport-fit=cover`，但 `:24` 又写了 `apple-mobile-web-app-status-bar-style: black-translucent`（后者专为覆盖刘海设计，缺前者不生效），安全区 padding 无处可查。

**移动端无「下载到手机」入口**：播放器菜单只有 Speed/Quality/Ratio/Cast/打开文件夹，`「打开文件夹」`还限本机；LAN 手机想离线带走一片只能手动拼 `/video-stream/:id`。

### 2.6 🟠 API 一致性：多个 GET 端点带写副作用，分页三种方言

**多个 GET 端点有写副作用**，深链/预取/爬虫即可触发：`GET /api/videos` 每次都可能执行 `reconcileLibrary`（迁移 id、重写 library_snapshot）+ `syncLibraryWatchers` + `scheduleScanRevalidate`（`server/routes/library.ts:693-721`）；`GET /api/thumbnails/:id` 缺图时生成缩略图并顺手 probe 写 meta（`stream.ts:1090-1103`）；`GET /api/videos/:videoId/shots` 首次调用即生成整套截图（`stream.ts:1703`）；`GET /api/videos/:videoId/device` 探测后 `persistVideoMeta`（`library.ts:1556-1588`）。

**分页三种方言并存**：`/api/videos` 用 keyset `cursor` + `limit`；人脸合并建议/历史用 `?offset=N`（`people.ts:874-879,1657-1664`，无 limit 参数、页大小硬编码）；DLNA 用 `StartingIndex/RequestedCount`（协议强制，可豁免）。同产品内两套自造分页语义，客户端要分别处理。

**动词语义混用**：`POST /api/faces/batch`、`POST /api/faces/match` 是纯查询走 POST（`people.ts:660,733`）；`PUT /api/face-clusters/:id/apply-name/preview` 用写动词做非变更预览（`:1549`）。错误格式大体统一为 `{success:false,error}`，但 `GET /api/app-data/export` 直接 `res.send` 裸 JSON 无信封（`backup.ts:176`），DLNA 面则是 SOAP Fault——三套错误约定。无 API 版本化；批量端点无幂等键，`batch-move` 重放报「同名已存在」、`batch-delete` 重放报「file still exists」（`library.ts:1159-1161,1221-1222`），把「重放」混进「真失败」。

### 2.7 🟡 内存镜像无上限，测试 harness 33 份拷贝

**`loadData()` 是全量内存镜像**：`data.ts:1536-1538` 直接返回启动时 `loadAllData()` 的共享对象，含 faces 全量 JSON（每张人脸一份 data JSON）；库规模线性驻留内存，10k 视频 + 数万 face 行时 RSS 可观，且无分层/惰性加载。当前规模可接受，是架构上限而非 bug。

**测试 harness 33 份拷贝**：`server/server-bundle.cjs:16-35` 的 `cached` 只在单进程内有效；`node --test` 默认每文件一子进程，**每个子进程重新 esbuild 整个服务端**（33 次）。harness 样板（`auth.test.cjs:48-130` 的 wrappedExpress、`capturedApp.listen` stub、`x-fixture-request` 注 IP 头、`Object.create(process,{cwd})`）零共享模块——改一处要改 33 处。

**harness 的 VM 沙箱是「薄」沙箱**：共享真实 process/Buffer/console，`Object.create(process, { cwd })` 让 `process.env` 直达真实进程（`auth.test.cjs:58-83` 里 `delete process.env.VIDEOVAULT_PASSWORD` 直接改宿主环境），`vm.runInNewContext` 的 `timeout:10000` 只管编译执行不管运行期。测试间隔离靠「每个 fixture 新 VM + 临时目录」，这点是对的，无共享可变 DB 状态。

**已知的负载敏感慢测试无观测**：`server/shots.test.cjs:400` 注释自述「~150 real FFmpeg spawns flow through the 4-slot pool」，第九轮记录过它「单跑 2 挂、随全套跑 1 挂」；CI 只有整体 `timeout-minutes: 40`，无 per-test timeout、无耗时上报、无慢测试排序。

**做对的**：断言密度与可读性整体优良（`browse-dir.test.cjs`、`auth.test.cjs` 是「行为契约 + 反向用例」结构，fixture 自包含）；唯一明显的债务是 `duplicates.test.cjs` 单文件 134KB，失败定位靠行号考古。

---

## 3. 功能盘点（本轮增量视角）

前十四轮已把功能面摸全，本轮只补三块此前没被看见的「成本与边界」：

**写路径的成本模型**：单视频写是增量 UPSERT（好），片单是整表重写（差），观看上报会连带让 facet 缓存失效（意外），自动备份只在元数据写时触发（盲区）。

**API 的表面形状**：三套分页方言、GET 带副作用、错误格式大体统一但有三套信封、批量端点无幂等键——这是一个「能用但没做过整体设计」的 API 面。

**测试的运行成本**：33 个文件各自重新 esbuild 服务端 + VM 薄沙箱 + 无耗时观测——测试跑得慢、跑得隐晦，是「有测试但不可归因」的状态。

---

## 4. 短板清单（按危害排序，纯文本）

**1. 🔴 WIP 阻断：`/api/health` 未注册 + `health.ts:2` 未使用 import 会让 CI 类型检查直接失败。** 证据：`server/index.ts:28-40`、`server/routes/health.ts:2`。

**2. 🔴 缩略图与封面接口无写守卫，无口令模式下可任意落盘填满磁盘 / 覆盖任意视频。** 证据：`server/routes/stream.ts:1120-1137,1025-1076`。

**3. 🔴 观看进度上报击穿 facet 缓存，下一次查询全库重算 + 全库剧集解析。** 证据：`server/core/data.ts:693-706`、`server/routes/library.ts:296-305,232-241`。

**4. 🔴 片单整表 DELETE+INSERT 重写，且被挂在单视频永久删除的路径上（N 次删除 = N 次全片单重写）。** 证据：`server/core/data.ts:841-858,1007-1010`。

**5. 🔴 自动备份只在元数据写时触发，观看/进度/事件写不触发，WAL 无界增长且观看历史不进备份。** 证据：`server/core/data.ts:616-943` 的调用点对比、`persistWatch:693-706`、`recordPlayEvent:753-769`。

**6. 🟠 移动端无任何滑动手势；PlaylistSidebar 固定 `w-48` 在竖屏手机占半屏。** 证据：`video-player.tsx:391-417,502`、`player/playlist-sidebar.tsx:16`。

**7. 🟠 多个 GET 端点带写副作用（`GET /api/videos` 触发 reconcile/watchers/scan-revalidate；thumbnails/shots/device 也会写）。** 证据：`server/routes/library.ts:693-721,1556-1588`、`server/routes/stream.ts:1090-1103,1703`。

**8. 🟠 分页三种方言、动词语义混用、无版本化、批量端点无幂等键。** 证据：`server/routes/library.ts:726-737` vs `people.ts:874-879,1657-1664` vs DLNA；`people.ts:660,733,1549`；`backup.ts:176`。

**9. 🟠 无口令模式下「无 Origin 即信任」让整个元数据写面对全 LAN 敞开。** 证据：`server/core/access.ts:29-30`。

**10. 🟠 测试 harness 33 份拷贝、每文件重新 esbuild 服务端、无耗时观测。** 证据：`server/server-bundle.cjs:16-35`、`server/auth.test.cjs:48-130`、`server/shots.test.cjs:400`。

**11. 🟡 内存镜像无上限（faces 全量 JSON 驻留）；WAL 无周期性 checkpoint；备份同步阻塞请求路径。** 证据：`server/core/data.ts:1536-1538,478-494`。

**12. 🟡 `auth.json` 无文件权限收紧；session token 无客户端绑定、cookie 无 Secure。** 证据：`server/core/auth.ts:44-53,89-124`。

**13. 🟡 移动端无下载入口、无系统级全屏/旋转、`viewport-fit` 缺失与状态栏样式矛盾。** 证据：`index.html:7,24`、`video-player.tsx:602-630`。

---

## 5. 推进方向与建议

### 第 0 批：先把 WIP 收口提交（0.2 人日）

这批代码质量已经过关，别让它漂着。两处必修：

- `server/index.ts` 的路由注册清单加 `import './routes/health'`。
- 删掉 `server/routes/health.ts:2` 那行未使用的 `import express`（否则新加的 typecheck 步骤让 CI 一推即红）。

提交前顺手跑一遍 `npm run typecheck` 和 `npm test` 确认绿灯，然后按功能拆 commit（CI/类型检查、错误中间件与 health、tick 护栏、迁移修正、长路径与碰撞、首屏瘦身）。

### 第一批：写面守卫与成本（约 1.5 人日，最高优先级）

**缩略图/封面接口加守卫 —— 0.3 人日**
做法：`POST /api/thumbnails/:videoId` 与 `PUT /api/videos/:videoId/cover` 加上 `isLocalControlRequest`（或 `isTrustedWriteRequest`），并对不存在的 videoId 返回 404。`auth.ts` 的「无 Origin 即信任」分支若坚持保留，至少在 README 与设置页写明「无口令时局域网可写」。
验收：无口令部署下，非本机脚本调用这两个接口返回 403。

**观看上报不再击穿 facet 缓存 —— 0.4 人日**
做法：把「观看进度变化」从 `noteFacetsChanged()` 里拆出来，改用独立的 `noteWatchChanged()`（bump 一个只影响「已看进度条」的轻量版本），facet census 不再因观看失效。
验收：看一段视频期间反复刷新/翻页，`/api/videos` 不再触发全库 census 重算。

**片单写路径改增量 —— 0.5 人日**
做法：`persistCollections` 改为按片单 id 的 UPSERT（只写变动的片单），`persistVideoPurge` 不再无条件调 `persistCollections()`，而是只清理被删视频在各片单里的条目。
验收：删一个视频只产生与该片单相关的行写，不再整表重写。

**备份触发补观看写 —— 0.3 人日**
做法：`persistWatch` 与 `recordPlayEvent` 接入 `maybeAutoBackupDatabase`（或在它们之上加每日一次的轻量 checkpoint 钩子），让纯观看用户也能落到每日备份。
验收：只看不改的用户，第二天也有新的备份。

### 第二批：移动端与 API 一致性（约 1.5 人日）

**移动端播放手势 —— 0.6 人日**
做法：左/右 1/3 区域双击保留，加「上下滑动 = 亮度/音量」「左右滑动 = seek（带时间预览）」；`PlaylistSidebar` 加 `hidden md:block` 或在小屏改成底部抽屉；`index.html` 补 `viewport-fit=cover` 并处理安全区 padding。
验收：竖屏手机可正常播放且侧栏不占半屏；手势在触屏设备可用。

**GET 端点去副作用 —— 0.4 人日**
做法：`GET /api/videos` 的 reconcile/watchers/scan-revalidate 改为「仅首次或显式触发」；`thumbnails`/`shots`/`device` 的生成与探测从 GET 拆到 POST（或至少加「只读」参数）。
验收：深链、预取、爬虫访问这些端点不再触发任何写。

**API 方言收敛 —— 0.5 人日**
做法：统一分页为 keyset cursor（人脸/历史端点补 limit + cursor）；把纯查询的 POST（`faces/batch`、`faces/match`、`apply-name/preview`）改为 GET 或至少文档化；给批量端点加幂等键（客户端生成 `idempotencyKey`，服务端在窗口内去重）。
验收：三套方言收敛为一套；重放批量请求不再把「重复」报成「失败」。

### 第三批：测试工程与观测（约 1 人日）

**测试 harness 抽共享模块 —— 0.5 人日**
做法：把 33 份 harness 样板抽成 `server/test-fixture.cjs`（wrappedExpress、临时目录、IP 头、环境隔离），测试文件只写行为断言；`node --test` 改为单进程多文件（如果隔离允许）或给 esbuild 缓存落到磁盘（`.cache/server-bundle`）。
验收：新增一个测试文件只需 import fixture，不用复制 100 行样板。

**耗时观测与慢测试 —— 0.3 人日**
做法：CI 加 `node --test --test-reporter=spec` 或输出每文件耗时；给 `shots.test.cjs` 这类已知的重测试加 per-file timeout 与显式注释；把慢测试排到后面。
验收：CI 报告能直接看到哪个文件最慢。

**观测面补健康检查与日志 —— 0.2 人日**
做法：把第 0 批的 `/api/health` 修好之后，再补一个极简结构化日志（时间戳 + 级别 + 模块），把 server 生产代码的 `console.*` 迁移过去并写进 `data/logs/`。
验收：服务异常时不用开控制台就能定位。

### 第四批：小项（0.5 人日，可随提交带走）

- 内存镜像：faces 全量 JSON 可考虑按需解码（`face.data` 只在聚类时解析）。
- WAL：加一个轻量周期 checkpoint（如每小时或每 10k 写）。
- `auth.json`：写盘后 `chmod 0o600`（POSIX），Windows 记录 ACL 现状。
- session cookie：补 `Secure`（当将来支持 HTTPS 时），或至少在局域网 HTTP 下明确声明「明文边界」。
- `viewport-fit=cover` 与安全区。
- 「下载到手机」入口（`/video-stream/:id` 加个下载按钮）。

### 建议不做或靠后

- API 版本化：单二进制场景下可接受，等真有对外集成需求再做。
- 亮色主题、theater 模式、连播倒计时设置：体验项，排在上面的正确性/成本/安全项之后。
- 大 `duplicates.test.cjs` 拆分：可读性债务，不阻塞功能，可随重构顺手做。

---

## 6. 一句话总结

**这一轮的转折在于「建议落地」这件事已经走通，问题开始从「没做」变成「做了但有边界」**。第十四轮的清单几乎全部变成了可提交的代码，而且质量在线——但它同时暴露出两个新的系统性问题：一是**写面的守卫没有覆盖到所有入口**（缩略图/封面接口裸奔），二是**「小操作触发大成本」的写放大**（观看上报击穿缓存、片单整表重写、备份只在元数据写时触发）。

这三类问题有一个共同特征：**它们不会在界面上报错，只会让系统在特定规模或特定输入下慢慢变卡、慢慢丢数据、慢慢被写满磁盘**。这类问题只能靠**成本审计**发现——不是看「功能对不对」，而是看「这个操作触发多少行写、多少缓存失效、多少磁盘占用」。建议先把 WIP 提交（它本身已经过关），然后按「写面守卫 → 成本模型 → 移动端/API 一致性 → 测试观测」的顺序推进，每一项都配一个能复现的验收场景。
