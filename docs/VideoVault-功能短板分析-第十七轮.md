# VideoVault 功能短板分析（第十七轮）

> **评估基线**：HEAD `43eab5e`（2026-11-22，docs(readme): add interface screenshots），工作区干净。
> **方法**：以磁盘实际代码为准逐项复核（git log 对照、`server/` 与 `src/` 全量探查、grep 验证关键实现），对照第十六轮基线 `1632425` 之后的 20+ 提交去重；已闭环项不再重复投入。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

上一轮候选清单（TMDB 刮削、分享链接、在线字幕、备份加密、Docker、E2E、metrics、LICENSE/tag）已全部落地，**本轮剩余的真正硬缺口只剩三个：HLS 无 ABR 自适应、搜索无 FTS5、备份无定时调度**；其余集中在测试覆盖深度与打磨项。

---

## 1. 已闭环、不应再算短板的项目（本轮复核确认）

- 在线元数据：TMDB provider + 批量确认 + 海报缓存（`6226c2e`），豆瓣搜索跳转（`fe4b9d8`）。
- 分享：`server/core/share-links.ts` 只读、可撤销、带过期天数（`expiresAt = now + days`），`/s/:token` 独立服务端渲染页，过期记录读时清理（`6d7fae9`）。
- 在线字幕：OpenSubtitles 搜索/下载（`16ed714`），API key 服务端持有。
- 备份：口令加密副本 + 原地恢复 + 恢复演练（`401ab75`/`f3793d1`）。
- 可观测性：Prometheus `/metrics`、About 面板、脱敏支持包导出（`6771ad1`/`3b42e18`）。
- 部署：三阶段 Dockerfile（node:22-bookworm-slim + tini + 健康检查）、docker-compose、Caddy/systemd 模板、远程访问指南（`8d1764f`/`d5bc991`/`49865ef`）。
- 版本与更新：MIT LICENSE、v0.2.0 tag、CHANGELOG（Keep-a-Changelog）、手动更新检查走 Gitee releases API（5s 超时、可关、走 HTTPS_PROXY）（`2954483`）。
- E2E：Playwright 8 个 spec 文件 10 用例，chromium / webkit / mobile-chromium(Pixel 7) / onboarding 四 project，CI 有 e2e job（`46d59cc` 等一串）。
- 其他：规则式标签建议（`c4c83ac`）、存储用量概览（`dfd425f`）、章节截图 WebP（`dae5352`）、离线副本分块存储 + Range 回放（`266880f`）、清理页已看/低分去重视图（`048540f`）。
- 硬件编码：NVENC / QSV 已在 `transcode-plan.ts` 支持。

---

## 2. 仍然真实存在的短板

### P0 — 影响核心体验

#### 2.1 HLS 仍无 master playlist / ABR 自适应

**现状**：1080/720/480 是三份独立单码率流，靠 QualityMenu 手动切档；`server/core/transcode-plan.ts` 与 `routes/stream.ts` 中无 `#EXT-X-STREAM-INF` / variant 生成（grep 无命中）。网络波动时不会自动降档，弱网用户要么卡要么手动降。

**建议**：
1. 完整方案：ffmpeg `-var_stream_map` 一次出多码率 + master.m3u8，hls.js 开 `autoLevel`；已有硬编基础，成本主要在转码计划与分片缓存结构改造。
2. 折中方案（先做）：首开按 `navigator.connection.downlink` 或首分片下载耗时自动选初始档，改动小、收益直接。

#### 2.2 搜索仍是 SQL 查询 + 行级缓存，无 FTS

**现状**：`parseSearchQuery` 走 SQL 过滤，全库无 FTS5 虚表（grep 无命中）。库到几万条、标题/标签/人名混合搜时会成为瓶颈。

**建议**：建 FTS5 虚表（标题、文件名、标签、人名），触发器或扫描层同步；中文用 SQLite 3.34+ 的 `trigram` tokenizer 覆盖中英文，保留 LIKE 兜底降级。

#### 2.3 备份无定时调度

**现状**：加密备份、原地恢复、恢复演练全部手动触发；`server/index.ts` 中唯一的 `setInterval` 是实例锁心跳，无备份调度。备份策略最大的风险是「忘了备」。

**建议**：服务端轻量调度（`setInterval` 每日检查即可，不引 cron 依赖），可配置保留份数 + 加密开关，配合已有恢复演练做闭环。

### P1 — 健壮性与质量工程

#### 2.4 E2E 覆盖仍薄

10 用例只覆盖主路径。未覆盖：字幕上传/在线下载、离线副本的**回放**（只测了保存动作）、批量操作、设置页多数页签（密码/转码/DLNA/人脸/备份恢复）、回收站、历史、合集、快捷键、PiP、HLS 切档/转码降级。

**建议**：每加一个功能同步加一条 E2E；优先补「离线回放」与「备份恢复」两条数据安全关键路径。

#### 2.5 前端 61 个组件 0 组件测试、无覆盖率工具

**现状**：`src/` 下 9 个测试文件全是纯逻辑（node:test），61 个 tsx 组件无任何渲染测试；无 Testing Library / jsdom / happy-dom；`package.json` 无 coverage 脚本，无 c8/nyc/vitest。

**建议**：引入 Vitest + @testing-library/react + c8，先给 video-player、settings-modal、cleanup-page 三个高风险组件补渲染测试，CI 挂覆盖率门槛（语句 60% 起步）。

#### 2.6 无自动化发布流程

有 v0.2.0 tag 和 Windows 打包脚本（`scripts/package-windows.mjs`），但 CI 只跑检查不发布。

**建议**：tag 触发的 release workflow——自动打包 Windows 便携包 + 构建推送 Docker 镜像 + 生成 release notes。

### P2 — 打磨项

#### 2.7 i18n 名存实半
字典仅 46 键（`src/lib/i18n.ts`），绝大部分 UI 文案硬编码英文。要么补全中文，要么把「英文优先」定位写进 README。

#### 2.8 README.en.md 与中文版不同步
英文版 145 行 vs 中文版 347 行，缺界面预览、查重、文件移动等章节，测试命令未含 `test:e2e`。建议以中文版为准重写，或精简中文版使两份可维护。

#### 2.9 无障碍收尾
toast `aria-live`、模态焦点管理已做好；仍缺 skip-to-content 链接和视频网格键盘导航（方向键选片、Enter 播放）。

#### 2.10 多用户定位应写死
单家庭密码 + 可选管理密码 + 无认证的 profile 切换，是定位而非缺陷，但 README 未讲清。建议明确「单家庭信任网络」定位；防家人误删可给 profile 绑 PIN（小改动），真多用户留远期。

#### 2.11 分享链接可加两个开关
现有过期天数与撤销够用；可补「禁止下载」与「访问密码」可选项，对齐 Jellyfin 分享能力。

---

## 3. 下一轮建议顺序

1. **定时备份**（2.3）——半天工作量、数据安全收益最大。
2. **ABR 首开自动选档简化版**（2.1 折中方案）。
3. **组件测试 + 覆盖率基建**（2.5）——后续所有迭代的保险。
4. **FTS5**（2.2）——库大的用户才痛，但越早改迁移越便宜。
5. 其余按心情。

---

## 4. 与第十六轮的衔接说明

第十六轮（基线 `ae392f6`）列出的三大体验断层中，「离线副本与在线播放能力不对等」已被 `266880f`（分块存储 + Range 回放）部分缓解，但离线回放仍无字幕/音轨/章节，建议并入 2.4 的「离线回放 E2E」一并治理；「大库列表虚拟化」已于第十六轮前闭环。本轮 P0 三条均为历轮遗留的硬缺口，非新问题。
