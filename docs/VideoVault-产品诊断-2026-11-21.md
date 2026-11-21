# VideoVault 产品诊断（2026-11-21）

> **诊断对象**：当前工作区的 VideoVault（`package.json` name `video-manager`）。
> **评估基线**：HEAD `cf61cb9`（2026-11-21 02:06），工作区干净。
> **运行数据**：在册 1,147 部影片；数据库 5.6 MB；`data/` 719 MB（截图 468 MB、模型 183 MB、缩略图 27 MB）；64 个测试文件；`src` + `server` 共 44,137 行 TS/TSX。
> **方法**：以磁盘实际代码为准逐项复核，对照 `docs/` 历轮报告与项目记忆去重；已闭环项不再算短板。
> **格式**：纯文字清单，无表格。

---

## 0. 一句话结论

核心播放、转码、字幕、多成员、权限、离线、查重、灾备八条链路已经闭环，工程护栏强于绝大多数同规模个人项目。**当前短板已从“能不能用”转为“好不好用、能不能被更多人用起来”**：内容层缺自动刮削，交付层实质绑定 Windows，默认层过度信任局域网，规模层搜索仍全量计算，体验层中英混排且只有暗色主题。

如果只做三件事：**补元数据/海报管线、把安装变成一条命令、把默认安全与移动端补齐**。这三件分别决定“价值感知、漏斗顶端、使用场景”。

---

## 1. 七维体检

- **功能完整性：B**。媒体库管理闭环完整（扫描、标签、评分、片单、剧集、人物、查重、回收站、转码、字幕、离线、DLNA）。缺口集中在“内容层”（自动元数据、海报、在线字幕）与“传播层”（分享、远程访问）。
- **用户体验：B-**。主流程顺滑，虚拟化、快捷键、空状态、错误 toast 都做了；但中英混排、仅暗色、原生 `prompt/confirm`、移动端 hover 依赖拉低一致性。
- **性能稳定性：B+**。FFmpeg 池、队列上界、单实例锁、优雅关停、WAL、备份校验都在；天花板在大库搜索与冷缓存遍历——仍是 Node 单线程内的全量 JS 计算。
- **兼容性：C+**。浏览器端现代 Chromium/Safari 可用，但回收站删除、资源管理器定位是 Windows/PowerShell 实现，Linux/NAS 上核心整理动作直接 501；无浏览器 E2E 门禁。
- **转化路径：C**。源码 + Node 22 + 原生模块安装；无一键包/容器/服务化；首次扫描无 ETA/取消；无演示库与迁移工具。非技术用户很难走到“首次播放”。
- **安全隐私：B**。Host 白名单、DNS rebinding 防护、scrypt、会话失效、限流、能力矩阵、CSP 都做得比预期好；软肋是默认监听全部网卡 + 默认无密码 + DLNA 默认开启 + 明文 HTTP。
- **运营能力：C**。功能迭代快，但版本仍是 `0.1.0`、无 git tag、无 LICENSE、应用内无版本/更新/反馈入口、无指标导出与错误聚合，无法量化激活与留存。

---

## 2. 转化路径口径

本地自托管产品的漏斗不是“注册→付费”，而是：

**发现 → 部署 → 首次扫描 → 首次成功播放 → 首次整理（标签/评分/片单）→ 次周回访 → 向他人展示/推荐**

对应断点：

- 发现 → 部署：README 很长但面向开发者；无截图、无演示、无安装包、无 Docker；Node 版本与原生模块是硬门槛。
- 部署 → 首次扫描：要理解“扫描路径”“主机本机权限”；首次扫描只有秒数，没有进度、ETA、取消。
- 首次扫描 → 首次播放：旧编码/HEVC 要走重封装或转码，等待期解释充分，但“为什么这个文件不能直接播”仍需用户理解编码概念。
- 首次播放 → 首次整理：标签、评分、国家/场景/人物全靠手填；没有自动分类建议，整理成本高。
- 回访 → 传播：没有单视频/片单分享链接，没有海报式分享图；口碑传播只能靠“来我家看电视”。

---

## 3. 主要短板（按影响排序）

### 3.1 内容层缺失：没有自动元数据与海报墙

- **影响程度**：高 · **建议优先级**：P0
- **问题表现**：影片信息只来自文件名离线解析或手工填写；没有 TMDB/豆瓣/NFO 刮削，没有官方海报、背景图、演职员表、类型、简介的自动填充。卡片视觉主要靠自动截帧，同一剧集/同一场景的缩略图高度相似。`VideoMeta` 已预留 `cast`、`studio`、`synopsis` 字段，但没有采集管线。
- **可能原因**：产品起点是“本地文件管理”而非“媒体中心”；刻意避免外网依赖与 API key；元数据模型先于采集能力落地。
- **受影响场景**：新装 500 部影片的家庭，首周要手动补几百条标题/年份/简介；老人和孩子只能凭文件名和截图选片；“像在线视频网站一样浏览”的核心卖点被削弱；换设备/重装后手工元数据虽在库里，但视觉资产仍不成体系。
- **证据**：`src/lib/meta-suggest.ts` 无任何网络请求；`src/lib/types.ts` 的 `VideoMeta` 只有手填字段；README「智能识别」明确为“从文件名离线解析”。

### 3.2 交付层缺失：安装门槛高，且实质绑定 Windows

- **影响程度**：高 · **建议优先级**：P0
- **问题表现**：唯一安装方式是克隆源码 + `npm install` + `npm run dev/start`；要求 Node 22/24；`better-sqlite3`、`onnxruntime-node`、`ffmpeg-static` 都是原生/平台相关依赖；无 Dockerfile、无 compose、无安装包、无 systemd/Windows 服务；`一键启动方案.md` 已标注搁置。更关键的是，回收站删除与“在资源管理器中定位”由 PowerShell + `Microsoft.VisualBasic.FileIO` 实现，非 Windows 平台批量删除直接返回 501。
- **可能原因**：开发者自用、Windows 主机优先；原生模块打包成本高；一键启动方案因 `dist` 复用风险被主动搁置。
- **受影响场景**：NAS/Linux 用户装好后发现“能看不能删”，整理闭环断裂；非技术家庭成员无法独立部署；每次升级要进终端，长期停留在旧版本。
- **证据**：仓库无 `Dockerfile`/`compose`；`server/core/recycle.ts` 仅调用 `powershell.exe`；`server/routes/library.ts` 的 `batch-delete` 在非 win32 返回 501；`一键启动方案.md` 顶部“已搁置”。

### 3.3 安全默认值：局域网开放 + 无密码 + DLNA 广播

- **影响程度**：高 · **建议优先级**：P1（修复成本低，应尽快做）
- **问题表现**：默认监听全部网卡（`VIDEOVAULT_BIND` 不设即全开放）；访问密码是可选且默认关闭；DLNA 默认开启。未设密码时，同网段任何设备可浏览、播放全部内容，并可写入标签/评分/片单等元数据（文件删除/移动仍限主机）。README 将其定义为“可信局域网模式”。
- **可能原因**：以家庭 LAN 为默认信任域，优先降低上手摩擦；DLNA 默认开是为了“电视即插即用”。
- **受影响场景**：宿舍、合租、咖啡馆、访客 WiFi；电视/机顶盒长期广播媒体库；旧路由或访客网络隔离失效；设备转卖/借用后库内容暴露。
- **证据**：`server/core/server-config.ts` 默认 `BIND_LOOPBACK=false`；`server/core/access.ts` 的 `isTrustedWriteRequest` 对同源请求直接放行；`server/core/data.ts` 的 `dlnaEnabled` 默认 `true`；`server/routes/dlna.ts` 在 `!hasPassword()` 时直接放行。

### 3.4 规模层：大库搜索与冷启动仍是全量 JS 计算

- **影响程度**：中高 · **建议优先级**：P1
- **问题表现**：`/api/videos` 的搜索为**每一行**重建 haystack（11 个字段数组展开、`join`、`toLowerCase`），再过滤、排序；行数据与元数据全量常驻内存；排序结果最多缓存 16 份完整数组；冷缓存时存在 `readdirSync`/`statSync` 同步全树遍历，直接在请求线程内执行。当前 1,147 部规模无感，但产品对外承诺“上万条流畅”。
- **可能原因**：SQLite 只作持久化，查询在 JS 内存完成；没有预计算搜索列或 FTS5；没有 worker 线程隔离重计算；历史优化集中在分页与游标，未触及匹配本身。
- **受影响场景**：5 万+ 库输入搜索词时首字延迟、结果抖动；机械盘/网络盘冷启动首屏白屏；搜索重计算期间 HLS 分片响应被事件循环拖慢，播放出现卡顿；多成员同时搜索时 CPU 争抢。
- **证据**：`server/routes/library.ts` 的 `filterRowsForQuery` 在 `rows.filter` 内逐行构建 haystack；`server/core/scan.ts` 的 `scanDirectoryRaw` 为同步遍历，被 `buildLibraryRowsMemo` 等请求路径调用。

### 3.5 移动端与离线能力不对等

- **影响程度**：中高 · **建议优先级**：P1
- **问题表现**：没有 Media Session API，手机锁屏、耳机线控、车载蓝牙都拿不到播放控制与元数据；没有画中画按钮；离线是整文件下载进 Cache API + `blob:` 回放，单文件上限 512 MB、总量 2 GB，主流电影（2–4 GB）基本存不下；HLS 单档位，无清晰度选择/ABR；DLNA 播放不写观看进度（协议限制）。
- **可能原因**：桌面浏览器优先；离线走最简实现以避开 MSE 下载复杂度；转码计划只做“能播”不做“多档”。
- **受影响场景**：通勤/飞行前想缓存一部电影，发现超过 512 MB；手机锁屏后无法暂停/下一集；电视端看完一集，回浏览器“继续观看”断档；弱网下只能整段等待，不能降清晰度。
- **证据**：`src` 全局无 `navigator.mediaSession`；`src/lib/offline.ts` 常量 `OFFLINE_MAX_FILE_BYTES = 512MB`、`OFFLINE_MAX_TOTAL_BYTES = 2GB`；播放器控制条无 `requestPictureInPicture`。

### 3.6 体验一致性：中英混排、仅暗色、原生弹窗

- **影响程度**：中 · **建议优先级**：P1
- **问题表现**：主界面是英文，但 `profile-switcher`、`duplicates-page`、`smart-filters`、`history-page` 等 6 个组件里散落约 120 处中文文案；`<html lang="en" class="dark">` 固定英文语言与暗色主题，CSS 只有一套暗色变量；删除成员、删除智能片单、设置 PIN、重命名片单使用 `window.confirm/prompt`，与设计系统割裂，移动端尤其突兀。
- **可能原因**：多轮迭代由不同时间点追加，没有 i18n 抽象与文案规范；暗色是初始视觉方向，未做主题切换；原生弹窗是最省事的实现。
- **受影响场景**：中文用户在最高频的“切成员/处理重复/管理智能片单”流程里遇到语言跳变；白天/投影环境阅读吃力；移动端弹出系统 prompt 时键盘遮挡、无法校验、无法样式化。
- **证据**：`src/components/profile-switcher.tsx`（48 处）、`duplicates-page.tsx`（35 处）、`smart-filters.tsx`（21 处）、`history-page.tsx`（10 处）；`index.html` 的 `lang="en" class="dark"`；`src/index.css` 仅一套 `:root` 暗色变量。

### 3.7 运营能力：版本、许可、更新、观测、反馈五缺

- **影响程度**：中 · **建议优先级**：P1
- **问题表现**：`package.json` 仍是 `0.1.0`，仓库无 git tag、无 LICENSE；应用内不显示版本号，不检查更新，没有更新日志入口，没有反馈入口；可观测性只有滚动文件日志 + `/api/health`，无指标导出、无前端错误聚合、无匿名使用统计；自动备份不加密，也没有恢复演练脚本。
- **可能原因**：个人项目节奏，重功能轻交付；隐私优先刻意不做遥测；备份以“能恢复”为目标，未考虑“被拿走”。
- **受影响场景**：新用户无法判断自己装的是哪个版本、该不该升级；出问题只能靠描述复现，MTTR 高；开源使用者看到无 LICENSE 直接离开；备份盘/网盘被拷走即泄露观看历史、人脸数据与成员姓名。
- **证据**：`package.json` version `0.1.0`；`ls LICENSE*` 为空；`git tag` 为空；`src` 无版本/更新/反馈组件；`server` 无 `/metrics`、无 telemetry/Sentry 依赖。

### 3.8 在线字幕获取缺失

- **影响程度**：中 · **建议优先级**：P2
- **问题表现**：外挂 `.srt/.vtt/.ass/.ssa` 扫描、上传替换、编码探测、时间轴偏移、字号/背景/默认语言都齐了，但不能在线搜索/匹配/下载字幕，也没有按文件名、哈希、时长自动匹配，不能导入字幕包。
- **可能原因**：避免外部 API key、限流与版权复杂度；离线优先。
- **受影响场景**：外语片、老片、冷门资源缺字幕；用户要跳出应用找字幕、改文件名、再上传；家庭成员不会操作。
- **证据**：`src`/`server` 无 OpenSubtitles/SubDL 等客户端；字幕来源只有本地扫描与上传。

### 3.9 分享与远程访问缺失

- **影响程度**：中 · **建议优先级**：P2
- **问题表现**：没有单视频/片单分享链接、没有二维码、没有只读访客模式；没有 HTTPS，没有公网访问方案（README 明确建议不要暴露公网，只给反代参数）；没有多端库同步/合并。
- **可能原因**：本地优先与安全边界设计；分享会引入鉴权、过期、撤销、带宽等新问题。
- **受影响场景**：想把一个片单发给朋友，只能让对方来家里连 WiFi；出差想继续看，需要自己折腾 Tailscale/反代；两台机器各有一个库，无法合并。
- **证据**：`server/routes` 无分享 token 路由；`src` 无分享组件；README 仅有反代参数说明，无远程访问方案。

### 3.10 缓存治理、整理自动化与兼容性门禁

- **影响程度**：中低 · **建议优先级**：P2
- **问题表现**：截图缓存 468 MB / 1,147 部（约 400 KB/部），默认上限 4 GB，大库会触发 LRU 驱逐，章节在“看过一段时间后”消失；缩略图/截图/重封装/HLS/离线/字幕多份派生副本，没有统一容量看板与一键清理建议；`data/` 还留着旧版 `app-data.json.*` 与多次 `.bak-*`；除人脸聚类、剧集解析、文件名解析外，没有自动类型/标签建议；测试以 Node 单元/集成为主，无浏览器 E2E、无多浏览器矩阵，CI 不覆盖 Safari/iOS 行为。
- **可能原因**：缓存按“可重建”设计，优先保播放；整理自动化需要模型/规则积累；E2E 需要额外基础设施。
- **受影响场景**：小容量 SSD/NAS 长期运行磁盘吃紧；用户发现章节突然没了以为丢数据；万级库整理全靠手工；UI 改动在 Safari/移动端回归无人拦截。
- **证据**：`data/shots` 468 MB；`DEFAULT_SHOTS_CACHE_LIMIT_BYTES = 4GB`；`package.json` 无 Playwright/Puppeteer/Cypress；CI 仅 typecheck/unit/build。

---

## 4. 优化方案

### 4.1 元数据与海报管线（对应 3.1）

- **优先级**：P0
- **改进措施**：
  1. 定义 `MetadataProvider` 接口，先接**本地 NFO + 同目录 `poster.jpg`/`fanart.jpg`**（零网络、零 key、可离线），再接 TMDB（可配置 key）作为增强；豆瓣只做人工跳转，不直接抓取。
  2. 新增后台“元数据补全”队列：按文件名/年份/时长匹配候选，复用现有 `meta-suggest` 的预览表格做批量确认；命中后写入 `title/year/cast/studio/synopsis`，海报写入 `cover` 并带版本号。
  3. 海报/背景图落 `data/metadata/`，带 LRU 与尺寸档（卡片 320px、详情 1280px）；离线时回退到自动截帧，不阻塞播放。
  4. 播放页增加“元数据”分区，展示来源与“重新匹配”；批量操作支持“只补空字段”，避免覆盖手工值。
- **实施难点**：中文片名匹配准确率（TMDB 中文名/别名/年份偏移）；API key 与限流；海报版权与缓存策略；离线优先与外部依赖的冲突；NFO 结构差异大。
- **预期效果**：自动匹配率 ≥ 80%，人工修正率 ≤ 15%，封面覆盖率 ≥ 90%；新库首次整理时间从“逐条手填”降到“批量确认”。
- **验证指标**：`metadata_matched / metadata_total`、`cover_coverage`、`manual_edit_rate`、`time_to_first_organized_library`（首次扫描完成→50% 影片有封面/年份的时间）、海报请求 P95。

### 4.2 交付与平台兼容（对应 3.2）

- **优先级**：P0
- **改进措施**：
  1. 提供多阶段 `Dockerfile` + `docker-compose.yml`：`/data`、`/media` 两个卷，`/api/health` 作为 healthcheck，镜像内预装 ffmpeg 与模型；文档给 Synology/QNAP 挂载示例。
  2. 提供 Windows 便携包（内置 Node 运行时 + 预构建 `dist` + 启动脚本），以及 systemd unit 模板；启动脚本必须做“构建指纹校验”，避免复用旧 `dist` 的历史问题。
  3. 把回收站抽象为 `TrashProvider`：Windows 走 PowerShell，macOS 走 `osascript`/`trash`，Linux 走 `gio trash`/`trash-put`；不可用时降级为“移动到应用内回收目录”，而不是 501。
  4. 首次扫描增加进度条、已扫描/总数、预计剩余时间、取消按钮；扫描完成后给“下一步：补元数据/设密码”的引导。
- **实施难点**：`better-sqlite3`/`onnxruntime-node` 的多平台构建与镜像体积（模型 183 MB）；Windows 便携包与杀软误报；Linux 桌面环境不一定有 `gio`；取消扫描需要可中断的遍历与一致的回滚。
- **预期效果**：安装从“半小时到数小时”降到“一条命令/双击”；Linux/NAS 用户可完成删除闭环；首次扫描可预期、可中断。
- **验证指标**：`install_success_rate`、`time_to_first_value`（下载→首次成功播放，P50 < 10 分钟）、`scan_cancel_rate`、`platform_session_share`（Windows/macOS/Linux）、`delete_success_rate` 按平台。

### 4.3 默认安全与家庭权限（对应 3.3）

- **优先级**：P1（建议 2 周内先做低成本部分）
- **改进措施**：
  1. 首次启动检测“是否监听非 loopback 网卡”：如果是，进入一次性设置向导，要求**设置访问密码**或显式勾选“我信任这个局域网”；不选则默认 `VIDEOVAULT_BIND=loopback`。
  2. DLNA 默认改为关闭；开启时若未设密码，弹出风险确认，并在设置页常驻黄色提示“当前为开放模式”。
  3. 设置页顶部增加安全状态卡：绑定地址、密码状态、DLNA 状态、最近失败登录、当前会话数；一键“收紧为仅本机”。
  4. 备份增加可选加密（`age` 或 SQLCipher），密钥不落盘；提供“恢复演练”脚本与季度提醒。
  5. 增加轻量审计日志（谁、何时、什么操作、来源 IP），仅保留 30 天，主机可查。
- **实施难点**：不能破坏“家人打开就能看”的体验；密码找回；DLNA 与密码互斥的既有语义；加密备份的密钥管理；审计日志的隐私边界。
- **预期效果**：开放实例占比从“默认 100%”降到“用户显式选择后的少数”；隐私暴露面显著缩小；出事可追溯。
- **验证指标**：`instances_with_password_within_24h`、`open_lan_instance_share`、`dlna_on_without_password`、`failed_login_rate`、`audit_coverage`（写操作被记录比例）、`restore_drill_pass_rate`。

### 4.4 大库性能（对应 3.4）

- **优先级**：P1
- **改进措施**：
  1. 在 `buildLibraryRowsMemo` 阶段预计算 `searchText`（名称、标题、年份、标签、cast、studio、synopsis、person、country、scene、device 全部小写归一）与拼音 keys，随行缓存；查询时只做 `includes`，不再逐行 `join/lowercase`。
  2. 超过阈值（如 20,000 行）时把搜索/排序下沉到 SQLite FTS5（中文用 unicode61 + 拼音列），或迁到 `worker_threads`，主线程只做分页与序列化。
  3. 冷缓存路径全部改为 async walk；禁止在请求处理链里调用 `scanDirectoryRaw` 同步遍历；首屏先返回持久化快照，后台刷新。
  4. 默认页大小从 500 降到 200，响应只带卡片必需字段；详情字段按需取。
- **实施难点**：预计算与现有 `rowsKey`/`libraryVersion` 的失效一致性；FTS5 中文分词与拼音列维护；worker 与内存数据的共享/拷贝成本；客户端 fallback 过滤必须与服务端语义一致。
- **预期效果**：10k 库搜索 P95 < 150 ms，50k 库 < 400 ms；冷启动首屏不再被全树遍历阻塞；播放期间搜索不再造成卡顿。
- **验证指标**：`/api/videos` P95（按库规模分桶，日志已有 duration）、`search_first_result_ms`、`cold_start_ttfb`、`event_loop_lag_p95`、`ffmpeg_queue_full_count`、播放中断率。

### 4.5 移动端与离线（对应 3.5）

- **优先级**：P1
- **改进措施**：
  1. 接入 Media Session API：`metadata`（标题/海报/时长）+ `play/pause/seekbackward/seekforward/nexttrack/previoustrack`，锁屏与耳机可用。
  2. 控制条增加画中画按钮（`requestPictureInPicture`），并在不支持时隐藏。
  3. 离线改为**分片缓存 + Range 回放**（或 HLS 离线下载），按设备剩余空间动态配额，单文件上限提到 4 GB；离线时保留字幕/音轨/章节，UI 明确“离线副本可用能力”。
  4. PWA 增加安装引导与“离线可用”标识；移动端把 hover 操作改为常驻底部操作条/长按菜单。
- **实施难点**：iOS PWA 的存储配额与后台下载限制；blob 峰值内存；HLS 离线需要自己实现分片下载与索引；Media Session 在各浏览器支持不一致。
- **预期效果**：手机锁屏可控、可后台；主流电影可离线；移动端播放完成率与回访提升。
- **验证指标**：`mobile_session_share`、`mobile_play_completion_rate`、`offline_save_success_rate`、`offline_play_success_rate`、`pip_usage_rate`、`media_session_command_count`（opt-in 埋点）。

### 4.6 体验一致性（对应 3.6）

- **优先级**：P1
- **改进措施**：
  1. 引入轻量字典（`src/lib/i18n.ts` 即可，不必上 i18next），先统一 6 个组件的 120 处中文文案；加 ESLint 规则禁止 JSX 里硬编码非英文/非字典字符串。
  2. `<html lang>` 随语言切换；新增亮色主题变量与 `prefers-color-scheme` 默认值，设置页提供“跟随系统/暗色/亮色”。
  3. 用现有 `ui/confirm.tsx` 替换 4 处 `window.confirm/prompt`；PIN 输入改为受控 Dialog，支持错误提示与移动键盘。
  4. 统一错误文案与空状态；给图标按钮补 `aria-label`，给菜单补方向键/roving tabindex。
- **实施难点**：文案分散在组件、toast、服务端错误里，容易漏；亮色主题要重新校色（当前大量 `bg-background/80`、渐变、阴影按暗色调的）；测试快照/文案断言需要同步。
- **预期效果**：界面语言一致，浅色环境可用，移动端表单完成率提升；减少“这是不是一个半成品”的信任损耗。
- **验证指标**：`i18n_string_coverage`（字典覆盖的 UI 字符串比例，目标 100%）、`native_dialog_count`（目标 0）、`theme_usage_share`、`form_completion_rate`、`error_toast_rate`。

### 4.7 运营与可观测性（对应 3.7）

- **优先级**：P1
- **改进措施**：
  1. 版本语义化（0.2.0 起），打 git tag，自动生成 release notes；补 LICENSE（需所有者选 MIT/Apache-2.0）；README 增加截图、GIF、3 分钟快速开始。
  2. 应用内“关于”页：版本号、构建时间、更新检查（GitHub Releases API，可关闭）、更新日志、问题反馈链接。
  3. 增加 `/api/metrics`（Prometheus 文本，默认仅本机/登录可读）：请求计数/延迟、FFmpeg 队列、扫描耗时、缓存命中、转码失败、SSE/播放会话数；前端 error boundary 把错误写入本地诊断日志（opt-in 导出）。
  4. 定义最小埋点集（见第 6 节），默认本地聚合、不上传；用户可一键导出诊断包。
- **实施难点**：隐私优先与“可观测”的平衡；GitHub API 限流；指标基数控制；版本升级的迁移与回滚策略。
- **预期效果**：问题定位从“靠描述”变为“看指标/日志”；用户知道该不该升级；开源采用不再被 LICENSE 阻断。
- **验证指标**：`version_adoption_rate`（30 天内升级到最新版比例）、`update_check_ctr`、`mttr`、`crash_free_sessions`、`issue_first_response_time`、`diagnostic_export_rate`。

### 4.8 在线字幕与分享/远程（对应 3.8、3.9）

- **优先级**：P2
- **改进措施**：
  1. 字幕：接 OpenSubtitles REST（key 可选）或本地字幕库索引；按文件名/时长/哈希匹配，下载后走现有编码探测、偏移、默认语言流程；加“字幕来源/许可证”提示。
  2. 分享：生成**签名只读 token**（`/s/:token`，可设过期/撤销/限速），只暴露单视频或片单，不暴露文件路径与主机能力；分享页带海报与“在 VideoVault 中打开”。
  3. 远程：提供 Tailscale/ZeroTier + Caddy/Nginx TLS 的“远程访问”文档与 compose 模板；不做公网直连，不做内置账号体系。
- **实施难点**：字幕 API 限流/版权；分享 token 的撤销与暴力枚举；远程访问的证书与 DNS；家庭上行带宽。
- **预期效果**：外语片可用性提升；片单可传播；出差/异地可看。
- **验证指标**：`subtitle_coverage`、`online_subtitle_match_rate`、`share_link_created`、`share_play_rate`、`remote_session_share`、`share_token_abuse_rate`。

### 4.9 缓存治理、整理自动化与兼容门禁（对应 3.10）

- **优先级**：P2
- **改进措施**：
  1. 设置页增加“存储”总览：数据库/缩略图/截图/重封装/HLS/离线/模型各自占用、命中率、可清理量；截图改 WebP、按需生成、降低默认上限；清理旧版 `app-data.json.*`。
  2. 增加规则型自动标签建议（分辨率/时长/年份/文件夹/剧集），以及“看完未删”“重复低分”等清理视图；不引入大模型。
  3. CI 增加 Playwright 冒烟（Chromium + WebKit），覆盖：空库引导→扫描→播放→字幕→批量标签→移动端视口→分享页；把 `npm run build` 产物作为测试对象。
- **实施难点**：缓存驱逐策略与章节体验的平衡；自动标签误判；E2E 在 CI 上的稳定性与耗时。
- **预期效果**：磁盘增长可解释、可控制；整理从“全手工”变为“建议+确认”；UI 回归在合并前被拦截。
- **验证指标**：`cache_bytes_per_video`、`shots_hit_rate_after_eviction`、`auto_tag_accept_rate`、`e2e_pass_rate`、`regression_escape_rate`。

---

## 5. 30 / 60 / 90 天路线图

### 0–30 天：止血 + 快赢

- 首次启动安全向导（密码或显式信任）、DLNA 默认关闭、设置页安全状态卡。
- 统一 6 个组件的中文文案；替换 4 处原生弹窗；补亮色主题变量（先支持跟随系统）。
- Media Session + 画中画按钮；离线单文件上限提到 4 GB（先不做分片）。
- 搜索 haystack 预计算 + 默认页 200；冷缓存改 async walk。
- 补 LICENSE、git tag、应用内“关于/版本”；README 加截图与 3 分钟快速开始。
- **退出标准**：新装用户 10 分钟内可完成“设密码→扫描→首播”；搜索 P95 在 10k 库 < 150 ms；界面无中英混排。

### 31–60 天：结构能力

- 元数据管线 MVP（本地 NFO/海报 → TMDB 增强），批量确认 UI，封面缓存与 LRU。
- Docker/compose + Windows 便携包；Linux/macOS 回收站 provider；扫描进度/ETA/取消。
- 离线分片缓存与 Range 回放；PWA 安装引导；移动端底部操作条。
- `/api/metrics` + 前端错误诊断日志（opt-in）；E2E 冒烟进 CI。
- **退出标准**：Linux/NAS 可完成删除闭环；新库 50% 影片有封面/年份；移动端锁屏可控；E2E 覆盖 6 条关键路径。

### 61–90 天：产品化

- 在线字幕（OpenSubtitles）+ 分享链接（签名只读 token）+ 远程访问文档/compose。
- 容量看板、截图 WebP/按需、自动标签建议、清理视图。
- 备份加密 + 恢复演练；审计日志；版本升级迁移/回滚说明。
- 用第 6 节指标跑一次完整漏斗基线，确定下一季度只做一件“增长杠杆”。
- **退出标准**：分享/远程可用且可撤销；备份可加密恢复；激活漏斗与留存有基线数据。

---

## 6. 指标体系

### 6.1 北极星与护栏

- **北极星**：每周“有效观看”次数（播放 ≥ 5 分钟且进度 > 10% 的会话数）。
- **护栏**：播放中断率、5xx 率、转码失败率、开放 LAN 实例占比、崩溃/白屏会话占比。

### 6.2 漏斗指标

- 部署成功率 = 成功启动并完成首次扫描 / 下载或克隆次数。
- 首次价值时间 TTFV = 安装开始 → 首次成功播放，P50/P90。
- 激活率 = 完成“扫描 + 首播 + 至少 1 个标签/评分”的新用户 / 新安装。
- 7 日/30 日回访率；人均周播放次数；片单/评分覆盖率；分享链接创建率。

### 6.3 性能与稳定性

- `/api/videos` P50/P95/P99，按库规模分桶（<1k、1k–10k、10k–50k、>50k）。
- 搜索首结果时间；冷启动 TTFB；事件循环延迟 P95。
- 播放起播时间（直连/重封装/HLS 分列）；卡顿率（waiting 事件/播放分钟）；转码成功率与队列满次数。
- 扫描 1k/10k 文件耗时；缩略图/截图命中率；FFmpeg 队列等待 P95。
- 崩溃/白屏会话率；备份成功率；恢复演练通过率。

### 6.4 安全与运营

- 24 小时内设密码实例占比；开放 LAN 实例占比；DLNA 开启且无密码占比。
- 失败登录率、401/403 峰值、审计覆盖率。
- 版本分布与 30 天升级率；更新检查点击率；诊断包导出率；Issue 首响时间与 MTTR。

### 6.5 埋点最小集（隐私优先）

本地聚合、默认不上传、可一键关闭/导出：

- `app_open`、`install_completed`、`scan_start`、`scan_complete`、`scan_cancel`
- `first_play`、`play_start_error`、`play_mode`（direct/remux/hls）、`play_end`
- `search_submit`、`search_result_count`、`filter_apply`
- `metadata_match`、`cover_set`、`tag_apply`、`rating_set`
- `offline_save`、`offline_play`、`pwa_install`
- `share_create`、`share_play`、`update_check`
- 性能直方图：`api_latency`、`search_latency`、`startup_latency`

---

## 7. 取舍建议（现在不建议做）

- **不做原生 App**：先用 PWA + Media Session + 分片离线补齐 80% 场景；原生壳的维护成本会拖慢内容层。
- **不做公网直连/内置账号体系**：先做签名只读分享 + Tailscale/反代模板；公网直连会把安全边界从“家庭 LAN”扩大到“互联网”，现有密码体系撑不住。
- **不做大模型自动 tagging**：规则 + 文件名 + 人脸已足够；引入模型会放大安装体积与隐私争议。
- **不继续堆功能数量**：当前功能密度已高于同规模产品，边际收益低；把预算投到元数据、安装、移动端三处。

---

## 8. 已闭环项（不再重复投入）

- 字幕：外挂扫描、内嵌 remux、编码探测、时间轴偏移、字号/背景/默认语言、上传替换。
- 音轨切换：HLS 服务端 `-map 0:a:<n>` 重转码，保留播放位置。
- 多成员：profile 隔离观看进度/评分/收藏，PIN 切换与限速。
- 权限：viewer/manager/host 三级能力矩阵，写路由统一校验。
- 离线：整文件缓存、字幕/章节离线、配额准入、移动端小闭环。
- 查重：大小预筛 + 完整 SHA-256、暂停/恢复、重复项处置与迁移。
- 灾备：每日/每周备份、`quick_check`、manifest、任务日志、外部备份目录。
- 可靠性：单实例锁、FFmpeg 池上界、优雅关停、崩溃续跑、磁盘满上报。
- 列表：视频网格/历史/片单/回收站虚拟化；游标分页；全库随机种子。
- 安全：Host 白名单、DNS rebinding 防护、CSP、scrypt、会话失效、限流、本机/局域网能力分层。
- 测试：64 个测试文件，单元 4 并发 + 真 FFmpeg 集成串行；CI 覆盖 Ubuntu/Windows 的 typecheck/unit/build。

---

## 9. 备注

- 本报告只列“当前仍成立”的问题；历轮已修复项未重复。若你指的是另一个 APP，请给出名称/安装包/目标用户，我按同一模板重跑。
- 所有指标建议先跑 2 周基线，再设目标值；请求日志已有 `method path status duration`，可直接算 API P95，不必先加遥测。
