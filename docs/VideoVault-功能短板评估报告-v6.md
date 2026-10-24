# VideoVault 功能短板评估报告（v6 · 基于代码与实测数据）

> **评估基准**：commit 工作区快照，前端 7,900 行 / 后端 7,738 行。
> **方法**：全量阅读 client + server 源码，并对 live SQLite 库与磁盘缓存做实测。
> **所有结论均标注代码位置（`文件:行号`）或实测数据**；未经核实的推测一律标记为「风险区」而非「缺陷」。
> 本报告独立于 `docs/VideoVault-功能短板分析-v5.md`，v5 未包含本次实测到的缺陷细节。

---

## 0. 结论速览

**当前实测规模**：3,849 个已建索引视频 / 8,637 条快照记录 / 91 个人脸聚类 / 14 个标签 / 1 个收藏夹 / 51 条观看进度 / 22 条播放事件。单扫描路径 `E:\2020-XXX`，DLNA 已开启且**未设访问密码**。

**核心判断**：VideoVault 已经是一个**功能密度显著高于同类本地视频管理器**的产品——转码降级阶梯、重复文件检测、人脸聚类、DLNA/Chromecast/AirPlay 投屏、播放统计、URL 可分享筛选态，这些在 Plex/Jellyfin 之外都属于加分项。

**真正的短板不在「功能少」，而在三类结构性风险**：

| 维度 | 判断 |
|---|---|
| 功能完备度 | ★★★★☆ 媒体链路强，元数据管理与检索层偏薄 |
| 稳定性 | ★★☆☆☆ **存在可复现的数据一致性缺陷与进程池计数错误** |
| 性能 | ★★☆☆☆ **全量数据下发 + 全量客户端过滤，3.8GB 派生缓存无生命周期治理** |
| 易用性（移动/平板） | ★★☆☆☆ **播放器与网格零响应式断点**，触摸端核心功能失效 |

**最需要立刻处理的 3 件事**：
1. `scrubVideoFromBackups` 对 >1 个 ID 必然抛错 → **永久删除的视频仍残留在所有备份中，隐私承诺失效**（已实测复现）。
2. `releaseFfmpegSlot()` 在 spawn 失败时被调用两次 → **并发上限被击穿，4 槽限制形同虚设**。
3. `DELETE /api/tags/:id` 只持久化标签表 → **重启后已删标签的 ID 集体复活**。

---

## 1. 功能模块清单与完成度盘点

### 1.1 状态定义
- ✅ **已实现**：代码完整且路径闭环（含错误处理与边界校验）
- 🟡 **部分实现**：主路径可用，但存在明确缺口 / 静默失败 / 无 UI 入口
- 🔴 **未实现**：竞品标配且用户可感知，代码中确认不存在

### 1.2 盘点总表

| # | 模块 | 状态 | 证据与说明 |
|---|---|---|---|
| **媒体播放链路** ||||
| M1 | 原生直读 + Range 请求 | ✅ | `media.ts:31-64` Range 解析正确（含后缀区间、clamp、416）；`stream.ts:85` 返回 206 |
| M2 | 无损 remux 转封装 | ✅ | `stream.ts:49-70`，`-c copy` 生成 MP4 twin |
| M3 | HLS 实时转码降级 | ✅ | `stream.ts:101`，三档码率 1080/720/480 |
| M4 | 不可解码 → OS 播放器兜底 | ✅ | `api.ts:324` `isLocalClient` 分流 |
| M5 | 断点续播 | ✅ | 5s 定时 + `pause` + `pagehide` keepalive（`api.ts:150-156`） |
| M6 | **字幕 / 音轨切换** | 🔴 | 全库 `grep <track`、`audioTrack` = **0 命中**。转码侧 `-sn -dn` 主动剥离字幕（`stream.ts:533`），且只取首音轨 `-map 0:a:0?` |
| M7 | **画中画（PiP）** | 🔴 | `requestPictureInPicture` = 0 命中 |
| M8 | **iOS 内联播放** | 🔴 | `video-player.tsx:481-488` 缺 `playsInline` → iOS Safari 播放即强制全屏，自定义播放器布局全部失效 |
| M9 | 倍速 / 章节 / 时间轴预览 | ✅ | `controls.tsx:88-125`；章节由场景切点推导（`use-timeline-preview.ts:105`） |
| M10 | 播放结束相似推荐 | ✅ | `overlays.tsx:15-42`，标签/人脸/文件夹多因子加权 |
| **元数据与组织** ||||
| M11 | 标签体系 + 颜色 | ✅ | 14 标签实测在用 |
| M12 | 收藏夹（有序） | ✅ | `collections.ts`，支持 position 排序 |
| M13 | 批量操作（标签/元数据/删除/移动/转码） | 🟡 | 交互齐全，但 `batch-meta` **无条数上限、无字段白名单**（`meta.ts:126-138`） |
| M14 | 系列/剧集识别 | ✅ | `series.ts`，季集顺序播放（`video-player.tsx:239-251`） |
| M15 | **保存的搜索 / 智能收藏夹** | 🔴 | `localStorage` 仅 3 处用途（侧栏折叠、播放速率、滚动位置）。无任何 saved search、keyword、alias、动态集合 |
| M16 | 孤儿记录清理 | ✅ | `library.ts:449-477` |
| **检索与浏览** ||||
| M17 | 多维筛选（19 维） | ✅ | `store/types.ts:10-30`，全部 AND 组合，标签支持 any/all |
| M18 | 筛选态写入 URL | ✅ | `filters-query.ts` 双向映射 + 枚举校验，**优于 Plex/Jellyfin** |
| M19 | 拼音搜索 | 🟡 | `derive-view.ts:32-37` 覆盖 name/person/title，但 **country/scene/device/标签名不支持拼音**，不一致 |
| M20 | **模糊匹配 / 排序权重 / 结果高亮** | 🔴 | 仅 `includes` 子串匹配 |
| M21 | 虚拟滚动网格 | ✅ | `@tanstack/react-virtual` 行窗口化，四类行混排（`video-grid.tsx:77-81`），**设计优于多数自研网格** |
| **人脸与人物** ||||
| M22 | 浏览器端人脸聚类 | ✅ | face-api 本地推理，图片不出本机（`people.ts:607` 承诺准确） |
| M23 | 聚类合并 / 改名 / 重命名合并 | ✅ | `person-rename-merge.tsx` |
| M24 | 聚类阈值可调 | 🔴 | 0.55 / 0.65 硬编码（`people.ts:13,15`），无 ROC 依据、无 UI |
| **系统能力** ||||
| M25 | 重复文件检测 | ✅ | 两级 SHA-256 + 六字段 stat 缓存键，`O_NOFOLLOW` + 前后 stat 双重校验，**全库最严谨的子系统** |
| M26 | DLNA 服务端 | ✅ | `routes/dlna.ts`，与密码互锁（`index.ts:74-78`） |
| M27 | Chromecast / AirPlay | ✅ | `use-chromecast.ts` + `x-webkit-airplay` |
| M28 | 缓存容量治理 + LRU 淘汰 | 🟡 | 有容量上限与淘汰，但**淘汰会删正在写入的临时文件**（见 P1-8） |
| M29 | 应用数据导出 / 导入 | 🟡 | 导入校验过浅；**播放统计、回收站未被导出** |
| M30 | 数据库备份 | 🟡 | 每日备份 + 保留 5 份，**但没有任何恢复入口**，manifest 写了从不读 |
| M31 | 访问密码 | ✅ | scrypt + 常量时间比较（`auth.ts:55-65`），设计正确 |
| M32 | **多用户 / 独立观看档案** | 🔴 | 单一共享口令，`watchState` 全局共享（`types.ts:67-90`），两人同看互相覆盖进度 |
| M33 | 观看统计 | ✅ | `play_events` 表 + `/api/watch-stats` |
| **PWA** ||||
| M34 | PWA 外壳 | 🟡 | manifest + SW 就绪，但 `/api` 明确不缓存 → **离线时显示「未找到视频」，与空库无法区分** |
| M35 | 浅色主题 | 🔴 | `index.html:2` 硬编码 `class="dark"`，全库 0 处 `dark:` 变体，主题开关不存在 |

**统计**：✅ 21 项 / 🟡 9 项 / 🔴 8 项。

---

## 2. 用户核心任务链路覆盖情况

| 核心链路 | 覆盖度 | 断点 |
|---|---|---|
| **① 建库扫描 → 缩略图 → 首次浏览** | 🟡 75% | 扫描为惰性触发，**无周期重扫、无进度反馈**；8,637 条快照 vs 3,849 条索引 → **超半数文件未建元数据** |
| **② 找片（搜索/筛选）** | 🟡 70% | 无保存搜索、无智能集合、无模糊匹配；3万级库首搜**主线程冻结数秒**（拼音同步转换） |
| **③ 播放观看** | ✅ 90% | 媒体链路最完整的一环；缺字幕/音轨/PiP |
| **④ 整理归档（打标签/收藏/评分）** | 🟡 65% | 删标签重启后 ID 复活（数据一致性 bug）；无批量智能填充 |
| **⑤ 人物/场景浏览** | 🟡 60% | 聚类质量受硬编码阈值制约；500 聚类时合并建议 **O(C²·N·R) ≈ 10⁹ 次浮点运算** |
| **⑥ 多端观看（投屏/移动端）** | 🟡 55% | 投屏齐全（领先竞品），但**移动端播放器零响应式**，触摸端丢失缩略图预览 |
| **⑦ 容量与运维** | 🔴 30% | 派生缓存 **3.8GB / 3,849 视频 ≈ 1MB/片**；无取消、无磁盘水位、无备份恢复 |

---

## 3. 缺陷点分析（按维度）

### 3.1 稳定性 —— 最严重，3 个可复现数据/资源缺陷

**S1｜`scrubVideoFromBackups` 多 ID 必然抛错（隐私承诺失效）** 🔴
`data.ts:786-789` 将 **JS 数组绑定到单个 `?` 占位符**：
```ts
backupDb.prepare(`DELETE FROM ${table} WHERE video_id = ?`).run(videoIds)
```
`better-sqlite3@13.0.3` 仅对 `IN (?)` 展开数组；裸 `= ?` 传多元素数组抛 `RangeError`。异常被 `:793` 的 `catch` 吞掉，`scrubbed` 永不递增 —— **所有备份都保留已永久删除的视频记录**。
实测复现：单元素 `{"changes":1}`；双元素 `RangeError: Too many parameter values`，`video_meta` 与 `faces` 各残留 2 行。
可达调用方：`library.ts:477`（`cleaned` 来自用户传入 ids）→ 清理 2 个以上孤儿时**必然静默失败**。现有测试 `orphans.test.cjs:189` 传两个 id，但一个被 `library.ts:472` 的存活过滤跳过，`cleaned.length===1`，**恰好掩盖了此 bug**。

**S2｜`releaseFfmpegSlot()` 重复释放，并发上限被击穿** 🔴
`stream.ts:234-249`，Node 在 spawn 失败时**先触发 `error` 再触发 `close`**，两个 handler 都调用 `finish()` → `releaseFfmpegSlot()`。而 `media.ts:325-329` 是无保护递减：
```ts
export function releaseFfmpegSlot(): void { activeFfmpeg--; ... }
```
`resolve` 幂等但计数递减不幂等 → 4 次 spawn 失败即可让 `activeFfmpeg` 归零，**此后"上限 4"允许无限并发 ffmpeg**。
佐证：HLS 路径在 `stream.ts:519-524` 已用 `let released = false` 正确修复 —— **说明该类 bug 作者已知，但只修了一处**。`runTranscode`（`stream.ts:1442-1457`）同型。

**S3｜`DELETE /api/tags/:id` 只持久化标签表，删标签重启后复活** 🔴
`meta.ts:44-47` 在内存中过滤 `data.videoTags`，但只调用 `persistTags()`，而 `data.ts:315-323` **仅重写 `tags` 表**，`video_tags` 行从未落盘。重启后 `loadAllData:188-190` 把悬空 ID 重新读回内存并投影进 `VideoInfo.tagIds` → **已删标签的 ID 集体复活**。

**S4｜`runFfmpeg` 无超时，挂死即永久占用槽位** 🔴
`media.ts:105-127` 无 `setTimeout`（对比 `runFfmpegCollect` 有 60s、`probeVideoInfo` 有 20s）。该函数生成**全部缩略图与 26,866 张截图**。4 个挂死的 ffmpeg（扫描路径可指向网络盘）即**永久占满 4 槽**，播放/探测/转码全线停止，且 `ensureThumbnail` 的 promise 永不 settle。

**S5｜转换队列可被永久卡死** 🟡
`stream.ts:1316-1349`：`remuxProgress.set` 与两个 `await` 位于 `try` **之外**，且无 `finally`。任一抛错则 `convertRunning` 永久为 `true`，`pumpConvertQueue` 在 `:1311` 直接 return → **批量转码功能直到重启前完全失效**。

**S6｜无 `unhandledRejection` 处理器，异步异常挂起 HTTP 请求** 🟡
`stream.ts:22` 的 async handler 无 try/catch；`handleShotsRequest`（`:1574-1596`）同理。全库**无 `process.on('unhandledRejection')`**（仅 `index.ts:59` 的 `'exit'`）。Express 4 不捕获 async handler 异常 → 响应永不发送，连接挂至客户端超时。

**S7｜`batch-meta` / `PUT meta` 完全无防护** 🟡
`meta.ts:116-123`：`PUT /api/videos/:id/meta` **无守卫、无 JSON 校验、无 id 正则、无字段白名单**，将 `req.body` 浅展开进持久化状态。同文件 `:64-113` 的 `classification` 路由四项检查俱全 —— **同一份工作两个接口，一个安全一个敞开**。`batch-meta`（`:126-138`）同样无守卫、**无条数上限**、无白名单、循环内无事务；而相邻的 `batch-tags`（`:141-181`）全部正确实现。

### 3.2 性能

**P1｜全量下发 + 全量客户端过滤（3万级结构性瓶颈）** 🔴
`api.ts:54` 一次拉全量；`library.ts:85` 无任何 `limit/offset` —— **全库 0 个分页端点**。客户端 `derive-view.ts:17-67` 线性过滤。每次搜索输入触发约 **6 次全库遍历**。叠加：
- `index.tsx:453` `computeView(...)` **在 `useMemo` 之外**调用，每次 provider 渲染都重建 12 个计数表（`derive-view.ts:141-166`），注释自称"cheap"正是根因；
- `video-grid.tsx:135` `filteredVideos.map(id).join('|')` **每次渲染重建 600KB 字符串**并作为 effect 依赖；
- `App.tsx:50` `setFaceContext(() => new Set(faceProcessedIds))` 在**每个缩略图挂载时重建 3 万元素 Set**；
- `derive-view.ts:32-37` 拼音转换在过滤谓词内**同步执行**，输入框 `layout.tsx:839` **无防抖** → 中文库首搜主线程冻结数秒。

**P2｜库版本轮询每次变更都全量重下** 🟡
`index.tsx:266-289`：版本号一跳即 `refreshVideos()` 重下 ~15MB 并全量重渲染，**无增量、无 ETag、无 diff**。轮询亦未传 `AbortSignal`（`api.ts:55` 支持但未用），`catch {}` 后固定 5s 重试无退避。

**P3｜人脸聚类在请求路径上做 O(C²·N·R) 运算** 🔴
`people.ts:131-146` 合并建议两两配对，`meanNearestFaceDistance`（`:97-107`）每次 O(R×N)。500 聚类 × 均 20 面 ≈ **9.6 亿次浮点运算，同步、无缓存、无节流，跑在 GET 上**。另 `people.ts:441` 在**逐面循环内**调用 `getActiveFaceClusters`，每次重算全部质心 → O(F×N×128)。

**P4｜数据库备份在请求路径上做同步全库拷贝** 🟡
`data.ts:255` `fs.copyFileSync(DB_FILE, backupPath)`，由 `persistSetting`/`persistTags`/`persistCollections`/`persistFaces` 触发 —— 即**每次改设置/标签都可能同步拷贝整个 5.1MB DB**；`exportAppData` 更是 `JSON.stringify(data, null, 2)` 全量驻留内存。

**P5｜关键列缺失索引** 🟡
实测 `sqlite_master`：**`faces.video_id`、`faces.cluster_id`、`play_events.started_at` 均无索引**，仅存在 `play_events_session_idx(video_id, started_at)`。而 `persistVideoPurgeTx`（`data.ts:516`）与备份擦除（`data.ts:788`）都按 `faces.video_id` 扫描 → **最大表全表扫描**。`data.ts:413` 的 `getPlayStats` 无 WHERE 全表扫描，且 `play_events` **无保留策略**。

### 3.3 易用性

**U1｜移动/平板：播放器与网格零响应式断点** 🔴
实测 `video-player.tsx`、`video-grid.tsx`、`video-card.tsx`、`player/*` 共 9 个文件，**`md:`/`lg:`/`xl:` 断点计数全部为 0**；全库仅 26 处响应式前缀且集中在 app 外壳。具体后果：
- `playlist-sidebar.tsx:16` `w-48 shrink-0` **无断点**，390px 手机上永久占用 192px（半屏视口）；
- `player/meta-editor.tsx:56` 6 个下拉框容器**无 `flex-wrap`**，手机上横向溢出；
- `App.tsx:56` 与 `video-player.tsx:475` 用 `h-screen`（100vh）而非 `100dvh`，移动端浏览器工具栏会裁掉播放器和元数据编辑区；
- 全库 **0 处 `env(safe-area-inset-*)`**，`index.html:7` 缺 `viewport-fit=cover`（不修则前者在 iOS 上不可用）。

**U2｜触摸端核心浏览功能完全失效** 🔴
`video-card.tsx:131-134` 缩略图预览（悬停拉取截图并 500ms 轮播）是**纯 hover**，`useIsTouchDevice` 仅在 2/30 个组件使用（`tags-page.tsx:60`、`collections-page.tsx:31`）—— **模式已知但未推广**。MatePad 上完全失去该浏览能力。触摸目标 22–30px（`controls.tsx:60`、`layout.tsx:686`），远低于 44px 指引。

**U3｜筛选态存在不可见且无法清除的维度** 🟡
`layout.tsx:123-127` `hasActiveFilters` **遗漏 `codec`、`favorite`、`searchQuery`**，且 `layout.tsx:584-633` 无对应 FilterChip → 按编码或收藏筛选后，**整个「活动筛选」区与「清除全部」按钮消失**，只能靠「全部视频」重置。

**U4｜零错误边界** 🔴
全库 `ErrorBoundary|componentDidCatch|getDerivedStateFromError` = **0 命中**。任一卡片/播放器/弹窗渲染抛错即**整站白屏且无恢复路径**。

**U5｜确认弹窗不是 dialog** 🟡
`ui/confirm.tsx:20-31` 实测 `role="dialog"`/`aria-modal`/`onKeyDown` = **0 命中**：无焦点陷阱、无 Esc、无焦点归位、背景非 inert。它是**所有不可逆操作（删除/清空/永久删除/批量移动/覆盖标签）的唯一闸门**。而 `video-card.tsx:822-830` 等原生 `<dialog>` 模态实现完全正确 —— **仓库内已有正确范式，共享组件未采用**。

**U6｜离线状态与空库不可区分** 🟡
`sw.js:22` 明确不缓存 `/api`；`index.tsx:136` 将失败吞为 `console.error` → 离线启动后网格渲染「未在扫描文件夹中找到视频」，**与真正的空库完全同款**，无离线条、无重试入口。

**U7｜播放无缓冲/错误状态** 🟡
仅有页面级 `Loading...`，无 `waiting`/`canplay` 处理、无缓冲指示、无播放中断网错误态。

**U8｜可访问性缺口** 🟡
`shots-modal.tsx:219` 裸 div 无 dialog 语义；侧栏约 200 个筛选按钮在无 `nav` 分组的裸 div 内（`layout.tsx:263`）；图标按钮缺 `aria-label`（`layout.tsx:858-863` 视图切换、`controls.tsx:57-63,148-155`）；星级筛选无 `aria-pressed`（`layout.tsx:450-463`）；全库无 `prefers-reduced-motion`，而每张卡片都有 `animate-fade-in`；`text-muted-foreground/30` 对比度约 1.9:1。

### 3.4 个性化

**N1｜无任何保存的检索资产** 🔴 竞品最大的单项差距。无 saved search、无 keyword/alias、无智能/动态集合（`localStorage` 仅 3 处非个性化用途）。
**N2｜无多用户/独立档案** 🔴 单一共享口令，`watchState` 全局共享，`play_events` 无 user 列 → 多人观看互相覆盖进度。
**N3｜倍速为全局设置** 🟡 `localStorage` 全局生效，未按片记忆（`controls.tsx:36`）。
**N4｜无浅色主题** 🟡 `darkMode:["class"]` 已配置但 0 处使用，`class="dark"` 形同虚设。
**N5｜重复文件检测只认字节完全一致** 🟡 全文件 SHA-256 + **先按文件大小分组**（`duplicates.ts:410-416`）→ **重编码几乎必然改变大小而在分组阶段即被排除**。作为「精确查重」定位合理，但 UI 未标注该边界，易被误认为能识别同源不同码率。
**N6｜缓存容量与产物无治理** 🟡 实测 `data/shots` **1.4GB**（765 个视频目录 / 26,866 张图）、`data/hls` **1.3GB**（仅 5 个 tier 目录）、`data/remuxed` **1.1GB**（仅 11 个文件，约 100MB/个）→ **派生缓存达 3.8GB，约为数据库(5.1MB)的 740 倍**。淘汰逻辑（`stream.ts:318-321`）以 `.mp4` 后缀筛选候选，会把**正在写入的 `*.tmp-<ts>.mp4` 计入**，且由文件名反推的 videoId 永远匹配不到保护集。

---

## 4. 与同类产品对比的缺失能力

| 能力 | Plex | Jellyfin | Infuse | **VideoVault** |
|---|---|---|---|---|
| 服务端查询 / 分页 | ✅ | ✅ | ✅ | 🔴 **全量下发，0 分页** |
| 保存的搜索 / 智能集合 | ✅ | ✅ | ✅ | 🔴 无 |
| 字幕 / 音轨选择 | ✅ | ✅ | ✅ | 🔴 无（主动剥离字幕） |
| 画中画 | ✅ | ✅ | ✅ | 🔴 无 |
| 多用户档案 | ✅ | ✅ | 部分 | 🔴 无（共享进度） |
| 移动端 / 平板适配 | ✅ | ✅ | ✅ | 🔴 **播放器零断点** |
| 离线观看 | ✅ | ✅ | ✅ | 🔴 无（SW 明确不缓存） |
| 错误边界 | ✅ | ✅ | ✅ | 🔴 无 |
| 服务端观看进度同步 | ✅ | ✅ | ✅ | 🟡 仅本机 store |
| 硬链接整理 / 重编码转码为标准格式 | ✅ | ✅ | — | 🟡 仅单文件转码 |
| 刮削 / 元数据网盘 | ✅ | ✅ | ✅ | 🔴 无（纯手工） |
| 缩略图刮削 / 艺术图 | ✅ | ✅ | ✅ | 🟡 仅本地抽帧 |
| **编解码不兼容优雅降级** | 矩阵表 | 矩阵表 | 强 | ✅ **阶梯式降级，优于多数** |
| **重复文件检测** | 弱 | 弱 | 弱 | ✅ **最严谨子系统** |
| **投屏广度（DLNA+Cast+AirPlay）** | Cast | DLNA | AirPlay | ✅ **三者齐备** |
| **筛选态 URL 可分享** | 部分 | 弱 | 弱 | ✅ **优于 Plex/Jellyfin** |
| 人脸识别 | ✅ | ✅ | — | ✅ 有（阈值不可调） |

**结论**：与竞品的差距**不在媒体能力，而在「检索层 + 多端适配 + 数据规模治理」三处。竞品的核心护城河（服务端索引、字幕、多用户、移动端）恰是本项目最薄弱环节。

---

## 5. 优先级清单

### 🔴 P0 — 立即修复（数据正确性 / 资源失控 / 隐私）

| ID | 问题 | 影响范围 | 严重程度 | 建议 |
|---|---|---|---|---|
| **P0-1** | `scrubVideoFromBackups` 多 ID 抛错（`data.ts:786-789`） | 全库永久删除 + 备份 | **严重**（隐私承诺失效，已复现） | 展开为 `IN (${ids.map(()=>'?').join(',')})` 并展开参数；**补一条 ≥2 个 ID 的测试**（现有测试因存活过滤恰好掩盖） |
| **P0-2** | `releaseFfmpegSlot` 重复释放（`stream.ts:234-249`、`1442-1457`） | 全局 ffmpeg 并发控制 | **严重**（上限失效，4 槽形同虚设） | 照搬 `stream.ts:519-524` 的 `let released = false` 幂等守卫；或把 `releaseFfmpegSlot` 自身改为幂等 |
| **P0-3** | `DELETE /api/tags/:id` 未持久化 video_tags（`meta.ts:44-47`） | 标签体系 | **严重**（重启后 ID 复活） | 循环内补 `persistVideoTags(videoId)`，整体包进一个事务 |
| **P0-4** | `runFfmpeg` 无超时（`media.ts:105-127`） | 缩略图/截图/全部媒体 | **严重**（4 个挂死即全线停摆） | 加 `timeoutMs`（对齐 `runFfmpegCollect` 的 60s），超时 kill 并释放槽位 |
| **P0-5** | `PUT /videos/:id/meta` 与 `batch-meta` 无守卫/白名单/上限（`meta.ts:116-138`） | 全部元数据 | **高**（LAN 可写任意字段；`batch-meta` 无条数上限） | 复用同文件 `classification`（`:82-95`）的白名单与 `isTrustedWriteRequest`；`batch-meta` 补 5000 上限与事务 |
| **P0-6** | 转换队列可被永久卡死（`stream.ts:1316-1349`） | 批量转码 | **高**（功能至重启前全失） | `try/finally` 包住，`finally` 中复位 `convertRunning` 并 `pumpConvertQueue()` |
| **P0-7** | 无 `unhandledRejection` / `uncaughtException` 兜底 | 全服务 | **高**（异常挂起请求） | `index.ts` 注册进程级兜底 + 日志；`stream.ts` async handler 补 try/catch |

> **P0-1 与 P0-3 是数据正确性问题，建议在同一批次内修复并补回归测试。**

### 🟠 P1 — 本迭代内处理（性能 / 稳定性 / 可用性）

| ID | 问题 | 影响范围 | 严重程度 | 建议 |
|---|---|---|---|---|
| **P1-1** | 零错误边界（`main.tsx`） | 全前端 | **高**（白屏无恢复） | `main.tsx` 外层 + 播放器/网格各加一个 ErrorBoundary，附重试按钮 |
| **P1-2** | `computeView` 在 `useMemo` 外（`index.tsx:453`） | 每次渲染 | **高** | 包 `useMemo`，依赖 `[state.videos, filtered, ...]` |
| **P1-3** | 60 万字符 key 每次渲染重建（`video-grid.tsx:135`、`use-duplicates.ts:20-23`） | 每次渲染/筛选 | **高** | 改用 `useMemo` + 数值 hash 或 `WeakMap`；`selectedVideoIds` 改 `Set`（`video-grid.tsx:253` 的 `includes` 为 O(n²)） |
| **P1-4** | 拼音同步转换 + 输入无防抖（`derive-view.ts:32-37`、`layout.tsx:839`） | 中文库搜索 | **高**（首搜冻结数秒） | 输入防抖 200ms；`useDeferredValue`；预计算索引并移入 Web Worker |
| **P1-5** | 库版本一跳即全量重下（`index.tsx:266-289`） | 全库刷新 | **高** | 服务端加 `?since=<version>` 增量；或至少 ETag + 差量合并；轮询补 `AbortSignal` 与退避 |
| **P1-6** | 合并建议 O(C²·N·R) 跑在 GET（`people.ts:131-146`） | 人脸页 | **高**（500 聚类时 ~10⁹ 运算） | 结果落库缓存 + 限流；`getActiveFaceClusters` 移出逐面循环（`:441`）；质心增量维护 |
| **P1-7** | `faces`/`play_events` 缺索引（实测确认） | 清理/统计/擦除 | **中高** | 加 `faces(video_id)`、`faces(cluster_id)`、`play_events(started_at)`；`play_events` 加保留策略 |
| **P1-8** | 缓存淘汰会删正在写入的临时文件（`stream.ts:318-321`） | 转码/重封装 | **中高** | 排除 `*.tmp-*`；保护集加入进行中的 remux/convert job |
| **P1-9** | 播放器/网格零响应式断点 | 平板/手机 | **高** | `playlist-sidebar` 加 `md:` 折叠；`meta-editor` 容器加 `flex-wrap`；`h-screen`→`h-[100dvh]`；`index.html` 加 `viewport-fit=cover` 并引入安全区内边距 |
| **P1-10** | 触摸端丢失缩略图预览（hover-only） | 平板 | **高** | 将 `video-card.tsx:131-134` 的悬停预览接入 `useIsTouchDevice`，长按触发；触摸目标提到 44px |
| **P1-11** | `hasActiveFilters` 漏 3 维（`layout.tsx:123-127`） | 筛选可发现性 | **中** | 补 `codec`/`favorite`/`searchQuery` 判断与对应 FilterChip |
| **P1-12** | `confirm.tsx` 无 dialog 语义 | 所有破坏性操作 | **中高**（键盘/读屏用户） | 改用原生 `<dialog>`，照搬 `video-card.tsx:822-830` 已有范式 |
| **P1-13** | 视频 ID 为 32 位路径哈希（`scan.ts:10-18`） | 大库 | **中**（约 7.7 万文件时 50% 碰撞概率） | 改 SHA-1/SHA-256 截断，或追加磁盘 inode+size 判别位 |

### 🟡 P2 — 规划排期（架构 / 功能补齐）

| ID | 问题 | 影响范围 | 严重程度 | 建议 |
|---|---|---|---|---|
| **P2-1** | 服务端 0 分页 | 全库规模上限 | **中高** | `/videos` 加 `limit/offset`；筛选下推服务端；这是 P1-5 的根治方案 |
| **P2-2** | 派生缓存 3.8GB 无生命周期治理 | 磁盘 | **中高** | shots 按 LRU + 总量上限；remux/hls 提供"最近 N 天/按片清理"；转码队列加**取消端点**与磁盘水位检查 |
| **P2-3** | 备份无恢复入口（`data.ts:257` manifest 写了从不读） | 灾难恢复 | **高** | 实现备份列表 + 一键恢复；manifest 的重建对比逻辑要么实现要么移除 |
| **P2-4** | 无保存搜索 / 智能集合 | 检索 | **中高**（竞品最大差距） | `saved_searches` 表；支持「标签+年份+评分」组合保存；智能集合用声明式规则 |
| **P2-5** | 无字幕 / 音轨选择 | 播放 | **中高** | 侧挂字幕（server 侧转 WebVTT，复用 `readNameSubtitle` 的安全加固）+ `<track>`；转码保留多音轨 |
| **P2-6** | 导出/导入保真度不足 | 迁移 | **中** | `play_events`、`recently_deleted` 未导出；导入校验过浅（`backup.ts:35-49` 无逐条校验） |
| **P2-7** | 无多用户 / 观看档案 | 多人家庭 | **中** | `watch_state`/`play_events` 增 user 维度过渡方案；先做「本机档案」软隔离 |
| **P2-8** | `loadData(_readOnly)` 参数被忽略（`data.ts:690`） | 全局状态 | **中**（13+ 处误以为拿到快照） | 移除该参数或真正返回副本；注释已误导读者 |
| **P2-9** | `people.ts` 全部 13 个路由零守卫 | 人脸数据 | **中**（含 `DELETE /face-clusters/:id`） | 补 `isTrustedWriteRequest`，与 `collections.ts` 对齐 |
| **P2-10** | `GET /api/face-thumbs/:faceId` 未做正则（`people.ts:584`） | 任意 `.jpg` 读取 | **中**（未鉴权路径遍历） | 补 `^\w+$` 校验，对齐 `stream.ts:1045` 的既有做法 |
| **P2-11** | 无 CSP / `X-Frame-Options` / helmet；`Secure` cookie 缺失 | 传输安全 | **中** | 补安全响应头；口令最小长度 4 → 8（`routes/auth.ts:137`） |
| **P2-12** | `batch-convert` 无条数上限、无磁盘空间检查（`stream.ts:1500`） | 磁盘 | **中** | 加 5000 上限（对齐 `library.ts:232`）；启动前查可用空间 |
| **P2-13** | 跨盘移动同步阻塞事件循环（`scan.ts:270-282`） | 全服务 | **中** | 改异步 `fs.promises` + 流式 copy + 进度上报 |
| **P2-14** | 回收站 PowerShell 命令行无上限（`library.ts:254-263`） | 大批量删除 | **中** | 分批（每 200 文件）+ `Move-Item`；当前 5000 条会超 Windows 32767 字符限制导致整批失败 |
| **P2-15** | 排序/视图模式未入 URL | 可分享性 | **低** | 补进 `filters-query.ts`（该文件范式已就绪） |
| **P2-16** | `prefers-reduced-motion` 缺失；图标按钮缺 `aria-label` | 可访问性 | **低** | 全局媒体查询降级动画；补齐 aria 标注 |
| **P2-17** | 人脸阈值硬编码 0.55/0.65 且两指标不同量纲（`people.ts:13,15`） | 聚类质量 | **中** | 统一用 `meanNearestFaceDistance` 判据；阈值下沉到设置项并做一次标定 |
| **P2-18** | 浅色主题缺失（`index.html:2` 硬编码 dark） | 体验 | **低** | 补 `:root` 亮色调色板与主题开关（`darkMode` 已配置） |
| **P2-19** | 查重仅认字节一致，且先按大小分组（`duplicates.ts:410`） | 查重 | **低** | UI 明确标注边界；若需同源识别，加时长+分辨率+编码的粗筛指纹 |
| **P2-20** | 离线状态与空库不可区分（`sw.js:22` + `index.tsx:136`） | 体验 | **低** | 区分「离线」与「空库」两态并给重试入口 |

---

## 6. 可落地推进顺序

| 批次 | 内容 | 预期收益 | 工作量 |
|---|---|---|---|
| **第 1 批**（数据正确性） | P0-1、P0-3 + 补回归测试 | 修复隐私承诺失效与标签复活 | 小 |
| **第 2 批**（资源失控） | P0-2、P0-4、P0-6、P0-7 | 恢复 ffmpeg 并发上限、消除永久卡死与白屏挂起 | 小–中 |
| **第 3 批**（性能快赢） | P1-2、P1-3、P1-4、P1-11、P1-1、P1-7 | 显著降低主线程占用；消除白屏；修好筛选可发现性 | 中（均为局部改动，收益立竿见影） |
| **第 4 批**（多端适配） | P1-9、P1-10、P1-12 | 平板/手机可用性，贴合 MatePad 使用场景 | 中 |
| **第 5 批**（架构） | P1-5 + P2-1（增量 + 分页）、P2-3（备份恢复）、P1-6 | 突破规模上限，具备灾难恢复能力 | 大 |
| **第 6 批**（功能补齐） | P2-4、P2-5、P2-7 | 对齐竞品核心能力 | 大 |

**度量建议**：为 P1-2/P1-3/P1-4 建立 3,000 / 10,000 / 30,000 三档规模的重构前后耗时基线（当前 3,849 条实测库可作为起点），否则性能改动无法验证收益。

---

## 附：核实方式说明

本报告全部 P0/P1 条目均已逐条核对源码；标注「实测」的结论来自对 live 库与磁盘的直接查询：

- **数据库实测**：3,849 `video_meta` / 8,637 `library_snapshot` / 91 `face_clusters` / 14 `tags` / 1 `collections` / 51 `watch_state` / 22 `play_events`；索引清单确认 `faces`、`play_events.started_at` 无索引。
- **磁盘实测**：`shots` 1.4GB（26,866 张 / 765 目录）、`hls` 1.3GB（5 目录）、`remuxed` 1.1GB（11 文件）、`thumbnails` 51MB、`videovault.db` 5.1MB。
- **代码计数实测**：9 个播放器/网格文件响应式断点计数**全为 0**；全库错误边界命中 0；`playsInline`/`requestPictureInPicture`/`<track>` 命中 0；`confirm.tsx` dialog 语义命中 0。
- **执行复现**：`scrubVideoFromBackups` 单元素成功（changes=1）、双元素抛 `RangeError` 且残留行未清；`scryptSync` 单次约 70ms 同步阻塞。

未能验证、仅列为「风险区」的条目已在各节明确标注，不计入 P0/P1。
