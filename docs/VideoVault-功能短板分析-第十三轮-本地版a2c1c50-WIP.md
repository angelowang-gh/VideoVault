# VideoVault 功能短板分析（第十三轮 · 基线 `a2c1c50` + 未提交 WIP）

> **评估基线**：HEAD 仍停在 `a2c1c50`（第十二轮的基线），但工作区里有一批**未提交的改动**，覆盖 20+ 个文件，恰好是在落实第十二轮的整改建议。本轮先核验这批 WIP，再在全新维度上取证。
> **方法**：① 逐文件阅读 `git diff` 内容，判断 WIP 是否完整、能否提交；② 在前十二轮没碰过的维度取证——观看事件数据的增长与隐私、查重成本、扫描容错、人脸聚类质量、模型解压路径安全、无障碍的更深一层、设置面暴露度。
> **排版**：全文不使用表格。

---

## 0. 一句话结论

**第十二轮的建议已经从「文档」变成了「未提交的代码」**：跨端 tagIds 同步、cast/studio/synopsis 进检索、回收站与人脸删除的预览令牌、观看进度时间戳仲裁、播放页编辑失败提示、title 优先展示——主线全部闭环，测试也同步改了，总体「基本可提交」，只剩三个小边界（列表视图标题漏改、purge-impact 不预计算备份份数、store 测试缺 delta 断言）。

本轮真正的新发现换了战场：**从「功能缺失」转向「数据与算力的边界」**。三处需要特别点名的：`play_events` 观看事件表**无限增长**，时长统计对全表无 WHERE 扫描；扫描的**同步 walk 里一个文件 stat 失败会丢掉整个目录的剩余条目**；以及**人脸聚类的全部阈值硬编码、夜间窗口小时和 CPU 线程数后端都支持但前端不给旋钮**。这类问题不响，但会随库变大慢慢变成「卡」和「错」。

---

## 1. 第十二轮建议的落地情况（WIP 核验）

以下结论基于 `git diff` 的逐文件阅读，行号取当前工作区文件。

### 主线已闭环，可判定达标

**跨端 tagIds 同步 —— 达标。**
`server/routes/library.ts:55-69` 的 meta-delta 响应带上 `tagIds`；`server/core/data.ts:595-610` 的 `persistVideoTags` 同时 bump facet 与 meta 版本，闭环成立；客户端 `src/lib/store/index.tsx:465-478` 的 patch 同时覆盖 `meta` 和 `tagIds`。`collectionsVersion` 也不是空转——`data.ts:772` bump，`scan.ts:636-637` 暴露，客户端 `store/index.tsx:534-537` 消费后 `refreshCollections()`。

**tagIds 增量化 —— 达标。**
`server/routes/meta.ts:247-250` 定义 `tagIds / addedTagIds / removedTagIds` 三键，`:266-271` 强制「全量」与「增量」互斥，`:307-315` 增量作用于存储集合而非调用方快照。第十二轮那个「改评分抹掉对方标签」的丢更新根因被移除。`store.test.cjs:1215,1293-1345` 的断言已改用 `addedTagIds/removedTagIds`。

**cast/studio/synopsis 进检索 —— 达标。**
服务端 haystack（`server/routes/library.ts:494-503`）与客户端（`src/lib/store/derive-view.ts:37-46`）两侧一致，cast/studio/synopsis 都能命中。

**回收站永久删除加令牌 —— 达标。**
`GET /api/trash/:videoId/purge-impact`（`server/routes/trash.ts:258-280`）+ `POST .../purge` 校验 token（`:298-304`）。UI 先取 impact 再确认，结果展示 `purged` 与 `backupsScrubbed`（`src/components/trash-page.tsx:47-72`）。

**人脸删除加令牌 —— 达标。**
整组删除（`people.ts:1564,1575-1614`）、单脸删除（`:1895,1908-1963`）、orphan purge（`:1327,1365-1413`）三处都有 scope + impact + token，UI 在 `settings/faces-section.tsx`、`face-cluster-manager.tsx`、`people-page.tsx`、`shots-modal.tsx` 都展示了影响面。第十二轮「every irreversible delete 有洞」的问题被堵上。

**观看进度仲裁 —— 达标。**
`server/routes/watch.ts:20,46-51,58` 加了 `lastPlayedAt` 比较，存储时间更新则拒绝旧进度；`api.ts:167-180` 配套发送 `playedAt`。

**播放页编辑失败可见 —— 达标。**
`player/meta-editor.tsx:34-48,71-75` 全部 try/catch + `toast(..., 'error')`。

**title 优先展示 —— 基本达标。**
卡片 `video-card.tsx:663-665` 与播放页头 `player-header.tsx:34` 都改成了 `meta.title?.trim() || name`。

**批量写入事务 —— 达标。**
`batch-meta`（`meta.ts:389-396`）与 `batch-tags`（`:425-433`）都包了事务。

### 三个未闭合的边界

**列表视图标题漏改。** `video-card.tsx:812` 的列表行仍只显示 `video.name`，没跟卡片/播放页一起改成 `meta.title || name`。

**purge-impact 不预计算备份份数。** `trash.ts:272-277` 的 impact 只回 `name/path/size/deletedAt`，擦洗备份份数只能在执行后看到——预览令牌的意义是「事前知道代价」，这里少了一半。

**store 测试缺 delta tagIds 断言。** `store.test.cjs:275` 的 `getVideoMetaDelta` 是空 mock，没有断言 patch 会写入 `tagIds`——不会挂，但覆盖缺一角。

**总体判断**：这批 WIP 不是半成品，是「可以提交、但建议先补三个小边界」的状态。单视频 classification 仍是 `persistVideoTags` + `persistVideoMeta` 两次独立持久化（`meta.ts:320-321`），非原子，属次要，可记录为后续。

---

## 2. 本轮核心发现（全新维度）

### 2.1 🟠 `play_events` 观看事件表无限增长，统计全表扫描

`play_events` 存 `id/video_id/started_at/last_active_at/last_position/seconds_watched`（`server/core/data.ts:127-138`），每次进度上报都 `recordPlayEvent`（`server/routes/watch.ts:63`）。三处删除——单视频删除（`data.ts:669`）、历史清空（`:678`）、导入重置（`:997`）——**全部绑定在别的操作上，没有按时间或数量的清理**。也就是说，一个每天看片的库，这张表会随使用年限单调增长，没有任何保留期或上限。

更伤的是统计：`getPlayStats` 的 today/week/month/all 总量与 top5 对**整表无 WHERE 扫描 + 全表 GROUP BY**（`data.ts:738,745-747`）。库用几年之后，侧边栏的观看统计会随事件行数线性变慢。这是典型的「数据能存，但没设计生命周期」。

好的方面：观看历史对用户是可解释、可清除的——历史页「Clear history」同时清 `watch_state` 和 `play_events`（`watch.ts:116-132`），单条移除也会删该视频的事件。缺的是「保留 N 天」的自动策略和「只删日志、保留进度」的粒度。

### 2.2 🟠 查重：流式读文件是优点，但同尺寸组全量读一遍且串行

**做对的**：SHA-256 是流式的（sample 读 3 段 64KB，full 用 `createReadStream` 256KB 块，`server/routes/duplicates.ts:48,254-281`），不会把大文件整读进内存；哈希结果有摘要级缓存（内存 Map + 30s 落库 + 90 天清理 + statKey 失效，`:49-105`）；可暂停/恢复、可取消（`:133-149,230-237,567-589`）。

**代价**：full 阶段 `start:0, end:size-1` **完整扫过每个同尺寸候选文件**（`:268-281`），成本正比于同尺寸组的总字节数；且并发上限是 1（单一 worker，`:307-380` 逐组串行）。一个大库里有几十个 8GB 同尺寸文件时，查重会跑很久。没有「只比前 N MB」的开关。

### 2.3 🟠 扫描容错：一个坏文件会丢掉整个目录的剩余条目

`server/core/scan.ts:337-361` 的同步 `walk` 只包了一个 try/catch 覆盖「`readdirSync` + 整个循环」。循环里的 `fs.statSync(fullPath)`（`:347`）**没有独立保护**——遇到一个被占用或 readdir 之后被删掉的文件，异常跳到 `:359` 的 catch，**当前目录剩余的条目全部被跳过**。对照同文件的异步孪生函数（`:241-251`）反而有逐文件保护，说明这是同步版本重构时漏掉的。

相关边界：

- **扩展名清单缺常见格式**：`paths.ts:23-26` 只有 15 种，缺 `.m2ts/.mts`（AVCHD/蓝光）、`.divx`、`.f4v`、`.ogm/.ogv`、`.asf`。
- **符号链接被静默跳过**：主扫描用 `Dirent.isDirectory()/isFile()`，符号链接两者皆 false，既不跟随也不报告（`scan.ts:236-252,342-357`）；而查重路径显式拒绝符号链接——两处语义不一致，链到库外的视频会漏扫。
- **嵌套不可读目录无信号**：`scanPathStatus` 只探测根目录，嵌套子目录读失败被静默吞掉，不反映到 health。`scan.ts:262-295,484-494`。
- **路径去重有效**：同一目录加两次、父子目录重复都会按 id 折叠（`routes/library.ts:315-329`、`scan.ts:505-513`），这点没问题。

### 2.4 🟠 人脸聚类质量没有任何可调旋钮

聚类相关阈值**全部硬编码**：`FACE_JOIN_SIMILARITY=0.4`、`FACE_MERGE_SUGGESTION_SIMILARITY=0.36`、`FACE_VIDEO_DEDUPE_SIMILARITY=0.6`、`FACE_SUPPRESS_SIMILARITY=0.6`（`server/core/face-engine.ts:48-56`）、`ANCHOR_JOIN_SIMILARITY=0.45`（`face-pipeline.ts:55`）、`FACE_RECLUSTER_SIMILARITY=0.42`（`face-recluster.ts:20`），没有任何读设置的入口。

人工干预面本身是齐全的（拆分、合并、标误报、排除相似建议，`face-cluster-manager.tsx:89-167,236-253`；单脸 suppression 且误报持久化后重分析不会复活，`face-pipeline.ts:136-147`）。但**用户只能事后手工纠错，无法事前调节合并松紧**——聚类太碎或太粗时，除了逐个点没有别的办法。

更具体的两个「后端有、前端没给」：

- **夜间窗口只有开关、小时不可改**：后端 `setFaceEngineConfig` 接受 `nightStart/nightEnd`（`face-pipeline.ts:479-482`，默认 22–7），前端只有 toggle（`face-engine-panel.tsx:50-58`）。
- **CPU 线程数只有环境变量**：`VIDEOVAULT_FACE_THREADS` 覆盖，面板文案宣称「保留一半核心」却无控件（`face-engine.ts:369-376`、`face-engine-panel.tsx:163`）。

### 2.5 🟡 模型解压依赖库行为兜底，建议改成严格白名单

`server/core/face-engine.ts:292-296` 只解 `det_10g.onnx` 与 `w600k_r50.onnx` 两个文件，匹配方式是 `name === file || name.endsWith('/'+file)` 的后缀式——理论上会接受 `../../det_10g.onnx` 这种条目名。实际没被利用是因为 adm-zip 的 `extractEntryTo(..., false, ...)` 走 `maintainEntryPath=false`，最终用 basename 兜底，输出始终落在 `MODELS_DIR` 内（`node_modules/adm-zip/util/utils.js` 的 sanitize 逻辑）。

**结论**：当前无写任意路径的利用链，模型又来自官方 GitHub，属可接受现状；但这是「依赖库行为」而不是「自己的校验」。改成 `entryName === file || entryName === `**/`${file}` 的严格匹配（或干脆只接受 basename），可以把对 adm-zip 版本行为的隐式依赖变成显式白名单。供应链层面，这点值得做。

### 2.6 🟡 无障碍再深一层：动效、焦点、色盲

- **`prefers-reduced-motion` 完全未尊重**：全项目 0 处 media query（`src` 下 0 命中），而动画集中在 `tailwind.config.ts:76-99`（fade-in/scale-in/slide-in-right/shimmer/accordion/spin）。对前庭障碍用户，这些动画没有任何降级分支。
- **评分星「继承 vs 手动」仅靠颜色区分**：`fill-yellow-400/40`（文件夹继承）vs `fill-yellow-400`（手打）是唯一视觉通道，只在容器 title 里提示（`video-card.tsx:315-329`）。色盲用户无法区分来源。
- **`:focus-visible` 只覆盖 Button**：`ui/button.tsx:6` 有 `focus-visible:ring-2`，但多数 input/select 用 `:focus` + `outline-none`（鼠标点击也亮环），部分裸 button 无自定义焦点样式（`settings/faces-section.tsx:111`、`transcoding-section.tsx:65` 等）。
- **做对的**：CORRUPT 徽标非纯色（红底 + 文本 + 图标 + title，`video-card.tsx:548-560`）；标签徽标带名称文本 + 色点，选择器有 `aria-label`/`aria-pressed`（`tag-badge.tsx:68,90-101`）。暗色主题是单一深色设计、无 light 切换，属设计取舍，不列为缺陷。

### 2.7 🟡 设置面暴露度：三个后端能力没有前端旋钮

已暴露且对齐的：转码 encoder/quality、双缓存限额 + 重建、DLNA、密码、人脸下载/暂停/夜间开关/重分析、扫描路径默认值、后台探测暂停、国家/场景/人物词表。

**后端有、前端没暴露的**：

- 夜间窗口小时（`face-pipeline.ts:479-482` vs `face-engine-panel.tsx:50-58`）。
- 人脸 CPU 线程数（`face-engine.ts:369-376`，仅环境变量）。
- 查重 scope / check-all / pause（`duplicates.ts:483-589`，前端 scope 由过滤条件自动推导，无显式设置项；`VIDEOVAULT_DUPLICATES_PAUSED` 仅环境变量）。

---

## 3. 功能盘点（本轮的增量视角）

前十二轮已经把功能面摸得很全，本轮不再罗列，只补三块此前漏掉的「能力」，它们其实已经存在、只是没被看见：

**观看行为数据**：已采集到 `play_events`（会话、时长、位置），可统计今日/本周/本月/全部与 top5，可导出、可随历史清除——但缺生命周期管理。

**查重**：流式 SHA-256、采样预筛、摘要缓存、可暂停/恢复/取消——工程做得不差，瓶颈在串行与全量读。

**人脸**：检测 + 聚类 + 合并建议 + 人工拆分合并 + suppression + 夜间窗口 + CPU 限流——完整，但质量旋钮全被锁死。

---

## 4. 短板清单（按危害排序，纯文本）

**1. 🟠 扫描同步 walk 单文件 stat 失败会丢掉整个目录剩余条目。** 证据：`server/core/scan.ts:337-361`（`:347` 无独立保护，`:359` 的 catch 吞掉整个循环）。

**2. 🟠 `play_events` 无限增长，统计全表扫描。** 证据：`server/core/data.ts:127-138,738-747`（无保留期/上限，删除只绑定在别的操作上）。

**3. 🟠 人脸聚类阈值全硬编码，夜间窗口小时与 CPU 线程数后端有前端无。** 证据：`server/core/face-engine.ts:48-56,369-376`、`face-pipeline.ts:479-482` vs `face-engine-panel.tsx:50-58`。

**4. 🟠 查重同尺寸组全量读 + 单 worker 串行。** 证据：`server/routes/duplicates.ts:268-281,307-380`。

**5. 🟡 扫描扩展名缺 `.m2ts/.mts/.divx/.f4v/.ogm/.asf`；符号链接被静默跳过；嵌套不可读目录无 health 信号。** 证据：`server/core/paths.ts:23-26`、`scan.ts:236-252,342-357`。

**6. 🟡 `prefers-reduced-motion` 未尊重；评分星「继承 vs 手动」仅颜色区分；`:focus-visible` 只覆盖 Button。** 证据：`tailwind.config.ts:76-99`、`video-card.tsx:315-329`、`ui/button.tsx:6`。

**7. 🟡 模型解压匹配依赖 adm-zip 的 basename 兜底，建议改严格白名单。** 证据：`server/core/face-engine.ts:292-296`。

**8. 🟡 WIP 未闭合的三个边界：列表视图标题漏改、purge-impact 不预计算备份份数、store 测试缺 delta tagIds 断言。** 证据：`video-card.tsx:812`、`trash.ts:272-277`、`store.test.cjs:275`。

---

## 5. 推进方向与建议

### 第 0 批：先把 WIP 收口提交（0.3 人日）

这批代码质量已经过关，不要让它继续躺在工作区里漂。

- 补列表视图标题（`video-card.tsx:812` 改 `meta.title || name`）。
- `purge-impact` 预计算将被擦洗的备份份数（复用 `scrubVideoFromBackups` 的计数逻辑，或提供一个 dry-run 版本）。
- 给 `store.test.cjs` 补一条「meta-delta patch 写入 tagIds」的断言。
- 然后提交，按功能拆 2–3 个 commit（跨端同步、检索与 title、预览令牌补全）。

### 第一批：数据与算力的生命周期（约 2 人日）

**`play_events` 设保留期 —— 0.5 人日**
做法：加 `PRAGMA` 之外的定时清理或启动时清理（如保留最近 180 天 / 每视频最近 N 条）；统计查询在 `started_at` 上加 WHERE 下推或物化一份滚动聚合。
验收：构造一年以上的事件数据，统计接口不再全表扫描；老事件被清理且历史页仍可清除。

**扫描容错 —— 0.5 人日**
做法：把 `scan.ts:347` 的 `statSync` 包进独立 try/catch（对齐异步孪生函数 `:241-251`）；`readdir` 循环里任何单文件失败只跳过该文件。
验收：目录里放一个读时会失败的占位文件，扫描不再丢失同目录其余视频。

**扩展名补全 + 符号链接可选项 —— 0.5 人日**
做法：`VIDEO_EXTENSIONS` 补 `.m2ts/.mts/.divx/.f4v/.ogm/.ogv/.asf`；符号链接处理给一个「跟随/跳过」的显式策略并在 health 里报告被跳过的链接数。
验收：AVCHD 目录能被扫到；被跳过的符号链接在扫描状态里可见，而不是静默消失。

**查重成本 —— 0.5 人日**
做法：full 阶段可选「只比前 N MB」；或保持全量但把同尺寸组按文件大小排序、优先小文件先出结果，并加并发上限配置项。
验收：大库查重有明确的进度与可接受的时间上界，且可随时暂停。

### 第二批：人脸质量旋钮与设置暴露（约 1.5 人日）

**聚类阈值可调 —— 0.8 人日**
做法：把 `FACE_JOIN_SIMILARITY` 等阈值接进 `setFaceEngineConfig`，在 `face-engine-panel` 暴露「合并松紧」滑杆（高级区，默认值不动）；调参后触发一次 re-cluster 预览而非直接改写。
验收：用户能调松紧并在确认后重聚类，默认值行为不变。

**夜间窗口小时 + CPU 线程数 —— 0.4 人日**
做法：`face-engine-panel.tsx` 的夜间开关改成可编辑 start/end 时间；CPU 线程数给「自动/1 核/半核」下拉，映射到 `VIDEOVAULT_FACE_THREADS` 对应值。
验收：这两个参数不再需要改环境变量 + 重启。

**查重 scope 显式化 —— 0.3 人日**
做法：把「查重范围」从「由过滤条件隐式推导」改成可在设置里看到并显式选择的当前范围，避免用户以为全库查重、实际只查了当前筛选。

### 第三批：无障碍收尾（约 0.7 人日，可并行）

**`prefers-reduced-motion` —— 0.3 人日**：在 `index.css` 加 `@media (prefers-reduced-motion: reduce)` 统一关掉 `animate-*`。
**评分星来源可辨识 —— 0.2 人日**：继承评分在星旁加一个「inherited」小图标或文字，不只用半透明色区分。
**`:focus-visible` 推广 —— 0.2 人日**：把 Button 的焦点样式抽成共享样式，统一应用到 input/select/裸 button。

### 第四批：模型解压白名单（0.2 人日，可随任意提交）

把 `face-engine.ts:292-296` 的匹配改为严格 basename 白名单，去掉对 adm-zip 内部 sanitize 行为的隐式依赖。

### 建议靠后或不做

- 亮色主题、theater 模式、连播倒计时设置：体验项，排在上面的正确性/成本项之后。
- 单视频 classification 的两次独立持久化改为事务：正确性上属于次要（单个视频、单用户），可记录待办。

---

## 6. 一句话总结

**这一轮的转折在于「建议落地」这件事本身已经成熟**：第十二轮的清单几乎全部变成了可提交的代码，说明分析—落地—评审的闭环走通了。所以本轮把重点从「还有什么没做」转向「这些已经存在的能力，它们的边界在哪」。答案是三句话：**`play_events` 没有生命周期，会随岁月膨胀；扫描的同步 walk 一个坏文件就丢一整个目录，会随坏文件增多悄悄漏片；人脸聚类的全部旋钮被锁死，用户只能事后手工纠错。** 这三类问题都不是「缺功能」，而是「功能在特定规模或特定输入下会静默地坏」。建议先花 0.3 人日把 WIP 提交掉（它本身已经过关），再按「数据生命周期 → 扫描容错 → 人脸旋钮 → 无障碍收尾」的顺序推进，每项都配一个能复现的验收场景。
