# VideoVault 功能短板分析（第七轮 · 基于 51caa81 逐条核实）

> **评估基线**：`51caa81`（2026-10-18 最新提交），前端 13,000+ 行 / 后端 9,000+ 行，31 个测试文件。
> **方法**：全量核实第六轮报告的每一条结论，对「已修复 / 未修复」逐条给代码证据；对 live SQLite 库、磁盘缓存与人脸聚类分布做实测。
> **与前三轮的关系**：第六轮（10-09，基线 `63d9a78`）之后有 9 个提交。本轮只回答一个问题——**第六轮的清单，现在还剩什么；以及这 9 个提交带来了什么新的观察**。

---

## 0. 一句话结论

**第六轮点名的 6 项 P0 已全部修复，且都带了回归测试；大库性能改造（游标分页 + 扫描快照）真实落地。短板清单的性质已经变了：不再是数据损坏类 bug，而是产品能力空白——其中「备份无恢复」「缓存无上限」「无字幕」三项已连续四轮未动。**

第六轮提出的「上次点名的 P0 必须先于新功能」这条前置约定，这次生效了：`ce7d40b` 与 `031b848` 清掉全部 6 项 P0。这证明排序问题解决之后，项目的执行力是够的。

---

## 1. 第六轮清单的当前状态（逐条代码核实）

### 已修复 ✅（全部）

| 编号 | 问题 | 修复证据 |
|---|---|---|
| P0-1 | `scrubVideoFromBackups` 多 ID 抛错 | `data.ts:1043` 逐备份库打开、`IN (?)` 正确展开绑定数组 |
| P0-2 | `releaseFfmpegSlot` 重复释放 | `media.ts:345` 幂等守卫，注释明确 `error`+`close` 双触发场景 |
| P0-3 | 删标签重启 ID 复活 | `meta.ts:139` `persistDeletedTag` 事务内重写 tags 表与受影响 `video_tags` 行 |
| P0-4 | `runFfmpeg` 无超时 | `media.ts:71/111/136` 全部带 `setTimeout` 超时与 spawn 失败清理 |
| P0-5 | 写接口无守卫 | `isTrustedWriteRequest`/`guardWrite`：meta 14 处、people 18 处、library 2 处、collections 7 处 |
| P0-6 | 转换队列永久卡死 | `stream.ts:1324` 卡死逃逸 + 交接续链 |
| N-04 | ErrorBoundary | `error-boundary.tsx` 包裹整树（`main.tsx`），路由级 lazy + Suspense（`4260757`） |
| N-10 | iOS 全屏劫持/白屏 | `playsInline` + ErrorBoundary + 路由级 lazy（`4260757`） |
| 检索 0 分页 | `/api/videos` 全量下发 | `51caa81`：cursor+limit 分页（500/页，lastModified DESC + id ASC 全序），响应携带全库计数；实测 8657 视频、216 个月份桶正常返回 `nextCursor` 与 `counts.total` |
| 冷启动阻塞 | 首请求同步全量遍历 | `51caa81`：扫描快照持久化进 SQLite（`videos` 表 + `scan_path_state`），重启后首请求由数据库应答、后台再校验；移除的扫描路径会清除快照行 |
| 快捷键 N-03（部分） | 无快捷键面板 | `use-playback-shortcuts.ts`：空格/F/M/方向键±Shift/数字 0-9 跳转/Enter-Escape 处理 up-next |
| 播速不记忆 | — | `video-player.tsx:88` localStorage 持久化 |

### 仍未修复 ❌（见第 3 节）

N-01 登出 UI、N-03 音量 UI/PiP、N-05 DNS rebinding、N-06 搜索防抖、S-24 CI、字幕、备份恢复、shots 缓存治理、移动端响应式、Smart View——**与第六轮完全相同的十项**。

---

## 2. 实测数据（2026-10-18）

### 库规模（live DB，只读查询）

| 表 | 行数 | 对比第六轮（10-09） |
|---|---|---|
| `videos`（扫描快照） | 8,657 | 新增表 |
| `library_snapshot` | 8,657 | 8,649 → 基本持平 |
| `video_meta` | **4,456** | 4,345 → **仍仅约 52% 的文件有元数据** |
| `faces` | **10,824** | 955 → **11.3 倍**（insightface 服务端引擎上线） |
| `face_clusters` | **6,687** | 104 → **64 倍** |
| `face_processed` | 1,116 | 619 |
| `play_events` / `watch_state` | 25 / 54 | 23 / 52 |
| `tags` / `collections` | 14 / 1 | 持平 |
| 数据库 | **204.49 MB**（WAL 20.35 MB） | 6.45 MB → **32 倍**（512 维描述子入库） |

### 人脸聚类分布（新引擎下的关键观察）

| 簇内脸数 | 簇数 |
|---|---|
| 1 | **4,761** |
| 2 | 1,262 |
| 3 | 378 |
| 4 | 133 |
| 5 | 49 |

**71% 的簇是单人单脸。** 这是新引擎切换后的真实状态：`c52b6e6` 的平均链路重聚类、`51caa81` 的阈值下调（0.45→0.40）与最小脸尺寸上调（5%→8%）都是朝这个方向的努力，People 页的「Unconfirmed faces」折叠区（`51caa81`）也是为此而生——**方向正确，但存量碎片要靠离线重聚类跑完才能收敛**（`server/scripts/recluster-faces.ts` 已具备，`data/backup-pre-recluster` 153 MB 说明跑过至少一次）。

### 磁盘缓存（实测）

| 目录 | 体积 | 说明 |
|---|---|---|
| `data/shots` | **1,530 MB** | 仍是最大目录，**仍不在淘汰范围内** |
| `data/hls` | 1,302 MB | 淘汰范围内，但见 3.2：**默认上限为 0 = 永不淘汰** |
| `data/remuxed` | 1,110 MB | 同上 |
| `data/models` | 182 MB | 新增（insightface 模型），合理 |
| `data/faces` | 25 MB | 4.3 MB → 25 MB，不在淘汰范围 |
| `data/thumbnails` | 47 MB | 不在淘汰范围 |
| `data/backup-pre-recluster` | 153 MB | 一次性备份 |
| 合计（不含 models） | ≈ 4.2 GB | |

---

## 3. 当前短板清单（按危害排序）

### 3.1 🔴 备份没有恢复入口（连续第四轮点名）

`backup.ts` 与 `backup-section.tsx` 中 `restore` 仍是 **0 命中**。每日备份正常滚动，但只能防「数据库损坏」，防不了「误删」——而误删才是本地库的主要死因。manifest 已记录各缓存目录的文件数与字节数，注释写明用途是「恢复后与现存缓存对比」，这个对比逻辑至今未实现。**备份在当前形态下是一份只有投保没有理赔流程的保险。**

### 3.2 🔴 缓存淘汰默认已关闭，且 shots 仍在体系之外

`stream.ts:295`：`const limit = loadData().cacheLimitBytes ?? 0`，`if (!(limit > 0)) return`。**第六轮时默认 20 GB（形同虚设），现在是默认 0 = 完全不淘汰——比上一轮更退一步。** 候选目录只有 `HLS_DIR`（:314）与 `REMUX_DIR`（:322）：最大的 shots（1.53 GB）、faces（25 MB）、thumbnails（47 MB）依旧没有生命周期治理。单视频 HLS 523 MB 的先例说明这是按「看一片、存一片」的速度无界增长。

### 3.3 🔴 转码主动剥离字幕，播放器无字幕能力（连续第四轮点名）

`stream.ts:538`、`:784` 均为 `-sn -dn`；全仓库 `<track>` **0 命中**。对本地视频库，「下个视频带字幕」是高频场景。现在的行为是：有软字幕的文件，转码后字幕**主动消失**。

### 3.4 🟠 无音量调节 UI（新确认）

`controls.tsx` 有比例、适配、画质、章节、速度五个菜单，**没有音量**；`use-playback-shortcuts.ts:43` 的 M 键只切换 `el.muted`。音量既无滑条也不持久化（对比：播速已做 localStorage 持久化，说明这类小项的范式是现成的）。PiP（`requestPictureInPicture`）仍是 0 命中。

### 3.5 🟠 移动端响应式仍为零断点（README 承诺与实现矛盾）

实测 `sm:/md:/lg:` 断点数：`video-player.tsx` **0**、`video-grid.tsx` **0**、`collections-page.tsx` **0**、`history-page.tsx` **0**；`video-player.tsx:444/455/467` 仍是 `h-screen` 而非 `100dvh`。`4260757` 修的是 iOS 播放层（playsInline/白屏），布局层未动。README 宣传「手机、平板可正常浏览」，实际仍是桌面优先布局。**MatePad Air 是真实使用场景，此项优先级应高于其历史排位。**

### 3.6 🟠 DNS rebinding 防护可绕过

`access.ts:34`：`url.host === req.get('Host')`。Origin 与 Host 来自**同一个请求**——rebinding 攻击下 `evil.com` 解析到 127.0.0.1，两者天然相等，守卫通过。正确做法是 Host 白名单（localhost / 127.x / 本机 LAN 网段）。写守卫 41 处都加了，这一处校验逻辑本身是空的。

### 3.7 🟡 无保存的搜索 / Smart View（连续第五轮点名）

`savedView` / `smartView` 全仓库 **0 命中**。标签体系已经很重（且在继续加重），没有保存视图，每次组合查询都要手工重摆。

### 3.8 🟡 搜索无防抖、URL 同步无节流

`layout.tsx:839`：`onChange={e => setFilter('searchQuery', e.target.value)}`——每键一次全量过滤 + URL 写入。拼音缓存（`utils.ts:39`）已经把计算压住了，剩的是渲染与 history churn。半天内可解。

### 3.9 ⚪ 工程项

- **无 CI**：`.github/` 不存在，31 个测试文件的回归全靠本地手跑。
- **无登出 UI**：`auth.ts:114` 的 `/auth/logout` 端点存在，`src/` **0 调用**。
- **`faces(video_id)` 无索引**（第六轮已点名）：`faces` 表 10,824 行、只有主键自动索引；备份擦除与孤儿清理按 `video_id` 扫描 = 全表扫描。`play_events` 的索引已补（`357a95d`），同一件事在 faces 上还没做。
- **元数据覆盖仅 52%**：4,456/8,657。侧面计数（分辨率/编码等 facet）只统计已知 meta 的视频，覆盖不全时计数偏低且不会自愈。

---

## 4. 优先级建议

### 🔴 第一批：数据资产安全（合计约 2.5 天）

| 项 | 预估 | 理由 |
|---|---|---|
| 备份恢复入口 | 1.5 天 | 连续四轮点名；误删是本地库主要死因，manifest 的对比逻辑是现成的验收标准 |
| 缓存默认上限 + shots 纳管 | 1 天 | 默认 0 = 无界增长；shots 是最大目录却在体系外 |

### 🟠 第二批：播放核心体验（合计约 3 天）

| 项 | 预估 |
|---|---|
| 字幕（外挂 .srt/.ass 探测 + `<track>`；转码停止 `-sn` 剥离） | 2 天 |
| 音量 UI + 持久化（范式照抄播速的 localStorage 做法） | 0.5 天 |
| `faces(video_id)` 索引 | 0.5 天 |

### 🟡 第三批：按投入产出排序

1. **移动端响应式（3 天）** — 与 README 承诺直接冲突，真实使用场景是平板
2. **Smart View（3 天）** — 连续五轮首推大项，标签体系的配套出口
3. **Host 白名单（0.5 天）** — 修的是守卫本身的逻辑洞
4. **搜索防抖（0.5 天）**
5. **登出按钮（0.5 天）**

### ⚪ 第四批

CI（GitHub Actions 跑 `npm test`）、离线重聚类存量碎片收敛（4,761 个单人簇）。

---

## 5. 一句话总结

第六轮的 P0 清零证明「点名优先」的约定有效；本轮清单里最刺眼的是三项连续四轮未动的老项——**备份恢复、缓存上限、字幕**——它们共同的特征是「不修不会坏，修了才完整」。数据安全类（第一批）应先于一切新功能。
