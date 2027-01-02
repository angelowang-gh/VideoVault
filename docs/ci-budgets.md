# CI 放宽预算登记册

> 2026-12-27 建档（第三十三轮评审第六节）。测试里每一处比工具默认值
> 宽的预算、容差和跳过，在这里各有一行：位置、现值、它替换掉的默认值、
> 理由、出处提交，以及收紧之前要先有什么。守卫是
> `scripts/ci-budgets.test.cjs`：套件里出现下列任一形态而本表没点名那个
> 文件，`npm run test:unit` 就红。
>
> 标记含义：
>
> - **设计**——被测能力本身只在该平台或引擎上有，会一直留着，不是债。
> - **🔴 债**——本机绿、runner 红，用 skip 绕过去的，根因没查清。
> - 无标记——runner 慢：预算是为 2 核 VM 留的余量，本机远用不到。

## 套件级默认值

| 套件 | 现值 | 工具默认 | 说明 |
|---|---|---|---|
| 服务端单元 `test:unit` | 单测 120 s，并发 4 | 无限，核数−1 | 两项都比默认**更紧**，是单条放宽的对照基线 |
| 服务端集成 `test:integration` | 单测 300 s，并发 1 | 无限，核数−1 | 同上 |
| 组件 `test:components` | 5 s | 5 s（Vitest 默认） | 未改 |
| 浏览器 `test:e2e` | 见下表 | | |

`playwright.config.ts` 的套件级设置：

| 位置 | 现值 | Playwright 默认 | 理由 | 出处 |
|---|---|---|---|---|
| `:24` | `retries: process.env.CI ? 1 : 0` | 0 | 配置未注明理由 | `46d59cc`（2026-11-22） |
| `:25` | `timeout: 90_000` | 30 s | 配置未注明理由 | `46d59cc` |
| `:26` | `expect: { timeout: 20_000 }` | 5 s | 配置未注明理由 | `46d59cc` |
| `:44`、`:53` | 两个 webServer 各 `timeout: 180_000` | 60 s | `scripts/e2e-server.mjs` 启动前要备好一次性数据目录与样例片段 | `b4d66a4`（2026-11-22） |
| `:23` | `workers: 1` | 核数÷2 | **不是放宽**，但直接乘在墙钟时间上：各 spec 共享同一个已播种的库，回收站 spec 还要搬真文件，两个并发就是当初的 flaky 来源（配置注释原文） | `46d59cc` |

收紧条件：拿一轮 CI 的 html 报告（`playwright-report/`）看各用例的实际耗时分布，
再决定 `expect` 能不能回到 10 s、`timeout` 能不能回到 60 s。`retries: 1`
留在 CI 上——它掩盖的是偶发，而偶发正是下面 🔴 债要追的东西，收紧前先把债清掉。

## E2E 单条用例

| 位置 | 放宽 | 实际预算 | 理由 | 出处 | 收紧条件 |
|---|---|---|---|---|---|
| `e2e/share-page.spec.ts:8` | `test.slow()` | 270 s | 分享页要等真实媒体流起来；runner 上 webkit 连这个预算也过不了，于是有了下面那条 skip | `dacbc6e`（2026-12-17） | 先清掉同文件 `:13` 的债，再看 runner 上分享页的真实耗时 |
| `e2e/hls-playback.spec.ts:164` | `test.slow()` | 270 s | 失败清单回退要等真实 HLS 请求失败 | `f9c60f7`（2026-12-17） | 同上，先清 `:169` 的债 |

## E2E 断言超时

Playwright 的 `expect` 默认 5 s；下表每一处都显式写了自己的超时。出处一栏是
blame 到的那一行的提交：这些数字都是跟着各自的 spec 一起进来的，没有哪一个
单独立过项。收紧条件同套件级：先有 runner 上的耗时分布。

| 超时 | 位置 | 等的是什么 | 出处 |
|---|---|---|---|
| 60 s | `e2e/helpers.ts:45` | 播种库出现在 `/api/videos`（`the seeded library never appeared`） | `46d59cc`（2026-11-22） |
| 60 s | `e2e/hls-playback.spec.ts:25` | HLS 流的 `currentTime` 前进（`the HLS stream never advanced`） | `fc552b0`（2026-12-02） |
| 60 s | `e2e/duplicates.spec.ts:20`、`:29`、`:31`、`:76` | 查重扫描出组 / 合并结果 | `fc552b0` |
| 60 s | `e2e/trash.spec.ts:27`、`:38`、`:42` | 回收记录写入、还原、库内重新出现。注释原文：shell 移完文件才写记录，负载下的机器超过默认轮询窗口 | `980c1dd`（2026-12-03） |
| 60 s | `e2e/cleanup.spec.ts:54` | 回收提示出现 | `fc552b0` |
| 60 s | `e2e/backup.spec.ts:23` | 备份校验完成（`quick_check ok`） | `60e79be`（2026-11-22） |
| 60 s | `e2e/library.spec.ts:48`、`e2e/offline-replay.spec.ts:25` | 离线副本保存完成 | `46d59cc`、`60e79be` |
| 30 s | `e2e/backup.spec.ts:20` | Verify 按钮可用 | `60e79be` |
| 30 s | `e2e/hls-playback.spec.ts:112`、`:121`、`:128`、`:147`、`:181` | 音轨按钮、清晰度播放列表、视频分片数、字幕菜单、画质按钮 | `dacce85`（2026-11-24）、`b57bcf8`（2026-11-26）、`fc552b0` |

## 按浏览器 / 平台跳过

| 位置 | 跳过谁 | 性质 | 出处 |
|---|---|---|---|
| `e2e/hls-playback.spec.ts:41` | 非 Chromium，整组 | **设计**：hls.js + MSE 只在 Chromium 上跑 | `dacce85`（2026-11-24） |
| `e2e/library.spec.ts:40`、`e2e/offline-replay.spec.ts:15` | 非 Chromium | **设计**：应用内离线副本只在 Chromium 提供 | `62b63bc` |
| `e2e/share-page.spec.ts:13` | **仅 CI** 的 webkit | **🔴 债**：runner 上的 headless windows webkit 等不到分享流的 `page.goto` settle（媒体加载把 load 事件拖过 slow 预算）；本机 webkit 稳绿。带密码的分享页仍保留 webkit 覆盖 | `f9c60f7` |
| `e2e/hls-playback.spec.ts:169` | **仅 CI** 的 webkit | **🔴 债**：同一 runner 上这个失败模拟永远不出现可播放元素，270 s 也挂；本机 webkit 稳绿 | `f9c60f7` |
| `server/video-files.test.cjs:224`、`:270`、`:285`、`:297`、`:312`，`server/duplicates-resolve.test.cjs:180` | 非 Windows | **设计**：PowerShell 回收站与 `$I`/`$R` 记录 | `954e0e9`（2026-12-17） |
| `server/browse-dir.test.cjs:93` | 非 Windows | **设计**：盘符枚举是 Windows 概念，linux 的根是挂载点，另有覆盖 | `954e0e9` |
| `server/integration/convert-cache.test.cjs:455` | 非 Windows | **🔴 债**：linux 的 ffmpeg 构建跑不完这两个真转码（probe 输出为空），由 windows runner 验证；linux 侧待查 | `74dc88d`（2026-12-17） |
| `server/integration/convert-cache.test.cjs:509` | 非 Windows | **🔴 债**：同上（10-bit HEVC → 8-bit 片段） | `f9c60f7` |

两条 webkit 债的共性：都只在 `process.env.CI` 为真时跳过，所以本机永远看不到
问题。要收紧，先在 runner 上取证——配置里 `trace: 'retain-on-failure'` 已开，
临时把 skip 摘掉跑一轮就能拿到 trace。两条 linux ffmpeg 债的后果不同：那两个
用例在 ubuntu 矩阵里从未执行过，linux 上的真转码（MP3 直拷、10-bit HEVC 降
8-bit）因此没有任何 CI 覆盖，只有 windows runner 在验。

## 服务端单条预算

| 位置 | 放宽 | 实际 | 理由 | 出处 | 收紧条件 |
|---|---|---|---|---|---|
| `server/duplicates.test.cjs:34` | `until()` 助手的默认超时 | 30 s（原 5 s） | 首轮 CI 上 2 核 windows runner 的查重引擎真实 IO 管线超过 5 s 期限，而工作本身稍后正确完成（注释原文） | `954e0e9`（2026-12-17） | 查重引擎提速后按 runner 实测回调；同一助手在 `server/graceful-shutdown.test.cjs:150` 仍是 5 s，是未放宽的对照 |
| `server/search-fts.test.cjs:219` | 单测超时 | 180 s（套件 120 s） | 两万条视频建索引且不占请求路径——样本量就是这条用例的意义，预算跟着它走 | `3cec286`（2026-11-24） | 先量本机与 runner 上这条用例的实际耗时，再定预算 |
| `server/integration/shots.test.cjs:455` | 单测超时 | 900 s（套件 300 s） | 约 150 次真实 FFmpeg spawn 过 4 槽池，Windows 桌面在有后台负载时每次要几秒，同一提交实测 4 到 7 分钟以上；原 360 s 落在这个区间内，超时的清理会关掉进程内服务端，把 ECONNREFUSED 级联到后面每条子测试（注释原文） | `48975fd`（2026-10-31） | 要收紧先消除级联：拆成各自独立超时的用例后，一条超时才不会拖垮后面的 |

## 组件（Vitest）

`vitest.config.ts` 未设 `testTimeout`（套件默认 5 s，未改）。入册的有一条套件级放宽和一条容差：

| 位置 | 放宽 | 实际 | 理由 | 出处 | 收紧条件 |
|---|---|---|---|---|---|
| `src/App.test.tsx:16` | `configure({ asyncUtilTimeout: 6000 })`（testing-library 默认 1 s） | 6 s | App shell 用例驱动真实 store 与布局，渲染与覆盖率采集并行：断言在页面还在画的时候以 "Unable to find…" 失败，串行跑是绿的（注释原文）。3 s 盖住了大多数轮次，最满的并行覆盖率轮次里仍偶发（一轮 16 次里 4 次、下一轮 0 次），于是到 6 s | `2494b76`（2026-12-31） | 拿到一轮覆盖率组件套件的逐用例耗时后，按实测回调；方向仍是让渲染与采集不再抢同一事件循环，而不是继续加预算 |

唯一入册的容差：

| 位置 | 容差 | 实际 | 出处 |
|---|---|---|---|
| `src/components/settings/scan-paths-section.test.tsx:341` | 扫描耗时估算的分钟窗口 | 6–15 分钟 | `dd9485f`（2026-12-26） |

夹具是"一秒扫完 1 个目录、还剩 3999 个"，估得约 67 分钟、印成 `1h 7m`。原断言
写死 `about 1h (7|8)m left` 两个精确分钟数，慢 runner 上真实时间在渲染前漂移
越界，ci run #14 / #18 / #19 的 windows 矩阵因此三连红（见
`docs/dependency-majors.md` 的「CI 记录」）。现在的 6–15 分钟窗口容许渲染前最多
漂移约 8 分钟。要收回窄窗口，方向是在测试里冻结系统时间——组件在
`scan-paths-section.tsx:400` 直接读 `Date.now()`，把"现在"钉住后估算就不随
runner 快慢变了，不需要改产品代码。

## 工作流上限

这几项都远低于 GitHub 默认的 6 小时，是整条阶梯的天花板而不是放宽；
列在这里是为了让"套件默认 → 单条放宽 → 作业上限"一级不缺。

| 工作流 | 作业 | `timeout-minutes` |
|---|---|---|
| `.github/workflows/ci.yml` | `test`（ubuntu + windows 矩阵） | 40 |
| | `alerts` | 10 |
| | `e2e`（windows-latest） | 40 |
| `.github/workflows/release.yml` | `verify` | 60 |
| | `windows-package` | 40 |
| | `docker` | 40 |

## 规则

1. **新增或改动任何一行所列形态，同一个提交里改这张表**——守卫只认
   "文件被点名"，数值、理由和收紧条件靠人写。
2. **本机绿、runner 红，不许只加超时或 skip 就完事**：要么当场查到根因，
   要么标成 🔴 债入册并写明 runner 上的症状。
3. **清 🔴 债的顺序**：先取证（trace、日志、一次不跳过的 CI 运行），再决定
   是修产品、修夹具还是把预算定在实测值上；在没有证据前不要再放宽。
4. **收紧无标记的行之前，先看耗时分布**：Playwright 的 html 报告和
   node:test 的耗时都在每次 CI 里，不看数据就收预算只是把 flaky 换个地方。
