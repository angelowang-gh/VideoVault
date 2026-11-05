# VideoVault 功能短板分析（第十三轮 · 基线 `d8edca6`）

> **评估基线**：`d8edca6`（HEAD）。距第十二轮的 `c9dc61a` 共 2 个提交（`3a0d566` P1/P2 修复批、`d8edca6` 日志归档）。
> **方法**：核销第十二轮遗留清单（全部追到调用点）+ 全仓新一轮扫描（ffmpeg 槽位生命周期、数据一致性、错误处理、移动端、安全、性能、悬空信号七个方向）+ 高危项逐行人工复核。
> **格式说明**：正文 + 小标题 + 列表，无表格布局。

---

## 0. 一句话结论

**上一轮修复遗留了一个讽刺的洞：给 `finish()` 加的 `settled` 防护挡住了「槽位双重释放」，却没挡住 `close` 回调里的「重试分支」——spawn 失败时 `error` 与 `close` 会先后都触发，转码与 remux 两条路径各自派生出一个破坏并发核算的僵尸重试。** 这是本轮最重要的发现，两项同源、合计约 6 行可修。其余短板延续第十二轮主线：「能力已产出、用户够不着」（字幕/音轨 UI、degraded、health 信号）仍未收口。

---

## 1. 第十二轮清单核销结果

### 已修（4 项，`3a0d566`）

- **P1-1 轮询收敛** —— `src/lib/use-poll.ts` 落地（链式调度、隐藏页暂停、回调存 ref 避免定时器重启），8 处轮询点全收，另 3 处自调度循环加了可见性守卫。核销。
- **P1-2 影响面预览** —— batch-bar 的批量元数据与标签替换已有实时影响预览（受影响视频数 + 样例）。人物合并预览复核为早就有（上一轮已更正误报）。核销。
- **P1-3 冲突提示** —— store 跟踪本地写入标量字段 120s 窗口，meta-delta 检出他端覆盖时弹 toast。核销。
- **P2-1 拆 people.ts** —— 孤儿簇清理已拆到 `people-orphans.ts`（people.ts 2015 → 1661 行）。第一刀已落，文件内仍有命名建议 / 合并历史等可继续拆。

### 仍未修（3 项，原样延续）

- **Host 白名单（DNS rebinding）** —— `server/core/access.ts:42` 仍是 `url.host === req.get('Host')` 纯等号比较。**跨五轮未修**，改动仍不到 10 行。
- **P0-2 degraded 悬空** —— 服务端仍在产出（stream.ts 三处写 `degraded: true`），前端类型定义（`src/lib/types.ts`）里**甚至没有这个字段**，0 处消费。
- **P0-1 字幕轨 / 多音轨切换 UI** —— 前端 0 处 `audioTracks / textTracks / <track>`；HLS 仍 `-sn` 强制剥字幕。服务端 remux 侧的能力已备好，播放器侧未动。

### 本轮修正的判断

- **P2-2 主 chunk 按路由切分** —— 复核后判定**不必要**：主 chunk 312KB（gzip 142KB）对本地单用户应用不构成体验瓶颈，切分收益低于复杂度成本。从路线图撤下。

---

## 2. 本轮新发现（核心产出）

### 🔴 高危（2 项，同源）

**N1. Convert 转码：spawn 失败后 `error`→`close` 双事件派生失控重试，槽位永久泄漏**

- **位置**：`server/routes/stream.ts:1548-1587`（`runTranscode`）。
- **机理**：Node 在 spawn 失败时先触发 `error`、随后仍触发 `close`——本项目自己在 `server/core/media.ts:139` 的注释里明确承认了这个事实。事件链：`error` → `finish()`（释放槽位、`finished=true`、promise resolve、转码队列前进到下一个任务）→ `close`（code≠0）→ 命中硬件编码回退分支（1557-1564）：**第二次 `releaseFfmpegSlot()`**（计数器防负防护只在计数已归零时生效，其他任务持槽时防不住）→ `launch()` 重新占槽重跑整个转码 → 重试完成时 `finish()` 因 `finished===true` 直接 return，**槽位永不归还**。
- **后果**：每触发一次，4 槽池子永久漏 1 槽；漏满后全应用所有 ffmpeg 任务（缩略图、截图、转码）饿死，表现与第十二轮修掉的 remux 槽泄漏一致：「整个 App 卡死且无日志指向真实原因」。同时僵尸重试与队列里的下一个任务并发，写同一个输出文件。
- **触发条件**：spawn 失败（ffmpeg 二进制被 EDR/杀毒短暂锁定、EACCES 等）。罕见，但一旦发生即永久损伤，直到进程重启。
- **修法**：`close` 回调第一行加 `if (finished) return`（约 2 行），并在 `ffmpeg-pool.test.cjs` 补一个模拟 spawn error 的池计数回归测试。

**N2. Remux：同一模式派生一个不占槽位的僵尸字幕重试**

- **位置**：`server/routes/stream.ts:272-294`（`remuxToMp4` 的 `spawnAttempt`）。
- **机理**：`finish()` 有 `settled` 防护（223-230，注释同样写明 error 先于 close），所以不会双重释放——但 `close` 回调（272-281）的**字幕重试分支不检查 `settled`**。spawn 失败 → `error` → `finish(false)`（槽位已释放、job 已 resolve、调用方开始清理半成品）→ `close` 到达时 `withSubtitles` 仍为 true → **重新 spawn 一个完全不占槽位的 ffmpeg**，并发上限被隐形突破。
- **后果**：僵尸进程与调用方的 `unlinkSync(tmpPath)` 抢同一个临时文件（Windows 上占用删不掉，半成品 mp4 永久遗留在 `data/remuxed/`）；重试结果无人接管。
- **修法**：`close` 回调第一行加 `if (settled) return`（1 行）。
- **教训**：上一轮修槽泄漏时防护加在了 `finish()` 内，但 `close` 回调里**先于 `finish()` 的分支逻辑**（重试）成了漏网之鱼。事件对（error+close）的生命周期必须在处理器入口设防，而不是只在收尾函数里设防。

### 🟠 中危（3 项）

**N3. 「应用到同文件夹」仍全库单次拉取 `/api/videos`**

- **位置**：`src/components/video-card.tsx:1006`（`applyToFolder`）→ 命中服务端 legacy 分支 `server/routes/library.ts:759-764`。
- **现状**：`/api/videos` 的 cursor 分页与 query 模式早已就位，store 的调用全部带 `limit`；但标签编辑器里这个用户操作仍走无参 legacy 分支：全库投影 + 单次下发多 MB JSON，仅为筛一个文件夹的兄弟，且每次点「应用」重拉一次。**服务端能力已核销、调用点未核销**——与深链续播（第十二轮）是同型问题。
- **修法**：改用 `api.getVideos({ limit, query: { selectedPath: folder } })` 沿 `nextCursor` 翻页，注意用 `folder + sep` 防前缀误匹配。约 0.5 人日。

**N4. Express 4 下多个 async 路由异常 → 响应永久悬挂**

- **位置**：`stream.ts:36-108`（`/video-stream/:videoId`，86 行 TOCTOU `statSync`）、`stream.ts:115-117`（`void requestHlsManifest(...)`，内部 mkdir/loadData 可抛）、`library.ts:1603-1645`（`/device` 路由 DB 故障时 `persistVideoMeta` 可抛）。
- **现状**：Express 4.22 不把 async handler 的 rejection 转交错误中间件；`unhandledRejection` 兜底保住了进程，但**该请求的响应永远发不出去**，客户端挂到超时。hls.js 的每次 manifest 重试同样悬挂，排障时表现为「转圈但没报错」。对比：`/api/video-duplicates`、`/api/faces/orphan-cleanup` 都有整体 try/catch，属覆盖不全而非不会写。
- **修法**：三个 handler 包 try/catch，或 app.ts 末尾统一错误中间件 + async 包装。约 0.5 人日。

**N5. `/api/health` 全量信号悬空：磁盘写满、DB 不可写完全不可见**

- **位置**：`server/routes/health.ts:16-38`；前端 0 处调用（`src/lib/api.ts` 连封装都没有）。
- **现状**：服务端产出一组高价值信号——`database.writable`、`lastDiskFullAt`（ENOSPC/SQLITE_FULL 打点）、`disk.freeBytes`、`faceModels.ready`、两个队列状态——但无人消费。链路后果：磁盘写满 → `guardedPersist` rethrow → 路由 500 → 前端统一抛「Request failed (500)」→ 用户看到「操作莫名其妙失败」，根因只存在于 `console.error` 和一个无人轮询的端点里。**这是 degraded 之外第二个同类悬空信号**；另有小一号同款：`MetaBackfillStatus.lastError` 产出后 overview-section 从不渲染。
- **修法**：settings overview 或全局 banner 轮询 `/api/health`（至少消费 `database.writable` / `lastDiskFullAt`），`lastError` 加一行渲染。约 0.5~1 人日。

### 🟡 低危（4 项）

- **N6. `duplicatePaused` 不持久化**：`duplicates.ts:44` 仅内存态，服务端重启后「已暂停」的全库 hash 扫描随下一次轮询静默复活；同模块 `prefixMb` 已示范 `persistSettingScalar` 写法，明显是遗漏。修法极小。
- **N7. 触屏无任何位置预览手段**：卡片 hover 预览仅 mouse 事件（`video-card.tsx:273-274`），播放器时间轴预览挂 `onMouseMove`；`useIsTouchDevice` 全应用只有 2 个消费者。平板（如 MatePad）上拖动进度条只有系统原生简陋反馈，与桌面端体验断层。修法中等：touch seek 手势期间复用 shots 数据做跟随预览。
- **N8. batch-move 事务注释与实际行为不符**：`library.ts:1258-1285` 注释声称「中途失败全部回滚」，但 FS 文件移动不可回滚——DB 回滚后已移动的文件留在原地。下次扫描 reconcile 大概率自愈，中间窗口元数据孤儿。修法：调整顺序或修正注释。
- **N9. `hlsProgress` / `remuxProgress` 条目终身驻留内存**：settle 后仅 purge/重转/驱逐三种清理路径，长期运行每转过一个视频永久多 1~3 条小对象。量级小（上限≈库规模×3，每条 ~150B），慢泄漏非事故。修法：settle 记时间戳 + 读路径惰性 TTL。

### 已核销方向（确认无新问题）

- ffmpeg 槽位配对（除 N1/N2 外）：`runFfmpeg*`、`probeVideoInfo` 均有 `settled` 幂等防护；HLS 有 `released` 双保险；face-pipeline、meta-backfill 走自管池。核销。
- meta-delta 增量同步：环形日志 floor + reset 回退 + tagIds 随包 + 冲突 toast 链路完整。核销。
- watch 进度并发：`playedAt` + 2s 时钟宽限防回卷。核销。
- 注入 / 路径穿越：id 正则校验、face-thumbs 双重防护、PowerShell 单引号转义、spawn 参数数组、DLNA 段级 `..` 检查，全过。核销。
- N+1 / 索引：cursor、faces、play_events 索引齐备，热点路由走 `lookupVideoRaw`。核销。
- 前端 fetch 静默吞错：逐一核对 `.catch(() => {})` 调用点，全属「下轮 poll 自动重试」或尽力保存型；用户操作均有 toast。核销。

---

## 3. 对比同类产品（增量更新，完整版见第十二轮 §3）

定位不变：本地生活录像 / 下载视频的个人库，本地隐私是护城河。本轮新增一条观察：

- **触屏播放体验**是 Infuse / VLC 的传统强项（拖动手势 + 跟随预览帧），VideoVault 的触屏 seek 手势已做（video-player.tsx:408-462，做得不错），但预览帧链路断在 mouse-only 上（N7）。这是「已投入 80%、差最后 20%」的典型，补齐成本远低于另起炉灶。

其余结论（该守住的差异化、明确不做的在线刮削/多用户/原生 App）沿第十二轮，无变化。

---

## 4. 迭代方向与落地建议（按 ROI 排序）

**第 0 批（合计 < 1 人日，无争议）**
1. **N1 + N2 一起修**：两个 close 回调入口各加一行 settled/finished 检查 + 一个 spawn-error 池计数回归测试。
2. **Host 白名单**（跨五轮）：信 `os.networkInterfaces()` 接口地址，不信请求头。约 10 行。
3. **N6**：`duplicatePaused` 照 `prefixMb` 模式持久化。几行。

**第一批（1~2 人日）**
4. **N5 + P0-2 合并做**：settings 页消费 `/api/health`（磁盘满 / DB 不可写 banner）+ 转码浮标消费 `degraded`。两个悬空信号一根线接掉。
5. **N3**：`applyToFolder` 改走 query 分页。
6. **N4**：三个 async 路由补异常兜底。

**第二批（特性级，3~5 人日）**
7. **P0-1 字幕轨 / 音轨切换 UI**——连续第三轮列为最大产品缺口，服务端前置条件已全部备好，缺的只是播放器侧投入。
8. **N7**：触屏预览帧（复用 shots + 现有 touch seek 手势）。

**第三批（结构性）**
9. 继续拆 `people.ts`（命名建议 / 合并历史，继孤儿清理之后）。
10. N8 / N9 顺带清理。

---

## 5. 方法论备注（给下一轮）

本轮两个高危项的发现路径值得记录：它们不是「读代码读出来的」，而是**把上一轮的修复当作审计对象复核出来的**——`settled` 防护修好了收尾函数，却把事件对（error+close）的生命周期问题暴露给了回调入口的分支逻辑。教训两条：

1. **每个修复本身就是下一轮的审计对象**，尤其是资源生命周期类修复——防护加在哪一层，漏洞就退到哪一层之外。
2. Node spawn 的 `error` 与 `close` 是一对**都会触发**的事件，本项目已在三处注释里承认这一点，但仍有两处处理器入口没设防。对这类「文档性事实」，全仓搜一遍所有 `proc.on('close'` 的入口检查比逐文件推理可靠。
