#!/usr/bin/env node
// Release consistency check: the one place that proves the version a user
// will see is the same everywhere it is written down. Every item below has
// been wrong at least once in this repository's history, and each is cheap
// to verify here and expensive to discover from a user's bug report.
//
//   1. package.json and package-lock.json carry the same version
//   2. CHANGELOG.md has a "## [<version>]" section (so the release notes
//      are not empty) and it is not the Unreleased section
//   3. The working tree is clean: a package built from uncommitted changes
//      would ship code no tag describes
//   4. If tag v<version> already exists, it points at HEAD (a tag left on an
//      older commit while the version moved on is how "v0.3.2" ships 0.3.1).
//      With --require-tag a missing tag is a failure: release:win and the
//      release workflow always pass it, because the 0.3.2 package was built
//      exactly that way — package.json, CHANGELOG and build-info all said
//      0.3.2, no tag existed, and the check still printed "consistent"
//   5. The update check reads UPDATE_REPO, and every repository URL names
//      the right project on the right host. The project lives on Gitee as
//      angelowang/VideoVault (origin of the development checkout, where the
//      update check reads releases and the systemd unit points) and as a
//      mirror on GitHub under angelowang-gh, where ci.yml and release.yml
//      run. The owners differ on purpose — github.com/angelowang is someone
//      else's account — so no URL is checked against whichever remote
//      happens to be origin: each URL is paired with the declared name of
//      its own host.
//   6. When a packaged build is present, its build-info.json agrees with
//      package.json (the server refuses to start otherwise; this catches it
//      before the zip is handed to anyone)
//   7. The two compose files tag the image they build videovault:<version>.
//      `docker compose up -d` reuses an image whose tag already exists
//      locally, so a tag left behind keeps last version's code running after
//      the checkout moves on — both files said 0.2.0 for three releases
//
// Usage: node scripts/check-release.mjs [--allow-dirty] [--skip-package] [--require-tag]
// Exit code 0 = consistent, 1 = a mismatch was found.

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const allowDirty = process.argv.includes('--allow-dirty')
const skipPackage = process.argv.includes('--skip-package')
const requireTag = process.argv.includes('--require-tag')

const failures = []
const notes = []
const fail = (message) => failures.push(message)

// host/owner/repo, lower-cased, so that a web URL and a git remote can be
// compared: https://gitee.com/Owner/Repo, git@gitee.com:Owner/Repo.git and
// https://gitee.com/owner/repo/ all name the same repository.
function repositoryPath(url) {
  return url.trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^git@/, '')
    .replace(/^www\./, '')
    .replace(/^([^/:]+):/, '$1/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
}

// The owner/repo a URL or remote names, without the host and without .git.
// The gate runs on both hosts of one repository, so the host is not part of
// its identity here — and actions/checkout names the origin without a .git
// suffix, which an equality test on the raw URL used to require.
function ownerRepo(url) {
  return repositoryPath(url).split('/').slice(-2).join('/')
}

function git(args) {
  // Never through a shell: cmd.exe treats `^` as an escape, which turns the
  // `v0.3.2^{commit}` revision below into `v0.3.2{commit}` and makes every
  // tag lookup fail silently on the one platform this project releases on.
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false })
  if (result.error) throw result.error
  return { status: result.status, stdout: (result.stdout ?? '').trim() }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))
}

// 1. package.json and the lockfile agree.
const pkg = readJson('package.json')
const version = pkg.version
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`package.json version "${version}" is not a semver string`)
}
let lock
try {
  lock = readJson('package-lock.json')
} catch (err) {
  fail(`package-lock.json could not be read (${err.message})`)
}
if (lock) {
  const rootEntry = lock.packages?.['']
  if (lock.version !== version) fail(`package-lock.json version is ${lock.version}, package.json is ${version}`)
  if (rootEntry && rootEntry.version !== version) {
    fail(`package-lock.json root package version is ${rootEntry.version}, package.json is ${version}`)
  }
}

// 2. CHANGELOG has this version's section, and it has content.
const changelogPath = path.join(root, 'CHANGELOG.md')
let changelog = ''
try {
  changelog = fs.readFileSync(changelogPath, 'utf8')
} catch (err) {
  fail(`CHANGELOG.md could not be read (${err.message})`)
}
if (changelog) {
  // Line-based on purpose (same as release-windows.mjs): headings may carry a
  // date and bodies contain ### subsections.
  const lines = changelog.split('\n')
  const start = lines.findIndex(line => line.startsWith(`## [${version}]`))
  if (start === -1) {
    fail(`CHANGELOG.md has no "## [${version}]" section — retitle the Unreleased section first`)
  } else {
    const body = []
    for (let i = start + 1; i < lines.length && !lines[i].startsWith('## ['); i += 1) body.push(lines[i])
    if (!/^[-*] /m.test(body.join('\n'))) fail(`CHANGELOG.md section "## [${version}]" is empty`)
  }
  const unreleasedAt = lines.findIndex(line => line.startsWith('## [Unreleased]'))
  const versionAt = lines.findIndex(line => line.startsWith(`## [${version}]`))
  if (unreleasedAt !== -1 && versionAt !== -1 && unreleasedAt > versionAt) {
    fail('CHANGELOG.md lists [Unreleased] below the released version — the newest section must come first')
  }
}

// 3. A clean tree. The release notes and build-info record a commit; a dirty
// tree means the zip contains code that commit does not describe.
if (!allowDirty) {
  const status = git(['status', '--porcelain', '--untracked-files=no'])
  if (status.status !== 0) fail('git status failed — is this a git checkout?')
  else if (status.stdout !== '') fail(`working tree has uncommitted changes:\n${status.stdout}`)
}

// 4. An existing tag for this version points at HEAD — and under
// --require-tag it has to exist at all.
const tag = `v${version}`
const head = git(['rev-parse', 'HEAD'])
const tagged = git(['rev-parse', '-q', '--verify', `${tag}^{commit}`])
if (tagged.status === 0 && head.status === 0 && tagged.stdout !== head.stdout) {
  fail(`tag ${tag} points at ${tagged.stdout.slice(0, 12)} but HEAD is ${head.stdout.slice(0, 12)} — move the tag or bump the version`)
} else if (tagged.status === 0) {
  notes.push(`tag ${tag} → ${tagged.stdout.slice(0, 12)}`)
} else if (requireTag) {
  fail(`tag ${tag} does not exist — create it on ${head.status === 0 ? `HEAD (${head.stdout.slice(0, 12)})` : 'HEAD'} before building or publishing v${version}`)
} else {
  notes.push(`tag ${tag} does not exist yet (create it on the commit you push)`)
}

// 5. Every repository URL is paired with the declared name of its host. The
// project lives on Gitee as angelowang/VideoVault (origin of the development
// checkout, where the update check reads releases and the systemd unit
// points) and as a mirror on GitHub, where ci.yml and release.yml run and
// name the mirror as their origin. The owners differ on purpose —
// github.com/angelowang is someone else's account (registered 2012; this
// project's GitHub account is angelowang-gh) — so "same name on both hosts"
// is not an assumption the gate may make: a GitHub URL must be the declared
// mirror, a Gitee URL must be the repository the update check reads.
const MIRROR_REPOSITORY = 'angelowang-gh/videovault'
const updateSource = fs.readFileSync(path.join(root, 'server', 'core', 'update-check.ts'), 'utf8')
// `UPDATE_REPO = 'owner/repo'`
const repoMatch = updateSource.match(/UPDATE_REPO\s*=\s*['"]([^'"/]+)\/([^'"/]+)['"]/)
if (!repoMatch) {
  fail('server/core/update-check.ts: could not find UPDATE_REPO — the update check would not know which releases to read')
} else {
  const mainRepository = `${repoMatch[1]}/${repoMatch[2]}`.toLowerCase()

  const checkDeclaredRepository = (role, url) => {
    const [host, ...segments] = repositoryPath(url).split('/')
    const ownerRepoPart = segments.slice(-2).join('/')
    if (host === 'gitee.com') {
      if (ownerRepoPart !== mainRepository) {
        fail(`${role} is ${url} but the update check reads ${mainRepository} on Gitee`)
        return false
      }
      return true
    }
    if (host === 'github.com') {
      if (ownerRepoPart !== MIRROR_REPOSITORY) {
        fail(`${role} is ${url} but the declared GitHub mirror is ${MIRROR_REPOSITORY} — github.com/angelowang is a different account`)
        return false
      }
      return true
    }
    fail(`${role} is ${url} — neither the Gitee repository (${mainRepository}) nor the GitHub mirror (${MIRROR_REPOSITORY})`)
    return false
  }

  const origin = git(['remote', 'get-url', 'origin'])
  if (origin.status !== 0) {
    notes.push(`no origin remote; could not confirm it is ${mainRepository} (Gitee) or ${MIRROR_REPOSITORY} (GitHub)`)
  } else if (checkDeclaredRepository('origin', origin.stdout)) {
    notes.push(`origin is ${ownerRepo(origin.stdout)} on ${repositoryPath(origin.stdout).split('/')[0]}`)
  }

  // The mirror remote lives in the development checkout only: on a runner,
  // actions/checkout sets origin to the mirror itself, and there is no
  // separate `github` remote to check.
  const mirror = git(['remote', 'get-url', 'github'])
  if (mirror.status === 0) checkDeclaredRepository('the github remote', mirror.stdout)

  // The unit's Documentation= URL — a Gitee URL, wherever the gate runs:
  // the unit ships to users, and users follow it to the repository, not to
  // a mirror.
  const unitPath = path.join(root, 'deploy', 'videovault.service')
  let unit = ''
  try {
    unit = fs.readFileSync(unitPath, 'utf8')
  } catch (err) {
    fail(`deploy/videovault.service could not be read (${err.message})`)
  }
  if (unit) {
    const documentation = unit.match(/^Documentation=(\S+)/m)?.[1]
    if (!documentation) {
      fail('deploy/videovault.service has no Documentation= URL')
    } else if (checkDeclaredRepository("the systemd unit's Documentation=", documentation)) {
      notes.push(`the systemd unit documents ${mainRepository} on Gitee`)
    }
  }
}

// 6. A packaged build in release/ agrees with package.json on the version.
// The packager names it release/VideoVault-<version>-win-x64.
if (!skipPackage) {
  const packageDir = path.join(root, 'release', `VideoVault-${version}-win-x64`)
  const manifestPath = path.join(packageDir, 'build-info.json')
  if (!fs.existsSync(manifestPath)) {
    notes.push(`no packaged build at ${path.relative(root, packageDir)} yet`)
  } else {
    let manifest
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    } catch (err) {
      fail(`${path.relative(root, manifestPath)} is not valid JSON (${err.message})`)
    }
    if (manifest) {
      if (manifest.version !== version) {
        fail(`${path.relative(root, manifestPath)} records version ${manifest.version}, package.json is ${version}`)
      }
      if (typeof manifest.commit === 'string' && head.status === 0 && manifest.commit !== head.stdout) {
        fail(`${path.relative(root, manifestPath)} was built from ${manifest.commit.slice(0, 12)} but HEAD is ${head.stdout.slice(0, 12)} — rebuild the package`)
      }
      if (!failures.some(message => message.includes('build-info.json'))) {
        notes.push(`packaged build ${manifest.version} from ${String(manifest.commit).slice(0, 12)}`)
      }
    }
  }
}

// 7. The compose files tag the image they build at this version. The line is
// `image: ${VIDEOVAULT_IMAGE:-videovault:<version>}`: the default is what
// docker compose builds and reuses, and it has to move with the version.
const COMPOSE_IMAGE_LINE = /^[ \t]*image:[ \t]*\$\{VIDEOVAULT_IMAGE:-videovault:([^}]+)\}[ \t]*\r?$/m
for (const file of ['docker-compose.yml', 'deploy/compose.remote.yml']) {
  let compose = ''
  try {
    compose = fs.readFileSync(path.join(root, file), 'utf8')
  } catch (err) {
    fail(`${file} could not be read (${err.message})`)
    continue
  }
  const tag = compose.match(COMPOSE_IMAGE_LINE)?.[1]
  if (!tag) {
    fail(`${file}: no "image: \${VIDEOVAULT_IMAGE:-videovault:${version}}" line — the image tag no longer carries the version`)
  } else if (tag !== version) {
    fail(`${file} tags the image videovault:${tag}, package.json is ${version} — bump the tag (docker compose reuses an image whose tag already exists)`)
  }
}

for (const note of notes) console.log(`[release-check] ${note}`)
if (failures.length > 0) {
  for (const message of failures) console.error(`[release-check] ${message}`)
  console.error(`[release-check] ${failures.length} problem(s) for v${version}`)
  process.exit(1)
}
console.log(`[release-check] v${version} is consistent`)
