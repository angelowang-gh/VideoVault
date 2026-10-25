# VideoVault 查询下推方案：筛选与搜索移到服务端

> 状态：已确认开工（2026-10-25；前三个先决项已落地）
> 日期：2026-10-24
> 对应短板：v6 评估报告 P2-1「筛选下推服务端」（severity 中高），P1「全量下发 + 全量客户端过滤」

## 问题与目标

现状：`/api/videos` 只支持 `cursor`+`limit`（固定 `lastModified DESC, id ASC` 顺序）。客户端一旦有激活筛选、搜索词或非默认排序，`video-grid.tsx:265-271` 就调 `ensureVideosLoaded()` 把全库 8663 条拉进内存，再在 `derive-view.ts` 里逐键线性过滤；拼音转换（pinyin-pro）只在客户端，首键冷启动冻结主线程（`vv-bench.mjs` 量化的正是这个）。

**方案：混合模式**

- **默认浏览**（无筛选、默认排序）：完全不动——游标流式分页 + 滚动加载保持现状。
- **查询模式**（有筛选/搜索词/非默认排序/watch 视图）：`/api/videos` 接受筛选参数，服务端在内存行（`libraryRowsMemo.rows`，全库）上过滤+排序+游标分页，客户端只拿匹配的窗口，不再全量下载。
- **不引入 SQL/FTS**：权威数据本来就在服务端内存（meta/tags 是 JSON blob，改列要动全部写路径+迁移），内存行过滤与现有 `buildLibraryCounts` 同一复杂度级别（8663 行 ≈ 毫秒级），30k 规模也无压力。

## 服务端改动

### 1. 共享纯逻辑模块（防实现漂移）

server 直接 import 客户端的两个零依赖纯模块（两者只 import type，运行时无依赖）：

- `src/lib/search-query.ts` — 前缀语法解析 `parseSearchQuery`/`ratingMatches`（服务端自己解析原始 `q`，线上只有一种语义）。
- `src/lib/series.ts` — `parseSeriesInfo`（文件名→seriesKey）。

需验证 `tsconfig.server.json`（include 仅 server）拉入这两个文件后类型检查通过；`pinyin-pro` 已在 dependencies，服务端可直接 import。

### 2. 拼音：共用 `src/lib/pinyin.ts`（已落地）

`getPinyinKeys(text)`（toneType none / nonZh consecutive，full + initials）已从 `src/lib/store/utils.ts` 抽到 **`src/lib/pinyin.ts` 共用模块**，客户端（derive-view）与服务端 import 同一份实现，杜绝两份副本漂移。模块级 `Map` 缓存 + `pinyinCacheSize()` 测试探针已就位（`src/lib/pinyin.test.mjs`）；服务端进程长驻，冷转换只发生一次，且不在任何 UI 线程上。

### 3. `/api/videos` 增加查询参数（`server/routes/library.ts`）

参数名与 URL 筛选名（`src/lib/filters-query.ts`）一一对应，保持机械映射：

| 参数 | 语义 |
|---|---|
| `searchQuery` | 原始查询串，服务端 parse 后：freeText 走 haystack（name/title/meta.year/标签名/person/country/scene/device）+ 拼音（name/title/person）；res/dur/rating/year/country/scene/person/#tag/@person 同客户端谓词。**拼音必须保持 raw 命中短路**：逐词 `rawHit(term) \|\| pinyinHit(term)`，只有 raw 未命中的行才做拼音转换（客户端 `filterVideos` 已是此语义并由 `src/lib/pinyin.test.mjs` 钉住；服务端实现若提前为全库预算拼音或对 raw 命中的行也做拼音匹配，每次查询就白付全量转换成本，属于实现禁止项） |
| `selectedTagIds`（逗号分隔）+ `tagMatch` | any/all |
| `selectedPath, year（lastModified 年份）, resolution, orientation, rating, duration, country, scene, person, codec` | 与 `filterVideos`（derive-view.ts:64-87）逐条对齐 |
| `favorite` | `1`→meta.favorite；`0`→未收藏（顺带修复 derive-view.ts:87 现在忽略 `favorite=false` 的不一致，客户端同一行一起修） |
| `faceClusterId` | 复用 `/api/faces`（people.ts:666-683）同款逻辑：`getActiveFaceClusters` + `data.faces[fid].videoId` 建 Set |
| `collectionId` | `data.collections` 成员 |
| `seriesKey` | 共享 `parseSeriesInfo(name, path).key` |
| `watchFilter` | continue：`position>=15 && 未看完`（与 buildLibraryCounts:197-199 同规则）；recent：有 watch 记录 |
| `sort`（default/duration/size/date/rating）+ `dir`（asc/desc） | 键同 computeView:122-128（duration/rating 空值按 0）；平局按 id 升序保证全序 |
| `cursor` + `limit` | 沿用 `"<key>:<id>"` 键集分页；过滤保持输入顺序，排序模式键=排序值；findIndex 定位（与现状同） |

语义保持：`counts` 始终是**全库**计数（侧栏语义不变）；`total` 变为**过滤后**总数；无查询参数时行为与现在完全一致（legacy 形状不动，现有分页测试全保）。

排序优先级：显式 `sort` > collectionId→收藏夹内 position 顺序 > seriesKey→季/集/名 顺序 > 库序。这样合集/剧集视图的顺序在服务端就正确，客户端不用等全量加载。

### 4. `counts` 增加 `seriesCounts` + 按 version 缓存（缓存已落地）

`buildLibraryCounts`（library.ts:141-238）循环里顺带 `parseSeriesInfo`，输出 `{ key, name, count }[]`（≥2 集成组，与客户端 buildSeriesIndex 同规则）。否则查询模式下侧栏剧集列表只能看到窗口内的部分剧集（回归）。

**census 记忆化已落地**：`buildLibraryCountsCached` 以三个 version 组成缓存键——`structureVersion`（行/扫描路径）、`metaVersion`（videoMeta）、`facetVersion`（新增于 library-version.ts：watch 进度、合集成员、标签成员的写入 bump，这些既不是结构变更也不是逐视频 meta 编辑，watch 打点每几秒一次，进 meta-delta 日志会淹没环形缓冲）。查询模式下 200ms 防抖放大请求频率，同一版本内的重复请求直接吃 memo；探测回写每批只付一次重算。测试：`videos-pagination.test.cjs` 的「the facet census memoizes per version」。

## 客户端改动

### 5. `src/lib/api.ts`

`getVideos` 参数扩展为 `{ cursor?, limit?, query? }`，`query` 为筛选键值对象（拼 URLSearchParams）。

### 6. `src/lib/store/index.tsx` — 查询流

- `hasQueryCriteria(filters, sortField)`（duplicateYear 除外——它是结果级客户端子过滤）：放入 `filters-query.ts`，`video-grid.tsx` 的 `hasActiveFilters` 改为从这里 import。
- 查询 effect：criteria 变化 → **防抖 200ms** → 取查询第 1 页，整体替换 `videos`/`videosCursor`/`libraryCounts`/`videosFullyLoaded`（复用现有字段，语义变为"当前视图已加载完"；revision 守卫防竞态）。`refreshVideos`（结构变化/初始化）在 criteria 激活时直接取查询第 1 页，避免双取。
- `loadMoreVideos`：查询模式下带上当前查询参数与查询游标（从 ref 读，保持回调稳定）。
- meta-delta 到达且查询激活：就地 patch 照旧 + **防抖 ≥1.5s 重取当前已加载窗口**（按已加载条数循环取页后整体替换，保持 id 集合与滚动位置）；未加载行跨越筛选边界的成员变化由此收敛（元数据回填 worker 的探测回写会持续触发 metaVersion）。
- 移除 `ensureVideosLoaded` 的上下文导出（唯一调用方就是将被删除的 grid effect）；store.test.cjs 中两个用到它的测试相应改写。
- `computeView`（derive-view.ts）：counts 双源切换改为 `(videosFullyLoaded && !queryActive) ? 本地 : 服务端`（查询模式下窗口行不是全库，本地计数会错）；`queryActive` 时跳过客户端合集/剧集重排（服务端已排好）；客户端 `filterVideos` 保留为透传（查询窗口行必然再满足同一谓词，重复成本低且是安全网）。
- 侧栏剧集导航：`view` 输出 `seriesNavGroups`（查询模式取 `counts.seriesCounts`，默认模式取 `seriesIndex.groups` 映射），`layout.tsx:286-304` 切换数据源；播放器「下一集」（video-player.tsx:49-53）继续用 seriesGroups——按 seriesKey 查询时该剧集全部成员都在窗口内，完整。

### 7. `src/components/video-grid.tsx`

删除 265-271 的「筛选即全量拉取」effect 及 `ensureVideosLoaded` 引用；滚动预取 effect（ROW_LOAD_AHEAD）不动——`loadMoreVideos` 已感知查询模式。

## 测试与验证

- **新增 `server/videos-query.test.cjs`**（复用 videos-pagination.test.cjs 的 VM+esbuild+真实 HTTP 挂载模式）：自由文本+拼音全拼/首字母（中文名）、前缀语法（res:/dur:10-30min/rating:>=4/year:/#tag/@person/非法值降级 freeText）、各结构化筛选、tagMatch any/all、faceClusterId/collectionId/seriesKey/watchFilter、sort+dir 游标稳定性、`total`=过滤数且 `counts`=全库、无参数 legacy 形状不变、meta 编辑后过滤结果更新。
- **已就位**：`src/lib/pinyin.test.mjs`（raw 命中短路 + 缓存复用，共用模块防漂移）；`videos-pagination.test.cjs` 的 census memoization 用例（重复请求零重算、facet 编辑恰好一次重算且结果正确）。
- **`src/lib/store.test.cjs`** 更新：mock 后端 `getVideos` 支持筛选参数；新增「筛选触发防抖查询、不再全量拉取（请求次数受限）」「查询模式下计数来自服务端」「meta-delta 触发窗口重取」；改写两个 ensure 相关测试。
- 跑全量 `npm test`；对运行中的服务（localhost:3001）用 curl 验证：带筛选查询的响应时间与 `videos.length`（应远小于 500 上限且 `nextCursor` 正确）。

## 风险与对策

- **客户端/服务端谓词漂移**：共享 search-query.ts/series.ts + 服务端逐条对照 filterVideos 实现 + 测试锁定两侧。
- **查询游标跨 meta 编辑漂移**：meta 编辑不重建行 memo（只投影 meta），同键集定位语义与现状分页一致；reset 场景由 structureVersion/metaVersion 现有机制兜底。
- **范围**：saved search/智能集合（v6 P2-4）、模糊匹配/结果高亮（M20）不在本次；`vv-bench.mjs` 保留不删。
