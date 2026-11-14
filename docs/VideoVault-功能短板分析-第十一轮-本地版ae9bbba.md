# VideoVault 功能短板分析（第十一轮 · 基线 `ae9bbba`）

> **评估基线**：`ae9bbba`（HEAD）。第十轮基线是 `f4c493d`，其间落了 5 个提交：`0520536`（README 校对）、`fb9c356`（模型下载流式化 + 显式触发）、`d242a45`（schema 版本 + 外键 + busy_timeout）、`ae9bbba`（后台任务 journalling）、`723884e`（文档）。
> **方法**：① 逐个核验这 4 个代码提交是否达到第十轮写的验收标准，以及有没有引入新问题；② 在**前十轮没碰过的维度**上取证——破坏性操作的影响面与恢复路径、功能可发现性、备份导出的真实覆盖度、测试盲区、DLNA 边界。
> **排版**：全文不使用表格，均为条目式叙述。

---

## 0. 一句话结论

**第十轮的「第 0 批」起作用了：四个提交准确命中了上一轮列的项（README、模型下载、SQLite 三件套、任务 journalling），且质量高于预期——尤其是 SQLite 那一项，迁移幂等、外键只建在片单上、先清孤儿再开约束，没有踩我担心的历史数据坑。** 但同一个清单里**最便宜的三项仍然没动**：CI 还是不跑 `npm run build`、续播还是读窗口数组、`-sn` 还在剥字幕。

本轮最重要的新发现是：**「导出备份」这个功能名不副实**——它导出的不是完整应用状态，而导入动作会整表清空包括人脸合并历史在内的 12 张表。也就是说，用户按 UI 的引导做「导出 → 导入」这一趟，会**永久丢掉人脸合并的撤销能力**，而他以为自己做的是一次灾难恢复演练。其次是破坏性操作的待遇严重不均：人脸合并有预览令牌 + 撤销，标签级联删除和片单删除却连「将影响多少条」都不说。

---

## 1. 功能盘点：这个 App 现在到底有什么

按代码里的真实模块归拢（不是照抄 README），便于判断短板该往哪补。

**库与文件层**：多目录递归扫描与 chokidar 实时监听、文件移动/重命名后的元数据迁移保护、孤儿数据报告与清理、应用内回收站（还原时恢复标签/评分/进度/片单归属）。

**元数据层**：彩色标签、星级评分、国家/场景/人物三维归类、片单（有序、可连播）、剧集自动分组（`S01E02` / `第x季第y集` / `EP03`）、文件名离线解析标题与年份。

**播放层**：独立播放页、观看进度上报与续播、场景检测章节与跳转、片单/剧集自动连播、完整键盘快捷键、随机「随便看看」。

**兼容性层（这是差异化能力）**：无损 remux 成 MP4、HLS 实时边转边播、单条与批量转码副本队列、硬件编码器自动探测（NVENC/QSV/AMF/MF）、转码缓存配额与分层淘汰。

**智能层**：服务端 ONNX 人脸检测与聚类、合并建议与预览、合并撤销、基于文字线索的姓名候选。

**运维层**：SHA-256 精确查重、每日数据库备份与恢复、应用数据 JSON 导出导入、缓存统计与重建、后台任务 journal。

**局域网层**：DLNA 投屏、可选访问密码（scrypt + session + 登录限速）、PWA 离线壳。

**判断**：功能面已经相当宽，真正缺的不是「再加一个页面」，而是**已有能力的可信度**——备份到底备了什么、删除到底删了什么、核心转码链路在异常机器上能不能兜底。下面按这个思路展开。

---

## 2. 第十轮清单核销

### 已落地，且质量达标

**SQLite 三件套（`d242a45`）—— 达标。**
`PRAGMA user_version = 2`，迁移数组依次是 `face_processed.engine` 与片单外键；`busy_timeout = 5000`；迁移期间关外键、完成后开启（`server/core/data.ts:200-236,243-255`）。
唯一的外键是 `collection_items.collection_id → collections.id ON DELETE CASCADE`，并且**先清理无片单的成员行再建约束**（`data.ts:145-157,257-279`）。我上一轮担心的「历史孤儿记录让迁移直接失败」没有发生：`watch_state` / `video_tags` / `faces` / `recently_deleted` 这些面向视频的表**刻意不建外键**，所以已删视频的残留行不会阻塞；片单全量重写虽然先删父表，但 CASCADE 保证了安全。老库升级与重复启动都有测试（`server/schema-migrations.test.cjs:157-207`）。这一项可以当范本。

**README 事实校对（`0520536`）—— 达标，但英文版没跟上。**
模型路径、两个人脸模型文件名、`onnxruntime-node`、无 CORS、目录结构都已与代码一致（`README.md:69-84,124`）。两处小尾巴：`README.md:124` 仍写「首次启用……服务端下载」，没写明现在需要手动确认；`README.en.md:1-37` 还是模板占位内容，等于英文版不存在。

### 已落地，但有明确的收尾缺口

**模型下载（`fb9c356`）—— 部分达标。**
改对了：用 `pipeline` 流式写 `.part`，不再有 chunks 数组；60 秒空闲超时、3 次重试、Content-Length 与最小大小校验、ZIP 解压校验（`server/core/face-engine.ts:96-102,249-299,303-330`）；下载入口在设置/People 的引擎面板，需要确认，流水线缺模型时只等待、不再自动拉（`src/components/face-engine-panel.tsx:66-76,144-154`、`server/core/face-pipeline.ts:541-545`）。
**缺口**：ONNX 直接解压到正式路径，而就绪检查只看文件是否存在（`face-engine.ts:76-79,292-299`）。**解压过程中进程被杀，会留下半个模型文件，下次启动被误判为 ready**，人脸引擎随后以难以诊断的方式失败。不支持断点续传（每次先删 `.part`）可以接受，但「半个文件即就绪」不行。

**后台任务 journalling（`ae9bbba`）—— 部分达标。**
转码队列、人脸当前视频、cache-rebuild 已写入 `data/job-journal.json`；重启后分别是自动续跑、自动优先重排队、仅保留中断快照（`server/core/job-journal.ts:10,45-64`、`server/routes/stream.ts:1341-1350,1415-1448`、`server/core/face-pipeline.ts:600-615`、`server/routes/library.ts:1668-1689`）。前端有转码悬浮队列和缓存中断提示（`convert-queue-indicator.tsx:25-55,69-119`、`settings/cache-section.tsx:185-194`）。每种任务只留一条、完成即清，不会无限增长。
**缺口**：`meta-backfill` 没有 journal，进度与重试次数仍是内存态（`server/core/meta-backfill.ts:36-42,61-74`）。

**确认对话框 —— 已修。**
`src/components/ui/confirm.tsx:25-43,49-75` 已改为原生 `<dialog>.showModal()`，有隐式 dialog role、焦点圈定与 Esc，上一轮那条 🔴 可以核销。

**测试登记 —— 达标。** 当前 39 个测试文件全部登记在 `package.json:13` 的显式清单里，没有漏配。

### 仍未动（连续第三轮）

- **CI 不跑 build**：`.github/workflows/ci.yml` 末尾仍然只有 `npm ci` + `npm test`。服务端类型检查已经接进了 `npm run build`，却从来不在 CI 执行。
- **深链续播**：`src/components/video-player.tsx:295` 仍是 `const watch = videos.find(v => v.id === videoId)?.watch`，而 `:35` 已经解析出了 `fetchedVideo`。直开窗口外的视频，续播提示依然可能不出现。
- **字幕被主动剥离**：`server/routes/stream.ts:567` 与 `:813` 仍有 `-sn`。
- **硬件编码器无运行期软编回退**：`stream.ts:1208-1210` 的 `libx264` 只用于「编码器不可用时的预先选择」，HLS 与转码进程一旦非零退出就直接报错（`:604-612`、`:1544-1548`）。这是第九轮实测复现过的核心链路缺陷，至今原样。
- **DNS rebinding 守卫**：`server/core/access.ts` 的 Host 比较未变。

---

## 3. 本轮核心发现

### 3.1 🔴 「导出备份」不是完整备份，而导入会抹掉人脸合并的撤销历史

`GET /api/app-data/export` 的实现就三行：取内存 `AppData`，`JSON.stringify(data, null, 2)` 直接 `res.send`（`server/routes/backup.ts:83-93`）。它**不打包数据库文件，也不包含 thumbnails / faces / shots / remuxed / HLS 任何内容**。

更关键的是覆盖度不对齐：

- 导出对象是 `AppData`（`server/core/types.ts` 的 `AppData` 接口），里面**没有** `play_events`、回收站记录、人脸合并历史、library snapshot、查重哈希。
- 导入走 `persistAllData`，会**整表 DELETE 12 张表**，其中包含 `face_merge_history`（`server/core/data.ts:940-946`）。
- 于是：**导出一份 JSON → 再导入这份 JSON → 人脸合并的撤销历史被永久清空**，而用户在 UI 上看到的语义是「手动备份 / 灾难恢复」（`backup.ts:10` 的注释就是这么写的）。

真正的全量备份其实存在——每日数据库备份会先 checkpoint 再复制（`data.ts:498-517`），保留最近 3 份加一份至少 7 天前的快照。所以问题不是「没有备份」，而是**两条备份路径的能力差距没有对用户讲清楚，弱的那条还起着「灾难恢复」的名字**。

另外两处工程缺口：导出一次性构造完整 JSON 字符串、没有大小上限，而导入侧 body 限制是 32 MB（`server/app.ts:21-31`）——**大库自己导出的文件可能超过自己能再导入的上限**；恢复数据库时，schema 版本兼容性是在 `openAndLoadDatabase()` 里才检查的（`data.ts:1297`），此刻当前库已被改名移走、备份已复制到位（`:1290-1296`），有 `safetyBackup` 与 `.pre-restore-*` 文件兜底，但**失败路径没有自动回滚**，需要人工介入。

### 3.2 🔴 破坏性操作的「影响面 + 恢复路径」严重不对称

**做得最好的**：人脸合并。有预览令牌，展示将波及的历史人脸与人物标签，支持撤销（`server/routes/people.ts:109-129`、`src/components/face-merge-review.tsx:204-215`）。

**做得最差的**，按危害排序：

**标签删除会级联清掉所有 `video_tags`，但影响数是事后才返回的。** `DELETE /api/tags/:id` 的 `affectedVideos` 在执行之后才给（`server/routes/meta.ts:154-173`），标签页的计数还只基于当前已加载的视频窗口（`src/components/tags-page.tsx:62-69`）。用户删一个标签时，既不知道会影响多少视频，事后也没有撤销入口，只能靠恢复备份。

**片单删除连条目数都不说。** `DELETE /api/collections/:id` 删掉整个片单与全部条目，数据库层还有 `ON DELETE CASCADE`（`server/routes/collections.ts:70-83`、`server/core/data.ts:139-153`），而确认按钮只有 `Delete?`（`src/components/collections-page.tsx:175-205`）。源视频不受影响，但「整理了三个月的片单」没有恢复路径。

**孤儿清理不可撤销，且主动擦洗备份。** 好的方面是它有预览：先返回条目、路径与数据种类，并阻止离线目录下的误清理（`library.ts:1215-1223,1248-1261`）。但预览靠的是用户**自觉先调另一个 GET**，写端点本身不带预览令牌（`:1262-1273`）。人脸合并已经证明了「预览令牌 + 确认」这套模式在本项目是可行的，这里可以直接抄。

**回收站永久删除**：`POST /api/trash/:videoId/purge` 销毁文件、元数据、缓存并擦洗每日备份（`server/routes/trash.ts:247-272`）。UI 有明确警告（`src/components/trash-page.tsx:47-55`），属可接受现状，但它再次说明：**项目里已经有「预览 + 确认 + 警告」的成熟交互，只是没有一致地用在所有破坏性操作上。**

**批量删除**：源文件进回收站，标签、评分、观看状态、片单可还原，但人脸等数据会被清除，不属于完整快照恢复（`library.ts:1091-1143`、`trash.ts:65-80`）。UI 只提示选中数量（`src/components/batch-bar.tsx:53-56`），不提示「人脸数据不可还原」。

### 3.3 🟠 运行中设置访问密码，DLNA 的 SSDP 广播不会停

设计意图很明确：设了密码就永久关掉 DLNA，因为协议无法认证渲染器。启动时确实这么做了，HTTP 中间件也会让 `/dlna` 返回 404。

但 `POST /auth/password` 只改密码和会话，**没有调用 `stopDlna()`**（`server/routes/auth.ts:127-149`）。于是在「DLNA 开着 → 用户设置密码」这个顺序下，**SSDP 心跳会继续向局域网广播一个已经不可浏览的设备**，直到重启或手动关闭 DLNA。用户以为「设密码即关闭投屏」，实际邻居的电视仍能发现这台服务器。这是一处状态机遗漏，修法就是一行调用。

### 3.4 🟠 功能可发现性：能力存在，但只能读 README 才能知道

- **搜索查询语言在桌面端有提示，触屏端没有**。placeholder 展示了主要前缀，悬停 `title` 还解释 `country:` / `scene:` / `person:`（`src/components/layout.tsx:834-848`），语法本身在 `src/lib/search-query.ts:59-140`。触屏没有悬停，这套提示等于不存在。
- **没有统一快捷键一览**。播放器实际支持空格、方向键、`f`、`m`、数字跳转、Shift 章节键、Esc/Enter，但完整映射只存在于 hook 注释里（`src/components/player/use-playback-shortcuts.ts:16-20,25-74`）。
- **三个典型「README 有、UI 找不到」**：`Ctrl+K`（输入框只展示查询语法，不展示快捷键，`layout.tsx:810-845`）、Shift 范围多选（`Select` 按钮的提示也没提 Shift，`video-grid.tsx:269-305`、`layout.tsx:855-864`）、Shift+←/→ 章节跳转。

这不是「缺功能」，是**已投入开发成本的能力没有被用户使用**。一个快捷键面板（`?` 唤起）的成本远低于这些功能本身的开发成本。

### 3.5 🟡 测试盲区：逻辑层覆盖不错，UI 层与 watcher 是空白

- **45 个 TSX 组件零组件测试**。测试脚本只覆盖 `src/lib` 与 Node 后端，依赖里没有 Testing Library / jsdom（`package.json:13,38-54`）。对话框、播放器、网格多选、设置页只能靠手测——而本轮核销的 `ConfirmDialog` 改造恰好就是最需要回归保护的一类改动。
- **真实 watcher 不在测试中运行**。`server/core/scan.ts` 没有独立测试，代码还明确在 VM 测试里禁用 chokidar（`scan.ts:410-435`），生产 watcher 的生命周期与事件处理没有真实覆盖。
- **逻辑密集但缺专项测试**：`src/lib/store/derive-view.ts` 的过滤、拼音、标签组合、排序只有 `store.test.cjs` 的间接覆盖，前后端两套过滤语义的一致性没有专项断言。
- **覆盖比预期好的部分**：游标分页有直接测试（`store.test.cjs:1389-1462`），HLS 有 9 项，人脸重聚类有 6 项，备份轮换与 DB 恢复有测试。缺口是 DB 恢复没有跨 schema 版本用例，auth 只验证 Cookie 属性与登录可用，没有 30 天过期与 session 淘汰测试（`server/auth.test.cjs:247-259`、`server/core/auth.ts:87-108`）。

### 3.6 🟡 DLNA：分页只切了响应，没切计算；也不能在电视端触发转码

- `StartingIndex/RequestedCount` 最终靠 `slice` 生效，但**在此之前已经构造了完整的 `children` XML**，目录扫描与虚拟容器也都先遍历全部记录（`server/routes/dlna.ts:231-295`）。小请求仍支付全容器的 CPU 与内存，`RequestedCount=0` 更会返回全部。大库 + 电视端频繁浏览时，这是一个隐形放大器。
- DLNA 只广告 `/video-stream/:id`，不会请求 HLS，也不会自动附加 `?remux=1`（`dlna.ts:182-199`）。所以**电视端能不能播，取决于渲染器自己**，本项目的 remux / HLS 兜底能力在 DLNA 这条路上完全用不上。这是能力边界，值得在设置页写明，而不是让用户在电视上试出来。
- 可接受现状：手动关闭会 `stopDlna()` 停止 SSDP 并发 byebye，HTTP 同时 404，进程退出也会停止广播（`dlna.ts:35-43,588-610`）。

### 3.7 ✅ 纠正第十轮的一处误判

第十轮结尾我把「根目录十余张 `screenshot*.png` 未 gitignore 造成仓库膨胀」列为下一轮审计项。实际 `git check-ignore screenshot1.png` 命中——**这些截图是被忽略的**，不进版本库。这一条撤回。（它们确实占本地磁盘 15.6 MB，但那不是仓库问题。）

---

## 4. 短板清单（按危害排序，纯文本）

**1. 🔴 JSON 导出名不副实 + 导入抹掉人脸合并撤销历史。** 证据：`server/routes/backup.ts:83-93`、`server/core/data.ts:940-946`、`server/core/types.ts` 的 `AppData`。

**2. 🔴 硬件编码器运行期失败仍无软编回退（第九轮实测，连续第三轮未修）。** 证据：`server/routes/stream.ts:604-612,1544-1548`。

**3. 🔴 标签级联删除、片单删除无影响面预览、无恢复路径。** 证据：`server/routes/meta.ts:154-173`、`server/routes/collections.ts:70-83`。

**4. 🟠 运行中设密码不停 DLNA 的 SSDP 广播。** 证据：`server/routes/auth.ts:127-149`。

**5. 🟠 模型解压中途崩溃会留下「半个文件即就绪」。** 证据：`server/core/face-engine.ts:76-79,292-299`。

**6. 🟠 CI 仍不执行 `npm run build`；深链续播仍读窗口数组；`-sn` 仍剥字幕。** 证据：`.github/workflows/ci.yml`、`src/components/video-player.tsx:295`、`server/routes/stream.ts:567,813`。

**7. 🟠 快捷键与查询语法缺乏应用内可发现性。** 证据：`src/components/player/use-playback-shortcuts.ts:16-74`、`src/components/layout.tsx:810-848`。

**8. 🟡 45 个 TSX 组件零测试，watcher 在测试中被禁用，auth session 过期无测试。** 证据：`package.json:13`、`server/core/scan.ts:410-435`。

**9. 🟡 DLNA 分页只切响应不切计算，且电视端无法触发 remux / 转码。** 证据：`server/routes/dlna.ts:182-199,231-295`。

**10. 🟡 数据库恢复失败路径无自动回滚；`meta-backfill` 未纳入 journal；README.en.md 仍是占位。** 证据：`server/core/data.ts:1290-1298`、`server/core/meta-backfill.ts:36-42`、`README.en.md:1-37`。

---

## 5. 推进方向与建议

排序原则：**先堵住「用户按 UI 操作会丢数据」的洞，再修核心链路的兜底，然后才是体验与覆盖度。** 上一轮证明「写进文档的批次会被执行」，所以本轮继续给出可直接转 issue 的批次。

### 第一批：备份语义对齐（约 1.5 人日，最高优先级）

这是本轮唯一「用户照做就会丢东西」的问题。

**一、把导出讲清楚 —— 0.3 人日**
做法：UI 与导出文件名上明确这是「元数据导出（不含人脸合并历史、播放事件、回收站记录与缓存文件）」，不要再叫灾难恢复；指向每日数据库备份作为真正的全量备份。
验收：用户在导出按钮上就能知道哪些东西不在里面。

**二、导入不再静默清表 —— 0.7 人日**
做法：`persistAllData` 对 `AppData` 中不存在的表（至少 `face_merge_history`）改为**保留原样**而不是 DELETE；或者在导入前返回一份「将被清空的数据清单」让用户确认。
验收：导出 → 导入一趟之后，人脸合并的撤销历史仍然可以 undo。

**三、恢复失败自动回滚 —— 0.5 人日**
做法：`restoreDatabaseBackup` 在 `openAndLoadDatabase()` 外包 try/catch，失败时把 `.pre-restore-*` 改名回去并重新打开原库，同时返回可读错误。
验收：构造一个 schema 版本更新的备份执行恢复，服务仍能正常服务原库，不需要人工修文件。

### 第二批：破坏性操作统一「预览 + 确认」（约 1.5 人日）

直接复用人脸合并已经验证过的预览令牌模式（`server/routes/people.ts:109-129`）。

**标签删除**：删除前返回将受影响的视频数与视频清单（服务端 census，不要用前端窗口），确认后再执行 —— 0.5 人日。
**片单删除**：确认文案带上片单名与条目数，明确「视频文件不受影响，片单不可恢复」—— 0.2 人日。
**孤儿清理**：写端点要求携带预览令牌，未预览直接 409 —— 0.5 人日。
**批量删除**：确认框补一句「人脸数据与派生缓存不可还原」—— 0.1 人日。
验收：以上四个操作的确认框里都能看到具体数字，且数字来自服务端全库而非当前窗口。

### 第三批：核心链路兜底（约 2 人日，承第九轮）

**运行期软编回退 —— 1.0 人日**：HLS 与转码副本两条路径的 `close` 分支里，非零退出且当前用的是硬件编码器时，用 libx264 参数重跑一次，仍失败才报错。验收：强制 `h264_amf` 加 128×72 素材，最终返回 200 且面板显示「已回退软编」。
**顺手三项 —— 0.5 人日**：CI 加 `npm run build`；`video-player.tsx:295` 改读已解析的 `video.watch`；去掉 `-sn`。这三项已经连续三轮出现在清单里，建议直接做，不要再评审。
**DLNA 状态机 —— 0.2 人日**：`POST /auth/password` 设置密码成功后调用 `stopDlna()`。
**模型落地原子性 —— 0.3 人日**：ONNX 先解到临时文件名，全部就绪后再 rename 成正式文件名；或增加尺寸/哈希断言后再置 ready。

### 第四批：可发现性与测试（约 2 人日，可与上面并行）

**快捷键与查询语法面板 —— 0.5 人日**：`?` 唤起一个帮助面板，数据源直接复用 `use-playback-shortcuts.ts` 与 `search-query.ts` 的映射，避免第二份真相；触屏在搜索框旁放一个帮助图标替代 hover。
**组件测试起步 —— 1.0 人日**：引入 vitest + Testing Library，先给 `ConfirmDialog`、`use-confirm`、虚拟网格的多选与键盘操作、播放页续播分支写用例（都是近期改过或马上要改的地方）。
**定向补测试 —— 0.5 人日**：DB 恢复跨 schema 版本用例、auth session 30 天过期与淘汰、`derive-view.ts` 与服务端过滤语义的等价性断言。
**DLNA 说明 —— 0.1 人日**：设置页写明「DLNA 不做转码，能否播放取决于电视/盒子本身」。

### 不建议现在做的事

不要再开新的功能页面。功能面已经足够宽，当前收益最高的是把「备份、删除、转码」这三条用户最信任的路径做扎实。`meta-backfill` 的 journal、`README.en.md` 翻译、DLNA 分页计算下沉都可以排到上述批次之后。

---

## 6. 一句话总结

**这一轮的进展说明流程是有效的：上一轮列的四个批次项有四个提交对应落地，SQLite 那一项甚至把迁移幂等、孤儿清理、外键范围都处理得很干净。** 但也暴露出一个稳定的模式——**清单里「改一行」的项会连续三轮存活**（CI、续播、`-sn`），因为它们总是被排在「正经功能」后面。建议本轮直接把这三行当成本次提交的附带改动做掉。

真正的新风险在备份语义上：**导出不是完整备份，导入还会清掉人脸合并的撤销历史**，而 UI 把它称作灾难恢复。再加上标签级联删除与片单删除连影响面都不展示，可以说**这个项目对「人脸合并」这一种破坏性操作的保护，远远好于对其他所有破坏性操作的保护**——把同一套「预览 + 确认 + 可恢复」的范式推广开，比新增任何功能都更值得投入。
