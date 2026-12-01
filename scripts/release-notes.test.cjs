'use strict'
// Pins scripts/release-notes.mjs — the one definition of "this version's
// notes" that both release paths publish from. The module is exercised
// directly for the section boundaries, and the CLI through a copy placed in a
// temp project (the same trick as check-release.test.cjs: the script resolves
// its root from its own location).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { spawnSync } = require('node:child_process')
const { test } = require('node:test')

const projectRoot = path.resolve(__dirname, '..')
const script = path.join(projectRoot, 'scripts', 'release-notes.mjs')

const changelog = [
  '# Changelog',
  '',
  '## [Unreleased]',
  '',
  '### Changed',
  '',
  '- Not shipped yet.',
  '',
  '## [0.3.2] - 2026-11-29',
  '',
  '### Fixed',
  '',
  '- Restore from the recycle bin.',
  '',
  '### Added',
  '',
  '- `npm run release:check`.',
  '',
  '## [0.3.1] - 2026-11-26',
  '',
  '### Fixed',
  '',
  '- Older.',
  '',
].join('\n')

const load = () => import(pathToFileURL(script).href)

function scaffold(t, markdown, version = '0.3.2') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-release-notes-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(script, path.join(root, 'scripts', 'release-notes.mjs'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'video-manager', version }))
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), markdown)
  return root
}

function runIn(root, ...args) {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'release-notes.mjs'), ...args], { cwd: root, encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

test('sectionBody returns the body under the heading, up to the next version', async () => {
  const { sectionBody } = await load()
  const body = sectionBody(changelog, '0.3.2')
  // Neither the `## [0.3.2] - 2026-11-29` heading nor anything from 0.3.1.
  assert.equal(body, '### Fixed\n\n- Restore from the recycle bin.\n\n### Added\n\n- `npm run release:check`.')
})

test('sectionBody keeps ### subsections and stops at [Unreleased] when it comes first', async () => {
  const { sectionBody } = await load()
  const markdown = '# Changelog\n\n## [0.3.2] - 2026-11-29\n\n### Fixed\n\n- A.\n\n## [Unreleased]\n\n- B.\n'
  assert.equal(sectionBody(markdown, '0.3.2'), '### Fixed\n\n- A.')
})

test('sectionBody returns null for a heading that is not there', async () => {
  const { sectionBody } = await load()
  assert.equal(sectionBody(changelog, '0.3.0'), null)
  // A prefix match is not a section: 0.3.2 must not pick up 0.3.21.
  assert.equal(sectionBody('## [0.3.21]\n\n- Other.\n', '0.3.2'), null)
})

test('hasEntries requires at least one list item', async () => {
  const { hasEntries } = await load()
  assert.equal(hasEntries(null), false)
  assert.equal(hasEntries(''), false)
  assert.equal(hasEntries('### Fixed\n\n_Intentionally empty._'), false)
  assert.equal(hasEntries('- One entry.'), true)
  assert.equal(hasEntries('* One entry.'), true)
})

test('releaseNotes is null for a missing or empty version section', async () => {
  const { releaseNotes } = await load()
  assert.match(releaseNotes(changelog, '0.3.2'), /^### Fixed/)
  assert.equal(releaseNotes(changelog, '0.3.0'), null)
  assert.equal(releaseNotes('## [0.3.2] - 2026-11-29\n\n### Fixed\n\n', '0.3.2'), null)
})

test('the CLI prints only the current version section', t => {
  const root = scaffold(t, changelog)
  const r = runIn(root, '0.3.2')
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, '### Fixed\n\n- Restore from the recycle bin.\n\n### Added\n\n- `npm run release:check`.\n')
})

test('the CLI defaults to package.json and accepts a tag name', t => {
  const root = scaffold(t, changelog)
  const implicit = runIn(root)
  assert.equal(implicit.status, 0, implicit.err)
  assert.equal(implicit.out, runIn(root, '0.3.2').out)
  assert.equal(runIn(root, 'v0.3.2').out, implicit.out)
})

test('the CLI writes to --out and prints nothing', t => {
  const root = scaffold(t, changelog)
  const r = runIn(root, 'v0.3.2', '--out', 'notes.md')
  assert.equal(r.status, 0, r.err)
  assert.equal(r.out, '')
  assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), `${runIn(root, '0.3.2').out}`)
})

test('the CLI refuses a version without a section', t => {
  const root = scaffold(t, changelog)
  const missing = runIn(root, '0.3.0')
  assert.equal(missing.status, 1)
  assert.match(missing.err, /no "## \[0\.3\.0\]" section with entries/)
  assert.equal(missing.out, '')
  // A section heading with nothing under it is an empty release, not notes.
  const empty = scaffold(t, '## [0.3.2] - 2026-11-29\n\n### Fixed\n\n## [0.3.1]\n\n- Older.\n')
  const r = runIn(empty, '0.3.2')
  assert.equal(r.status, 1)
  assert.match(r.err, /no "## \[0\.3\.2\]" section with entries/)
})

test('the CLI reports usage errors with exit code 2', t => {
  const root = scaffold(t, changelog)
  const noPath = runIn(root, '0.3.2', '--out')
  assert.equal(noPath.status, 2)
  assert.match(noPath.err, /--out needs a file path/)
  const unknown = runIn(root, '0.3.2', '--force')
  assert.equal(unknown.status, 2)
  assert.match(unknown.err, /unknown option --force/)
  const twice = runIn(root, '0.3.2', '0.3.1')
  assert.equal(twice.status, 2)
  assert.match(twice.err, /only one version/)
})
