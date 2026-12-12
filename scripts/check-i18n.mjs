#!/usr/bin/env node
// Completeness gate for the hand-written dictionary. A key that an app calls
// but does not define renders as its own name ("batch.selected"), and a key
// missing one language silently falls back — both are user-visible bugs that
// a type checker cannot see. This script is the single source of that check,
// run in CI and from `npm run i18n:check`.

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const esbuild = require('esbuild')

const bundled = esbuild.buildSync({
  entryPoints: [path.join(root, 'src', 'lib', 'i18n.ts')],
  bundle: true, platform: 'node', format: 'cjs', target: 'es2022',
  packages: 'external', write: false, logLevel: 'silent',
}).outputFiles[0].text

const module = { exports: {} }
vm.runInNewContext(bundled, {
  module, exports: module.exports, require, process, console, Buffer, URL,
  setTimeout, clearTimeout,
  localStorage: { getItem: () => null, setItem() {} },
  navigator: { language: 'en-US' },
  document: { documentElement: {} },
}, { filename: 'i18n.ts', timeout: 10000 })

const messages = module.exports.MESSAGES
if (!messages) {
  console.error('[i18n] i18n.ts does not export MESSAGES — the gate cannot read the dictionary')
  process.exit(1)
}

const failures = []
const keys = new Set()
const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.')) {
      const source = fs.readFileSync(full, 'utf8')
      for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
        keys.add(match[1])
      }
    }
  }
}
walk(path.join(root, 'src'))

for (const key of keys) {
  if (!messages[key]) failures.push(`t('${key}') has no dictionary entry`)
}
for (const [key, entry] of Object.entries(messages)) {
  for (const language of ['en', 'zh']) {
    if (typeof entry?.[language] !== 'string' || entry[language].trim() === '') {
      failures.push(`${key} has no ${language} message`)
    }
  }
  const placeholders = text => [...String(text ?? '').matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  const en = placeholders(entry?.en).join(',')
  const zh = placeholders(entry?.zh).join(',')
  if (en !== zh) failures.push(`${key} placeholders differ between en (${en || 'none'}) and zh (${zh || 'none'})`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`[i18n] ${failure}`)
  console.error(`[i18n] ${failures.length} problem(s) — ${keys.size} used keys, ${Object.keys(messages).length} defined`)
  process.exit(1)
}
console.log(`[i18n] ${keys.size} used keys, ${Object.keys(messages).length} defined — every entry has en + zh and matching placeholders`)
