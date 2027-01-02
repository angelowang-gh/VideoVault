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
//   8. The production dependency tree has no known advisories. A release may
//      not ship with a critical proxy-addr (the IP trust boundary itself) or
//      a remotely reachable body-parser DoS. Dev-only advisories do not ship.
//      --skip-audit is for offline runs and this gate's own unit tests, which
//      use a tiny lockfile and must never make a network call.
//   9. When both remotes (origin on Gitee and github on the mirror) are
//      configured, both remotes' master branches point at HEAD. Releases used
//      to drift when commits landed on Gitee while the GitHub mirror stayed on
//      an older commit (or vice versa), leaving CI and tags out of step with
//      the primary repository. --skip-remotes is for offline runs and unit
//      tests that must not touch a remote; single-remote checkouts (such as
//      actions/checkout on a GitHub runner) have no second remote to compare
//      and skip with a note.
//
// Usage: node scripts/check-release.mjs [--allow-dirty] [--skip-package] [--require-tag] [--skip-audit] [--skip-remotes] [--preflight]
// Exit code 0 = consistent, 1 = a mismatch was found.
//
// --preflight runs only what must hold at every commit — items 1, 5 and 7 —
// and is what `npm run test:all` runs. Between releases the other items are
// red by design: the tree is dirty while there is work in progress, the
// version's CHANGELOG section and its tag do not exist yet, no package has
// been built, and the audit needs the network. The release paths (release.yml,
// release-windows.mjs and the release checklist) run the whole gate.

import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const allowDirty = process.argv.includes('--allow-dirty')
const skipPackage = process.argv.includes('--skip-package')
const requireTag = process.argv.includes('--require-tag')
const skipAudit = process.argv.includes('--skip-audit')
const skipRemotes = process.argv.includes('--skip-remotes')
const preflight = process.argv.includes('--preflight')

// npm's advisory database is only served by the public registry. Developer
// machines may point npm at a mirror that proxies tarballs but does not
// implement /-/npm/v1/security/*, so the audit asks npmjs.org explicitly.
const AUDIT_REGISTRY = 'https://registry.npmjs.org'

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

function git(args, options = {}) {
  // Never through a shell: cmd.exe treats `^` as an escape, which turns the
  // `v0.3.2^{commit}` revision below into `v0.3.2{commit}` and makes every
  // tag lookup fail silently on the one platform this project releases on.
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false, ...options })
  if (result.error) {
    if (options.timeout && result.error.code === 'ETIMEDOUT') {
      return { status: 1, stdout: '', stderr: `timed out after ${Math.round(options.timeout / 1000)}s` }
    }
    throw result.error
  }
  return { status: result.status, stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() }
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
if (!preflight) {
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
}

// 3. A clean tree. The release notes and build-info record a commit; a dirty
// tree means the zip contains code that commit does not describe.
if (!preflight && !allowDirty) {
  const status = git(['status', '--porcelain', '--untracked-files=no'])
  if (status.status !== 0) fail('git status failed — is this a git checkout?')
  else if (status.stdout !== '') fail(`working tree has uncommitted changes:\n${status.stdout}`)
}

// 4. An existing tag for this version points at HEAD — and under
// --require-tag it has to exist at all.
const tag = `v${version}`
const head = git(['rev-parse', 'HEAD'])
if (!preflight) {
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
if (!preflight && !skipPackage) {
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
  let compose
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

// 8. No known advisories in what actually ships. The fix for a production
// advisory is a lockfile change, so this belongs in the same gate as the
// version/remote/tag checks: "we released with a critical CVE" used to be
// something only `npm audit` noticed, after the zip was already uploaded.
// Fail closed: an audit that cannot reach the registry is not a clean audit.
if (!preflight && !skipAudit) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const audit = spawnSync(npm, ['audit', '--omit=dev', '--json', '--registry', AUDIT_REGISTRY], {
    cwd: root, encoding: 'utf8', shell: process.platform === 'win32',
  })
  let report
  try {
    const output = audit.stdout ?? ''
    // npm may put warnings on stdout ahead of the JSON document; only the
    // outermost {...} block is the report.
    const start = output.indexOf('{')
    report = JSON.parse(start === -1 ? output : output.slice(start, output.lastIndexOf('}') + 1))
  } catch {
    const reason = audit.error?.message ?? String(audit.stderr ?? '').trim()
    fail(`npm audit --omit=dev could not run (${reason || 'exit ' + audit.status})`)
  }
  if (report) {
    if (report.error) {
      fail(`npm audit --omit=dev could not reach ${AUDIT_REGISTRY} (${report.error.summary || report.error.detail || report.error.code || 'unknown error'})`)
    } else {
      const counts = report.metadata?.vulnerabilities ?? {}
      const total = counts.total ?? 0
      if (total > 0) {
        const names = Object.keys(report.vulnerabilities ?? {}).join(', ')
        fail(`npm audit --omit=dev reports ${total} production advisor${total === 1 ? 'y' : 'ies'}`
          + ` (${counts.critical ?? 0} critical, ${counts.high ?? 0} high, ${counts.moderate ?? 0} moderate)`
          + `${names ? `: ${names}` : ''} — run npm audit fix --omit=dev`)
      } else {
        notes.push('production dependencies have 0 known advisories')
      }
    }
  }
}

// 9. Both remotes' master branches point at HEAD. The development checkout
// carries two remotes (origin on Gitee and the github mirror), and letting
// them drift means CI and release tags can lag behind the primary branch.
// Single-remote checkouts (such as actions/checkout on a GitHub runner, where
// there is no separate `github` remote) have no second remote to compare and
// record a note instead. Fail closed when a configured remote cannot be
// reached, matching the audit rule above.
if (!preflight && !skipRemotes) {
  const originUrl = git(['remote', 'get-url', 'origin'])
  const mirrorUrl = git(['remote', 'get-url', 'github'])
  if (originUrl.status !== 0 || mirrorUrl.status !== 0) {
    notes.push('single-remote checkout; skipping cross-remote master sync check')
  } else if (head.status !== 0) {
    fail('could not resolve HEAD to compare against origin/master and github/master')
  } else {
    const headSha = head.stdout
    const synced = []
    let remoteFailed = false
    for (const [name, url] of [['origin', originUrl.stdout], ['github', mirrorUrl.stdout]]) {
      const listed = git(['ls-remote', '--heads', name, 'master'], { timeout: 30_000 })
      if (listed.status !== 0) {
        const reason = listed.stderr || `exit ${listed.status}`
        fail(`could not reach ${name} (${url}) to verify master is synced (${reason}) — pass --skip-remotes when offline`)
        remoteFailed = true
        continue
      }
      const match = listed.stdout.match(/^([0-9a-f]{40})\s+refs\/heads\/master$/m)
      if (!match) {
        fail(`${name} (${url}) has no refs/heads/master — push master before releasing`)
        remoteFailed = true
        continue
      }
      if (match[1] !== headSha) {
        fail(`${name}/master is at ${match[1].slice(0, 12)} but HEAD is ${headSha.slice(0, 12)} — push master so both remotes point at the same commit`)
        remoteFailed = true
        continue
      }
      synced.push(`${name}/master`)
    }
    if (!remoteFailed && synced.length === 2) {
      notes.push(`origin/master and github/master both point at HEAD (${headSha.slice(0, 12)})`)
    }
  }
}

for (const note of notes) console.log(`[release-check] ${note}`)
if (failures.length > 0) {
  for (const message of failures) console.error(`[release-check] ${message}`)
  console.error(`[release-check] ${failures.length} problem(s) for v${version}`)
  process.exit(1)
}
console.log(`[release-check] v${version} ${preflight
  ? 'passes the preflight: lockfile, repository URLs and compose image tags agree'
  : 'is consistent'}`)
