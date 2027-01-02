'use strict'
// docs/ci-budgets.md is where every relaxed test budget, tolerance and skip is
// supposed to be listed. A registry nobody checks drifts the way .env.example
// did, so each form that can hide a relaxation is held to it: a suite that
// contains one has to be named in the registry. The test cannot tell whether
// the recorded value is still the real one — a reader checking the row does
// that — only that a relaxation exists somewhere the registry never mentions.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const REGISTRY = 'docs/ci-budgets.md'

const walk = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`])

// The suite-wide defaults these rules measure against, as package.json and
// playwright.config.ts set them. A budget above its suite default is the thing
// worth a registry row; one below it is a tightening.
const UNIT_TIMEOUT_MS = 120_000
const INTEGRATION_TIMEOUT_MS = 300_000
const EXPECT_TIMEOUT_MS = 20_000

const e2eSpecs = () => walk('e2e').filter(file => file.endsWith('.spec.ts'))
const e2eFiles = () => walk('e2e').filter(file => file.endsWith('.ts'))
// Mirrors the test:unit and test:integration globs in package.json.
const nodeTestFiles = () => [...walk('server'), ...walk('scripts'), ...walk('src')]
  .filter(file => /\.test\.(cjs|mjs)$/.test(file))
// The Vitest suites: .ts/.tsx tests live only under src/.
const vitestTestFiles = () => walk('src').filter(file => /\.test\.(ts|tsx)$/.test(file))
const suiteBudget = file => file.startsWith('server/integration/') ? INTEGRATION_TIMEOUT_MS : UNIT_TIMEOUT_MS
const timeoutsIn = text => [...text.matchAll(/timeout:\s*([0-9_]+)/g)]
  .map(match => Number(match[1].replace(/_/g, '')))
const ASYNC_UTIL_TIMEOUT_MS = 1_000
const asyncUtilTimeoutsIn = text => [...text.matchAll(/asyncUtilTimeout:\s*([0-9_]+)/g)]
  .map(match => Number(match[1].replace(/_/g, '')))

const rules = [
  {
    kind: 'a test marked test.slow()',
    files: e2eSpecs,
    relaxed: text => text.includes('test.slow()'),
    anchor: 'e2e/share-page.spec.ts',
  },
  {
    kind: 'a skip that only applies on the CI runner',
    files: e2eSpecs,
    relaxed: text => /test\.skip\([^)]*process\.env\.CI/.test(text),
    anchor: 'e2e/hls-playback.spec.ts',
  },
  {
    kind: 'an expect timeout above the Playwright default',
    files: e2eFiles,
    relaxed: text => timeoutsIn(text).some(ms => ms > EXPECT_TIMEOUT_MS),
    anchor: 'e2e/helpers.ts',
  },
  {
    kind: 'a platform skip',
    files: nodeTestFiles,
    relaxed: text => /skip:\s*[^'"]*process\.platform/.test(text),
    anchor: 'server/video-files.test.cjs',
  },
  {
    kind: 'a timeout above its suite default',
    files: nodeTestFiles,
    relaxed: (text, file) => timeoutsIn(text).some(ms => ms > suiteBudget(file)),
    anchor: 'server/integration/shots.test.cjs',
  },
  {
    kind: 'a custom default for an until() helper',
    files: nodeTestFiles,
    relaxed: text => /until\([^)]*timeout\s*=\s*[0-9_]+/.test(text),
    anchor: 'server/duplicates.test.cjs',
  },
  {
    kind: 'a testing-library async util timeout above its 1 s default',
    files: vitestTestFiles,
    relaxed: text => asyncUtilTimeoutsIn(text).some(ms => ms > ASYNC_UTIL_TIMEOUT_MS),
    anchor: 'src/App.test.tsx',
  },
]

const relaxedFiles = () => rules.map(rule => ({
  kind: rule.kind,
  anchor: rule.anchor,
  files: rule.files().filter(file => rule.relaxed(read(file), file)),
}))

test('every relaxation in the suites is named in docs/ci-budgets.md', () => {
  const registry = read(REGISTRY)
  for (const { kind, files } of relaxedFiles()) {
    for (const file of files) {
      assert.ok(registry.includes(file), `${file} has ${kind} and is not in ${REGISTRY}`)
    }
  }
})

// Without this, a rule whose pattern stops matching (an API renamed, a helper
// inlined) would go quiet and the test above would pass on an empty list.
test('the detectors still see the relaxations the registry was opened for', () => {
  for (const { kind, anchor, files } of relaxedFiles()) {
    assert.ok(files.includes(anchor), `nothing detects ${kind} in ${anchor} any more`)
  }
})
