# 大版本迁移立项评估（2026-12-26）

> 本文件是 `docs/dependency-majors.md` 台账的立项前评估：只量化本仓的真实
> 破坏面、给出批次顺序与 go/no-go 门禁，**不执行迁移**。范围内漂移已于
> `d1c681f` 清零并通过全门禁 + CI 全绿。

## 总览（按风险排序）

| 批次 | 目标 | 风险 | 关键量化结论 |
|---|---|---|---|
| C | Express 5.3 | **高** | 208 条路由、28 个 `async (req` 处理器、**0 个 asyncHandler / 0 个四参错误中间件**；1 处 `'*'` 通配 |
| F-uuid | uuid 14 | **中高（测试基建）** | 9 处 `v4` 引用；uuid 14 是 ESM-only，CJS VM 夹具的 `require('uuid')` 会直接崩 |
| A | Vite 8 + Vitest 4 | 中 | 两套 vite/vitest config、3 个 tsconfig project references、esbuild 被夹具直接调用 |
| E | TypeScript 7 | 中（受上游约束） | `tsc -b` 三引用；须等 typescript-eslint 8.x 明确支持 TS 7 |
| B | React 19 | 中低 | RTL 16 已就位；7 处 forwardRef、316 处 `act(`、0 处 `React.FC` |
| D | Tailwind 4 | 中低 | 单份 `tailwind.config.ts`（3.2 KB）转 CSS-first `@theme` |
| F-其余 | chokidar 6 / lucide 1 / concurrently 10 | 低 | chokidar 1 文件；lucide 编译期可见；concurrently 仅 dev 脚本 |

## 批次 C：Express 5.3（最该单独立项、最不能顺手升）

**破坏点实测**：

1. **异步错误语义变更（核心风险）**：Express 5 自动把被拒绝的 async
   handler 转发给错误中间件。本仓有 **28 个 `async (req, res) =>` 处理器**，
   没有任何 `asyncHandler` 包装，**也没有任何四参错误中间件**
   `(err, req, res, next)`。多数处理器自带 try/catch，但凡有一条漏网
   throw/reject，行为从"当前实现里自行处理"变成"落到 Express 默认 HTML
   500"——破坏全站 JSON 错误契约（`/api/*` 与 `/video-stream/*`）。
   **迁移前置任务**：新增统一 JSON 错误中间件，并逐一审计 28 个 async
   处理器的未捕获路径。
2. **通配路由**：`server/index.ts:99` 的 `app.get('*', ...)` 在 path-to-regexp
   v8 下直接抛错，需改 `'*splat'` 或 `app.use`。全仓仅此 1 处。
3. **`req.query` 只读化**：实测**真实赋值 0 处**（13 处命中均为 `===`
   比较），此项无影响。
4. 路由总数 208 条；回归网为 server 级 819 条单测 + 74 条集成 +
   17 个 e2e spec。

**go/no-go**：JSON 错误契约测试补齐 + 28 个 async 处理器审计完 +
e2e 全绿 + 发版门槛绿。建议排在 React 19 之后，留出独立排期。

## 批次 F-uuid：隐藏的测试基建断点

`uuid@14.0.3` 的 `package.json`：`"type": "module"`，
`exports["."].node.default = "./dist-node/index.js"` —— 无 CJS 导出路径。
而 `server/server-bundle.cjs` 用 esbuild `packages: 'external'` 把 `'uuid'`
保留成 `require('uuid')`（VM 夹具里没有 `import()`），9 个文件
（`data-core`、`face-pipeline`、`duplicates`、`thumbnails`、`collections`、
`dlna`、`meta`、`people`、`people-single-face`）全部 `import { v4 as uuidv4 }`。
升 uuid 14 会让所有 VM 夹具测试在加载阶段 `ERR_REQUIRE_ESM`。

**两条路**（立项时二选一）：① `server-bundle.cjs` 对 uuid 去掉 external
让 esbuild 内联（须验证打包体积与 VM 上下文兼容）；② 暂留 uuid 11，
等其 CJS 兼容策略明确。不要把它塞进月度 bump。

## 批次 A：构建链（Vite 8 / Vitest 4 / esbuild 0.28）

- `vite.config.ts`、`vitest.config.ts` 各用 `@vitejs/plugin-react`；
  `vitest.config.ts` 有覆盖率 ratchet（76 组件文件 / 1333 测试）。
- `tsconfig.json` 三个 project references（app / server / e2e），
  `tsc -b` 输出是发版打包的输入。
- `server/server-bundle.cjs` **直接调用 esbuild.buildSync**（bundle +
  `packages: 'external'` + `supported: { 'dynamic-import': false }`），
  esbuild 0.28 的 CJS/动态 import 降级行为必须先跑通再动 Vite。
- Vitest 4 与 Vite 8 peer 耦合，须作为一个序列迁移；`@vitest/coverage-v8`
  latest 已是 5.x，与 vitest 4.1.12 的 peer 对应要在立项时实测确认。

**顺序**：esbuild 0.28 → Vite 6→7→8 + plugin-react 4→6 → Vitest 3→4。
它是一切前端构建的基础，建议最先立项。

## 批次 B：React 19

- **好消息**：`@testing-library/react` 已是 `^16.3.3`（支持 React 19），
  无需随之大版本升级；`React.FC` 使用 0 处。
- 7 处 `React.forwardRef`（`src/components/ui/card.tsx` 6 处、
  `button.tsx` 1 处）——React 19 可改 ref-as-prop，但非强制。
- **316 处 `act(`**（75 个文件引入 `@testing-library/react`），React 19
  的 act 语义与警告更严格，是主要回归面。
- `@testing-library/jest-dom` 6→8、`eslint-plugin-react-hooks` 5→7：
  建议**先升 lint 插件**收集新规则告警，再迁 React 本体。

## 批次 D：Tailwind 4

`tailwind.config.ts`（3.25 KB）转 CSS-first `@theme`，PostCSS 管线变化。
编译期能抓住类名/token 错误，视觉回归靠 e2e + 人工走查；无 JS 业务耦合。

## 批次 E：TypeScript 7 / ESLint 10

- `eslint.config.js` 已在 flat config（ESLint 9 形态），ESLint 10 边际成本低。
- TS 7 是原生编译器线，`tsc -b` 三引用与增量协议需验证；
  **前置依赖**：`typescript-eslint` 8.77.0（范围内已最新）尚未声明支持
  TS 7，须等生态明确后再立项，否则 lint/typecheck 二选一红。

## 建议排期

A（构建链）→ B（React 19）+ F-小件穿插 → D（Tailwind 4）→
C（Express 5，独立排期）→ E（TS 7，等上游）。F-uuid 随 A 一起决策
（是否调整 `server-bundle.cjs`）。

每批次的完成定义：该批次的破坏点逐项销项 + 本地全门禁
（typecheck/lint/unit/components/integration）+ CI 全绿（含 e2e）+
`docs/dependency-majors.md` 表格更新 + 单独提交，不与月度 bump 合并。
