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
// Usage: npm run release:win

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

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
// skipped here because this script is what produces that build.
run('node', ['scripts/check-release.mjs', '--skip-package'])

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

// Compress-Archive ships with every supported Windows install, and streaming a
// 200 MB tree through it beats holding the whole archive in memory.
fs.rmSync(zipPath, { force: true })
const quote = (value) => value.replace(/'/g, "''")
run('powershell', [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `Compress-Archive -LiteralPath '${quote(packageDir)}' -DestinationPath '${quote(zipPath)}' -Force`,
])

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
fs.writeFileSync(`${zipPath}.sha256`, `${digest}  ${path.basename(zipPath)}\r\n`)

// Release notes are the version's CHANGELOG section, the same text the GitHub
// workflow passes as body_path. A missing section is a release mistake worth
// stopping for, not something to paper over with an empty file.
const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8')

// Line-based on purpose: `## [x]` may be followed by a date and the body can
// contain `###` subsections, which a single regex with `$` anchors kept
// truncating to nothing.
function sectionBody(markdown, heading) {
  const lines = markdown.split('\n')
  const start = lines.findIndex((line) => line.startsWith(`## [${heading}]`))
  if (start === -1) return null
  const body = []
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('## ['); i += 1) {
    body.push(lines[i])
  }
  return body.join('\n').trim()
}

const notes = sectionBody(changelog, version)
if (!notes) {
  throw new Error(`CHANGELOG.md has no "## [${version}]" section — retitle the Unreleased section first`)
}
fs.writeFileSync(notesPath, `# VideoVault ${version}\n\n${notes}\n`)

// Unreleased work is not in this build, so shipping it silently is how a
// release ends up missing what users were promised.
const unreleased = sectionBody(changelog, 'Unreleased')
if (unreleased && /^[-*] /m.test(unreleased)) {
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
run('node', ['scripts/check-release.mjs'])
