'use strict'
// Exercises scripts/check-release.mjs against a throwaway copy of the
// repository shape, one failure per branch, so the gate is proven to fire
// and not merely to print. Each case builds a temp dir with the few files the
// script reads, plus a git repo where it needs one.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { after, test } = require('node:test')

const projectRoot = path.resolve(__dirname, '..')
const script = path.join(projectRoot, 'scripts', 'check-release.mjs')

function git(cwd, args) {
  // shell: false — cmd.exe would double every spawn AND (per the comment in
  // check-release.mjs) eat ^ characters in revisions. The runner's git.exe
  // is on PATH, so a direct spawn is both faster and safer.
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', shell: false })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout.trim()
}

// The scaffold builds this throwaway repository exactly once per process and
// every test copies it, so 40 cases share one set of git subprocesses instead
// of spawning ~240 (init/config/remote/add/commit per test, doubled by
// shell: true) — the whole-file timeout came from that overhead alone.
//
// It is also the one directory no single test owns, so it gets its own
// cleanup, in three layers: `after` for the normal run, an exit hook for the
// paths that never reach it (a failure before the first hook, process.exit,
// Ctrl-C), and a sweep at startup for what nothing can clean up after — a
// killed or crashed runner leaves its template behind for good, and 25 of them
// had piled up in %TEMP% before this existed.
const TEMPLATE_PREFIX = 'videovault-release-check-template-'
const templateDir = path.join(os.tmpdir(), `${TEMPLATE_PREFIX}${process.pid}`)
let templateReady = false

function removeTemplate(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    // Best effort: a locked file in a throwaway directory must not fail a run
    // over it. The startup sweep gets it next time.
  }
}

// A pid answers `kill(pid, 0)` as long as its process exists, but the answer
// is only conclusive one way: ESRCH means it is gone. Anything else may be a
// live process or not — on Windows a process that has already exited still
// answers EPERM while some parent holds a handle to it — so the age limit
// below is what settles those.
function pidAlive(pid) {
  if (!(pid > 0)) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

// A template older than this is abandoned whatever its pid says: a run that is
// still going has had its template for seconds, while an inconclusive pid (a
// referenced dead process, or a number since reused by something unrelated)
// can stay inconclusive indefinitely.
const MAX_TEMPLATE_AGE_MS = 60 * 60 * 1000

function sweepAbandonedTemplates({ isAlive = pidAlive, keep = process.pid, tmp = os.tmpdir(), now = Date.now() } = {}) {
  const swept = []
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith(TEMPLATE_PREFIX)) continue
    const pid = Number(name.slice(TEMPLATE_PREFIX.length))
    if (!Number.isInteger(pid) || pid === keep) continue
    const dir = path.join(tmp, name)
    let ageMs
    try {
      ageMs = now - fs.statSync(dir).mtimeMs
    } catch {
      continue // gone by the time we looked
    }
    if (ageMs <= MAX_TEMPLATE_AGE_MS && isAlive(pid)) continue
    removeTemplate(dir)
    swept.push(name)
  }
  return swept
}
sweepAbandonedTemplates()

after(() => removeTemplate(templateDir))
process.on('exit', () => removeTemplate(templateDir))
// Installing a listener replaces the signal's default action, so the handler
// cleans up and exits with the conventional code instead of relying on the
// default (which process.kill cannot re-raise portably on Windows).
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => { removeTemplate(templateDir); process.exit(code) })
}
function buildTemplateRepo() {
  fs.rmSync(templateDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  fs.mkdirSync(path.join(templateDir, 'server', 'core'), { recursive: true })
  fs.mkdirSync(path.join(templateDir, 'deploy'), { recursive: true })
  const write = (rel, text) => {
    fs.writeFileSync(path.join(templateDir, rel), text)
  }
  const pkg = { name: 'video-manager', version: '0.3.2' }
  write('package.json', JSON.stringify(pkg))
  write('package-lock.json', JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  write('CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n## [0.3.2] - 2026-11-29\n\n### Fixed\n\n- Something.\n\n## [0.3.1] - 2026-11-26\n\n### Fixed\n\n- Older.\n')
  write('server/core/update-check.ts', "export const UPDATE_REPO = 'angelowang/VideoVault'\n")
  for (const file of ['docker-compose.yml', 'deploy/compose.remote.yml']) {
    write(file, 'services:\n  videovault:\n    build:\n      context: .\n    image: ${VIDEOVAULT_IMAGE:-videovault:0.3.2}\n')
  }
  write('deploy/videovault.service', '[Unit]\nDescription=VideoVault local video library\nDocumentation=https://gitee.com/angelowang/VideoVault\n')
  git(templateDir, ['init', '-q'])
  git(templateDir, ['config', 'user.email', 't@t'])
  git(templateDir, ['config', 'user.name', 't'])
  git(templateDir, ['remote', 'add', 'origin', 'https://gitee.com/angelowang/VideoVault.git'])
  git(templateDir, ['add', '-A'])
  git(templateDir, ['commit', '-q', '-m', 'init'])
}

function scaffold(t) {
  if (!templateReady) { buildTemplateRepo(); templateReady = true }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-release-check-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  // Copy the template repo (worktree + .git with identity and remote already
  // configured and committed) — zero git subprocesses per test.
  fs.cpSync(templateDir, root, { recursive: true })
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  const pkg = { name: 'video-manager', version: '0.3.2' }
  return { root, write, pkg }
}

// The script resolves its root from its own location; a test needs it to
// look at the temp dir instead. Rather than threading an env override into
// the production script, run a copy of it placed inside the temp dir.
function installScriptCopy(root) {
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(script, path.join(root, 'scripts', 'check-release.mjs'))
  return path.join(root, 'scripts', 'check-release.mjs')
}

function runIn(root, ...flags) {
  const local = installScriptCopy(root)
  // The audit and remote-sync checks both touch the network; every case here
  // is about another branch of the gate. Those two branches have their own
  // offline harnesses below (a stand-in npm on PATH and local bare repos via
  // url.<base>.insteadOf).
  const r = spawnSync(process.execPath, [local, '--skip-audit', '--skip-remotes', ...flags], { cwd: root, encoding: 'utf8' })
  return { status: r.status, out: r.stdout + r.stderr }
}

function runRaw(root, ...flags) {
  const local = installScriptCopy(root)
  const r = spawnSync(process.execPath, [local, ...flags], { cwd: root, encoding: 'utf8' })
  return { status: r.status, out: r.stdout + r.stderr }
}

// Put a stand-in `npm` ahead of the real one so the audit branch is exercised
// without depending on the registry or the machine's actual dependency tree.
function auditShim(t, report, exitCode = 0) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-audit-shim-'))
  t.after(() => fs.rmSync(bin, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const runner = path.join(bin, 'audit.mjs')
  fs.writeFileSync(runner, `process.stdout.write(${JSON.stringify(JSON.stringify(report))})\nprocess.exit(${exitCode})\n`)
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'npm.cmd'), `@echo off\r\nnode "${runner}" %*\r\n`)
  } else {
    fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec node "${runner}" "$@"\n`)
    fs.chmodSync(path.join(bin, 'npm'), 0o755)
  }
  return bin
}

function runAudit(root, bin, ...flags) {
  const local = installScriptCopy(root)
  const r = spawnSync(process.execPath, [local, '--skip-remotes', ...flags], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  })
  return { status: r.status, out: r.stdout + r.stderr }
}

test('a consistent checkout passes', t => {
  const { root } = scaffold(t)
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /v0\.3\.2 is consistent/)
})

// --- The preflight: what must hold at every commit ---
// `npm run test:all` runs the gate with --preflight. Between releases the
// whole gate is red by design — the tree is dirty while there is work, the
// version's CHANGELOG section and its tag do not exist yet — so only the
// three items that hold at every commit can run on every test run.

test('the preflight passes where the whole gate is red by design: between releases', t => {
  // Work in progress on a tracked file, the version's section not written
  // yet, no tag, no package.
  const { root, write } = scaffold(t)
  write('CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n- Not yet.\n')
  const whole = runIn(root, '--skip-package')
  assert.equal(whole.status, 1)
  assert.match(whole.out, /has no "## \[0\.3\.2\]" section/)
  assert.match(whole.out, /working tree has uncommitted changes/)

  const r = runIn(root, '--preflight')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /v0\.3\.2 passes the preflight/)
  // Nothing about the release state is even reported.
  assert.doesNotMatch(r.out, /tag v0\.3\.2/)
  assert.doesNotMatch(r.out, /packaged build/)
})

test('the preflight still fails on what must hold at every commit', t => {
  const cases = [
    ['the lockfile version', 'package-lock.json',
      JSON.stringify({ version: '0.3.1', lockfileVersion: 3, packages: { '': { version: '0.3.2' } } }),
      /package-lock\.json version is 0\.3\.1/],
    ['the repository the update check reads', 'server/core/update-check.ts',
      "export const UPDATE_REPO = 'someoneelse/VideoVault'\n",
      /origin is https:\/\/gitee\.com\/angelowang\/VideoVault\.git but the update check reads someoneelse\/videovault/],
    ['a compose image tag', 'docker-compose.yml',
      'services:\n  videovault:\n    image: ${VIDEOVAULT_IMAGE:-videovault:0.2.0}\n',
      /docker-compose\.yml tags the image videovault:0\.2\.0/],
  ]
  for (const [what, file, text, expected] of cases) {
    const { root, write } = scaffold(t)
    write(file, text)
    const r = runIn(root, '--preflight')
    assert.equal(r.status, 1, `${what}: ${r.out}`)
    assert.match(r.out, expected, what)
  }
})

test('the preflight does not consult the audit', t => {
  // A stand-in npm whose audit "cannot reach the registry": the whole gate
  // fails closed on that; the preflight must not even ask, so that the local
  // gate never depends on the network.
  const { root } = scaffold(t)
  const bin = auditShim(t, { error: { summary: 'ENOTFOUND registry.npmjs.org' } })
  const whole = runAudit(root, bin)
  assert.equal(whole.status, 1)
  assert.match(whole.out, /could not reach/)
  const r = runAudit(root, bin, '--preflight')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /passes the preflight/)
})

test('the full local gate runs the preflight', () => {
  // Wiring, pinned: a gate nobody calls is the orphan the review rounds kept
  // finding, and `test:all` is the one chain a developer runs before pushing.
  const { scripts } = require(path.join(projectRoot, 'package.json'))
  assert.match(scripts['test:all'], /npm run release:check -- --preflight/)
})

test('the lockfile version must match package.json', t => {
  const { root, write } = scaffold(t)
  write('package-lock.json', JSON.stringify({ version: '0.3.1', lockfileVersion: 3, packages: { '': { version: '0.3.2' } } }))
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /package-lock\.json version is 0\.3\.1/)
})

test('the lockfile root package version must match too', t => {
  const { root, write } = scaffold(t)
  write('package-lock.json', JSON.stringify({ version: '0.3.2', lockfileVersion: 3, packages: { '': { version: '0.3.0' } } }))
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /root package version is 0\.3\.0/)
})

test('a missing CHANGELOG section for the version fails', t => {
  const { root, write } = scaffold(t)
  write('CHANGELOG.md', '# Changelog\n\n## [Unreleased]\n\n- Not yet.\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /has no "## \[0\.3\.2\]" section/)
})

test('an empty CHANGELOG section for the version fails', t => {
  const { root, write } = scaffold(t)
  write('CHANGELOG.md', '# Changelog\n\n## [0.3.2] - 2026-11-29\n\n## [0.3.1]\n\n- Older.\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /section "## \[0\.3\.2\]" is empty/)
})

test('an Unreleased section placed below the release fails', t => {
  const { root, write } = scaffold(t)
  write('CHANGELOG.md', '# Changelog\n\n## [0.3.2] - 2026-11-29\n\n- Something.\n\n## [Unreleased]\n\n- Later.\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /\[Unreleased\] below the released version/)
})

test('a dirty tree fails unless --allow-dirty is given', t => {
  const { root, write } = scaffold(t)
  // A change to a tracked file. (Untracked files are deliberately ignored by
  // the check: a build directory or a scratch note must not block a release.)
  write('package.json', JSON.stringify({ name: 'video-manager', version: '0.3.2', description: 'edited' }))
  const strict = runIn(root, '--skip-package')
  assert.equal(strict.status, 1, strict.out)
  assert.match(strict.out, /uncommitted changes/)
  const lenient = runIn(root, '--skip-package', '--allow-dirty')
  assert.equal(lenient.status, 0, lenient.out)
})

test('an untracked file does not count as a dirty tree', t => {
  const { root, write } = scaffold(t)
  write('notes/scratch.txt', 'not part of the release\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
})

test('a tag for this version on an older commit fails', t => {
  const { root, write } = scaffold(t)
  write('extra.txt', '1\n')
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'second'])
  git(root, ['tag', 'v0.3.2', 'HEAD~1'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /tag v0\.3\.2 points at .* but HEAD is/)
})

test('a tag for this version on HEAD passes', t => {
  const { root } = scaffold(t)
  git(root, ['tag', 'v0.3.2'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /tag v0\.3\.2 → /)
})

test('a missing tag is only a note without --require-tag', t => {
  const { root } = scaffold(t)
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /tag v0\.3\.2 does not exist yet/)
})

test('a missing tag fails with --require-tag', t => {
  // 0.3.2 was packaged and its zip written with no v0.3.2 anywhere; with the
  // flag the gate must refuse instead of printing "consistent".
  const { root } = scaffold(t)
  const r = runIn(root, '--skip-package', '--require-tag')
  assert.equal(r.status, 1)
  assert.match(r.out, /tag v0\.3\.2 does not exist — create it on HEAD \(/)
  assert.doesNotMatch(r.out, /is consistent/)
})

test('a tag for another version does not satisfy --require-tag', t => {
  // The workflow case: a tag was pushed, but not this version's — v0.3.1
  // pushed again, or a mistyped name, while package.json says 0.3.2.
  const { root } = scaffold(t)
  git(root, ['tag', 'v0.3.1'])
  const r = runIn(root, '--skip-package', '--require-tag')
  assert.equal(r.status, 1)
  assert.match(r.out, /tag v0\.3\.2 does not exist/)
})

test('a tag for this version on HEAD passes with --require-tag', t => {
  const { root } = scaffold(t)
  git(root, ['tag', 'v0.3.2'])
  const r = runIn(root, '--skip-package', '--require-tag')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /tag v0\.3\.2 → /)
})

test('--require-tag alone does not skip the packaged-build item', t => {
  // The flags are independent: requiring the tag must not quietly drop the
  // build-info comparison, which is the only check against the finished zip.
  const { root, write } = scaffold(t)
  git(root, ['tag', 'v0.3.2'])
  write('release/VideoVault-0.3.2-win-x64/build-info.json', JSON.stringify({ version: '0.3.1', commit: git(root, ['rev-parse', 'HEAD']), builtAt: 'x' }))
  const r = runIn(root, '--require-tag')
  assert.equal(r.status, 1)
  assert.match(r.out, /records version 0\.3\.1, package\.json is 0\.3\.2/)
})

test('an origin that is not the repository the update check reads fails', t => {
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'https://gitee.com/someone-else/VideoVault.git'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /origin is .* but the update check reads angelowang\/videovault on Gitee/)
})

test('the wrong account under the familiar name fails: github.com/angelowang is someone else', t => {
  // The name the old gate expected — angelowang/VideoVault — is exactly the
  // URL this project must never push to: on GitHub that owner registered in
  // 2012 and is not this project's account. The pairing check names the
  // declared mirror instead of passing a URL that merely looks consistent.
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'https://github.com/angelowang/VideoVault.git'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /the declared GitHub mirror is angelowang-gh\/videovault — github\.com\/angelowang is a different account/)
})

test('an origin on neither known host fails', t => {
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'https://gitlab.com/angelowang-gh/VideoVault.git'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /neither the Gitee repository \(angelowang\/videovault\) nor the GitHub mirror \(angelowang-gh\/videovault\)/)
})

test('an ssh origin for the right repository passes', t => {
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'git@gitee.com:angelowang/VideoVault.git'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
})

test('the gate passes where the release workflow runs: a GitHub checkout', t => {
  // actions/checkout names the origin without a .git suffix, and on the
  // GitHub mirror rather than on Gitee, where the update check reads and the
  // systemd unit points. The gate used to compare every URL with origin, so
  // its first real run — the first step of release.yml — would have failed
  // twice over: the mirror's owner is angelowang-gh, not the Gitee owner.
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'https://github.com/angelowang-gh/VideoVault'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /origin is angelowang-gh\/videovault on github\.com/)
  assert.match(r.out, /the systemd unit documents angelowang\/videovault on Gitee/)
})

test('the github remote is held to the declared mirror', t => {
  // The development checkout names the mirror explicitly, so a `github`
  // remote created under the wrong account is caught even though origin
  // (Gitee) is fine. On a runner there is no `github` remote: actions/
  // checkout sets origin to the mirror itself, and this check is skipped.
  const { root } = scaffold(t)
  git(root, ['remote', 'add', 'github', 'https://github.com/angelowang/VideoVault.git'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /the github remote is .* but the declared GitHub mirror is angelowang-gh\/videovault/)
  git(root, ['remote', 'set-url', 'github', 'git@github.com:angelowang-gh/VideoVault.git'])
  const ok = runIn(root, '--skip-package')
  assert.equal(ok.status, 0, ok.out)
})

test('a mirror host does not excuse another repository', t => {
  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'https://github.com/angelowang-gh/VideoVault-fork'])
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /origin is https:\/\/github\.com\/angelowang-gh\/VideoVault-fork but the declared GitHub mirror is angelowang-gh\/videovault/)
})

test('a Documentation= URL on GitHub must name the declared mirror', t => {
  // A GitHub link in the unit is accepted only with the mirror's own owner:
  // github.com/angelowang would pass an owner/repo comparison against a
  // same-named Gitee repository, and that is the account that is not ours.
  const { root, write } = scaffold(t)
  write('deploy/videovault.service', '[Unit]\nDocumentation=https://github.com/angelowang-gh/VideoVault\n')
  const r = runIn(root, '--skip-package', '--allow-dirty')
  assert.equal(r.status, 0, r.out)
  write('deploy/videovault.service', '[Unit]\nDocumentation=https://github.com/angelowang/VideoVault\n')
  const wrong = runIn(root, '--skip-package', '--allow-dirty')
  assert.equal(wrong.status, 1)
  assert.match(wrong.out, /the declared GitHub mirror is angelowang-gh\/videovault — github\.com\/angelowang is a different account/)
})

test('an unparseable UPDATE_REPO fails', t => {
  const { root, write } = scaffold(t)
  write('server/core/update-check.ts', "export const UPDATE_REPO = 'angelowang' + '/VideoVault'\n")
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /could not find UPDATE_REPO/)
})

test('a compose image tag that lags behind the version fails', t => {
  // Both compose files said videovault:0.2.0 while package.json was on
  // 0.3.2. `docker compose up -d` reuses an image whose tag already exists,
  // so a stale tag is how an upgraded checkout keeps running last version.
  const { root, write } = scaffold(t)
  write('docker-compose.yml', 'services:\n  videovault:\n    image: ${VIDEOVAULT_IMAGE:-videovault:0.2.0}\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /docker-compose\.yml tags the image videovault:0\.2\.0, package\.json is 0\.3\.2/)
})

test('the remote-access compose file is held to the same tag', t => {
  const { root, write } = scaffold(t)
  write('deploy/compose.remote.yml', 'services:\n  videovault:\n    image: ${VIDEOVAULT_IMAGE:-videovault:0.3.1}\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /deploy\/compose\.remote\.yml tags the image videovault:0\.3\.1/)
})

test('a compose image tag written without the VIDEOVAULT_IMAGE default fails', t => {
  // The right number in the wrong shape: hard-coded, there is no line the
  // next release could be checked against.
  const { root, write } = scaffold(t)
  write('docker-compose.yml', 'services:\n  videovault:\n    image: videovault:0.3.2\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /docker-compose\.yml: no "image: \$\{VIDEOVAULT_IMAGE:-videovault:0\.3\.2\}" line/)
})

test('a systemd unit that documents another repository fails', t => {
  // deploy/videovault.service linked github.com/your-org/videovault from the
  // day it was written: a placeholder that survived every release.
  const { root, write } = scaffold(t)
  write('deploy/videovault.service', '[Unit]\nDocumentation=https://github.com/your-org/videovault\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /Documentation= is https:\/\/github\.com\/your-org\/videovault but the declared GitHub mirror is angelowang-gh\/videovault/)
})

test('a systemd unit without a Documentation URL fails', t => {
  const { root, write } = scaffold(t)
  write('deploy/videovault.service', '[Unit]\nDescription=VideoVault local video library\n')
  const r = runIn(root, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /deploy\/videovault\.service has no Documentation= URL/)
})

test('the systemd unit may name the repository in the plain web form', t => {
  // Case, a trailing slash and the missing .git do not make it another repo.
  const { root, write } = scaffold(t)
  write('deploy/videovault.service', '[Unit]\nDocumentation=https://gitee.com/AngelOwang/VideoVault/\n')
  const r = runIn(root, '--skip-package', '--allow-dirty')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /the systemd unit documents angelowang\/videovault on Gitee/)
})

test('a packaged build whose manifest version disagrees fails', t => {
  const { root, write } = scaffold(t)
  const dir = 'release/VideoVault-0.3.2-win-x64'
  write(`${dir}/build-info.json`, JSON.stringify({ version: '0.3.1', commit: git(root, ['rev-parse', 'HEAD']), builtAt: 'x' }))
  const r = runIn(root)
  assert.equal(r.status, 1)
  assert.match(r.out, /records version 0\.3\.1, package\.json is 0\.3\.2/)
})

test('a packaged build from another commit fails', t => {
  const { root, write } = scaffold(t)
  write(`${'release/VideoVault-0.3.2-win-x64'}/build-info.json`, JSON.stringify({ version: '0.3.2', commit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', builtAt: 'x' }))
  const r = runIn(root)
  assert.equal(r.status, 1)
  assert.match(r.out, /was built from deadbeefdead/)
})

test('a packaged build that matches is reported and passes', t => {
  const { root, write } = scaffold(t)
  write('release/VideoVault-0.3.2-win-x64/build-info.json', JSON.stringify({ version: '0.3.2', commit: git(root, ['rev-parse', 'HEAD']), builtAt: 'x' }))
  const r = runIn(root)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /packaged build 0\.3\.2 from /)
})

test('a non-semver version fails', t => {
  const { root, write, pkg } = scaffold(t)
  pkg.version = 'next'
  write('package.json', JSON.stringify(pkg))
  const r = runIn(root, '--skip-package', '--allow-dirty')
  assert.equal(r.status, 1)
  assert.match(r.out, /is not a semver string/)
})

const cleanAudit = { metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } }, vulnerabilities: {} }

test('a clean production audit is reported and passes', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, cleanAudit)
  const r = runAudit(root, bin, '--skip-package')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /production dependencies have 0 known advisories/)
})

test('a critical production advisory fails the gate with its name', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, {
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 3, critical: 1, total: 4 } },
    vulnerabilities: { 'proxy-addr': { severity: 'critical' }, 'body-parser': { severity: 'high' } },
  }, 1)
  const r = runAudit(root, bin, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /npm audit --omit=dev reports 4 production advisories \(1 critical, 3 high, 0 moderate\)/)
  assert.match(r.out, /proxy-addr, body-parser/)
  assert.match(r.out, /run npm audit fix --omit=dev/)
})

test('a single advisory is spelled in the singular', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, {
    metadata: { vulnerabilities: { total: 1, critical: 0, high: 0, moderate: 1 } },
    vulnerabilities: { qs: { severity: 'moderate' } },
  }, 1)
  const r = runAudit(root, bin, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /reports 1 production advisory/)
})

test('an audit that cannot reach the registry fails closed', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, { error: { summary: 'audit endpoint returned an error' } }, 1)
  const r = runAudit(root, bin, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /could not reach https:\/\/registry\.npmjs\.org \(audit endpoint returned an error\)/)
})

test('unparseable audit output fails closed', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, {})
  // A stand-in that prints nothing at all: JSON.parse has nothing to read.
  const runner = path.join(bin, 'audit.mjs')
  fs.writeFileSync(runner, 'process.exit(0)\n')
  const r = runAudit(root, bin, '--skip-package')
  assert.equal(r.status, 1)
  assert.match(r.out, /npm audit --omit=dev could not run/)
})

test('--skip-audit really skips the audit', t => {
  const { root } = scaffold(t)
  const bin = auditShim(t, {
    metadata: { vulnerabilities: { total: 1, critical: 1, high: 0, moderate: 0 } },
    vulnerabilities: { 'proxy-addr': { severity: 'critical' } },
  }, 1)
  const r = runAudit(root, bin, '--skip-package', '--skip-audit')
  assert.equal(r.status, 0, r.out)
})

test('the startup sweep removes templates whose process is gone, and nothing else', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-template-sweep-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const now = Date.now()
  const make = (name, ageMs = 0) => {
    fs.mkdirSync(path.join(tmp, name))
    fs.writeFileSync(path.join(tmp, name, 'marker'), '')
    const stamp = new Date(now - ageMs)
    fs.utimesSync(path.join(tmp, name), stamp, stamp)
  }
  make(`${TEMPLATE_PREFIX}424242`) // abandoned: its pid is gone
  make(`${TEMPLATE_PREFIX}7`) // a run still in flight
  make(`${TEMPLATE_PREFIX}999`) // the caller itself, as `keep` sees it
  make(`${TEMPLATE_PREFIX}555`, 2 * MAX_TEMPLATE_AGE_MS) // old, but its pid number is in use again
  make(`${TEMPLATE_PREFIX}556`, MAX_TEMPLATE_AGE_MS / 2) // young, and its pid number is in use again
  make('videovault-release-check-abcdef') // a per-test scaffold, not a template
  make(`${TEMPLATE_PREFIX}notapid`) // the prefix without a pid

  const swept = sweepAbandonedTemplates({ tmp, now, isAlive: pid => pid !== 424242, keep: 999 })

  assert.deepEqual(swept.sort(), [`${TEMPLATE_PREFIX}424242`, `${TEMPLATE_PREFIX}555`])
  for (const kept of [`${TEMPLATE_PREFIX}7`, `${TEMPLATE_PREFIX}999`, `${TEMPLATE_PREFIX}556`, 'videovault-release-check-abcdef', `${TEMPLATE_PREFIX}notapid`]) {
    assert.equal(fs.existsSync(path.join(tmp, kept)), true, `${kept} must stay`)
  }
})

// --- Item 9: cross-remote master sync ---
// Exercised against real local bare repositories via GIT_SSH_COMMAND: both
// remotes keep real SSH URLs on their declared hosts (git@gitee.com:… and
// git@github.com:…, so item 5 passes on them with no insteadOf rewrite), and
// when `git ls-remote` invokes ssh, the shim runs `git upload-pack` against
// the matching local bare repo — real git protocol, zero network, works
// identically on Windows and Linux without shadowing git.exe.

function remotePair(t) {
  const bareBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-remote-bare-'))
  t.after(() => fs.rmSync(bareBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const giteeBare = path.join(bareBase, 'gitee.git')
  const githubBare = path.join(bareBase, 'github.git')
  git(bareBase, ['init', '--bare', '-q', giteeBare])
  git(bareBase, ['init', '--bare', '-q', githubBare])

  const mapFile = path.join(bareBase, 'remotes.json')
  fs.writeFileSync(mapFile, JSON.stringify({ 'gitee.com': giteeBare, 'github.com': githubBare }))
  const sshShim = path.join(bareBase, 'ssh-shim.mjs')
  fs.writeFileSync(sshShim, [
    "import fs from 'node:fs'",
    "import { spawnSync } from 'node:child_process'",
    `const map = JSON.parse(fs.readFileSync(${JSON.stringify(mapFile)}, 'utf8'))`,
    'const args = process.argv.slice(2)',
    "const host = (args[0] || '').split('@').pop()",
    'const target = Object.hasOwn(map, host) ? map[host] : null',
    'if (!target) { console.error(`no shim for ${host}`); process.exit(1) }',
    "const r = spawnSync('git', ['upload-pack', target], { stdio: 'inherit', shell: false })",
    'process.exit(r.status ?? 1)',
  ].join('\n'))
  // Forward slashes keep Git's sh -c from eating backslashes on Windows.
  const sshCommand = `"${process.execPath.replace(/\\/g, '/')}" "${sshShim.replace(/\\/g, '/')}"`

  const { root } = scaffold(t)
  git(root, ['remote', 'set-url', 'origin', 'git@gitee.com:angelowang/VideoVault.git'])
  git(root, ['remote', 'add', 'github', 'git@github.com:angelowang-gh/VideoVault.git'])

  const pushBoth = () => {
    git(root, ['push', '-q', giteeBare, 'master'])
    git(root, ['push', '-q', githubBare, 'master'])
  }
  const commitNext = (file = 'bump.txt', text = 'next\n') => {
    fs.writeFileSync(path.join(root, file), text)
    git(root, ['add', file])
    git(root, ['commit', '-q', '-m', 'next'])
    git(root, ['tag', '-f', 'v0.3.2'])
  }
  const runSynced = (...flags) => {
    const local = installScriptCopy(root)
    const r = spawnSync(process.execPath, [local, ...flags], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, GIT_SSH_COMMAND: sshCommand },
    })
    return { status: r.status, out: r.stdout + r.stderr }
  }
  return { root, giteeBare, githubBare, pushBoth, commitNext, runSynced }
}

test('both remotes pointing at HEAD pass the sync check', t => {
  const { pushBoth, runSynced } = remotePair(t)
  pushBoth()
  const r = runSynced('--skip-package', '--skip-audit')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /origin\/master and github\/master both point at HEAD/)
})

test('a lagging github mirror fails the sync check', t => {
  const { root, giteeBare, githubBare, pushBoth, commitNext, runSynced } = remotePair(t)
  pushBoth()
  const oldSha = git(root, ['rev-parse', 'HEAD'])
  commitNext()
  // Only Gitee was pushed; the GitHub mirror stayed on the previous commit.
  git(root, ['push', '-q', giteeBare, 'master'])
  assert.equal(git(githubBare, ['rev-parse', 'master']), oldSha)
  const r = runSynced('--skip-package', '--skip-audit')
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, new RegExp(`github/master is at ${oldSha.slice(0, 12)} but HEAD is`))
  assert.doesNotMatch(r.out, /origin\/master is at/)
})

test('a lagging origin on Gitee fails the sync check too', t => {
  const { root, giteeBare, githubBare, pushBoth, commitNext, runSynced } = remotePair(t)
  pushBoth()
  const oldSha = git(root, ['rev-parse', 'HEAD'])
  commitNext()
  // Only the GitHub mirror was pushed; Gitee stayed behind.
  git(root, ['push', '-q', githubBare, 'master'])
  assert.equal(git(giteeBare, ['rev-parse', 'master']), oldSha)
  const r = runSynced('--skip-package', '--skip-audit')
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, new RegExp(`origin/master is at ${oldSha.slice(0, 12)} but HEAD is`))
  assert.doesNotMatch(r.out, /github\/master is at/)
})

test('a remote without refs/heads/master fails the sync check', t => {
  const { root, giteeBare, githubBare, runSynced } = remotePair(t)
  // Gitee has master; github has only `other` and no master branch.
  git(root, ['push', '-q', giteeBare, 'master'])
  git(root, ['push', '-q', githubBare, 'master:other'])
  const r = runSynced('--skip-package', '--skip-audit')
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /github \(.*\) has no refs\/heads\/master/)
})

test('an unreachable remote fails closed instead of passing silently', t => {
  const { githubBare, pushBoth, runSynced } = remotePair(t)
  pushBoth()
  fs.rmSync(githubBare, { recursive: true, force: true })
  const r = runSynced('--skip-package', '--skip-audit')
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /could not reach github .* to verify master is synced/)
})

test('a single-remote checkout (such as a GitHub runner) skips the sync check with a note', t => {
  const { root } = scaffold(t)
  // Template repo has only `origin` and no `github` remote — same layout as actions/checkout.
  const r = runRaw(root, '--skip-package', '--skip-audit')
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /single-remote checkout; skipping cross-remote master sync check/)
})

test('--skip-remotes and --preflight both bypass the cross-remote sync check without touching the network', t => {
  const { root, pushBoth, commitNext, runSynced } = remotePair(t)
  pushBoth()
  commitNext()
  // Neither remote has the new commit; both flags must skip without failing.
  const skipped = runSynced('--skip-package', '--skip-audit', '--skip-remotes')
  assert.equal(skipped.status, 0, skipped.out)
  assert.doesNotMatch(skipped.out, /origin\/master and github\/master both point at HEAD/)

  const pre = runSynced('--preflight')
  assert.equal(pre.status, 0, pre.out)
  assert.match(pre.out, /passes the preflight/)
})
