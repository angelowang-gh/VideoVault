'use strict'
// The store's five internal modules (contexts, subscription, meta-echo,
// location-seed, use-domain) are private to src/lib/store/index.tsx
// (eslint.config.js, no-restricted-imports). A rule whose pattern matches
// nothing looks identical to one that holds, so these cases lint snippets
// through the real config in both directions: direct imports and re-exports
// from outside src/lib/store/ are refused, while the facade and
// store/types stay importable.
const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const { ESLint } = require('eslint')

const projectRoot = path.resolve(__dirname, '..')
const privateModules = ['contexts', 'subscription', 'meta-echo', 'location-seed', 'use-domain']

let eslint
async function refusals(file, code) {
  eslint ??= new ESLint({ cwd: projectRoot })
  const [result] = await eslint.lintText(code, { filePath: path.join(projectRoot, file) })
  return result.messages.filter(message => message.ruleId === 'no-restricted-imports').map(message => message.message)
}

test('a component or lib outside store/ cannot import any private store module directly', async () => {
  for (const name of privateModules) {
    const component = await refusals('src/components/video-grid.tsx', `import { something } from '@/lib/store/${name}'\n`)
    assert.equal(component.length, 1, `component -> @/lib/store/${name}`)
    assert.match(component[0], /Import from '@\/lib\/store'/)

    const sibling = await refusals('src/lib/api.ts', `import { something } from './store/${name}'\n`)
    assert.equal(sibling.length, 1, `src/lib/api.ts -> ./store/${name}`)
  }
})

test('re-exporting a private store module from outside store/ is refused too', async () => {
  for (const name of privateModules) {
    const messages = await refusals('src/lib/api.ts', `export { something } from './store/${name}'\n`)
    assert.equal(messages.length, 1, `re-export ./store/${name}`)
  }
})

test('the facade, store/types and sibling store modules stay importable', async () => {
  assert.deepEqual(await refusals('src/components/video-grid.tsx', "import { useApp } from '@/lib/store'\n"), [])
  assert.deepEqual(await refusals('src/components/video-grid.tsx', "import { defaultFilters } from '@/lib/store/types'\n"), [])
  assert.deepEqual(await refusals('src/lib/store/index.test.tsx', "import { AppContext } from './contexts'\n"), [])
})
