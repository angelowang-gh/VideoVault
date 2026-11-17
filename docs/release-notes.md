# 发布说明

## 2026-11-17(复核整改)

### 离线回放闭环、服务端推荐、概览一致性

- **离线回放真正闭环**:blob 回放接入播放器(断网自动回退缓存副本,此前该函数未被调用);字幕轨(缓存 VTT→blob URL)与章节跳转(缓存时间戳)离线可用;音轨切换/画质档/投屏为在线专属,离线时隐藏;进度断网写入本机队列(上限 500 条,seq/session 保留、服务端去重幂等),恢复联网或点「上线」自动补报。
- **不兼容编码的离线转码副本**:HEVC/legacy 编码与 avi/ts/wmv 等容器在下载时先由服务端经 convert 队列转出 H.264 MP4(持久于 data/convert,重启清扫豁免、永不入库),取回后清理;转码失败自动回退原始文件并提示。manager 级端点 offline-prepare/status/file/delete。
- **配额准入**:下载前按 navigator.storage.estimate(10% 余量)判定,estimate 缺席回退 2GB;已失效副本不计入占用。
- **离线列表标注**:「本机缓存,本设备全体成员可见」(按 profile 隔离会带来换成员重下的代价,取舍为明示)。
- **服务端推荐端点** GET /api/videos/:id/recommendations:全库相似度排序(权重与前端回退一致,未看加权按 profile),大库不再受 500 行窗口限制;播放页窗口答案即时、服务端结果覆盖,离线回退不变。
- **概览统计统一服务端口径**:Settings 概览无条件使用服务端全库 census(已按 profile 计算),修正查询模式下把过滤窗口当全库本地计数的偏差。
- **片单条目降级**:展开条目 >200 只渲染前 200 + 「显示全部」(history/trash 已虚拟化,未动)。
## 2026-11-17

### 家庭影院七件套:多成员、三级权限、字幕增强、重复处置、智能片单、目录树、离线观看

- **多成员 profile**:顶栏成员菜单(播放页头部同款)切换当前使用者;观看进度、评分、收藏、观看历史与统计按成员隔离;成员可设 4-8 位切换 PIN(仅主机管理)。数据库 schema v4 自动迁移,旧数据归入「默认」成员;手设评分从共享层拆入成员层,目录默认评分作为各成员回退基准。回收站恢复带回全部成员的进度与评分。
- **三级能力矩阵 viewer/manager/host**:设置页新增「Manager Password」;访问口令登录=只读+个人数据,管理口令登录=可整理库,主机=一切。前端按能力隐藏入口。**未设管理口令时行为与旧版完全一致**(全员 manager)。
- **字幕好用化**:GBK/Big5/UTF-16 侧车自动探测并以 UTF-8 落缓存;±0.5s 时间轴偏移(带基准复位)、字号三档、背景开关、默认语言记忆;manager 可上传/替换侧车字幕(10MB 上限,拒绝路径穿越)。
- **重复项处置闭环**:新增「重复项」标签页,确认组并排对比(分辨率/编码/时长/大小/码率);保留一个副本,标签/评分/收藏/进度按 profile 并入(进度取更靠前者),其余进回收站可还原。
- **智能片单**:当前筛选一键保存(与 /api/videos 同参动态计算成员);侧栏一键应用 + 懒加载计数;criteria 经真实查询解析器校验;随导出导入往返。
- **目录树浏览**:侧栏「Folders」升级为可展开树(库快照聚合、递归计数、逐层懒加载),选中即按路径前缀筛选。
- **离线观看**:播放页「保存离线」(整文件入 Cache API,键与播放 URL 族隔离)、历史页「缓存最近播放」(最近 5 个)、设置页 Offline Content 管理;单文件 512MB / 总量 2GB 上限;SW 的 /video-stream 不缓存规则不受影响。

新增测试:profiles / capability / saved-filters / library-dirs / duplicates-resolve / subtitle 上传与编码 / offline 纯函数;全套 `npm test` 全绿。

## 2026-11-10

### 测试套件拆分：快速单测与真 FFmpeg 集成分离

- 真 FFmpeg 集成测试（shots/hls/decode-failure-cache/remux/convert-cache/meta-backfill）移入 `server/integration/`，由 `npm run test:integration` **串行**驱动，单用例 5 分钟显式超时；其余纯逻辑测试由 `npm run test:unit` 4 并发驱动（`server/*.test.cjs` 与 `src/**` 按 glob 自动纳入）。`npm test` = 两者依次执行。
- 动机：此前全局 `--test-concurrency=1` 把纯逻辑文件也排在真转码用例后面，全套耗时从约 26 分钟涨到 35 分钟，且拖慢了集成组自身的失败定位。根因（集成文件自身的耗时与竞态）仍需在集成组内单独处理。
- 新增集成测试文件请放 `server/integration/`；新增纯逻辑文件放 `server/` 或 `src/` 即可被自动纳入。

### ⚠️ Breaking change：`GET /api/videos` 不再对局域网客户端提供无参数全量下载

**变更内容**

无 `limit` / `cursor` 参数的旧版全量接口（一次性返回整库的多兆 JSON 文档）现在**仅限主机本机**（`127.0.0.1` / `::1`，含本机反向代理）调用。局域网设备不带参数请求会得到：

```
400 {"success":false,"error":"Unpaginated /api/videos is only served to the host machine — pass limit (and cursor)"}
```

**动机**

SPA 很早就已按 `limit`/`cursor` 窗口化取数，唯一还会发无参数请求的是旧标签页与脚本。让任意局域网设备用一个 GET 组装并压缩整个库，是一个现成的放大攻击面。

**迁移指引**

- 浏览器客户端：无需改动（分页早已是默认行为，页大小 500）。
- 旧标签页：刷新一次即可，前端会以分页方式加载。
- 自定义脚本：把 `GET /api/videos` 改为 `GET /api/videos?limit=500`，翻页用响应里的 `nextCursor` 拼接 `&cursor=<nextCursor>`，直到 `nextCursor` 为 `null`。
- 主机本机脚本（`127.0.0.1`）不受影响，可继续无参数拉全量。

**行为边界**

- 该守卫只作用于「无参数」分支；带 `limit`（或 `cursor` / 筛选参数）的分页与查询请求对局域网完全开放，与浏览器客户端同权。
- 鉴权行为不变：设了访问密码时，未登录的该请求在守卫之前就已被 401 拦下。
- 本机判定沿用 `isLocalControlRequest`：以 socket 地址为准（默认不信任 `X-Forwarded-For`），且带 `Origin` 头时其 host 必须是 localhost——恶意网页即使跑在宿主机上也无法借本机身份拉全量。
