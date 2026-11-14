# VideoVault 项目长期记忆

## 交付偏好（2026-10-17 确立）
- 分析类产出**只要纯文字**：不要表格布局，不要 HTML 可视化 / 卡片图 / widget。
- 用户明确说过「不要表格布局」「不要做 html 文件」，后续所有评估报告默认 Markdown 正文 + 小标题 + 列表。

## 已知架构（2026-11-14 按 HEAD 25fc782 校正）
- 前端 React 18 + Vite 6 + Tailwind，后端 Express 4（`server/routes/*.ts`），SQLite（better-sqlite3，WAL）。
- 写入守卫 `isTrustedWriteRequest` 已覆盖 meta/watch/collections/library/duplicates/people 等模块；危险主机操作多用 `isLocalControlRequest`。
- 播放器 `<video>` 已带 `playsInline`；HLS 实时转码仍用 `-sn -dn` 并只取首音轨，播放端尚无字幕/音轨切换、无 master playlist/ABR。**字幕仍是唯一值得对标 Jellyfin 的硬缺口**（服务端 remux 已能保留多音轨与 mov_text 字幕，只缺 UI 入口）。
- `/api/videos` 支持 cursor+limit 服务端筛选/排序分页（默认页 500）；无参数 legacy 全库分支限为 `isLocalControlRequest`（LAN 返回 400）；path health 改为生产环境 2 秒缓存；新增主机级 `POST /api/library/refresh`。
- `/api/videos` 新增 `shuffle` 种子参数（FNV-1a+avalanvas 确定性哈希，同种子恒同序）；新增 `GET /api/videos/ids`（≤200，按请求顺序）。
- 月份分组已改为可关闭的偏好（`groupByMonth`），非日期排序或随机模式下自动关闭。
- 键盘快捷键判定抽成纯函数 `src/components/player/shortcut-policy.ts`（`resolvePlayerShortcut`），无浏览器可测。
- 已提交修复轮次：`de40722`（查重完整哈希/迁移事务化/备份不可覆盖/Host 白名单/优雅关停）；`ab59fb5`（编码器并行探测+持久化种子、批量 journal 补偿、跨盘逐字节校验、探测超时短 TTL、孤儿权限升主机级）；`3209630`（关停排空、Host 白名单柔性化、探测副作用消除）；`2461025`+`07a83c2`+`f17eb66`+`25fc782`（2026-11-14：测试夹具进程隔离 + 套件拆分、关停期 FFmpeg 取消哨兵与探测副作用消除、全库随机排序 + 按 ID 取片 + 游标方向修正、月份分组开关 + 播放链 + 快捷键劫持修复）。
- **测试基线（2026-11-14）**：`npm run typecheck` 通过。`node --test --test-concurrency=4`（src + server 根 glob）435 项 / 432 通过 / **0 断言失败** / 2 文件级超时取消 / 1 跳过，约 6 分钟。取消项为 `server/duplicates.test.cjs` 与 `server/trash.test.cjs` 撞 120s 文件级上限——两者串行单跑 97/97 全过（2 分 56 秒），属 4 并发下 CPU 争抢的既有超时预算问题，非断言回归。真 FFmpeg 集成组（`server/integration/`，串行、单用例 300s）本轮未重跑。
- 部署开关：`VIDEOVAULT_BIND=loopback`、`VIDEOVAULT_TRUST_PROXY=1`、`VIDEOVAULT_ALLOWED_HOSTS`（逗号分隔，`*.suffix` 通配）、`VIDEOVAULT_SHUTDOWN_DRAIN_MS`；测试辅助 `VIDEOVAULT_SCENE_UPGRADE=0`。README 已写 `BIND` / `TRUST_PROXY` / `ALLOWED_HOSTS`，`VIDEOVAULT_SHUTDOWN_DRAIN_MS`、`VIDEOVAULT_SCENE_UPGRADE` 与 `/api/library/refresh` 尚未写入。
- 仍未落地（下一批候选）：字幕/多音轨 UI 入口、ffmpeg 等待队列上界与按 IP 限流、单实例锁 + `app.listen` error 处理、批量/历史操作 catch 与失败明细 toast、`Restore all` 批量端点、列表虚拟化、可访问性收口（toast 缺 `aria-live`）。

