# VideoVault 功能短板分析（第二十五轮）

> **评估基线**：`fc552b0`（`test: count every client module in coverage, gate e2e and smoke, widen the browser suite`，
> 版本号 0.3.2，工作树干净）。
> **方法**：四套测试 + lint 全量实跑（含两次完整 E2E 对照）；对照第二十四轮（`7f6b9d2`）逐项复核
> 代码与远端状态（Gitee API、`git ls-remote`）；对回收站耗时做实机测量（本机回收站 26,461 条
> `$I` 记录）。结论只写有证据的部分；已修复项不再列为短板。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

第二十四轮点名的**交互缺陷与交付工具链已经修好**（深链冷启动、字幕遮罩、设置 E2E、
`release-notes.mjs`、`--require-tag`、Gitee checklist、覆盖率口径纳入 `.ts`），但**交付最后一
公里没走完**：Gitee 上 Release 数量仍为 **0**，「检查更新」从第一个版本起就没有工作过；同时
本机实测**删一个视频进回收站要 23.5 秒**（回收站 2.6 万条记录全量扫描 ×3 次），既是用户可感的
性能缺陷，也是回收站类 E2E 在机器有负载时 6 连败的根源。安全收口（第二十四轮第 4 节）**原样
悬置**。短板已收敛为三件事：**发布落地、Windows 回收站性能、安全收口**。

---

## 1. 本轮实测

- typecheck：`tsc -b` 通过；lint 0 错误、5 个既有 react-hooks 警告。
- 单测：699 个，698 通过、1 跳过。
- 组件：68 文件 / 1233 用例全过；覆盖 **89.39% statements/lines、88.77% branches、79.73% functions**
  （门槛 88/87/78/88）；零覆盖文件已清零（上轮 14 个）。
- 集成：72 个全过。
- E2E：**17 个 spec / 60 条**。第一次全量在集成测试并发负载下 **50 过 / 6 败**（失败的恰好全是
  回收站往返类：cleanup、duplicates、trash × 2 引擎）；机器空载重跑 **56 过 / 4 跳过 / 0 败**。
- 实机测量：单个视频 `batch-delete`（进回收站）**23.5 秒**，`trash/restore` **6.6 秒**；
  本机回收站 `$I` 记录 **26,461** 条。
- 远端实证：`git ls-remote` 有 `v0.3.2` 标签（指向 `9e5f642`）；Gitee API
  `releases/latest` → **404**，`releases` 列表 **`[]`**——一个 Release 都没有。

---

## 2. 对照第二十四轮的进展确认

**已完成（不再列为短板）**

- 第 3 节四个可复现缺陷全部修复并有防线（`2af1a2d`）：`?settings=` 冷启动直达 + 落地不漂移、
  首启「Set a password」落到 Access Password、字幕 Offset/Size/Background/Upload 移入弹层内
  可点、设置 E2E 改为「Common 先在、Advanced 展开再验」，并新增深链冷启动 / 高级分区深链 /
  banner 分区三条断言。每个缺陷先复现再修。
- 交付工具链（`d75755d`）：`check-release --require-tag`（缺标签即失败）、
  `scripts/release-notes.mjs`（只发当前版本段）、`release.yml`/`release:win` 直调脚本绕开
  PowerShell 参数透传、`docs/release-checklist.md` 五步 Gitee 发版（含 100MB 附件分卷做法）、
  打包器 junction 修复。`v0.3.2` 标签已推送远端。
- 覆盖率口径（`fc552b0`）：`coverage.include` 扩到 `src/**/*.{ts,tsx}`，37 个 `.ts` 纳入统计；
  基线注释删除、ratchet 改记 CHANGELOG；e2e/配置纳入 lint 与 `tsconfig.e2e.json`（顺手抓出
  hls-playback 三处真实类型错误）；`test:all`（typecheck+lint+test+build+e2e+smoke）成为发版
  前置；E2E 夹具开启人脸流水线与查重。
- Chromecast 进度回写（`0d9031b`）：sender 每 5 秒 + MEDIA_STATUS/MEDIA_FINISHED 读 receiver
  时钟写回观看进度，会话结束冲刷末位。
- 设置页 Common/Advanced 分流、搜索、深链、L0/L1/L2 确认分级（`4793cb5`，带 Undo toast）。
- 结构债大头已还：`stream.ts` 拆九模块、`data.ts` 拆 schema/migrations/backup、
  library/people/scan 拆子模块、`video-player` 抽四 hooks、layout/duplicates 拆分——
  ≥1000 行文件从 10 个降到 4 个（`data.ts` 2488、`video-card` 1282、`video-player` 1253、
  `people-page` 1141）。

**未动（本轮继续跟踪）**

- 安全第 4 节全部五项；可观测性第 6 节全部；i18n 收窄/收尾；成员切换软刷新；WebKit 离线语义；
  移动端 E2E；README 投屏进度表述；HLS 指纹内容摘要；remap 未拷完文件的远期孤立。

---

## 3. P0 — 发布链路最后一公里：Gitee 上一个 Release 都没有

**证据**

- `GET https://gitee.com/api/v5/repos/angelowang/VideoVault/releases` 返回 `[]`，
  `releases/latest` 返回 404（2026-12-03 实测）。
- `update-check.ts` 读的正是这个接口：About 面板「Check for updates」**从 v0.2.0 起从未成功
  过一次**，用户永远看不到有新版本。`docs/release-checklist.md` 开头自己写明了这一点
  （「v0.3.2 的 Release 建好后，这条链路才第一次接通」），但 checklist 写完（12-01）至今
  没有被执行。
- 附带约束已写进 checklist：zip 208.6 MiB > Gitee 社区版 100MB 单文件上限，需分卷上传再合并
  ——可行但每次发版都是手工负担。
- 另一半节奏问题：`v0.3.2` 标签指向 `9e5f642`，而设置页分流、深链修复、确认分级、覆盖率口径
  等全部在标签之后（`4793cb5`…`fc552b0`），躺在 `[Unreleased]`。等于又一批完成的功能与修复
  停在仓库里（开发约定第 5 条明文禁止）。

**办法与方案**

1. 今天就按 `docs/release-checklist.md` 把 **v0.3.2 的 Gitee Release** 建出来（分卷上传 +
   粘贴 `release-notes.mjs` 输出），在另一台机验证「检查更新」能提示 0.3.2。
2. 把 `[Unreleased]` 里的设置分流与修复整理成 **0.3.3**（或 0.4.0，分流算 feature），跑完
   `npm run test:all` 后打标签发版；此后维持「修复不过夜出下一个版本」的节奏。
3. `release:win` 在打包完成后**顺手跑 `check-release` + 提示下一步是建 Release**，把
   「打完标签就有人管」写进脚本输出；有条件时给 `release:win` 加 `--split` 自动分卷并生成
   用户侧合并脚本，消除每次手工分卷。
4. 长期：Gitee Go 或标签镜像到 GitHub，让 workflow 真正醒来；在这之前把「GitHub CI 休眠、
   以本机 `test:all` 为准」写进 README 的发版段落，避免误以为有 CI 兜底。

**验收**：Gitee `releases/latest` 返回 v0.3.2（随后是 0.3.3）；干净设备 About 提示新版本；
`[Unreleased]` 不含已完成功能。

---

## 4. P1 — Windows 回收站操作 10–25 秒，且拖垮相关 E2E

**证据**

- 本机回收站 `$I` 元数据 **26,461** 条（实测脚本遍历全部盘符 `$Recycle.Bin`）。
- E2E 服务器日志：`POST /api/videos/batch-delete 200 23457ms`（删 1 个 20 秒的样片）、
  `POST /api/trash/:id/restore 200 6594ms`。对用户来说就是「点删除后转圈 20 多秒」，
  README 对「一键还原」没有任何延迟说明。
- 根因是**每次操作全量扫描整个回收站的 PowerShell**：`getWindowsRecycleBinQuotas`（配额预检，
  遍历所有盘所有 `$I`）、`verifyInWindowsRecycleBin`（落盘核验，再遍历一遍）、
  `restoreFromWindowsRecycleBin`（找记录，第三遍，之后还要 shell undelete + 最长 30 秒轮询）。
  耗时随 bin 条目数线性增长，新装机器快、重度用机慢到不可用。
- 连带影响：第一次全量 E2E 在集成测试并发负载下，cleanup / duplicates / trash 两条引擎共
  **6 个用例失败**（teardown 里 `GET /api/trash` 直接 `read ECONNRESET`，主流程错误被 finally
  掩盖）；空载重跑 56 全过。`test:all` 已是发版前置，回收站用例不稳定 = 发版被堵。

**办法与方案**

1. **把三次全量扫描合并为一次有界查找**：verify/restore 只为「找这几个 name+size」服务，
   命中即停（restore 找到第一条匹配就 break，verify 按 item 去重短路）；配额预检做 60 秒 TTL
   缓存，不必每次删除都重新数 2.6 万条。
2. 复用单个 PowerShell 会话完成「配额 → 删除 → 核验」，省掉三次进程冷启动。
3. 删除/还原是秒级阻塞的主机操作：请求侧给进度或至少 toast「回收站操作可能需要数十秒」，
   路由层加 `await` 超时上限与日志耗时打点（顺手进 metrics，见第 7 节）。
4. E2E：回收站类 spec（trash/cleanup/duplicates）加 `test.describe.configure({ mode: 'serial' })`
   与更宽的轮询超时；teardown 用 try/catch 包住，不让 finally 的错误掩盖主断言；
   `test:all` 文档注明不要与其它重负载并行。

**验收**：2.6 万条 bin 的机器上单文件删除 < 3 秒、还原 < 5 秒；回收站 E2E 在负载下连续
3 次全绿；主断言失败时报告里显示的是主断言而不是 teardown 的 ECONNRESET。

---

## 5. P1 — 安全收口（第二十四轮第 4 节，原样悬置）

五项全部未动，证据与上轮一致（本轮逐一复核过源码）：

- 四个写端点仍无 `isTrustedWriteRequest` 同源写校验：`POST /api/videos/:id/hls-prewarm`
  （`hls-playlist.ts:172`，**连能力校验都没有**，跨域表单即可触发实时转码烧 CPU）、
  `POST /api/videos/:id/cast-token`（`stream.ts:54`，任意请求可铸两小时令牌）、
  `POST /offline-prepare` 与 `DELETE /offline-file`（`offline.ts:69,151`，仅
  `capabilityAtLeast`，无密码信任 LAN 时全员 manager）。对照合规写法：`watch.ts:54`、
  `share.ts:130`、`meta.ts:25` 都是 `isTrustedWriteRequest` + 能力双检。
- `GET /api/trash`（`trash.ts:75`）仍无任何门禁，viewer 与无密码 LAN 客户端可枚举全部原始
  媒体绝对路径，而同资源写操作全部 host-only。
- LAN 信任仍只能开不能关：`auth.ts:258` 只有 `setLanTrusted(true)`，`exposure.ts:49` 的
  `setLanTrusted(false)` 无调用者；应用内无法撤销「信任此网络」。
- `clientKey()`（`access.ts:232`）仍固定取 XFF 最后一项，`VIDEOVAULT_TRUST_PROXY_HOPS`
  没接入；两级代理下全家塌进一个限流桶。
- `share.ts:48` 的 `decodeURIComponent` 仍无 try/catch（畸形 Cookie `%` → 500），
  `shareGrants` Map 仍只增不减。

**办法**：见第二十四轮第 4 节方案 1–6，本轮不重复展开；新增一条优先级判断——
`hls-prewarm` 无任何校验，应第一个修。

**验收**：无密码信任 LAN 下，外部页面对四个端点的跨域 POST 全部 403；有密码时 viewer 列
trash 得 403；应用内可撤销 LAN 信任；两级代理下限流桶独立；畸形 Cookie 不 500。

---

## 6. P1 — 跨端与交互闭环仍差三步

- **成员切换仍整页 `window.location.reload()`**（`profile-switcher.tsx:72`），切换丢滚动、筛选与
  打开的对话框；菜单仍无「成员共享资料库密码，不是独立登录」脚注。
- **WebKit 离线语义未分流**（`offline-button.tsx:98-104`）：非 Chromium 主按钮仍是
  「Save an offline copy (may not play offline…)」，成功 toast 仍是「Offline copy saved」；
  原生下载入口已在播放页但不是主操作，两条路径语义冲突。第二十四轮建议的「Download to
  device」文案与设置页双列表未做。
- **i18n 仍是半成品**：字典 63 键、调用者 6 个组件（`main-tabs`、`settings-nav`、
  `appearance-section`、`about-section`、`settings-modal`、`ui/toast`）；appearance 的语言
  入口仍只写「Language」，用户以为切了就全中文。第二十四轮已要求「本轮必须选」收窄或收尾
  ——两个都没发生。
- **移动端仍只有 1 条用例**（`mobile.spec.ts:7`）；设置导航在手机视口 `hidden md:block`
  直接消失，播放器约 13 个图标挤一行无换行策略。第二十四轮建议的 2–3 条 Pixel 7 用例未做。

**建议**（从上轮方案里取最短路径）：

1. 成员切换：失效重拉成员作用域 store，失败才回退 reload；加脚注一行。
2. 非 Chromium 主按钮改「Download to device」并去掉 offline 语义；设置页分「应用内离线
  （Chromium）」与「已下载到设备」；WebKit E2E 断言按钮文案。
3. i18n 本轮直接**收窄**（成本最低）：入口改「Navigation & settings language (Beta)」+
   一行覆盖范围说明；收尾作独立批次。
4. 手机：设置分区选择器 sheet + 播放器图标 `aria-label`/换行；补 2 条 E2E（改播放器设置、
   多选勾选）。

---

## 7. P2 — 可观测性：gauge 比上轮多了，但告警仍无从谈起

**已有**：14 个指标（up/uptime/内存/请求分类计数/视频数/扫描路径数与不可达数/数据库可写/
ffmpeg 并发/备份时间戳），`scan_paths_unreachable` 与 `database_writable` 已是告警可用的
信号。

**仍缺**（对照第二十四轮第 6 节）：

- `http_request_duration_seconds` 直方图/汇总没有——`app.ts` 算了每次耗时却不聚合，P95 抓不到；
- 磁盘余量、转码队列深度、缓存字节、转码失败数没有（`health.ts` 里有、Prometheus 看不见）；
- `lastBackupAt` / `lastBackupVerifiedAt`（`data-backup.ts:38-39`）仍是内存变量，重启归零 →
  重启后 `videovault_last_backup_timestamp_seconds` 报 0，可能误告警或掩盖停摆；
- `videos_total` 仍数快照行（`observability.ts:133`），掉线硬盘的视频被计入，与 `/api/videos`
  口径不一致；
- 仓库里没有 `deploy/prometheus.yml` 与 `deploy/alerts.yml`，告警规则为零。

**办法**：按上轮方案补直方图与 gauge、启动回填备份时间戳、健康过滤 `videos_total`、
提供只读抓取路径（token 或 loopback 白名单），随附 scrape 与 alerts 模板
（up==0、database_writable==0、unreachable>0、备份年龄>48h、RSS 增长）。

---

## 8. P2 — 文档一致性残留

- `README.md:246` 与 `README.en.md:43` 仍写「DLNA 与 Chromecast 都不回写进度」——Chromecast
  回写已落地（0.3.2），只有 DLNA 是协议墙。两处都应拆开表述。
- `README.md:23` 仍称删除「进入系统回收站」——macOS/Linux 实际是应用内 `data/trash`；
  同段建议补一句 Windows 回收站操作在大 bin 上可能需要数十秒（与第 4 节一致）。
- `README.en.md` 仍缺查重内部机制与扫描路径 remap 段落；远程访问指南仍只有中文。
- 部署残留：`docker-compose.yml` / `deploy/compose.remote.yml` 镜像标签仍写死旧版本；
  `deploy/videovault.service` 仍是 `github.com/your-org` 占位；`release.yml` 的 multi-arch
  文案与 `Dockerfile`（无 `platforms`/`USER`）不符（第二十四轮第 8 节原样）。

---

## 9. P2/P3 — 数据与架构残留

- **HLS 指纹仍可被「同大小同 mtime」替换绕过**：`hls.ts` `expectedHlsFingerprint` 只记
  size/mtime/encoder/quality/rungs/audioTracks/ladder，无 inode/ctime/内容摘要；`touch -r`
  保留时间戳的替换会继续播旧转码。建议加首尾内容采样摘要并提升缓存版本。
- **remap 部分拷贝**：已改进——`unmatched` 不再被猜测迁移（「stays untouched and is
  reported」），事务失败会 `reloadData()` 回滚；但 scanPaths 前缀仍整段重写并 `purgeScanSnapshot`，
  未拷完的文件在下次重扫仍可能被丢弃后遭孤儿擦洗。建议默认 `unmatched>0` 不提交，提供
  显式 `force`。
- **千行文件**：剩 4 个（`data.ts` 2488、`video-card` 1282、`video-player` 1253、
  `people-page` 1141）——比上轮 10 个好得多，继续「只搬不改」即可，不再单列 P1。
- `index.ts` 仍挂约 155 行 `__test` 钩子；`access.ts` 的 `linkableAllowedHosts()` 仍无调用者
  （第二十四轮第 9 节残留）。

---

## 10. 推进方案（按 ROI）

**阶段 0 — 发布落地（今天，0.5 天）**

1. 按 checklist 建 v0.3.2 Gitee Release（分卷），另一台机验证更新检查。
2. 整理 `[Unreleased]` → 0.3.3，`test:all` 后打标签发版。

**阶段 1 — 回收站性能与 E2E 稳定（1–2 天）**

3. 三次全 bin 扫描改有界查找 + 配额 TTL + 单会话；删除/还原加耗时打点与用户提示。
4. 回收站类 E2E 串行化 + teardown 不掩盖主断言；负载下 3 连绿验收。

**阶段 2 — 安全收口（第 1 周）**

5. `hls-prewarm` 先修（无任何校验），其余三个写端点补 `isTrustedWriteRequest`；
   `GET /api/trash` 提权；`untrust-lan`；`clientKey` 跳数；分享 Cookie/Grant 加固；
   五条安全回归用例。

**阶段 3 — 跨端闭环（第 2 周）**

6. 成员切换软刷新 + 脚注；WebKit「Download to device」；i18n 收窄；手机设置选择器 + 2 条 E2E。

**阶段 4 — 可运营（第 3 周）**

7. 直方图 + 磁盘/队列/缓存 gauge + 备份时间戳回填 + `videos_total` 口径 +
   `deploy/prometheus.yml`/`alerts.yml`。
8. 文档清账（第 8 节）；HLS 指纹增强；remap `force` 语义；`data.ts` 续拆。

**每阶段验收**：`npm test` 三组 + 组件门槛不回退；相关 E2E 双引擎通过；不把「已标注限制」
写成「已解决」。

---

## 11. 成功指标

- 发布：Gitee `releases/latest` 有版本；干净设备能收到更新提示；`[Unreleased]` 空转不超过一个
  迭代。
- 性能：2.6 万条 bin 机器上删除 < 3s、还原 < 5s；回收站 E2E 负载下 3 连绿。
- 安全：四个端点跨域 POST 全 403；viewer 列 trash 403；可在应用内撤销 LAN 信任。
- 跨端：成员切换不整页刷新；WebKit 按钮文案无「离线」承诺；手机 E2E ≥ 3 条。
- 可观测：能抓到延迟 P95 与磁盘/队列 gauge；备份停摆 48h 可配告警。

---

## 12. 不建议做的事

- 不把「checklist 已写」当成「Release 已建」；也不要在没有 Release 的情况下继续堆功能发新 tag。
- 不为凑覆盖率把 89% 往 99% 死磕——先把回收站性能与安全收口做完。
- 不给 DLNA 做厂商私有续看协议；不在 WebKit 真机验证前宣称应用内离线可播。
- 不引入 i18next；不把成员升级成账号系统。
- 不在拆分 PR 里改行为；不把回收站 E2E 的不稳定当成「重跑就好」接受进发版门禁。

---

## 13. 开发约定（继承并补充）

1. 持久化状态改动必须有冷重启用例（第二十一轮）。
2. 依赖 OS 的能力必须有真机 E2E 或 smoke（第二十二轮）。
3. 新增确认弹框前先定级 L0/L1/L2（第二十三轮）。
4. 跨引擎能力按引擎分流文案与入口（第二十三轮）。
5. 修复类故障不得在 `[Unreleased]` 停留超过一个功能迭代周期（第二十三轮）——本轮再次违约，
   0.3.3 必须尽快跟上。
6. 改造本身要补回归防线：UI 结构改动要有冷启动/真实手势 E2E（第二十四轮）。
7. 新增写端点必须同时过同源写校验与能力校验（第二十四轮）。
8. 覆盖率口径必须覆盖 `.ts`（第二十四轮）。
9. **OS 集成的性能要按最差机器验收**：回收站这类会全量枚举系统状态的路径，必须在数千条
   记录的环境实测耗时，不能只在新装快机上过用例（本轮）。
10. **E2E 门禁必须绿得稳定**：进入 `test:all` 的用例若在正常负载下可失败，它就不是门禁而是
    赌博；先修稳定性再谈覆盖（本轮）。
