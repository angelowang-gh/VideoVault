# VideoVault 功能短板与改进建议（2026-11-14）

> **评估基线**：HEAD `3209630`，工作区有 59 项未提交改动（服务端、测试、README；`src/` 无改动）。
> **方法**：以磁盘实际代码为准，逐项追到调用点复核；对照 `docs/` 历轮报告与 `.workbuddy/memory/` 去重，只保留仍然成立的问题。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

核心播放与转码链路已经稳定，当前短板集中在三处：**能力已产出但用户够不着**（字幕/音轨、降级提示）；**筛选/排序/随机/连播的语义在大库下不自洽**；**错误与离线状态在界面上静默**。此外还有明确的交付风险：59 项改动未提交、3 个真 FFmpeg 用例超时、无单实例锁。

---

## 1. 已经修好、不应再算短板的项目

以下项目在旧报告中反复出现，但按当前代码已闭环，后续不必重复投入：

- Host 白名单（DNS rebinding）：`server/core/access.ts` 已改为基于 `os.networkInterfaces()` 的白名单，并支持 `VIDEOVAULT_ALLOWED_HOSTS` 与泛解析告警。
- 优雅关停排空、关停预算、断连恢复。
- 编码器并行探测、持久化种子、硬编失败自动回退软编。
- `/api/videos` 的 cursor 分页、服务端筛选/排序；无参数全库分支限主机。
- spawn `error` 与 `close` 双事件设防，ffmpeg 槽位不再双重释放。
- async 路由异常兜底。
- 标签编辑器「应用到同文件夹」改走 query 分页。
- `/api/health` 已上屏：`src/components/settings/overview-section.tsx:22` 确实在消费，`degraded` 状态有渲染。
- 播放进度 effect 已把 `decodeRetry`/`hlsMode` 纳入依赖。
- History 与 Collections 页已改服务端分页；Select all 会先加载全部分页。
- 备份不可覆盖 + `quick_check`、迁移事务化、批量操作 journal 补偿。

---

## 2. P0：核心功能与语义问题

> **状态（2026-11-14）**：2.2、2.3、2.4、2.5 四项已实施修复，见各节末尾的「处理」小节；2.1（字幕与音轨）仍在待办。

### 2.1 字幕与多音轨仍然完全不可达

**现状**

- 前端全仓 0 处 `textTracks` / `audioTracks` / `<track>`；播放器没有任何轨道菜单。
- HLS 路径仍是 `-map 0:V:0 -map 0:a:0?` + `-sn -dn`（`server/routes/stream.ts:687,696`），只取首音轨并强制剥字幕。
- remux 路径已能把多音轨与文本字幕转成 `mov_text` 保留（`server/routes/stream.ts:264`）。

**影响**

用户打开双语 MKV 或带内嵌字幕的 MP4，文件里明明有字幕和第二音轨，界面上却没有入口，只会得出「这个 App 不支持字幕」的结论。这是与 Jellyfin/Plex 差距最大的一项，也是服务端已经备好一半、投入产出比最高的一项。

**建议**

1. 第一阶段做外挂字幕：扫描同名 `.srt/.vtt`，服务端转 WebVTT，前端用 `<track>` + `video.textTracks` 渲染字幕菜单。成本低，覆盖「网盘下载 + 外挂字幕」的主流场景。
2. 第二阶段做 HLS 内嵌字幕：输出 `EXT-X-MEDIA:TYPE=SUBTITLES` 的 WebVTT rendition，hls.js 绑定 `subtitleTracks`。
3. 音轨切换：Chrome 没有可用的原生 `audioTracks`，需要多音轨 rendition 或切轨重转码，建议放最后。

### 2.2 月份分组无条件压过排序与「随便看看」

**现状**

- `src/components/video-grid.tsx:177` 永远调用 `groupByMonth()`，排序只在月份内部生效。
- `src/lib/store/derive-view.ts:165` 洗完牌后又被按月重新分桶。

**影响**

选择「按大小/评分/时长排序」时视觉上没有全局变化；「随便看看」只换了月内顺序，用户会认为按钮失效。

**建议**

加「按月份分组」开关；当排序字段不是日期、或处于随机模式时自动关闭分组，让排序与随机成为真正的全局语义。

**处理（已完成）**

- 状态新增 `groupByMonth` 偏好（默认开）与 `setGroupByMonth`；排序栏新增「Group by month」开关按钮。
- 有效分组 = 偏好 ∧ 排序是「默认/按日期」∧ 未处于随机模式。非日期排序或随机模式下开关置灰并给出原因提示（title），避免出现「点了没反应」。
- 关闭分组时渲染成单一扁平分组（不产生月份表头），浮动月份指示器同步消失。

### 2.3 「随便看看」只洗首屏 500 条

**现状**

`shuffleSeed` 只存在前端状态，`queryCriteriaToParams` 没有 shuffle 参数，服务端仍按原顺序返回。`seededShuffle` 只作用于已加载窗口。

**影响**

超过 500 条的库，「随便看看」永远只在第一页里打转，与「按当前筛选范围随机」的承诺不符。

**建议**

服务端接受 `seed`，用确定性哈希排序分页；或提供轻量 `/api/videos/ids` 先取全量 ID 洗牌，再按页取详情。

**处理（已完成）**

- 服务端 `/api/videos` 新增 `shuffle` 参数（0 ~ 2^32-1 的整数种子，非法值 400）。排序键 = `FNV-1a(种子, 视频 ID)` 再做一次 avalanche，**同一种子永远得到同一顺序**，跨请求、跨分页、跨重启都稳定。
- `orderRowsForQuery` 新增 shuffle 分支，优先级高于显式排序（随机本身就是顺序）；游标方向随实际排序方向变化（哈希升序 → `cursorDir: 'asc'`），因此 keyset 游标可以照常翻页。
- 前端把 `shuffleSeed` 纳入 query 判据：`hasQueryCriteria` / `queryCriteriaToParams` 增加种子参数，随机时**只发 shuffle、不发 sort**（排序字段会把随机顺序又搅乱）。随机开启即进入服务端 query 模式，网格持有的就是全库随机顺序的分页窗口。
- 本地 `seededShuffle` 洗牌已从 `computeView` 移除：窗口顺序原样保留，不再出现「只洗了已加载那一页」。

### 2.4 播放器连播链在 >500 条片单/剧集时截断

**现状**

`src/components/video-player.tsx:45-59` 用当前分页窗口的 `videos` 构建 `byId`，`seriesGroups` 同样来自已加载窗口。片单页本身已改服务端分页，但播放页的 `navList` / `nextVideo` 仍会中途断掉。

**影响**

大库下「播放全部」顺序播放到第 500 条左右静默停止；剧集自动连播同理。

**建议**

播放页按 `?collection=` 走服务端有序取条目，剧集用服务端 series 查询，不要依赖前端已加载窗口。

**处理（已完成）**

- 服务端新增 `GET /api/videos/ids?ids=a,b,c`（最多 200 个），按**请求顺序**返回视频记录；未知 ID 跳过而不是整体失败。该路由注册在 `/api/videos/:videoId` 之前，避免被 id 参数吞掉。
- 播放器新增 `serverContext`：片单走「本地完整 ID 列表 → 取当前视频前 3 后 7 个 ID → 批量取记录」，剧集走「服务端按季/集排序分页 → 找到当前视频 → 取窗口」。取到的窗口取代原先由已加载窗口拼出的链；服务端不可用时自动回退到旧的本地链。
- 侧边栏只显示当前视频前后共 6 项，不展示「第 N / 共 M」，因此窗口化不会显示错误的总数。

### 2.5 键盘快捷键劫持焦点控件

**现状**

- `src/components/player/use-playback-shortcuts.ts:29-39` 只排除 `INPUT/TEXTAREA/SELECT/contentEditable`。
- Space 在按钮聚焦时仍被 `preventDefault()`，键盘用户无法激活聚焦按钮。
- up-next 浮层显示时全局拦截 Enter（`:33`），Tab 到「取消」按 Enter 反而跳下一集。

**建议**

只在 `document.body` 或 `<video>` 为焦点时处理全局键；浮层内把 Enter 交还给当前控件。

**处理（已完成）**

- 判定逻辑抽成纯函数 `src/components/player/shortcut-policy.ts`（`resolvePlayerShortcut`），hook 只负责把 DOM 事件翻译成动作，因此可以在无浏览器环境下测试。
- 文本输入（`input`/`textarea`/`select`/contenteditable）吞掉全部按键——在搜索框里打 `f` 不会再触发全屏。
- 聚焦在按钮/链接/菜单项上时，**Space 与 Enter 归该控件**（浏览器原生激活），方向键与数字键仍归播放器（普通按钮并不使用它们）。
- up-next 浮层：Escape 永远取消；Enter 仅在没有焦点控件时播放下一集——Tab 到「Cancel, show picks」按 Enter 现在是取消，而不是跳下一集。

---

## 2.6 实施过程中发现并修掉的既有缺陷：片单/剧集视图翻页会重复行

- **位置**：`server/routes/library.ts` 的 `orderRowsForQuery` 与 `serveVideoQuery`。
- **机理**：片单（存储位置）与剧集（季/集）两种顺序的键是**递增**的，但游标比较沿用了请求方向 `dir`（默认 `desc`），于是第二页去找「键比游标小」的行——翻到了前面，**同一批行被重复下发**。实测：一个 3 条的片单按 `limit=2` 翻页，5 页内取回 10 行（3 条重复）。
- **修法**：游标方向改为跟随**实际排序方向**而不是请求方向——shuffle 与片单/剧集为 `asc`，显式排序沿用 `dir`，库默认序固定为 `desc`（库序本就忽略 `dir`）。
- **回归**：`server/videos-query.test.cjs` 新增「片单翻页不重复」「剧集按集顺序翻页」两个用例。

---

## 3. P1：静默失败与状态不自洽

### 3.1 批量操作与历史操作没有 catch

`src/components/batch-bar.tsx:40-44` 的 `guard` 是 `try/finally` 无 `catch`，失败变成 unhandled rejection 且无提示；`src/lib/store/index.tsx:710-735` 还丢掉了服务端返回的 `kept/failed` 明细，UI 只能猜「locked or cancelled」。

建议统一包一层 `runAction`，结束弹「成功 N / 失败 M（原因列表）」。

### 3.2 Toast 对读屏不可见

`src/components/ui/toast.tsx:41-70` 容器没有 `role="status"` / `aria-live`，而它是全站唯一错误通道。加上 `aria-live="polite"` 即可。

### 3.3 离线与空库不可区分

`src/lib/store/index.tsx:501-508` 请求失败也把 `loading` 置 false；`scanPaths` 为空时网格渲染「欢迎 / 选择文件夹」引导。网络故障看起来像「库被清空了」。

建议增加 `loadError` 状态与重试按钮，不要复用空库引导。

### 3.4 筛选面板漏三种条件

`src/components/layout.tsx:125-129` 的 `hasActiveFilters` 不含 `searchQuery`、`codec`、`favorite`，chip 列表也没有对应项。结果是：按编码筛选或点收藏后，网格已过滤，但侧边栏仍高亮「All Videos」，且没有清除入口。

建议补全判断与 chip，搜索框加清除按钮。

### 3.5 排序/视图/随机状态不进 URL

`filters-query.ts` 与 `filter-url-sync.tsx` 只同步 `Filters`；`sortField`、`sortDirection`、`viewMode`、`shuffleSeed` 刷新即复位。README 里「返回时恢复排序」只在内存内成立。

### 3.6 HLS 失败会触发一次无意义 remux

`src/components/player/use-hls.ts:31-34` 关掉 HLS 后重挂原始 `src`，元素立刻 `onError`，又拉起 remux（`video-player.tsx:571-578`），而源文件本来就被判定为浏览器不可解码。

建议 HLS 失败时直接置 `decodeFailed`，抑制 remux 链路。

### 3.7 后台标签页继续连播

`src/components/video-player.tsx:263-275` 的 10 秒倒计时是普通 `setInterval`，没有判 `document.hidden`。人不在电脑前也会自动跳到下一集。

### 3.8 「Restore all」放大成 N 次全量刷新

`src/components/trash-page.tsx:82-100` 循环逐条还原，而 `store/index.tsx:424-429` 每次还原都 `await refreshVideos()`（内部还会 fan-out 拉路径与人脸）。几百条回收站记录等于几百次整库下载。

建议加批量还原端点，完成后只刷新一次。

### 3.9 片单/历史/回收站列表无虚拟化

`collections-page.tsx:277-330`、`history-page.tsx:142-150`、`trash-page.tsx:126-180` 都是全量 `map`，每条都挂图片。另 `collections-page.tsx:58-59` 在请求失败时把条目设成 `[]`，网络抖动看起来像「视频全部丢失」。

### 3.10 「Play all」可能被弹窗拦截

`collections-page.tsx:177` 在 `await` 之后才 `window.open`，丢失用户激活上下文。应先同步开窗，再在窗口内导航。

### 3.11 人物合并轮询会关掉确认框

`people-page.tsx:542` 的 `fetchSuggestions()` 每 2 秒 `setSelected(null)`，用户正在核对的合并确认框会被强制关闭。轮询不应重置用户选择。

### 3.12 `degraded` 信号仍未消费

`server/routes/stream.ts:484,558,735,761` 一直在写 `softwareFallback`，但前端只消费了 `/api/health` 的 `degraded`，转码浮标不会提示「硬件编码不可用，已切软件编码」。

---

## 4. 工程与交付风险

### 4.1 59 项改动未提交，CI 必挂

`server/test-process.cjs` 是 untracked 文件，却被 38 个测试 `require`；`docs/release-notes.md` 同样未跟踪。当前状态直接推送会导致 CI 全部失败。

### 4.2 测试基线

最近一次全量：517 项、509 通过、7 失败、1 跳过，约 35 分钟。

- 4 个 `auth.test.cjs` 断言据 11-13 记录已在工作区同步新契约，但未全量复跑确认。
- 3 个真 FFmpeg 超时仍在；`server/integration/shots.test.cjs` 单用例 900s，覆盖了 CLI 的 300s 全局超时。

建议先提交，再跑一次全量拿干净基线；集成用例拆小或显式放宽该文件的超时。

### 4.3 无单实例锁

`server/core/data.ts:55-59` 明确 AppData 常驻内存且为权威副本；`server/index.ts:266-268` 的 `app.listen` 没有 `error` 监听。双开或维护脚本并行会互相覆盖元数据；端口占用则直接抛栈退出。

建议：PID/端口锁 + 第二实例友好退出；监听 `EADDRINUSE` 给出可读提示。

### 4.4 ffmpeg 等待队列无上界

`server/core/media.ts:151/199/293` 向 `ffmpegWaiters` 无上限 push，而缩略图、remux、HLS 都是 GET 请求即可触发。局域网内可被反复请求放大成资源耗尽。

建议：等待队列设上限（如 32），并给生成类端点加按 IP 的并发/速率限制。

### 4.5 磁盘写满只上报不拦截

`/api/health` 有 `lastDiskFullAt` 与 `disk.freeBytes`，但写入前没有空间门禁；磁盘满时用户只看到 500「操作莫名其妙失败」。建议加低成本阈值检查 + 明确 toast。

### 4.6 交付形态未闭环

`npm start` 仍依赖 devDependency `tsx`，没有独立的 `serve` 脚本；`一键启动方案.md` 里的 VBS 方案尚未落地；仓库无 lint/format 脚本。

---

## 5. 建议的落地顺序

> **进度（2026-11-14）**：第 1 批的 5、6 与第 0 批的 4 已完成；顺手修掉了片单/剧集翻页重复行的既有缺陷（§2.6）。其余批次仍在待办。

**第 0 批（约半天，低风险高回报）**

1. 提交工作区，务必纳入 `server/test-process.cjs` 与 `docs/release-notes.md`。
2. 单实例锁 + `app.listen` 的 `error` 处理。
3. 批量/历史操作补 `catch` 与失败明细 toast。
4. ~~修键盘快捷键劫持（尤其 up-next 的 Enter）~~ ✅ 已完成（§2.5）

**第 1 批（1~2 天）**

5. ~~月份分组开关，理顺排序与随机语义~~ ✅ 已完成（§2.2、§2.3）
6. ~~播放器连播链改服务端取数~~ ✅ 已完成（§2.4）
7. 筛选面板补全 search/codec/favorite，加离线错误态。

**第 2 批（3~5 天，特性级）**

8. 字幕：先外挂 VTT，再 HLS WebVTT rendition。
9. 触屏预览帧（复用 shots 数据与现有 touch seek 手势）。

**第 3 批（结构性）**

10. ffmpeg 限流、Restore all 批量端点、列表虚拟化、可访问性收口。

---

## 5.1 本轮改动的验证

- `npm run typecheck`：通过。
- `npm run build`：通过（主 chunk 312KB / gzip 142KB，未变）。
- `npm run test:unit`：464 项，462 通过、0 失败、1 取消、1 跳过，约 4.4 分钟。
  - 唯一的「取消」是 `server/duplicates.test.cjs` 撞上 120s 的文件级超时：单独跑该文件 67s / 91 项全过，4 并发时被 CPU 争抢拖过上限，属既有的并发超时预算问题，与本轮改动无关（该文件只用无参数的 `/api/videos` 旧路径，未经过本轮修改的查询路径）。
- 新增用例：服务端 shuffle（4）、片单/剧集翻页顺序（2）、ids 批量查询（1）、前端 filters-query 映射（4）、store 端 shuffle 接线（1）、快捷键策略（6）。
- 真 FFmpeg 集成组（`npm run test:integration`）本轮未重跑——本轮改动不涉及转码链路。

---

## 6. 定位与取舍

继续守住「本地隐私 + 文件名/目录语义 + 完整哈希查重确定性」这三条差异化，不建议做在线刮削、多用户权限、原生移动端 App——与单用户本地库的定位冲突，成本远大于收益。

唯一值得对标 Jellyfin 补的硬缺口是**字幕与音轨**：服务端 remux 已保留轨道，缺的只是播放器侧和 HLS rendition。
