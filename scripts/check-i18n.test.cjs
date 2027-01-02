'use strict'

// The i18n gate's recognition rules. Three shapes count as a use — the
// literal call, a template prefix, and a data-driven labelKey — and the
// reverse check turns a defined-but-never-called entry red. Each fixture is a
// tiny checkout: the script copied in, a dictionary, and the call sites, so
// the rules are exercised the way a real run sees them, including the one
// that would silently disable the reverse check if the dictionary file itself
// counted as a use.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { test } = require('node:test')

const projectRoot = path.resolve(__dirname, '..')
const script = path.join(projectRoot, 'scripts', 'check-i18n.mjs')

// The real dictionary file also defines the translator itself, whose `t(key)`
// parameter is an expression call. The gate must exclude that file from the
// use scan for exactly that reason — its entries are definitions, not uses —
// so the fixture keeps the shape.
const DICTIONARY = `export const MESSAGES = {
  'nav.videos': { en: 'Videos', zh: '视频' },
  'nav.trash': { en: 'Trash', zh: '回收站' },
  'settings.nav.folders': { en: 'Folders', zh: '文件夹' },
  'settings.nav.caches': { en: 'Caches', zh: '缓存' },
  'dead.key': { en: 'Nobody calls this', zh: '没人调用' },
}

export function t(key: string): string {
  return MESSAGES[key]?.en ?? key
}
`

function scaffold(t, dictionary = DICTIONARY) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-check-i18n-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.mkdirSync(path.join(root, 'src', 'lib'), { recursive: true })
  fs.copyFileSync(script, path.join(root, 'scripts', 'check-i18n.mjs'))
  fs.writeFileSync(path.join(root, 'src', 'lib', 'i18n.ts'), dictionary)
  // The copied script bundles the dictionary with esbuild, resolved from the
  // fixture it sits in. A one-line package forwards to the real one, so the
  // bundler and its platform binary resolve exactly as they do for the gate.
  const esbuildDir = path.join(root, 'node_modules', 'esbuild')
  fs.mkdirSync(esbuildDir, { recursive: true })
  fs.writeFileSync(path.join(esbuildDir, 'package.json'), '{"name":"esbuild","main":"index.js"}')
  fs.writeFileSync(path.join(esbuildDir, 'index.js'),
    `module.exports = require(${JSON.stringify(require.resolve('esbuild', { paths: [projectRoot] }))})`)
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  const run = () => {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'check-i18n.mjs')], { cwd: root, encoding: 'utf8' })
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
  }
  return { write, run }
}

test('a literal call is a use, and a missing entry is refused', t => {
  const { write, run } = scaffold(t, "export const MESSAGES = {\n  'nav.videos': { en: 'Videos', zh: '视频' },\n}\n")
  write('src/app.tsx', `export const other = () => t('nav.missing')\n`)
  let r = run()
  assert.equal(r.status, 1)
  assert.match(r.out, /t\('nav\.missing'\) has no dictionary entry/)

  write('src/app.tsx', `export const label = () => t('nav.videos')\n`)
  r = run()
  assert.equal(r.status, 0, r.out)
})

test('a defined entry nobody calls is refused, and the dictionary file does not count as a caller', t => {
  const { write, run } = scaffold(t)
  write('src/app.tsx', `export const label = () => t('nav.videos')\n`)
  const r = run()
  assert.equal(r.status, 1)
  // The dictionary itself names 'dead.key' as an object key; only a real call
  // site may vouch for an entry, which is why src/lib/i18n.ts is excluded.
  assert.match(r.out, /'dead\.key' is defined but never used/)
})

test('a template call vouches for every key under its literal prefix', t => {
  const { write, run } = scaffold(t)
  // One template covers both nav. entries; the rest of the dictionary gets
  // literal callers so that only the prefix recognition is under test here.
  write('src/app.tsx', [
    "export const label = (tabId) => t(`nav.${tabId}`)",
    "export const a = () => t('settings.nav.folders')",
    "export const b = () => t('settings.nav.caches')",
    "export const c = () => t('dead.key')",
  ].join('\n'))
  const r = run()
  assert.equal(r.status, 0, r.out)
  // nav.videos was never named literally — only the template reached it.
  assert.match(r.out, /5 used keys/)
})

test('a data-driven labelKey is a use when the file names the key as a literal', t => {
  const { write, run } = scaffold(t)
  // The settings-nav shape: the key travels in a variable, and its name only
  // appears as a string literal in the section table.
  write('src/sections.tsx', [
    "const SECTIONS = [{ id: 'folders', labelKey: 'settings.nav.folders' }]",
    "export const label = (section) => t(section.labelKey)",
  ].join('\n'))
  const r = run()
  // The expression call reaches 'settings.nav.folders' through the literal in
  // its own file; the two entries with no caller of any shape stay red.
  assert.equal(r.status, 1)
  assert.match(r.out, /'dead\.key' is defined but never used/)
  assert.match(r.out, /'settings\.nav\.caches' is defined but never used/)
  assert.doesNotMatch(r.out, /'settings\.nav\.folders' is defined/)
})

test('a file whose t() takes an expression does not vouch for keys named in other files', t => {
  const { write, run } = scaffold(t)
  write('src/sections.tsx', "export const label = (section) => t(section.labelKey)\n")
  write('src/other.tsx', "export const elsewhere = 'settings.nav.folders'\n")
  const r = run()
  // The literal lives in another file than the expression call, so the gate
  // cannot follow it: the key stays unused. That is the conservative side to
  // err on — a false "unused" is visible, a false "used" is a dead entry.
  assert.equal(r.status, 1)
  assert.match(r.out, /'settings\.nav\.folders' is defined but never used/)
})

test('a key named in a test file is not a use', t => {
  const { write, run } = scaffold(t)
  write('src/app.test.tsx', `export const label = () => t('nav.trash')\n`)
  const r = run()
  assert.equal(r.status, 1)
  assert.match(r.out, /'nav\.trash' is defined but never used/)
})
