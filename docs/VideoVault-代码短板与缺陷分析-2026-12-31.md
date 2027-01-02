# VideoVault 代码短板与缺陷分析（2026-12-31 复核）

分析日期：2026-12-31
基线：`master` / `fb1392b`（版本 0.3.3）—— **与 12-27 报告同一提交**，提交层面零变化。
工作区：6 个未提交修改（`server/core/auth.ts`、`server/routes/auth.ts`、`server/core/logger.ts`、`server/core/diagnostics.ts`、`server/auth.test.cjs`、`CHANGELOG.md`）+ 新文件 `server/log-redaction.test.cjs`。它们对应上轮的 **P1-1 开放重定向** 与 **遗留的"日志明文 token"**，即修复正在进行中、尚未提交。
快照时间：21:30–21:50。期间 `log-redaction.test.cjs` 在 21:36 仍有写入，本文对该文件的结论以 21:33（整套）与 21:38（单跑）两次运行的结果为准。

方法：上轮 9 条缺陷逐条按当前工作区复核 → 审查两处未提交修复的正确性与完整性 → 本机实跑 `typecheck` / `lint` / `test:unit` / `test:integration`（退出码直接取自命令）→ 新增三类定向扫描（错误响应体、路径携带的凭据、`req.body` 守卫）→ 两个远端的同步状态。

## 一、总体判断

1. **代码没有前进，但修复方向正确。** 12-27 的报告之后没有任何新提交；上轮 9 条中 2 条（P1-1、日志 token）在工作区里已经动手，修法经实测是正确的。其余 7 条原样未动。
2. **未提交的修复本身还有三处没收口**：分享链接的 token 走的是 URL 路径而不是查询串，现有正则拦不到，仍会明文进 `server.log` 并随诊断包导出；`console.*` 这条老的输出通道在终端上不脱敏；为新规则写的测试文件在两次运行里都是红的。
3. **门禁当前是红的**，但红在测试基建而不是产品逻辑：`check-release.test.cjs` 整文件 120 s 超时（12-17 起就在边缘，12-27 单跑 109 s 险过）、`shots.test.cjs` 整文件 300 s 超时（本机负载下 ffmpeg 正常、单个子用例 91 s）。两者都会让 `test:all` 在发版前失败。
4. **远端状态**：Gitee（origin）与本地同步在 `fb1392b`；**GitHub 落后 14 个提交**（停在 `c050c57`）。GitHub Actions 是这个仓库唯一的云端 CI，意味着 12-27 的全部修复（三条 P1 功能缺陷、人脸模型换入、CHANGELOG 等）至今没有任何云端验证。
5. 结构性短板（守卫靠自觉、前后端规则双写、巨型文件与导入副作用、同步 IO、服务端无覆盖率门槛）与 12-27 判断一致，本轮不重复展开。

## 二、上轮问题清账（按当前工作区复核）

| 编号 | 问题 | 状态 | 证据与备注 |
|---|---|---|---|
| P1-1 | `sanitizeNext` 可被 `/\` 绕过（开放重定向） | **工作区已修，未提交** | `server/core/auth.ts:345-379`：改为 `unknown` 入参 + 拒绝 `\` 与控制字符 + `new URL()` 解析后要求同源、再检查归一化后的 path 不以 `//` 开头；登录页脚本（`server/routes/auth.ts:61-73`）同步同一规则；`auth.test.cjs` 新增 111 行用例。**实测 10 个向量**（见 §三.1）全部按预期。 |
| 遗留 P1 | 请求/审计/错误日志明文记录含 token 的 `originalUrl` | **工作区已修，未提交；但不完整** | `server/core/logger.ts:53-57` 在 `line()` 这个唯一出口加 `redactSensitiveQuery`，`logInfo/logWarn/logError` 三个 sink 都经过它，`console.*` 的**文件** sink 也经过它。实测 `?token=` / `&key=` 均被替换为 `<redacted>`，错误原因保留。三处缺口见 §三.2–3.4。 |
| P1-2 | `loadRecentlyDeleted` 三个 JSON 列裸解析，一行坏数据触发整库回退 | 未修 | `server/core/data-supplemental.ts:339-344` 仍是裸 `JSON.parse`；同函数内 `watch` / `profile_meta` 有 try/catch。 |
| P1-3 | `withDbTransaction` 绕过 `guardedPersist` | 未修 | `server/core/data-core.ts:733-736` 仍直接 `db.transaction(fn)()`。 |
| P2-1 | `runFfmpegCollect` 在 ffmpeg 缺失时把并发计数减成负数 | 未修 | `server/core/media.ts:190` 仍在 `activeFfmpeg++`（`:191`）之前调用会 `--` 的 `finish()`。 |
| P2-2 | `uploadSubtitle` 缺代际守卫 | 未修 | `src/components/player/use-player-subtitles.ts:97-113`；同文件 `downloadOnlineSubtitle`（`:180-184`）已有 `generationRef` 守卫。 |
| P3-1 | `nativeHls` 跨视频不重置 | 未修 | `src/components/player/use-hls.ts:120/279`，只有一次 `setNativeHls(true)`。 |
| P3-2 | `persistAllData` 的 DLNA 默认值 `?? true` 与其它两处相反 | 未修 | `server/core/data-supplemental.ts:133`。 |
| P3-3 | CSP `unsafe-inline`、`uncaughtException` 不退出、5 条 hooks 警告 | 未动 | lint 仍是同一条 5 警告。 |

## 三、对两处未提交修复的审查

### 3.1 `sanitizeNext` 修复：正确，可以提交

用 Node 直接跑修复后的函数（含 `\`、控制字符、`..` 归一化、百分号编码）：

| 输入 | 输出 |
|---|---|
| `/`、`/video/v_1?x=1` | 原样保留 |
| `//evil.example`、`/\\evil.example`、`/..//evil.example`、`/a/.././/evil.example`、`/%2e%2e//evil.example`、`/<TAB>/evil.example`、`///evil.example` | `null`（落到 `/`） |
| `/%5Cevil.example` | `/%5Cevil.example` |

最后一行是对的：经 `authGate` 走 `req.originalUrl` 时 `%5C` 保持编码，服务端 `res.redirect` 下发的也是编码形式；WHATWG URL 不会把路径里的 `%5C` 当作分隔符，浏览器最终仍停留在本源。登录页脚本一侧 `URLSearchParams` 解码一次后得到同样的编码串，`new URL(asked, location.origin)` 仍判同源。非字符串入参（`?next=a&next=b` 在 Express 5 下是数组、`?next[x]=y` 是对象）统一回 `/`，不再 500。

### 3.2 P2（新）分享链接的 token 走路径，仍会明文进日志——并随诊断包导出

**位置**
- `server/app.ts:128`（请求日志）、`:134`（审计日志）打印 `req.originalUrl`
- `server/routes/share.ts:296/325/346`：`/api/share/:token`、`/poster`、`/stream` 三条**公开**路由，token 是路径段
- `server/core/logger.ts:53` `SENSITIVE_QUERY_RE` 只匹配 `?`/`&`/`#` 开头的参数
- `server/core/diagnostics.ts:25` `SECRET_PAIR_RE` 要求 `token` 关键字后跟 `:`/`=`；`routes/diagnostics.ts:20/86` 把 `server.log` 尾部打进诊断包

**证据**：实测 `'/api/share/AbC123xyz/stream'.replace(SENSITIVE_QUERY_RE, …)` 原样不变。收件人每打开一次分享页或拉一次视频流，请求日志就记一行 `GET /api/share/<token>/stream 200`；token 有效期为创建时的 `days` 天（`core/share-links.ts:47`），期间任何能读 `server.log` 或拿到诊断包的人都能直接打开分享链接。诊断包的"不得携带任何像凭据的东西"这条规则（`diagnostics.ts:1-3`）在这条路径上被绕过了。

**修复**：在 `redactSensitiveQuery` 之后再加一条路径规则，并同步进 `redactSecrets`：

```ts
const SHARE_PATH_RE = /(\/(?:api\/share|s)\/)[A-Za-z0-9_-]{16,}/g
export function redactSensitiveQuery(text: string): string {
  return text.replace(SENSITIVE_QUERY_RE, '$1<redacted>').replace(SHARE_PATH_RE, '$1<redacted>')
}
```

诊断包一侧加同一条（`diagnostics.ts` 的 `redactSecrets` 链里追加）。补两条用例：请求日志里 `GET /api/share/<redacted>/stream 200`；诊断包文本不含创建时返回的 token。

### 3.3 P3（新）`console.*` 的终端输出不脱敏，与 `logInfo` 不一致

`logger.ts:138-149`：patched `console.log/warn/error` 先 `original.log(...args)` 原样写终端，再把 `line()` 脱敏后的文本写文件。文件与诊断包是干净的，但"从终端启动 / 把 stdout 重定向到文件"这条通道不经过 `redactSensitiveQuery`。全库 112 处 `console.*` 目前没有打印 URL 的（grep 仅 `dlna.ts:870` 一条固定文案），所以**现状没有泄漏**，但这是修复注释里宣称的"每个 sink 同一规则"的例外。修法一行：`original.log(...args.map(a => typeof a === 'string' ? redactSensitiveQuery(a) : a))`。

### 3.4 P3（新）`log-redaction.test.cjs` 两次运行都是红的

- 21:33（随 `test:unit` 整套，并发 4）：用例 1、2、3 失败——用例 1/2 的断言在 `res.on('finish')` 落日志之前就执行，错误信息里却已能看到脱敏后的行（`…?token=<redacted>&x=2 200 8ms`），即脱敏**正确**、是断言时序问题；用例 3 拿到的是 HTML。
- 21:38（单跑，文件已在 21:36 改过）：用例 1、2、4 通过；用例 3 仍失败——`/api/__test/throw` 返回 `{"error":"Error: boom before headers"}` 而非 `Internal server error`。原因是测试路由注册在整条中间件链**之后**（`log-redaction.test.cjs:89-97`），抛出的错误落不到 bundle 的错误中间件；且 VM 沙箱内的 `Error` 与测试进程的 `Error` 不同 realm，`err instanceof Error` 为假。

**建议**：测试只保留 `fail-late`（自己回 500 JSON）这条路径来验证请求行；"错误中间件记录原因"这一点改为直接调用 `logError()` 断言（用例 4 已是这种写法，且通过）；`assertNoRawToken` 之后用 `await new Promise(setImmediate)` 再取 `logged()`。

## 四、本轮新发现的代码缺陷

### P2（新）500 响应把内部错误原文返回给客户端；7 处 `req.body` 解构无守卫

**位置**
- `server/index.ts:64-81` 第一段错误中间件：对 `/api*` 请求，非 body-parser 错误返回 `message || 'Internal server error'`，其中 `message = err.message`。
- 无守卫的解构：`routes/people.ts:310,385,426,698`、`routes/library/library-scan-paths.ts:263,322`、`routes/stream/thumbnails.ts:276` —— `const { … } = req.body`。

**证据**：Express 5 下没有匹配的 body parser 时 `req.body` 是 `undefined`（Express 4 是 `{}`）。本机测试日志里就有现成的一条：`POST /api/scan-paths failed: TypeError: Cannot destructure property 'path' of 'req.body' as it is undefined.` → 客户端收到 **500** + 这段内部文案，而不是 400 "Path is required"。同类路径上 better-sqlite3 / `fs` 的错误会带着本机绝对路径（`SQLITE_FULL: database or disk is full`、`ENOENT … 'C:\Users\…'`）回到界面；这些接口多数要求本机或 manager 权限，所以不是远程泄漏，但与"设置密码后 LAN 可读"的模式叠加时，是可被利用的信息面。同文件 `:113-124` 的第二段中间件已经对 500 做了正确的通用化处理，两段口径不一致。

**修复**（两处小改 + 测试）：

```ts
// index.ts:76-80 — 只有两类 body-parser 错误与显式带 4xx status 的错误才下发原文
const userFacing = type === 'entity.too.large' || type === 'entity.parse.failed' || status < 500
const detail = userFacing ? (message || 'Bad request') : 'Internal server error'
```

7 处解构改为 `const { … } = req.body ?? {}`（或沿用同文件已有的 `typeof req.body?.x === 'string'` 写法）。验收：无 body 的 `POST /api/scan-paths` 返回 400；抛 `new Error('C:\\secret\\path')` 的测试路由返回 `{ error: 'Internal server error' }`，日志里有原因。

## 五、本机门禁实测（21:30–21:50）

| 门禁 | 结果 | 说明 |
|---|---|---|
| `npm run typecheck` | 通过 | 退出码 0 |
| `npm run lint` | 0 错 / 5 警 | 与 12-27 同一组：`people-page.tsx:296`、`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311/392` |
| `npm run test:unit` | **815 项：810 过 / 3 败 / 1 取消 / 1 跳过**，179 s，退出码 1 | 3 败全部是 `server/log-redaction.test.cjs`（§3.4）；1 取消是 `scripts/check-release.test.cjs` 整文件 120 s 超时——12-27 单跑 109 s、12-17 就报过，属于"预算贴着用时"的边缘用例，本机负载一上来就翻 |
| `npm run test:integration` | **63 项：62 过 / 0 败 / 1 取消**，758 s，退出码 1 | 1 取消是 `server/integration/shots.test.cjs` 整文件 300 s 超时：ffmpeg 二进制在位且正常，超时前子用例全部通过（单个子用例 91 s、一次 `shots/ensure` 35.8 s），12-27 同文件在 415 s 的整套里是绿的；本次整套比上次慢约 1.8 倍，是负载所致 |
| 未跑 | `test:components`、`test:e2e`、`smoke`、`build` | 组件/e2e 上轮绿且本轮没有改客户端；`build`/e2e 受本机 `fs.rmSync` 回收站垫片影响（第三十四轮已记录） |

两个超时都不是产品缺陷，但都会让 `test:all` 在发版前红掉。处理方式二选一：把 `check-release.test.cjs` 按用例拆成两个文件（每个 40–55 s），`shots.test.cjs` 在 `docs/ci-budgets.md` 登记后单独给 `--test-timeout`；或把两者的文件级超时写进脚本（`test:unit`/`test:integration` 的 `--test-timeout` 已是全局 120 s / 300 s）。

## 六、推进建议

| 批次 | 内容 | 量级 | 验收 |
|---|---|---|---|
| 0（今天，提交前） | 收口工作区两处修复：修红 `log-redaction.test.cjs`（§3.4）；补分享路径 token 规则并同步进诊断包（§3.2）；`console.*` 终端输出同规则（§3.3）。然后**提交**并推到 Gitee 与 GitHub，让 CI 跑到这 14+ 个提交 | 1 小时 | `test:unit` 815/815（扣除取消项）；日志与诊断包对 `?token=`、`/api/share/<token>` 都不含明文；GitHub Actions 全绿 |
| 1（半天） | 上轮 P1-2 回收站坏行容错、P1-3 `withDbTransaction` 纳入 `guardedPersist`、P2-1 ffmpeg 计数、P3-2 DLNA 默认值；加上本轮 §四 的错误中间件收口与 7 处 `req.body` | 半天 | 各配一条回归测试；注入提交失败断言库回滚 + 内存重同步；无 body 的 POST 返回 400 |
| 2（半天） | P2-2 `uploadSubtitle` 代际守卫、P3-1 `nativeHls` 重置、5 条 hooks 警告清零并打开 CI `--max-warnings 0`；`check-release` / `shots` 超时按 §五 处理 | 半天 | 组件测试各补 1–2 条；`test:all` 在本机负载下也能全绿 |
| 3（2–3 天） | 守卫声明化 + 路由清单测试；`shared/` 收口筛选/分类/类型并加前后端对等性测试 | 2–3 天 | 路由清单测试进 `npm test`；对等矩阵覆盖全部 filter key |
| 4（持续） | 服务端覆盖率基线与阈值；批量写分批与同步 IO 清理；`HttpError`/`code` 化取代文案匹配 | 每轮一小步 | 覆盖率只升不降；CI 预算表登记 |

发布节奏：批次 0 + 1 合入后发 **0.3.4**——0.3.3 的用户仍带着登录后开放重定向，这是当前唯一一条"可被外部链接利用"的缺陷。

如果只做一件事：**先把工作区里的修复收口、提交、推到 GitHub**。两处修复本身已经正确，红的是测试夹具和一个漏掉的路径形态；现在它们既没进历史，也没进 CI。

## 七、本轮结论的边界

- 所有缺陷均以 `文件:行号` 给出；`sanitizeNext` 的 10 个向量与脱敏正则均为 Node 实测，其余为源码静态阅读与扫描统计。
- 工作区在分析期间仍有写入（`log-redaction.test.cjs` 21:36），§3.4 的红/绿结论以两个时间点的两次运行分别记录；若该文件之后再次修改，需重跑 `node --test server/log-redaction.test.cjs` 确认。
- 未重跑组件、e2e、smoke；结构性短板沿用 12-27 的判断，未逐项重新度量。
