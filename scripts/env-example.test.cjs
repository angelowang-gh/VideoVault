'use strict'
// .env.example is the environment reference, and the two READMEs document the
// same knobs in prose and a table. The lists had drifted — nine documented
// names were missing when this test was written (six backup knobs, the model
// mirror URL, two Compose-only variables) — so each side is held to the other:
// a knob the README documents must be listed where people copy from, and a name
// in the example must be explained somewhere a reader can find it.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
// Every VIDEOVAULT_* name either file mentions, as a bare backticked token or
// inside a sentence. The prefix keeps HTTPS_PROXY / NO_PROXY / PORT out of it:
// those are standard variables documented where they are used.
const names = text => new Set(text.match(/VIDEOVAULT_[A-Z0-9_]+/g) ?? [])
const missing = (from, inSet) => [...from].filter(name => !inSet.has(name)).sort()

test('every variable the READMEs document is listed in .env.example', () => {
  const documented = new Set(['README.md', 'README.en.md'].flatMap(file => [...names(read(file))]))
  const example = names(read('.env.example'))
  assert.deepEqual(missing(documented, example), [], 'documented but missing from .env.example')
  assert.deepEqual(missing(example, documented), [], 'in .env.example but documented nowhere')
  // The comparison is only meaningful over a populated set.
  assert.ok(documented.size >= 30, `only ${documented.size} names found in the READMEs`)
})
