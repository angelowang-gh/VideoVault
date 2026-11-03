# VideoVault 项目长期记忆

## 交付偏好（2026-10-17 确立）
- 分析类产出**只要纯文字**：不要表格布局，不要 HTML 可视化 / 卡片图 / widget。
- 用户明确说过「不要表格布局」「不要做 html 文件」，后续所有评估报告默认 Markdown 正文 + 小标题 + 列表。

## 已知架构
- 前端 React 18 + Vite 6 + Tailwind，后端 Express 4（`server/routes/*.ts`），SQLite（better-sqlite3，WAL）。
- 写入守卫 `isTrustedWriteRequest` 在 meta/watch/collections/library/duplicates，**people.ts 缺失**。
- 播放器 `src/components/video-player.tsx` 的 `<video>` 无 `playsInline`；转码 `server/routes/stream.ts` 用 `-sn -dn` 剥离字幕、只取首音轨。
- 列表接口 `/api/videos` 全库单次下发，无分页。
