# 依赖大版本迁移台账

> 2026-12-26 建档。发版门禁（check-release 的 npm audit）只对已入库的
> advisory 反应——semver 的 moderate ReDoS（GHSA-rfgr-cjwv-66j6）就是在
> advisory 入库当天才把 v0.3.3 的发版拦下来的，而"落后但没出 CVE"的漂移
> 对门禁完全不可见。漂移由两件事管理：**每月 1 日的范围内 bump**
> （automation `aut_2b193cf1c001AGwDoIW9tmZVdj`，npm update + 全门禁 +
> 双远端提交）和本台账（大版本单独立项，绝不混入月度 bump）。

## 当前状态（2026-12-26，范围内漂移已清零）

范围内已全部到位（d1c681f）：@playwright/test 1.66.1、tsx 4.23.16、
better-sqlite3 13.2.0、onnxruntime-node 1.31.1、postcss 8.5.35、
react-router-dom 7.18.8、typescript-eslint 8.77.0、vite 6.4.6、esbuild
0.27.7、hls.js 1.7.5、@types/node 26.6.12、@tanstack/react-virtual
3.15.4、@testing-library/user-event 14.6.15、autoprefixer 10.7.1、
concurrently 9.2.5、pinyin-pro 3.29.5、tailwind-merge 2.6.2。

随后 A 批次构建链迁移（同日）：esbuild 0.28.2、vite 8.4.6、
@vitejs/plugin-react 6.4.0、vitest 4.1.12、@vitest/coverage-v8 4.1.12。

## 大版本落后项（按迁移批次分组，批次内必须一起动）

### 批次 A：构建链（Vite 8）——✅ 已完成（2026-12-26）

| 包 | 迁移前 | 迁移后 |
|---|---|---|
| vite | 6.4.6 | 8.4.6 |
| @vitejs/plugin-react | 4.7.0 | 6.4.0 |
| esbuild | 0.27.7 | 0.28.2 |
| vitest | 3.2.7 | 4.1.12 |
| @vitest/coverage-v8 | 3.2.7 | 4.1.12（**不是 5.1.2**：那是 vitest 5 的 peer；vitest 4.1.12 明确要求 4.1.12） |

落地要点：`vite.config.ts` 的 `output.manualChunks` 对象形式在 Rolldown 下
报"not supported"，改为 `output.codeSplitting.groups`（`test` 正则捕获
react/icons 分组）；esbuild 0.28 先单独验证 VM 夹具（18/18 过）；
Vite/Vitest/plugin-react 因 peer 互相锁定必须一次性同装。
Rolldown + oxc 转换改变了可执行语句/分支分母（108 个源文件一个不少、
1333 条组件断言全过，v8 与 istanbul 两 provider 数值一致），覆盖率门槛
据此诚实重标定为 statements 79 / branches 73 / functions 80（↑）/ lines 82，
见 `vitest.config.ts` 注释。

### 批次 B：前端（React 19）——✅ 已完成（2026-12-26）

| 包 | 迁移前 | 迁移后 |
|---|---|---|
| react | 18.3.1 | 19.3.1 |
| react-dom | 18.3.1 | 19.3.1 |
| @types/react | 18.3.33 | 19.3.4 |
| @types/react-dom | 18.3.7 | 19.3.0 |
| eslint-plugin-react-hooks | 5.2.0 | 7.1.1 |
| @testing-library/jest-dom | 6.10.0 | **留在 6.10.0**：8.0.0 的 peerOptional 要求 `vitest >=5 <6`，与 A 批次 Vitest 4 冲突；它只扩 DOM matcher，与 React 19 无关 |

落地要点：仅 3 处类型适配——`error-boundary.test.tsx` 的全局
`JSX.Element` 改为从 `react` 导入 `JSX`（React 19 移除全局命名空间），
`use-progress-reporter.ts` 的 `RefObject<HTMLVideoElement>` 放宽为
`RefObject<HTMLVideoElement | null>`（React 19 的 `useRef<T>(null)` 返回
可空 RefObject，hook 本身已判断 `current`）。7 处 `forwardRef` 在 React 19
仍受支持，316 处 `act(` 全过（RTL 16 已就位）。

### 批次 C：服务端（Express 5）——✅ 已完成（2026-12-26）

| 包 | 迁移前 | 迁移后 |
|---|---|---|
| express | 4.22.3 | 5.3.0 |
| @types/express | 4.17.25 | 5.0.6 |

落地要点（前置先于升级）：

1. 在 `server/index.ts` 末尾新增四参 JSON 错误中间件（记录真实错误到
   服务端日志、向客户端返回通用 JSON 500），兜住 Express 5 自动转发的
   28 个 async handler 中的任何漏网 throw——全仓此前 0 个四参错误中间件。
   升级前先单独验证该前置对 644 条 server 测试行为零变化。
2. SPA 通配 `app.get('*')` 改为方法过滤的 `app.use`（GET/HEAD 才回
   index.html，其余 next()），不依赖 path-to-regexp v8 的通配语法，
   同时覆盖 `/`。
3. `server/observability.test.cjs` 的路由内省从 `app._router.stack`
   兼容为 `(app.router ?? app._router).stack`（Express 5 换了属性名）。
4. `req.query` 真实赋值 0 处，getter 只读化无影响；typecheck 零错误。

### 批次 D：样式（Tailwind 4）——✅ 已完成（2026-12-26）

| 包 | 迁移前 | 迁移后 |
|---|---|---|
| tailwindcss | 3.4.19 | 4.3.5 |
| @tailwindcss/postcss | — | 4.3.5（新） |
| tailwind-merge | 2.6.2 | 3.7.3 |
| tailwindcss-animate | 3.x | **移除**（全仓未使用任何 animate-in/fade-in-* 工具类） |

落地要点：`postcss.config.js` 换成 `@tailwindcss/postcss`，删除
`tailwind.config.ts`，`src/index.css` 改为 `@import "tailwindcss"` +
`@custom-variant dark` + `@theme`（全部 22 个 HSL 变量色、3 档 radius、
6 组 keyframes/animation）+ `@utility container`。构建产物 75 KB CSS 已核验
含全部主题类与 `@keyframes`。

CI：批次提交 `89a6270` 的 ci run #19 **windows 矩阵红**（见下方「CI 记录」）。

### 批次 E：语言工具（TypeScript 7 / ESLint 10）——ESLint 10 ✅ 已完成，TS 7 ⏸ 等上游

| 包 | 当前 | 最新 | 状态 |
|---|---|---|---|
| eslint | 10.17.0 | 10.17.0 | ✅ 已迁移 |
| globals | 17.15.1 | 17.15.1 | ✅ 已迁移 |
| @eslint/js | 10.0.1 | 10.0.1 | ✅ 显式化（ESLint 10 不再传递安装） |
| typescript | 5.6.3 | 7.1.2 | ⏸ 阻塞 |

**TS 7 阻塞实证**：`typescript-eslint@8.77.0`（当前最新）peer 为
`typescript >=4.8.4 <6.1.0`，**明确排除 TS 7.1.2**；其内部的
`@typescript-eslint/typescript-estree` 虽有 `tsrs`/`@typescript/native`
可选 peer，但稳定版 `typescript-eslint` 尚未声明支持 TS 7。按既定计划
等待上游兼容后再立项，不降级 lint 门禁、不 `--legacy-peer-deps` 强装。

**ESLint 10 落地要点**：`@eslint/js` 与 `globals` 显式进 devDependencies
（eslint 10 不再传递 `@eslint/js`）；17 条新规则错误全部正规修复而非关规则
——13 处 `no-useless-assignment` 去掉永不被读取的初值，4 处
`preserve-caught-error` 为重抛错误补 `{ cause }`（保留原始异常链）。

### 批次 F：独立小件——✅ 已完成（2026-12-26）

| 包 | 迁移前 | 迁移后 |
|---|---|---|
| uuid | 11.1.1 | 14.0.3 |
| chokidar | 5.0.0 | 6.0.1 |
| concurrently | 9.2.5 | 10.1.0 |
| lucide-react | 0.468.0 | 1.96.0 |

落地要点：

- **uuid 14 是 ESM-only**（`type: module`，无 CJS 导出）。`server/server-bundle.cjs`
  原本 `packages: 'external'` 让全部裸包保持 `require()`，9 处 `v4` 引用会在
  VM 夹具加载时 `ERR_REQUIRE_ESM`。改为显式 external 列出 manifest 直接依赖
  （仅排除 uuid，让 esbuild 内联），并在 bundle 前置 Node 的 Web Crypto 兜底
  （uuid 14 用全局 `crypto`，VM 沙箱默认没有），保留 `'use strict'` 首指令。
- **lucide-react 1 的 `<svg>` 带 `aria-hidden="true"`**：7 处测试用
  `container.querySelector('[aria-hidden="true"]')` 找遮罩会抢先命中图标，
  统一改为 `div[aria-hidden="true"].fixed` / `.absolute`。
- chokidar 6 的监听侧适配已在 `server/core/scan/scan-watch.ts`：
  `isIgnoredLibraryWatchPath` 过滤非视频 sidecar，避免 25k `.jpg` 把启动
  拖死——chokidar 5 对每个非忽略文件各开一个 `fs.watch`（`_handleFile`，
  不论 persistent 与否），**止住风暴的是这个过滤器**；`persistent: true`
  恢复的是同路径句柄共享与错误监听，是 chokidar 的默认值。回归测试在
  `server/core/scan-watch.test.cjs`（`2957ed4`）。
- 顺手消除 `video-player-flows.test.tsx` 离线字幕 blob track 的异步竞速
  （原来只等 media src，现在等 `<track src^="blob:">`）。

CI：批次提交 `bb08332` 的 ci run #18 **windows 矩阵红**（见下方「CI 记录」）。

## CI 记录（2026-12-26 迁移期间）

| run | 提交 | 红的作业 | 根因 | 修补 |
|---|---|---|---|---|
| #14 | `7e6712d`（纯文档） | windows `Run npm test` | 同 #18/#19：时间漂移断言 | `dd9485f` |
| #18 | `bb08332`（批次 F） | windows `Run npm test` | `scan-paths-section.test.tsx:335` 断言 `about 1h (7|8)m left` 两个精确分钟数，慢 runner 上真实时间在渲染前漂移越界 | `dd9485f` 改为 6–15 分钟窗口 |
| #19 | `89a6270`（批次 D） | windows `Run npm test` | 同上 | 同上 |

#18 / #19 的 ubuntu / e2e / alerts 作业均为绿；#24（`c050c57`）四作业全绿。
**#14 是纯文档提交也红**——红的是当时树里那条断言，不是哪一个批次引入的；
两批迁移提交说明里的 "Full local gates green" 只覆盖本机，2 核 windows
runner 两度证伪了它。

## 流程规则

1. **月度 bump**（已自动化，每月 1 日）：只动范围内版本。任何大版本
   出现安全 advisory 时，若补丁只发了新大版本，**走单独立项**而非把
   大版本混进月度 bump——必要时 pin 旧版 + 等待范围补丁。
2. **大版本迁移**：一批次一个提交序列，迁移前先在本文件勾出该批次的
   破坏点清单，迁移后更新本表并跑全门禁 + e2e。
3. **顺序建议**：A（构建链）→ B（React）→ F（小件随时穿插）→
   D（Tailwind）→ C（Express，风险最高）→ E（TS 7，等生态就绪）。
4. **批次之间等一轮 CI**：一个大版本批次推送后，等云端全绿再推下一批。
   本地全绿只说明本机——2026-12-26 五小时内 10 个提交连推，两批的
   "Full local gates green" 在 2 核 windows runner 上被证伪，master 历史留下
   三个红提交（bisect 会踩）。做不到逐批等时，后续修补提交必须在说明里
   点名「是对哪一批的修补」，并回写上方的「CI 记录」。
