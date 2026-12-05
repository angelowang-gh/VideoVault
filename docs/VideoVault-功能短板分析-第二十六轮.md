# VideoVault 功能短板分析（第二十六轮）

> **评估基线**：`c915325`（`fix(security): gate the four ungated writes, host-only trash list, revocable LAN trust`），  
> 工作树干净，版本仍为 0.3.2，标签 `v0.3.2` 停在 `9e5f642`（落后 HEAD 两个提交）。  
> **方法**：四套测试全量实跑（E2E 特意与集成测试并发，作为上一轮 E2E 稳定性修复的压力验证）；  
> 回收站耗时在真机复测并截取服务端各阶段日志；对照第二十五轮逐项复核 Gitee 远端、代码与文档。  
> 结论只写有证据的部分；已修复项不再列为短板。  
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

第二十五轮的两个工程 P1 已经收口且经压力验证：回收站单文件删除从 23.5 秒降到**冷启动约 5 秒、  
热身后约 1.7 秒**，还原从 6.6 秒降到 **2.5 秒**，E2E 与集成测试并发仍 56 全过；安全五项全部  
落地（四个写端点、回收站列表、撤销 LAN 信任、代理跳数分桶、分享 Cookie/Grant、令牌轮换）。  
**唯一 P0 原地不动**：Gitee 上 Release 仍是 **0**，标签落后 HEAD 两个提交，`release:check`  
失败 2 项——修好的东西还是送不到用户手里，而且距离上轮指出这点已过一天。其后是跨端三步  
（成员切换刷新、WebKit 离线语义、i18n）、可观测性、文档一致性与 HLS 指纹残留。

---

## 1. 本轮实测

- typecheck / `typecheck:e2e` / lint：通过（lint 0 错误）。
- 单测：**740 个全过**（上轮 699/698+1 跳过；本轮无跳过）。
- 组件：68 文件 / 1249 用例全过；覆盖 **89.38% statements/lines、88.84% branches、79.77% functions**  
  （门槛 88/87/78/88）。
- 集成：72 个全过。
- E2E：**56 过 / 4 跳过 / 0 败**，且是与集成测试**并发**跑的——上轮「有负载就 6 连败」的  
  回收站用例这次全绿，稳定性修复成立。
- 回收站实测（本机 26,461 条 `$I` 记录，E2E 真服务端日志）：
  - 冷启动首删：`quota 3013ms + delete 1916ms + verify 43ms = 4977ms`（此前 23,500ms）；
  - 还原：`total 2515ms`（此前 6,600ms）；提交内标注热身后删除约 1.7–1.8 秒。
- 交付状态：`git ls-remote` 远端标签止于 `v0.3.2`；Gitee `releases` 列表 `[]`、`latest` 404；  
  `npm run release:check` 报 2 个问题（标签与包都指向 `9e5f642`，HEAD 是 `c915325`）。

---

## 2. 对照第二十五轮的进展确认

**已完成（不再列为短板）**

- **回收站性能与 E2E 稳定**（`980c1dd`）：删除前快照 `$I` 名字、删后只读新增记录（重名再用  
  volume 实况确认，判定不弱于旧全扫描）；还原/彻底删除直接取回收站行里存的 `$I` 记录  
  （老行按文件所在卷回退查找）；配额容量改缓存注册表读取、用量一次普查 + 每次增删改修正  
  （TTL 60 秒），顺手修掉「容量比较用设备 ID 对 GUID，precheck 从未生效过」的暗 bug；  
  每阶段打耗时日志，超过 3 秒的调用给出提示；E2E 的 `withCleanup` 把 teardown 失败降为  
  注解而非替换主断言，连接级错误重试、等待与 toast 放宽到 60 秒。
- **安全五项**（`c915325`）：四个写端点接入同源门禁（提交内审计过 120 个变更路由，其余全部  
  已有校验）；`GET /api/trash` 改 host-only，前端也按 host 身份请求；应用内可撤销 LAN 信任  
  （确认 + 切回 loopback 时提示改用 localhost 重开）；限流桶按 `VIDEOVAULT_TRUST_PROXY_HOPS`  
  解析；畸形分享 Cookie 当无 Cookie、授权表限 50 条且随撤销/过期清理；改密码轮换投屏签名密钥。  
  每组新测试都在修复前源码上先失败过一次。
- 这两批修复卷入 16 个新测试文件/段落，组件用例 1233 → 1249，单测 699 → 740。

**未动（本轮继续跟踪）**：交付最后一公里、成员切换、WebKit 离线语义、i18n、移动端、  
可观测性、文档一致性、HLS 指纹、remap 残余、千行文件尾部。

---

## 3. P0 — 交付断链：代码修完了，Release 还是没有

**证据**

- 上轮已把「Gitee Release 数为 0、检查更新从未工作」列为 P0 并给出五步 checklist；  
  今天（12-04）API 复核：`releases` 仍 `[]`、`latest` 仍 404。
- 标签 `v0.3.2` 停在 `9e5f642`，HEAD 已到 `c915325`（设置分流、深链/字幕修复、覆盖率口径、  
  回收站性能、安全收口全在标签之后）。`npm run release:check` 明确报 2 个问题：  
  标签与 zip 的 `build-info.json` 都与 HEAD 不一致。`[Unreleased]` 现在有十几条完成项，  
  包含安全修复与用户可感的回收站卡顿修复。
- 也就是说：用户下载到的任何正式包里，都还没有这些修复；About 面板的检查更新依然永远失败。

**办法与方案**

1. **今天就执行 checklist**：把 `v0.3.2` 的 Gitee Release 建出来（zip 208.6 MiB 需分卷），  
   notes 用 `node scripts/release-notes.mjs` 输出；另一台机验证更新检查。
2. 把 `[Unreleased]` 整理为 **0.3.3**（按改动量也可以是 0.4.0），跑 `npm run test:all`  
   （注意 checklist 新增的「不要并行重活」提醒）后打标签、发第二个 Release。
3. 让 `release:win` 在打包结束时把「下一步是建 Gitee Release」和分卷命令打印到终端，  
   避免 checklist 再次「写了没执行」。
4. 若近期没有人力做长期 CI，至少在 README 「生产运行」里写清「发版以本机 checklist 为准，  
   GitHub workflow 在 Gitee-only remote 下休眠」，别让用户以为有 CI 兜底。

**验收**：`releases/latest` 有 v0.3.2（随后 0.3.3）；干净设备 About 提示新版本；  
`release:check` 在版本准备提交上通过；`[Unreleased]` 不再堆积已完成修复。

---

## 4. P1 — 跨端三步仍未闭环

- **成员切换仍整页刷新**：`profile-switcher.tsx:72` 还是 `window.location.reload()`，切换丢  
  滚动位置、筛选与打开的对话框；菜单仍无「成员共享资料库密码，不是独立登录」脚注。  
  办法：失效并重拉成员作用域的 store 数据，原地重渲染，失败才回退 reload；补一条  
  「切换后停留在原 Tab/筛选」的组件测试。
- **WebKit 离线语义未分流**：`offline-button.tsx:98-104` 非 Chromium 主按钮仍写  
  「Save an offline copy (may not play offline in this browser)」，成功 toast 仍称  
  「Offline copy saved」。播放页虽有原生下载入口，但两条路径语义冲突。  
  办法：非 Chromium 主按钮改「Download to device」，文案/toast/aria 全部去掉 offline 承诺；  
  设置页分「应用内离线（Chromium）」与「已下载到设备」；WebKit E2E 断言按钮文案。
- **i18n 仍只覆盖导航与设置**：字典 64 键、调用者 7 个组件（比上轮多 1 键 1 组件），  
  appearance 入口仍只写「Language」。此前两轮都要求「收窄或收尾二选一」，均未执行。  
  本轮建议**直接收窄**（最低成本）：入口改「Navigation & settings language (Beta)」并加  
  一行覆盖范围说明；收尾作为独立批次。
- **移动端仍只有 1 条 E2E**（`mobile.spec.ts:7`）：设置导航在手机视口 `hidden md:block`  
  消失，播放器图标挤一行无换行策略。补 2 条 Pixel 7 用例（改播放器设置、多选勾选）与  
  设置分区 sheet。

---

## 5. P2 — 可观测性：指标有了，运营工具没有

- 14 个指标齐了（up/uptime/内存/请求分类计数/视频数/扫描路径数/不可达/DB 可写/ffmpeg  
  并发/备份时间戳），但没有 `http_request_duration_seconds`——`app.ts` 算了每次耗时却不聚合，  
  P95 抓不到。
- 磁盘余量、转码队列深度、缓存字节、转码失败数仍只在 `health.ts` 里有，Prometheus 不可见。
- `lastBackupAt` / `lastBackupVerifiedAt`（`data-backup.ts:38-39`）仍是内存变量，重启归零 →  
  重启后 `videovault_last_backup_timestamp_seconds` 报 0，可能误告警或掩盖备份停摆。
- `videos_total` 仍数快照行，掉线硬盘的视频被计入，与 `/api/videos` 口径不一致。
- `deploy/` 仍只有 Caddyfile / compose.remote.yml / videovault.service，  
  没有 `prometheus.yml` / `alerts.yml`，告警规则为零。

**办法**：补带路由模板标签的延迟直方图、磁盘/队列/缓存 gauge；启动时从最新快照回填备份  
时间戳；`videos_total` 用在线健康过滤后的行集；提供只读抓取路径；随附 scrape 与 alerts  
模板（up==0、database_writable==0、unreachable>0、备份年龄>48h、RSS 增长）。

---

## 6. P2 — 文档与分发一致性

- `README.md:246` 与 `README.en.md:43` 仍写「DLNA 与 Chromecast 都不回写观看进度」——  
  Chromecast 回写已在 0.3.2 代码里，只有 DLNA 是协议墙。两处应拆开表述。
- `README.md:23` 仍称删除「进入系统回收站」——macOS/Linux 实际是应用内 `data/trash`；  
  可顺带补一句 Windows 回收站冷启动首次删除可能需要数秒（本轮实测约 5 秒）。
- `README.en.md` 仍缺查重内部机制与扫描路径 remap；远程访问指南仍只有中文版。
- 部署残留（第二十四轮第 8 节原样）：`docker-compose.yml` / `deploy/compose.remote.yml`  
  镜像标签写死旧版本；`deploy/videovault.service` 还是 `github.com/your-org` 占位；  
  `release.yml` 的 multi-arch 文案与 `Dockerfile` 无 `platforms`/`USER` 不符。

---

## 7. P2/P3 — 数据与架构残留

- **HLS 指纹仍可被「同大小同 mtime」替换绕过**：`hls.ts` 的 `expectedHlsFingerprint` 只记  
  size/mtime/encoder/quality/rungs/audioTracks/ladder，无 inode/ctime/内容摘要；`touch -r`  
  保留时间戳的替换会继续播旧转码。建议加首尾内容采样摘要并提升缓存版本。
- **remap 部分拷贝**：未拷完的文件已不再被猜测迁移（`unmatched` 上报，事务回滚），但  
  scanPaths 前缀仍整段重写且 `purgeScanSnapshot`，下次重扫仍可能丢弃未拷完的文件，进而被  
  孤儿清理擦洗元数据。建议 `unmatched>0` 默认不提交，提供显式 `force`。
- **千行文件尾部**：剩 4 个（`data.ts` 2488、`video-card` 1282、`video-player` 1253、  
  `people-page` 1141），继续「只搬不改」即可，不再单列 P1。
- `index.ts` 约 155 行 `__test` 钩子仍在生产入口；`access.ts` 的 `linkableAllowedHosts()`  
  仍无调用者。

---

## 8. 推进方案（按 ROI）

**阶段 0 — 交付落地（今天）**

1. 建 v0.3.2 Gitee Release（分卷），另一台机验证更新检查。
2. `[Unreleased]` → 0.3.3，`npm run test:all` 后打标签、发第二个 Release。

**阶段 1 — 跨端闭环（1 周）**

1. 成员切换软刷新 + 脚注；WebKit「Download to device」；i18n 入口收窄；手机分区选择器 +  
   2 条 E2E。

**阶段 2 — 可运营（第 2 周）**

1. 延迟直方图 + 磁盘/队列/缓存 gauge + 备份时间戳回填 + `videos_total` 口径 + scrape/alerts 模板。
2. 文档清账（第 6 节）。

**阶段 3 — 持续**

1. HLS 指纹摘要；remap `force` 语义；4 个剩余大文件续拆；测试钩子只在测试器注册。

**每阶段验收**：`npm test` 三组与组件门槛不回退；E2E 双引擎绿；不把「已标注限制」写成「已解决」。

---

## 9. 成功指标

- 发布：Gitee `releases/latest` 有 v0.3.2 / 0.3.3；干净设备收到更新提示；`release:check` 在  
  版本提交上通过；`[Unreleased]` 空转不超过一个迭代。
- 跨端：成员切换不整页刷新；WebKit 按钮文案无「离线」承诺；手机 E2E ≥ 3 条。
- 可观测：能抓到 P95 与磁盘/队列 gauge；备份停摆 48h 可配告警。
- 文档：两份 README 的投屏与回收站表述与代码一致；部署模板无旧版本/占位符。

---

## 10. 不建议做的事

- 不把「checklist 已写」当「Release 已建」；不在没有 Release 的情况下继续堆功能发新 tag。
- 不把回收站 E2E 的不稳定当「重跑就好」接受进门禁（本轮并发压力已证明修好了，别回退）。
- 不为凑覆盖率把 89% 往 99% 死磕；不引入 i18next；不把成员升级成账号系统。
- 不给 DLNA 做厂商私有续看协议；不在 WebKit 真机验证前宣称应用内离线可播。
- 不在拆分 PR 里改行为。

---

## 11. 开发约定（继承并补充）

1. 持久化状态改动必须有冷重启用例（第二十一轮）。
2. 依赖 OS 的能力必须有真机 E2E 或 smoke（第二十二轮）。
3. 新增确认弹框前先定级 L0/L1/L2（第二十三轮）。
4. 跨引擎能力按引擎分流文案与入口（第二十三轮）。
5. 修复类故障不得在 `[Unreleased]` 停留超过一个功能迭代周期（第二十三轮）。
6. 改造本身要补回归防线：UI 结构改动要有冷启动/真实手势 E2E（第二十四轮）。
7. 新增写端点必须同时过同源写校验与能力校验（第二十四轮）。
8. 覆盖率口径必须覆盖 `.ts`（第二十四轮）。
9. OS 集成的性能要按最差机器验收（第二十五轮）。
10. E2E 门禁必须绿得稳定；teardown 失败不得掩盖主断言（第二十五/二十六轮）。
11. **性能修复要公开验证口径**：冷启动/热身后分别测量并记录（本轮；回收站首删 5s、热身后  
    1.7s 都是实测，不应只报最好值）。
12. **P0 交付项按天复核**：远端 Release、标签指向、`release:check` 三者要一起看，代码绿不等于  
    交付完成（本轮）。
