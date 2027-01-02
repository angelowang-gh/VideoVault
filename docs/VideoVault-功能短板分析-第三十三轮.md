# VideoVault 功能短板分析（第三十三轮）

分析时间：2026-12-26 23:00 前后（上一轮为 12-17 22:04）
基线：HEAD `c050c57`，工作区干净，master 与 Gitee（origin）/GitHub（github）双远端同步。距上轮基线 `dacbc6e` 共 17 个提交：12-17 晚间 4 个（跨盘/查重 realpath 修复、`.skip()` API 修复、CI 慢机容错、semver bump），12-26 当天 13 个（扫描负缓存、12 月月度 bump、依赖迁移台账与立项评估、六个大版本迁移批次、CI 最小权限、face-frame 启动清扫）。版本仍 0.3.3；`v0.3.3` 标签已从 `201dff8` 移至 `9738dc6`（12-17），GitHub Release（run #3 三作业绿）与 Gitee Release（12-18 建成，zip+sha256+发布说明）双端存在。

本轮方法：17 个提交逐个核对 diff 与提交说明 → 七套门禁在本机按顺序全量重跑（不采信迁移提交自带的"green"声明）→ 用 GitHub Actions 公开 API 交叉核对云端作业级结论 → 上轮遗留缺陷逐条回到代码按 HEAD 重核行号 → 新问题登记。另含一次带外实测：真实 `data/` 下的启动假死，定位、修复与验证全程留痕（第五节）。

## 一、本轮实测（本机 + 云端双口径）

本机（Windows，Node 22.23.2；CI 用 24）：

- `npm run typecheck`：通过。`npm run lint`：0 错 / 5 警，与上轮完全同一组（`people-page.tsx:296`、`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311/392`）。`npm run i18n:check`：86 使用键 / 112 定义键，通过。
- `npm run build`（Vite 8 / Rolldown）：通过，5.4s。构建 CSS 73.7 KB——Tailwind 3 时代为 47.9 KB，**+54%**（见三-批次 D）。`hls` 单 chunk 577 KB 警告与 pinyin `INEFFECTIVE_DYNAMIC_IMPORT` 警告依旧（老账）。
- `npm run test:unit`：退出码 0，132.9s，1 跳过。
- `npm run test:components`（Vitest 4 + v8 覆盖率门槛 79/73/80/82）：退出码 0。注意 `src/lib` 聚合覆盖率仅 37.89%（`offline.ts` 4.1%、`pwa-install.ts` 7.7%、`use-duplicates.ts` 36%），靠组件文件拉高整体——门挡得住整体下滑，挡不住 lib 单点下滑，属既有结构问题。
- `npm run test:integration`：**74 项 / 74 过 / 0 败**，440.6s，退出码 0。
- `npm run smoke`：PASS，下载到首播 5190ms。上轮同机为 1867ms（慢 2.8 倍，未触发任何断言；怀疑与大版本迁移后 Windows Defender 对新二进制重扫描有关，建议下次冷启动再测一次作对照）。
- `npm run test:e2e`：本机首次运行**失败，但非产品缺陷**——`ms-playwright` 浏览器二进制丢失（chromium/webkit 可执行文件不存在，74 用例全部 `browserType.launch: Executable doesn't exist` 秒失败，仅 2 条无浏览器用例通过）。修复方式 `npx playwright install chromium webkit`。云端证据见下。

云端（GitHub Actions 公开 API，作业级核实）：

- ci run #24（HEAD `c050c57`，22:10 推送）：test (ubuntu) / test (windows) / alerts / e2e **四作业全绿**——迁移后的 HEAD 在云端全量门禁（typecheck、lint、i18n、npm test、vite build、promtool 三件套、chromium+webkit+mobile+onboarding 的 e2e 与 smoke）上完整成立。
- ci run #18（`bb08332` 批次 F）与 #19（`89a6270` 批次 D）：windows 矩阵 `Run npm test` 红（ubuntu/e2e/alerts 均 绿）；根因是 `scan-paths-section.test.tsx:335` 断言 "about 1h 7|8m left" 两个精确分钟数，慢 runner 上真实时间在渲染前漂移越界；`dd9485f` 改为 6–15 分钟窗口后转绿。#14（`7e6712d` 纯文档提交）同样红过一次，同源噪声。
- release run #3（`9738dc6`）：verify / windows-package / docker 三作业全绿，GitHub Release v0.3.3（id 486655925）及附件真实存在。
- Gitee `releases/latest` 返回 200（tag_name=v0.3.3，zip + sha256 + RELEASE-NOTES 齐全）——上轮"任何用户点检查更新都得到 404"已闭环。

## 二、上轮问题清账

- **P0-1（`.skip()` API 误用打崩 integration）**：已修复。本轮全库 grep 无返回值上 `.skip()` 的写法，`convert-cache.test.cjs` 平台守卫已改 `{ skip: … }` 选项形式。
- **P0-2（CI 七次零绿、发版链路断在最后一公里）**：已闭环。CI 累计 27 次运行、HEAD 四作业绿；`release.yml` 首次完整走通；GitHub Release + Gitee Release 双端存在、附件可下；`update-check` 读的 Gitee 接口返回 200。上轮定义的"发版完成判据"（用户够得着的下载 + 更新检查返回）全部满足。
- **P2（data/face-frames 残留）**：已闭环——`c050c57` 增加启动清扫 `cleanupStaleFaceFrameDirs()`（只清 `^v_[a-z0-9]{1,16}$` 形态的孤儿目录，带独立子进程测试），并更正了上轮"残留常量"的误判（它是活工作目录，缺的是清扫，不是定义）。
- **文档漂移**：README"本仓库唯一的远端是 Gitee"一句已消失（本轮 grep 无此句）。
- **P1 五条功能缺陷**：**全部未动**（今天 13 个提交全部投在依赖迁移），见第四节。
- **仍开放的 P2/P3**：`.env.example` 仍缺 6 个 README 变量；`typecheck:e2e` 仍是孤儿脚本；`test:all` 仍不含 `release:check`；CI 放宽预算仍无登记册；`%TEMP%` 模板仓当前无残留但 `check-release.mjs` 仍缺退出清理钩子。

## 三、依赖大版本迁移专项评估（今天 13 个提交的主体）

六个批次一次到位，整体质量良好，逐项评估：

- **批次 A（esbuild 0.28 / Vite 8 / Vitest 4）**：先拿 esbuild 内联的 CJS VM 夹具（18 用例）验证再动构建链，顺序正确；`manualChunks` → `output.codeSplitting.groups` 的 Rolldown 改写正确；coverage-v8 留在 4.1.12（5.x 是 vitest 5 线的 peer）判断准确。
- **批次 B（React 19.3）**：仅 3 处类型适配（`error-boundary.test.tsx` 的 JSX 导入、`use-progress-reporter.ts` 的 `RefObject<…|null>`）；7 处 `forwardRef` 保留（React 19 仍支持）；1333 组件断言原样通过。`@testing-library/jest-dom` 留在 6.x 的理由（8.0.0 peerOptional vitest>=5）记录清楚。
- **批次 C（Express 5.3）**：**前置工作最规范的一批**——先在 Express 4 上补 4 参 JSON 错误中间件（28 个 `async (req` 处理器的自动转发有兜底，JSON 契约不破），`app.get('*')` 改成方法过滤的 `app.use` 避开 path-to-regexp v8 通配语法，确认全库无 `req.query` 赋值后才切换。`app.router ?? app._router` 的路由内省兼容也进了测试。
- **批次 D（Tailwind 4 CSS-first）**：`@import "tailwindcss"` + `@custom-variant dark` + 22 色 `@theme` + keyframes + `@utility container` 迁移完整，构建产物校验过主题色齐全。**代价：构建 CSS 47.9KB → 73.7KB（+54%）**——Tailwind 4 的生成策略变化，建议做一次 utilities 审计（对照旧 47.9KB 版本看增量来自哪里），并确认 gzip 后首屏差异。
- **批次 E-1（ESLint 10）**：17 个新规则错误逐个修而非禁规则（13× no-useless-assignment、4× preserve-caught-error 附 `{ cause }`）；TS 7 因 typescript-eslint peer `>=4.8.4 <6.1.0` 明确排除 7.1.2 而继续等待——判断正确，写进了台账。
- **批次 F（uuid 14 / chokidar 6 / concurrently 10 / lucide-react 1）**：uuid ESM-only 用"显式 external 列表 + esbuild 内联 + VM 夹具预挂 Web Crypto"解决；lucide-react 1 的 `aria-hidden="true"` 碰撞改了 7 处测试选择器；chokidar 6 收编了工作区里已存在的监听风暴修复（第五节）。

迁移成本记账（新发现）：

1. **P1（流程）三个中间提交 CI 红**（#14/#18/#19）。两批迁移的提交说明写着"Full local gates green"，但云端 windows 矩阵两度被证伪——根因是那条时间漂移断言，修复提交 `dd9485f` 与迁移提交分离。后果：master 历史留下红提交（bisect 会踩），且 10 个提交在 5 小时内连推、没有等过一轮 CI。修法：① 大版本批次之间等一轮 CI 绿再推下一批；② 或把修补 squash 进对应迁移提交再推；③ 至少在 `dependency-majors.md` 台账补记"#18/#19 红的原因与修复"，让台账与真实历史一致。
2. **P2（度量）覆盖率棘轮跨工具链重置**。Vitest 3+v8 → Vitest 4+Rolldown/oxc 改变了可插桩分母：上轮实测 89.73/89.06/80.17/89.73 → 门槛重定 79/73/80/82（functions 反而从 78 棘轮到 80）。`vitest.config.ts` 注释解释了原因，但 CHANGELOG 没有[Unreleased]段落记录这次重置——而"每次抬升记录在 CHANGELOG.md"正是该注释自称的棘轮记账机制，断了一环。
3. **P2（文档）CHANGELOG 无 [Unreleased]**。今天 6 个大版本迁移 + 1 个 P0 级启动修复（监听风暴）+ face-frame 清扫 + CI 权限收紧，CHANGELOG 头部仍停在 `[0.3.3] - 2026-12-13`。0.3.4 的发布说明要零起追记，`release-notes.mjs` 到时无段可读。
4. **P3（用户可见变更）**：lucide-react 1 在生产 DOM 上为图标加 `aria-hidden="true"`（测试选择器已经因此改了 7 处）——用户侧任何依赖图标内部结构/属性选择器的自定义样式会静默失效，0.3.4 notes 值得一句话。
5. **P3**：`vite.config.ts:26` 仍用 `__dirname`，每次构建警告 `configLoader: 'native'` 未来不兼容；改 `import.meta.dirname` 一行事。

## 四、P1（延续，五条全部未动，行号按 HEAD 重核）

1. **字幕 Hook 切换视频不清空在线搜索态**——`src/components/player/use-player-subtitles.ts:42-53` 的 effect 只清 `playbackTracks`；`onlineResults / onlineSearching / onlineError / onlineDownloading`（:121-125）不随 `videoId` 重置，`searchOnlineSubtitles`（:127）与 `downloadOnlineSubtitle`（:147）无取消/代际守卫。最坏路径不变：A 的迟到候选被下载进 B 的边车文件。
2. **History 成员切换无代际守卫**——`src/components/history-page.tsx:34-50`，`refreshStats`/`refreshHistory` 仍是裸 `.then(setX)`，旧成员慢响应可覆盖新成员数据。
3. **人脸模型安装直接覆盖正式权重、同步阻塞、不重置 sessions**——`server/core/face-engine.ts:346`（`extractEntryTo(..., true)` 直接覆盖）、`:395`（同步解压 263 MiB）、`:459-473`（sessions 仅线程数变化时置空，换权重不置空，Windows 上覆盖被占用文件可能直接失败）。
4. **请求日志与审计日志明文 token**——`server/app.ts:128/:134` 与 `server/index.ts:72` 打印全量 `req.originalUrl`；`server/routes/stream/hls-playlist.ts:278-284`、`src/components/player/use-chromecast.ts:185` 仍把 cast token 拼进查询串。全库仍无 redact/sanitize。
5. **跨盘移动崩溃恢复窗口**——`server/routes/library/library-reconcile.ts:87-119`：`moved` 仍只按"to 在、from 不在"判定（无尺寸/哈希校验），`moved.length === 0` 时仍直接 `clearBatchMove` 丢 journal，目标盘半截文件无人清。

修法沿用上轮方案：代际 ref / AbortController、`.staging` 原子换入 + sessions 置空、日志层统一 `token=***`、journal 记源尺寸恢复时校验完整性，各配回归测试。

## 五、P0（新，已修复入库）：启动监听风暴——真实数据目录下后端 6-8 秒后主线程淹没

- **现象**：以真实 `data/` 启动后端，6–8 秒后 HTTP 完全无响应（`/api/health` 25s 超时、`GET /` 20s 超时），进程单核满转、无新日志、无 ffmpeg 子进程；对照实验（干净临时数据目录）全程 20ms 响应——排除 Node 版本与代码路径问题，锁定持久化状态。
- **定位**：CDP `Debugger.pause` 连续 6 次采样，栈顶全部停在 `chokidar handler.js: createFsWatchInstance → setFsWatchListener → _watchWithNodeFs → _handleFile → _addToNodeFs`；每次解除暂停约前进 50–60 个文件，被处理的路径按序推进（`G0188062.JPG → G0188114.JPG → G0188178.JPG → …`）——不是死循环，是**对海量文件逐个创建原生 `fs.watch` 句柄的注册风暴**。
- **根因**：本机 4 个扫描目录共 **28,207 个文件**，其中 `.jpg` 约 **24,966 个**（GoPro/手机相册的边车照片），视频只有 1,147 个。`scan-watch.ts` 给 chokidar 传了 `persistent: false`——chokidar 5/6 在非持久模式跳过 per-path 句柄复用，**每个非忽略文件单独建一个 `fs.watch`**；`ignored` 又只挡下载临时扩展名，2.5 万张照片全部通过。启动即对照片逐个建句柄，事件循环被分钟级淹没，期间健康检查、页面请求全部饿死。库的规模决定症状：小库无感，照片边车多的库必现。
- **修复**（随 `bb08332` 入库）：新增 `isIgnoredLibraryWatchPath`——目录恒放行（含无 stats 的探测路径，避免带点目录名被误判）；文件只监听 `VIDEO_EXTENSIONS`；`persistent: true` 恢复句柄共享与错误监听（测试不受影响：`productionListening` 只在真实服务置位；关闭钩子 `closeLibraryWatchers()` 原本就在）。侧挂字幕不受影响（`scanSidecars()` 请求时实时 `readdirSync`）。
- **验证**：修复后真实数据目录 `/api/health` 200 in 0.21s（status=ok、db 可写、ffmpeg ok、4 扫描路径全在线），空闲 CPU≈0；独立对照（临时数据目录）行为一致。
- **发版含义**：`v0.3.3` 构建于 `9738dc6`，**不含此修复**——0.3.3 用户若扫描目录里有大量照片边车，升级 0.3.4 前会持续踩这个启动假死。这是把 0.3.4 排上日程的最硬理由。

## 六、P2/P3 与遗留清单

- CHANGELOG 无 [Unreleased]（三-3）；覆盖率重置未入 CHANGELOG（三-2）；CI 中间红未进台账（三-1）。
- `.env.example` 仍缺 README 已列的 6 个变量（`VIDEOVAULT_BACKUP_KEEP / BACKUP_ENCRYPT / BACKUP_PASSPHRASE / BACKUP_HOOK / BACKUP_HOOK_TIMEOUT_MS / VIDEOVAULT_MODEL_URL`）。
- `check-release` 1 红（`v0.3.3`→`9738dc6`、HEAD `c050c57`）是发布后的正常态，解法是走 0.3.4 发版，**不要挪标签**（标签已在双端发布，挪动会破坏既有 Release 与 sha256）。
- `typecheck:e2e` 孤儿脚本；`test:all` 不含 `release:check`；CI 放宽预算（duplicates 30s、`test.slow()` 等）无登记册；`check-release.mjs` 模板仓无退出清理。
- 体积老账：hls 单 chunk 577 KB；pinyin 动态导入被静态引用抵消（`INEFFECTIVE_DYNAMIC_IMPORT`）；Tailwind 4 后 CSS +54%。
- `store/index.tsx` 1161 行（上轮 1248）。
- 本机环境项（非仓库缺陷，记录备查）：`ms-playwright` 浏览器二进制丢失，`npx playwright install chromium webkit` 可修；本机另有他项目（`D:\TFS\综合管理信息系统Core\网站群管理系统-Git\Zny.Web.OACProject\frontend`）的 Vite dev server 自 19:29 起占用**通配** 5173 端口，VideoVault 的 dev server 只能绑定 `::1`（IPv6 本地）与之共存——`localhost:5173` 目前按地址特异性落到 VideoVault，但 `127.0.0.1:5173` 会拒绝连接、双服务同端口长期共存极易踩坑；建议 VideoVault dev 固定改用 5174（或先停他项目）再开发。
- 上轮记录、本轮未复核零改动：meta-delta 零测试与 8 个零覆盖端点；移动端/锁屏真机验收；i18n Beta 边界（86/112 键）；服务端路径键统一 `realpath` 归一化（目前只在测试夹具侧）；重映射 `blocked` 的 E2E；Prometheus 真机触发（promtool 规则测试已绿，仍不等于真实 Alertmanager 路由）。

## 七、建议顺序

1. **补 CHANGELOG [Unreleased]（半小时，立即做）**：六个迁移批次各 2-3 行 + 监听风暴修复 + face-frame 清扫 + 覆盖率重置说明 + lucide DOM 变更提示。这是 0.3.4 的一切前提。
2. **0.3.4 发版（半天）**：bump 版本 → CHANGELOG 定稿 → 本机 `test:all`（本机 e2e 需先补装浏览器）→ tag → 推 GitHub 触发 `release.yml`（三作业已验证可绿）→ Gitee 手动建 Release → 实点「检查更新」返回 0.3.4。**监听风暴修复随此版本到达用户，是该版本最重要的用户价值；照片库用户当前每次启动都在踩。**
3. **迁移流程约定（10 分钟）**：大版本批次间等一轮 CI 绿再推；红过的批次在 `dependency-majors.md` 补记。今天 5 小时 10 提交连推、两红的节奏不应常态化。
4. **五条 P1 功能缺陷开工（各半天）**：字幕 Hook + History 代际守卫同批做（同构问题）；人脸模型原子换入；日志脱敏；跨盘 journal 完整性校验。方案与行号见第四节。
5. **小件清理（1 小时）**：`.env.example` 6 变量；`vite.config.ts` 改 `import.meta.dirname`；CI 预算登记册（`docs/ci-budgets.md`）；`typecheck:e2e` 接入某条门禁或删除；`check-release.mjs` 补退出清理。
6. **体积与视觉（半天，可延后）**：Tailwind 4 CSS 增量审计；hls 分包；pinyin 动态导入归一；`src/lib` 聚合覆盖率（37.89%）里 `offline.ts`/`pwa-install.ts` 等单点补测，防整体门槛掩盖单点滑坡。

## 八、约定修订

- **迁移提交的"本地门禁绿"必须带"云端未验证"限定**：本地 819/1333/74 全绿在 2 核 windows runner 上仍两度翻车（#18/#19）。连续多批迁移要么逐批等 CI，要么把后续修补提交明确标注"是对哪一批的修补"，并回写迁移台账。
- **覆盖率棘轮跨工具链重置要进 CHANGELOG**：vitest.config 的注释只解释了"为什么降"，CHANGELOG 才是棘轮历史。不记这一笔，"每次抬升记录在 CHANGELOG.md"的机制出现断档，下一个人无法回答"89→79 是丢失还是换尺"。
- （承接上轮）"测试文件加载失败比断言失败更危险"——本轮 e2e 本机首跑的"2 passed / 4 skipped"再次同型：**环境缺依赖（浏览器二进制丢失）在汇总里长得像大规模失败，先看第一条错误的 Error 行再下结论**。
