#!/usr/bin/env node
// One-command local release for Windows. The GitHub workflow in
// .github/workflows/release.yml does the same three things on a tag push; this
// script exists because the canonical remote is Gitee, where that workflow
// cannot run.
//
//   release/VideoVault-v<version>-win-x64.zip
//   release/VideoVault-v<version>-win-x64.zip.sha256
//   release/RELEASE-NOTES-<version>.md
//
// Usage: npm run release:win   (run from a checkout of tag v<version>)
//
// The tag must already exist on HEAD: build-info.json records the commit the
// zip was built from, and a tag created afterwards — or never pushed — is how
// a finished package ends up describing a release that does not exist.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { hasEntries, releaseNotes, sectionBody } from './release-notes.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const releaseDir = path.join(root, 'release')
const packageDir = path.join(releaseDir, `VideoVault-${version}-win-x64`)
const zipPath = path.join(releaseDir, `VideoVault-v${version}-win-x64.zip`)
const notesPath = path.join(releaseDir, `RELEASE-NOTES-${version}.md`)

if (process.platform !== 'win32') {
  console.error('This release script bundles node.exe; run it on Windows.')
  process.exit(1)
}

// Version, CHANGELOG section, clean tree, tag and remote are proven before a
// single byte is built, so a release cannot be assembled from a version that
// is inconsistent anywhere it is written down. The packaged-build item is
// skipped here because this script is what produces that build. --require-tag
// is always on for a release: a build with no tag has nothing to be uploaded
// to. (node is invoked directly rather than via `npm run release:check --`:
// PowerShell 5.1 removes the `--`, npm then keeps the flags for itself and the
// script runs without them.)
run('node', ['scripts/check-release.mjs', '--skip-package', '--require-tag'])

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`)
  }
}

// The packager already builds, fingerprints dist/ and proves the packaged
// server loads; duplicating any of that here would let the two drift apart.
run('node', ['scripts/package-windows.mjs'])

// 7-Zip's zip writer beats the .NET one Compress-Archive wraps by ~4% on this
// tree (97.5 MB vs 103.9 MB) — that is the difference between a single Gitee
// attachment and three split volumes. 7zip-bin is a dev dependency exactly so
// the binary exists wherever `npm ci` has run, on this machine and on the
// release workflow's runner; without it the release still goes out through
// Compress-Archive, only larger. The package directory itself is the zip's
// top-level entry, the same layout Compress-Archive produced and the clean
// machine walkthrough documents: users unpack one folder and start from it.
// (And `a` into an existing zip appends to it — the old file must go first.)
const sevenZip = path.join(root, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe')
fs.rmSync(zipPath, { force: true })
if (fs.existsSync(sevenZip)) {
  const archive = spawnSync(sevenZip, ['a', '-tzip', '-mx=9', zipPath, path.basename(packageDir)], {
    cwd: releaseDir, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8',
  })
  if (archive.status !== 0) {
    throw new Error(`7za exited with ${archive.status}: ${archive.stderr}`)
  }
  // The zip is what users merge, hash-verify and unpack; a silently damaged
  // archive is the one defect a matching .sha256 cannot catch (it matches the
  // broken bytes), so the archive re-reads itself once here.
  const verify = spawnSync(sevenZip, ['t', zipPath], {
    cwd: root, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8',
  })
  if (verify.status !== 0) {
    throw new Error(`the compressed archive failed its own integrity test: ${verify.stderr}`)
  }
} else {
  // Compress-Archive ships with every supported Windows install, and
  // streaming a 200 MB tree through it beats holding the whole archive in
  // memory.
  const quote = (value) => value.replace(/'/g, "''")
  run('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Compress-Archive -LiteralPath '${quote(packageDir)}' -DestinationPath '${quote(zipPath)}' -Force`,
  ])
}

async function sha256(file) {
  const hash = crypto.createHash('sha256')
  await new Promise((resolve, reject) => {
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', resolve)
      .on('error', reject)
  })
  return hash.digest('hex')
}

const digest = await sha256(zipPath)
// LF, not CRLF: `sha256sum -c` on Git Bash/WSL/Linux treats a CR as part of
// the filename and fails the check ("no such file"). This sidecar is the one
// checksum a user may run on any host, so the bytes must be identical there.
fs.writeFileSync(`${zipPath}.sha256`, `${digest}  ${path.basename(zipPath)}\n`)

// Release notes are the version's CHANGELOG section, read through the same
// module the GitHub workflow publishes from. A missing section is a release
// mistake worth stopping for, not something to paper over with an empty file.
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')
const notes = releaseNotes(changelog, version)
if (!notes) {
  throw new Error(`CHANGELOG.md has no "## [${version}]" section with entries — retitle the Unreleased section first`)
}
fs.writeFileSync(notesPath, `# VideoVault ${version}\n\n${notes}\n`)

// Unreleased work is not in this build, so shipping it silently is how a
// release ends up missing what users were promised.
if (hasEntries(sectionBody(changelog, 'Unreleased'))) {
  console.warn('[release] warning: CHANGELOG.md still has Unreleased entries that are not in this build')
}

const sizeMb = (fs.statSync(zipPath).size / 1024 / 1024).toFixed(1)
console.log(`[release] ${path.relative(root, zipPath)} (${sizeMb} MB)`)
console.log(`[release] sha256 ${digest}`)
console.log(`[release] notes ${path.relative(root, notesPath)}`)

// Final proof against the finished artifact: build-info.json must carry this
// version and this commit, so the About panel, the startup log and the
// update check all compare the same number. The zip is already on disk, so
// a failure here means "do not upload it", not "nothing was produced".
run('node', ['scripts/check-release.mjs', '--require-tag'])
