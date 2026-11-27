# VideoVault 功能短板分析（第二十二轮）

> **评估基线**：`1a7b8fe`（`test(components): 九个页面套件与回收站 E2E，修复其暴露的两处缺陷`，
> 即第二十一轮路线图"阶段 1"的落地提交，working tree 已干净）。
> **方法**：四套测试全量实跑并读覆盖率分布；对照第二十一轮（`aad3acc`）逐项复核路线图进度；
> 对源码规模、零覆盖清单、i18n、发布链路、离线与投屏链路做定向抽查。结论只写有证据的部分。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

阶段 1 的测试补齐立刻抓出**两个实锤缺陷**（其中一个让 Windows 回收站还原 100% 失败），
验证了"测试补到哪、bug 就在哪"——而零覆盖名单剩下的 14 个文件约 2,900 行，**全是重交互面**
（人脸整理、元数据编辑、分享、访问设置）。产品侧唯一没闭环的硬缺口仍是 **iOS/WebKit 离线播放**；
工程侧的千行文件债不减反增（8 → 10 个）。当前四套测试全绿，短板从"缺功能"进一步收敛为
**验证的分布、结构债、发布节奏**三件事。

---

## 1. 本轮实测

- 组件：33 文件 / 223 用例全过；覆盖 **50.34% statements/lines、69% branches、43.72% functions**，
  阈值 48/66/41/48（较上轮的 30/60/32/30 实质抬高）。
- 单测：657 个，656 通过、1 跳过（与上轮持平）。
- 集成：**72 个全过**（含上轮末新增的"多音轨 ladder 冷重启不重转"用例）。
- E2E：**35 通过、5 跳过**（2.8 分钟；新增 `trash.spec.ts` 回收站真机往返，跳过集中在
  WebKit 上的 HLS/MSE 与既有平台限定用例）。
- 源码规模：`src/` + `server/` 的 `.ts/.tsx` 非测试代码 **52,936 行**；其中 ≥1000 行的文件
  **10 个，合计 18,489 行（34.9%）**。
- 零覆盖组件：**14 个文件、约 2,888 行**（上轮 25 个 / 6,305 行）。

---

## 2. 进展确认：第二十一轮路线图走到哪了

**阶段 1（补大页面测试）——已完成**（本轮基线提交）：

- 九个套件落地：`people-page`、`collections-page`、`history-page`、`tags-page`、`trash-page`、
  `duplicates-page` 与 `settings` 的 cache / scan-paths / overview 三个分区；每套一条用户路径
  （加载 → 一次主操作 → 一次失败分支），断言行为而非快照。
- 零覆盖文件 25 → 14，覆盖率 31.84 → 50.34%（statements/lines），门槛同步提到 48/66/41/48。
- **立刻抓出两个真实缺陷**，都属于"文件大、测试薄"的老病灶：
  - 重复页成员解析写成 `details[byId.get(id)?.id]`，网格加载窗口外的副本永远停在加载占位，
    确认弹框里的保留者只显示裸 id——`duplicates-page` 套件直接复现。
  - **Windows 回收站还原此前 100% 失败**：还原脚本用 `Move-Item` 把 `$R` 文件移出
    `C:\$Recycle.Bin`，非提权进程必然 "Access denied"，被 `catch { continue }` 吞掉后
    退出码 3，用户看到的是"回收站里找不到"的误导性 500。改为 `$I` 元数据定位记录 +
    shell 自己的 `undelete` 动词执行还原，并把"找到但没还原成功"与"记录不存在"分开上报。
    现机 2083 条回收站实测：旧路径全败，新路径 3 秒内还原成功。
  - 值得注意的是 `server/trash.test.cjs` **一直在断言还原**，但同一条调用在有权限的环境能过、
    无权限的环境才挂——这正是它逃过评审的原因。教训见第 9 节。

**阶段 2（拆千行文件）——未动**，且恶化（见第 3 节）。

**阶段 3（离线路线 A/B/C 定稿）——未动**（见第 4 节）。

**阶段 4（i18n / 发布链路）——未动或半动**（见第 7、8 节）。

---

## 3. P1 — 千行文件债不减反增

**证据**：`≥1000` 行的非测试源文件从上轮 8 个（15,658 行，31%）变成 **10 个（18,489 行，34.9%）**：

- `server/core/data.ts` 3480（上轮 3290）
- `server/routes/stream.ts` 3151（上轮 3009）
- `server/routes/library.ts` 3123（上轮 2992）
- `server/routes/people.ts` 1708
- `src/components/video-player.tsx` 1315（上轮 1243）
- `src/components/video-card.tsx` 1282
- `server/core/scan.ts` 1281
- `src/components/people-page.tsx` 1141
- **`server/routes/duplicates.ts` 1008（新跨线）**
- **`src/components/layout.tsx` 1000（新跨线）**

**含义**：这一轮抓出的两个 bug 都是"改动面大、验证面窄"的直接后果——回收站还原横跨
`recycle.ts` 的 PowerShell 拼接与 `trash.ts` 的事务补偿，重复页解析埋在千行级页面组件里。
上轮"只搬不改"的拆分方案没动工，而每轮功能迭代都在往这几个文件里加代码。

**建议**（维持上轮方案，纳入两个新面孔）：

1. `stream.ts` 按职责拆 `stream/index.ts`、`hls.ts`、`remux.ts`、`thumbnails.ts`，路由入口不动；
2. `video-player.tsx` 抽 `use-resume`、`use-recommendations`、`use-upnext`、`use-pip`
   （`use-hls` / `use-chromecast` 已是样板）；
3. `data.ts` 先拆 `schema-migrations.ts` 与 `backup.ts`；
4. `duplicates.ts`、`layout.tsx` 纳入同批，各拆出查重状态机与搜索/筛选栏；
5. 每个 PR ≤ 400 行、纯移动，四套测试兜底；拆完再谈性能。

---

## 4. P1 — 离线能力仍与需求错位（iOS 无解码路径）

**现状**：离线副本仍是 Service Worker + Cache API 一条路，解码只在 Chromium 成立。
WebKit/Safari 的 `<video>` 不把媒体请求交给 SW——Playwright WebKit 早已复现
（fetch 206、元素 `MEDIA_ERR_SRC_NOT_SUPPORTED`）。当前实现选择了"如实标注"（保存前警告、
保存后 toast 再说一遍），**解决了欺骗，没有解决能力**；第二十一轮建议的路线 C
（手机上改为"下载到设备文件"，交给系统播放器/文件 App）尚未动工。

**为什么仍是 P1**：离线观看的需求几乎全部来自手机/平板旅行场景，功能现在做在需求最弱的一端。

**建议**（维持上轮结论）：

- 短期 B+C：桌面 Chromium 保留"离线副本"；iOS/WebKit 把入口改成"下载到设备"
  （下载 + 分享面板/Files 打开），文案不再暗示"手机也能离线看"；
- 中期再评估 A（自建 MSE/ManagedMediaSource 离线播放器），落地前不承诺；
- 验收：WebKit 真机上"下载到设备 → 系统播放器可播"有一条手动验证记录。

---

## 5. P1 — 零覆盖剩下的全是重交互面

**证据**：14 个零覆盖文件约 2,888 行，按体量排：

- `player/metadata-fields.tsx` 383、`face-cluster-manager.tsx` 363、`face-engine-panel.tsx` 327、
  `settings/access-section.tsx` 310、`player/meta-editor.tsx` 244、`player/share-dialog.tsx` 227、
  `settings/faces-section.tsx` 210、`online-metadata-dialog.tsx` 188、`tag-suggestions-dialog.tsx` 152、
  `settings/orphans-section.tsx` 143、`player/playlist-sidebar.tsx` 108、
  `settings/backup-section.tsx` 99、`settings/appearance-section.tsx` 80、`main.tsx` 54。

**含义**：本轮 9 个套件立刻抓出 2 个 bug，而上面这批（人脸合并/改名、元数据批量编辑、
分享链接创建与撤销、访问口令与能力矩阵）交互密度更高、分支更多，**存在未知缺陷的概率最大**。
覆盖率数字已经不难看，问题在分布。

**建议**：

- 沿用"每轮 2 个大页面"节奏：下一批 `metadata-fields` + `share-dialog`，再批
  `face-cluster-manager` + `meta-editor`，然后 access / faces / online-metadata-dialog；
- 每套仍是一条用户路径 + 一个失败分支，断言行为；
- 验收：零覆盖文件数 ≤ 8 时把门槛提到 **52/70/46/52**；
- 不为凑分支数写"只渲染不断言"的测试。

---

## 6. P2 — 电视端进度：DLNA 是协议墙，Chromecast 是没接

**现状**：README 如实写了"电视端播放不回写观看进度与历史"，并把 DLNA 与 Chromecast 并列。
但两者性质不同：

- **DLNA/UPnP**：协议不回传播放位置，这面是真墙，保持文档化即可（Samsung 等私有
  `X_Resume` 不值得追）；
- **Chromecast**：走的是 Cast SDK，投屏由**手机/桌面的 sender 掌控媒体会话**——进度事件
  是能接的（轮询 receiver 当前时间或走自定义消息），现在 `use-chromecast.ts` 里完全没有
  进度上报逻辑，属于"没接"而非"接不了"。

**建议**：

- Chromecast 播放接进度上报（复用浏览器播放每 5 秒上报的同一条链路，加防抖），
  并把"Cast 播放计入历史/续看"做成开关；
- README 把"已知限制"拆成两行：DLNA 标注协议限制，Chromecast 标注"即将支持"或直接移除；
- 验收：投屏看一部片，断开后浏览器端卡片出现进度条、续看提示生效。

---

## 7. P2 — i18n 仍是半成品

**证据**：字典约 60 条（`nav.*` / `settings.nav.*` / `appearance.*` / `about.*`），`t()` 只出现在
4 个组件（`layout`、`settings-nav`、`about-section`、`appearance-section`）；JSX 硬编码英文
粗扫仍有 150+ 处。切到中文时导航与设置导航是中文，其余全部页面仍是英文。

**建议**（二选一，别再拖）：

- **收尾**：每轮补 50 条键，优先播放器、库页、设置分区正文，加一条 lint 规则禁新增硬编码文案；
- **收窄**：把入口改名"导航语言（Beta）"，在 appearance 里写明覆盖范围，避免用户误以为已全局本地化。
- 不引入 i18next：现有 `useSyncExternalStore` 实现够用，问题在字典覆盖率。

---

## 8. P2 — 发布链路手工，且 0.3.2 该发了

**证据**：

- `.github/workflows/release.yml` 仍用 `body_path: CHANGELOG.md` 把**整份** changelog 当发布
  说明（`release-windows.mjs` 的按版本段提取是对的，但只服务本地）；`scripts/release-notes.mjs`
  仍未抽出；Gitee 发布 checklist 仍未写。
- 更紧迫的是节奏：`v0.3.1` 之后积压了**多音轨 ladder 冷重启重转**、**Windows 回收站还原全挂**、
  **重复页成员永不显示**三个真实修复 + 一轮测试基建，全部躺在 `[Unreleased]`。回收站还原
  500 是 Windows 用户每次还原都会撞上的功能性故障，不该等到下次大迭代。

**建议**：

- 立即发 **v0.3.2**：`npm run release:win` + Gitee 手动 Release（tag 已有工具链），把 Windows
  回收站修复送到用户手里；
- 抽 `scripts/release-notes.mjs` 复用 `release-windows.mjs` 的 section 提取，CI 与本地共用；
- 写 5 步 Gitee 发布 checklist（tag → release 页 → 传 zip+sha256 → 填 notes → 验证更新检查）；
- 有条件再接 Gitee Go / 自托管 runner。

---

## 9. P3 — 移动端与可访问性度量（维持上轮）

- 移动端仍只有 1 条 `mobile.spec`（库页 → 播放器）；`trash.spec` 是桌面视口。横屏、双击快进、
  播放器控件布局、iOS 安全区没有自动化断言。建议补 2 条（横屏播放器、双击快进）。
- 可访问性：`aria-live` 已在 toast / 状态区落地；剩余工作是播放器控制条与三类对话框的
  `aria-label` 与焦点陷阱收口，不铺开全站审计。

---

## 10. 开发约定（从两轮的回归里固化）

1. **凡引入持久化状态的改动，必须补冷重启用例**（第二十一轮教训：多音轨 ladder 指纹）。
2. **凡依赖 OS 行为的功能（回收站、资源管理器定位、系统播放器、shell 动词），单测不够，
   至少一条真 OS 的 E2E 或 smoke**（本轮教训：`trash.test.cjs` 断言了还原却在有权限的环境
   误绿，ACL 维度只有真机 E2E 能看见——`trash.spec.ts` 就是为此破例进入 E2E 的）。
3. 测试补面优先于测试补数：零覆盖的大交互文件比分支百分比更值得投入。

---

## 11. 改造路线（按 ROI 排序）

- **阶段 0（立即）**：发 v0.3.2，把回收站还原等三个修复送出去。
- **阶段 1（1–2 天）**：`metadata-fields` + `share-dialog` + `meta-editor` 套件，零覆盖 ≤ 11，
  门槛 52/70/46/52 视进度提起。
- **阶段 2（2–3 天）**：拆 `stream.ts` 与 `video-player.tsx`（只搬不改），`duplicates.ts`、
  `layout.tsx` 纳入；每步跑四套测试。
- **阶段 3（决策项）**：离线 B+C 定稿（iOS 走"下载到设备"）；Chromecast 进度回写。
- **阶段 4**：i18n 收尾或收窄；`release-notes.mjs` + Gitee checklist；移动端 2 条 E2E +
  播放器/对话框 a11y 收口。

**每阶段验收**：`npm test` 四套全绿、覆盖率不低于阈值、无新增 lint 警告、E2E 双引擎通过。

---

## 12. 不建议做的事

- 不引入新的 i18n/状态管理/测试框架：现有栈够用。
- 不为拆分而重写：只做行为不变的移动。
- 不追求 100% 覆盖率：继续消灭"零覆盖的大交互文件"。
- 不在没有真机验证前宣称 iOS 离线可用；不把"已标注限制"当"已解决"。
- 不给 DLNA 做私有进度协议适配；Chromecast 可以接，DLNA 保持文档化。
