# VideoVault 功能短板分析（第九轮 · 基于当前工作区 `f4c493d`）

> **评估基线**：`f4c493d`，前端约 15,4xx 行 / 后端约 13,4xx 行 / 测试 17,0xx 行，38 个测试文件。
> **方法**：逐条核实第八轮清单；运行完整回归套件并对失败用例做**实机复现**（ffmpeg-static 6.1.1 + 本机 AMD Radeon 780M）；对服务端分页改造后的前端边界做全量调用点审计。
> **与第八轮的关系**：第八轮之后有 5 个提交（CI、深链修复、类型检查接入 build 等）。本轮回答——**建议项落地情况、测试套件的真实状态、以及分页改造遗留的结构性缺口**。

---

## 0. 一句话结论

**上一轮的建议被执行了一部分（CI、测试登记、服务端类型检查、深链修复），但执行过程中暴露了一个此前七轮都没抓到的问题：硬件编码器在运行期失败时没有回退到软编，导致「浏览器解不了的格式 → 转码播放」这条核心链路在部分机器上直接 503；而配套的测试用例依赖宿主显卡，导致 CI 绿灯与本地红灯并存。**

本轮还挖出一类被服务端分页改造「静默截断」的前端功能：随便看看、片单连播、上一个/下一个、观看排行，它们的数据范围只剩当前已加载窗口。

---

## 1. 第八轮清单核销

### 已闭环 ✅

| 第八轮项 | 提交 | 证据 |
|---|---|---|
| CI 缺失 + 测试漏登记 | `9196402` | `.github/workflows/ci.yml` 存在（ubuntu-latest / Node 24 / `npm ci` + `npm test`）；`package.json` 的 `test` 已含 `scan-path-defaults.test.cjs`，磁盘 38 个文件全部登记 |
| 服务端类型检查未接入构建 | `289f4e6` | `tsconfig.json` 增加 `./tsconfig.server.json` 引用，`npm run build` 的 `tsc -b` 现在同时检查后端 |
| 深度链接指向窗口外视频时播放页报"未找到" | `4a12747` | 新增 `GET /api/videos/:videoId`（`library.ts`）与 `api.getVideo`；播放页按 id 解析记录 |

### 仍未动 ❌

字幕（第 6 轮）、音轨切换（`stream.ts:562` 仍写死 `-map 0:a:0?`）、Smart View、DNS rebinding（`access.ts:34` 仍是 `url.host === req.get('Host')`）、登出 UI、`/api/health`、播放页 `100dvh`、批量撤销。

### ✅ 纠正上一轮的一条误判

上一轮我写「`src/components/player/` 下 volume **0 命中**」——**这是检索写法造成的假象**（当时只扫了 `*.tsx`）。实际情况是：`use-playback-shortcuts.ts:66/70` **已有 ↑/↓ 音量键位**，`use-timeline-preview.ts:79` 的时间轴也预留了音量按钮的位置。真正缺的是**滑条 UI 与音量持久化**（播速的 localStorage 范式现成可抄），不是"完全没有音量"。上一轮把这项估成 0.5 人日仍然成立，但理由要改。

---

## 2. 本轮核心发现

### 2.1 🔴 硬件编码器运行期失败**没有回退到软编**（实测复现，P0）

README 承诺：「Auto 会探测 NVENC / QSV / AMF / Media Foundation 硬件编码器并优先使用（**不可用自动回退 libx264 软编**）」。

**实际只兑现了一半**：`resolveConvertEncoder`（`stream.ts:1206`）的回退发生在**探测期**——探测不通过的编码器根本不会被选中。但一旦选中，**运行期 ffmpeg 早退没有任何退路**：

```ts
// stream.ts:603 —— HLS 实时转码
proc.on('close', code => {
  releasePool()
  if (job.settled) return
  if (code === 0) settleHlsJob(job, true)
  else {
    const tail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')
    settleHlsJob(job, false, job.abortReason ?? `ffmpeg exited with code ${code}${tail ? `: ${tail}` : ''}`)
  }
})
```

`convert-cache` 的转码副本路径（`stream.ts:1491`）完全同构：`code !== 0` → 任务标记失败，**不重试软编**。

**实机复现（本机 AMD Radeon 780M，ffmpeg-static 6.1.1）**：

```
[h264_amf] encoder->Init() failed with error 5
[vost#0:0/h264_amf] Error while opening encoder - maybe incorrect parameters
[out#0/hls] Nothing was written into output file, because at least one of its
            streams received no packets.
frame= 0 fps=0.0 ...
```

同一素材、同一滤镜链，换 `libx264` 立刻成功产出 3 个分片（exit 0）。**即：选中的硬件编码器在运行时不可用，整个转码播放链路报废，用户只看到一句 ffmpeg 天书。**

### 2.2 🔴 探测样本恰好落在硬件编码器的最小尺寸边界上

`probeEncoders`（`stream.ts:1179`）用 `testsrc=size=256x256` 真实编码 3 帧来判断编码器可用——**设计是对的**（`-encoders` 列出来不代表能跑）。但这个样本尺寸与真实转码的尺寸没有关联，于是：

| 帧宽 | h264_amf | 说明 |
|---|---|---|
| 256 / 320 / 1920 | ✅ | ≥256，正常 |
| 128 / 192 | ❌ | **低于 AMF 最小宽度，`encoder->Init() failed with error 5`** |

探测用 256×256 → 恰好在边界上 → **探测通过**；真实片源若是低分辨率（宽 <256）→ **运行期失败**。而 `liveScaleCap`（`stream.ts:1262`）只做上限钳制、不做下限兜底：

```
scale=w='trunc(min(iw,1920)/2)*2':h=-2,scale=w=-2:h='trunc(min(ih,1920)/2)*2'
```

小尺寸源原样输出，小于编码器最小尺寸就崩。

**影响面要诚实说明**：主流片源（≥640 宽）不受最小宽度限制；真正的高风险是**所有运行期失败都没有退路**这件事本身——驱动异常、MF 编码器在某些输入上失败、pix_fmt 不兼容等，都会让「转码播放」这个核心卖点直接不可用，而不是降级。

### 2.3 🟠 配套测试依赖宿主显卡：CI 绿 ≠ 本地绿

`server/convert-cache.test.cjs:327` 的用例「live transcodes are capped: the third concurrent viewer gets 503 until a slot frees」用 `makeMpeg4Avi(dir, name, 120)` 造素材，尺寸固定 **128×72**（`testsrc=size=128x72`）——正好落在 AMF 的最小宽度之下。

实测结果：

| 运行环境 | `availableEncoders` | 结果 |
|---|---|---|
| 本机（AMD 780M） | `['h264_amf','h264_mf']` → 选 amf | ❌ 三个请求全 503（`not ok 47`） |
| GitHub CI（ubuntu-latest，无 GPU） | `[]` → libx264 | ✅ 通过 |

我单独跑该文件时还多挂了一个用例（`cache rebuild regenerates missing thumbnails and shots`），整文件单独跑 2 挂、随全套跑 1 挂——**说明这条用例对机器负载也敏感**。

**这条用例的意图是验证"并发上限只拒一个"，却意外变成了"测硬件编码器"**，于是它的通过与否取决于跑测试的机器有没有独显/核显编码器。

### 2.4 🟠 CI 没跑到新接进来的服务端类型检查

`289f4e6` 把服务端 typecheck 接进了 `npm run build`，但 `ci.yml` 的步骤只有：

```yaml
- run: npm ci
- run: npm test
```

**`npm run build` 从未在 CI 执行**，所以这次提交想解决的问题（服务端类型错误在 CI 被发现）在 CI 里依然发现不了。补一行 `- run: npm run build` 即可。

### 2.5 🟠 服务端分页改造的遗留：前端六处「窗口截断」

`13e8fed` 把筛选/搜索/排序整体下推到服务端，前端只持有**当前窗口**（默认 500 条一页）。但前端多处仍把 `videos` 当全库用：

| 位置 | 现象 | 用户感知 |
|---|---|---|
| `derive-view.ts:162` + `store/index.tsx:64` | 「随便看看」只在**已加载窗口**内洗牌，默认排序是 `lastModified DESC` | 8 千条库里，「随便看看」永远给的是**最新那 500 条**里的随机一条，滚到后面还会重新洗一次牌 |
| `collections-page.tsx:221` | 片单里窗口外的条目渲染成 "video no longer in the library" | **误导性文案**——视频好好在库里，只是没加载到 |
| `collections-page.tsx:103` | 「播放全部」用 `find(Boolean)` 取窗口内第一条 | 片单**顺序错乱**（跳过前面的条目）；全不在窗口时误报 "no playable videos" |
| `video-player.tsx:67-71` | `navList` = 窗口；深链视频 `navIndex = -1` | **上一个/下一个按钮失效**，侧栏播放列表显示的是无关的前 6 条 |
| `video-player.tsx:295` | 续播提示读 `videos.find(...)?.watch`，而不是已解析的 `video.watch` | 深链 / 新标签页打开的视频**永远从头播**——而 `GET /api/videos/:id` 其实已经返回了 `watch` 字段，**一行可修** |
| `history-page.tsx:113` | 「Top by watch time」按 `nameById.has` 预过滤 | 窗口外的视频被静默剔除，**观看时长排行与侧边栏的全库计数口径不一致** |
| `use-duplicates.ts:56` | 重复组成员不在窗口就被 filter 掉 | 重复结果视图**显示不全** |

其中 `video-player.tsx:295` 是 `4a12747` 的直接遗留：那条提交把记录取回来了，却只用于渲染，没有回填到 store 的派生逻辑里。

### 2.6 🟡 恢复只报告、不修复（延续第八轮）

`restoreDatabaseBackup` 会产出 `missingTiers`，但**不触发重建**；设置页的「重建缺失的缩略图与截图」仍需用户手点。粒度依然是"整库时间点"，单条元数据误改无法定点回滚。

---

## 3. 短板清单（按危害排序）

| # | 短板 | 等级 | 性质 | 轮次 |
|---|---|---|---|---|
| 1 | 硬件编码器运行期失败无软编回退 | 🔴 | 核心链路不可用 | 新（实测） |
| 2 | 编码器探测样本与真实转码尺寸脱节 | 🔴 | 探测失真 | 新 |
| 3 | 转码失败把 ffmpeg 原始报错抛给用户 | 🔴 | 可用性 | 新 |
| 4 | 无字幕，且转码主动剥离 `-sn` | 🔴 | 功能缺失 + 主动破坏 | 6 |
| 5 | 无音轨切换，`-map 0:a:0` 写死 | 🔴 | 能力上限 | 2 |
| 6 | 分页窗口截断（6 处静默丢失/误导） | 🔴 | 架构遗留 | 新 |
| 7 | DNS rebinding 守卫逻辑为空 | 🔴 | 安全洞 | 5 |
| 8 | 测试依赖宿主显卡；CI 未跑 build | 🟠 | 质量门失效 | 新 |
| 9 | 无音量滑条 UI 与持久化 | 🟠 | 体验断层 | 5 |
| 10 | Smart View 缺失 | 🟠 | 整理出口 | 6 |
| 11 | 恢复只报告不修复、无单条回滚 | 🟠 | 半闭环 | 2 |
| 12 | 批量操作无撤销 | 🟠 | 破坏力最大处无护栏 | 2 |
| 13 | 播放页 `h-screen` 未改 `100dvh` | 🟡 | iOS 布局跳变 | 2 |
| 14 | 无 `/api/health`、无登出 UI | 🟡 | 可观测性/入口 | 5 |

---

## 4. 推进建议

### 第一批：转码链路的可靠性（约 2 人日，最高优先级）

这是本轮唯一影响**核心卖点可用性**的问题，优先级高于所有新功能。

| 项 | 人日 | 做法 | 验收标准 |
|---|---|---|---|
| 运行期回退 | 1.0 | 在 HLS 与转码副本两条路径的 `proc.on('close')` 里：若 `code !== 0` 且使用的是硬件编码器，**用 libx264 参数重跑一次**，并把该 job 标记为"已降级软编"；重试仍失败才报错 | 强制指定 `h264_amf` 且用 128×72 素材转码：HLS 请求最终返回 200，转码副本产出可用 MP4，进度面板显示"已回退软编" |
| 探测样本对齐 | 0.3 | `probeEncoders` 的探测样本增加一个**小尺寸**（如 128×72）与一个**真实尺寸**，两者都通过才算可用 | 在无独显/核显最小宽度受限的机器上，探测不再误报 |
| 小源兜底 | 0.3 | `liveScaleCap` 增加下限：源长边 < 256 时直接用 libx264，不走硬件编码器 | 128×72 素材走软编路径成功 |
| 错误文案 | 0.4 | 面向用户的提示改成"硬件编码不可用，已尝试软件编码仍失败"这类可读文案，ffmpeg 原始 tail 放进折叠详情 | 用户不再看到 `ffmpeg exited with code 3736644286` |

### 第二批：把测试与 CI 变成真正的门（约 1 人日）

| 项 | 人日 | 做法 | 验收标准 |
|---|---|---|---|
| 修并发上限用例 | 0.5 | 该用例的意图是"并发上限拒一个"，与硬件编码器无关 → 在 fixture 里显式指定 `libx264`；另加一条独立用例"硬件编码器失败应回退软编"（用上面的回退实现做断言） | 在 AMD / Intel / NVIDIA 三种机器上该用例都稳定通过 |
| 修 CI | 0.3 | `ci.yml` 增加 `- run: npm run build`；`timeout-minutes` 保留 40 | 服务端类型错误能在 CI 被拦下 |
| 抗负载 | 0.2 | 把因机器负载而抖动的用例（本次额外挂掉的 `cache rebuild`）加入时间预算或降低对实时钟的依赖 | 单跑与整套跑结果一致 |

### 第三批：分页窗口的边界收口（约 2.5 人日）

统一思路：**凡是"按 id 取单条"的地方，改为按 id 取单条；凡是"需要一个有序集合"的地方（片单、剧集），由服务端给全集；凡是"统计"的地方，以服务端 census 为准。**

| 项 | 人日 | 做法 | 验收标准 |
|---|---|---|---|
| 续播状态 | 0.2 | `video-player.tsx:295` 改读已解析的 `video.watch` | 深链打开未看完的视频，弹出"继续上次播放" |
| 上一个/下一个 | 0.8 | 新增 `GET /api/videos/:id/siblings`（同筛选上下文内的前后条目）；播放页用它而不是窗口数组 | 深链视频的下一个按钮可用，且指向正确的下一条 |
| 片单/剧集上下文 | 0.8 | 新增 `GET /api/collections/:id/ordered-items`、`GET /api/series/:key/episodes`，返回完整有序摘要 | 片单"播放全部"顺序正确；条目不再显示"已不在库"；新标签页打开也能连播 |
| 随便看看 | 0.5 | 服务端支持 `shuffleSeed`（`ORDER BY RANDOM()` 或先采样 id 集合），并返回全库随机的一批 | 随便看看能给出任意年份的视频，而不是最新 500 条 |
| 排行与重复视图 | 0.2 | 观看排行、重复结果改用服务端聚合 | 排行条目数与侧边栏计数口径一致 |

### 第四批：播放能力补齐（约 3 天）

| 项 | 人日 | 做法 |
|---|---|---|
| 字幕 | 2.0 | 探测同目录 `.srt/.vtt/.ass` → 转 WebVTT → `/api/videos/:id/subtitles` → `<track>`；**同时删掉 `-sn`**，HLS 走 `-c:s webvtt` 旁路分片 |
| 音轨切换 | 1.0 | `ffprobe -show_streams` 取音轨列表 → `/api/videos/:id/tracks`；HLS 起始参数带 `audioIndex` → `-map 0:a:{n}` |

### 第五批：其余（约 3 天）

Host 白名单（0.5）、恢复收尾（1.0）、音量滑条与持久化（0.5）、Smart View（3.0，按需）、批量撤销（1.0）、`/api/health`（0.5）、`100dvh`（0.2）、登出 UI（0.5）、拆 `stream.ts`（1.0，四个上帝文件占后端 39%）。

---

## 5. 一句话总结

这一轮的收获不在于又发现了多少功能空白，而在于**两个被反复验证过的判断**：一是「浏览器解不了的格式 → 转码播放」是本项目的核心卖点，而它目前**在硬件编码器运行期失败时没有退路**，实测可复现 503——这比字幕、音轨这些"缺功能"更要紧，因为它意味着承诺的能力在部分机器上根本不可用；二是服务端分页改造是对的，但它把"全库在前端数组里"这个旧假设留在了六个地方，**随便看看、片单连播、上一个/下一个、观看排行**因此被悄悄截断。先修转码回退与测试门（3 人日），再收口分页边界（2.5 人日），然后才是字幕与音轨这类补功能。
