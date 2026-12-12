# VideoVault 功能短板分析（第二十九轮）

分析时间：2026-12-11
基线：HEAD `b80c27c`，工作区干净，距第二十八轮文档 `2a3c7ca` 共 3 个提交。

本轮方法与以往不同：先并行做了六个方向的专项扫描（安全、数据完整性、性能与规模、前端 UX/i18n、发布运维、测试盲区），每条发现都回到原文核实行号后再写入。

## 一、本轮实测

- `npm run typecheck`：通过。`npm run lint`：0 错，仍是那 5 条已知警告。
- `npm run test:unit`：796 项，795 过 / 0 败 / 1 跳过，退出码 0（机器空载）。
- 组件 / 集成 / E2E 本轮未重跑：`b80c27c` 之后没有任何代码提交，第二十八轮在该提交时刻的验证（组件 70 文件 1289 用例全过、集成 74 项全过、双引擎 E2E 59 过 / 6 跳 / 0 败、PIN 竞态用例旧构建红）仍然有效。
- `node scripts/check-release.mjs` 本轮真跑了一次（只读，几秒）：EXIT=1，2 个问题——`tag v0.3.2 points at 9e5f6423ac71 but HEAD is b80c27c1b9fa`、`build-info.json was built from 92e52e9e329f but HEAD is b80c27c1b9fa`。这印证了第二十八轮的判断：标签落后这件事，今天依然没有任何门禁会自动拦，只有发版那一刻才会被看见。
- `release/` 产物核对见第三节：zip 与它的 `.sha256` **不是一对**。

一句话：代码侧继续全绿，第二十八轮点名的三件事全部按建议落地；但交付链路的「最后一公里」连续第五轮没走，而且这一轮发现本地的发版产物已经自相矛盾——zip 被重建了，校验和没跟上，版本号对应着三个不同的提交。

## 二、本轮已兑现（不再列为短板）

- **镜像身份**（`92e52e9`）：`check-release` 改为「Gitee URL 配 UPDATE_REPO、GitHub URL 配镜像常量」的主机配对，清单 8 处 URL 改正；HTTPS 四试一成，SSH over 443 通道配置落位（`~/.ssh/config` 的 443 重定向 + insteadOf，远端字面 URL 不变）。
- **包体与模型可达**（`173034f`）：打包改白名单（服务端依赖闭包 139 包、onnx 只留 win32/x64、618 个 `.d.ts`/`.map` 剪除、fluent-ffmpeg 卸载），解压 619 → 254 MB；7-Zip 压缩后 zip 98,960,321 字节（94.4 MiB），**Gitee 单附件一次过线**；模型下载改三级换源（GitHub API 资产端点 → release 直链 → `VIDEOVAULT_MODEL_URL`，README.md:143 已如实记载），设置页有「Import zip」。上轮两条 P1 完整落地。
- **成员 PIN 竞态**（`b80c27c`）：每个改动成员的写操作成功后就地改写 `state`，`doSwitch` 收到 PIN 403 时兜底打开 PIN 框；扣住 `GET /api/profiles` 四秒的 E2E 落地（旧构建红、双引擎绿）。unit 792 → 796。

## 三、P0：发版的最后一公里——现在连本地产物都自相矛盾了

Gitee `releases/latest` 仍是 404、`releases` 仍是 `[]`。这是第五轮。应用内「检查更新」读的就是这个接口（`update-check.ts:6-7`），所以 v0.2.0 以来它从未成功过——这不是代码缺陷，是发布动作没做完。v0.3.0 / v0.3.1 连本地产物都没有。

GitHub 侧，上一轮说「仓库不存在」，本轮把诊断推进到了确切的一步：`ssh -vT git@github.com` 显示配置正确（走 `ssh.github.com:443`）、本机密钥**确实报给了对端**（`Offering public key: ~/.ssh/id_ed25519 SHA256:FffUTs6O…`），然后被拒。也就是说：**公钥还没有加到 `angelowang-gh` 账号上**，建仓/加钥这两个用户侧动作至今未做。卡的不是网络、不是配置，是这两步。

更要紧的是本地 `release/` 已经自相矛盾：

- `VideoVault-v0.3.2-win-x64.zip` 是 12-10 22:22 用减重后的打包脚本重建的（98,960,321 字节），但旁边的 `.sha256` 还是 11-29 16:10 的旧文件：sidecar 写 `bf7189c4…`，zip 实际是 `32f8bce6…`。谁拿这份校验和验包都会失败（对照组：v0.2.0 的 zip 与 sidecar 实测一致）。
- `build-info.json` 记录 `92e52e9`，当前 HEAD 是 `b80c27c`——**这个包里没有 PIN 竞态修复**。
- 版本号 0.3.2 现在对应三个提交：标签 `9e5f642`、包 `92e52e9`、HEAD `b80c27c`。
- 这个 12-10 的 zip 已经包含 CHANGELOG `[Unreleased]` 的全部内容——而该段已有 769 行，含 6 条 Security 修复（四个写端点同源门、trash host-only、LAN 信任撤销等）。这正是 `release-checklist.md` 自己写的前置条件「`[Unreleased]` 里没有本次要发的内容」要防的事故：若它被挂上仓库里那份旧 `.sha256` 上传，用户校验必败；若挂重算的 `.sha256`，用户拿到的 "0.3.2" 和 `v0.3.2` 标签描述的是两套代码。
- 附带发现：两份 `.sha256` sidecar 都是 CRLF 行尾（`release-windows.mjs:115` 的 `\r\n` 与 workflow 里 PowerShell 的默认行尾），`sha256sum -c` 在 Git Bash/WSL/Linux 下直接 `FAILED open or read`。与 checklist 里「无论从哪个宿主来都按同一种方式校验」的意图相悖。

修法是一套动作，不是多套：

1. `[Unreleased]` 改题 `## [0.3.3] - <日期>` → bump `package.json`/`package-lock.json` → 两份 compose 的镜像标签改 0.3.3。
2. 在版本提交上打附注标签 → `npm run release:win`（它会重算并覆写 `.sha256`，且尾部完整跑一遍 `check-release --require-tag`）。
3. 建 Gitee Release（选标签、贴 release notes、传 zip + sidecar），在另一台机器验证 `releases/latest` 返回 `tag_name`、About 面板提示新版本。
4. 同一时刻做 GitHub 的两步：账号上添加 `id_ed25519.pub`、建空仓 `angelowang-gh/VideoVault`，然后 `git push github master --tags` 首跑 CI。

顺手修：sidecar 写 LF（脚本去掉 `\r`、workflow 用 `WriteAllText`），重建产物时必须连 sidecar 一起重算（见第九节约定）。

## 四、P1

### 4.1 生产依赖带着 7 个已知漏洞，其中一个是 critical，且全部有非破坏性修复版本

`npm audit --omit=dev`：`proxy-addr 2.0.7`（**critical**，CVE-2026-90711 / GHSA-jqcg-44mw-7w3h，IPv4-mapped IPv6 子网信任导致的 IP 欺骗，补丁 2.0.8）、`body-parser 1.20.8`（high，压缩请求体尾随字节 DoS，`app.ts:173` 全局解析每个请求，LAN 内可远程触发）、`qs`、`react-router 7.18.3`（3 条 high，SSR 路径为主）、`source-map-js`、`postcss-selector-parser`。

proxy-addr 恰好压在本项目的信任边界地基上（`access.ts:43` 的 `isLocalControlRequest` 与 `clientKey:236` 都用 `req.ip`）。本项目用跳数信任（`server-config.ts:33-37`，不设子网），公告里的攻击条件**在本配置下不可达**——但「host/LAN 判定的地基依赖一个挂着 critical 公告的版本」本身就是短板，何况全部修复都是 semver 兼容的 minor/patch 提升。修法：`npm audit fix --omit=dev` + 回归一次，并把 `npm audit --omit=dev` 加进 `check-release`，让「带着已知漏洞发版」从此变成门禁问题。

### 4.2 Dockerfile 完全没跟上 173034f 的减重

`Dockerfile:16-17` `npm ci --omit=dev` 后整棵 `node_modules` 原样进运行时（`:46`），而 Windows 包同一份 lockfile 已经剪掉：服务端一行不 import 的前端库（lucide-react 34 MB、hls.js 32 MB、react-dom 4.4 MB…合计约 85 MB）、onnx 非 `linux/x64` 的全平台二进制、better-sqlite3 其他 prebuild 与 gyp 源码——合计约 340 MB 纯浪费进镜像。对国内 NAS 用户是拉取/构建/存储的重复开销，也违背了「包里只带服务端真正加载的东西」这条刚立的原则。修法：runtime 层复用 `package-windows.mjs:130-241` 的同一份白名单思路（lockfile 闭包 + onnx 只留 `linux/x64` + 剪 `.d.ts`/`.map`），Windows 包那两道「加载探针」也可以搬进 Dockerfile 做 `RUN` 自检，防止剪漏。

### 4.3 手机顶栏溢出：根因钉死了（已报两轮，本轮给出确切代码位置）

`topbar.tsx:36` 的 header 只有 `flex h-14 items-center gap-4 px-6`——**无换行、无溢出处理**。三层叠加：右侧按钮组（`:77`）里 `Add Folder` 带全尺寸文字、`Select` 带文字、`ProfileSwitcher` 未传 `compact`（播放器头部已经这么用，`player-header.tsx:46`），flex 子项 `min-width:auto` 加上按钮基类的 `whitespace-nowrap` 使它们不可收缩；`Shuffle` 文字有 `hidden xl:inline`（`:118`），前两者没有；左侧搜索框容器（`:49`）无 `min-w-0`。375px 视口下合计约 800px 内容，被 `App.tsx:126` 的 `overflow-hidden` 整体裁掉——被裁掉的元素**既不可见也不可点，无任何替代入口**（侧栏底部只有 Settings）。手机用户无法添加文件夹、无法切换家庭成员、看不到当前成员——家庭共享的核心操作不可达。修法（组合拳）：header 加 `flex-wrap` 或改两行；搜索框容器 `min-w-0`；`Select`/`Add Folder` 文字 `hidden sm:inline`；ProfileSwitcher 传 `compact`；低频按钮收进「更多」菜单。

### 4.4 模型下载的故障路径，一行测试都没有

grep 全部测试目录：`downloadModels / DownloadError / VIDEOVAULT_MODEL_URL / downloadArchive` **0 命中**。`face-pipeline.test.cjs` 把 model-import 的坏 zip / 缺文件 / 成功导入都测了（那半覆盖良好），但 173034f 刚建的换源主链路是裸奔的：三次重试序列、`retryable` 分类、`.part` 半截文件清理、并发去重（注释自己写了「两个并发下载会交织成坏 zip」）、登录即自动 kick 下载（`people-engine.ts:24`）——全是关键故障路径，一次回归就把人脸功能静默关掉，没有任何测试会红。对一个「目标用户网络恰好到不了默认源」的功能，这条路径就是功能本身。修法：`downloadArchive` 注入 fetch（照 `opensubtitles.test.cjs` 的 `load(fetchImpl)` 模式），补重试序列 / 不可重试即停 / 并发 join / 坏 zip 清理；HTTP 层补 `POST /api/faces/engine/model-download` 的 force 语义与并发 409。

### 4.5 三个主标签页没有任何浏览器级验证

people / collections / history 在 `e2e/` 里 0 命中。服务端 face 测试很厚、组件测试也有，但 1141 行的 `people-page.tsx`、`collections-page.tsx`、`history-page.tsx` 从未在真浏览器里跑过——双引擎、移动视口都没有。每 tab 一条冒烟即可：people 走「聚类 → rename → merge-review」，collections 走「建 → 加视频 → 删」，history 走「记录 → 清空」。people 优先（最大文件 + 唯一带 280MB 模型依赖的页面）。

## 五、P2

### 5.1 请求日志把长效凭据原样落盘

`app.ts:128` 用 `req.originalUrl` 记请求行。分享流 URL 自带最长 **30 天**有效的 token（`share.ts:397`），HLS 每个分片 URL 带 2 小时 token（`hls-playlist.ts:282-299`）——全部明文进 `data/logs/server.log`。诊断导出有脱敏（`diagnostics.ts:19-26` 的 SECRET_PAIR_RE），静态日志没有，而日志恰恰是最容易被误发、被同步、被同机用户读到的。auth.json 只存哈希，日志里却是活凭据。修法：请求行只记 `req.path`（打掉 query），或统一 `token=` → `token=<redacted>`；旧日志轮换后自然干净。

### 5.2 跨盘移动的崩溃窗口没有恢复路径，journal 还被无条件清除

`library-reconcile.ts:92` 的启动补偿只认「源已消失」的项，`:118` 无论补偿与否都 `clearBatchMove`。而 `moveVideoFile` 跨盘是三步（`scan.ts:790-798`）：copy → verify → rm。断电落在 copy/verify 之间时 `to`、`from` 都在——不匹配过滤条件，journal 被清，**永远不会再补偿**；半截副本随后被扫描收录（`scan.ts:377-387` 只看扩展名和 stat，无完整性检查）成为必坏的新条目。修法：补偿对「两份都在」加分支——journal 里记录了 size，相等且 verify 可复算则视为移动完成（删源 + migrate），不等则删掉部分副本；两种结论落定后才清 journal。补一条「两份都在」的恢复测试。

### 5.3 `data/face-frames/` 崩溃残留三不管

帧目录只在单次 job 的 `finally` 里删（`face-pipeline.ts:630`），taskkill /F 和断电都会跳过它。启动清扫、cache 统计（`data-cache-stats.ts:42-68`）、孤儿报告（`library-orphans.ts:63-88`）都不看这个目录；单视频帧集（72 帧 × 1152px）可达数十 MB，多次强杀无上限累积。修法：帧目录只在 job 生命周期内有效，重启后无合法消费者——`onListening` 清扫序列里加一次全量 rm（保守可只删 mtime > 1h 的）。

### 5.4 探针回填期，查询窗口重拉被放大成持续负载

`meta-backfill.ts:16-17`：每 15s 探测 4 个缺元数据的视频——一万条的库要连续探测约 **10.4 小时**，每次落库都 bump metaVersion。客户端 5s 轮询发现变化后，查询模式走整窗重拉（`store/index.tsx:753-763`），`refetchQueryWindow` 按已加载行数循环（`guard < 40` × 每页 500）——一万条窗口 = 每设备每 15 秒 20 个请求，且 memo（TTL 2s，key 含 metaVersion）在回填期平均 3.75s 失效一次，每页都重付全库 filter+sort+census。多设备在线时弱 NAS 上翻页变卡。修法：服务端在 backfill 批次写完后合并为一次 bump（或 delta 标注 `source: 'probe-backfill'`），客户端对纯探针来源跳过窗口重拉——网格本就有 meta-delta 就地补丁，行内容会自己收敛。

### 5.5 前端 store：单一 Context、内联重建、无 memo

`store/index.tsx:1010-1032` 的 Provider value 是每次 render 新建的内联对象，全仓 32 个文件 `useApp()`——包括每张卡片和缩略图，任意状态变化全体 re-render；`computeView` 刻意每 render 跑（`derive-view.ts:115-117`），全量加载后 census 遍历全部视频；客户端搜索谓词无缓存（`:37-55`，服务端孪生实现有按行缓存）；`VideoCard` 无 `React.memo`；`seriesIndex` 每次 videos 身份变化全量重建。万条库 + 回填期 delta 高频到来时，老机器输入卡顿。修法四件：value 拆分或 selector 订阅、卡片/缩略图 `React.memo`、移植按行搜索缓存、topbar 输入加 150-200ms 本地防抖（网络防抖已有）。

### 5.6 MKV/AVI 首播要等整文件 remux 完才出第一帧

快路健康（mp4/h264 Range 直读；HEVC 走 HLS 边转边放），但 legacy 容器走 `?remux=1` 是**全有全无**：`-movflags +faststart` 要求完整两遍写（`remux.ts:95-137`），4GB MKV 首帧前要干等 20-60s，只有 "Preparing a compatible stream" 覆盖层；并发上限 2，第二个排队。家庭混合格式库（NAS 常见 MKV）每部片第一次点开都如此。修法：remux 加 fragmented-MP4 快路（`frag_keyframe+empty_moov` 单遍写，前几个 fragment 落盘即开始流式响应），后台再补 faststart 缓存版；或先 remux 片头 N 秒出画面、其余后台补全。

### 5.7 每次启动都在做不必要的工作

`npm start` → `serve` → **每次先 `vite build` 全量重建前端**再起服务（实测 dist 1.8MB，构建 10-30s）——源码用户的日常启动被无谓拉长一个量级。打包形态则每次进程冷启动由 tsx 现场转译 132 个文件 / 35,789 行 TS（+1-3s），`Start VideoVault.vbs` 以 30s 超时轮询健康检查。修法：`start` 在 dist 已存在时跳过 build（或提供 `start:fast`）；打包形态用仓库里已有的 esbuild 方案（`server-bundle.cjs`）产出单文件 `index.cjs`，启动免转译。

### 5.8 前端兜底与可访问性（三条）

- **只有一个全局 ErrorBoundary**（`main.tsx:35-38`）：9 个懒加载路由页与 PlayerPage 均无页级 boundary，任何一个页面的渲染错误或 chunk 加载失败会把整屏导航替换成错误页。播放页是用户停留最久的页面，最需要局部兜底。组件现成，各包一层即可。
- **Tab 状态不进 URL**（`App.tsx:38`）：只有 settings 有深链恢复，其余 8 个 tab 是纯内存 state——从 History/People 点开视频，后退/刷新一律落回 Videos，筛选还在、上下文丢了。把 `?tab=` 推广 settings 已有的双向写回即可。
- **模态与键盘可见性**：ProfileSwitcher 的 PIN/重命名模态（`profile-switcher.tsx:230-275, 371-389`）是自制覆盖层，无焦点陷阱、无 Esc、无 dialog 语义——而项目里 `use-modal-a11y` 已有 6 处在用、原生 `<dialog>` 已有 15 处在用，这是遗漏不是约定；成员菜单与智能筛选的行内按钮 `opacity-0` 只认 hover（`:298`、`smart-filters.tsx:119`），键盘聚焦时按钮连同焦点环一起隐身（`collections-page.tsx:282-284` 有正确写法可抄）；顶栏 grid/list 切换（`topbar.tsx:97-101`）纯图标无 accessible name（同排其它按钮都有）。

### 5.9 测试盲区（本轮清点）

- **`GET /api/videos/meta-delta` 服务端零测试**：多标签页/跨成员实时收敛的核心协议（`reset`/`metaVersion`/增量行），store 测试把它整个 mock 掉，HTTP 层一条没有。补 since 边界、reset 时机、version 单调、delta 只含变更行。
- **零覆盖端点共 8 个**（逐条验证过）：`POST /api/library/refresh`（import/restore 的后续回扫靠它）、metadata-online 的 cancel、subtitles online 的 search/download（HTTP 层）、`faces/engine/recluster` 的 HTTP kickoff、`faces/engine/model-download`（见 4.4）、`/dlna/connection-manager.xml`、meta-delta（见上）。
- **运行期并发零用例**：batch-move 是 202 后台任务，与 batch-delete/导入/成员切换并存的用例一条没有；「边移边删」仍是应用侧无拦截、测试也没有（文档已如实声明现状）。
- **`hls-playback.spec.ts:142,165` 违反自家固化的 SW 约定**：`page.route` 拦 `/video-stream/**`、`/hls/**` 时没有 `serviceWorkers: 'block'`——members/duplicates 都写了注释加 `test.use`，这两条失败路径用例可能因错误的原因通过。补上即可。
- **app-data 导入/导出的 UI 路径无 E2E**：db 备份那半有真回滚的好用例，但「导出下载 → 换机 → 导入」这条自托管用户的迁移主路径从未在真浏览器走过。
- `use-hls.ts` 真实覆盖 36.8%（lcov）、`api.ts` 38.1%，无直接测试文件——hls.js 集成、清晰度阶梯、decode-failed、状态轮询都在这一个 hook 里，vitest 阈值靠平均分掩盖了它。

### 5.10 门禁集合缺口

`test:all = typecheck && lint && test && build && test:e2e && smoke`：**`release:check` 不在内**（只在 `release:win` 和 CI 里跑，所以「标签落后 23 个提交」走到今天才被看见）；`alerts` 作业 CI-only（可接受，checklist 注明即可）；**`typecheck:e2e` 是孤儿**——`package.json:20` 定义了它，但 test:all、CI、release.yml 无一处运行，e2e 目录的类型错误只能靠 Playwright 运行时炸出来。修法：test:all 追加 `check-release --skip-package` 与 `typecheck:e2e`（两者只读、秒级）。

### 5.11 Windows 包的升级路径没有文档化

应用内「检查更新」只有跳转链接（`about-section.tsx:113-128`），无下载+替换。zip 顶层目录名带版本号，新版本解压出**另一个目录**，而运行数据默认就在包目录内的 `data/`（README.txt 第 2 条）——用户不搬 `data/` 等于重装；只拷 `videovault.db` 单文件还有 WAL 风险（README.md:358 自己警告过）。README 与包内 README.txt 均无「升级」字样。修法：两处加升级小节（停止旧版 → 解压新包 → 整体移入 `data/` → 启动；models/ 在 data/ 内随迁）；中期可把数据目录默认写到包外。

### 5.12 文档与示例漂移

- `README.md:176`：「本仓库唯一的远端是 Gitee」——双远端（Gitee + GitHub 镜像）12-10 起就是现实，同句内部都自相矛盾（前半句承认 release.yml 在 GitHub 跑）。
- `release-checklist.md:168`：「两份 workflow 自写下以来没有在任何宿主上执行过」——已被 `6629356`（让门禁在 GitHub runner 上通过）与 `153a092`（promtool 用例跑过并抓到真问题）证伪，按它自己要求的格式补记。
- `.env.example` 缺 8 个 server 实际读取的变量：`VIDEOVAULT_MODEL_URL`（README 首推国内用户设置的变量竟然不在示例里）、`VIDEOVAULT_BACKUP_HOOK`、`VIDEOVAULT_BACKUP_KEEP/_ENCRYPT/_PASSPHRASE`、`VIDEOVAULT_RECYCLE_BIN_ROOT`、`VIDEOVAULT_OPENSUBTITLES_BASE_URL`、`HTTP_PROXY`（代码同时读它与 HTTPS_PROXY，文件只写了后者）。反向核对无多写。
- 模型体积数字仍未统一：README 两处「约 16 MB + 166 MB」与两处「约 191MB」并存（`~280MB` 已修）；实测解压后统一成一个数。

## 六、P3

- **安全**：`projectRawVideo` 把服务器绝对路径下发给 viewer 与免密 LAN（`library-query.ts:280`），`GET /api/video-duplicates`（`duplicates.ts:472-482`）完全无守卫也带路径——与第 25 轮收掉 `/api/trash` 的同一标准不一致；本地 compose 免密 + 端口发布到全网卡 + `TRUST_LAN=1`（注释承认是显式决定），LAN 上每台设备默认是 manager，至少在 compose 顶部加一行醒目提示或给出 `127.0.0.1:` 绑定的免密变体；CSP `script-src 'unsafe-inline'`（`app.ts:21`，起因是主题预绘制内联脚本）——加 nonce 后去掉，恢复 XSS 纵深。
- **可靠性**：孤儿 ffmpeg 清扫 `process.platform !== 'win32'` 直接 return（`index.ts:463-464`），裸机 Linux hard-kill 后无人管；`waitForPendingAutoBackup()` 已实现但 `shutdown()` 不调用，SIGTERM 落在拷贝中途会留下 staging 文件最长 24h；移除扫描路径后该路径全部元数据立即沦为可「一键清除 + 从备份擦除」的孤儿且显示为裸 id（`library-scan-paths.ts:324-331` + `library-orphans.ts`）——至少给「属于刚移除路径」的项加警示分类；duplicates resolve 的数据合并在删除事务之外先行持久化（`resolve.ts:131`，失败后 keeper 带上 donor 的标签而 donor 还在，重试幂等，属一致性瑕疵）；32 位路径哈希碰撞的「字典序第一」归属会因目录重命名翻转（`scan.ts:54-59`，概率低）。
- **性能**：全部人脸描述子（512 维浮点）常驻内存（`data-core.ts:233-245`），万条库 + 人脸全开约 100-300MB RSS——留在 SQLite 按需加载即可；二字中文搜索永远走不到 FTS5（`data-search.ts:184` 的 `length < 3` 早退），家庭场景二字词极常见；跨盘移动的全量逐字节校验是 2× IO（注释写明是防截断拷贝删唯一源的刻意取舍，可给「快速校验」开关）。
- **前端**：音量/静音不持久化（倍速有）；播放器菜单声明 `aria-haspopup="menu"` 但无 menu 语义与方向键导航；搜索框把整段查询语法当 accessible name 朗读；半透明徽章 10px 小字叠在不可控底图上；除 Videos 外的页面无滚动恢复。
- **测试**：「主 db 损坏 + 存在好备份 → 启动自动恢复」分支无直接测试（`data-core.ts:535-568` 的链，现有用例只测文件消失与 staging 损坏；app-data 侧有对应用例可照抄）。
- **运维杂物**：陈旧分支 `angelowang-gh-first-run-onboarding` 仍在（本地 + Gitee）；根目录 20 个 `screenshot*.png` 约 20MB 与 `tmp-unit-test.log` 可手动清（`.gitignore` 覆盖确认无恙）；`node:22-bookworm-slim` / `caddy:2-alpine` 浮动标签在 Node/Caddy 大版本内漂移；`update-check` 对 pre-release 按 0.3.0 计（项目从未发 rc，风险在未来）。

## 七、遗留与待用户定（现状更新，不展开）

- **i18n**：字典仍 69 键，本轮实测硬编码合计约 **627 处 / 50 文件**（JSX 文本 229/47 文件、toast 189、title 124、aria-label 61、placeholder 24；上轮口径 544 处/51 文件）——语言切换落盘与首帧实现无缺陷，是覆盖面本身待收敛。收敛 vs 收尾仍待你定；若收敛，第一批扩 toast + 空/错误态 + 顶栏卡片动作词约 150 键可覆盖日常可见面 80%。
- **停止方式**（第二十八轮 P2 原样）：包内 README.txt 仍是 `taskkill /IM node.exe /F`（误杀全部 node.exe、跳过优雅 drain）；`/api/shutdown` 不存在；`一键启动方案.md` 自称「已实施」但其承诺的 stop/autostart 脚本不存在。最小修法：包内生成 `Stop VideoVault.vbs`（netstat 找 3001 的 PID 后按 PID 杀），文档改口径「部分实施」。
- **门禁负载敏感**：未动；`duplicates.test.cjs`（74 条）重文件未拆。
- **千行文件**：`video-player.tsx` 1309、`people-page.tsx` 1141、`store/index.tsx` 1040——本轮 5.5 的 store 拆分可与拆文件合并成一件事。
- **Prometheus 告警真机触发**：仍要等 CI 首跑。
- **重映射 `blocked` E2E、元数据管线、平台交付（mac/linux）、FTS5、离线分片**：维持后续。

## 八、建议顺序

1. **v0.3.3 发版 + GitHub 两步**（半天，操作为主）：第七节第三节那套动作一次走完——这是连续第五轮唯一真正挡住用户升级的事，其它一切修复的交付都以它为前提。
2. **`npm audit fix --omit=dev` + 门禁加 audit**（半小时）：七条漏洞归零，critical 的地基补上。
3. **Dockerfile 减重**（半天）：复用打包白名单，两道探针搬进 `RUN`。
4. **手机顶栏**（半天）：flex-wrap + min-w-0 + 响应式隐藏 + compact，四行 className 级改动。
5. **模型下载测试 + 三 tab 冒烟 E2E**（一天）：把「换源是唯一生路」的功能钉进测试网。
6. **跨盘移动崩溃恢复 + face-frames 清扫**（一天）：两条 P2 数据完整性补齐。
7. **性能四件**（按需排期）：回填放大 → store 拆分（连同千行文件）→ remux 渐进首帧 → start 免重建。
8. **收尾**（一两小时）：请求日志脱敏、`.env.example` 补 8 变量、README/checklist 三处漂移、sidecar LF、test:all 补两个孤儿门禁。

## 九、约定修订

在第二十八轮三条之上，本轮度量再添三条：

- **重新打包必须连 sidecar 一起重算，发版前在干净目录核对一次**——本轮 zip 与 `.sha256` 失配就是「产物被重建、元数据没跟上」的实锤。sidecar 一律写 LF，`sha256sum -c` 是发版清单里唯一可信的校验动作。
- **减重原则跟着交付形态走**：Windows 包剪掉的，Docker 镜像同样剪；白名单应只有一份事实来源。
- **故障路径要有直接测试才算交付**：换源、重试、并发去重这类「只在坏事发生时才走到」的代码，没有测试就等于对目标用户不存在——这是第 27 轮「写在 workflows 里不等于门禁存在」在运行时的对偶。
