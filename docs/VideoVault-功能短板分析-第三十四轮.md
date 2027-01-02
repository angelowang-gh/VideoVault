# VideoVault 功能短板分析（第三十四轮）

分析时间：2026-12-27 18:50–19:15（上一轮为 12-26 23:46）
基线：HEAD `bbdf5ef`，版本 0.3.3，`v0.3.3` 标签在 `9738dc6`，距标签 21 个提交。Gitee（origin）与本地同步；**GitHub（github）落后 8 个提交**。工作区有两个未跟踪文件：上一轮报告本身，以及 `playwright.noartifacts.config.ts`（文件头自述"分析专用、跑完即删"）。

距上轮基线 `c050c57` 共 8 个提交，全部在今天 12:12–16:20 落地，针对的正是上轮建议清单第 1、4、5 条：三条 P1 功能缺陷的修复、`.env.example` 补齐、`check-release` 模板仓清理、CI 预算登记册、CHANGELOG `[Unreleased]`。

本轮方法：8 个提交逐个读 diff 与提交说明 → 七套门禁在本机按顺序重跑（退出码直接取自命令，不经管道）→ 用 GitHub Actions 公开 API 核对云端实际覆盖到哪个提交 → 上轮遗留项按 HEAD 重核行号 → 重点审查修复代码自身是否留下新问题 → 全库巡视 SQL 拼接、路由通配、路径穿越、定时器生命周期、迟到答案五类缺陷。

## 一、本轮实测（本机口径）

本机 Windows，Node 22.23.4，npm 10.9.9。

- `npm run typecheck`：通过。
- `npm run lint`：0 错 / 5 警，与上轮同一组（`people-page.tsx:296`、`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311/392`）。
- `npm run i18n:check`：86 使用键 / 112 定义键，通过。
- `npm run build`：**首次失败，退出码 1，但不是代码问题**。错误行是 `[safe-delete] spawnSync genie-trash/win32-x64.exe ETIMEDOUT`——本机代理环境把 `fs.rmSync` 包成了"走回收站"的垫片，Vite 清空 `dist/` 时等待回收站二进制超时。改为输出到一个全新的临时目录（跳过清空步骤）后构建通过，产物尺寸与上轮一致：`hls` 单 chunk 563.8 KB、`esm`（pinyin）280.6 KB、CSS 73.7 KB。
- `npm run test:unit`：841 项，840 过 / 0 败 / 0 取消 / 1 跳过，138.0 秒，退出码 0。
- `npm run test:integration`：74 项 / 74 过 / 0 败 / 0 取消，414.8 秒，退出码 0。
- `npm run test:components`（覆盖率目录同样指向全新临时目录）：76 文件 / 1346 用例全过，覆盖率 80.37 / 74.75 / 82.08 / 83.39（门槛 79 / 73 / 80 / 82），退出码 0。备注：今天早些时候（修复会话）在同一 HEAD 上的一次运行记到过 1345 / 1346——`App.test.tsx` 的深链冷启动用例在负载下撞 `findByRole` 默认 1 秒超时，重跑即过。本轮未复现，但它是一例真实的偶发，应给该断言显式超时并登记进 `docs/ci-budgets.md`。
- 未跑：E2E 与 smoke（都依赖 `dist/`，而清空 `dist/` 被上述垫片拦住；这两项由云端 CI 覆盖）、`release:check`（标签落后于 HEAD 是发布后的正常态，结论不会变）。

云端：GitHub Actions 最近一次运行是 ci run #24（`c050c57`，12-26，四作业绿）。**今天的 8 个提交没有任何云端验证**——其中包含三处 P1 修复和 2000 多行改动。

## 二、上轮问题清账

已闭环（本轮按代码核实）：

- **P1 字幕 Hook 切换视频不清空在线搜索态**：`b28e18d`。代际计数器 + 搜索序号双守卫，effect 统一清四个在线状态，9 个扣住响应的用例。
- **P1 History 成员切换无代际守卫**：`d97411f`。stats 与 history 各一个请求计数器，`.then` 与 `.catch` 都只认最新请求，4 个用例。
- **P1 人脸模型安装直接覆盖正式权重**：`2f285a2`。改为读中央目录流式解压到 `data/models.staging`、校验字节数与 CRC32、停用旧会话、停放为 `.previous`、改名换入、半途失败回滚，单写者锁，路由层 409。+12 个用例。
- `.env.example` 缺 6 个变量：`375b2ff` 补齐，并新增 `scripts/env-example.test.cjs` 把"README 列到的变量必须出现在 .env.example"固化为测试。
- `check-release.test.cjs` 模板仓不清理：`4130f23`，所有退出路径清理 + 启动时清扫孤儿模板，前缀足够窄（`videovault-release-check-template-`），有测试。
- CI 放宽预算无登记册：`1860d75`，`docs/ci-budgets.md` + `scripts/ci-budgets.test.cjs` 双向核对（套件里每处放宽都要在登记册里有名字，登记册里每条都要在套件里找得到）。
- CHANGELOG 无 `[Unreleased]`、覆盖率重置未入 CHANGELOG：`bbdf5ef`，162 行，覆盖率重校准已记录。本轮核对了段内 21 个提交引用，全部可解析。

仍未动（行号按 HEAD 重核）：

- **P1 请求日志与审计日志明文 token**：`server/app.ts:128`、`server/app.ts:134`、`server/index.ts:72` 仍打印全量 `req.originalUrl`；`server/routes/stream/hls-playlist.ts:284` 与 `src/components/player/use-chromecast.ts:185` 仍把投屏 token 拼进查询串。投屏 token 有效期 2 小时（`server/core/auth.ts:92`）。
- **P1 跨盘移动崩溃恢复窗口**：`server/routes/library/library-reconcile.ts:92` 的 `moved` 仍只按"目标在、源不在"判定，`:105` 读取落盘尺寸却不与 journal 记录比对，`:118` 在 `moved` 为空时仍直接 `clearBatchMove`。
- `typecheck:e2e` 仍是孤儿脚本（只出现在 `package.json:20`，CI 与 `test:all` 都不调用）。
- `vite.config.ts:26` 仍用 `__dirname`，每次构建都出 `configLoader: 'native'` 警告。
- `test:all` 仍不含 `release:check`。
- `VideoListItem` 仍是普通函数导出（`src/components/video-card.tsx:267`），未 memo。
- 体积老账不变：`hls` 单 chunk、pinyin 静态引用抵消动态导入、Tailwind 4 后 CSS 73.7 KB。

一处更正：上轮记 `store/index.tsx` 为 1161 行，本轮实测 `wc -l` 为 **1248 行**，且与上轮基线 `c050c57` 完全相同——上轮数字是统计口径问题，不是本轮增长。

## 三、今日修复的质量评估

三处 P1 修复的主体逻辑都站得住，守卫的边界处理正确（例如字幕 Hook 在"已渲染新 videoId、effect 尚未执行"的微小窗口里迟到的不写，写了也会被 effect 的统一清空覆盖）。下面只列修复自身留下的问题。

### 字幕 Hook（`b28e18d`）

- **P2 `uploadSubtitle` 是同一缺陷的另一半，未修**（`src/components/player/use-player-subtitles.ts:97-115`）。提交说明里如实写了"留给单独的改动"。路径：在 A 视频点上传 → 切到 B → A 的上传完成 → `:109` 用闭包里 A 的 id 重新取轨道列表并 `setPlaybackTracks` → **B 的轨道列表被 A 的覆盖**，B 界面上选中的字幕实际是 A 的文件。和已修的下载路径是同一个最坏结果。窗口比在线下载窄（本地上传通常不到一秒），但大字幕文件或广域网访问时够得着。另外 `uploadingSubtitle` 不在 effect 的清空范围内，切换后 B 的上传按钮会一直禁用到 A 的上传结束。修法：`uploadSubtitle` 进入时取 `generationRef.current`，完成后的状态写入全部加 `isCurrent()` 判断；把 `setUploadingSubtitle(false)` 也纳入。
- **P3 同一视频的并发下载只靠菜单的禁用态拦**（提交说明自报）。Hook 层加一个 `downloadSeqRef` 或"进行中则忽略"的判断即可，不依赖 UI。

### History（`d97411f`）

- **P3 成员切换期间仍显示上一成员的观看记录与统计**（提交说明自报"故意不重置"）。对带 PIN 的成员档案来说，这是一段家人可见的泄漏窗口，在慢速广域网下可能是数秒。修法：effect 触发刷新时先把 `stats` 与 `remoteEntries` 置空（或置为"加载中"态），代价是一次骨架屏闪烁。

### 人脸模型原子换入（`2f285a2`）

这是今天最大的一处改动，`server/core/face-engine.ts` 从约 700 行到 1216 行。换入流程本身（staging → 校验 → 停用会话 → 停放 → 改名 → 回滚）是正确的，下面四点是它周围没盖到的地方。

- **P2 `setFaceInferenceThreads` 丢弃会话时不调用 `release()`**（`face-engine.ts:734-740`）。它只把 `sessions` 和 `sessionsPromise` 置空，旧的两个 ONNX 会话只能等垃圾回收。而本次修复的注释自己写明：Windows 上映射中的模型文件不能被替换。于是有一条真实的失败序列：用户改一次推理线程数（`face-pipeline.ts:608`）→ 旧会话仍映射着 `det_10g_bnkps.onnx` → 用户再导入或重新下载模型 → `retireSessions()`（`:779-791`）只释放"当前"会话，释放不到被丢弃的那对 → `:545` 的 `renameSync` 因文件被占用而失败 → 回滚 → 状态变成"the new weights could not be activated"，且不可重试。是否触发取决于垃圾回收时机，表现为"偶尔导入失败，重启后正常"。修法：`setFaceInferenceThreads` 里把当前会话交给 `retireSessions()`（异步、不等待），而不是直接置空；这同时修掉另一个小问题——加载进行中改线程数，`loadSessions` 的 `.then`（`:798-801`）会把旧线程数的那对重新写回 `sessions`，覆盖本次设置。
- **P2 崩溃在"停放"与"换入"之间时，好的权重会被当作垃圾删掉，且没有启动恢复**。`activateModels` 先把正式文件改名为 `.previous`（`:545`）再把新文件改名进来（`:550`），两次改名之间进程被杀（断电、任务管理器结束进程）就会留下 `X.previous` 而没有 `X`。下次启动 `hasModels()`（`:92-96`）为假，界面显示"未安装"，用户要再下载 263 MiB；而一旦再次安装成功，`:543` 会把那份完好的 `.previous` 直接 `rmSync` 掉。修法：启动时（`getFaceModelStatus` 或管道初始化处）加一步——正式文件缺失且存在 `.previous` 的，改回正式名；只有正式文件完好时才清理 `.previous`。
- **P2 模型包没有内容哈希校验，自定义镜像允许任意协议**。`streamArchive`（`:275-294`）只比对 Content-Length 与最小体积；zip 的 CRC32 来自压缩包自己的中央目录，换个包就换了个 CRC。来源列表（`:81-86`）是两个 GitHub 地址加 `VIDEOVAULT_MODEL_URL`，后者对协议没有限制，`.env.example` 里的示例就是 `http://`。一个被劫持的明文镜像或一个被替换的镜像站，可以给宿主机上的 onnxruntime 喂任意两个 ONNX 文件。ONNX 是数据不是代码，但解析不可信模型文件历来是运行时的攻击面，且错误权重会静默产出错误的人脸聚类。修法：① 固定官方 `buffalo_l.zip` 的 SHA-256（在可信网络下下载一次、实测记录，不要从记忆里抄），下载与导入都校验，不符即拒绝并在错误里给出实际哈希；② `VIDEOVAULT_MODEL_URL` 默认要求 `https:`，需要 `http:` 镜像的用户显式设置 `VIDEOVAULT_MODEL_URL_ALLOW_HTTP=1`；③ 导入端点允许"我知道这是别的包"的显式跳过参数，但要在日志里记下哈希。
- **P3 包内容错误也会重试三次**。`stageModels`（`:499-523`）抛的是普通 `Error`，`:599` 把它归为可重试，于是"缺条目""体积不足""CRC 不符"这类换一次下载结果不变的错误会把 263 MiB 再拉两遍（共约 790 MiB、十几分钟）才报错。修法：`stageModels` 的错误包成 `DownloadError(message, false)`。
- **P3** `MODEL_DOWNLOAD_HEADERS` 的 user-agent 仍写着 `VideoVault/0.1`（`:121`），改为读 `package.json` 版本。
- **P3 可维护性**：压缩包读取（中央目录解析、CRC32、流式解压，约 200 行）与模型安装、推理解码混在一个 1216 行的文件里。建议抽成 `server/core/model-archive.ts`，它已经有独立测试，抽出去零风险。

## 四、全库巡视结果

本轮额外扫了五类缺陷，前三类干净：

- SQL 拼接：`server/` 下所有 `prepare(\`…${…}\`)` 的插值都是 `?` 占位符列表或模块内常量表名，没有任何来自请求的片段进入 SQL 文本；没有 `ORDER BY` / `LIMIT` 来自请求参数。
- Express 5 通配路由：没有残留的 `'*'` 或 `(.*)` 路由，只剩 `server/index.ts` 里一条解释性注释。
- 定时器：7 个 `setInterval` 全部 `unref()`，除全局哈希落盘定时器（设计上与进程同寿）外都有对应的 `clearInterval`。
- 路径穿越：`res.sendFile` 只用于固定的 `index.html`；模型导入接受任意路径但受 `isLocalControlRequest` 保护（`server/routes/people.ts:70`），且包内容经严格白名单校验，落地文件名由模块自己决定。
- 迟到答案：全库 19 处裸 `.then(setX)`，绝大多数是一次性加载的设置页，迟到无害。`profile-switcher` 已带 AbortController，`shots-modal` 的截图请求已带 `cancelled` 标志。除第三节的 `uploadSubtitle` 外，只剩 `FaceClusterManager`（`people-page.tsx:262` 未加 `key`，`cluster` 变化时组件复用）与 `shots-modal.tsx:74-78` 的 `loadFaces` 无守卫两处，实际触发都要在模态框开着时换目标，列为 P3 备查。
- **P3 兜底错误中间件在响应头已发出时不移交**：`server/index.ts:113-117` 的兜底 4 参处理器写的是 `if (res.headersSent) return`，而 Express 的约定是 `return next(err)`——直接返回会让一个"头已发出、正文写到一半出错"的流式请求无人收尾，挂到客户端超时。改为 `_next(err)` 一行。

## 五、流程与交付

- **8 个提交未推 GitHub，云端零验证**（含三处 P1 修复）。按既有约定，这批提交的"门禁绿"目前只是本机口径。推 GitHub 等一轮 CI 绿，是给 0.3.4 打标签前的前置条件。
- **工作区残留**：`playwright.noartifacts.config.ts` 自述为临时文件却留在工作区；上一轮报告 `docs/VideoVault-功能短板分析-第三十三轮.md` 仍未提交。两者都应随下一次提交入库或删除。
- **CHANGELOG `[Unreleased]` 未覆盖同批的 3 个提交**：`375b2ff`（`.env.example`，运维可见）、`4130f23`、`1860d75`。前两者是用户可感知的修复，0.3.4 说明应各有一行。
- **0.3.4 的内容已经够硬**：启动监听风暴修复（照片库用户每次启动都在踩）、字幕串台、成员切换串数据、模型安装覆盖好权重，加上六个依赖大版本迁移。本轮第三节的四条 P2 修完即可发；修不完也不应再拖——风暴修复晚一天到用户手里，就多一天"启动假死"的支持成本。

## 六、建议顺序

1. **推 GitHub 跑一轮 CI（现在，几分钟等待）**。8 个提交在云端绿了，后面所有动作才有依据。
2. **两处小修（合计半小时）**：`uploadSubtitle` 加代际守卫（照抄 `downloadOnlineSubtitle` 的写法，配一个扣住响应的用例）；`setFaceInferenceThreads` 改为调用 `retireSessions()`。
3. **模型包完整性（半天）**：SHA-256 固定 + 镜像协议限制 + 启动时恢复 `.previous` + 内容错误不重试。这四项都在 `face-engine.ts` 同一片区域，一批做完，`face-engine.download.test.cjs` 的夹具已经能观察会话与文件系统。
4. **两条老 P1（各半天）**：日志脱敏——`server/core/diagnostics.ts:21` 已有 `redactSecrets`，其 `SECRET_PAIR_RE` 本来就能匹配 `token=…`，在 `app.ts:128/134` 与 `index.ts:72` 三处把 `req.originalUrl` 包一层即可，是本清单里最便宜的一条；跨盘 journal——记录源尺寸、恢复时比对、`moved` 为空时保留 journal 并清理半截目标文件。
5. **提交残留、补 CHANGELOG 三行、打 0.3.4**（半天）。
6. **小件（一小时，可延后）**：`typecheck:e2e` 接入 CI 或删除；`vite.config.ts` 改 `import.meta.dirname`；user-agent 版本号；History 切换时清空旧成员数据；压缩包读取抽文件。

## 七、约定修订

- **修复提交自报的"故意不改"要进下一轮的清单，而不是只留在提交说明里**。今天的三个提交都诚实地写下了遗留项，但没有任何地方把它们登记成待办——`uploadSubtitle` 的缺口就是这样从提交说明里"漏"到本轮才被重新发现的。
- **本机门禁失败先看第一条错误的 Error 行，再判断是代码还是环境**。本轮 `npm run build` 的失败来自代理环境的删除垫片，与 Vite、与代码无关；上轮 E2E 的"大面积失败"来自浏览器二进制丢失。两次都是环境问题长得像产品问题。记录对策：构建与覆盖率输出到全新临时目录即可绕开清空步骤，结论同样可信。
- **"本机全绿"在推送之前只是本机口径**。今天的 8 个提交带着三处 P1 修复在本地和 Gitee 上"完成"了，但云端最后一次验证停在昨天。大改动落地后先推再继续，比攒一批再推更安全。
