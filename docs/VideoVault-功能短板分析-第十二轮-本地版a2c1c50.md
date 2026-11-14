# VideoVault 功能短板分析（第十二轮 · 基线 `a2c1c50`）

> **评估基线**：`a2c1c50`（HEAD）。第十一轮基线是 `ae9bbba`，其间落了 3 个提交：`cc69c04`（备份导出全量、导入不再清合并历史）、`f6bea25`（不可逆删除要求预览令牌）、`a2c1c50`（设密码停 DLNA + 快捷键/搜索帮助面板）。另有三个更早的 a11y 修复（`2183f47`、`e1547bc`、`4c413fb`）覆盖了第十一轮之前遗留的无障碍项。
> **方法**：① 逐个核验这三个提交是否达标、有没有引入新问题；② 在**前十一轮没碰过的维度**取证——多标签页/多客户端并发、元数据字段使用度、发布部署形态、工程卫生、错误可见性、播放体验细节。
> **排版**：全文不使用表格。

---

## 0. 一句话结论

**第十一轮的建议又一次被忠实执行了**：备份语义、预览令牌、DLNA 状态机、快捷键面板四个方向都有对应提交，而且实现质量高（备份补了 supplemental 结构并同步了恢复路径，预览令牌做成了独立的 scope+payload 机制并带 409 报错引导，恢复失败现在会把旧库放回去）。

但本轮的发现集中在两处：

**一是「every irreversible delete」这个承诺没有兑现**。提交标题写的是「要求每一个不可逆删除都带预览令牌」，实际覆盖了标签删除、片单删除、孤儿清理、人脸合并——**恰恰把最不可逆的那个漏掉了：回收站的永久删除（连备份一起擦洗）仍然不用令牌**，人脸整组删除、单脸删除同样裸奔。安全机制的边界落在了「新增的那批」上，而不是「危害最大的那批」上。

**二是采集了大量元数据却没用完**：`title` 能编辑、能搜索（含拼音），但**任何界面都不展示**；`cast` / `studio` / `synopsis` 能编辑，却**进不了搜索 haystack**。这是典型的「数据模型跑在 UI 前面」，投入了开发成本却没给用户可见回报。

---

## 1. 第十一轮清单核销

### 已落地，质量达标

**备份导出全量（`cc69c04`）—— 达标。**
导出新增 `SupplementalExport` 结构，含 `playEvents`、`faceMergeHistory`、`recentlyDeleted`、`librarySnapshot`，并做了逐条 normalize（`server/routes/backup.ts:23-92`）。导入侧的注释明确写着「旧导出导入后这些表保持不动」（`backup.ts:171`），`persistAllData` 也不再无条件清表：只有在 supplement 里带了 `faceMergeHistory` 时才清（`server/core/data.ts:984-992`），插入用 `ON CONFLICT(id) DO NOTHING`（`:1049`）。上一轮那条 🔴「导入抹掉合并撤销历史」可以核销。

**恢复失败自动回滚（`cc69c04` 一并做了）—— 达标。**
`restoreDatabaseBackup` 失败路径现在会把 `.pre-restore` 归档放回去，日志区分「previous database was put back」与「left as .pre-restore snapshots」（`server/core/data.ts:1382,1412`）。

**预览令牌（`f6bea25`）—— 部分达标，覆盖面有洞（见 §2.1）。**
新增 `server/core/preview-token.ts`，token 由 scope + payload 派生，校验失败返回 409 并在报错里指引「先取 impact 接口」（`server/routes/meta.ts:180,194-198`、`server/routes/collections.ts:88,105-109`、`server/routes/library.ts:1277,1311-1314`）。测试补齐到位：`collections.test.cjs`、`p0-data-integrity.test.cjs`、`orphans.test.cjs`、`face-orphan-cleanup.test.cjs` 都加了令牌用例。

**DLNA 状态机（`a2c1c50`）—— 达标。**
`server/routes/auth.ts:148` 在设置密码成功后调用 `stopDlna()`。（小遗留：移除密码后 DLNA 不会自动恢复广播，需要用户手动开启——属可接受现状，但值得在 UI 里说明一句。）

**快捷键/搜索帮助（`a2c1c50`）—— 达标但有维护隐患。**
新增 `src/components/shortcuts-dialog.tsx`（`?` 唤起，`aria-labelledby` 等语义齐全），内容覆盖库快捷键、播放器快捷键、搜索语法三段。实现细节见 §3.6 的隐患。

**无障碍三项（更早的 `2183f47`、`e1547bc`、`4c413fb`）—— 达标。**
确认对话框改原生 `<dialog>`、弹出层 Esc/aria-expanded、虚拟滚动区可聚焦（`4c413fb` 明确支持「键盘用户用方向键滚到虚拟化尚未挂载的行」），第十一轮遗留的无障碍短板全部关闭。

### 仍未动（连续第四轮）

- **CI 不跑 `npm run build`**：`.github/workflows/ci.yml` 末尾仍是 `npm ci` + `npm test`。
- **深链续播**：`src/components/video-player.tsx:295` 仍是 `const watch = videos.find(v => v.id === videoId)?.watch`，`:35` 明明已经解析出了 `fetchedVideo`。
- **字幕被主动剥离**：`server/routes/stream.ts:567` 与 `:813` 仍有 `-sn`。
- **硬件编码器运行期失败无软编回退**：`stream.ts:1208-1210` 的 `libx264` 仍只用于「探测期预选」，进程非零退出直接报错。
- **模型 ONNX 解压无原子性**：ZIP 下载已做 `.part` + `rename` 提升（`face-engine.ts:249,279`），但 ONNX 仍 `extractEntryTo` 直接落到正式目录（`:295`），就绪检查只看文件存在（`:115,125`）。**下载这一步已经原子了，解压这一步没跟上**——中途崩溃留下的半个模型仍会被当成 ready。

---

## 2. 本轮核心发现

### 2.1 🔴 「每个不可逆删除都要令牌」漏掉了危害最大的几个

`f6bea25` 的提交信息是「require a preview token for every irreversible delete」。实际覆盖情况：

**已加令牌的**：标签删除（`meta.ts:180,194`）、片单删除（`collections.ts:88,105`）、孤儿清理（`library.ts:1277,1311`）、人脸合并与孤儿合并（`people.ts:123-124`）。

**仍未加的，按不可逆程度排序**：

**回收站永久删除（最严重）**——`POST /api/trash/:videoId/purge`（`server/routes/trash.ts:249-272`）会销毁回收站文件、清除元数据、**擦洗每日备份**，是全项目唯一「文件级不可恢复 + 备份级抹除」的复合操作。它只有本机限制（`isLocalControlRequest`）和前端确认框（`trash-page.tsx`），**服务端不要求任何令牌**。而它恰恰是「无法用备份考古恢复」的那一个。

**人脸整组删除与单脸删除**——`DELETE /api/face-clusters/:id`（`people.ts:1508`）、`DELETE /api/faces/:faceId`（`:1807`）、`POST /api/faces/orphan-cleanup/purge`（`:1326`）都没有令牌。合并有预览+撤销，删除没有——**同一个人脸模块内部待遇不一致**。

**观察**：本项目的令牌机制是「新写端点时加」，而不是「按危害普查」。建议把「不可逆」做成一次穷举——凡是会触碰 `purgeVideoData`、`scrubVideoFromBackups`、`deleteDeletedRow`、`face_clusters` 物理删除的端点，一律走 impact + token。

### 2.2 🔴 元数据采集了却没用完：title 显示缺失，cast/studio/synopsis 不可搜

`VideoMeta` 的字段使用度（逐字段核对的结果）：

**`title`——能编辑、能搜索，唯独不显示。** 编辑入口在 `video-card.tsx:888-900`，搜索 haystack 含 title（`server/routes/library.ts:488-503`、`src/lib/store/derive-view.ts:37-50`），但卡片标题恒显 `video.name`（`video-card.tsx:665`），播放页头同样是文件名（`player-header.tsx` 取的是 name）。`src/lib/types.ts:40-42` 的注释写着「filename stays the fallback display」，**言下之意 title 应优先展示——实现与注释相悖**。用户手动填了标题，界面上找不到自己的劳动成果。

**`cast` / `studio` / `synopsis`——能编辑，进不了搜索。** 编辑器齐全（`player/meta-editor.tsx:153-195`：studio 下拉、CastField、SynopsisField），但 haystack 只有 name/title/year/tags/person/country/scene/device（`library.ts:488-494`）。演职员搜不到、简介搜不到，也没有对应筛选器。

**`year`——可编辑可搜可筛，但展示缺失。** 卡片和播放头都不显示 `meta.year`；编辑对话框里的 "Modified year" 实为文件修改年（`video-card.tsx:1105`），与语义年容易混淆。

**达标的字段**：`favorite` 全链路（卡上红心 `video-card.tsx:622-626`、播放页开关 `meta-editor.tsx:78-88`、侧栏筛选+计数 `layout.tsx:244-261`、URL 参数 `filters-query.ts:39`）；`ratingSource`（来源星变暗 `video-card.tsx:709`）、`undecodable`（CORRUPT 徽标 `:548-563`）、`device`（徽标+可搜索 `:632-638`）、`orientation`（播放页图标+侧栏筛选）。

**判断**：favorite 的完整链路证明「加展示/筛选」在本项目是低成本的。把 title 显示优先级、cast/studio/synopsis 进 haystack 补齐，是纯收益。

### 2.3 🟠 跨端同步是半套：meta 能同步，标签/进度/片单不能

`library-version` 的同步机制本身设计得好（5s 版本对轮询、隐藏页冻结 baseline 回前台追赶、环形日志溢出回退全量刷新，`src/lib/store/index.tsx:479-538`、`server/core/library-version.ts:31-34`）。但同步面不全：

- **delta 只含 `{id, meta}`**（`server/routes/library.ts:56-62`），watch/合集/标签写入刻意只 bump 内部 facetVersion 不进 delta 环（`server/core/library-version.ts:43-47`），客户端 patch 也只替换 `meta` 字段（`store/index.tsx:464-477`）。**A 标签页给视频打了标签，B 标签页的标签徽标永不更新**，只能手动刷新。title/rating 这类 meta 编辑倒是 5s 内自动合并。

- **丢更新（更硬的伤）**：`PUT /api/videos/:id/classification` 把 body.tagIds 整体写入 `data.videoTags[id]`（`server/routes/meta.ts:279-283`），而客户端的 `selectedIds` 是对话框**打开时的快照**（`video-card.tsx:886,956-958`）。另一端先加了标签，本端改个评分就把对方的标签抹掉。`videoMeta` 是按字段 spread 合并（`meta.ts:312`），`tagIds` 却是整体覆盖——同一批请求里两种语义。

- **观看进度覆盖式写**：`data.watchState[id] = state` 整体替换（`server/routes/watch.ts:40-46`），客户端 4.5s 节流上报（`video-player.tsx:318`）。两设备播同一视频互相踩进度，后写胜出且无时间戳仲裁。单人工具可接受，但协议上应该比较 `lastPlayedAt`。

### 2.4 🟠 批量写没有事务包，刷新会读到半套数据

`batch-tags` 与 `batch-meta` 都是逐条 `persistVideoTags` / `persistVideoMeta` 循环（`server/routes/meta.ts:385-391,351-356`），没有 `db.transaction` 包裹。批量进行到一半时另一端 F5，会读到「只应用了一半」的标签。**人脸合并是 COMMIT 之后才发布的**（`server/core/data.ts:810-813`），说明项目里有正确的范式，批量元数据操作只是没套用。

### 2.5 🟠 播放页元数据编辑失败完全静默

`player/meta-editor.tsx` 的全部写操作都是 `void updateVideoMeta(...)`（`:82,97,124,136,148,160,167,195`），文件内 0 处 try/catch/toast；store 的 `updateVideoMeta` 也不捕获（`store/index.tsx:580-583`）。网络失败或鉴权失败只剩 unhandled rejection，**用户以为已经保存**。对比：`refreshFaces` 失败有 toast（`store/index.tsx:446-449`），同一份代码里两种待遇。

顺带：toast 体系本身覆盖很好（26 个文件 130+ 处调用，成功文案清晰，`components/ui/toast.tsx` 轻量自研），空状态也齐全（无扫描路径的 onboarding 卡 `video-grid.tsx:348-357`、无结果按场景分文案 `:404-417`、无标签引导 `tags-page.tsx:215-219`）；缺的只是骨架屏（加载态是居中 pulse + "Loading videos..."，`video-grid.tsx:337-345`）。

### 2.6 🟡 发布形态仍是「一个 npm 项目」

想让普通用户「像桌面应用一样装一次」，现在缺的是一整条链：

- **端口写死**：`server/app.ts:7` `const PORT = 3001`，无 `process.env.PORT` 覆盖。
- **`npm start` 每次全量重建**：`package.json:11` 的 `"start": "npm run build && tsx server/index.ts"`，服务端还是 tsx 直跑 TS、无预编译产物——做成开机自启每次都要付全量构建成本。
- **数据目录跟随启动 cwd**：`server/core/paths.ts:7` `path.join(process.cwd(), 'data')`，README 也因此要求「始终从项目根目录启动」。换个快捷方式就「丢库」，这是桌面形态的大忌（应固定到 `%APPDATA%/VideoVault` 一类位置）。
- **零打包/安装/自升级/服务化**：依赖里无 electron/tauri/pkg/nssm/pm2，Electron 只存在于旧评估文档的规划里。当前唯一「安装」形态是 PWA。
- 可接受现状：`dist/` 已 gitignore，生产静态托管健全（assets 永久缓存、SPA fallback、API 404 保 JSON，`server/index.ts:46-61`）。

### 2.7 🟡 快捷键帮助是第二份真相

`shortcuts-dialog.tsx` 的内容是一份**手写 `SECTIONS` 常量**（`:13-47`），与 `use-playback-shortcuts.ts` 的实际键位、`search-query.ts` 的语法并存。本轮抽查内容是**一致的**（Space/←→/↑↓/Shift+章节/0-9/F/M/Esc-Enter 都对得上），但只要有人改了键位而忘了同步这份常量，帮助面板就会说谎。上一轮的建议里明确提过「数据源直接复用映射，避免第二份真相」，这次是「做了一半」。

### 2.8 🟡 小项汇总

- **连播倒计时硬编码**：`const AUTO_NEXT_SECONDS = 10`（`video-player.tsx:23`），无设置项。
- **无网页全屏（theater）模式**：grep `theater|cinema|webFullscreen` 0 命中，只有原生 `requestFullscreen`（`video-player.tsx:384-389`）。
- **seek 步长不一致**：键盘 ←/→ 是 5s，双击左右 1/3 区域是 ±10s（`video-player.tsx:361-407`），同一播放器两套手感。
- **`.gitignore` 漏网**：忽略列表覆盖了 `.qoder/`、`screenshot*.png`、`*.tsbuildinfo`，但根目录的 `.vs/`、`.workbuddy/`、`.screenshots/` 三个目录没被忽略（`.gitignore:1-21`）。
- **约 20 处 `.catch(() => {})` 静默吞错**（`video-player.tsx` 8 处属进度上报可接受，`settings/cache-section.tsx` 3 处、`dlna-section.tsx` 1 处的设置页轮询失败则应给提示）。

---

## 3. 功能盘点（从字段使用度看功能面）

按「采集了什么、能做什么」重新梳理本轮视角下的功能全貌：

**文件与库**：多目录扫描、实时监听、移动保护、孤儿报告、回收站（还原恢复标签/评分/进度/片单归属）。

**元数据**：标签、评分（含来源）、国家/场景/人物、favorite 收藏旗标（全链路可用）、片单、剧集分组、文件名解析标题年份、**title/cast/studio/synopsis 已采集但展示或检索不全（见 §2.2）**。

**播放**：独立播放页、进度续播、章节跳转、片单/剧集连播、倍速（localStorage 持久化）、单击暂停/双击±10s/双击全屏（README 承诺已兑现）、进度条悬停预览（截帧二分最近邻 + dwell 防误触）、完整键盘快捷键 + 帮助面板。

**兼容性（差异化能力）**：remux、HLS 边转边播、单条与批量转码队列、硬件编码器自动探测、缓存分层配额与淘汰。

**智能**：服务端 ONNX 人脸检测聚类、合并建议（有预览+撤销）、姓名候选。

**运维**：SHA-256 查重、每日 DB 备份与恢复（带回滚）、全量 JSON 导出导入（含播放事件/合并历史/回收站/快照）、缓存统计与重建、后台任务 journal。

**局域网**：DLNA（含设置密码即停广播）、访问密码 + session、PWA 离线壳。

**结论**：功能宽度已经足够，短板集中在**已采集数据的兑现度**和**安全机制的覆盖均匀度**，而不是缺页面。

---

## 4. 短板清单（按危害排序，纯文本）

**1. 🔴 回收站永久删除、人脸删除/整组删除无预览令牌。** 证据：`server/routes/trash.ts:249-272`、`server/routes/people.ts:1326,1508,1807`。

**2. 🔴 `title` 编辑和搜索都做了但不显示；`cast`/`studio`/`synopsis` 不可检索。** 证据：`src/components/video-card.tsx:665`、`src/lib/types.ts:40-42`、`server/routes/library.ts:488-494`。

**3. 🟠 分类保存用打开时的 tagIds 快照覆盖，跨端丢标签。** 证据：`server/routes/meta.ts:279-283`、`src/components/video-card.tsx:886,956-958`。

**4. 🟠 批量标签/批量元数据写入无事务，刷新见半套数据。** 证据：`server/routes/meta.ts:351-356,385-391`。

**5. 🟠 播放页元数据编辑失败静默（无 toast、无 catch）。** 证据：`src/components/player/meta-editor.tsx:82-195`、`src/lib/store/index.tsx:580-583`。

**6. 🟠 观看进度/标签/片单不进 meta-delta，跨标签页不同步。** 证据：`server/core/library-version.ts:43-47`、`src/lib/store/index.tsx:464-477`。

**7. 🟠 硬件编码器运行期无软编回退（连续第四轮）；CI 不跑 build、续播读窗口数组、`-sn` 剥字幕。** 证据：`server/routes/stream.ts:1208-1210,567`、`.github/workflows/ci.yml`、`src/components/video-player.tsx:295`。

**8. 🟡 模型 ONNX 解压无原子性（下载已原子，解压未跟上）。** 证据：`server/core/face-engine.ts:279,295,125`。

**9. 🟡 快捷键帮助是第二份真相（手写 SECTIONS）；连播倒计时硬编码；无 theater 模式；seek 步长 5s/10s 不一致。** 证据：`src/components/shortcuts-dialog.tsx:13-47`、`src/components/video-player.tsx:23,361-407`。

**10. 🟡 发布形态：端口写死、`npm start` 全量重建、数据目录跟 cwd、零打包。** 证据：`server/app.ts:7`、`package.json:11`、`server/core/paths.ts:7`。

**11. 🟡 `.gitignore` 漏 `.vs/`/`.workbuddy/`/`.screenshots/`；设置页轮询失败静默。** 证据：`.gitignore:1-21`、`src/components/settings/cache-section.tsx`。

---

## 5. 推进方向与建议

排序原则：**先把安全机制补成「按危害普查」而不是「按提交批次」，再兑现已采集的数据，然后才是发布形态。**

### 第一批：安全机制补齐（约 1 人日，最高优先级）

**回收站永久删除加令牌 —— 0.4 人日**
做法：照 `library.ts:1311` 的孤儿清理范式，`POST /api/trash/:videoId/purge` 先提供 `GET /api/trash/:videoId/purge/impact`（返回「将销毁的文件、将被擦洗的备份份数」），删除要求 `previewToken`。前端确认框把这两个数字显示出来。
验收：直接 POST 不带令牌返回 409；确认框上能看到「将销毁 1 个文件、擦洗 3 份备份」。

**人脸删除类加令牌 —— 0.4 人日**
做法：`DELETE /api/face-clusters/:id`、`DELETE /api/faces/:faceId`、`POST /api/faces/orphan-cleanup/purge` 统一走 impact + token，复用 `people.ts:123-124` 已有的合并预览机制。
验收：同一人脸模块内，合并与删除的确认强度一致。

**令牌覆盖普查表 —— 0.2 人日**
做法：在 `docs/` 里放一张「不可逆操作清单」：凡会调用 `purgeVideoData`、`scrubVideoFromBackups`、`deleteDeletedRow`、`face_clusters` 物理删除的端点，逐条标注是否要求令牌；新增破坏性端点时必须同步登记。
验收：清单里全部为「已加令牌」。

### 第二批：把已采集的数据兑现（约 1.5 人日）

**title 优先展示 —— 0.3 人日**
做法：卡片与播放页头按 `meta.title || video.name` 显示（`video-card.tsx:665`、`player-header.tsx`），文件名以 tooltip 或副行保留，与 `types.ts:40-42` 的注释对齐。
验收：填过标题的视频在卡片和播放页都显示标题，文件名仍可查看。

**cast/studio/synopsis 进检索 —— 0.5 人日**
做法：服务端 haystack（`library.ts:488-494`）与客户端 `derive-view.ts:37-50` 同步加入这三个字段；首字母/拼音沿用现有 `pinyin.ts` 机制。
验收：搜演员名或简介关键词能命中。

**year 展示与语义年区分 —— 0.2 人日**
做法：卡片角标或播放页头显示 `meta.year`；编辑对话框把 "Modified year" 改名为「文件年份」避免混淆。

**批量写入加事务 —— 0.3 人日**
做法：`batch-tags` / `batch-meta` 用 `db.transaction` 包住整批（参照 `data.ts:810-813` 的人脸合并范式），并在前端批处理期间避免重复提交。

**编辑失败可见 —— 0.2 人日**
做法：`updateVideoMeta` 失败时 toast（参照 `store/index.tsx:446-449` 的 `refreshFaces` 写法），或至少在 meta-editor 里显示保存状态。

### 第三批：跨端一致性（约 1 人日，可与第二批并行）

**tagIds 用增量而非快照 —— 0.4 人日**
做法：`PUT /api/videos/:id/classification` 改为接受 `{ addTags, removeTags }` 或带基线版本做冲突检测，禁止整体覆盖。
验收：两端并发编辑标签，后提交的一方不会抹掉前一方刚加的标签。

**把标签/进度纳入 delta —— 0.4 人日**
做法：`library-version.ts` 的 delta 环加入 `tagIds` 与 `watch` 的变更（可与 meta 同一结构），客户端 patch 相应扩展。
验收：A 标签页改标签，B 标签页 5s 内看到徽标更新。

**观看进度时间戳仲裁 —— 0.2 人日**
做法：`watch.ts` 比较 `lastPlayedAt` 再覆盖，或拒绝明显更旧的进度上报。

### 第四批：余下三项（约 1.5 人日）

**核心链路兜底（第四轮催办）**：软编回退 1.0 人日；CI 加 `npm run build`、续播改读 `video.watch`、去掉 `-sn` 合计 0.5 人日。**这四项已经连续四轮出现在清单里，建议本轮直接做掉，不再评审。**
**模型解压原子性 —— 0.3 人日**：ONNX 先解到临时文件名，全部就绪后 rename（照 `face-engine.ts:249,279` 的 ZIP 处理），或解压后校验大小再置 ready。
**发布形态起步 —— 1.0 人日（可选）**：`PORT` 可环境变量覆盖、`npm start` 不再内嵌 build、数据目录改为 `%APPDATA%`（保留 `VIDEOVAULT_DATA` 覆盖）。打包器选型（tauri / pkg）放到之后单独决策。

### 建议不做或靠后

- theater 模式、连播倒计时设置项：体验加分项，排在上面四批之后。
- 快捷键帮助去重（SECTIONS 改为派生数据）：0.2 人日的小重构，可顺手做，但不必单独立项。
- 小内存项、`.gitignore` 补漏：一行改动，随任何一次提交带走即可。

---

## 6. 一句话总结

**这一轮的亮点是执行节奏：三个提交分别对应第十一轮的第一、二、三批建议，而且都做到了「带测试、带迁移、带失败回滚」的水平**——备份的 supplemental 结构和恢复回滚尤其漂亮。问题出在**覆盖面而不是质量**：「每个不可逆删除都要令牌」这句话落在了新增端点上，却漏掉了最不可逆的回收站永久删除（连备份一起擦洗）和人脸删除；「title 已采集」这句话落在了编辑器和搜索里，却没落在卡片上。建议下一阶段换一种推进方式：**从「按批次推进」转为「按危害普查」**——把破坏性操作清单、元数据使用度清单、异常路径清单各做一次穷举，让安全机制和数据回报不再依赖「这次碰巧写了这个文件」。
