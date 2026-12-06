# VideoVault 功能短板分析（第二十八轮）

分析时间：2026-12-06
基线：HEAD `153a092`，工作区干净，距第二十七轮文档 `d593f19` 共 4 个提交。

## 一、本轮实测

- `npm run typecheck`：通过。`npm run lint`：0 错，仍是那 5 条已知警告。
- `npm run test:unit`：792 项全过，退出码 0（机器空载时跑的）。
- `npm run test:components`：70 个文件 / 1289 用例全过，语句 89.51%、分支 89.02%、函数 80.02%、行 89.51%。
- `npm run test:integration`：74 项全过。
- `npm run test:e2e`：完整跑了两遍，都是 **59 过 / 6 跳过 / 0 败**；`members.spec.ts` 每引擎重复 4 次，8/8 通过。
- `npm run release:check`：仍报 2 个问题——`v0.3.2` 标签指向 `9e5f642`，落后 HEAD **19 个提交**；`release/` 里的安装包也是旧树。
- Gitee `releases` 仍是 `[]`，`releases/latest` 仍 404。这是第四轮。
- GitHub：本机多了 `github` 远端，但 `angelowang/VideoVault` 这个仓库不存在（未登录 404；用本会话已登录的 GitHub 账号查也是 404），Actions 运行次数为 0。

一句话：代码这一侧继续在变好，上轮点名的三个缺陷都修了，而且修法比建议的更彻底；卡住的还是交付。本轮多查出两件交付层面的事：镜像地址指向了一个不属于你的账号，以及安装包和人脸模型都和它们要到达的那批用户「不在一个网络/容量里」。

## 二、本轮已兑现（不再列为短板）

- **「Scan for duplicates」静默失效**（`90bb71f`）：修在了引擎层而不是按钮层——一次 check-all 是用户的请求，它会等到快照就绪再发出，穿过库刷新与筛选变化，失败后按既有的退避重发；只有检查被暂停、库在请求已发出后变了（409）、或没有可查的文件夹时才放弃并说明原因。页面把「等待中 / 提交中」两种状态画出来，并列出此前只存在于侧栏提示里的错误。新增 8 条引擎测试（其中 5 条在旧引擎上为红）、4 条页面测试，以及一条**故意扣住状态请求**、让点击落在快照到来之前的 E2E。今天两遍全量 E2E 都是 0 败。
- **`data.ts` 拆分**（`b8218fd`）：2513 行变成 58 行的门面，外加 `data-core.ts` 与九个按职责划分的写入模块，每个 importer 仍然从 `./data` 解析；`video-card.tsx` 1282 → 757 行（缩略图、五个角标组件、进度条各自成文件）。搬移是逐条语句核对过的，并用 `no-restricted-imports` 把模块边界固化成 lint 规则。千行以上的文件 5 → 3 个。
- **告警规则终于被评估了**（`153a092`）：发现并修掉一个真问题——`VideoVaultApiSlow` 按 `(le)` 聚合，告警没有 job / instance 标签，Alertmanager 按_job_路由永远收不到它，描述文字里实例名是个空洞。`deploy/alerts.test.yml` 写了 16 个 `promtool test rules` 用例，规则逐条该触发时触发、不该触发时安静；`ci.yml` 多了一个 `alerts` 作业。
- **发布链路为 GitHub runner 做好了准备**（`6629356`）：`check-release` 改成按 owner/repo 比较（runner 上 checkout 出来的 origin 没有 `.git` 后缀、也不是 systemd 单元里那个主机），`release.yml` 把 zip 的 `.sha256` 一并发布。`docs/release-checklist.md` 重写成「GitHub 出包、Gitee 建 Release」的两段式，写进了 Gitee 单文件 100MB / 单仓库 1GB 的配额、分卷做法、干净机器走查、附注标签的比较方式，以及「门禁至今没在任何地方跑过」这句实话。

## 三、更正上一轮的一条结论

上一轮我写了「单测 747 + 1 cancelled 且**退出码仍是 0**」，据此提出「cancelled 静默绿」。这条结论是错的，本轮做了对照实验：

- 让一个测试文件超过 `--test-timeout`，node 给出 `# cancelled 1`，进程退出码是 **1**。
- 父级失败导致兄弟用例被取消，退出码同样是 1。

也就是说 `node --test` 本来就会对 cancelled 判失败，门禁没有漏。我看到的 0 是命令末尾 `| tail` 的退出码，不是 npm 的。真实的问题换了个说法仍然存在，但轻得多：**门禁对机器负载敏感**——上一轮我同时跑了组件、集成和 E2E，一个重套件撞上了 120 秒的文件级上限而被取消，于是整套 `npm test` 失败（不是静默通过）。发版清单里「跑的期间不要并行别的重活」那句是对的，只是原因写反了：不是「悄悄变绿」，是「无辜变红」。

建议把上一轮加进约定的第 15 条改写为：**门禁命令不要接在管道末尾看退出码；重套件不要与其它重活并行。**「cancelled 必须失败」不用约定，它已经如此。

## 四、P0：镜像指向了一个不属于你的账号，门禁和清单都把它写死了

上一轮选了 A 方案（GitHub 镜像），这一轮远端加上了，但地址是 `https://github.com/angelowang/VideoVault.git`。事实如下：

- 本会话连接的 GitHub 账号是 **`angelowang-gh`**（2016 年注册）。GitHub 上确实有 `angelowang` 这个用户，但那是 2012 年注册的另一个人。
- `angelowang/VideoVault` 用已登录身份查是 404；`angelowang-gh/VideoVault` 也还不存在。所以仓库没建，Actions 一次没跑。
- `docs/release-checklist.md` 让你「在 GitHub 上建一个空仓库 `angelowang/VideoVault`」——这个名字你建不了。清单里 8 处是这个名字。
- 更要紧的是**门禁也会在 runner 的第一步失败**。我在一个一次性克隆里把 origin 分别设成两个地址跑了 `check-release --skip-package`：
  - origin = `angelowang-gh/VideoVault`：3 个问题，多出来的两条是「origin 是 … 但更新检查读的是 angelowang/VideoVault」「systemd 单元指向 Gitee 的 … 但 origin 是 …」。
  - origin = `angelowang/VideoVault`：这两条通过。
  - `6629356` 那次修复的前提是「镜像与主仓同名」，而同名在 GitHub 上不成立。

还有一层网络事实：从这台机器测 `github.com` 三次全部失败（两次超时，一次代理回 `CONNECT tunnel failed, 502`），而 `api.github.com`、`codeload.github.com`、`objects.githubusercontent.com` 都通。也就是说即便仓库建对了，`git push github` 走 HTTPS 在这个网络下大概率也推不上去。

怎么修，按顺序：

- 远端改成 `https://github.com/angelowang-gh/VideoVault.git`，并用 `angelowang-gh` 建空仓库（这一步要你本人做，我不替你对外建仓）。
- 给 `check-release` 一个「声明的镜像」：接受 origin 是 Gitee 上的 `angelowang/VideoVault`，或 GitHub 上的 `angelowang-gh/VideoVault`，并且要求主机与仓库名配对正确（Gitee 地址配更新检查读的那个，GitHub 地址配镜像常量）。镜像地址从 `git remote get-url github` 或脚本里的常量来，别再靠「同名」。
- 清单里 8 处 URL 跟着改；`ghcr.io` 镜像名是从 `GITHUB_REPOSITORY` 推出来的，会自动变成 `angelowang-gh/videovault`，不用动。
- 动手前先验证一条能推上去的路：给 `github.com` 配代理规则，或改用 SSH over 443（`ssh.github.com:443`）。推不上去的话，A 方案在这台机器上就落不了地，得回到 B（Gitee Go）。

Gitee Release 数为 0 这件事进入第四轮，「检查更新」依然从 v0.2.0 起没通过。但它现在不只是「没做」，还撞上了一个硬约束——见下一节。

## 五、P1：交付物与它要到达的用户不在同一个容量/网络里

安装包和模型这两件事上轮没查到，本轮量了一遍。

**安装包比它的有效载荷大一倍。** zip 208.6 MiB（218,708,271 字节），解压 619 MB，其中 `node_modules` 531 MB、`node.exe` 83 MB。而 `node_modules` 里：

- `onnxruntime-node` 288 MB，按平台的目录分别是 darwin/arm64 86、**win32/arm64 70**、win32/x64 64、linux/x64 45、linux/arm64 25。Windows x64 的包只会加载 win32/x64，其余 **226 MB** 永远不会被读到。清单里只算了非 Windows 的 155 MB，漏了同为 Windows 的 arm64 那 70 MB。
- 前端库被打进 `dist/` 之后又被原样装进了包：`lucide-react` 35、`hls.js` 32、`react-router` 6、`react-dom` 5，连同 tailwind 相关的 7 MB，合计约 85 MB——服务端一行都没 import 过它们。
- `fluent-ffmpeg/coverage` 12 MB（测试覆盖率产物）、`node_modules/.vite` 14 MB（开发缓存）、`better-sqlite3` 的全平台预编译与源码约 25 MB，以及 `src/lib/store/index.test.tsx`。
- 服务端在包里是 **TypeScript 源码**，启动命令是 `node --import tsx server\index.ts`，所以 esbuild/tsx 得跟着走，每次启动还要现转译一遍。

原因是打包脚本的逻辑是「整个 `node_modules` 复制过去，再 `npm prune --omit=dev`」——只要一个包写在 `dependencies` 里，不管是不是只有构建期才需要，都会进包。可以省掉的约 360 MB，剩下的 `node_modules` 约 170 MB，整包解压约 250 MB。

这为什么是 P0 的延伸：Gitee 单附件上限 100 MB，208.6 MiB 的 zip 只能切成三个分卷，让用户下载三份、用 `copy /b` 合并、再用 `certutil` 核对——对一个家庭用户来说这等于没有自动更新；单仓库 1 GB 的总容量大约只放得下四个版本。清单自己的估计是清掉之后还有约 140 MB，仍然要分卷。按上面的测量，清得再干净一些（arm64 的 70 MB、前端库的 85 MB、覆盖率目录的 12 MB 都算上），压缩后大致落在 100 MB 上下——**刚好有机会回到单个附件**，虽然余量很薄，需要实测。做法：

- 打包改成白名单：只带服务端真正 require 得到的包（express 及其中间件、better-sqlite3 的 win32-x64 二进制、ffmpeg、onnxruntime 的 win32/x64），而不是「全量复制再剪枝」。
- 或者更进一步，用 esbuild 把服务端打成单个 `server.mjs`（原生模块外置），包里就不再需要 tsx 与 esbuild，启动也不用每次转译。
- 压缩用更强的 deflate 实现（7-Zip 的 zip 模式），多要几个百分点的余量。

**人脸模型从一个在这台机器上到不了的地址下载。** `MODEL_PACKAGE_URL` 只有一个：`https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip`。实测这台机器访问它：`CONNECT` 建立后对端空响应（与上面 `github.com` 三次全败是同一回事）。重试 3 次后状态变成 error，「人物整理」停在 missing。没有备用地址、没有环境变量可换地址、设置里没有「导入模型」，README 的说法是「内网或离线机器需手动把这两个文件放进 data/models/」。对一个以国内家庭网络为读者、专门因为网络原因才选 Gitee 的项目来说，这条路径等于把人脸功能对目标用户关上了。

它并不难修，因为**绕开 `github.com` 就通了**：

- 把下载地址换成 API 资产端点 `https://api.github.com/repos/deepinsight/insightface/releases/assets/372348396`（带 `Accept: application/octet-stream`）。实测从这个网络：302 → `release-assets.githubusercontent.com` → **200，Content-Length 275,951,529**。`api.github.com` 和资产主机都通，只有跳板 `github.com` 不通。
- 按顺序尝试多个来源：API 端点 → 原地址 → `VIDEOVAULT_MODEL_URL` 之类的环境变量（给有镜像的企业内网）。
- 设置里加「导入模型 zip」，失败时的错误文案把这三条路写出来，而不是只留一句 missing。
- 顺手统一一下数字：README 写「约 16MB + 166MB」「约 190MB」「191MB」三处，代码注释写「~280 MB」，实际归档是 275,951,529 字节（263 MiB）。

## 六、P1：设置 PIN 之后立刻点该成员，会被 403 而不是弹 PIN 框

`153a092` 的提交说明自己承认了这条：「两次完整运行各败一条……`profile-switcher.tsx` 在重新读到成员列表之前就显示 is now PIN-protected，这个窗口里的点击会被 403 拒绝，而不是打开 PIN 提示。留给单独的改动。」

机理在代码里是清楚的：`commitPinSetup` 先弹 toast「"X" is now PIN-protected」，然后 `load()` **不 await**；此时 `state.profiles` 里该成员的 `hasPin` 还是 false。用户看到 toast 就去点它，`startSwitch` 走的是无 PIN 分支，请求发出去被服务端以 403「This profile is protected by a PIN」拒绝，界面只弹一条红色错误，PIN 框不出现。

今天空载下它没有复现（两遍全量 + 8 次重复都过）。我用一个临时脚本做了确定性复现：扣住设置 PIN 之后那次 `GET /api/profiles` 四秒钟，模拟机器忙或设备慢，然后在 toast 出现后立刻点击该成员。结果：

- 第一次点击：PIN 框数量 0，`/api/profiles/switch` 被发出并收到 **403**，错误 toast 就是「This profile is protected by a PIN」。
- 等列表读完再点一次：PIN 框数量 1，没有任何请求发出。

所以这不是测试的问题，是状态的问题。修法两步，都很小：

- 每个改动成员的写操作（建、改名、设/删 PIN、删）成功后**就地改写 `state`**（`hasPin: true/false`、增删数组项），再后台 `load()` 对账。窗口于是不存在，而不是变短。
- 兜底：`doSwitch` 收到「protected by a PIN」的 403 时，打开 PIN 框并保留用户刚才点的成员，而不是只弹一条错误——哪怕状态哪天又过期了，也不会把人挡在门外。
- 把上面那个扣住响应的场景写成 E2E（和 `90bb71f` 里扣住状态请求的写法一样），它现在就应该是红的。

## 七、P2：无窗口的包没有干净的停止方式

包里的 `README.txt` 第 3 条：「Stop it with Task Manager (node.exe), or run `taskkill /IM node.exe /F`」。两个问题：它会杀掉机器上**所有** `node.exe`；`/F` 是强杀，会跳过服务端已经写好的排空逻辑（`VIDEOVAULT_SHUTDOWN_DRAIN_MS`、SIGINT/SIGTERM/SIGBREAK 的优雅关停）。而启动器用 `shell.Run …, 0, False` 根本不开控制台，用户没有任何办法发 Ctrl+C。结果是：一份认真做了优雅关停的服务端，在交付形态下永远只能被硬杀——正在写的 HLS 分片、正在跑的批量任务、还在排空的请求都被拦腰截断（项目有批量 journal 补偿，但那是补救，不是停止）。

建议：加一个 host-only 的 `POST /api/shutdown`（带确认，走和其它主机操作一样的校验），包里多一个 `Stop VideoVault.vbs` 从本机调它，About 面板给一个「关闭服务」按钮，README 第 3 条改掉。

## 八、P2：上轮遗留、本轮仍未动

- 重映射的 `blocked` 状态仍然没有 E2E（没有任何用例真的搬动夹具目录）；「边移边删」仍只文档化，没有应用侧拦截。
- `test:all` 仍不包含 `release:check`——标签落后 19 个提交这件事，今天依然没有任何自动化的东西会拦它。
- 门禁对负载敏感（见第三节的重述）：本地跑 `test:all` 时同机不能有别的重活，否则 120 秒的文件级上限和 E2E 的连接重置会无辜变红。可以把 `server/duplicates.test.cjs`（74 条）这类重文件按主题再切一刀。
- 千行以上还剩三个：`video-player.tsx` 1309、`people-page.tsx` 1141、`store/index.tsx` 1040。

## 九、P3

- i18n 68 键 / 7 组件，范围已在语言设置里写明（Beta），本轮不变，继续接受为边界。
- Gitee 上有一条陈旧分支 `angelowang-gh-first-run-onboarding`（11-29），里面是一个 263 行的 `first-run-wizard.tsx`，从未并入 master；master 后来用 `video-grid.tsx` 里的欢迎卡走通了同一件事。留着只会让人以为有个没合的功能，建议删掉。
- `deploy/alerts.yml` 的 7 条规则如今被 `promtool test rules` 逐条验证过，但「真机上的 Prometheus 触发过一次」仍然没有——这要等 CI 作业第一次真跑（见第四节）。

## 十、建议顺序

1. **先修镜像身份**（半小时）：远端改到 `angelowang-gh/VideoVault`，`check-release` 接受「声明的镜像」，清单 8 处 URL 跟改；同时确认一条能推上去的网络路径。否则仓库建了、门禁也会在第一步倒下。
2. **给包减重**（半天到一天）：白名单打包，去掉 226 MB 的异平台 onnx、85 MB 的前端库、`.vite`、coverage；实测压缩后体积。若回到 100 MB 以内，Gitee 单附件直接可传，分卷那套就不需要了。
3. **建 v0.3.3 的 Gitee Release**：这一轮别再拖。先按第 2 步减重，再上传；减重没做完就按清单分卷。
4. **模型下载换源**（一两小时）：API 资产端点 + 环境变量 + 设置里导入；这条路在本机实测是通的。
5. **成员 PIN 竞态**（一小时）：就地改写状态 + 403 兜底 + 扣住响应的 E2E。
6. **停止方式**：`/api/shutdown` + `Stop VideoVault.vbs` + About 按钮。
7. 重映射 E2E；`test:all` 纳入 `release:check`；拆剩下的三个大文件。

## 十一、约定修订

- 上一轮加的第 15 条「写在 .github/workflows 不等于门禁存在」保留，并且这一轮被自己验证了一次：远端加了，仓库不在、跑不起来。
- **撤销**「退出码 0 不等于套件跑过（cancelled 必须失败）」这条里对 node:test 的指控——它本来就判失败。改为：门禁命令的退出码不要从管道末尾读；重套件不与其它重活并行。
- 新增两条，都来自这一轮的度量：
  - **发布物要装得进它要发布到的地方**：上传前对照宿主的单文件上限量一次体积。
  - **写死的下载地址要在目标用户的网络里实测可达**，一次 curl 的事；到不了就得给第二条路。
