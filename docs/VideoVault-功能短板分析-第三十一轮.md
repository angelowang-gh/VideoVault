# VideoVault 功能短板分析（第三十一轮）

分析时间：2026-12-17
基线：HEAD `e83ff17`，工作区除两个未跟踪脚本外干净。距第三十轮 `2049f7c` 共 13 个提交；`v0.3.3` 标签已存在（附注标签 `a59a15f` → 提交 `201dff8`），本地、Gitee、GitHub 三方 `master` 均在 `e83ff17`。

本轮方法：先核对 13 个提交的落实状态（发版、PIN 反馈、手机顶栏、store 拆分、i18n、打包减重），再实跑门禁。单测发现确定性超时后做了完整归因（单文件隔离、逐用例二分、提高超时复测三方互证）。

## 一、本轮实测

- `npm run typecheck`：通过，退出码 0。
- `npm run lint`：0 错、5 条 warning，但**警告集合已换人**——旧 5 条消失，新增 4 条来自本轮拆分（`video-badges.tsx:175`、`video-thumbnail.tsx:219`、`store/index.tsx:311` 与 `392`），`people-page.tsx:296` 仍为 1 条。均为 `react-hooks/exhaustive-deps`，无功能影响。
- `npm run test:unit`：**778 项 / 776 过 / 0 败 / 1 cancelled / 1 skipped，退出码 1**。唯一红是 `scripts/check-release.test.cjs` 整文件超时（`test timed out after 120000ms`），见第三节。
- `npm run test:components`：通过（Vitest），退出码 0；`store/index.tsx` 语句覆盖率 99.56%。
- `npm run build`：通过，12.26s，退出码 0（仍有 hls.js 595 kB 单 chunk 警告，属既有现象）。
- `npm run test:integration`：**74/74 全过，退出码 0**（真 FFmpeg，串行，约 2.9 分钟）。

## 二、P0 已闭环（连续六轮的发版欠账，本轮清零）

第三十轮 §五的「三层错位 + 未发版 + GitHub 无钥」三件事全部解决，逐项核过：

- **v0.3.3 已发布**：`git ls-remote origin refs/tags/v0.3.3` 返回 `a59a15f`（附注标签对象），GitHub 侧同标签与 `^{}` 剥离提交 `201dff8` 都在。`master` 三端一致（`e83ff17`）。
- **GitHub 镜像已通**：`git ls-remote github` 正常返回（第三十轮还是 `Permission denied (publickey)`），说明加钥建仓完成。
- **本地产物一致**：`release/VideoVault-0.3.3-win-x64.zip`（98,939,453 字节）+ `.sha256` 边车内容与 `Get-FileHash` 实算一致（`3c5438be…`，行尾问题已修）；`RELEASE-NOTES-0.3.3.md` 64 KB。`package.json` 0.3.3、两份 compose 标签 0.3.3。

一个发版后的正常态，需要记一笔：`e83ff17`（仅改测试夹具）在标签之后，HEAD ≠ tag，所以此刻 `check-release.mjs` 会报 `tag v0.3.3 points at 201dff8 but HEAD is e83ff17`（退出码 1）。下次发版要么把版本号 bump 到 0.3.4，要么把标签挪到 HEAD，否则 `release:win` / `test:all` 会在 check-release 卡住。

## 三、P1（新）：单测门禁被 check-release 超时打破

今天唯一的确定性红，归因完整：

- 现象：`npm run test:unit` 里 `scripts/check-release.test.cjs` 触发 `--test-timeout=120000`，整文件 cancelled，导致 `test:unit` 退出码 1 → `npm run test:all`（发版门禁）失败。
- 复现：单独 `node --test scripts/check-release.test.cjs` 同样 120s 超时；把超时提到 300s 后**跑完 40/40 全过，耗时 109s**。结论是**不是卡死，而是这个文件本身就贴着 120s 预算**，在 `--test-concurrency=4` 与其他文件抢 CPU 时必然越界。
- 根因：40 个用例每个都 `spawnSync` 十余个子进程——`scaffold()` 里 6 次 `git`（且测试内 `git()` 用 `shell: true`，Windows 上每次都是 cmd.exe + git.exe 双进程），再加 `runIn()` 一次 `node check-release.mjs`（脚本内部又 4~5 次 `git`）。约 440 次子进程、每次 150~250ms，累计即 100s+。第三十轮「门禁负载敏感」在这条文件上第一次从隐患变成了真红。
- 修法（推荐 b，三个可叠加）：
  - a. 把 `test:unit` 的 `--test-timeout` 调大——只掩藏问题，真卡死时更慢暴露，不推荐单独用。
  - b. **给测试提速**：`git()` 改用 `shell: false`（生产脚本 `check-release.mjs` 自己已经这么做并注释了 Windows 下 shell 吞 `^` 的坑，测试助手却反着来）；或像 npm audit 一样用 `git` shim 走 PATH 免起真 git；`scaffold` 一次建仓、用例内只改单个文件，减少重复 `git init/commit/tag`。
  - c. 把 check-release 测试从 `--test-concurrency=4` 的并发池里拆出去，单独一个 `test:release-gate` 脚本、独立超时预算。

## 四、第三十轮遗留项核对

### 已兑现（13 个提交逐项坐实）

- PIN 错输反馈（`3c745a9` + 组件/E2E）：错 PIN 提示框原地内联 `Incorrect PIN`，服务端拆分 401，与限速计数一致。
- 手机顶栏换行（`38507f1`）：320px 视口按钮不再被 `overflow-hidden` 裁掉。
- 模型下载重试 + 8 条传输测试、三 tab（people/collections/history）冒烟 E2E（`38507f1`）。
- store 单 Context 内联 value → 拆成 8 个 Context（App/Actions/Library/Catalog/View/Selection/Member/Derived），`AppContext` 最外层、嵌套正确（`876d503`…`201dff8`）；`video-card` 拆出 thumbnail/badges/progress。
- 设置页常用/高级分流 + 深链 `?settings=<id>`、L0/L1/L2 确认分级、成员切换不整页刷新、WebKit 离线文案、语言设置改名（`39275b8` 等）。
- 打包减重：白名单单一事实来源 `scripts/prune-node-modules.mjs`、Windows 包与 Docker 镜像共用；zip 回落到单附件。

### 仍未动（行号继续有效，本轮零改动）

- **P1**：`people / collections / history` 之外的移动端/锁屏真机验收缺口仍在。
- **P2**：请求日志明文 token（今天 integration 日志里仍打印 `?token=abc123` 的完整查询串）；跨盘移动崩溃窗口（`library-reconcile.ts:87-119` 的 `readBatchMoveJournals`/`clearBatchMove` 结构未变）；`data/face-frames/` 残留（`server/core/paths.ts:37` 仍定义该目录）；meta-delta 零测试 + 8 个零覆盖端点；`typecheck:e2e` 孤儿；Windows 包升级路径无文档。
- **P3**：i18n 未覆盖范围仍大；门禁负载敏感（本轮第一条已坐实）；千行文件仍存（`store/index.tsx` 拆分后仍 1200+ 行）；Prometheus 真机触发未验。

## 五、小发现

- [低] `.env.example` 仍缺 6 个 README 已列变量：`VIDEOVAULT_BACKUP_KEEP / BACKUP_ENCRYPT / BACKUP_PASSPHRASE / BACKUP_HOOK / BACKUP_HOOK_TIMEOUT_MS / VIDEOVAULT_MODEL_URL`（第三十轮记的 8 缺，本轮还剩 6 缺）。
- [低] 项目根目录两个未跟踪脚本 `tmp-batch-a.ps1`、`tmp-ci-watch.ps1` 留着未清理；check-release 对未跟踪文件特意不拦，所以不挡发版，但应删或进 `.gitignore`。
- [低] `store/index.tsx` 拆完仍 1200+ 行，`filtered` 的 `useMemo` 把 `pinyinReady` 当「触发器依赖」写进依赖数组（`store/index.tsx:311`），语义上靠注释解释，lint 已点名；建议改成 `pinyinReady` 显式参与过滤或去掉。

## 六、建议顺序

1. **修单测超时**（半天）：按第三节 b，把 check-release 测试提速并把该文件移出 4 并发池；这是当前 `test:all` 唯一红，也是唯一挡在「下一版可发布」之前的功能性门禁。
2. **版本号 bump 到 0.3.4 或把标签挪到 HEAD**（10 分钟）：让 check-release 回到一致态，否则第 1 步修完仍会被「标签在旧提交」拦下。
3. 清根目录两个 tmp 脚本 + 补 `.env.example` 6 个变量（15 分钟）。
4. 补跑一次 `test:e2e` 确认无回归（约 5 分钟；本轮 integration 已 74/74 全绿）。
5. 请求日志去 token、跨盘移动崩溃恢复、face-frames 清扫（各半天）。
6. 其余 P2/P3 按第三十轮顺序继续。

## 七、约定修订

在第三十轮「退出码 0 不等于套件跑过」「定向绿不能外推成全量绿」之后，本轮补一条反向的：

- **单个用例全绿 ≠ 整个文件绿**：check-release 的 40 个用例逐个跑全部 <3s 通过，但合在一个文件里就贴满 120s 预算而超时。判断「某个测试文件是否健康」，要看**整文件在目标并发/超时预算下的墙钟时长**，不能只看用例级 pass/fail。
