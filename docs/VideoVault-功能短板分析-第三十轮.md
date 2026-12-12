# VideoVault 功能短板分析（第三十轮）

分析时间：2026-12-12
基线：HEAD `2049f7c`，工作区干净。距第二十九轮文档 `d323f38` 共 1 个修复提交（`2049f7c`：依赖公告修补、audit 进门禁、Docker 运行时镜像减重）；`d323f38` 是第二十九轮文档本身入库。

本轮方法：先对 `2049f7c` 做逐项修复质量审查（diff、版本对照、门禁与测试实跑），再全量实测七套门禁，E2E 出现两条红后做了完整归因（页面快照 + 组件/服务端代码 + 提交间 diff 三方互证）。

## 一、本轮实测

- `npm run typecheck`：通过。`npm run lint`：0 错，仍是那 5 条已知警告。
- `npm run test:unit`：**808 项，807 过 / 0 败 / 1 跳**，退出码 0（+12，来自 prune 6 条 + audit 6 条新用例）。
- `npm run test:components`：**70 文件 / 1294 用例全过**，覆盖率 89.5 / 89 / 80 / 89.5（+5）。
- `npm run test:integration`：74 项全过。`npm run build` 6.8s；`npm run smoke` PASS（下载到首帧 2.9s）。
- **`npm run test:e2e`：59 过 / 2 败 / 6 跳（4.9 分钟）**。两条败是同一个用例的双引擎副本：`members.spec.ts:32`「带 PIN 的成员经提示切换…」——这不是机器负载：双引擎同败、20 秒超时内元素完全不存在、失败时页面快照与代码逻辑互证（见第三节）。单独重跑 chromium 定向复现：1 败 / 1 过，确定性。
- `npm audit --omit=dev --registry=https://registry.npmjs.org`：**found 0 vulnerabilities**。注意本机默认 registry 是 npmmirror，它不实现 audit 端点——不带 `--registry` 参数本地手跑 `npm audit` 必然报错；这正是 check-release 新门禁强制官方 registry 的原因，文档若写「跑 npm audit」应带上这个后缀。
- `node scripts/check-release.mjs --skip-package`：EXIT=1，1 个问题（`tag v0.3.2 points at 9e5f6423ac71 but HEAD is 2049f7cfd94d`）。比昨天少一条 build-info 问题只是因为 `--skip-package` 跳过了包核对——本地产物实际更乱了，见第五节。

## 二、本轮已兑现（`2049f7c` 审查结论：四件事全部做实）

第二十九轮 P1 的前两条，按建议落地且质量过硬，逐项核过：

- **依赖公告清零**：proxy-addr 2.0.7→2.0.8（critical）、body-parser→1.20.9、qs→6.17.2（`package.json` 新增 `overrides` 绕开 express 的 `~6.14.0` 死锁；`npm ls qs` 全树唯一实例，express 与 body-parser 都 dedupe 到它）、react-router 7.18.3→7.18.7、source-map-js→1.3.0、postcss-selector-parser→6.1.6。官方 registry 实测 0 漏洞。
- **audit 成为门禁**：`check-release` 第 8 号检查，口径 `--omit=dev` + 强制官方 registry，三分支全 fail-closed（JSON 解析不了 / registry 报错 / total>0 都拦），带 `--skip-audit` 逃生口；`check-release.test.cjs` 新增 6 条用例（用 PATH 上的 npm shim，无一联网），40/40 全绿。
- **白名单单一事实来源**：新 `scripts/prune-node-modules.mjs`（158 行，模块 + CLI 双形态），`package-windows.mjs` 改为 import、`Dockerfile` COPY + CLI 调用**同一份**——两个交付形态不再各抄一份白名单，不存在漂移。6 条用例全绿。
- **Dockerfile 减重**：deps 阶段按 lockfile 闭包剪枝（linux/amd64 镜像对应 `linux/x64`，better-sqlite3 按 glibc 选 `linux-x64.node`，`deps/src/binding.gyp` 照删），两道加载探针搬进 runtime 层 `RUN`——将来若剪断了，炸在构建期而不是用户 NAS。无误剪推演：139 包闭包覆盖服务端全部运行时 import（含 `createRequire` 懒加载的 adm-zip），react/vitest 等只出现在测试与前端代码里。
- CHANGELOG 两条目与实际改动相符（有一条「seven advisories」只列了 6 个包名的小瑕疵，存疑不影响现状）。

## 三、更正上一轮的一条结论

第二十九轮 §一我写：「组件/集成/E2E 本轮未重跑——`b80c27c` 之后没有任何代码提交，第二十八轮在该提交时刻的验证（……双引擎 E2E 59 过 / 6 跳 / 0 败……）仍然有效。」其中 E2E 那半句是**推断，不是事实**：全量 E2E 从未在 `b80c27c` 上跑过（当时只有定向验证），59/6/0 属于 `153a092`。证据：今天全量总数 67 = 第二十八轮的 65 + 竞态新用例 ×2 引擎；若 `b80c27c` 上跑过全量，结果就是今天的 59/2/6，不可能记录成 0 败。

## 四、P1（新）：`b80c27c` 的 403 兜底吞掉了「输错 PIN」的一切反馈

今天全量唯一的红，归因完整：

- 服务端 `server/routes/profiles.ts:84-88`：**缺 PIN 与错 PIN 故意返回同一句** 403 `"This profile is protected by a PIN"`（反枚举设计，两种失败都计入共享登录限速）。
- 组件 `src/components/profile-switcher.tsx:110-114`（`b80c27c` 新增的兜底）：catch 里凡见 "protected by a PIN" 一律 `setPendingPin(profile)` 重开**空**提示框并 `return`——**没有任何 toast**。
- 于是 `b80c27c` 起输错 PIN 的真实行为是：框清空重开、无任何错误提示。旧行为（≤`153a092`，无兜底）是关框 + toast 显示那句 403 文案——`members.spec.ts:56-57` 断言的正是旧语义（文案可见 + 输入框消失），所以双引擎全红。失败时快照与此精确吻合：空提示框开着（`Enter the PIN for "Ada"` + 空 `Profile PIN` 输入框）、整页无该文案。
- `b80c27c` 兜底的初衷（陈旧 `hasPin` 不把成员锁在门外）**仍然成立**：竞态新用例（扣住列表 4 秒后点击、正确 PIN 进框）今天就在 59 个绿用例里。
- 依赖升级无辜：`git diff b80c27c HEAD -- src server` 为空，前后端逐字节一致；这条红随 `b80c27c` 就存在，当时只有定向验证盖住了它（members.spec 恰好两条用例，「2 passed」的记录与该文件在 `b80c27c` 代码下必然一红一绿的逻辑矛盾——以 diff 为空、快照与逻辑互证为准）。
- 顺带的不一致：错 PIN 满 8 次后限速的 429 消息走的是另一分支（有 toast）——同一界面「前 7 次无反馈、第 8 次突然有」。

修法（推荐 b）：

- a. 最小改动：服务端把「有 pin 字段但 `verifySecret` 失败」拆成 401 `"Incorrect PIN"`（照旧 `noteLoginFailure`），组件对 401 走既有 toast 分支。不存在 oracle 泄露——「有没有 PIN」在弹框那一刻已经暴露，「你输错了」是用户自己刚做的事。
- **b.（推荐）错 PIN 时提示框留在原地**，输入框下方内联显示 "Incorrect PIN"（用户不用重开、焦点不丢），服务端同 a 拆分，`members.spec.ts:56-57` 改断言新语义，限速计数不变。
- c. 不推荐：保持单一 403、只在重开提示框时塞一句文案——那句「This profile is protected by a PIN」对刚输过 PIN 的人是错的话，也表达不了「你输错了」。

## 五、P0（连续第六轮）：发版仍未走，本地产物现在是三层错位

- Gitee `releases/latest` 仍 404（连续第六轮）；GitHub 侧 `git ls-remote github` 仍 `Permission denied (publickey)`——公钥未加、建仓未做，与昨天完全一致。
- 版本仍 0.3.2、两份 compose 标签仍 0.3.2、CHANGELOG `[Unreleased]` 仍在攒（全文件已 1229 行）。
- `release/` 三件套现在处于**三个时代**：zip 是 12-10 22:22（98,960,321 字节，不含 `b80c27c` 与 `2049f7c`）；`.sha256` 是 11-29 的旧哈希（`bf7189c4…` ≠ zip 实际 `32f8bce6…`，CRLF 行尾未修）；**解压目录昨晚 23:52–00:09 被重新打包了一半**——`build-info.json`、`README.txt`、`Start VideoVault.vbs` 都不在了，`node_modules` 是 244 包 450MB 的未剪枝树（不是白名单闭包的 139 包），应是调试新剪枝模块留下的半成品。
- 一个好消息：`package-windows.mjs:87-88` 下次打包会 `rmSync` 整目录再重建，半成品**不会污染下一个 zip**；坏消息是今天任何想核对包内容的人（包括 check-release 的 build-info 检查）拿到的是错位信息。
- 结论不变且更紧迫：`release-windows.mjs:115` 的 `\r\n` 与 release.yml 的 PowerShell 行尾仍未改；0.3.3 那套动作（bump → compose 标签 → 附注标签 → `release:win` → Gitee Release）加上 GitHub 加钥建仓，仍是唯一挡在所有已装用户升级前的事。

## 六、第二十九轮其余项现状

`src/` 与 `server/` 自 `b80c27c` 起零改动，第二十九轮文档的全部行号引用继续有效。以下一条未动（细节见该文档对应节，此处只报状态）：

- **P1**：手机顶栏溢出（`topbar.tsx:36`）；模型下载故障路径零测试；people / collections / history 零 E2E。
- **P2**：请求日志明文 token；跨盘移动崩溃窗口（`library-reconcile.ts:92/118`）；`data/face-frames/` 残留；回填期查询窗口重拉放大；store 单 Context 内联 value；MKV remux 全有全无首帧；`npm start` 每次重建前端；唯一全局 ErrorBoundary / Tab 不进 URL / 模态 a11y 三条；meta-delta 零测试 + 8 个零覆盖端点；`typecheck:e2e` 孤儿；Windows 包升级路径无文档；README「唯一远端」/ checklist「门禁从未跑过」/ `.env.example` 缺 8 变量三处漂移（checklist 那条的反例又多一个：今天 audit 门禁真跑了一次并绿）。
- **P3 / 遗留**：i18n（69 键 vs ≈627 处）；停止方式（Stop vbs 按 PID）；门禁负载敏感（本轮七套门禁严格顺序跑即为规避）；千行文件 ×3；Prometheus 真机触发；重映射 `blocked` E2E；陈旧分支。

## 七、本轮小发现

- [低] check-release 第 8 号门禁的解析缝隙：异常 npm 产出**无 `metadata` 字段**的合法 JSON 时，`total ?? 0` 会按「干净」放行（唯一误放行方向的边缘，仅旧 npm 触发）；JSON 之后含花括号的 warning 会误杀（方向保守，可接受）。可在解析后校验 `metadata.vulnerabilities` 的形状。
- [低] qs override（6.17.2）越过 express `~6.14.0` / body-parser `~6.16.0` 声明的 range——有镜像内探针与发布冒烟兜底，运行时风险低；记录在案：这两处未来的问题不能靠父包自己的 semver 测试发现。

## 八、建议顺序

1. **PIN 错输反馈回归**（半天，按第四节 b 方案）：今天全量唯一的红，也是真实的用户可见回归；改完顺手给「陈旧 hasPin 兜底」补一条组件测试（现由竞态 E2E 间接覆盖）。
2. **0.3.3 发版 + GitHub 两步**（半天，操作为主，连续第六轮）：`release-windows.mjs` 的 `\r\n` 改 LF 顺手带上；`release:win` 会重算 sidecar、整目录重建，三层错位一次清掉。
3. 手机顶栏（半天）。
4. 模型下载测试 + 三 tab 冒烟 E2E（一天）。
5. 跨盘移动崩溃恢复 + face-frames 清扫（一天）。
6. 性能四件（回填放大 → store 拆分 → remux 渐进首帧 → start 免重建）。
7. 文档收尾（`.env.example` 补 8 变量、checklist 补门禁运行记录、npm audit 的 registry 注脚）。

## 九、约定修订

第二十九轮三条保留，新增一条，来自今天的 E2E：

- **「定向绿」不能外推成「全量绿」：引用某个提交的套件状态前，先确认全量确实在那个提交上跑过。** `b80c27c` 的竞态用例双引擎绿、加上「members 套件 2 passed」的定向记录，盖不住同一提交在同文件里改红的另一条——全量今天才第一次撞上。这是第 27 轮「退出码 0 不等于套件跑过」的姊妹条：那次是管道吞退出码，这次是定向冒充全量。
