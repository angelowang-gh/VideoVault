# VideoVault 功能短板分析（第二十一轮）

> **评估基线**：`2fe7896`（`docs: 0.3.1 变更说明、离线浏览器边界与第二十轮评估`，tag `v0.3.1`）。
> **方法**：通读 `src/` 与 `server/` 的规模与结构、跑四套测试、对上一轮改动做定向冷重启实验、
> 粗扫 i18n 与可访问性。结论只写有证据的部分，估读的地方会注明。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

0.3.1 之后，短板已经不在"缺功能"，而在**可维护性与验证的分布**：8 个千行文件装着 31% 的源码，
40% 的 `*.tsx`（25/62，6305 行）零覆盖；同时本轮复查**发现并修复了一个真实回归**——共享音频
ladder 在每次重启后会被当成过期缓存删掉并重转。产品侧唯一没闭环的硬缺口仍是：**离线最该发力的
手机端（尤其 iOS）不能播**。

---

## 1. 本轮实测

- 组件：24 文件 / 144 用例通过；覆盖 **31.84% statements/lines、61.27% branches、33.75% functions**，阈值 30/60/32/30。
- 单测：657 个，656 通过、1 跳过。
- 集成：71 个全过；HLS 单独 22 个（新增冷重启用例）。
- E2E：33 通过、5 个既有 skip（Chromium / WebKit / 移动端 / 引导）。
- 源码规模：`src/` + `server/` 共 **49,835 行**；其中 8 个文件 ≥1000 行，合计 **15,658 行（31%）**。

---

## 2. P0（本轮已修复）— 重启后多音轨 ladder 被清空并重转

**现象**：上一轮把音轨做成共享 ladder 后，缓存指纹里记录了 `audioTracks`。校验时拿它和内存里的
探测结果比较，而那个 Map 在进程重启后是空的，于是回退成 1——多音轨 ladder（比如 2 条）永远
"对不上"，`ensureFreshHlsState` 判定过期并 `rm -rf` 整个目录。

**证据**：先写失败测试再修。未修时，冷重启后请求 master，`v0/index.m3u8` 从 8 个
`seg…3yz_*` 分片变成 1 个新 token `seg…8f8_00000`；修复后分片列表逐字不变。

**影响**：只命中多音轨源，但后果重——每次重启后的第一次播放会整片重转（软编 NAS 上可能是一小时），
而且用户看不到原因。单音轨源不受影响，所以常规 E2E 不会暴露。

**修复**：`hlsFingerprintStillValid` 在内存没有探测结果时，回退读取指纹自身的 `audioTracks`；
源文件真变化仍由 size/mtime 比较拦住。新增集成用例
“a finished multi-audio ladder survives a restart without re-transcoding”。

**教训**：这一轮功能改动的验收只覆盖了"进程内"行为，没有覆盖"重启后"行为。凡是引入持久化状态的
改动，必须补一条冷重启用例——这条规则应写进开发约定。

---

## 3. P1 — 离线能力与使用场景错位

**现状**：离线副本是完整功能（分片、续传、字幕、章节、配额、服务端预转），但**解码只在
Chromium 内核成立**：WebKit/Safari 的 `<video>` 不走 Service Worker，这一点已在 Playwright
WebKit 复现（fetch 得 206，元素上 `MEDIA_ERR_SRC_NOT_SUPPORTED`）。当前的"如实标注"解决了
欺骗，但没有解决能力。

**为什么是 P1**：离线观看的需求几乎全部来自手机/平板/笔记本旅行场景；桌面 Chromium 反而是最不缺
网络的场景。也就是说，功能做在了需求最弱的一端。iOS 上连"应用内离线播放"这条路都没有。

**可选路线**：

- **A. 自建 MSE 离线播放器**：读缓存分片 → MediaSource 喂给 `<video>`；需要自己处理 MP4 分片
  与 seek（或要求离线副本统一转成 fMP4）。彻底，但工作量大、风险高，且 Safari 的
  ManagedMediaSource 只对远程源开放，仍要做兼容分支。
- **B. 收窄承诺**：把"离线副本"定位为"桌面 Chromium 的离线缓存"，手机端不展示该入口。
  成本最低，但等于承认手机端没有离线。
- **C. 改语义**：手机上把"保存离线"改成"下载到设备文件"，交给系统播放器/文件 App 播放。
  绕开浏览器解码限制，体验接近"离线"，实现成本中等（下载 + 分享面板），且不依赖 MSE。

**建议**：短期 B+C（按平台分流，iOS 走文件下载），中期再评估 A；在 A 落地前不要在文案里
暗示"手机也能离线看"。

---

## 4. P1 — 覆盖率的分母没动

**证据**：62 个 `*.tsx` 里 25 个零覆盖，合计 6305 行。最大的几个：
`people-page.tsx` 958 行、`settings/cache-section.tsx` 530、`settings/scan-paths-section.tsx` 525、
`collections-page.tsx` 380、`settings/overview-section.tsx` 328、`face-cluster-manager.tsx` 307、
`history-page.tsx` 299、`settings/access-section.tsx` 271、`tags-page.tsx` 231。

**含义**：31.84% 的分子主要来自"结构简单、好测"的组件；函数覆盖 33.75% 说明大量真实交互函数
从未被调用。覆盖率数字在涨，但对最复杂代码的保护没有同比增加。

**建议**：

- 每轮固定补 **2 个大页面**，优先 people / cache / scan-paths / collections / overview；
- 每个页面先写"一条用户路径"（打开 → 加载 → 一次主操作 → 一次失败分支），不追分支数；
- 验收：零覆盖文件数降到 15 以下，阈值提到 **35/64/38/35**；
- 不要为了数字写"只渲染不断言"的测试，断言行为而不是快照。

---

## 5. P1 — 千行文件与隐形耦合

**证据**：8 个文件 ≥1000 行，共 15,658 行（占源码 31%）：

- `server/core/data.ts` 3290（schema、迁移、持久化、FTS、备份、profile、设置）
- `server/routes/stream.ts` 3009（直出、remux、HLS、缩略图、投屏 token、字幕）
- `server/routes/library.ts` 2992（列表、扫描、批量、重映射、查重）
- `server/routes/people.ts` 1601
- `src/components/video-player.tsx` 1243（播放、HLS、离线、字幕、推荐、上下集、手势、画中画、投屏）
- `server/core/scan.ts` 1217、`src/components/video-card.tsx` 1212、`src/components/people-page.tsx` 1094

**风险**：改动面不可预测（`stream.ts` 一次修 HLS 就可能碰到 remux/缩略图路径）、评审成本高、
测试只能黑盒、冲突概率大。上一轮的回归正是"改 HLS 状态机时没有一条重启维度的测试"。

**建议（只搬不改）**：

1. `stream.ts` 按职责拆成 `stream/index.ts`、`hls.ts`、`remux.ts`、`thumbnails.ts`，路由入口保持
   不变，先纯移动；
2. `video-player.tsx` 抽出 `use-resume`、`use-recommendations`、`use-upnext`、`use-pip`，
   组件只负责编排（`use-hls` / `use-chromecast` 已经是这个模式的样板）；
3. `data.ts` 先拆 `schema-migrations.ts` 与 `backup.ts`，`loadData/persist` 留在原地；
4. 每个 PR 控制在 400 行内，靠现有 657+144+71 个测试兜底；
5. 拆完再谈性能，不在拆分 PR 里改行为。

---

## 6. P2 — i18n 半成品

**证据**：字典只有 46 条，`t()` 只出现在 3 个组件（layout 3 处、about 17 处、appearance 12 处）；
粗扫 JSX 里的硬编码英文约 180 处（真实更多）。切到中文时，导航和设置导航是中文，其余页面仍是英文。

**建议**：二选一。

- 收尾：每轮补 50 条键，优先播放器、库页、设置分区，并用一条 lint 规则禁止新硬编码文案；
- 收窄：把入口改成“导航语言（Beta）”，并在 appearance 里说明范围，避免用户以为全局已本地化。

不引入 i18next 之类的框架——现有 `useSyncExternalStore` 实现足够，问题在字典覆盖率，不在机制。

---

## 7. P2 — 发布链路仍是手工

**现状**：主远端是 Gitee，但 CI 与 release workflow 都在 GitHub；`v0.3.1` 已推 tag，Gitee 上
的 Release 页面仍需手工创建。另外 `.github/workflows/release.yml` 用 `body_path: CHANGELOG.md`
把**整份** changelog 当发布说明，而不是对应版本段；本地 `release-windows.mjs` 反而是对的。

**建议**：

- 抽一个 `scripts/release-notes.mjs`，复用 `release-windows.mjs` 里的 section 提取逻辑，CI 与本地共用；
- 给 Gitee 写一份 5 步发布 checklist（tag → release 页 → 传 zip+sha256 → 填 notes → 验证更新检查）；
- 有条件时接 Gitee Go 或自托管 runner，把"打完 tag 就有人管"变成自动。

---

## 8. P3 — 移动端与可访问性没有度量

- 移动端只有 1 条 `mobile.spec`（库页 → 播放器），横屏、手势、双击快进、播放器控件布局、
  iOS 安全区都没有自动化断言。
- 可访问性粗扫：4 处 `role="dialog"` 对 6 处 `aria-modal`；约 24 个按钮疑似没有可访问名称
  （多行 JSX 会有误报，需要人工确认）。这不是当前的主矛盾，但播放器与对话框是主路径，值得先补
  `aria-label` 与焦点陷阱。

**建议**：移动端补 2 条（横屏播放器、双击快进）；a11y 先只覆盖播放器控制条与三类对话框，
不铺开做全站审计。

---

## 9. 改造路线（按 ROI 排序）

- **阶段 0（已完成）**：P0 冷重启回归修复 + 用例；全量集成 71 通过。
- **阶段 1（1–2 天）**：补 people / cache / scan-paths / collections / overview 各一条路径测试，
  阈值提到 35/64/38/35。
- **阶段 2（2–3 天）**：拆 `stream.ts` 与 `video-player.tsx`，只搬不改；每步跑集成 + E2E。
- **阶段 3（决策项）**：离线路线 A/B/C 定稿，先做 B+C。
- **阶段 4**：i18n 收尾或收窄；`release-notes.mjs` + Gitee checklist。

**每阶段验收**：`npm test` 四套全绿、覆盖率不低于阈值、无新增 `eslint` 警告、E2E 双引擎通过。

---

## 10. 不建议做的事

- 不引入新的 i18n/状态管理/测试框架：现有栈够用，问题在覆盖率与结构。
- 不为拆分而重写：只做行为不变的移动，测试兜底。
- 不追求 100% 覆盖率：先消灭"零覆盖的大文件"。
- 不在没有真机验证的情况下宣称 iOS 离线可用；也不要把"已标注限制"当成"已解决"。
