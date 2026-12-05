# 发版清单（Gitee 手动发版）

本仓库唯一的远端是 Gitee（`origin` → `angelowang/VideoVault`），`.github/workflows/` 下的 `ci.yml` 与 `release.yml` 只在 GitHub 上运行，当前处于休眠状态。发版全部在本机手动完成，按下面五步走。把发版时要知道、但代码里看不出来的事实写在前面：

- **应用内「检查更新」读的是 Gitee 的 Release，不是 git 标签。** `server/core/update-check.ts` 请求 `GET /api/v5/repos/angelowang/VideoVault/releases/latest`，只推标签不建 Release，这个接口就返回 404，About 面板里看到的是「无法检查」而不是「已是最新」。截至 2026-12-01，Gitee 上 v0.2.0 / v0.3.0 / v0.3.1 都只有标签、没有任何 Release——v0.3.2 的 Release 建好后，这条链路才第一次接通。
- **Gitee 社区版附件单文件上限 100MB，单仓库附件总容量 1GB**（[Gitee 产品配额说明](https://help.gitee.com/questions/Gitee产品配额说明)）。v0.3.2 的 zip 压缩后 208.6 MiB，无法整包上传，见第 3 步的分卷做法。

## 第 0 步：前置条件

- 版本准备提交已经完成：`package.json` 与 `package-lock.json` 的 `version` 一致，`CHANGELOG.md` 顶部有 `## [<版本>] - <日期>` 小节且条目齐全，`[Unreleased]` 里没有本次要发的内容。
- 两份 compose 文件（`docker-compose.yml`、`deploy/compose.remote.yml`）里 `image:` 的默认标签是 `videovault:<版本>`。标签随版本走，门禁会拒绝落后于 `package.json` 的标签——`docker compose up -d` 会复用本地已存在的同名镜像，标签不变的话，升级了代码也还在跑旧版。
- 工作树干净（`git status` 无已跟踪文件的改动）。
- 在版本准备提交上跑完完整门禁 `npm run test:all`（typecheck、lint、三组测试含覆盖率门槛、构建、浏览器 E2E、首播冒烟）。仓库当前没有在跑的 CI，`release:win` 本身也不跑任何测试，这一步是「标签指向的提交被验证过」的唯一依据。跑的期间不要在同一台机器上并行别的重活（另一次构建、正式库上的查重或元数据补全）：E2E 驱动真实服务端，机器被占满时服务端连接会被重置，回收站用例会以与自身无关的 `ECONNRESET` 失败。
- 在 master 上快速自检（不要求标签，也不检查包）：`node scripts/check-release.mjs --skip-package`。

## 第 1 步：打标签并推送

在版本准备提交上打**附注标签**（历次版本的惯例，消息格式为 `VideoVault <版本>`）：

```powershell
git tag -a v<版本> -m "VideoVault <版本>"
git push origin v<版本>
```

核对远端标签指向的提交就是本地这个：

```powershell
git ls-remote --tags origin v<版本>
git rev-parse "v<版本>^{commit}"     # 两行里的 commit 必须相同
```

标签必须在构建之前存在：`release:win` 现在带着 `--require-tag` 运行，没有标签会直接拒绝；`build-info.json` 记录的提交也要有标签可对应，否则包打好了却没有可上传的发行版。

## 第 2 步：从标签检出构建，产出 zip 与 sha256

HEAD 必须就是标签指向的提交。master 通常已经往前走了，所以单独检出一个工作树，不动主检出：

```powershell
git worktree add ..\VideoVault-release v<版本>
cd ..\VideoVault-release
npm ci
npm run release:win
cd ..
git worktree remove --force ..\VideoVault-release
```

`npm ci` 要在这个工作树里真正装一遍，**不要用目录联接或符号链接把主检出的 `node_modules` 接过来**——至少 v0.3.2 不能：它的打包脚本（标签指向的提交）用 `fs.cpSync(node_modules, …, { recursive: true })` 复制依赖，遇到联接不会复制目录树，而是在包里重建一个链接。没有创建符号链接权限的机器上直接以 `EPERM` 崩溃；有权限的机器上包里的 `node_modules` 会指向主检出，紧随其后的 `npm prune --omit=dev` 便把开发环境的 devDependencies 一并删掉。master 上的打包脚本已改为 `dereference: true`（复制联接指向的实体目录树），从包含该改动的提交构建时，才可以放心用联接省掉 `npm ci`。

`release:win` 依次做：`check-release --skip-package --require-tag`（版本、CHANGELOG 小节、干净树、标签、远端、systemd 单元的仓库地址、两份 compose 文件的镜像标签）→ 构建 + 打包 → `Compress-Archive` → 写 sha256 → 写发布说明 → 完整的 `check-release`（含包内 `build-info.json` 的版本与 commit）。产物在 `release\`：

- `VideoVault-v<版本>-win-x64.zip`
- `VideoVault-v<版本>-win-x64.zip.sha256`
- `RELEASE-NOTES-<版本>.md`（内容取自 `CHANGELOG.md` 的该版本小节）

两点提醒：

- 脚本把**运行它的那个 `node.exe`**（`process.execPath`）原样打进包里，包的运行时因此取决于构建时 PATH 上是哪个 Node。本机留存的记录：v0.1.0、v0.2.0 的包内置 v25.2.1，v0.3.2 的包内置 v22.23.2。构建前先看一眼 `node --version`，并把内置版本写进发版说明；要和某个版本保持一致，就在同一个 Node 下构建。
- 不要在 master 上构建后再把标签打到别的提交上——`build-info.json` 记的是构建时的 HEAD，两边对不上时第 4 步之外的任何机器都无法证明这个包对应哪个提交。

**v0.3.2 这一次可以不重新构建。** 2026-11-29 16:08 那次 `release:win` 就是在版本准备提交 `9e5f642` 上、工作树干净的情况下跑的，随后才提交了 `4793cb5`；zip 内的 `build-info.json` 记录的 commit 是 `9e5f6423…`，29 个 dist 文件的指纹与包内文件逐一吻合，`.sha256` 与 zip 实际摘要一致。标签 `v0.3.2` 已打在 `9e5f642` 上，现有产物就是该标签的产物。要重新打包（例如想内置新版 Node）时，按上面的步骤从标签检出构建。

## 第 3 步：在 Gitee 创建 Release，上传分卷，粘贴版本说明

仓库页 →「发行版」→「创建发行版」：

1. **标签**：选择**已存在的 `v<版本>`**。不要手输一个不存在的名字——Gitee 会在默认分支的最新提交上新建标签，那样标签指向的就不是 zip 的构建提交。
2. **标题**：`VideoVault <版本>`。
3. **正文**：粘贴 `release\RELEASE-NOTES-<版本>.md` 的内容（或 `node scripts/release-notes.mjs <版本>` 的输出）。**不要贴整个 `CHANGELOG.md`**——那会把 `[Unreleased]` 和全部历史版本当成这个版本的"新特性"。
4. **不要勾选「预发布」**：更新检查取的是 `releases/latest`，预发布可能不在其中。
5. **附件**：上传分卷、每个分卷的 `.sha256`，以及整包的 `.sha256`。

### 分卷（zip 超过 100MB 时）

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

输出的摘要应与整包的 `.sha256` 一致。单仓库附件总容量 1GB：v0.3.2 三个分卷约 209MB，大约容纳四个版本的产物，建新 Release 前把旧版本的附件清掉。

替代做法：把 zip 放在别处（网盘、GitHub Release 等），把下载链接写进 Gitee Release 的正文——更新检查跳转到的就是这个页面。两种做法不冲突，分卷保证国内网络下也能从 Gitee 直接取到。

配套的长期减重项（不改也能发）：`onnxruntime-node` 在包里占 288MB，其中 155MB 是 darwin / linux 的二进制，Windows 包永远不会加载（加载器按 `process.platform` 取路径）；`node_modules/.vite` 是开发缓存，14MB；`src/lib/store/index.test.tsx` 漏进了包。清掉之后压缩包预计从约 209MB 降到 140MB 左右，仍超过 100MB，所以分卷或外链暂时省不掉。

## 第 4 步：另一台机器验证「检查更新」

先看接口，这是应用实际读取的数据源：

```powershell
curl.exe -s https://gitee.com/api/v5/repos/angelowang/VideoVault/releases/latest
```

期望：`"tag_name":"v<版本>"`，且 `html_url` 指向新 Release 页面（此前这里是 404）。然后在还装着上一版本的机器上：设置 → About → 检查更新，应提示新版本并可跳转到下载页。接口返回正确而应用仍提示无法检查时，看 `VIDEOVAULT_UPDATE_CHECK` 是否被设成了 `0`。

## 第 5 步：干净机器走查

在没有开发环境的 Windows 机器上：下载分卷 → 合并 → `certutil` 核对 sha256 → 解压 → 双击 `Start VideoVault.vbs` → About 显示新版本号 → 添加一个含样片的文件夹 → 删除一个视频 → Trash 标签出现 → 点还原 → 视频回到库里。

回收站往返必须在这台机器上做一次：v0.3.2 修的就是这条路径上依赖权限的故障，本机开发环境能过不代表用户机器能过。

## 发布之后

- 回到 master（`git checkout master`），新工作写进 `CHANGELOG.md` 的 `[Unreleased]`。
- master 上的 `npm run release:check` 此后会（正确地）失败：`tag v<版本> points at … but HEAD is …`。这是在提醒该升版本号了——下次发版前把 `package.json`、`package-lock.json` 改到新版本，两份 compose 文件的镜像标签跟上，并整理 CHANGELOG 小节。

## 可选：镜像到 GitHub / Gitee Go

`release.yml` 在标签推送时构建同一个 zip 并发布到 GitHub Releases，`ci.yml` 在每次推送 master 时跑完整测试套件。要让它们跑起来，需要一个 GitHub 远端：

```powershell
git remote add github <GitHub 仓库地址>
git push github master --tags
```

`release.yml` 现在只把该标签对应的 CHANGELOG 小节作为发布正文，并用 `node scripts/check-release.mjs --skip-package --require-tag` 直接调用门禁。GitHub 的 Release 附件没有 100MB 的限制，可以作为整包的外链来源。

Gitee Go 流水线（仓库根目录的 `.workflow/`）尚未编写：它的语法与 GitHub Actions 不同，需要能在 Gitee 上实际触发验证后再加入，避免写一条永远不跑的流水线。
