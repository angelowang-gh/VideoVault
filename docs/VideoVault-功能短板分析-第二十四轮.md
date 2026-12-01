# VideoVault 功能短板与交互缺陷分析（第二十四轮）

> **评估基线**：`4793cb5`（`feat(settings): split Common/Advanced, add search + deep link, tier confirmations by risk`），
> 版本号 **0.3.2** 已写入 `package.json` 与 `CHANGELOG.md`，但 git 标签仍停在 `v0.3.1`。
> **方法**：对照第二十三轮与 2026-11-29 推进方案逐项复核代码与提交，抽查前端交互、服务端安全、
> 测试覆盖、发布链路与文档。结论只写有证据的部分；已修复项不再列为短板。
> **格式**：正文 + 小标题 + 列表，无表格。本轮侧重点是**上一轮改造引入的新缺陷**、**交付未闭环**与
> **安全/可观测性死角**。

---

## 0. 一句话结论

第二十三轮的交互改造大多已落地：设置页「常用 / 高级」分流与搜索、L0/L1/L2 确认分级、
Chromecast 进度回写、`release:check` 版本门禁、覆盖率门槛抬到 96/88/92/96。
但改造本身带来了新的可复现缺陷（**设置深链冷启动失效**、**字幕控件被弹层遮罩挡住**、
**设置 E2E 与默认分区矛盾**），而 v0.3.2 **仍未打标签、当前 `release:check` 直接失败**。
残余硬缺口集中在四处：**交付断链、四个写端点缺少同源写保护、i18n 半成品、
指标与告警基线缺失**。短板已从「缺功能 / 缺测试」转为「改造后的回归防线不足 + 交付节奏」。

---

## 1. 相对上一轮的进展确认

**已完成（不再重复列为短板）**

- L0/L1/L2 确认分级：`meta-editor.tsx:53-69` 单视频打标直接生效 + Undo toast，
  `toast.tsx:40-58,107-117` 提供 7 秒撤销；批量与危险操作仍保留强确认。
- Chromecast 进度回写：`use-chromecast.ts:74-98,202-273` 每 5 秒读 receiver 时钟，
  在 `video-player.tsx:649-661` 接入；默认开启开关见 `use-cast-progress-enabled.ts:9-23`。
- 设置页分区拆分与搜索：`settings-nav.tsx:28-48,75-172`、`settings-modal.tsx:60-63,107,141-144,165-227`。
- 发版一致性门禁：`scripts/check-release.mjs`、`release:win` 前后两次校验。
- 覆盖率门槛：`vitest.config.ts:210` 为 96/88/92/96；`coverage/` 实测 99.46/91.31/95.78/99.46。

**部分完成（本轮继续跟踪）**

- 设置深链：面板内支持 `?settings=`，但冷启动路径会先删参数（第 3.2 节）。
- i18n：字典增至约 63 键，调用者仅 6 个组件（`i18n.ts:15-91`），入口仍未标注覆盖范围。
- WebKit 离线：0.3.1 加了警告标签，但「保存离线」语义与非 Chromium 主按钮未改（第 5.2 节）。

**未动（本轮继续跟踪）**

- `v0.3.2` 未打标签、未发 Release；`release-notes.mjs` 不存在；`release.yml` 仍用 `body_path: CHANGELOG.md`。
- `profile-switcher.tsx:67-78` 仍 `window.location.reload()`；无「不是账号」脚注。
- `e2e/mobile.spec.ts:7` 仍只有 1 条用例；设置导航在手机视口隐藏。
- 大体量文件继续增长：`video-card.tsx` 1282、`video-player.tsx` 1253、`people-page.tsx` 1141、
  `server/core/data.ts` 2488 行。

---

## 2. P0 — 交付断链：修复在代码里，用户拿不到

**现象**

- `package.json:4` 为 `0.3.2`，`CHANGELOG.md:47-157` 有完整 `[0.3.2]` 段落（含 Windows 回收站还原、
  多轨 HLS 冷重启、重复页窗口外成员、Chromecast 进度四类真实故障修复），但 `git tag -l` 只有
  `v0.2.0`/`v0.3.0`/`v0.3.1`，远端（Gitee 为唯一 origin）同样没有 `v0.3.2`。
- `release.yml:5-7` 仅在推送 `v*` 标签时触发；`update-check.ts:6-7` 读 Gitee latest release，
  0.3.1 用户永远收不到升级提示。
- 本轮实测 `npm run release:check` **失败**：`release/VideoVault-0.3.2-win-x64/build-info.json`
  记录 commit `9e5f642`，当前 HEAD 为 `4793cb5`（其后的 `[Unreleased]` 工作）。磁盘上的 zip 是旧提交的产物。
- `check-release.mjs:104-114` 把「缺标签」当作 note 而非失败；`check-release.test.cjs:124-141`
  也没有缺标签用例——门禁自称「证明版本处处一致」，却允许发布根本不存在。
- `release.yml:58-60` 用 `body_path: CHANGELOG.md` 当发布说明，会把 `[Unreleased]` 与全部历史
  当成 0.3.2 的「新特性」；`scripts/release-notes.mjs` 仍不存在。
- `npm run release:check -- --skip-package` 在 PowerShell 下参数未透传（CI 的 Windows pwsh 用同一写法），
  快速校验可能意外变成严格校验。
- 唯一远端是 Gitee，`release.yml`/`ci.yml` 只对 GitHub 生效，自动化实际处于休眠状态。

**影响**：用户仍在正式包里撞上已修复的回收站 500；发布说明失真；修好的功能无法被验证和分发。
这是交付故障，不是体验优化。

**办法与方案**

1. 在版本准备提交 `9e5f642` 上打 `v0.3.2` 标签；重新 `npm run release:win`，再跑一次完整 `release:check`。
2. 给 `check-release.mjs` 增加 `--require-tag` 模式，`release:win` 与 CI 默认启用；把缺标签纳入失败分支测试。
3. 把 `release-windows.mjs:79-102` 的 `sectionBody()` 抽成 `scripts/release-notes.mjs`，
   `release.yml` 改用 `body:` 输出当前版本段落；同步更新 `docs/release-notes.md`。
4. `release.yml:33` 改为直接调用 `node scripts/check-release.mjs --skip-package`，绕开 npm 参数透传差异。
5. 写 5 步 Gitee 发版 checklist（打标签 → 上传 zip/sha256 → 粘贴版本说明 → 另一台机验证更新检查 → 回收站往返）。
6. 补 Gitee Go 流水线或记录「标签镜像到 GitHub」步骤；否则 CI 与镜像发布永不运行。

**验收**：`v0.3.2` 标签存在；`release:check` 通过；About 与检查更新显示 0.3.2；干净 Windows 机器完成
「检查更新 → 下载 → 解压 → 启动 → 回收站还原」全流程。

---

## 3. P1 — 本轮改造引入的可复现缺陷

### 3.1 字幕偏移 / 字号 / 背景控件被全屏遮罩挡住

**证据**：`controls.tsx:309-312` 打开后渲染 `fixed inset-0 z-40` 点击捕获层与 `absolute z-50` 菜单；
菜单在 `:404` 结束，而 Offset / Size / Background / Upload 块在 `:405-440` 是它的**兄弟节点**，
渲染在正常文档流中（无 z-index）。

**缺陷**：这些控件位于 z-40 遮罩之下。点击 `−0.5s`、`M`、`Background` 或「Upload subtitle file」会先命中
遮罩，把菜单关掉，设置永远改不了。这是字幕增强功能的实际不可用，不是样式瑕疵。

**办法**：把 `:405-440` 整块移进 `:312-404` 的绝对定位菜单内（在 `:404` 之前），或给它独立的
`z-50` 容器并置于遮罩命中区之外；补一条组件测试：打开字幕菜单 → 点击 `+0.5s` → 断言 offset 变化且菜单未关闭。

### 3.2 `?settings=<section>` 在冷启动失效

**证据**：`App.tsx:33` 的 `tab` 初始为 `'videos'`；`:115-152` 只在 `tab === 'settings'` 时挂载 `SettingsPanel`；
`:82-87` 在 `showSettings` 为 false 且 URL 带 `settings` 时直接删除该参数。面板自身在
`settings-modal.tsx:54,79-86` 才读取参数——但它必须先被挂载。

**缺陷**：直接访问 `/?settings=access` 时，参数在面板挂载前就被清掉，深链永远打不开；
`CHANGELOG.md:16-21` 宣传的「设置分区可深链」在真实应用中不成立。单测直接渲染面板
（`settings-modal.test.tsx:56-64,180-189`），绕过了 `App`，所以没发现。

**办法**：在 `MainPage` 初始化时读取 `SETTINGS_QUERY_KEY`，若存在则设 `showSettings=true`、`tab='settings'`
并让面板消费；把 `:82-87` 的清理限定为「面板曾打开且现已关闭」。补一条 App 级 E2E：冷启动打开深链断言落到对应分区。

### 3.3 设置 E2E 与新的「高级默认折叠」互相矛盾

**证据**：`e2e/settings.spec.ts:10-15` 进入设置后直接断言 `Derived caches`、`Rebuild missing thumbnails & shots`、
`Database backups`；这些位于 `cache-section.tsx`，其分区在 `settings-nav.tsx:36` 标为 `tier: 'advanced'`，
高级默认关闭（`settings-nav.tsx:67-69`、`settings-modal.tsx:60-63`）且未挂载（`settings-modal.tsx:165-227`）。
`playwright.config.ts:29-36` 没有预置存储状态。

**缺陷**：干净浏览器上下文下这些元素不存在，用例必然失败；同时新的分层 UI 没有任何 E2E 覆盖。

**办法**：先断言「常用」四项存在，再展开高级（或等 3.2 修好后走深链）检查缓存统计；把设置分层纳入 E2E。

### 3.4 首启「Set a password」CTA 落到错误分区

**证据**：`security-banner.tsx:64-69` 只调用 `setShowSettings(true)`，没有带 `settings` 参数；
面板默认分区是 `'folders'`（`settings-modal.tsx:54-55`）。

**缺陷**：用户点「设置密码」被扔到「视频文件夹」，还要自己找「Access Password」；与首启引导目标相反。
（欢迎卡的文件夹入口是正确的：`video-grid.tsx:398-447` 直接调用 `addScanPath()`。）

**办法**：打开面板前写入 `settings=access`；`video-grid.tsx:433-435` 的「Advanced: add by path」写入
`settings=folders`；在 `security-banner.test.tsx:39` 增加参数断言。

---

## 4. P1 — 安全：写保护不一致，LAN 信任单向

**现象与证据**

- 四个改变状态的端点没有 `isTrustedWriteRequest(req)` 同源写校验：
  `POST /offline-prepare`（`offline.ts:69-73`，占用后台 ffmpeg）、`DELETE /offline-file`（同文件 `:151-155`，删缓存）、
  `POST /hls-prewarm`（`hls-playlist.ts:172-186`，启动实时转码）、`POST /cast-token`（`stream.ts:54-60`，签发两小时 token）。
  对照合规写法：`watch.ts:54-57`、`subtitles.ts:28-35` 用 `requireTrustedManagerWrite`。
- 关键点：无密码时 `requestCapability()` 把**任意请求**视为 manager（`capability.ts:31-34`），
  所以上述端点的 `capabilityAtLeast(req, 'manager')` 在「信任局域网但无密码」场景下对所有 LAN 客户端放行；
  外部页面可构造跨域表单 POST 触发转码 CPU耗尽或删除缓存。`README.md:346` 却声称「每个写路由统一校验」。
- `GET /api/trash`（`trash.ts:75-82`）没有任何能力/主机门禁，而同资源的所有写操作都是 host-only（`:85,131,158,199,224`）。
  任意 viewer 或无密码 LAN 客户端可枚举全部原始媒体绝对路径。
- LAN 信任只能开不能关：`auth.ts:242-272` 只调用 `setLanTrusted(true)`；`exposure.ts:49-64` 支持 `false`
  但无调用者，客户端只有 `trustLan()`（`api.ts:84-92`）。点过「信任此网络」后，移除密码仍全网卡监听，
  只能在主机手工删 `data/exposure.json`。
- `clientKey()`（`access.ts:232-243`）在 `TRUST_PROXY` 下总取最后一个 XFF 值，忽略
  `VIDEOVAULT_TRUST_PROXY_HOPS`（`server-config.ts:24-36` 支持 1–10）；两级代理下所有设备塌进同一个限流桶，
  一人重试风暴可把全家锁 15 分钟（登录限流见 `auth.ts:338-352`）。
- `share.ts:43-51` 的 `decodeURIComponent` 无 try/catch，畸形 Cookie `vv_share_grant=%` 会让公开分享页 500；
  `shareGrants` Map（`:38-40`）只增不减，吊销与过期都不清理。

**办法与方案**

1. 四个端点统一加 `isTrustedWriteRequest(req)`，prewarm/offline 再加 `requireTrustedManagerWrite`。
2. `GET /api/trash` 提升到至少 manager（最好 host，与 `purge-impact` 一致）。
3. 新增 host-only `POST /auth/untrust-lan`，调用 `setLanTrusted(false)` + `applyLanBinding(hasPassword())`，并在设置页提供开关。
4. `clientKey()` 改用经过跳数校验的 `req.ip`，回退到 socket 地址仅在非 IP 字面量时。
5. `shareGrants` 加 try/catch、每记录上限、吊销时删除、过期时清理。
6. 补安全回归：伪造 Origin 的四个写请求应 403；viewer 读 trash 应 403；畸形 Cookie 不应 500。

**验收**：无密码信任 LAN 下，外部页面表单 POST 四个端点均被拒；有密码时 viewer 无法列出 trash；
可以在应用内撤销 LAN 信任；两级代理下不同设备限流桶独立。

---

## 5. P1 — 跨端与交互仍未闭环

### 5.1 成员切换仍整页刷新、仍无「不是账号」说明

`profile-switcher.tsx:67-78` 仍 `window.location.reload()`，`:10-13,70-71` 的注释还写明是刻意如此，
测试 `profile-switcher.test.tsx:110-118,132` 也钉住了 reload。切换会丢滚动位置、筛选与打开的对话框；
PIN + 成员菜单观感像 Netflix 账户，而真实安全模型只是便利开关（README 已声明）。

**办法**：失效并重拉成员作用域的 store 数据，原地重渲染；失败才回退 reload。菜单脚注加一行
「成员共享资料库密码，不是独立登录」。补软刷新后停留在原 Tab/筛选的组件测试。

### 5.2 WebKit 仍以「离线」承诺一个可能播不了的副本

`offline-button.tsx:97-104` 非 Chromium 按钮仍是 `Save an offline copy (may not play offline in this browser)`，
`:55-57` 成功 toast 仍是「Offline copy saved」；`offline-section.tsx:77-86` 空状态写「Use ‘Save offline’ on the player page」；
`offline.ts:538-546` 检测到不支持仍写入 Cache API。播放器另有一个文案正确的原生下载入口
（`video-player.tsx:1074-1081`），但两条路径语义冲突。

**办法**：非 Chromium 引擎把原生下载提升为主操作，文案改为「Download to device」，去掉 offline 语义
（title/aria-label/toast）；设置页分「应用内离线（Chromium）」与「已下载到设备」两块。
WebKit E2E 断言按钮文案不再出现 “offline play” 承诺。

### 5.3 i18n 仍是半成品且入口未标注范围

`i18n.ts:15-91` 约 63 键，调用者仅 `main-tabs`、`settings-nav`、`appearance-section`、`about-section`、
`settings-modal`、`ui/toast` 六处；资料库筛选、播放器、对话框、确认句、成员菜单仍硬编码英文。
`appearance-section.tsx:57` 只写「Language」，用户以为切了就全中文。

**办法（二选一，本轮必须选）**：收窄——入口改为「Navigation & settings language (beta)」并加一行覆盖范围说明；
或按页面批次补键（播放器 → 库筛选/批量栏 → 设置正文 → toast），新增 JSX 文本走 lint warn。不引入 i18next。

### 5.4 移动端验证仍只有「打开一个视频」

`e2e/mobile.spec.ts:7-20` 是唯一用例；`playwright.config.ts:73-76` 手机项目只跑它，桌面项目排除它。
设置导航（`settings-nav.tsx:121` 的 `hidden md:block`）在手机完全消失，搜索与分区跳转不可用。
播放器约 13 个图标挤在一行 `absolute right-3 top-3 flex`（`video-player.tsx:1071-1180`），无换行/溢出策略。

**办法**：补 2–3 条 Pixel 7 E2E（打开播放器菜单并改设置、进入多选并勾选、打开设置并使用分区选择器）；
为手机增加设置分区 sheet；图标按钮补 `aria-label` 并允许小屏换行。

---

## 6. P1/P2 — 可观测性：端点有了，告警基线没有

**证据**

- `metrics.ts:1-31` 只有总请求数与状态码分类计数；`observability.ts:123-151` 输出 uptime、内存、按类状态码、
  视频数、扫描路径数、ffmpeg 计数、备份时间戳。`app.ts:117-132` 算了每次请求耗时却从未聚合。
- 服务端明明已有磁盘余量、转码进度、人脸/元数据队列、解码失败数（`health.ts:96-120`），Prometheus 抓不到。
- `data-backup.ts:38-39` 的 `lastBackupAt` / `lastBackupVerifiedAt` 每次进程启动重置为 0 且从不从磁盘快照回填，
  → 重启后 `/api/metrics` 报「从未备份」，可能掩盖备份流水线停摆或触发误告警。
- `observability.ts:133-134` 的 `videos_total` 数的是快照行，掉线硬盘里的视频仍被计入，与 `/api/videos` 不一致。
- `health.ts:68-72` 对未认证远端始终返回 HTTP 200 `{status:'alive'}`，即使完整报告是 degraded；
  `/api/metrics` 对非本机非登录客户端 403（`observability.ts:105-109`），Uptime Kuma / Prometheus 无法抓取。
- 全仓没有告警规则、面板或 scrape 配置。

**办法**：增加带界标签的 `http_request_duration_seconds`（用路由模板而非原始 URL，遵循 `metrics.ts:3-6`），
以及磁盘、队列深度、转码失败、缓存字节数等 gauge；启动时从最新快照回填备份时间戳；`videos_total` 改用
在线健康过滤后的行集；提供只读 metrics token 或 bearer 路径；随附 `deploy/prometheus.yml` 与 `deploy/alerts.yml`
（up==0、database_writable==0、unreachable_scan_paths>0、备份年龄>48h、RSS 增长）。

---

## 7. P2 — 测试覆盖的盲区：96% 只统计 `.tsx`

**证据**

- `vitest.config.ts:205` 的 `coverage.include` 仅 `src/**/*.tsx`；`:201` 的 `test.include` 也只匹配 `.test.tsx`。
  37 个客户端 `.ts` 完全在覆盖率之外：`offline.ts`、`api.ts`、`i18n.ts`、`store/use-duplicates.ts`、
  `store/derive-view.ts`、`use-hls.ts`、`use-chromecast.ts`、`use-resume.ts`、`use-subtitle-settings.ts` 等。
  它们由 `node --test` 的 `.test.mjs/.cjs` 覆盖（`package.json:26`），但不产出覆盖率数据——
  本轮第 3、4 节的多数缺陷正落在这批文件里。
- 门槛 96/88/92/96，实测 99.46/91.31/95.78/99.46，余量约 3.5 个百分点；无 per-file 下限，
  单独清零一个中等组件仍能过关。`vitest.config.ts:10-11` 的基线注释（99.54/91.49/95.71）与
  `coverage/lcov-report/index.html` 的实测值互相矛盾；CHANGELOG 的 ratchet 记录停在 48/66/41/48
  （`CHANGELOG.md:143-147`），与现行门槛相差甚远。
- E2E 共 12 个 spec / 22 条用例，但设置只有只读概览（`settings.spec.ts:7-15`），无设置编辑→刷新持久化、
  成员创建/PIN、DLNA 档案切换、查重合并、标签 CRUD 的全栈用例；`cleanup.spec.ts` 只断言按钮可见从不点击。
- `scripts/e2e-server.mjs:127-130` 全局关闭人脸、元数据、场景升级与查重，这些功能在浏览器运行中根本不可见；
  `hls-playback.spec.ts:13-14` 五条用例整组跳过 WebKit，而 WebKit 恰是配置里为媒体栈回归保留的引擎。
- 三处条件跳过静默缩小覆盖：`hls-playback.spec.ts:14`、`lan-access.test.cjs:284-298`、
  `person-names.test.cjs:516-529`（symlink 在 Windows CI 永久跳过）。
- CI：`release.yml:33-36` 的 tag verify 只跑 typecheck/lint/`npm test`，**不跑 e2e**；
  `package.json:20` 的 lint 不含 `e2e/`、`vitest.config.ts`、`playwright.config.ts`；这些文件也不做 typecheck。
  `npm run smoke` 从未进 CI。

**办法**：`coverage.include` 改为 `src/**/*.{ts,tsx}`（排除 `*.d.ts`/`types.ts`），记录新基线再逐步抬；
在 CI 从 `lcov.info` 生成基线注释或删掉它；给每个 ratchet 提交补 CHANGELOG 记录；
新增设置持久化、成员、DLNA、查重、标签 CRUD 的 E2E，并至少给一个实例开启人脸/查重；
把 HLS 不依赖 MSE 的降级用例放回 WebKit；`lint` 纳入 e2e 与配置文件，新增 `typecheck:e2e`；
`release.yml` 的 verify 增加 e2e，开发者脚本增加 `test:all` 与 `smoke`。

---

## 8. P2 — 文档与交付物一致性

- `README.en.md:43` 仍写「两条投屏路径都不回写进度」，与 0.3.2 已实现 Chromecast 回写矛盾；
  `README.md:246` 同样过时（应拆成 DLNA=协议限制、Chromecast=已支持）。
- `README.md:23` 与 `README.en.md:55` 称删除「进入系统回收站」，但 macOS/Linux 实际是应用内
  `data/trash`（`recycle.ts:28-34,95-122`），用户找不到桌面回收站里的文件。
- `README.en.md` 缺查重内部机制与扫描路径 remap（恢复关键流程），远程访问指南只有中文版。
- `docker-compose.yml:13` 与 `deploy/compose.remote.yml:20` 仍 `image: videovault:0.2.0`；
  `CHANGELOG.md:474-480` 的「Docker 镜像不在 CI 构建」已被 `release.yml:63-92` 推翻；
  `release.yml:85-92` 无 `platforms:` 却宣称 multi-arch；`Dockerfile:31-62` 无 `USER`（root 写媒体目录）；
  `deploy/videovault.service:16` 还是 `github.com/your-org` 占位 URL。

**办法**：修正两份 README 的投屏与回收站表述、补齐英文 remap/查重段落与英文远程指南；
镜像标签参数化 `${VIDEOVAULT_IMAGE_TAG:-videovault:0.3.2}`；删除过时 Known limitation；
要么加 QEMU + `platforms:` 要么去掉 multi-arch 文案；加 `USER node` 与 `/data` 属主；替换占位 URL。

---

## 9. P2/P3 — 数据与架构残留

- **扫描路径 remap 部分拷贝会静默孤立视频**：`library-scan-paths.ts:430-439` 收集 `unmatched` 后仍继续，
  `:465-489` 重写全部旧前缀并保存快照；掉线/未拷完的文件在下次重扫被丢弃，孤儿清理进而擦洗元数据与备份
  （`library-reconcile.ts:45-53,377-391`）。README 称 remap「比清理安全」，此场景下并不成立。
  建议默认零 `unmatched` 才提交，否则保留新旧路径与两套快照，提供显式 `force`。
- **移动/重命名兜底与文档相悖**：`library-reconcile.ts:325-351` 对「一个目录少一个、另一个目录多一个同大小同扩展名」
  以 0.9 分强行配对，`migrate-meta.test.cjs:306-320` 把它钉成 `clip01.mp4 → gx010099.mp4` 可迁移，
  而 `README.md:278` 说无关文件名绝不自动匹配。要么去掉该兜底，要么修正文档。
- **HLS 指纹可被同大小同 mtime 替换绕过**：`hls.ts:206-220,255-265` 只比 size/mtime/编码器/档位，
  `touch -r` 保留时间戳的替换会继续播旧转码，违背 `README.md:35` 的承诺。建议加入 inode/ctime 或首尾内容摘要并提升缓存版本。
- `server/core/data.ts` 仍 2488 行、40 个导出函数，横跨 SQLite、扫描、播放事件、备份、回收站、FTS5；
  `index.ts:660-816` 在生产进程挂了约 155 行 `__test` 钩子；`access.ts:181-183` 的
  `linkableAllowedHosts()` 无调用者。建议继续「只搬不改」拆分，测试钩子仅在测试器注册，删死代码。

---

## 10. 推进方案（按 ROI）

**阶段 0 — 止血与回归修复（立即，0.5–1 天）**

1. 修第 3 节四个可复现缺陷（字幕遮罩、深链冷启动、设置 E2E、密码 CTA），各补一条组件或 E2E 断言。
2. 修 `release:check` 产物过期：在 `9e5f642` 打 `v0.3.2`，重新打包并跑通完整校验。
3. `release.yml` 改 notes 提取与 `--skip-package` 直调；写 Gitee 发版 checklist。

**阶段 1 — 安全收口（第 1 周）**

4. 四个写端点补同源写保护；trash 列表提权；`untrust-lan` 端点；`clientKey` 跳数修正；分享 Cookie/Grant 加固。
5. 安全回归用例：伪造 Origin、viewer 越权、畸形 Cookie、多代理分桶。

**阶段 2 — 跨端闭环（第 2–3 周）**

6. 成员切换软刷新 + 「不是账号」脚注。
7. WebKit「Download to device」语义分流；设置页两块列表。
8. i18n 收窄文案 + 覆盖范围说明（或启动分批补键）。
9. 手机设置分区选择器 + 2–3 条 Pixel 7 E2E；播放器图标补 `aria-label` 与换行；确认菜单 ARIA 语义。

**阶段 3 — 可运营与防线（第 4 周）**

10. 指标补齐（延迟直方图、磁盘/队列/转码/缓存 gauge）、备份时间戳回填、`videos_total` 口径、只读抓取路径、
    `deploy/prometheus.yml` + `alerts.yml`。
11. 覆盖率纳入 `.ts`、重设基线；E2E 补设置持久化/成员/DLNA/查重/标签 CRUD；HLS 降级用例回 WebKit。
12. CI：lint 与 typecheck 覆盖 e2e/配置，tag verify 跑 e2e，加入 smoke。

**阶段 4 — 持续（后续迭代）**

13. remap 事务性、HLS 指纹增强、移动兜底与文档对齐；`data.ts` 继续拆分；
    片单级只读分享（token 绑定 collection id）。

**每阶段验收**：`npm test` 与组件门槛不回退；相关 E2E 双引擎通过；不把「已标注限制」写成「已解决」。

---

## 11. 成功指标

- 交付：`v0.3.2` 标签 + Release 存在，`release:check` 通过，另一台机更新检查提示新版本。
- 回归：第 3 节四个缺陷各有 1 条失败即报警的用例；设置深链冷启动可用。
- 安全：四个写端点的跨域表单 POST 全部 403；viewer 无法列 trash；可在应用内撤销 LAN 信任。
- 跨端：成员切换不刷新整页；WebKit 按钮文案不含离线承诺；手机 E2E ≥ 4 条。
- 可观测：Prometheus 能抓到延迟 P95 与队列/磁盘 gauge；备份停摆 48h 可告警。
- 测试：覆盖率统计覆盖 `src/**/*.{ts,tsx}`；tag verify 跑 e2e。

---

## 12. 不建议做的事

- 不把 `v0.3.2` 的修复继续留在 `[Unreleased]` 等下一个功能迭代。
- 不在未修深链/遮罩缺陷前继续往设置页和字幕菜单堆新选项。
- 不为凑本地化引入 i18next；不把成员升级成完整账号系统（除非单独立项）。
- 不在 WebKit 真机验证前宣称「应用内离线可播」，也不继续用「离线」名义让 Safari 下载可能播不了的副本。
- 不把覆盖率从 96% 往 100% 边角死磕——优先消灭第 3、4 节用户每周撞上的摩擦。
- 不给 DLNA 做厂商私有续看协议。

---

## 13. 开发约定（继承并补充）

1. 持久化状态改动必须有冷重启用例（第二十一轮）。
2. 依赖 OS 的能力必须有真机 E2E 或 smoke（第二十二轮，回收站）。
3. 新增确认弹框前先定级 L0/L1/L2（第二十三轮）。
4. 跨引擎能力按引擎分流文案与入口，禁止同一按钮多种语义（第二十三轮）。
5. 修复类故障不得在 `[Unreleased]` 停留超过一个功能迭代周期（第二十三轮）。
6. **改造本身要补回归防线**：任何 UI 结构改动（弹层、URL 参数、默认折叠）必须有一条从冷启动或真实用户
   手势出发的 E2E，不能只靠直接渲染组件的单测（本轮）。
7. **新增写端点必须同时过同源写校验与能力校验**，缺一即视为未完成（本轮）。
8. **覆盖率口径必须覆盖承载业务逻辑的 `.ts`**，不能以 `.tsx` 数字代表整体健康度（本轮）。
