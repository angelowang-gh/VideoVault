# VideoVault 功能短板分析（第二十七轮）

分析时间：2026-12-05
基线：HEAD `3a0a4d3`，工作区干净，距第二十六轮基线 `d58507a` 共 5 个提交。

## 一、本轮实测

四套测试与发布门禁的当前读数：

- `npm run typecheck`：通过。
- `npm run test:unit`：干净跑 774 项全过；与其它负载并行时同一条命令报 747 项、其中 1 项 cancelled，**退出码仍是 0**。
- `npm run test:components`：70 个文件 / 1285 用例全过，语句 89.49%、分支 89.04%、函数 80.02%、行 89.49%。
- `npm run test:integration`：74 项全过。
- `npm run test:e2e`：56 过 / 6 跳过 / **1 败**（`duplicates.spec.ts`）。单跑该 spec 13 秒通过；`--repeat-each=3` 复现 1 次失败。
- 版本 0.3.2，`v0.3.2` 标签指向 `9e5f642`，落后 HEAD **14 个提交**；`release/VideoVault-0.3.2-win-x64` 同样是旧树。
- `npm run release:check`：报 2 个问题（标签与 HEAD 不一致、安装包与 HEAD 不一致）。
- Gitee `releases` 接口仍返回 `[]`，`releases/latest` 仍 404。

结论先摆出来：代码质量这一层是稳定的（四套里三套全绿、覆盖率还在涨），失败的是**交付那一层**——它已经连续三轮没动，而本轮找到了它为什么动不了。

## 二、本轮已兑现（不再列为短板）

五个提交做的事，按价值排序，都不再算欠缺：

- **成员切换不再整页刷新**（`62b63bc`）：先冲刷旧成员挂起的离线进度，再翻 profile Cookie，然后按原来的页数与顺序只重读已加载那一段，滚动位置保留；历史页统计、播放器推荐、正在看的视频各自按 `memberRevision` 重新取数，旧成员的「继续观看」提示会撤下。重读失败才回落整页刷新，切换被拒绝则什么都不改。菜单里写明「成员共用库口令，不是独立登录」。
- **离线语义按引擎分流**（同一提交）：非 Chromium 只给「Download to device」，不再同时摆一个「保存离线副本（本浏览器可能播不了）」再弹「已保存」——两个控件、两套承诺的问题消失了。设置页把「应用内离线副本（Chromium）」与「下载到设备」分开，并说明应用看不到 Downloads 目录。
- **手机端补齐**：设置栏在 md 以下改为分区抽屉；播放器头部在手机宽度内换行而不再跑出左边界；控件名称从图标/裸数值改成「Playback speed, 1x」「Chapters, 3」。手机 E2E 从 1 条涨到 4 条，`members.spec` 在两个引擎上证明切换不发生导航，`offline-replay.spec` 断言引擎分流并真的触发一次 WebKit 下载事件。
- **可观测从「14 个指标」变成能用**（`4707f6d`）：`videovault_http_request_duration_seconds{method,route}` 直方图（route 用模板不用路径，未知路径记 `unrouted`，超过 256 条序列折叠进 `other`）；`/api/health` 里的 gauge 并入 `/api/metrics`（数据盘剩余/总量、转码队列、解码失败、进程启动时间、各缓存文件与字节数）；抓取不触发工作，只报上次普查结果；备份时间戳改为启动时从最新 `videovault.db.bak-*` 回读，不再每次重启归零；`VIDEOVAULT_METRICS_TOKEN` 让另一台机器的 Prometheus 用一个只读只读端点；附带 `deploy/prometheus.yml` 与 `deploy/alerts.yml`（7 条告警）。
- **部署与文档追平代码**（`5810aa7`）：两份 README 更正投屏进度（Chromecast 自 0.3.2 起就回写，限制是 DLNA 独有）、更正回收站（Windows 用系统回收站，macOS/Linux 用应用自己的 trash，并给出 Windows 首次删除 6.05 秒的实测）；英文 README 补上查重机制与重映射；compose 镜像标签不再钉在 0.2.0，改由 `VIDEOVAULT_IMAGE` 跟版本走；systemd 的 `Documentation=` 不再指向 `your-org`；`release:check` 开始检查部署文件（22 → 28 个用例）。
- **数据安全三件**（`3a0a4d3`）：HLS 缓存戳升到 v4，带源文件首尾各 64 KiB 的 SHA-256（≤128 KiB 时整文件），同尺寸原地替换不再被当成旧转码继续服务；重映射发现目标缺失即 `blocked`、一个字节都不写，对话框就地给「Check again」与「Remap the N found」（`force` 必须是布尔，`"yes"`/`1` 是 400）；`server/index.ts` 的 162 行 `__test` 对象迁到 `server/test-hooks.ts`，入口从 829 行降到 652 行。

## 三、P0：门禁与发布建在一个不会运行的宿主上（本轮根因）

这是前三轮「建个 Release」建议一直落空的原因，值得单独说清。

证据链：

- `git remote -v` 只有一个 remote，`origin` 指向 `gitee.com/angelowang/VideoVault.git`。
- 仓库里唯一的自动化是 `.github/workflows/ci.yml` 与 `.github/workflows/release.yml`，都是 GitHub Actions 语法。
- 对应的 GitHub 仓库不存在：`api.github.com/repos/angelowang/VideoVault/releases` 返回 404。
- 仓库内没有任何 Gitee Go / Jenkins / 其它 CI 配置（`deploy/` 下只有监控模板）。
- 结果就是：`ci.yml` 从写下那天起**一次都没跑过**；`release.yml` 的 `on: push: tags: ['v*']` 也从未被触发，所以 Gitee 上一个 Release 都没有，`releases/latest` 一直 404，「检查更新」从 v0.2.0 起就是坏的。

换句话说，前几轮报告里写的「`test:all` 是发版前置门禁」在现实中并不成立：它只是开发者记得手动跑的一条 npm 脚本，没有任何平台替你执行；`release.yml` 里那套「先 verify 再出包」的保证同样只存在于文件里。`release:check` 的两个问题之所以能长期挂着，也是因为唯一会调用它的地方（`release.yml`）不会运行，而 `test:all` 又不包含它。

三条路，建议明确选一条：

- **A（推荐，成本最低）**：加一个 GitHub 镜像 remote，把 `master` 与标签推上去，打开 Actions。`ci.yml`/`release.yml` 是现成的、写得也不差（Windows matrix、`--require-tag`、e2e + smoke 都在），改动量接近零；代价是多一个托管点。
- **B（最干净）**：把两份 workflow 移植成 Gitee Go 的 `.workflow/*.yml`，仓库只留 Gitee。好处是不分裂；代价是 Windows runner 与 Playwright 在 Gitee Go 上的可用性要现验，等于重写一遍门禁。
- **C（现状，不可接受）**：继续本地 `release:win` + 手工建 Release。三轮实践证明这条路没人会走完。

无论选哪条，**今天就应该手工建一次 v0.3.3 的 Release**：`[Unreleased]` 已经堆了 593 行、60 条条目，跨两轮开发与整批安全修复，其中包含回收站还原 100% 失败、四个写端点无同源校验这类用户能感知的问题。把发布说明从 CHANGELOG 里切出来（`release-notes.mjs` 已经能抽），上传 `release:win` 的 zip 与 sha256，`update-check` 才会第一次返回 200。

## 四、P1：重复页的「Scan for duplicates」会静默失效（已复现）

全量 E2E 里唯一那条失败不是慢，是**按钮点了没反应**：

- 失败快照：侧栏「7 videos」，重复页状态是「Idle (full library not checked) · 0/0 Same-size candidates」，正文仍是「No confirmed duplicate groups yet」，60 秒不动。
- 单跑该 spec 13 秒通过；`--repeat-each=3` 里第 2 次失败——因为上一次运行结束时一个孪生副本还在回收站，这次开头要先还原，还原在 Windows 上要 2.4 秒量级。
- 代码对得上：重复页的按钮只有 `disabled={scanning}`（`scanning = duplicateScan?.running === true`），而 store 的 `checkAll()` 在 `!snapshot?.generation` 或 `blocked()` 时**直接 return**，既不置忙、也不报错。
- 对照物就在同一个仓库里：侧栏的「Check all」按钮 `disabled={duplicateCheckAllBusy || duplicateControlBusy || duplicateScopeBusy || !duplicateScan?.generation || duplicateScan.paused}`，并把 `duplicateCheckAllError` 放进 live region。重复页自己那个按钮比它少了两行判断。

修复很小，但要修全：

- 按钮的禁用条件与侧栏对齐（`!duplicateScan?.generation || duplicateCheckAllBusy || duplicateScopeBusy`），并在 `title` 里说明原因（「正在读取库状态」/「正在提交」）。
- 或者让 `checkAll()` 在 generation 未就绪时排队，就绪后自动提交一次，而不是丢弃点击。
- 重复页也要显示 `duplicateCheckAllError`（现在只显示 `duplicateError`，于是「Library updated — click Check all again」这类提示在重复页里根本看不见）。

这条同时解释了第二十五、二十六轮把 E2E 失败归因为「机器负载」的判断偏差：负载只是把它从偶发变成常见。

## 五、P1：E2E 的还原竞态，上轮 56/56 不是保证

`restoreAllIfStillTrashed()` 发出还原请求就返回，测试紧接着点扫描；而 `waitForLibrary()` 是在还原**之前**调用的。Windows 还原 2.4 秒、机器有负载时更久，于是扫描开始时库里可能只有一个孪生副本——服务端如实回答「0 个同尺寸候选」，测试却以为检测器坏了。

修法有两层，建议都做：

- 辅助函数在还原后轮询 `GET /api/videos` 直到两个 id 都在（带超时），再让测试继续；「恢复类辅助必须验证状态落地」应该写成约定。
- 断言等可观测状态，不等固定时序：点扫描前先等按钮从 disabled 变 enabled，而不是点完就开始 60 秒倒计时。

## 六、P2：门禁的静默绿，「cancelled」不等于失败

同一条 `npm run test:unit` 在两种状态下给两个数字：干净时 774 项全过；有负载时 747 项、1 项 cancelled，**退出码 0**。cancelled 是文件级的，一个重套件整个没跑，断言一条都没执行，而 CI 会认为这一步通过。

建议：

- 解析 node:test 的汇总行，`cancelled > 0` 即判失败（或至少 `npm test` 里加一步校验）。
- 把那个会撞文件级上限的重套件拆开，或给它单独的、更高的预算。
- `test:all` 补上 `npm run release:check`：版本/标签/安装包与 HEAD 的一致性现在没有真正的执行者。

## 七、P2：重映射的两处残余

- `blocked` 状态只有组件测试与服务端测试，**没有 E2E**：没有任何用例真的搬动一个夹具目录，去验证「拷到一半时重映射停住、Check again 后放行、force 后只迁已到的部分」这条完整路径。这是本轮唯一一个「新功能上线但端到端没走过」的地方。
- 「边移边删」的移动仍会让已经离开旧目录的文件在任何一次重扫后丢掉快照行，重映射救不回——README 已经写清顺序（复制 → 重映射 → 删除旧目录），但应用侧没有任何拦截。可以在重映射时检查「旧根目录文件数在窗口内掉到 0，而新位置没有对应文件」，给一次显式警告；更彻底的做法是为消失的行保留 N 天的墓碑。

## 八、P2：体量与可维护性

≥1000 行的文件从第二十六轮的 4 个回到 5 个：

- `server/core/data.ts` 2513 行（仍是最大单体，且比上轮又长了 25 行）
- `src/components/video-player.tsx` 1309 行
- `src/components/video-card.tsx` 1282 行
- `src/components/people-page.tsx` 1141 行
- `src/lib/store/index.tsx` 1040 行（成员切换的就地重读逻辑加了进来）

`data.ts` 建议按职责切（视频行 / 元数据 / 人脸 / 片单 / 备份恢复），`video-card` 抽出封面、徽标、进度条三个子组件——都按「只搬不改、一次一个文件、搬完跑全量」的既有节奏。

## 九、P3：i18n 与告警的边界

- i18n 现有 68 个键、7 个组件，语言设置已改名为「Navigation & settings language (Beta)」并写明范围。这从「半成品」变成了「明确的边界」，可以接受；要么按批次收尾，要么就此收敛不再扩。
- 可观测补到了 27 个指标 + 直方图 + 7 条告警规则，但**没有任何 Prometheus 评估过这些规则**（开发机没有 promtool）。规则写错（比如 `for:` 与 `expr` 不匹配、标签选择器拼错）在真机上表现为「告警永不触发」，比没有告警更危险。等 CI（第三节）通了，加一步 `promtool check rules deploy/alerts.yml` 就能永久关上这个口子。

## 十、建议顺序

1. **今天**：手工建 v0.3.3 的 Gitee Release（清空 593 行 `[Unreleased]`，附 `release:win` 的 zip + sha256），让「检查更新」第一次真正可用。
2. **本周**：CI 宿主二选一（推荐 A：GitHub 镜像），让 `ci.yml`/`release.yml` 真正跑起来；随后把 `release:check` 接进 `test:all`。
3. **半天**：重复页按钮对齐侧栏 + 重复页显示 check-all 错误 + E2E 还原后等库状态，把这条 flake 从队里删掉。
4. **一天**：`test:unit` 对 cancelled 关门；拆撞上限的重套件。
5. **一天**：重映射 E2E（搬目录夹具）+「边移边删」的前置警告。
6. **持续**：`data.ts` 与 `video-player.tsx` 拆分；promtool 步骤；i18n 收尾或收敛。

## 十一、约定增补（建议写进 MEMORY）

- **写在 `.github/workflows` 不等于门禁存在**：任何「自动门禁」都必须指出它在哪台宿主上跑过最后一次，以及怎么看到那次运行。
- **测试辅助的还原/清理必须验证状态落地**，再进入断言；「发出请求」不等于「状态已就绪」。
- **退出码 0 不等于套件跑过**：cancelled / skipped 的数量要单独检查，重套件要能证明它真的执行了。
