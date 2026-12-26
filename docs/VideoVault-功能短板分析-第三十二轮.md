# VideoVault 功能短板分析（第三十二轮）

分析时间：2026-12-17 22:00 前后
基线：HEAD `dacbc6e`，工作区除两个未跟踪的 CI 观察脚本外干净。距第三十一轮文档所依据的 `e83ff17` 共 3 个提交（`b24fdf1` 修 check-release 测试夹具、`954e0e9` 首次 CI 引入平台守卫与慢机容错、`dacbc6e` 第二轮慢机容错），该文档本身随 `b24fdf1` 入库。版本仍 0.3.3，`v0.3.3` 标签仍指向 `201dff8`。

本轮方法：先核对三个提交的修复质量（diff 逐行读），再把七套门禁在本机按顺序全跑一遍，然后用 GitHub Actions 的公开运行记录核对「写在 workflow 里的门禁到底跑出了什么」，最后复查上轮遗留缺陷在代码中的行号是否仍有效。

## 一、本轮实测

- `npm run typecheck`：通过，退出码 0。
- `npm run lint`：0 错 / 5 警告，与上轮完全同一组（`people-page.tsx:296`、`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311` 与 `392`）；这 5 条也作为 annotation 出现在 GitHub 的 CI 页面上。
- `npm run i18n:check`：通过，86 个使用中的键 / 112 个已定义键，en+zh 与占位符齐全。
- `npm run test:unit`：**817 项 / 816 过 / 0 败 / 0 cancelled / 1 跳过，退出码 0**，107.9s。第三十一轮那条 P1（`check-release.test.cjs` 整文件撞 120s 上限）确认修复：`b24fdf1` 把 40 个用例共用一份模板仓、`git` 改 `shell: false`，实测在 4 并发下不再越界。
- `npm run test:components`：76 文件 / 1333 用例全过，覆盖率 89.73 / 89.06 / 80.17 / 89.73，退出码 0。
- `npm run build`：通过，8.79s（hls.js 595 kB 单 chunk 警告仍在，既有现象）。
- `npm run test:e2e`：**68 过 / 6 跳 / 0 败，3.7 分钟，退出码 0**。
- `npm run smoke`：PASS，下载到首播 1867ms。
- **`npm run test:integration`：62 项 / 61 过 / 1 文件级失败，退出码 1**，见第二节。
- `node scripts/check-release.mjs --skip-package --skip-audit`：退出码 1，1 个问题——`tag v0.3.3 points at 201dff8fcea7 but HEAD is dacbc6e4b943 — move the tag or bump the version`。第三十一轮建议第 2 条（bump 0.3.4 或挪标签）未执行。

七套门禁里六套本地全绿，唯一红来自最后一个提交。这与云端记录形成强烈反差，见第三节。

## 二、P0（新）：`dacbc6e` 用了一个不存在的 API，把集成套件整文件打崩

`npm run test:integration` 的日志开头就是崩溃栈，不是断言失败：

- `TypeError: test(...).skip is not a function`，位置 `server/integration/convert-cache.test.cjs:507`，整文件 `exitCode 7`、643ms 即结束，文件里 13 条用例一条都没执行；`:549` 是同一写法的第二处。
- 写法来自 `dacbc6e`：把 `test('...', async () => {...})` 改成 `test('...', async () => {...}).skip(process.platform !== 'win32', '理由')`。但 `node:test` 的 `test()` 返回的是 Promise，官方文档的跳过方式只有三种：`test.skip(...)` 静态简写、`{ skip: 条件 && '理由' }` 选项、或在回调里用 `t.skip()`；**返回值上没有 `.skip()`**。本机 Node 22.23.4 实测 `typeof test(()=>{}).skip === 'undefined'`，Node 当前版文档同样无此 API。
- 项目里其余平台跳过全都用 `test('...', { skip: ... }, fn)` 形式（`browse-dir.test.cjs`、`video-files.test.cjs`、`duplicates-resolve.test.cjs`），只有这两处走偏了。CI 用 Node 24，同样不支持该写法，所以这不是 Node 版本差异，是纯粹的 API 误用。
- 后果被 `npm test` 放大：CI 的 `test` 作业（ubuntu + windows 两个矩阵）和 `release.yml` 的 `verify` 作业都跑 `npm test`，而 `npm test` 包含 `test:integration`；只要这个文件加载不了，这些作业必然红。云端 run #6 的两个 `test` 作业都在 `Run npm test` 这一步失败，与此一致。
- 讽刺的一点：`dacbc6e` 的提交说明写「windows runners verify them」，但文件在加载阶段就炸，与运行在哪台机器无关——被跳过的两条 linux 用例连同其余 11 条 windows 用例一起消失了。这正是「定向绿/推断绿不能外推成全量绿」的又一个实例，只不过这次连测试都没跑起来。

修法（十分钟即可闭环）：把两处改回 `test('...', { skip: process.platform !== 'win32' && 'the linux ffmpeg build ...' }, async () => {...})`，与仓库其余平台守卫同形；然后**先在本机跑一次 `npm test`**（约 5 分钟）再推送，而不是再花 20 分钟等一轮 CI。可顺手加一条「push 前必须跑过 `npm test` 或至少 `npm run test:integration`」的本地清单项，成本远低于一次云端往返。

## 三、P0（延续，形态变了）：CI 真的跑起来了，但七次运行零绿；发版链路仍断在最后一公里

第三十一轮建议第 1 条把本地单测门禁修好了，但云端状态如下（公开 API 实查）：

- 仓库 `angelowang-gh/VideoVault` 为 public，共 7 次 workflow 运行：6 次 `ci`、1 次 `release`。**已完成的 6 次全部 failure，0 success**；第 7 次（run #6，`dacbc6e`）在我核对时 `test (windows-latest)` 与 `test (ubuntu-latest)` 均已 failure，`alerts` success，`e2e` 仍在跑。
- 唯一稳定绿的是 `alerts` 作业：`promtool check config / check rules / test rules` 在 ubuntu runner 上按固定版本与校验和跑通，六次全绿。这条「告警规则只有语法、没有真机验证」的欠账算是在 CI 口径下兑现了（仍不等于真实 Prometheus 触发）。
- 失败点高度集中：`test` 作业的两个矩阵几乎每次都在第 8 步 `Run npm test` 失败；`e2e` 作业在 run #4、#5 的 `Run npm run test:e2e` 失败；唯一次 `release` 运行（#1，`201dff8` 的标签触发）在 `verify` 的第 8 步 `npm test` 失败，`windows-package` 与 `docker` 直接 skipped。
- 每轮 CI 墙钟 18.3～20.8 分钟，六次合计约 104 分钟 runner 时间，没有产出过一次绿。这是当下最贵的反馈环：一个纯测试写法错误，要走近 20 分钟才被云端告知，而且本地本来 2 分钟就能发现。
- 更要紧的是发版最后一公里**仍然没走完**：`https://gitee.com/api/v5/repos/angelowang/VideoVault/releases/latest` 今天仍返回 `404 Not Found`，`releases` 列表为空；GitHub 侧 `releases` 也是 0 条。`server/core/update-check.ts` 的 `UPDATE_API` 正是这个 Gitee 接口，所以**任何已安装用户点「检查更新」得到的都是「无法检查」**，而不是「已是最新」或「有新版本」；`release.yml` 从未走到出包那一步，GitHub Release / ghcr 镜像都不存在。本机 `release/VideoVault-v0.3.3-win-x64.zip`（98,939,453 字节）及 `.sha256`、64 KB 发布说明都齐，只是没有送到任何一台用户够得着的服务器上。
- 换句话说：第三十一轮说「发版欠账清零」指的是标签与本地产物三端一致，这在 git 层成立；但**从用户视角看，0.3.3 至今没有可下载、可被更新检查发现的 Release**。这两件事此前被混为一谈，本轮把它拆开记。

修法按依赖顺序：先修第二节的测试写法让本地 `npm test` 全绿 → 在 `master` 上拿到一次真正的 CI 全绿 → bump 到 0.3.4（或把 `v0.3.3` 标签移到 HEAD，让 `check-release` 一致）→ 只推这一个 `v*` 标签到 GitHub，让 `release.yml` 的 `verify → windows-package → docker` 跑完 → 用产出的 zip + 对应的 `.sha256` 在 Gitee 建 Release（清单第 3 步），再实点一次「检查更新」验证接口返回 0.3.4/0.3.3 而不是 404。**验证「发版完成」的判据应该是 `curl .../releases/latest` 有 tag_name 且附件可下，而不是 `git tag -l` 里有这个标签。**

## 四、P1：为了把 CI 跑绿而放宽门禁，代价需要记账

最近两个提交都是对「首次 CI 引入」的反应，动机正当，但有一部分是把预算调大而不是把问题修掉，需要明确记下代价，避免日后把它当成已修：

- 合理的环境守卫：Windows 回收站用例（PowerShell 脚本、`$I/$R` 记录、盘符枚举）在 ubuntu 上用 `{ skip: 非 win32 && 理由 }` 跳过；`convert-cache` 的并发上限用例改为先轮询 `hls-status` 等到 `running === true` 再断言 503，修的是真实启动竞态，属于测试质量提升。
- **超时口径被整体放宽**：`duplicates.test.cjs` 的 `until()` 默认 5s→30s、HTTP 请求超时 5s→30s，`duplicates-resolve.test.cjs` 的组轮询 50×100ms→300×100ms；`e2e/hls-playback.spec.ts` 的「stream failures」组和 `e2e/share-page.spec.ts` 的分享页用例加 `test.slow()`（三倍预算）。理由是 GitHub windows runner 是 2 核 VM，方向可以接受，但副作用是：**这些套件今后不再能发现 5～30s 区间的性能回归**，而项目的开发约定里明确写了「OS 性能按最差机器验收」。建议把这些放宽集中登记（例如一个 `docs/ci-budgets.md` 或注释块），并补一组冷/热口径的耗时基线，将来机器变快时把预算收回来。
- **真实的覆盖缺口**：`convert-cache.test.cjs` 两条真 FFmpeg 输出用例（MP3 音轨 bit-exact、10-bit HEVC→8-bit H.264）在 linux 上直接跳过，理由是「linux ffmpeg build fails these real transcodes」。于是 ubuntu 矩阵的 `npm test` 永远不覆盖这两条链路；加上 8.3 短路径归一化（`fs.realpathSync.native`）说明查重引擎以路径字符串为键，短/长路径分叉会让独立进程只看见 7 个种子视频中的 2 个——这是**产品代码的真实鲁棒性缺陷**，测试里加了归一化只是绕开了它。建议单独记一条：服务端涉及路径键的地方统一 `realpath` 归一化，不要靠测试夹具替用户环境兜底。
- 一个小的卫生问题：`b24fdf1` 的模板仓 `videovault-release-check-template-<pid>` 每进程建一次，只在建时 `rmSync` 旧的同名目录，进程退出时没有清理；`%TEMP%` 下已经堆了 3 个残留目录。补 `process.on('exit')` 清理或用 `t.after` 挂到首个用例即可。

## 五、P1：功能性缺陷（本轮逐条回到代码里核对，全部未动）

- **字幕 Hook 切换视频不清空在线搜索态**——`src/components/player/use-player-subtitles.ts:43-53` 的第一个 effect 只把 `playbackTracks` 置空；`onlineResults / onlineSearching / onlineError / onlineDownloading`（`:121-125`）不随 `videoId` 重置，`searchOnlineSubtitles`（`:127`）与 `downloadOnlineSubtitle`（`:147`）也没有取消或代际守卫。最坏路径：在 A 上发起在线搜索、切到 B、A 的迟到响应落盘后菜单里显示的是 A 的候选，点下载时 `api.downloadOnlineSubtitle(videoId=B, candidate.fileId=A)` 会把 A 的字幕写成 B 的边车文件——内容错配且污染媒体库。`use-player-subtitles.test.tsx` 只有 6 条用例，没有一条测切片。修法：在 `videoId` 的 effect 里一并清空四个状态，用 `useRef` 记请求代际（或 `AbortController`），`downloadOnlineSubtitle` 捕获发起时的 `videoId` 并在落地前比对当前 `videoId`，再补两条「切视频时迟到响应被丢弃 / 候选列表被清空」的组件测试。
- **History 成员切换无代际守卫**——`src/components/history-page.tsx:35-50`：`refreshStats()` 与 `refreshHistory()` 都是裸 `api....then(setX)`，`useEffect` 虽带 `memberRevision` 会重发，但不取消旧请求；旧成员较慢的响应可以覆盖新成员的统计与历史，`handleClear` 用的 `entries.length` 也可能来自上一成员。修法与字幕 Hook 同构：代际 ref + `AbortController`，清理函数里 abort，并把 `memberRevision` 绑进响应校验；补一条扣住旧成员请求 1 秒后切换成员的组件测试。
- **人脸模型安装直接覆盖正式权重、同步阻塞、不重置已加载 sessions**——`server/core/face-engine.ts:330-352` 的 `extractModels` 用 `zip.extractEntryTo(entryName, MODELS_DIR, false, true)` 直接覆盖 `det_10g.onnx` / `w600k_r50.onnx`；`:395-412` 的 `importModelPackage` 同步解压 263 MiB 包，在事件循环上 inflate，`people-engine.ts:56` 的路由直接调用它；而 `:458-473` 的 `sessions` 只在 `setFaceInferenceThreads` 改线程数时置空，换权重后不置空，已加载的 ONNX 会话仍指向旧权重（Windows 上覆盖被占用的文件还可能直接失败）。修法：解压到 `models/.staging-<随机>`，两文件尺寸/可加载性校验通过后一次性 `renameSync` 换入（失败保留旧权重）；导入路由改异步或丢到工作线程；成功换入后复用 `setFaceInferenceThreads` 那样的方式把 `sessions / sessionsPromise` 清空，并让路由在 `force` 下载/导入前暂停人脸流水线。
- **请求日志与审计日志明文打印 token**——`server/app.ts:128`、`server/app.ts:134`、`server/index.ts:72` 都打印 `req.originalUrl` 全串，全仓库没有任何 `sanitize/redact`；而 `server/routes/stream/hls-playlist.ts:284` 与 `src/components/player/use-chromecast.ts:185` 会把鉴权 token 拼进 URL 查询串，`server/integration/hls.test.cjs:338` 的日志里就能看到 `?token=abc123`。真实部署写的是真 token，且日志落盘/进 stdout（CI 日志对 public 仓库公开）。修法：日志层统一对 `token`、`key`、`passphrase` 等查询参数做替换（`?token=***`）后再输出，保留 method/path/status/耗时；补一条断言日志不含 token 的单测。
- **跨盘移动的崩溃恢复窗口**——`server/routes/library/library-reconcile.ts:87-119`：`moved` 只按「`to` 存在且 `from` 不存在」判定，不校验 `to` 的尺寸或哈希，恢复时 `fs.statSync(item.to).size` 只用于快照；`moved.length === 0` 时（拷贝到一半崩溃、`from` 还在）直接 `clearBatchMove` 把 journal 丢掉，留在目标盘的半截文件再无人清理。修法：journal 里记录源尺寸/哈希，恢复时只有 `to` 完整才 adopt；`from` 仍在且 `to` 存在半截文件时删半截文件并保留/重排 journal；补一条「拷贝到 40% 时杀进程」的恢复测试（可注入 fs 假实现，不必真崩）。

## 六、P2 / P3 与文档漂移（本轮核对，状态未变）

- `check-release` 仍是 1 红（标签落后 HEAD）；`test:all` 仍不含 `release:check`；`typecheck:e2e` 仍是没有任何 workflow 或脚本引用的孤儿（仅 `package.json:20` 定义）。
- `.env.example` 仍缺 6 个 README 已列的变量：`VIDEOVAULT_BACKUP_KEEP / BACKUP_ENCRYPT / BACKUP_PASSPHRASE / BACKUP_HOOK / BACKUP_HOOK_TIMEOUT_MS / VIDEOVAULT_MODEL_URL`（与上轮一致）；`server/core/paths.ts:37` 定义的 `data/face-frames/`（本轮更正：它是
`face-pipeline.ts:251` 正在使用的每视频帧提取工作目录，不是残留常量；真正
的问题是缺少启动清扫，已由 `cleanupStaleFaceFrameDirs()` 补上）；根目录两个未跟踪的 `tmp-ci-watch*.ps1` 仍在（本轮靠它们确认了用户在盯 CI）。
- 文档与事实的三处新漂移：`README.md:176` 仍写「本仓库唯一的远端是 Gitee」，而 GitHub 镜像已有 7 次 workflow 运行和 release 工作流；`docs/release-checklist.md:168` 仍写「门禁最近一次真实运行：还没有。截至 2026-12-05 两份 workflow 自写下以来没有在任何宿主上执行过」，实际已有 7 次运行、`alerts` 作业六次真绿；`docs/release-checklist.md:46` 把「master 最近一次推送到 GitHub 的 CI 是绿的」当作发版前置条件，而至今没有一次绿，清单按字面无法执行。建议一次性把这三处改成当前事实，并把「CI 与镜像」小节变成运行记录表（日期、提交、结论、链接），每次发版后追加一行。
- 上轮已记录、本轮零改动的其余项：people/collections/history 之外的移动端与锁屏真机验收；meta-delta 零测试与 8 个零覆盖端点；Windows 便携包的升级路径无文档；i18n 只覆盖 `t('字面量')` 的 86 个键，硬编码英文文案仍多（Beta 边界）；`store/index.tsx` 仍有 1248 行；5 条 lint 警告中 `store/index.tsx:392` 的三个「缺失依赖」实为稳定 setState / ref，`pinyinReady` 是刻意的触发依赖，属可解释噪声，但建议在代码里就地标注原因，免得每次 CI annotation 都被重新怀疑；Prometheus 真实触发、重映射 `blocked` 的 E2E、陈旧 Gitee 分支仍未收口。

## 七、建议顺序

1. **修 `}).skip()` 两处 + 本机 `npm test` 全绿**（15 分钟）：唯一挡在本地全量门禁与两个 CI 矩阵之前的东西，先做，别再等一轮 20 分钟云端往返。
2. **拿一次真正的 CI 全绿**（约 20 分钟等待，无需改代码）：`alerts` 已绿，`test` 两矩阵随第 1 步转绿，`e2e` 关注 webkit 的 `test.slow()` 是否够用；这次绿要记进 checklist 的「CI 与镜像」小节，注明日期、提交、结论、链接。
3. **bump 0.3.4（或挪标签）+ 只推该标签到 GitHub**（半天）：让 `check-release` 一致，让 `release.yml` 第一次走完 `verify → windows-package → docker`，确认 GitHub Release 的两个附件与 ghcr 镜像真实存在。
4. **Gitee 建 Release + 实点「检查更新」验证**（半天）：用第 3 步的 zip 与对应 `.sha256`，验证 `releases/latest` 返回 tag_name。这是「用户能升级」的唯一判据。
5. **文档三处漂移 + `.env.example` 6 变量 + 清 tmp 脚本**（15 分钟）：与第 3、4 步同批做，避免清单继续误导下一次发版。
6. **字幕 Hook 代际守卫 + History 代际守卫 + 各自的回归测试**（一天）：两条都是「旧响应覆盖新身份」的同一类竞态，一起修、一起补防线。
7. **人脸模型原子换入 + 日志脱敏 + 跨盘 journal 完整性校验**（各半天，按第五节方案）；随后把放宽的 CI 预算登记成册、补冷/热耗时基线。
8. 其余 P2/P3 按上轮顺序继续；「路径键统一 realpath 归一化」建议从测试夹具的注释里提到服务端正式代码，单列一条。

## 八、约定修订

第三十一轮补了「单个用例全绿 ≠ 整个文件绿」，本轮补两条来自 CI 引入的：

- **门禁跑过 ≠ 门禁绿，更 ≠ 发版链路通**：写在 workflow 里、甚至有 7 次运行记录，都不能替代「最后一次运行 conclusion=success」和「用户侧接口真的返回了产物」。判据要落在最终消费端（Gitee `releases/latest`、GitHub Release 附件、About 面板的按钮），不是 git 标签列表。
- **测试文件「加载失败」比「断言失败」更危险，且更容易被忽略**：`npm test` 的汇总里它只是一个 `not ok 1 - 文件名`，用例数少了一截、退出码 1，很容易被当成某个慢机超时；但它意味着该文件全部用例零执行。看测试汇总时，除了 pass/fail，还要看**用例总数相对上一轮是否异常缩水**。
