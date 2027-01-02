# VideoVault 代码短板与缺陷分析

分析日期：2026-12-27
基线：`master` / `fb1392b`（版本 0.3.3）
范围：`server/` 106 个源文件（约 3.1 万行）+ `src/` 112 个源文件（约 2.7 万行），共 218 个文件 / 57,786 行；`server/routes` 下 205 条路由，其中变更类（POST/PUT/DELETE/PATCH）121 条。

方法：
- 逐模块阅读核心代码（鉴权、访问控制、数据层、媒体/ffmpeg 池、批量文件操作、share、recycle、store、player hooks、service worker）。
- 定向扫描：变更路由的守卫覆盖、`catch` 空块、同步文件 IO、裸 `JSON.parse`、`any` / `@ts-*`、事务与 `guardedPersist` 的调用关系、类型定义重复。
- 本机执行 `npm run typecheck`（通过）与 `npm run lint`（0 错 / 5 警），解析了 12-27 21:07 生成的 `coverage/lcov.info`。
- **未运行测试套件**（unit / integration / e2e 合计超过十分钟）。下文每条缺陷都给出文件与行号，属于静态代码证据；建议的修复都附了可直接落地的写法与验收测试。

## 一、总体判断

这是一个被反复打磨过的代码库：TypeScript `strict` 全开、0 个 `@ts-ignore`、121 条变更路由当前都能找到守卫、数据恢复/故障注入路径齐全、测试文件 190+ 个。它不是"到处漏水"的代码，短板集中在三类：

1. **边界分支上的真实缺陷**（3 条新的 P1 + 1 条 P2 + 3 条 P3）：鉴权流程里的开放重定向、一条坏数据就能触发整库灾难恢复、事务写路径绕过统一写守卫、ffmpeg 池计数可被减成负数。都是小改动，但现有测试恰好没覆盖到那一支。
2. **会持续制造同类缺陷的结构性债务**：路由守卫靠每个 handler 自觉调用（9 个具名守卫，`guardWrite`/`guardDelete` 同名各两份）；筛选规则、分类函数、类型协议在前后端各写一份；巨型文件 + "导入即注册路由 + 导入即连库"的装配方式；单进程全量内存态 + 同步 SQLite 在异常路径上的 O(全库) 代价；407 个 `catch` 里 162 个静默吞掉，且用英文文案做控制流。
3. **质量门禁不对称**：客户端有覆盖率下限，3.1 万行的服务端没有任何覆盖率度量；5 条 `react-hooks/exhaustive-deps` 警告长期挂着；`no-explicit-any` 被关闭（全库 131 处 `any`）。

另有两项上轮报告已列、本轮复核**仍未修**的遗留：请求/审计日志明文记录含 token 的 `originalUrl`（`server/app.ts:128,134`、`server/index.ts:72`），以及 `uploadSubtitle` 跨视频竞态（`src/components/player/use-player-subtitles.ts:109`）。

## 二、代码缺陷清单（可直接修）

### P1-1 登录后的 `next` 跳转可被 `/\` 绕过 —— 开放重定向

**位置**
- `server/core/auth.ts:345-348` `sanitizeNext()`
- `server/routes/auth.ts:62` 登录页内联脚本的 `next` 校验；`:97` 已登录访问 `/auth?next=` 的跳转；`:133` 登录成功响应里的 `next`
- 现有测试 `server/auth.test.cjs:345` 只覆盖了 `//evil.example`

**证据**

```ts
// server/core/auth.ts:345-348
function sanitizeNext(url: string | undefined): string | null {
  if (!url || !url.startsWith('/') || url.startsWith('//')) return null
  return url
}
```

登录页脚本用的是同一条规则：

```js
// server/routes/auth.ts:62
if (next.charAt(0) !== '/' || next.indexOf('//') === 0) next = '/'
```

`/\evil.example/x` 满足"以 `/` 开头且不以 `//` 开头"，但浏览器（WHATWG URL 规范，special scheme 中 `\` 等同 `/`）会把它解析成 `http://evil.example/x`：

```
new URL('/\\evil.example/x', 'http://localhost:3001').href  // → http://evil.example/x
```

**触发路径**（两条，都成立）
1. 已登录用户打开 `GET /auth?next=/%5Cevil.example` → 服务端 `res.redirect(302, '/\\evil.example')` → 浏览器跳到外站。
2. 未登录用户在钓鱼链接 `/auth?next=/%5Cevil.example` 上登录 → 登录成功脚本执行 `location.replace('/\\evil.example')` → 跳转外站。

**影响**：登录流程是用户最信任的入口，可被用于钓鱼（"刚在 VideoVault 登录完就被带去仿冒页"）。同时 `sanitizeNext` 没有类型守卫：`?next=a&next=b`（Express 5 simple 解析为数组）或登录体 `{"next": 123}` 会抛 `url.startsWith is not a function`，返回 500。

**修复**

```ts
function sanitizeNext(url: unknown): string | null {
  if (typeof url !== 'string' || !url.startsWith('/') || url.startsWith('//')) return null
  if (url.includes('\\') || /[\u0000-\u001f]/.test(url)) return null
  try {
    // URL 解析必须留在同源；归一化后的 path+query+hash 才能下发
    const resolved = new URL(url, 'http://vv.invalid')
    if (resolved.origin !== 'http://vv.invalid') return null
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return null
  }
}
```

登录页脚本同步加 `|| next.indexOf('\\') !== -1`，或干脆统一改为 `new URL(next, location.origin).origin === location.origin` 再跳。

**验收测试**：`'/'`、`'/video/v_1?x=1'` 保留；`'//evil.example'`、`'/\\evil.example'`、`'/%5Cevil.example'`（解码后同前）、`'https://evil.example'`、`'javascript:alert(1)'`、数组、数字、`null` 全部落到 `/`，且不产生 500。

---

### P1-2 `loadRecentlyDeleted` 三个 JSON 列裸解析：一行坏数据让启动进入"灾难恢复"

**位置**
- `server/core/data-supplemental.ts:339-344`
- 调用链：`server/core/data-core.ts:638-640`（`openAndLoadDatabase`）→ `data-core.ts:517-570`（`initializePersistence` 的 catch）

**证据**

```ts
// data-supplemental.ts:339-344
meta: row.meta ? JSON.parse(row.meta) : null,
tagIds: JSON.parse(row.tag_ids) as string[],
...
collectionIds: JSON.parse(row.collection_ids) as string[],
```

同一函数里 `watch`（`parseStashedWatch`）和 `profile_meta` 都用 try/catch 包住了，唯独这三列没有。`loadRecentlyDeleted()` 在 `openAndLoadDatabase()` 里没有外层 try；它一旦抛出，会落入 `initializePersistence` 的灾难恢复分支：`setAsideUnusableDatabase()` 把整个 `videovault.db` 改名为 `.corrupt-*`，然后找最新可用备份覆盖；没有可用备份就从**空库**启动（`data-core.ts:566-568`）。

**影响**：回收站里一条 `meta` / `tag_ids` / `collection_ids` 被截断或写坏的记录（磁盘满、强杀、手工改库都可能），代价不是"这一条记录读不出来"，而是整库回退到上一次备份，备份之后的全部改动丢失。这是容错设计里少见的"小入口、大代价"。

**修复**：给这三列（连带顺手统一整行）加一个 `parseJsonOr` 兜底，坏列按缺省值处理并打一行 `console.warn` 留痕：

```ts
function parseJsonOr<T>(raw: string | null, fallback: T, label: string, videoId: string): T {
  if (raw == null || raw === '') return fallback
  try { return JSON.parse(raw) as T } catch {
    console.warn(`[data] corrupt ${label} for deleted row ${videoId} — using default`)
    return fallback
  }
}
```

**验收测试**：夹具里直接 `INSERT INTO recently_deleted (... meta) VALUES (..., '{broken')`，以正常启动路径加载：服务不得进入恢复分支，其余记录与库数据原样可用。

---

### P1-3 `withDbTransaction` 绕过 `guardedPersist`：十几处写路径在失败时不会把内存态拉回

**位置**
- `server/core/data-core.ts:733-736` `withDbTransaction`（裸 `db.transaction(fn)`）
- 写守卫 `guardedPersist`：`data-core.ts:386-409`（磁盘满预检 + 失败时 `resyncMemoryFromDb()`）
- 直接用 `withDbTransaction` 的写路径（15 处以上）：`routes/meta.ts:445,483,554`；`routes/profiles.ts:36,200`；`routes/saved-filters.ts:48`；`routes/library/library-file-ops.ts:140,208,351`；`routes/library/library-orphans.ts:237`；`routes/library/library-reconcile.ts:67,98`；`routes/library/library-scan-paths.ts:500`；`routes/people-orphans.ts:375`；`routes/duplicates/resolve.ts:172`；`routes/trash.ts:122`
- 另有 `core/data-video-meta.ts:62-66` `persistDeletedTag` 也直接 `db.transaction` 后调用，没有走 `guardedPersist`

**证据与机理**

这套代码的核心不变量写在 `data-core.ts:344-348`：写库失败时必须重新从数据库加载内存态，否则"内存已经改了、库没改"，重启后改动静默消失。这个不变量只有 `guardedPersist` 在守。

`withDbTransaction` 直接返回 `db.transaction(fn)()`，既不 `assertDiskSpace()`，也不在提交失败时 `resyncMemoryFromDb()`。而这些调用者的惯用写法是**先改内存、再写库**：

```ts
// routes/meta.ts:445-454
withDbTransaction(() => {
  for (const [videoId, patch] of accepted) {
    data.videoMeta[videoId] = { ...(data.videoMeta[videoId] || defaultMeta), ...base }
    persistVideoMeta(videoId)   // ← 内部有 guardedPersist
  }
})
```

外层 COMMIT 失败（磁盘满、`SQLITE_FULL`、`SQLITE_BUSY`）时，`db.transaction` 回滚磁盘，内存里 `data.videoMeta` 保持已改状态，且没有任何代码把它拉回。

还有一个更隐蔽的嵌套问题：内层 `persistVideoMeta` 的 `guardedPersist` 在事务**尚未提交**时触发 `resyncMemoryFromDb()` —— `loadAllData()` 走同一个连接，读到的是事务内的未提交快照；随后外层回滚，内存与数据库依然不一致。

**影响**：批量改元数据 / 批量打标签 / 个人档案增删 / 回收站恢复 / 重复项合并等路径，一次失败就可能留下"界面显示已改、重启后回退"的静默数据丢失，或相反地留下幽灵数据。

**修复**（两处小改）

```ts
// data-core.ts — guardedPersist 泛型化并感知事务
export function guardedPersist<T>(write: () => T): T {
  try {
    assertDiskSpace()
    return write()
  } catch (err) {
    ...
    } else if (db.inTransaction) {
      // 事务内层：内存回读只会读到未提交快照；交给外层统一回滚后再同步
      console.error('[data] persist failed inside a transaction — the outer rollback will resync')
    } else {
      resyncMemoryFromDb()
    }
    throw err
  }
}

export function withDbTransaction<T>(fn: () => T): T {
  const run = db.transaction(fn)
  return guardedPersist(run)   // 外层包住：提交失败回滚后 resync
}
```

`persistDeletedTag` 改为使用 `withDbTransaction`（或同样的包裹）。注意现在 `withDbTransaction` 的嵌套调用会走 savepoint，`db.inTransaction` 为真，行为正确。

**验收测试**：用一个可注入的"提交时抛 `SQLITE_FULL`"的数据库句柄，调用 `POST /api/videos/batch-meta` 与 `persistDeletedTag`：断言响应失败、数据库回滚、内存态（`loadData()`）与重新 `loadAllData()` 一致。

---

### P2-1 `runFfmpegCollect` 在 ffmpeg 缺失时把并发计数减成负数

**位置**：`server/core/media.ts:169-205`，关键行 `:185-191`；对照 `runFfmpeg`（`:238`）、`runFfmpegCapture`（`:292-295`）、`probeVideoInfo`（`:466`）在 `!ffmpegPath` 时都是直接 `resolve/reject` 不碰计数。

**证据**

```ts
const finish = (ok: boolean) => {
  if (settled) return
  settled = true
  clearTimeout(timer)
  activeFfmpeg--
  wakeNextWaiter()
  resolve(ok)
}
const launch = () => {
  if (launchSuspended) { reject(...); return }
  if (!canHoldSlot(background)) { ... return }
  if (!ffmpegPath) { finish(() => reject(new Error('ffmpeg is unavailable'))); return } // ← 未 ++ 先 --
  activeFfmpeg++
```

`!ffmpegPath` 分支在 `activeFfmpeg++` 之前调用了会 `activeFfmpeg--` 的 `finish()`，全局计数变成 -1，`canHoldSlot` 的 `activeFfmpeg < FFMPEG_MAX_CONCURRENT` 随之多放行一个进程。`ffmpeg-static` 没装二进制（`npm ci --ignore-scripts`、被安全软件隔离、不支持的架构）时即可触发；`runFfmpegCollect` 的两个调用方是 `face-pipeline.ts:300` 与 `routes/stream/shots.ts:103`。

**影响**：ffmpeg 池是"整机防雪崩"的唯一闸门，计数失真后并发上限静默失效。触发条件窄，但一旦触发每次调用都再减一格，越用越松。

**修复**：改为 `if (!ffmpegPath) { reject(new Error('ffmpeg is unavailable')); return }`（与兄弟函数一致）。

**顺带的结构建议**：四个启动函数（`runFfmpegCollect` / `runFfmpeg` / `runFfmpegCapture` / `probeVideoInfo`）各自复制了"settled 防重入 + 定时器 + 取槽/放槽 + wakeNextWaiter"的逻辑，上述缺陷正是复制漂移的产物。建议抽一个 `runFfmpegJob({ args, timeoutMs, priority, onStdout, onStderr, timeoutResult })` 原语，四个调用点只保留收尾差异。

**验收测试**：把 `ffmpegPath` 置空（mock `ffmpeg-static`）后调用 `runFfmpegCollect`：断言 reject、`activeFfmpegCount()` 仍为 0、随后 4 个并发任务仍能全部拿到槽位。

---

### P2-2 字幕上传完成后的轨道回填缺代际守卫（上轮已报，仍未修）

**位置**：`src/components/player/use-player-subtitles.ts:97-115`（关键行 `:109`），对照同一文件的在线下载 `downloadOnlineSubtitle`（`:178-211`）已用 `generationRef` 守卫；`generationRef` 的 tick 在 `:144-150`。

**证据**：在 A 视频点"上传字幕" → 切到 B → A 的上传完成 → `:109` 用闭包里的 A 的 `videoId` 拉轨道并 `setPlaybackTracks(tracks)`，覆盖 B 的轨道列表（B 界面选中的字幕实际指向 A 的文件）。`uploadingSubtitle` 也不在 `videoId` 重置 effect 的清空范围内，切换后 B 的上传按钮会一直禁用到 A 的上传结束。

**修复**：进入 `uploadSubtitle` 时取 `const generation = generationRef.current`，`await` 之后的 `toast` / `setPlaybackTracks` / 错误处理全部加 `if (generation !== generationRef.current) return`；`videoId` 重置 effect 里补 `setUploadingSubtitle(false)`。补一条扣住上传响应的组件测试：响应前切换视频，断言 B 的 `playbackTracks` 不被 A 覆盖且上传按钮恢复可用。

---

### P3-1 `useHlsPlayback` 的 `nativeHls` 跨视频不重置

**位置**：`src/components/player/use-hls.ts:120`（state 声明）、`:128-143`（切换 `videoId` 的重置 effect）、`:279`（唯一一次 `setNativeHls(true)`）。

**证据**：重置 effect 重置了 `hlsMode/auto/quality/levels/audio/audioSwitchable/hlsStatus/activeTier/lastError`，唯独没有 `setNativeHls(false)`。一旦在 Safari 原生 HLS 路径上把 `nativeHls` 置真，后续同一 Hook 实例（同一标签页内切视频）都保持为真。`video-player.tsx:983` 的 `disabled={hlsMode && hlsNative}` 及 `disabledReason` 会因此对后续视频误报"Safari 原生 HLS 不可切音轨"。

**修复**：把 `setNativeHls(false)` 加入 `videoId` 重置 effect；再补一条断言"切视频后 `nativeHls` 归假"的测试。

---

### P3-2 `persistAllData` 的 DLNA 默认值与其它两处相反（潜在默认开共享）

**位置**：`server/core/data-supplemental.ts:133` 写的是 `next.dlnaEnabled ?? true`；而 `server/core/data-core.ts:91`（`applyDataMigrations`）和 `server/routes/backup.ts:423`（导入校验）的缺省都是 `false`。DLNA 协议无法认证，0.3.x 的既定策略是"默认关闭、需显式开启"。

**现状**：现有三个调用方传入的 `next` 都先经过 `applyDataMigrations` 或校验（`dlnaEnabled` 必为布尔），所以 `?? true` 目前走不到；但这是导入/迁移链路上一个与安全默认值相反的兜底，任何新的直接调用方（测试夹具、脚本、未来的恢复工具）都会把 DLNA 静默打开。

**修复**：改为 `?? false`，加一条单测断言"不带 `dlnaEnabled` 的导入载荷得到 `false`"。

---

### P3-3 其它小而实的观察

- **CSP `script-src` 含 `'unsafe-inline'`**（`server/app.ts:21`）：登录页（`routes/auth.ts:59-91`）是唯一带内联脚本的页面。可改为每请求 nonce（`res.locals` + `script-src 'self' 'nonce-…'`），或把这段脚本抽成静态 JS 文件；属加固项。
- **`uncaughtException` / `unhandledRejection` 只记日志不退出**（`server/index.ts:367-374`）：让"已进入未定义状态"的进程继续服务与其它单进程应用常见做法一致，但配合"内存态是权威副本"的设计，异常后内存可能已半改。建议：记录后触发一次优雅关闭并 `process.exit(1)`，由启动脚本/服务管理器拉起（实例锁会随之释放）。
- **Lint 5 条警告**：`people-page.tsx:296`（ref 在 cleanup 里读取）、`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311/392`。都是 `exhaustive-deps` 级别的问题，不会直接报错，但其中几处是"effect 闭包可能读到旧值/cleanup 读到已变的 ref"，值得逐条确认后清零。

## 三、结构性短板

### 3.1 路由守卫靠每个 handler 自觉调用：9 个具名守卫，`guardWrite`/`guardDelete` 同名各两份

| 守卫 | 位置 | 职责 |
|---|---|---|
| `isLocalControlRequest` | `core/access.ts:37` | 仅本机 |
| `isTrustedWriteRequest` | `core/access.ts:196` | 同源写 / CSRF |
| `capabilityAtLeast` | `core/capability.ts:37` | viewer < manager < host |
| `requireTrustedManagerWrite` | `core/capability.ts:43` | 前两者的组合 |
| `guardWrite`（两份） | `routes/meta.ts:24`、`routes/people.ts:36` | 同名、异文件、各自再包一层（meta 版额外要求 JSON Content-Type） |
| `guardDelete`（两份） / `guardEngine` | `meta.ts:52`、`people.ts:55`、`people.ts:70` | host-only 变体 |
| `requireLocal` / `managerOnly` | `routes/profiles.ts:110`、`routes/share.ts:112` | 各自封装 |

本轮扫描了全部 121 条变更路由，**今天每一条都能找到守卫**（其中 17 条经人工核对：`/auth/login`、`/auth/logout`、两条 DLNA 控制、`/api/share/:token/unlock` 属刻意放开；`people.ts` 4 条、`people-orphans.ts` 2 条、`profiles.ts` 4 条、`shots` 2 条在委托函数内部检查）。问题在于这个不变量没有任何机制保证：新增一条路由忘了写守卫，`typecheck`、现有单测、e2e 都不会拦，而后果是鉴权/授权缺口（`routes/meta.ts:13-20` 的注释里就记录了此前"只有两条路由有守卫、其余接受跨源请求"的补漏）。

**建议**
- 提供声明式策略：`app.post('/api/...', policy.manager, handler)`，`policy` 导出 `host | manager | trustedWrite | localRead`；`app.ts` 的 `authGate` 之后可以再加一层"默认拒绝写"的路由级中间件（按 method + path 前缀匹配允许清单）。
- 加一条**路由清单测试**：遍历 `app.router.stack`，断言每条非 GET 路由都挂了某个已登记守卫，或出现在显式 allowlist 中；新增路由不登记就直接红。

### 3.2 同一套规则在前后端各写一份，类型协议也有两份

- **筛选规则双实现**：客户端 `src/lib/store/derive-view.ts:27-97`（`filterVideos`，约 18 个条件）与服务端 `server/routes/library/library-query.ts:514-609`（`filterRowsForQuery`）。解析层共享了 `src/lib/search-query.ts`，但谓词匹配又各写了一份（`ratingMatches` vs `ratingMatchesValue`，两处显式承认是"twin"）。任何新增筛选项都要改两处，且"本地浏览模式"和"查询模式"下行为可能悄悄分叉。
- **分类函数镜像**：`server/core/scan.ts:70-96` 的 `classifyResolution/Orientation/Duration` 注释直接写明 "Mirrors of the frontend classifiers"。
- **类型协议重复**：`src/lib/types.ts` 共 988 行、97 个导出类型；`server/core/types.ts` 15 个；其中 8 个同名接口（`VideoMeta/WatchState/PlayStats/ScanPathDefault/Tag/CollectionItem/Collection/AppData`）各自维护。205 条路由由 913 行的 `src/lib/api.ts` 逐条手写映射，无生成、无契约测试。
- **反向依赖**：服务端直接相对路径 import 客户端模块：`library-query.ts:15-17` → `../../../src/lib/search-query`、`series`、`pinyin`；`src/` 与 `server/` 的目录边界事实上已被打破。

**建议**
- 建 `shared/`（或 `src/shared/`）放纯函数与 DTO：谓词匹配、三个分类函数、`parseSeriesInfo`、`parseSearchQuery`、`getPinyinKeys`、展示型 DTO 类型；两端用同一别名（`@shared/*`）导入；服务端专属的持久化类型留在 `server/core/types.ts`，不再复制一份。
- 写一条**对等性测试**：一份"查询条件 × 命中/不命中样本"的矩阵，分别喂给 `filterVideos` 与 `filterRowsForQuery`，断言结果 id 集合一致。它比逐条补测试便宜，且能锁住未来新增筛选项。

### 3.3 巨型模块 + "导入即副作用"的装配方式

**最大的源码文件（行数）**

| 文件 | 行数 |
|---|---|
| `server/core/face-engine.ts` | 1253 |
| `src/lib/store/index.tsx` | 1249 |
| `src/components/people-page.tsx` | 1142 |
| `src/components/video-player.tsx` | 1089 |
| `src/lib/types.ts` | 988 |
| `server/routes/dlna.ts` | 923 |
| `server/core/scan.ts` | 916 |
| `src/lib/api.ts` | 913 |
| `server/routes/backup.ts` | 881 |
| `server/routes/library/library-query.ts` | 839 |
| `server/core/face-pipeline.ts` | 831 |
| `server/routes/people.ts` | 827 |

单个文件 800–1250 行本身不是缺陷，问题是这些文件里混着多类职责：`store/index.tsx` 一个组件内同时管分页流式加载、查询窗口重取、成员切换、轮询合并、离线队列、meta 回声检测；`face-engine.ts` 把 zip 中央目录解析、模型下载、权重换入和 ONNX 推理放在一起（上一轮已建议把压缩包读取抽成 `model-archive.ts`）；`video-player.tsx` 一个函数 1089 行。

**装配方式**：路由不是显式注册，而是 `server/index.ts:29-50` 一串副作用 `import './routes/xxx'`，模块顶层执行 `app.get/post(...)`。注册顺序即匹配优先级——例如 `routes/library.ts:354` 的 `/api/videos/ids` 必须写在 `:379` 的 `/api/videos/:videoId` 之前，`routes/stream.ts:27-33` 同样依赖导入顺序。同类的导入时副作用还有：
- `server/core/data.ts:58` 在模块求值末尾直接 `initializePersistence()`（打开数据库、跑迁移、可能触发恢复）；
- `server/core/auth.ts:24-35` 在导入时读 `auth.json`、吸收 `VIDEOVAULT_PASSWORD` 并写回；
- `server/index.ts:356-359` 在模块加载时就启动人脸流水线与元数据回填，`:629` 直接 `createHttpServer`；
- `data-core.ts:693-695` 的注释承认存在"模块级状态未初始化就写库"的 TDZ 风险，只能靠 import 顺序规避。

**影响**：任何单测/脚本想测一条路由都要加载整个 `index.ts`（测试夹具因此要 stub `app.listen`、绕开文件日志）；顺序敏感的重构（移动一条路由）可能静默改变匹配结果；启动顺序成了隐式契约。

**建议**
- 每个 route 模块导出 `registerXxx(app: Router)`，由 `server/routes/index.ts` 在一个数组里显式按序调用——顺序从"import 顺序"变成看得见的一张表。
- `index.ts` 拆出 `bootstrap()`：取锁、建服务、启流水线、装 watcher 全在一个函数里；模块导入保持无副作用（`data.ts` 的 `initializePersistence()` 与 `auth.ts` 的 env 吸收挪进 `bootstrap()`），这是让服务端能被轻量测试的前提。
- 大文件按现有职责边界继续切：`store/index.tsx` 已抽出 `use-duplicates`，可按同样方式抽 `use-library-loading`、`use-library-sync`；`face-engine.ts` 抽 `model-archive.ts`；`video-player.tsx` 抽 `use-player-hotkeys`/`use-player-overlay` 之外的部分。

### 3.4 持久化与事件循环：全量内存态 + 同步驱动，异常路径代价是 O(全库)

- **失败即全量重载**：`guardedPersist` 的兜底 `resyncMemoryFromDb()`（`data-core.ts:349-357`）会重新执行 `loadAllData()`（逐表全量读 + JSON 解析）与 `loadRecentlyDeleted()`。在请求路径中途发生一次 `SQLITE_BUSY`，就要把整库（含全部 `faces` JSON）再解析一遍，期间事件循环被同步 SQLite 占住。库越大，抖动越明显。
- **大事务阻塞**：`routes/meta.ts:413` 的 `BATCH_META_LIMIT = 5000`、`:463` 的 `videoIds ≤ 5000` 都在一个同步 `withDbTransaction` 里逐行 upsert，better-sqlite3 是同步驱动，事务持续期间整个进程不响应任何其它请求（视频流也会卡）。
- **请求路径上的同步文件 IO**：服务端共有 396 处 `fs.*Sync`（含 `existsSync/statSync/readFileSync/readdirSync`），异步 `fs.promises` 只有 68 处。典型如 `scan.ts:136` 的 `computeRootSignature`（冷路径整棵树同步 `readdirSync/statSync`）、`routes/diagnostics.ts:22-27` 的日志尾部同步读、`routes/stream/shots.ts:250,301,350` 的每请求同步读 shot meta。多数只碰几十字节，但扫描根目录/网络盘时是秒级阻塞。
- **全量内存对象**：`AppData` 在 `data-core.ts:147-148` 以单例常驻，所有读都零成本——这是对"家庭 NAS 单用户"场景的正确取舍，不应当作缺陷要求改架构；上面几点是它的具体边界代价。

**建议**（按性价比排序）
1. 批量写分批：每 500 行一个事务，批间 `await new Promise(setImmediate)`，既让出事件循环，也让单次回滚的粒度更小（与 P1-3 的修复配套）。
2. `resyncMemoryFromDb` 只在"确有写已落盘但内存不同"时才全量读；对明确的"事务已回滚"场景，只需重读受影响的表或保留失败前快照；至少加一个"连续失败 N 次进入降级只读"的熔断，避免每请求都重载一遍。
3. 请求路径上的 `*Sync` 逐处评估：单文件 `stat/readFileSync`（shot meta、job-journal、auth.json）可以留；目录遍历与可预见的秒级操作一律走异步（`computeRootSignatureAsync` 已经存在，把冷路径也切过去）。
4. 加一个 1 万行库的批量写/查询基准测试，进 CI 预算表（`docs/ci-budgets.md` 已有登记册机制）。

### 3.5 错误处理：407 个 `catch` 里 162 个是静默吞掉；用英文文案做控制流

- 统计（排除测试）：服务端源码共 407 个 `catch`，其中 162 个 catch 块体为空或只有注释（约 40%）。绝大多数是刻意的"读不到就用默认值"或"best effort 清理"，但其中也有真正会掩盖故障的（后台任务、轮询、清理路径失败后既无日志也无计数）。
- 控制流依赖文案匹配：
  - `server/core/recycle.ts:604` `String(err.message).startsWith('recycle-bin restore failed (')` 决定是否替换为 `RESTORE_REFUSED`；
  - `server/routes/backup.ts:807-809` 用 `message.startsWith('No database backup')` / `'Unknown backup'` 映射 404；`:875` 用正则匹配 "Wrong passphrase" 映射 400。
  - 客户端 `src/lib/api.ts:50` 用 `/only available to local clients/i.test(message)` 改写提示。服务端文案一改，这些分支就静默失效（状态码漂移、提示丢失）。
- `server/app.ts` 已有 `code` 字段的先例（如 `recycle-bin-full`），但没有统一的错误类型。

**建议**
- 引入 `HttpError(status, code, message, data?)`（放 `server/core/errors.ts`），上述三处改为 `instanceof` 或 `err.code` 判断；JSON 失败的响应统一带 `code`，客户端按 `code` 分支。
- 开 lint 的 `@typescript-eslint/no-floating-promises`（需要 `parserOptions.projectService`），拦住漏 `await`/漏 `catch` 的 Promise；再加一个仓库级检查脚本（仿 `scripts/check-i18n.mjs`、`scripts/ci-budgets.test.cjs` 的既有做法）统计"块内无语句的 catch"，只允许出现在显式 allowlist 文件中；`no-empty`（`allowEmptyCatch: false`）可先拦住真正空的 catch。
- 空的轮询/网络 catch 至少 `console.debug` 或计数进 metrics，便于排障。

### 3.6 测试与质量门禁

- **服务端没有覆盖率门禁**：`package.json:28-30` 的 `test:unit` / `test:integration` 用 `node --test`，不带覆盖率；`vitest.config.ts:34` 的 `include: ['src/**/*.{ts,tsx}']` 只量客户端。约 3.1 万行、承载数据完整性与权限判断的服务端代码，没有任何"哪里没测到"的数字。
- **客户端覆盖率现状**（`coverage/lcov.info`，行覆盖）：总 83.41%（6862/8227）。最低的模块恰好是逻辑最绕的：

| 文件 | 行覆盖 |
|---|---|
| `src/lib/offline.ts` | 4%（14/327） |
| `src/lib/pwa-install.ts` | 10% |
| `src/lib/remux-progress.ts` | 10% |
| `src/components/player/use-playback-shortcuts.ts` | 11% |
| `src/components/player/shortcut-policy.ts` | 12% |
| `src/lib/device-downloads.ts` | 13% |
| `src/components/player/use-media-session.ts` | 19% |
| `src/lib/search-query.ts` | 22% |
| `src/lib/api.ts` | 23% |
| `src/components/player/use-hls.ts` | 29% |

  注：`offline.ts`、`search-query.ts` 等另有 node:test 套件在 Vitest 之外覆盖（`vitest.config.ts:17-20` 已说明），上表偏低有一部分是统计口径；但 `use-hls.ts`、`use-playback-shortcuts.ts`、`api.ts`、`use-media-session.ts` 确实几乎没有组件层用例，本轮 P3-1 的 `nativeHls` 未重置就落在 29% 覆盖的 `use-hls.ts` 里。
- **`any` 与类型逃逸**：全库源码中 `\bany\b` 词元 131 个（含注释与英文文案，实际类型标注数少于该值），`eslint.config.js:63` 关闭了 `@typescript-eslint/no-explicit-any`。`ts-ignore` 为 0，这点很好。
- **测试规模**：服务端 `*.test.cjs` 81 个 + integration 7 个；`src` 下 node:test 12 个 + 组件 76 个；e2e 17 个 spec。

**建议**
1. 服务端接入覆盖率：Node 22/24 自带 `node --test --experimental-test-coverage`（或 `c8`），先把当前基线量出来写进 `vitest.config.ts` 同级的配置/文档，再按"只升不降"设阈值（参照客户端 79/73/80/82 的做法）。
2. 客户端下一档 ratchet 之前，先给上表最后四行补用例（`use-hls` 的协议：`nativeHls` 重置、致命错误销毁实例、切视频重建；`api.ts` 的 `request()`：401 跳转、403 文案改写、非 JSON 响应）。
3. `no-explicit-any` 改为 `warn`，新代码不得增加；老的 131 处分批收敛到带类型的边界（如 `Response.json()` 的泛型断言）。
4. 5 条 hooks 警告随下一个修复批次清零，并在 CI 把 `--max-warnings 0` 打开，防止再积累。

## 四、建议的推进顺序

| 批次 | 内容 | 量级 | 验收 |
|---|---|---|---|
| 0（当天） | P1-1 `sanitizeNext`（含非字符串）、P1-2 回收站坏行容错、P2-1 ffmpeg 计数、P3-2 DLNA 默认值 | 合计 1 小时内 | 各配一条回归测试；`typecheck`/`lint`/相关单测绿 |
| 1（半天） | P1-3 `withDbTransaction` 纳入 `guardedPersist`，修嵌套事务内 resync；`persistDeletedTag` 收口 | 半天 | 注入提交失败，断言库回滚 + 内存重同步 |
| 2（半天） | P2-2 `uploadSubtitle` 代际守卫、P3-1 `nativeHls` 重置、5 条 hooks 警告清零、CI `--max-warnings 0` | 半天 | 组件测试各补 1–2 条 |
| 3（2–3 天） | 守卫声明化 + 路由清单测试（3.1）；`shared/` 收口筛选/分类/类型 + 前后端筛选对等性测试（3.2） | 2–3 天 | 路由清单测试进 `npm test`；对等矩阵覆盖所有 filter key |
| 4（持续） | 服务端覆盖率基线 + 阈值（3.6）；低覆盖模块补测；批量写分批与同步 IO 清理（3.4）；`HttpError`/`code` 化（3.5） | 每轮一小步 | 覆盖率只升不降；CI 预算表登记 |

如果只做一件事：**先把批次 0 + 批次 1 修完**——它们都是几十行以内、影响却是"鉴权被绕过 / 数据整库回退 / 静默丢改动"级别，投入产出比远高于其它项。

## 五、本轮结论的边界

- 所有缺陷均以 `文件:行号` 给出；开放重定向一项已用 Node 的 `new URL()` 实测解析结果，其余为源码静态阅读与扫描统计，未做运行时复现。
- 未运行测试套件，因此"现有测试是否已经拦住"的判断来自读测试源码（如 `auth.test.cjs:345` 只测了 `//evil.example`），不排除有其它用例覆盖同一分支的可能。
- 结构性短板（3.1–3.6）是按"会持续制造同类缺陷"的标准筛出来的，不追求穷尽；像 205 条路由逐个审入参这类工作量更大的检查不在本轮范围内。