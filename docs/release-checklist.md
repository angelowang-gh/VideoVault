# 发版清单（GitHub 出包，Gitee 建 Release）

同一个仓库有两个远端，各管一半：

| 远端 | 地址 | 管什么 |
|---|---|---|
| `origin` | `https://gitee.com/angelowang/VideoVault.git` | 开发检出的主远端。**应用内「检查更新」读的是这里的 Release。** |
| `github` | `https://github.com/angelowang-gh/VideoVault.git` | 镜像。`.github/workflows/` 下的 `ci.yml` 与 `release.yml` **只在这里运行**。 |

两个远端的账号不是同一个名字，这是刻意的：**GitHub 上的 `angelowang` 是另一个人的账号（2012 年注册），本项目的 GitHub 账号是 `angelowang-gh`（2016 年注册）**。`check-release` 按主机配对核对这个事实：GitHub 地址必须是 `angelowang-gh/VideoVault`（门禁脚本里的 `MIRROR_REPOSITORY` 常量），Gitee 地址必须是更新检查读的那个 `angelowang/VideoVault`——哪一边写了错账号，门禁都会失败并指出来。

发版因此是两段：标签推到 GitHub，`release.yml` 自己跑完整门禁并出包；然后到 Gitee 手工建 Release，把包交给「检查更新」。把发版时要知道、但代码里看不出来的事实写在前面：

- **应用内「检查更新」读的是 Gitee 的 Release，不是 GitHub 的，也不是 git 标签。** `server/core/update-check.ts` 请求 `GET /api/v5/repos/angelowang/VideoVault/releases/latest`，只推标签不建 Release，这个接口就返回旧版本（从未建过 Release 时返回 404），About 面板里就看不到新版本。早期 v0.2.0–v0.3.2 只有标签没有 Release；v0.3.3 起 Gitee 上已建立 Release 并挂齐附件，这条链路已接通。
- **每个到达 GitHub 的 `v*` 标签都会触发 `release.yml`，发布一个 GitHub Release。** 只推本次要发的那个标签，不要 `--tags`：旧标签推上去会各跑一遍完整门禁、各发一个旧版本的 Release，外加它们的 Docker 镜像。
- **Gitee 社区版附件单文件上限 100MB，单仓库附件总容量 1GB**（[Gitee 产品配额说明](https://help.gitee.com/questions/Gitee产品配额说明)）。2026-12-10 打包瘦身落地后，zip（7-Zip `-tzip -mx=9`）实测 **94.3 MiB（96.6 MB），单个附件放得下**；瘦身前是 208.6 MiB，只能切三个分卷。分卷做法保留在下方作后备——版本增长再越过 100MB 时接着用。
- **门禁最近一次在哪里跑过**：见文末「CI 与镜像」。写在 `.github/workflows` 里的东西不等于门禁存在，看得到那次运行才算数。

## 一次性准备：GitHub 镜像

在 GitHub 上用 `angelowang-gh` 账号建一个**空**仓库 `angelowang-gh/VideoVault`（不要勾选 README、.gitignore 或许可证，否则两条历史要先合并；账号不能换——`github.com/angelowang` 是别人的账号，仓库建不到那里去），然后在开发检出里加上远端并推送：

```powershell
git remote add github https://github.com/angelowang-gh/VideoVault.git
git push github master
```

**推送通道（2026-12-10 在发版机上实测）**：`github.com` 走 HTTPS 四次尝试仅一次成功（两次超时、一次代理回 `CONNECT tunnel failed, 502`），不可靠；**SSH over 443 可达**。本机已配两处：`~/.ssh/config` 把 `github.com` 的 SSH 流量指到 `ssh.github.com:443`；仓库本地 `url."git@github.com:angelowang-gh/".insteadOf "https://github.com/angelowang-gh/"` 让 https 形式的镜像地址实际走 SSH（远端的字面 URL 不变，`check-release` 读到的也不变）。前置条件还有一条：把 `~/.ssh/id_ed25519.pub` 加到 `angelowang-gh` 账号（Settings → SSH and GPG keys）。换机器或重装后，先验证通道再谈推送：`git ls-remote github` 能拿到服务器响应（建仓前是 not found 也算通）才算数，推不动 A 方案就在这台机器上落不了地。

推送 `master` 会触发 `ci.yml`。镜像建立后 `v0.2.0`–`v0.3.2` 的旧标签**不要**推过去（原因见上）。

可选：让 `git push origin` 一次推到两边，省得漏掉镜像。

```powershell
git remote set-url --add --push origin https://gitee.com/angelowang/VideoVault.git
git remote set-url --add --push origin https://github.com/angelowang-gh/VideoVault.git
```

第一条不能省：一旦设置了任何推送地址，默认的「推到抓取地址」就不再生效。这样配过之后 `--tags` 会把旧标签同时推到 GitHub，更不要用。`check-release` 读的是 `origin` 的抓取地址，不受影响。

## 第 0 步：前置条件

- 版本准备提交已经完成：`package.json` 与 `package-lock.json` 的 `version` 一致，`CHANGELOG.md` 顶部有 `## [<版本>] - <日期>` 小节且条目齐全，`[Unreleased]` 里没有本次要发的内容。
- 两份 compose 文件（`docker-compose.yml`、`deploy/compose.remote.yml`）里 `image:` 的默认标签是 `videovault:<版本>`。标签随版本走，门禁会拒绝落后于 `package.json` 的标签——`docker compose up -d` 会复用本地已存在的同名镜像，标签不变的话，升级了代码也还在跑旧版。
- 工作树干净（`git status` 无已跟踪文件的改动）。
- `master` 最近一次推送到 GitHub 的 CI 是绿的（`https://github.com/angelowang-gh/VideoVault/actions`）。「标签指向的提交被验证过」的依据不再只有开发者的记忆：标签一到 GitHub，`release.yml` 的 `verify` 作业会把整套门禁（typecheck、lint、三组测试含覆盖率门槛、浏览器 E2E、首播冒烟，外加 `check-release --require-tag`）原样再跑一次，跑不过就没有包。本地的 `npm run test:all` 仍可在打标签前先跑一遍，少一次白等的往返；跑的期间不要在同一台机器上并行别的重活（另一次构建、正式库上的查重或元数据补全）：E2E 驱动真实服务端，机器被占满时服务端连接会被重置，回收站用例会以与自身无关的 `ECONNRESET` 失败。
- 在 master 上快速自检（不要求标签，也不检查包）：`node scripts/check-release.mjs --skip-package`（未推双远端前离线自检可加 `--skip-remotes`；推完 `origin` 与 `github` 的 `master` 后不带该开关，确认双远端都指向 HEAD）。

## 第 1 步：打标签并推送到两个远端

在版本准备提交上打**附注标签**（历次版本的惯例，消息格式为 `VideoVault <版本>`），然后只推这一个标签：

```powershell
git tag -a v<版本> -m "VideoVault <版本>"
git push origin master v<版本>     # Gitee：代码与标签
git push github master v<版本>     # GitHub：代码与标签；标签触发 release.yml
```

核对两个远端的标签指向同一个提交，且就是本地这个：

```powershell
git ls-remote --tags origin v<版本>
git ls-remote --tags github v<版本>
git rev-parse v<版本>
```

三行必须相同。带模式查询时远端列出的是附注标签**自己的对象**，不是它指向的提交，所以本地那行也不带 `^{commit}`；标签对象相同，指向的提交自然相同。

标签必须在构建之前存在：`release:win` 带着 `--require-tag` 运行，`release.yml` 的第一步也是；`build-info.json` 记录的提交要有标签可对应，否则包打好了却没有可上传的发行版。

## 第 2 步：出包

**默认：让 `release.yml` 出包。** 标签到达 GitHub 后依次是 `verify`（完整门禁）→ `windows-package`（构建、打包、压缩、写 `.sha256`、抽出该版本的发布说明、发布 GitHub Release）→ `docker`（`ghcr.io/angelowang-gh/videovault`，从 `GITHUB_REPOSITORY` 推出来的，跟着仓库走）。进度看 `https://github.com/angelowang-gh/VideoVault/actions`，完成后 Release 页面上有两个附件：

- `VideoVault-v<版本>-win-x64.zip`
- `VideoVault-v<版本>-win-x64.zip.sha256`

包里捆绑的是 runner 上的 Node 24（LTS）。

**备选：本机 `release:win`。** GitHub 不可达，或者想换一个捆绑的 Node 版本时用它。它和 workflow 做的是同一件事——同一个打包脚本、同一种 sha256 格式、同一个发布说明模块——产出 `release\` 下的 zip、`.sha256` 与 `RELEASE-NOTES-<版本>.md`。HEAD 必须就是标签指向的提交；master 通常已经往前走了，所以单独检出一个工作树，不动主检出：

```powershell
git worktree add ..\VideoVault-release v<版本>
cd ..\VideoVault-release
npm ci
npm run release:win
cd ..
git worktree remove --force ..\VideoVault-release
```

`npm ci` 要在这个工作树里真正装一遍，**不要用目录联接或符号链接把主检出的 `node_modules` 接过来**——至少 v0.3.2 不能：它的打包脚本（标签指向的提交）用 `fs.cpSync(node_modules, …, { recursive: true })` 复制依赖，遇到联接不会复制目录树，而是在包里重建一个链接。没有创建符号链接权限的机器上直接以 `EPERM` 崩溃；有权限的机器上包里的 `node_modules` 会指向主检出，紧随其后的 `npm prune --omit=dev` 便把开发环境的 devDependencies 一并删掉。master 上的打包脚本已改为 `dereference: true`（复制联接指向的实体目录树），从包含该改动的提交构建时，才可以放心用联接省掉 `npm ci`。

`release:win` 依次做：`check-release --skip-package --require-tag`（版本、CHANGELOG 小节、干净树、标签、远端、systemd 单元的仓库地址、两份 compose 文件的镜像标签、生产依赖审计、双远端 `master` 同步）→ 构建 + 打包 → `Compress-Archive` → 写 sha256 → 写发布说明 → 完整的 `check-release`（含包内 `build-info.json` 的版本与 commit）。脚本把**运行它的那个 `node.exe`**（`process.execPath`）原样打进包里，构建前先看一眼 `node --version`，并把内置版本写进发版说明。

两种包是同一提交的两个构建：`build-info.json` 里的 commit 相同，zip 的 sha256 不同。拿去建 Gitee Release 的是哪一个，就以哪一个的 `.sha256` 为准。

## 第 3 步：在 Gitee 创建 Release，上传附件，粘贴版本说明

仓库页 →「发行版」→「创建发行版」：

1. **标签**：选择**已存在的 `v<版本>`**。不要手输一个不存在的名字——Gitee 会在默认分支的最新提交上新建标签，那样标签指向的就不是 zip 的构建提交。
2. **标题**：`VideoVault <版本>`。
3. **正文**：粘贴 `release\RELEASE-NOTES-<版本>.md` 的内容（或 `node scripts/release-notes.mjs <版本>` 的输出；GitHub Release 的正文也出自同一个模块）。**不要贴整个 `CHANGELOG.md`**——那会把 `[Unreleased]` 和全部历史版本当成这个版本的"新特性"。
4. **不要勾选「预发布」**：更新检查取的是 `releases/latest`，预发布可能不在其中。
5. **附件**：上传分卷、每个分卷的 `.sha256`，以及整包的 `.sha256`。

### 分卷（后备：zip 再次超过 100MB 时）

整包超限就切成每卷 95MB 的分卷。只用 Windows 自带的 PowerShell，用户侧用 `copy /b` 合并，实测往返无损：

```powershell
# 发版机：切分
$zip = 'release\VideoVault-v<版本>-win-x64.zip'
$part = 95MB
$bytes = [IO.File]::ReadAllBytes($zip)
$count = [Math]::Ceiling($bytes.Length / $part)
for ($i = 1; $i -le $count; $i++) {
  $len = [Math]::Min([long]$part, [long]($bytes.Length - ($i - 1) * $part))
  $chunk = New-Object byte[] $len
  [Array]::Copy($bytes, ($i - 1) * $part, $chunk, 0, $len)
  [IO.File]::WriteAllBytes("$zip.part$i", $chunk)
}
Get-ChildItem "$zip.part*" | ForEach-Object { "{0}  {1}" -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(), $_.Name } | Set-Content "$zip.parts.sha256"
```

Release 正文里写上用户侧的合并与校验：

```bat
copy /b VideoVault-v<版本>-win-x64.zip.part1+VideoVault-v<版本>-win-x64.zip.part2+VideoVault-v<版本>-win-x64.zip.part3 VideoVault-v<版本>-win-x64.zip
certutil -hashfile VideoVault-v<版本>-win-x64.zip SHA256
```

输出的摘要应与整包的 `.sha256` 一致。单仓库附件总容量 1GB：瘦身后的 zip 约 97MB，大约容纳十个版本的产物，建新 Release 前把旧版本的附件清掉。

替代做法：把 zip 放在别处（GitHub Release 等），把下载链接写进 Gitee Release 的正文——更新检查跳转到的就是这个页面。两种做法不冲突，分卷保证国内网络下也能从 Gitee 直接取到。

**这项已经做了（2026-12-10），而且比当时的估计走得更远**：打包脚本不再「全量复制再 `npm prune`」，而是按服务端依赖闭包白名单复制（`scripts/package-windows.mjs` 的 `SERVER_DEPENDENCIES` 列出直接依赖，传递闭包由 package-lock 算出，139 个包）；native addon 只带 win32-x64 二进制（onnxruntime-node 288→65MB、better-sqlite3 27→2MB）；前端运行库（react、lucide-react、hls.js 等，服务端一行都不 import，约 85MB）、`node_modules/.vite`（14MB）、包内 coverage 目录与全部 `.d.ts`/`.map`（618 个文件）都不再进包；`fluent-ffmpeg` 经查全仓库零引用，已移出依赖。解压体积 619MB→约 254MB。当时的估计只算了 169MB（非 Windows 平台 + 开发缓存 + 漏网的测试文件），以为清完还剩约 140MB——漏掉了同为 Windows 的 onnx arm64 二进制（70MB）、前端运行库（85MB）和 coverage 目录（12MB）。白名单漏包的兜底是打包末尾的两道探针：包内 node.exe 加载原生模块、加载整张路由图——漏了在打包机上炸，不会到用户手里。压缩也换了：7-Zip 的 zip 模式（devDependency `7zip-bin`，本机与 runner 都经 `npm ci` 就位）比 Compress-Archive 小约 4%，`release:win` 优先用它、找不到二进制时回落 Compress-Archive，压缩后还对包做一次完整性自测。

## 第 4 步：另一台机器验证「检查更新」

先看接口，这是应用实际读取的数据源：

```powershell
curl.exe -s https://gitee.com/api/v5/repos/angelowang/VideoVault/releases/latest
```

期望：`"tag_name":"v<版本>"`，且 `html_url` 指向新 Release 页面（此前这里是 404）。然后在还装着上一版本的机器上：设置 → About → 检查更新，应提示新版本并可跳转到下载页。接口返回正确而应用仍提示无法检查时，看 `VIDEOVAULT_UPDATE_CHECK` 是否被设成了 `0`。

## 第 5 步：干净机器走查

在没有开发环境的 Windows 机器上：下载 zip → `certutil` 核对 sha256 → 解压 → 双击 `Start VideoVault.vbs` → About 显示新版本号 → 添加一个含样片的文件夹 → 删除一个视频 → Trash 标签出现 → 点还原 → 视频回到库里。（zip 重新超过 100MB 时，前面接上分卷合并的步骤。）

回收站往返必须在这台机器上做一次：v0.3.2 修的就是这条路径上依赖权限的故障，本机开发环境能过不代表用户机器能过。

## 发布之后

- 回到 master（`git checkout master`），新工作写进 `CHANGELOG.md` 的 `[Unreleased]`。
- master 上的 `npm run release:check` 此后会（正确地）失败：`tag v<版本> points at … but HEAD is …`。这是在提醒该升版本号了——下次发版前把 `package.json`、`package-lock.json` 改到新版本，两份 compose 文件的镜像标签跟上，并整理 CHANGELOG 小节。
- 记得两个远端都要在：`git push origin master` 之后还有 `git push github master`，否则 CI 停在上一次推送，而且不会有任何提示（配了「一次推送同时到两边」就没有这一步）。

## CI 与镜像

- `ci.yml`：`master` 每次推送到 GitHub 时运行。`test` 作业在 Ubuntu 与 Windows 上跑 typecheck、lint、i18n 检查（`npm run i18n:check`）、全部单元/组件/集成测试（含覆盖率门槛）和前端构建；`alerts` 作业下载固定了校验和的 promtool（v3.16.0），解析两份模板，再把 7 条告警规则放进 Prometheus 自己的规则引擎里跑一遍（`deploy/alerts.test.yml`）；`e2e` 作业在 Windows 上装 Chromium 与 WebKit，跑浏览器套件和首播冒烟。
- `release.yml`：`v*` 标签推送到 GitHub 时运行，见第 2 步。
- 实时运行列表：`https://github.com/angelowang-gh/VideoVault/actions`。下面「门禁运行记录」是从中抄录的几次，带日期；要回答「上次在哪跑的」以那边为准，以这里为据。
- 新克隆要补上镜像远端：`git remote add github https://github.com/angelowang-gh/VideoVault.git`（连同步推通道：`~/.ssh/config` 的 443 重定向和 `url.insteadOf` 重写见「一次性准备」）。

**门禁运行记录**（截至 2027-01-02，取自 GitHub API；`ci` 共 28 次，`release` 共 3 次。只列值得知道的几次，作业级结论取自 `actions/runs/<运行 ID>/jobs`）：

| 工作流 | 运行 | 时间（UTC） | 提交 | 结论 |
|---|---|---|---|---|
| `ci` | [#28](https://github.com/angelowang-gh/VideoVault/actions/runs/53290324695) | 2027-01-02 11:22 | `1c2ea1c` | **绿**：`test (ubuntu-latest)`、`test (windows-latest)`、`alerts`、`e2e` 四个作业全过（总耗时 6 分 52 秒）。最近一次运行，也是全部 17 处 workflow action 升到 Node 24 主版本后的首次云端验证；`1c2ea1c` 是最近一个经云端验证的提交 |
| `ci` | [#27](https://github.com/angelowang-gh/VideoVault/actions/runs/53083788186) | 2027-01-01 03:42 | `21cb4f9` | **绿**：`test (ubuntu-latest)`、`test (windows-latest)`、`alerts`、`e2e` 四个作业全过 |
| `ci` | [#25](https://github.com/angelowang-gh/VideoVault/actions/runs/52977583543) → [#26](https://github.com/angelowang-gh/VideoVault/actions/runs/52977865936) | 2026-12-31 13:59 / 14:01 | `2494b76` → `1b498b8` | **红**：`e2e` 作业失败，其余三个过；两分钟后的 #26 绿 |
| `release` | [#3](https://github.com/angelowang-gh/VideoVault/actions/runs/50095192097) | 2026-12-17 15:58 | `9738dc6`（`v0.3.3`） | **绿**：`verify`、`windows-package`、`docker` 全过——v0.3.3 的 zip 与 `ghcr.io` 镜像出自这一次 |
| `release` | [#2](https://github.com/angelowang-gh/VideoVault/actions/runs/50094771400) | 2026-12-17 15:56 | `e6da4c4`（`v0.3.3`） | **红**：`verify` 失败，`windows-package` 与 `docker` 跳过 |
| `release` | [#1](https://github.com/angelowang-gh/VideoVault/actions/runs/49100325426) | 2026-12-13 10:49 | `201dff8`（`v0.3.3`） | **红**：`verify` 失败，后两个作业跳过——`release.yml` 的首次真实运行 |
| `ci` | [#1](https://github.com/angelowang-gh/VideoVault/actions/runs/49092438889) | 2026-12-13 09:24 | `f273701` | **红**——`ci.yml` 的首次真实运行 |

读这张表要知道的三件事：

- **只有推到 GitHub 的提交才有云端记录。** `git push origin` 只到 Gitee，不触发任何工作流；标签同理，`release.yml` 只在 `git push github v<版本>` 之后才会跑。「标签指向的提交被验证过」这句话，依据是这张表里有没有那一行，不是开发者的记忆。
- **`verify` 红了就没有包。** `windows-package` 与 `docker` 都依赖它。`v0.3.3` 的前两次 `release` 都停在 `verify`；同一个标签先后指向过三个提交，每次重推都重新触发了一遍。
- **这张表会过期，刷新的办法是现成的。** `curl https://api.github.com/repos/angelowang-gh/VideoVault/actions/runs?per_page=30` 返回 `run_number`、`head_sha`、`created_at`、`conclusion` 与 `html_url`，作业级结论在 `actions/runs/<运行 ID>/jobs`。改这张表之前先取一次，不要凭记忆写。

`alerts` 作业在上表两次 `ci`（#25、#27）里都在 `ubuntu-latest` 上真实跑过并通过——Linux 二进制、从 GitHub 下载、解包这几步都已走通。2026-12-06 在开发机上用同版本 promtool（Windows 构建）做的那次预演，不再是它唯一的验证。

Gitee Go 流水线（仓库根目录的 `.workflow/`）没有写，也不打算写：两份 workflow 已经齐备，把它们移植到另一套语法等于重写一遍门禁，而 Windows runner 与 Playwright 在 Gitee Go 上的可用性还要另验。
