# 发布说明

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
