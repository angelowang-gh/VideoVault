'use strict'
// data-core.ts and the other data-*.ts modules are private to the './data'
// facade (eslint.config.js, no-restricted-imports). A rule whose pattern
// silently matches nothing looks exactly like a rule that holds, so these
// cases lint snippets through the real configuration and assert both
// directions: a direct import is refused, the facade and data-backup.ts stay
// importable. The module list is read from disk, so a new data-*.ts module is
// covered without anyone remembering to add it here.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { ESLint } = require('eslint')

const projectRoot = path.resolve(__dirname, '..')
const coreDir = path.join(projectRoot, 'server', 'core')
const privateModules = fs.readdirSync(coreDir)
  .filter(name => /^data-.+\.ts$/.test(name) && name !== 'data-backup.ts')
  .map(name => name.replace(/\.ts$/, ''))

let eslint
async function refusals(file, code) {
  eslint ??= new ESLint({ cwd: projectRoot })
  const [result] = await eslint.lintText(code, { filePath: path.join(projectRoot, file) })
  return result.messages.filter(message => message.ruleId === 'no-restricted-imports').map(message => message.message)
}

test('the private modules are the split family and nothing else', () => {
  assert.ok(privateModules.includes('data-core'), 'data-core must be private to the facade')
  assert.ok(!privateModules.includes('data-backup'), 'data-backup.ts is a public module')
  assert.ok(privateModules.length >= 10, `expected the split modules, saw ${privateModules.join(', ')}`)
})

test('a route reaches the family only through the ./data facade', async () => {
  const messages = await refusals('server/routes/watch.ts', "import { guardedPersist } from '../core/data-core'\n")
  assert.equal(messages.length, 1)
  assert.match(messages[0], /Import from '\.\/data'/)
})

test('every private module is refused, from a sibling and from a script', async () => {
  for (const name of privateModules) {
    const specifier = `./${name}`
    assert.equal((await refusals('server/core/media.ts', `import { something } from '${specifier}'\n`)).length, 1, `server/core/media.ts -> ${specifier}`)
    assert.equal((await refusals('scripts/backup-tool.ts', `import { something } from '../server/core/${name}'\n`)).length, 1, `scripts/backup-tool.ts -> ${name}`)
  }
})

test('the facade and data-backup.ts stay importable', async () => {
  assert.deepEqual(await refusals('server/core/media.ts', "import { loadData } from './data'\n"), [])
  assert.deepEqual(await refusals('server/core/data-backup.ts', "import { db } from './data'\n"), [])
  assert.deepEqual(await refusals('server/core/schema-migrations.ts', "import { backupDatabaseHandle } from './data-backup'\n"), [])
  assert.deepEqual(await refusals('scripts/recluster-faces.ts', "import { loadData } from '../core/data'\n"), [])
})

test('re-exporting a private module is refused too', async () => {
  // A pattern that only inspects imports lets a re-export slip through, which
  // is how the first version of this rule failed.
  for (const name of privateModules) {
    assert.equal((await refusals('server/routes/watch.ts', `export { something } from '../core/${name}'\n`)).length, 1, `export … from ${name}`)
  }
  assert.equal((await refusals('server/routes/watch.ts', "export * from '../core/data-core'\n")).length, 1)
})

test('the family itself imports its own modules', async () => {
  assert.deepEqual(await refusals('server/core/data-watch.ts', "import { data, db } from './data-core'\n"), [])
  assert.deepEqual(await refusals('server/core/data.ts', "import { initializePersistence } from './data-core'\n"), [])
})
