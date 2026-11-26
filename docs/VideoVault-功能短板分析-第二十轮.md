# VideoVault 功能短板分析（第二十轮）

> **评估基线**：HEAD `fc7eff4`（`feat(hls): 软编默认单档并支持预转，档位预算可调`），
> 工作区无未提交改动；本文件记录以第十九轮报告四个待办（iOS 离线、版本停滞、
> 组件覆盖、多音轨 ladder）为输入的整改结果。
> **格式**：正文 + 小标题 + 列表，无表格。

---

## 0. 一句话结论

第十九轮的四个待办**全部落地**：iOS/WebKit 离线的问题被**复现并如实标注**
（不是"修好了"，而是"不再骗用户"），版本进入 **0.3.1**，组件覆盖从 26.78% 提到
**31.84%** 并上调 ratchet，多音轨共享 ladder 从"建议"变成**真实实现 + 双层断言**
（服务端哈希不变、E2E 单一 run token）。剩下的是老问题：重页面（people/history/
tags/大型设置分区）仍零覆盖，属于下一轮 ratchet 目标。

---

## 1. 本轮实测

- `npm run test:components`：**24 文件通过**，覆盖率
  **31.84% statements/lines / 61.27% branches / 33.75% functions**，
  阈值同步从 25/58/28/25 上调到 **30/60/32/30**。
- `node --test server/integration/hls.test.cjs`：**21/21 通过**（含新的共享
  ladder 用例）。
- 单测套件：522+ 通过；曾有一次 `trash.test.cjs` 的 batch-delete 超时，
  单独重跑 6/6 通过，判定为跨文件并发抖动而非回归。
- E2E（Chromium）：HLS 5 例 + 离线 2 例全绿；WebKit 离线解码用例按预期
  只验证 206 与"警告标注"。

---

## 2. P1 — iOS/WebKit 真实离线播放：从"未验证"到"有证据地不支持"

**上轮现状**：`e2e/offline-replay.spec.ts` 注释承认 WebKit 绕过 Service
Worker，真实解码只在 Chromium 验证过。

**本轮动作**：

- 在 Playwright WebKit 里**做了对照实验**：同一个 `/offline-stream/<id>`
  URL，`fetch()` 拿到正确的 206 与字节，但挂到 `<video>` 上得到
  `MEDIA_ERR_SRC_NOT_SUPPORTED`（error code 4，`readyState 0`，
  `videoWidth 0`）。也就是说：**worker 本身没问题，WebKit 的媒体元素不走
  worker**，这与真实 Safari 的行为一致（同一 MediaResourceLoader 路径）。
- 因此不再"等真机验证"，也不再假装支持：
  - 新增 `detectOfflinePlaybackSupport()`（`src/lib/offline.ts`），只在
    Chromium 内核上返回 supported；`loadOfflinePlaybackUrl` 在非 Chromium
    上改走整文件 Blob 兜底（≤1 GiB），而不是把 worker URL 交给
    `<video>`。
  - 播放器"保存离线"按钮在非 Chromium 上带警告角标与
    `aria-label`/`title`，保存成功的 toast 也重复提示；设置 → Offline
    Content 顶部常驻说明。
  - 文案只声明"在 Chrome/Edge 等 Chromium 浏览器验证过"，不夸大。
- 测试：离线区域单测/组件测试各覆盖 supported 与不支持两条分支；
  `e2e/offline-replay.spec.ts` 新增第二个用例，在 WebKit 上断言按钮确实
  带警告标签。

**未做/边界**：真机 iPhone Safari 仍未跑；如果要"人人可离线"，下一步是
用 MediaSource + 缓存分片自建播放器（工作量大且 seek 需要自研），本轮
不做。

---

## 3. P2 — 交付节奏

### 3.1 版本：0.3.1

- `package.json` / `package-lock.json` 升到 **0.3.1**；`CHANGELOG.md` 的
  Unreleased 内容整体归入 `## [0.3.1] - 2026-11-26`，并新增共享 ladder
  的 Changed 条目。应用内更新检查读 `package.json` 版本，因此这一步
  是它发现新版本的唯一前提。
- **tag 与 GitHub/Gitee 发布没有在本轮执行**：仓库里跑不了远端发布，
  需要操作者用 `npm run release:win`（构建 → 打包 → zip → sha256 →
  用 CHANGELOG 对应段落生成 release notes）或推 tag 触发 CI。本轮只保证
  "发版所需的一切已就位"。

### 3.2 组件覆盖：补齐高交互组件

- 新增 4 个测试文件，19 个用例：
  - `video-card.test.tsx`：播放链接、标题/文件名回退、观看进度条与
    Watched、剧集上下文、标签渲染、选择模式取消 tab、标签对话框、
    corrupt 徽章。
  - `video-grid.test.tsx`：虚拟化窗口（用 stub 渲染全量行）、排序切换、
    按月分组与折叠、全局排序时分组禁用及原因、shuffle 时禁用、全选/清空。
  - `layout.test.tsx`：搜索框直连 store、视图切换/刷新、批量选择、
    shuffle 进入/退出、快捷键帮助、"?" 不被输入框劫持、侧栏折叠持久化。
  - `video-player.test.tsx`：补充 hook 新返回值后的壳测试。
- **没有吹的牛**：people-page、history-page、tags-page、shots-modal、
  share-dialog、大型设置分区仍是 0 覆盖；覆盖率分子涨了、分母没变，
  所以比例上升不等于"复杂部分已被度量"。

### 3.3 多音轨共享 ladder（第十九轮 3.1）

这是本轮最大改动，**已实现而非仅补断言**：

- 服务端（`server/routes/stream.ts`）：一次 ffmpeg run 同时产出
  - 视频档位（只有视频，不再 mux 音频）→ `v0…v{N-1}`
  - 每个源音轨一条音频 rendition → `v{N}…`，带 `language` 元数据，
    第一条 `DEFAULT=YES`
  - master playlist 自带 `EXT-X-MEDIA` 组；`?a=N` 仍被接受但忽略（兼容
    旧页面）。
- 指纹版本升到 3，并加入 `audioTracks`；旧布局（每音轨一个 `-aN` 目录）
  在启动清理时删除。
- 客户端（`src/components/player/use-hls.ts`）：音频切换改为对已存在的
  hls.js 实例设置 `audioTrack`，不再重载流；master 未解析时记住待选音轨。
  Safari 原生 HLS 路径无法切 rendition，菜单在那里禁用并说明原因。
- 双层断言：
  - `server/integration/hls.test.cjs`：master 里两个 `EXT-X-MEDIA`、语言
    标签、rendition 不是视频档位；切音轨前后**视频分片 SHA-256 完全一致**。
  - `e2e/hls-playback.spec.ts`：从响应里读 rendition 目录，切到日语后
    断言**所有视频分片来自同一个 run token**，且确实拉取了音频 rendition
    的 playlist。

---

## 4. 下一轮建议

1. **重页面覆盖**：people-page / history-page / tags-page / share-dialog /
   shots-modal 至少各一条渲染 + 一条交互用例，让 31.84% 的分母开始动。
2. **真机 Safari**：有条件时用 iPhone 实测一次，决定"Blob 兜底"是否要
   提升为默认（而不是只作为非 Chromium 的路径）。
3. **发布**：`npm run release:win` 或推 `v0.3.1` tag，让更新检查真正推送。
4. **音频 rendition 的 `NAME`**：ffmpeg 默认写 `audio_1/audio_2`，播放器
   菜单用的是 `/tracks` 的 label，所以显示正确；但外部 HLS 播放器（VLC/
   TV）只会看到 `audio_1`，可考虑后续把 label 写进 master。
