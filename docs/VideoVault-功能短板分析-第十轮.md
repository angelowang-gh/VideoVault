# VideoVault 功能短板分析（第十轮 · 基线 `f4c493d`）

> **评估基线**：`f4c493d`（HEAD，即第九轮的基线；第九轮之后**没有任何代码提交**，工作区只有本系列文档是未跟踪文件）。
> **方法**：① 逐条核销第九轮的 10 项整改建议（实证，不靠推断）；② 在**前九轮从未覆盖的维度**上做全仓取证——可访问性、文档与实现的一致性、依赖下载链路、SQLite 数据层可靠性、后台任务的崩溃语义、轮询与请求取消。
> **与第九轮的关系**：第九轮抓的是「转码核心链路没有退路」和「分页改造留下的六处窗口截断」，本轮不重复。**本轮回答的是另一个问题：这个 App 在没人盯着的时候是否可靠，以及它对外声称的东西是否还属实。**

---

## 0. 一句话结论

**第九轮的整改建议一项都没有落地（10/10 未修），而在此期间代码没有任何变动——说明推进的瓶颈不在技术难度，而在「没有把建议变成待办」。** 转码无软编回退、CI 不跑 build、深链续播、窗口截断这四项，仍然是 HEAD 上的真实缺陷。

本轮在四个从未审计过的维度上拿到了确凿证据，最扎眼的两条是：**全项目复用最广的确认对话框完全没有无障碍语义**（而同一个仓库里已经有两个用原生 `<dialog>` 做对的范例），以及 **README 有三处与代码事实相悖的说法**（承诺的离线模型目录不存在、人脸引擎已整体迁到服务端、宣称的 CORS 实际是零 CORS）——用户照着 README 装，第一步就会撞墙。

---

## 1. 第九轮清单核销：10 项全未动

**1. HLS / 转码副本失败后回退 libx264 软编 —— ❌ 未修**
证据：`server/routes/stream.ts:603-612`（HLS 的 `proc.on('close')`）与 `:1490-1496`（`runTranscode`）都只记录退出码与 stderr tail，没有任何二次 launch。

**2. 编码器探测样本对齐真实尺寸 —— ❌ 未修**
证据：`server/routes/stream.ts:1190` 仍是单一的 `testsrc=duration=0.3:size=256x256:rate=10`。

**3. 转码错误改写成可读文案 —— ❌ 未修**
证据：生成端 `stream.ts:608-610` → 透传 `src/components/player/use-hls.ts:55,91` → 渲染 `src/components/player/overlays.tsx:99-102`，ffmpeg 原始报错原样上屏。

**4. CI 补 `npm run build` —— ❌ 未修**
证据：`.github/workflows/ci.yml:18-19` 只有 `npm ci` + `npm test`。

**5. 并发上限用例显式指定软编 —— ❌ 未修**
证据：`server/convert-cache.test.cjs:327-352` 全文没有 `PUT /api/videos/convert-settings`，fixture `:169-174` 也未指定 `libx264`。

**6. 续播读已解析的 `video.watch` —— ❌ 未修**
证据：`src/components/video-player.tsx:295` 仍是 `videos.find(v => v.id === videoId)?.watch`。

**7. 片单窗口外条目文案 / 播放全部 —— ❌ 未修**
证据：`src/components/collections-page.tsx:103` 的 `find(Boolean)`、`:225` 的 `video no longer in the library`。

**8.「随便看看」服务端化 —— ❌ 未修**
证据：`src/lib/store/derive-view.ts:162` 仍对已加载窗口洗牌，窗口大小见 `src/lib/store/index.tsx:100` 的 `VIDEO_PAGE_SIZE = 500`。

**9. 字幕 `-sn` / 音轨 `-map 0:a:0` —— ❌ 未修**
证据：`server/routes/stream.ts:562` 的 `-map 0:v:0 -map 0:a:0?`、`:566` 的 `-sn -dn`。

**10. Host 白名单（DNS rebinding）—— ❌ 未修**
证据：`server/core/access.ts:31-35` 仍是 `url.host === req.get('Host')` 的纯等号比较。

**结论先说重话**：第九轮的整改清单里，**第 4、6 两项合计不到 0.5 人日**（CI 加一行、续播改一行），却在同一份 HEAD 上原封不动躺了一个轮次。这不是排期问题，是「分析结果没有被转化成可执行单元」的流程问题——见第 4 节的第 0 批。

---

## 2. 本轮核心发现

### 2.1 🔴 复用最广的对话框是全项目无障碍最差的一块 UI

`useConfirm()` 是视频卡片、截图、回收站、历史页的统一确认入口（`video-card.tsx:340`、`shots-modal.tsx:19`、`trash-page.tsx:15`、`history-page.tsx:22`），而 `src/components/ui/confirm.tsx:20-31` 的实现是：

```tsx
<div className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm animate-fade-in">
  <div className="... max-w-sm ...">
```

**没有 `role="dialog"`、没有 `aria-modal`、没有 Esc 关闭、没有初始聚焦、没有焦点归还。** 键盘用户按 Tab 会走到被遮罩盖住的底层控件上去；屏幕阅读器完全感知不到弹出了什么。

**这不是「不知道怎么做」，是同一仓库里做对了又被绕开**——两个后续加的模态用了原生 `<dialog>` + `showModal()`，并在关闭时把焦点还给触发元素（`video-card.tsx:923-926`、`face-merge-review.tsx:180-188`）。把 `ConfirmDialog` 换成同一套范式即可复用现成答案。

相关联的两处同类问题：

- **非 button 承载点击**：`shots-modal.tsx:448`、`player/controls.tsx:66/109/158/207`、`add-to-collection.tsx:122` 都是 `<div onClick>`，无 `role` 无 `tabIndex`。
- **虚拟网格不可键盘浏览**：`video-grid.tsx` 全文件只有 `:303` 一处 `tabIndex`（且只在多选模式下给卡片），滚动容器本身不可聚焦，行是绝对定位渲染，Tab 到不了视口外的卡片。

**唯一的好消息**：对比度是达标的（`src/index.css:20` 的 `--muted-foreground: 215 18% 55%` 对 `:9` 的背景约 5.2:1），`text-slate-500` 这类低对比正文色全仓仅 1 处，对比度这块不用改。

### 2.2 🔴 README 有三处与代码事实相悖，且都在「第一次使用」的路径上

**其一，`README.md:120` 说「人脸模型已包含在 `public/models/`，无需……手动下载模型」。**
实际：`public/` 下**没有 models 目录**（只有 `favicon.svg`、`manifest.webmanifest`、`sw.js`、四个图标和 `empty-state.png`）；模型是运行期从 GitHub 拉取到 `data/models/`（`server/core/paths.ts:17`、`server/core/face-engine.ts:62`）。
后果：内网 / 离线机器首次配置目录后，**人脸能力静默停留在 missing**，而 README 说「无需下载」。

**其二，`README.md:71` 说人脸检测用 `@vladmandic/face-api`，「浏览器本地推理」。**
实际：已整体换成服务端 `onnxruntime-node` 的 insightface（`face-engine.ts:8-13`），`package.json` 里**根本没有** `@vladmandic/face-api` 这个依赖。
后果：用户照 README 去调浏览器端参数，找不到任何对应设施。

**其三，`README.md:69` 说「后端 Express 4 + CORS」。**
实际：全仓零 CORS 头、无 `cors` 依赖，`server/app.ts:18-20` 明确写着「故意不发 CORS 头」。
后果：README 暗示了一种**不存在的部署形态**（前后端分离跨域部署）。

此外 `README.md:76-101` 的**目录结构清单整体过期**：列的 `src/lib/store.tsx`、`src/lib/face-detect.ts`、`server/*.test.cjs` 都早已迁移到 `src/lib/store/`、`server/core/`、`server/routes/`。

> 这三处不是笔误级别的问题：前两条直接决定了「人脸整理」这个主打功能在目标环境能不能起来。**README 需要一次事实校对，而不是继续扩写。**

### 2.3 🟠 模型下载：整包进内存、无校验、无超时、隐式触发

针对 `server/core/face-engine.ts:99-138` 的 `downloadModels()`：

- **整 ZIP 缓存在内存**：`:109-118` 把所有 chunk push 进 `chunks: Buffer[]`，最后 `Buffer.concat` 落盘。buffalo_l 包约 280 MB，峰值内存占用等于整个包；低内存机器上风险实在。相比流式写盘 + 事后解压，这里没有任何收益。
- **无完整性校验**：既没有 checksum 也没有 size 断言，`:107` 取到的 `content-length` 只用于进度显示，`:130` 仅检查「文件存在」。
- **无超时 / 无重试 / 无代理**：单次 `fetch` 失败即置 error（`:133-137`），全链路依赖宿主网络环境。
- **触发是隐式的**：`core/face-pipeline.ts:539-543` 在「库里有已配置文件夹」时自动拉。用户只是加了个目录，后台就发起一次几百 MB 的 GitHub 下载——**计量网络 / 内网环境会被打个措手不及**。状态面板能看到（`:449` 有 `getFaceModelStatus`），但入口默认是「静默开始」。

### 2.4 🟠 SQLite：索引与事务做得很扎实，但缺三件「保命」配置

先给肯定的部分（这一项第八、九轮都没提）：

- **索引覆盖完整**：`data.ts:106-107`（faces 按 video_id / cluster_id）、`:135`、`:138`（play_events 双索引）、`:179` 的 `videos_cursor_idx(last_modified DESC, video_id ASC)`——**第九轮担心的键集分页缺索引并不存在**。
- **批量写全部在事务里**：`data.ts:511,547,570,694,712,838` 覆盖 tags / meta / delete / face-merge / trash-purge。
- **WAL + synchronous=NORMAL 已开**：`:196`、`:200`。

缺的是：

**无 schema 版本 / 迁移框架** —— 全仓无 `user_version`；schema 靠单次 `exec`（`data.ts:202`），唯一的迁移是临时函数 `migrateFaceProcessedEngine`（`:211-220`）。下次加列只能再写一个临时函数，也无法判断「这个 db 是哪个版本」，回滚工具无法配套。

**无 `busy_timeout`** —— 全仓 0 命中。并发写会直接 SQLITE_BUSY 报错。今天单进程能跑，只是因为 better-sqlite3 同步串行；一旦将来多进程或外部工具打开同一个库，第一个写就炸。

**无外键约束** —— 任何 `CREATE TABLE` 都没有 `FOREIGN KEY`，也未 `PRAGMA foreign_keys=ON`。引用完整性纯靠手工清理（`data.ts:829` 等），孤儿记录只能靠设置页的孤儿报告事后发现。

### 2.5 🟠 后台队列是纯内存态：崩溃之后「什么都没发生过」，也不告诉你

人脸管道（`core/face-pipeline.ts:341-343`）、转码队列（`routes/stream.ts:1331-1333`）、remux/HLS 进度（`routes/stream.ts:193,416`）、meta-backfill（`core/meta-backfill.ts:36-42`）、cache-rebuild（`routes/library.ts:1485`）、查重（`routes/duplicates.ts:108`）——**任务状态全部是模块级内存变量**。

启动侧的兜底其实做得很认真（`server/index.ts:77-92` 的 exit / SIGINT / SIGTERM / SIGBREAK 清理，`:100-118` 针对强杀遗留的 ffmpeg 孤儿清扫，`:65` 清除 stale HLS 目录），但**它只清理残留、不恢复队列**。于是：

- 转码队列里排着 20 个任务，一次 `taskkill /F` 后重启 → 队列空了，UI 上的悬浮指示器（`src/components/convert-queue-indicator.tsx:53`）直接消失，**没有任何痕迹提示「你有 20 个任务被中断了」**。
- 人脸管道同理：扫到一半的视频不会重排队，`face_processed` 表也没把它标成「已完成」，只能等下一次 sweep 自然走到。

**互斥是到位的**（`stream.ts:169,195,430` 的 per-key Promise Map、`:1428` 查重、`media.ts:362` 后台并发上限 2），这是加分项，不用改。

### 2.6 🟡 八处 `setInterval` 各轮询各的，且基本没有取消

- `src/components/convert-queue-indicator.tsx:53` —— 2s，轮询 `/api/videos/convert-queue`；**deps 为 `[]`，队列为空时也永久轮询**。
- `src/components/player/use-hls.ts:63` —— 1s，轮询 `/api/videos/:id/hls-status`。
- `src/components/video-player.tsx:202` —— 1s，轮询 `/remux-progress`。
- `src/components/video-player.tsx:260` 与 `:326` —— 播放页另外两处定时器。
- `src/components/video-card.tsx:494` —— 1s，单卡转换进度。
- `src/components/settings/overview-section.tsx:21` —— 5s，库概览。
- `src/components/settings/cache-section.tsx:49` —— 缓存 / 后台任务状态。
- `src/components/video-grid.tsx:132` —— 1s，扫描计时（纯本地计时器，可忽略）。

**取消机制几乎为零**：全仓 `AbortController` 只出现在 `src/lib/store/use-duplicates.ts:29,145,202,345`（查重做了正确示范）。搜索输入已有 200ms debounce（`src/lib/store/index.tsx:319`），这点是对的。

另有一处小隐患：`src/components/video-card.tsx:49` 的 `failedThumbUrls` 是**模块级 Set、只增不减**，长会话里会随坏图数量单调增长（量级很小，但删库重建 / 多次重扫后不应无限累积）。

---

## 3. 短板清单（本轮新增，按危害排序）

**1. 🔴 `ConfirmDialog` 无任何对话框语义，却是最广使用的确认入口 —— 无障碍**
证据：`src/components/ui/confirm.tsx:20-31`。

**2. 🔴 README 三处事实性错误（模型目录、人脸引擎形态、CORS）+ 目录结构清单过期 —— 文档失配**
证据：`README.md:69,71,120`。

**3. 🟠 模型整包进内存下载，无校验 / 无超时，隐式触发 —— 可靠性 / 惊喜流量**
证据：`server/core/face-engine.ts:99-138`。

**4. 🟠 后台队列纯内存：崩溃后丢失且不通知 —— 可靠性**
证据：`core/face-pipeline.ts:341-343`、`routes/stream.ts:1331-1333`。

**5. 🟠 无 `busy_timeout`、无 schema 版本、无外键 —— 数据层**
证据：`server/core/data.ts:202,211`。

**6. 🟠 虚拟网格与非 button 元素不可键盘操作 —— 无障碍**
证据：`src/components/video-grid.tsx:303`、`src/components/player/controls.tsx:66`。

**7. 🟡 常驻轮询无统一调度、无取消（除查重外）—— 资源浪费**
证据：上述 8 处 `setInterval`。

**8. 🟡 `failedThumbUrls` 无上限增长 —— 内存**
证据：`src/components/video-card.tsx:49`。

**（承前）🔴 转码无软编回退、窗口截断 6 处、CI 不跑 build、DNS rebinding —— 未核销**
证据：见第 1 节。

---

## 4. 推进方向与建议

排序原则不变：**先修「承诺了但做不到」的核心问题，再修「没人盯就出错」的可靠性，最后才是新功能。** 第九轮的核心判断依然成立——转码回退优先级最高。

### 第 0 批：把建议变成可执行单元（本轮最重要的一项，0.5 人日）

连续两轮出现「识别出的问题在原 HEAD 上一动不动」，且其中两项各只需改一行。**再多的分析如果不能进入排期，边际收益就是零。**

**一、issue 化**
做法：把第 3 节清单逐条转成 GitHub Issues，标题即现象、正文贴 `文件:行号`；按 🔴/🟠/🟡 打 label。
验收：仓库里存在与实际一一对应的 issue，而不是文档里的一张清单。

**二、CI 补一行**
做法：把 `.github/workflows/ci.yml` 补成 `npm ci` → `npm run build` → `npm test`（在 `:19` 之后加一行）。
验收：服务端类型错误能在 CI 被拦下。

**三、顺手项（合计 <0.5 人日，无需讨论）**
做法：`video-player.tsx:295` 改读已解析的 `video.watch`；`-map 0:a:0?` 保留，但去掉 `-sn`。
验收：深链视频能续播；字幕不再被主动剥离。

### 第一批：对话框与文档的事实校对（约 1.5 人日）

**`ConfirmDialog` 换 `<dialog>` —— 0.5 人日**
做法：照抄 `face-merge-review.tsx:180-188` 的范式——`role="dialog"` 由原生语义提供，`showModal()` 自带焦点陷阱与 Esc，关闭时 `opener.focus()` 归还焦点。
验收：全仓所有 `useConfirm` 调用点上，Tab 不会漏到遮罩下层、Esc 可取消、关闭后焦点回到触发按钮。

**键盘可达性补漏 —— 0.5 人日**
做法：滚动容器加 `tabIndex={0}`；把 `<div onClick>` 的元素换成 `<button>`，或补 `role="button"` + `tabIndex` + `onKeyDown(Enter/Space)`（涉及 `shots-modal.tsx:448`、`controls.tsx:66/109/158/207`、`add-to-collection.tsx:122`）。
验收：每个交互元素都能纯键盘触发。

**README 事实校对 —— 0.5 人日**
做法：改三处——把「模型已包含」改为「首次使用时服务端自动下载到 `data/models/`（约 280 MB）」；人脸检测改为「服务端 insightface + onnxruntime-node」；技术栈表里的「CORS」删掉并说明「SPA 与 API 同源提供，不支持跨域部署」；重画目录结构。
验收：README 里每一条陈述都能在 `src/`、`server/` 中找到对应实现。

### 第二批：让「没人盯着的时候」也可靠（约 2 人日）

**模型下载加固 —— 0.5 人日**
做法：流式落到临时文件再解压（不再用 `chunks` 数组）；加 `fetch` 超时（`AbortSignal.timeout`）与一次重试；必要时校验文件大小或哈希。
验收：拔网线后半分钟内模型状态转为 error 且可一键重试；峰值内存不再与包大小同量级。

**模型下载显式化 —— 0.2 人日**
做法：「库里有目录就悄悄开始」改为设置页显式按钮，或在首次提示里写明体积。
验收：用户知道发生了什么。

**崩溃后队列可交代 —— 0.8 人日**
做法：把转码队列最少持久化一层，落一张 `jobs` 表（或 journalling 文件）记录 `videoId/status/startedAt`；重启后不必「自动续跑」，但要在悬浮指示器里列出「上次被中断的 N 个任务，一键重试」。
验收：强杀服务端进程 → 重启 → 指示器显示中断清单，而不是凭空消失。

**SQLite 三件套 —— 0.5 人日**
做法：`PRAGMA busy_timeout = 5000`；`PRAGMA user_version = N` + 一张 migrations 数组；至少给 `collection_items` / `recently_deleted` 加外键并开启校验。
验收：已有索引不受影响，新迁移有版本号可依据。

### 第三批：承接第九轮（约 3 人日，只重申优先级）

按第九轮第 4 节的「第一批：转码回退（2 人日）」→「第三批：分页窗口收口（2.5 人日）」顺序执行；其中的 CI 项已上移到本轮第 0 批。**不要在这三项完成前开新功能。**

### 第四批：资源与轮询收敛（约 1 人日，可并行）

**轮询收敛 —— 0.5 人日**
做法：`convert-queue-indicator.tsx:53` 改为「仅当 `pendingCount > 0` 或有任务在跑时才起 timer」；其余七处统一到一个 `usePoll(enabled, fn, ms)` hook，页面不可见时（`document.visibilityState`）暂停。

**请求取消 —— 0.3 人日**
做法：把 `use-duplicates.ts:145` 的 AbortController 范式抽成 `api.request` 的默认能力，至少给转换类请求加上。

**小内存问题 —— 0.2 人日**
做法：`failedThumbUrls` 加上限（如 500），并在清库 / 重扫时清空。

---

## 5. 一句话总结

这一轮最值得注意的是两个信号：**一是过去两轮的分析成果没有被消耗掉**——10 项建议在同一份 HEAD 上原封不动，其中两项是改一行的量级，所以本轮把「把建议变成 issue」排在第 0 批；**二是只要离开「有人在使用」这个前提，系统的可靠性就开始掉链子**——最广用的确认对话框对键盘和读屏用户完全不存在、README 承诺的离线模型其实要现场从 GitHub 拉 280 MB、后台队列在进程强杀后会「若无其事地忘记」、SQLite 缺少 `busy_timeout` 与 schema 版本。**这些都不是功能空白，而是「看起来能用」与「真的可靠」之间的缝。**

建议顺序：先做「CI 一行 + 续播一行 + `-sn` 一行」，再做对话框与 README（1.5 人日），再做队列 / 模型 / 数据层加固（2 人日），之后回到第九轮的转码回退与分页收口。

> 本轮未覆盖、建议下一轮审计：**任意删除操作的「影响面预览」（批量删除前先列出将被影响的条目清单）、播放页「下一个推荐」的可解释性、以及 `.qoder` / `.workbuddy` / 根目录十余张 `screenshot*.png` 未 gitignore 造成的仓库膨胀。**
