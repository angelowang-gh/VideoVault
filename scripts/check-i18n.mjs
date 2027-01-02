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
// Not every key is called as a literal `t('…')`, and a dictionary only the
// literal calls can see rots the other way around: keys that a template or a
// data-driven label uses look unused, get deleted as dead, and the page loses
// its text at the next build. Three shapes are recognized, all from real
// call sites in this repository:
//   1. t('key') / t("key") — the exact key.
//   2. t(`nav.${tabId}`) — every dictionary key under the literal prefix.
//   3. t(section.labelKey) — an expression the script cannot follow, so the
//      string literals in that one file that name a dictionary key count as
//      uses (the data-driven label keeps its key as a literal somewhere in
//      the same file). The dictionary file itself is excluded: its entries
//      are definitions, not uses, and counting them would make every key
//      used and the check below meaningless.
const DICTIONARY_FILE = /src[\\/]lib[\\/]i18n\.tsx?$/
const expressionCall = /\bt\(\s*(?!['"`])([A-Za-z_$][\w.$]*)/
const prefixes = new Set()

const walk = dir => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else if (/\.tsx?$/.test(entry.name) && !entry.name.includes('.test.') && !DICTIONARY_FILE.test(full)) {
      const source = fs.readFileSync(full, 'utf8')
      for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
        keys.add(match[1])
      }
      for (const match of source.matchAll(/\bt\(\s*`([^`$]+)`\s*\)/g)) {
        keys.add(match[1])
      }
      for (const match of source.matchAll(/\bt\(\s*`([^`$]*)\$\{/g)) {
        prefixes.add(match[1])
      }
      if (expressionCall.test(source)) {
        // A non-literal argument: whatever key names appear as string
        // literals in this file are the keys it passes.
        for (const key of Object.keys(messages)) {
          if (source.includes(`'${key}'`) || source.includes(`"${key}"`)) keys.add(key)
        }
      }
    }
  }
}
walk(path.join(root, 'src'))
for (const [key] of Object.entries(messages)) {
  if ([...prefixes].some(prefix => key.startsWith(prefix))) keys.add(key)
}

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
for (const key of Object.keys(messages)) {
  if (!keys.has(key)) {
    failures.push(`'${key}' is defined but never used — remove the entry, or call it (a template like \`nav.${'$'}{tabId}\` and a data-driven labelKey both count)`)
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`[i18n] ${failure}`)
  console.error(`[i18n] ${failures.length} problem(s) — ${keys.size} used keys, ${Object.keys(messages).length} defined`)
  process.exit(1)
}
console.log(`[i18n] ${keys.size} used keys, ${Object.keys(messages).length} defined — every entry has en + zh and matching placeholders`)
