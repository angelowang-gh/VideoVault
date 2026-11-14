# VideoVault 功能短板分析（第十四轮 · 基线 `2fb13a6`）

> **评估基线**：`2fb13a6`（HEAD，工作区干净）。第十三轮基线是 `a2c1c50` + 一批未提交 WIP，其间落了 8 个提交：`21833f1`（跨端合并标签/进度/片单）、`e7b7b79`（上报元数据保存失败）、`606430c`（会话日志上限与统计索引）、`69bc867`（查重前缀哈希深度）、`cb2608e`（逐文件隔离与不可读子目录上报）、`60d2f63`（聚类阈值/夜间小时/线程上限）、`ae86fc5`（模型包条目白名单）、`2fb13a6`（reduced-motion 与不依赖颜色）。
> **方法**：① 逐个核验这 8 个提交；② 在前十三轮没碰过的维度取证——Windows 文件系统边界、首屏体积与加载链、质量门与 CI、日志与可观测性、语言与时区、旧库升级与首次启动。
> **排版**：全文不使用表格。

---

## 0. 一句话结论

**第十三轮的建议基本都被实现了，而且实现质量不错**（8 个提交里 5 个完全达标、2 个部分达标、1 个引入局部新问题）。本轮不再纠缠功能清单，转向四个此前从未被审计过的"地基"层，结果是**三条会真出事的发现**：

**一、后台任务的异常会直接杀死整个服务。** 人脸管道与元数据回填的 `tick()` 里，`loadData()` / `computePending()` 在 try 之外，而调用点是 `void tick()` 且**没有 `.catch()`**——一次数据库读失败就变成 unhandledRejection，Node 15 以后默认直接终止进程。这个仓库的核心能力（人脸整理、时长补全）全部跑在这样的后台循环上。

**二、JSON 时代的老库迁移会把浏览器人脸判决错标成"服务端引擎已处理"，这些人脸永远不会被重算。** 而 SQLite 老库那条迁移路径是对的——**两条迁移路径对同一份数据给出相反结论**，偏偏"JSON→SQLite"这条没有测试覆盖。

**三、`html lang="zh-CN"`，但整个 UI 是英文，README 是中文，`README.en.md` 是 Gitee 模板残骸。** 这不是审美问题，是「目标用户是谁」这个定位问题从没被回答过。

---

## 1. 第十三轮建议的落地核销

**达标的部分。**

`21833f1` 的标签增量合并是对的：`server/routes/meta.ts:266-271` 显式区分「全量 `tagIds`」与「增量 `addedTagIds/removedTagIds`」并互斥校验，`:303-315` 基于**已存储集合**计算而非客户端快照；老客户端走的是另一个端点 `PUT /api/videos/:id/tags`（全量替换，语义未变），不会被误判。`collections` 的同步链路完整：`routes/collections.ts` 的写操作 → `core/data.ts:807-809` → `core/library-version.ts:55-57` → 客户端 `store/index.tsx:535-538` 重拉。

`cb2608e` 达标：同步 walk 已改为逐文件隔离（`server/core/scan.ts:351-387`，异步孪生函数同构 `:231-270`），不可读子目录被统计并上报到 `/api/library/scan-health`（`scan.ts:163-168,505-539`、`routes/library.ts:1238-1241`），设置页能看到「N subfolder(s) unreadable」（`settings/scan-paths-section.tsx:295-304`）。

`69bc867` 达标且取舍明确：`duplicatesPrefixMb` 0–4096 MB，**默认 0 = 全文件哈希，行为与旧版一致**（`server/routes/duplicates.ts:53-59,255-257`），UI 下拉已暴露（`src/components/layout.tsx:711-726`）。截断哈希的碰撞风险被明确告知用户（「identical prefixes are not proof of identical files」，`:714-716`），且截断哈希**不写入缓存**（`:254-258,309-313`）。

`60d2f63` 达标：新增 `server/core/face-settings.ts:10-30,43-65`，三个阈值（合并/锚点/重聚类）读取改为函数调用而非模块常量，默认值与旧硬编码一致；夜间起止与线程数**已落库**（`face-pipeline.ts:419-424,490-497`），不再只是环境变量。

`ae86fc5` 达标：模型包条目改为严格 basename 白名单 + ≥1MB 体积校验（`face-engine.ts:292-309`）。

**部分达标的两项。**

`21833f1` 的 **watch 位置不是真合并**，只是「2s 宽限的最后写入者获胜 + 陈旧报告回传权威状态」（`server/routes/watch.ts:20,46-51,54-59`）。它还**引入了一个新问题**：比较的是客户端 `playedAt`（`src/lib/api.ts:172-185`）与服务端写入的 `lastPlayedAt`（`watch.ts:58`），**两个时钟域混用**——客户端时钟慢超过 6.5 秒时，进度写入会被系统性静默拒绝。

`2fb13a6` 的 reduced-motion 达标（`src/index.css:138-149` 全局覆盖）；但"不依赖颜色"只做了一半：卡片的 `MiniStars` 已有虚线描边 + `aria-label`（`video-card.tsx:315-341`），**播放器面板的星级仍只用透明度区分来源且每颗星无 `aria-label`**（`player/meta-editor.tsx:116-137`）；更麻烦的是它**引入局部新问题**——全局 `:focus-visible` 规则存在（`index.css:126-136`），但多数输入框用 `focus-visible:outline-none` 覆盖掉描边改用颜色光环（`video-card.tsx:1078`、`face-engine-panel.tsx:39`），个别控件**直接去掉焦点指示且无替代**（`people-page.tsx:1014`、`person-name-suggestions.tsx:118,162`，只靠边框变色）。

`e7b7b79` 基本达标：`meta-editor.tsx:34-48,68-76` 与 store 层（`store/index.tsx:581-594`）都不再吞错；但仍有静默路径——`metadata-fields.tsx:35-42,152-159` 的「新增选项」只有 try/finally 无 catch，播放器进度与看完标记仍 `.catch(() => {})`（`video-player.tsx:323,534`）。

`606430c` 部分达标：保留 365 天、无条数上限，清理在**写入时**触发、进程内每天最多一次（`core/data.ts:693-706,720`），不会误删当前会话；统计窗口已下推 WHERE 并用上索引（`:135-138,250,768-773`）。但每日曲线仍把窗口内所有行进 JS 分桶（`:752-760`），top 列表仍是无 WHERE 的全表 GROUP BY（`:782-784`）。

**遗留未动（连续第五轮）。** CI 仍无 `npm run build`；`video-player.tsx:293-306` 续播仍读窗口数组；`stream.ts:567,813` 仍 `-sn`；硬件编码器运行期仍无软编回退（`:604-613`）；ONNX 解压仍非原子（`face-engine.ts:283-310`）；`meta-backfill` 仍未 journal。

**测试是本轮最刺眼的一项。** 8 个提交**零新增测试文件**（仍是 39 个），而新增行为几乎全无服务端断言：全仓测试里检索 `classification`/`addedTagIds`/`unreadableDirs`/`nightOnly`/`faceThreads` 均为 0 命中。查重测试只是把响应快照补上 `prefixMb: 0` 字段以适配新返回体（`duplicates.test.cjs:428,592`），**并未覆盖截断哈希行为本身**。

---

## 2. 本轮核心发现（全新维度）

### 2.1 🔴 后台 tick 的异常会直接终止整个服务进程

`server/core/face-pipeline.ts:551` 的 `const data = loadData(true)` 在 try 之外（try 从 `:576` 才开始），`:555` 的 `computePending`、`:569` 的 `findVideo` 同理。`server/core/meta-backfill.ts:103` 的 `computePending(false)` 也在 try 之外（try 从 `:113` 才开始）。

而调用点全是 `void tick()`，**没有 `.catch()`**：`face-pipeline.ts:607,618,620`、`meta-backfill.ts:125,127`。于是：一次数据库读失败（磁盘满、DB 句柄异常、一次偶发 I/O 错误）→ tick 抛错 → unhandledRejection → **Node 15 以后默认终止进程**。项目里的人脸整理与元数据补全是常驻后台循环，等于把整个服务的可用性押在"DB 读永不失败"上。

同时，`server/` 下**没有 Express 错误处理中间件**，也没有 `uncaughtException` / `unhandledRejection` 兜底（全仓仅 1 处 `NextFunction`，是 `authGate` 的正常签名）。路由未捕获的抛错会落到 Express 默认处理器，返回 HTML 而非 `{success:false,error}` 信封，前端 `src/lib/api.ts:19-21` 只能降级成 `Request failed (500)`，真实原因丢失。

### 2.2 🔴 JSON→SQLite 迁移会把浏览器人脸判决错标为"服务端已处理"

`server/core/data.ts:1057-1058` 的 `persistAllData` 把 `next.faceProcessed` 的每个键统一写成 `engine = FACE_ENGINE_ID`（`'buffalo-l-arc512'`，`core/face-engine.ts:35`），而加载侧 `:341-346` 只把 `engine = FACE_ENGINE_ID` 的行算作"已处理"。

但旧 JSON 里的 `faceProcessed` 是**浏览器 face-api 引擎的判决**——`data.ts:281-285` 的注释明确说旧形状的行属于 legacy 引擎，迁移时被打成 `'faceapi'`。走 JSON 迁移路径（`data.ts:1237` 的 `persistAllData(legacy)`）时，它们却被贴上 buffalo-l 标签 → `face-pipeline.ts:442` 的 `if (data.faceProcessed[videoId]) continue` **永久跳过这些视频的服务端人脸分析**。

对照：SQLite v0→v2 的迁移（`data.ts:286-297`）是**正确**的（打成 `'faceapi'`）。**两条迁移路径对同一份数据给出相反结论**，而"JSON→SQLite"这条恰好没有测试覆盖——`server/app-data-backup.test.cjs:456-497` 的 legacy 用例只断言 tags / scanPaths / library-snapshot，没碰 `faceProcessed` / `faces` / `faceClusters` / `watchState` / `collections`。

这批视频不会报错、不会消失，只是**永远没有人脸**——属于最难被用户发现的一类故障。

### 2.3 🔴 Windows 文件系统边界：id 是 32 位路径哈希

`server/core/scan.ts:12-20` 的 `generateVideoId` 对**完整路径字符串**做 32 位哈希取绝对值转 base36。由此派生三个问题：

**路径一变 id 就变。** 移动或重命名必然改 id，只能靠 `server/core/data.ts:1430-1460` 的 `reconcileLibrary`「同大小 + 文件名相似度 ≥ 0.5」启发式搬运标签/评分/进度/人脸。`data.ts:1448` 的 `if (!sameName && similarity < 0.5) continue` 意味着 `clip01.mp4 → 最终版.mp4` 这类改名**直接丢记录**——而这个行为已被 `server/migrate-meta.test.cjs:249-261` 固化成"预期行为"。

**32 位碰撞被静默吞掉。** 扫描按 id 建表、去重用 `seen` 集合按 id 折叠（`routes/library.ts:324-329`），`videos` 主键是 `(scan_path, video_id)`（`data.ts:183`）。一万个文件的碰撞概率约 1.2%，十万个必然碰撞——碰撞的两个文件里有一个**永远不会出现在资料库里**，且对应行被覆盖，全程没有任何告警。

**MAX_PATH 260 没处理，但失败点落在外部进程上。** Node 自身 fs 会自动转 `\\?\`，所以扫描**能发现**长路径文件；但交给外部程序的都是普通路径——`core/media.ts:156`、`routes/stream.ts:217-220,559-563,728-732,1523-1527` 把源路径给 ffmpeg.exe，`routes/library.ts:1004` 给 PowerShell、`:111` 给 explorer.exe。这些不认 `\\?\`，超过 260 字符直接失败，于是**缩略图、截图、重封装、HLS、回收站、定位全挂**，错误还被 `media.ts:162-164` 的 `console.error` 吞成 stderr。

**大小写不敏感卷上的重复条目。** `routes/library.ts:931-941` 用 `data.scanPaths.includes(normalizedPath)` 去重，是**大小写敏感**的字符串比较，`path.resolve` 在 Windows 上也不折叠大小写。在 macOS/网络盘/大小写不敏感的卷上加入 `C:\Videos` 与 `c:\videos` 会被当成两个扫描根，而 id 哈希的是路径字符串 → 同一文件产生两个 id → 资料库出现两条独立条目（各自缩略图、标签、进度）。

**做对的部分**：保留设备名不致命（扩展名白名单已排除无扩展名文件），emoji/中文/空格文件名全程安全（缓存按 id 命名 `core/paths.ts:60-72`，reveal 用 `windowsVerbatimArguments` + 引号包裹 `routes/library.ts:111-113`，并有中文/逗号/`&` 的专门用例 `server/duplicates.test.cjs:2623-2633`）。

### 2.4 🟠 首屏 726 KB，其中 317 KB 是拼音库

`dist/assets/index-D6AnnXtY.js` = 726.6 KB。`node_modules/pinyin-pro/dist/index.js` = 316.7 KB，经 `src/lib/pinyin.ts:1` → `src/lib/store/derive-view.ts:3` → `src/lib/store/index.tsx:20` **静态导入**进入入口 chunk——拼音检索是"锦上添花"功能，却让每个用户首屏多下 317 KB。

`vite.config.ts` 只有 19 行、**无 `build.rollupOptions`**，所以 `@tanstack/react-virtual` 与 36 个文件的 lucide 图标导入全部挤在入口 chunk。dist 总量约 2.75 MB（JS ~1.47 MB + CSS 43 KB + `dist/images/empty-state.png` **1.15 MB** + icons 83 KB）。hls.js 做得好：`player/use-hls.ts:95` 用动态 import，独立成 581 KB 的独立 chunk，不进首屏。

**Google Fonts 的 `@import` 阻塞首屏**：`src/index.css:1` 的 `@import url('https://fonts.googleapis.com/...')` 被原样保留在产物 CSS 第 1 行。CSS `@import` 必须位于样式表最前，浏览器须先跨域取回 Google 的 CSS 才能应用本样式表，形成**首屏串行阻塞**；对一个跑在本机的局域网应用，外网不可达时这个请求会挂到超时，而 `public/sw.js:46` 明确不缓存跨域请求，每次冷启动都要重付（字体 fallback 存在，视觉不至于崩）。

PWA 离线策略本身设计正确（`sw.js:21-22` 排除 `/api /video-stream /dlna /auth`），但**离线可用面几乎为零**：`sw.js:24-30` 的 install 用 `cache.add('/')`，服务器不可达时 install 直接失败、SW 根本不注册；已注册时用户看到的是 `sw.js:79` 生成的 503 页面，没有离线只读视图。

### 2.5 🟠 质量门：CI 跑在错误的平台上，也不做类型检查

**CI 只跑 ubuntu**（`.github/workflows/ci.yml:10`）。项目强依赖 Windows：`routes/library.ts:111` explorer.exe、`:1004` PowerShell 回收站、`server/index.ts:106-111` PowerShell 清孤儿 ffmpeg、`core/media.ts:156` ffmpeg-static 的 Windows 版本。测试之所以能过，是因为 harness 伪造了平台（`server/duplicates.test.cjs:349` 默认 `'win32'`），于是**"非 Windows 返回 501"成了唯一被真实走过的平台分支**。

**CI 从不做类型检查，也不构建前端**：`ci.yml:18-19` 只有 `npm ci` + `npm test`；`tsconfig.app.json:13-15` 开了 `strict` + `noUnusedLocals` + `noUnusedParameters`，但 `tsc -b` 只存在于 `package.json:10` 的 `build` 里。**服务端类型错误没有任何闸门拦截**——这已是连续第五轮。

**没有 lint**：仓库无 eslint/prettier 任何配置文件，`package.json` 无 `lint` 脚本。

**测试清单手写**：39 个测试文件逐个列进 `node --test`，新增一个 `*.test.cjs` 忘了改这行，CI 会**静默不跑**且无任何提示。

**测试依赖未声明的传递依赖**：`server/server-bundle.cjs:12-14` 通过 `createRequire` 从 node_modules 里捞 `esbuild`——它只是 vite 的传递依赖，不在 `package.json` 任何 dependencies 段。vite 一旦不再平铺 esbuild，**33 个 server 测试会在 require 阶段整体崩**。

**混合 registry**：`package-lock.json:2346` 只有 express 一项解析自 `registry.npmmirror.com`，其余来自 npmjs——CI 会从第三方镜像拉 express，既不可复现也是供应链面。

### 2.6 🟠 可观测性：没有日志体系、没有健康检查、没有错误中间件

全仓只有一个日志通道：`console.log` 与 `console.error` 两级。server 生产代码约 66 处（core 29、routes 20、scripts 14、index 3），前端 11 处。**没有 pino/winston/morgan 类依赖，没有请求日志中间件**（`server/app.ts` 全部 36 行只有 authGate / compression / json 三层），输出只进 stdout/stderr——`npm start` 的控制台一关，诊断线索全丢。

**没有 `/api/health`**：最接近的 `routes/library.ts:1238` 只报告扫描根在线，不报告 DB 可写、ffmpeg 可用、磁盘余量、模型是否就绪，外部监控无从探测。

**磁盘满（ENOSPC）没有专门处理**：`core/data.ts:544-566` 的 `guardedPersist` 用一个 catch 兜住"disk full / SQLITE_BUSY / corruption"三类错误，打印一行后 re-sync 内存再 rethrow——磁盘满与其它错误被混为一谈；转码与缩略图输出目录写满时，用户只得到 ffmpeg 的 stderr。

### 2.7 🟡 语言与时区：定位、声明与实现三者不一致

- **UI 全英文，README 全中文，`README.en.md` 是 Gitee 模板残骸**：`README.en.md` 只有 840 字节，内容是 `# app / #### Description / app / #### Software Architecture`——英文用户拿到的是一份空文档。`src/` 下 49 个 tsx 里可见文案全是英文（`video-grid.tsx:358-361` 的 "Welcome to VideoVault"、`folder-picker.tsx:60` 的 "This PC"）。
- **`lang` 声明与实际语言矛盾**：`index.html:2` 是 `<html lang="zh-CN" class="dark">`，渲染出来的却是英文——屏幕阅读器用中文语音合成读英文句子，浏览器"翻译成中文"提示反复出现，将来用 `:lang()` 写 CSS 分支也会全部走错。
- **时区分裂**：月份/年度分桶服务端用**服务器本地时区**（`routes/library.ts:137-146`），客户端用**浏览器本地时区**（`src/lib/store/derive-view.ts:9-13`）；观看统计的"每日"桶是服务器时区（`core/data.ts:741-744`），历史页却用浏览器时区渲染（`history-page.tsx:249`）。**LAN 客户端与服务端不同区时，侧栏月份计数与历史页日期互相矛盾。**
- **备份文件名用 UTC，其余全用本地时区**：`core/data.ts:476` 的备份名来自 `new Date().toISOString()`，而日桶、月桶都是本地时区。UTC+8 用户本地 08:00 生成的备份，文件名里却是前一天 00:00，与"每日备份"的直觉相反，也让按名排序的轮转（`data.ts:60-63,1133-1136`）与真实时间错位。
- 达标的：文件大小与时长格式化（`src/lib/utils.ts:8-22`，1024 进制 + `m:ss`/`h:mm:ss`，与 locale 无关）。

### 2.8 🟡 首次启动与"清空重来"

**加了文件夹但扫不到视频 = 死胡同。** `src/components/video-grid.tsx:349-397` 的 onboarding 卡片（选目录 → 扫描秒数 → 进网格）做得很完整；但当 `scanPaths.length > 0` 而库为空时走的是 `:399-420` 的通用空状态「No videos found in the scanned folders」——**没有任何"换文件夹 / 重新扫描"入口**，用户只能自己去设置页。

**没有"清空重来"的逃生口。** `core/data.ts:1231-1234` 用 `settings.initialized` 判首次初始化，`:1191-1193` 在"fresh seed 且存在备份"时自动恢复最新备份。这对磁盘损坏是有意的抢救（注释在 `:1186-1194`），但用户**故意**删掉 `videovault.db` 想从头开始时，下次启动会把旧库悄悄恢复回来，且没有任何开关能关掉这个行为。

---

## 3. 功能盘点（本轮增量视角）

本轮不重复罗列功能面，只补三条此前没被看见的"能力"：

**旧数据兼容层**：JSON 时代 → SQLite 的取证做得很不错（`core/data.ts:1143-1156` 依次尝试 `app-data.json` 与 `.bak-*`，`:1240-1244` 迁移成功后把原文件改名留存 `.imported-` 而非删除，损坏文件也保留现场），schema 版本与迁移数组干净幂等（`:232-236,243-255`，高于当前版本直接抛 `SchemaVersionError` 拒绝启动），回归覆盖到"重复启动不重复建表"（`server/schema-migrations.test.cjs:203-207`）。**但 JSON→SQLite 这条路径本身有错**（§2.2）。

**Windows 集成**：资源管理器定位（`windowsVerbatimArguments` + 引号包裹）、系统回收站（PowerShell 脚本）、SSDL/DLNA 广播、ffmpeg-static 自带二进制。**这些都是 Windows 专属能力，也都没有在真实 Windows CI 上验证过**（§2.5）。

**可移植性边界**：实际可跑在非 Windows（服务端有 platform 分支，`:2720-2723` 返回 501），但定位、回收站、孤儿清理全不可用；数据目录跟随 `process.cwd()`（`core/paths.ts:7`），换个目录启动就是另一个库。

---

## 4. 短板清单（按危害排序，纯文本）

**1. 🔴 后台 tick 的异常会终止整个进程（`void tick()` 无 catch + 关键读在 try 之外）。** 证据：`server/core/face-pipeline.ts:551,555,569,607,618,620`、`server/core/meta-backfill.ts:103,125,127`。

**2. 🔴 JSON→SQLite 迁移把浏览器人脸判决标成服务端引擎，人脸永不重算；且该路径无测试。** 证据：`server/core/data.ts:281-285,1057-1058,1237` vs 正确路径 `:286-297`、`server/app-data-backup.test.cjs:456-497`。

**3. 🔴 视频 id 是 32 位路径哈希：改名丢记录、碰撞静默吞文件、MAX_PATH 只在外部进程炸、大小写不敏感卷产生重复条目。** 证据：`server/core/scan.ts:12-20`、`server/core/data.ts:1430-1460`、`server/routes/library.ts:324-329,931-941`、`server/core/media.ts:156`。

**4. 🟠 CI 只跑 ubuntu、不做类型检查、不构建前端（连续第五轮）。** 证据：`.github/workflows/ci.yml:10,18-19`。

**5. 🟠 本轮 8 个提交零新增测试；新增行为（增量分类、play_events 保留、夜间窗口、线程数、不可读目录）全无服务端断言。** 证据：`server/*.test.cjs` 中相关关键字 0 命中。

**6. 🟠 首屏 726 KB（pinyin-pro 317 KB 静态导入）、无 manualChunks、Google Fonts `@import` 阻塞、offline 插图 1.15 MB。** 证据：`dist/assets/index-D6AnnXtY.js`、`src/lib/pinyin.ts:1`、`vite.config.ts`、`src/index.css:1`。

**7. 🟠 无日志体系、无 `/api/health`、无 Express 错误中间件、ENOSPC 与其它错误混为一谈。** 证据：server 生产代码 ~66 处 `console.*`、`server/app.ts`、`server/core/data.ts:544-566`。

**8. 🟠 测试依赖未声明的传递依赖 `esbuild`；`package.json` 无 `lint`；测试清单手写；lock 文件混用第三方 registry。** 证据：`server/server-bundle.cjs:12-14`、`package.json:13`、`package-lock.json:2346`。

**9. 🟡 UI 全英文 / README 全中文 / `README.en.md` 是 Gitee 模板；`html lang="zh-CN"` 与实际语言矛盾。** 证据：`index.html:2`、`README.en.md:1-6`、`src/components/video-grid.tsx:358-361`。

**10. 🟡 时区分裂（服务端分桶 vs 浏览器渲染）、备份名用 UTC 与"每日"直觉相反。** 证据：`server/routes/library.ts:137-146` vs `src/lib/store/derive-view.ts:9-13`、`server/core/data.ts:476,741-744`。

**11. 🟡 扫描与查重对符号链接策略相反；扩展名清单仍未补 `.m2ts/.mts/.divx/.f4v/.ogm/.asf`。** 证据：`server/core/scan.ts:363-376` vs `server/routes/duplicates.ts:168,200-201`、`server/core/paths.ts:23-28`。

**12. 🟡 空库死胡同（无"换目录/重扫"入口）、删库后旧库被自动恢复且无开关。** 证据：`src/components/video-grid.tsx:399-420`、`server/core/data.ts:1191-1193,1231-1234`。

**13. 🟡 a11y 半成品：播放器星级仍只靠透明度、个别控件去掉焦点指示无替代；watch 仲裁混用两个时钟域。** 证据：`src/components/player/meta-editor.tsx:116-137`、`src/components/people-page.tsx:1014`、`server/routes/watch.ts:20,46-51,58`。

---

## 5. 推进方向与建议

### 第一批：止血——进程存活与迁移正确性（约 1.5 人日）

**后台 tick 加护栏 —— 0.4 人日**
做法：`face-pipeline.ts` 的 `loadData/computePending/findVideo` 移进 try；`meta-backfill.ts:103` 同理；所有 `void tick()` 改成 `void tick().catch(err => recordLastError(err))`；并在 `server/index.ts` 加 `process.on('unhandledRejection')` / `uncaughtException` 兜底（记日志 + 不退出，或至少退出前落一条 journal）。
验收：人为让 DB 读失败一次，服务不退出、面板能看到错误、下一 tick 继续工作。

**Express 错误中间件 —— 0.3 人日**
做法：`server/app.ts` 加 `(err, req, res, next)` 处理器，统一返回 `{success:false,error}`；后台异常与 HTTP 异常都走它，前端 `api.ts` 不再降级成 `Request failed (500)`。
验收：任意路由抛错时前端拿到可读错误文案。

**修 JSON→SQLite 迁移的人脸引擎标记 —— 0.3 人日**
做法：`persistAllData` 写 `faceProcessed` 时按 legacy 形状写 `engine='faceapi'`，与服务端引擎标签区分；补一条测试覆盖 JSON→SQLite 的 `faceProcessed`/`faces`/`watchState`/`collections`。
验收：从 JSON 老库导入后，这些视频会被服务端人脸管道重新分析。

**id 碰撞与路径规范化 —— 0.5 人日**
做法：把 `generateVideoId` 从 32 位路径哈希换成更宽的哈希（或 `sha1(path)` 截断），并在扫描时检测 id 碰撞（同 id 不同路径 → 记日志 + 加后缀）；`scanPaths` 去重改成大小写不敏感比较（Windows/macOS）。
验收：构造两个路径哈希相同的文件，不再出现"一个文件凭空消失"。

### 第二批：质量门（约 1 人日）

**CI 补齐 —— 0.4 人日**
做法：`ci.yml` 增加 `npm run build`（含 `tsc -b`）与 `npm run typecheck`（新增独立脚本）；加一个 `windows-latest` 矩阵跑 `npm test`（至少让 explorer/回收站分支被真实覆盖）；把测试清单从手写改成 `node --test server src` 或 glob。
验收：类型错误在 CI 被拦；Windows 作业覆盖到真实平台分支；新增测试文件无需改清单。

**声明测试用到的传递依赖 —— 0.1 人日**
做法：把 `esbuild` 显式写入 devDependencies（或改用 vite 自带 API）。
验收：删掉 node_modules 重装后测试仍能启动。

**为最近三个提交补测试 —— 0.5 人日**
做法：增量分类路由（added/removed 互斥校验 + 存储集合计算）、play_events 保留与清理、meta-delta 的 tagIds patch、夜间窗口与线程数的落库与读取、unreadableDirs 上报。
验收：这五个行为各有断言，CI 绿灯不再依赖"没人改坏"。

### 第三批：Windows 边界与可观测性（约 1.5 人日）

**长路径 —— 0.5 人日**
做法：所有交给 ffmpeg / powershell / explorer 的路径统一加 `\\?\` 前缀（`core/media.ts`、`routes/stream.ts`、`routes/library.ts`），并给失败场景补一句可读错误。
验收：把一个文件放到 >260 字符路径下，缩略图、截图、播放、定位全部可用。

**日志与健康检查 —— 0.5 人日**
做法：引入一个极简结构化日志（时间戳 + 级别 + 上下文），把 server 生产代码的 66 处 `console.*` 迁过去并写进 `data/logs/`；加 `GET /api/health`（DB 可写、ffmpeg 可用、磁盘余量、模型就绪、后台任务状态）。
验收：服务异常时不用开控制台就能定位；健康检查能反映磁盘不足。

**ENOSPC 单独处理 —— 0.2 人日**
做法：`guardedPersist` 把 disk full 与其它错误分开，前者抛可读错误并暂停后台写入任务，避免继续把磁盘写爆。
验收：磁盘写满时收到明确提示而不是一行混合日志。

**符号链接策略统一 —— 0.3 人日**
做法：扫描与查重对符号链接采用同一策略（跟随或都拒绝），并在扫描状态里报告被跳过的链接数；扩展名清单补 `.m2ts/.mts/.divx/.f4v/.ogm/.ogv/.asf`。
验收：软链视频要么正常入库并可查重，要么在 UI 上明确说明被跳过。

### 第四批：产品定位与前端体积（约 1.5 人日）

**语言定位决断 —— 0.3 人日**
做法：先定 UI 主语言（中文或英文）。若维持英文：把 `index.html` 的 `lang` 改成 `en`，删除或重写 `README.en.md`（现在是 Gitee 模板），把 README 主文档改成英文或明确标注"英文界面 + 中文文档"。若改中文：工作量更大，但一致。
验收：`lang` 属性与界面语言一致，README 不再出现空模板。

**首屏瘦身 —— 0.6 人日**
做法：`pinyin-pro` 改为动态 import（拼音键只在用户输入中文或后端返回拼音键时才需要）；`vite.config.ts` 加 `manualChunks` 拆 vendor（react / virtual / lucide / pinyin）；`src/index.css` 的 Google Fonts `@import` 改为 `<link rel=preconnect>` + `<link rel=stylesheet>` 或直接用系统字体栈；`dist/images/empty-state.png` 换 WebP/AVIF 并压缩。
验收：首屏 JS 降到 400 KB 以内，首屏不再有跨域阻塞请求。

**离线与首次启动 —— 0.4 人日**
做法：`sw.js` 的 install 不再依赖 `cache.add('/')`（服务器不可达时也要能注册）；空库状态加"换目录 / 重新扫描"按钮；设置里加"忽略历史备份、从零开始"开关，关掉自动恢复。
验收：断网冷启动能看到上次打开的界面并有明确提示；用户能真正清空重来。

### 第五批：其余小项（0.5 人日，可随提交带走）

时区统一（分桶与渲染都定一个基准，建议统一用本地时区并注明）、备份名改用本地时间、播放器星级加非颜色通道、个别控件恢复焦点指示、`browse-dir` 的错误分类细化与条目上限、`video-card.tsx` 列表视图标题、`metadata-fields.tsx` 的 catch。

---

## 6. 一句话总结

**这一轮的功能清单几乎不用再写了——问题不在功能，在地基。** 三个新发现恰好构成一条链：**后台任务的异常会杀死服务进程（可靠性）→ 老库迁移路径会把人脸永久标记成"已处理"（正确性）→ id 是 32 位路径哈希而 Windows 的路径规则远比想象复杂（数据模型）**。这三件事有一个共同特征：**它们不会报错、不会在界面上留下痕迹，只会让某些视频"安静地"失去东西**——人脸没了、记录没了、条目没了。这类问题只能靠**穷举式审计 + 断言式测试**发现，靠读代码读不出来。

而质量门的现状让这一切更危险：CI 跑在错误的平台上、不做类型检查、没有 lint，本轮 8 个提交零新增测试，新增行为全部无断言。**建议这一轮把重心彻底放在"可验证"上**——先把后台 tick 护栏与迁移正确性修掉（1.5 人日），再把 CI 补成"类型检查 + Windows 矩阵 + 不手写清单"（1 人日），然后是长路径、日志与健康检查（1.5 人日）。功能面已经很宽了，现在最值钱的是让这些功能**可被验证**。
