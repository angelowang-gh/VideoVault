import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRequire = createRequire(path.join(here, '..', 'package.json'))
const esbuild = projectRequire('esbuild')

// derive-view's relative imports are extensionless (bundler resolution), so
// the pure modules are exercised through an esbuild CJS bundle, the same way
// store.test.cjs loads the provider. pinyin-pro stays external and is served
// from the real node_modules.
const bundle = esbuild.buildSync({
  stdin: {
    contents: [
      "import { filterVideos } from './store/derive-view'",
      "import { getPinyinKeys, pinyinCacheSize, warmPinyin } from './pinyin'",
      'export { filterVideos, getPinyinKeys, pinyinCacheSize, warmPinyin }',
    ].join('\n'),
    sourcefile: 'pinyin-test-entry.ts',
    loader: 'ts',
    resolveDir: here,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  // The VM sandbox has no dynamic import(); lower `import('pinyin-pro')` into a
  // promise-wrapped require() so the on-demand load works there too.
  supported: { 'dynamic-import': false },
  packages: 'external',
  write: false,
  logLevel: 'silent',
}).outputFiles[0].text

const sandbox = { exports: {}, module: { exports: {} }, require: id => projectRequire(id), console }
vm.runInNewContext(bundle, sandbox, { filename: 'pinyin-bundle.cjs' })
const { filterVideos, pinyinCacheSize, warmPinyin } = sandbox.module.exports

// The search predicate must convert a row's texts to pinyin only when the raw
// haystack missed — a raw hit answers without paying any conversion — and the
// conversion cache must make every row after its first miss free.

function video(overrides) {
  return {
    id: overrides.id,
    name: overrides.name,
    path: 'D:\\Videos\\' + overrides.name,
    size: 1000,
    lastModified: new Date('2024-05-06T00:00:00').getTime(),
    tagIds: [],
    meta: { rating: 0, ...overrides.meta },
    watch: null,
  }
}

function minimalFilters(searchQuery) {
  return {
    searchQuery,
    selectedTagIds: [],
    tagMatch: 'any',
    selectedPath: '',
    year: '',
    duplicateYear: '',
    watchFilter: '',
    resolution: '',
    orientation: '',
    rating: null,
    duration: '',
    country: '',
    scene: '',
    person: '',
    faceClusterId: '',
    collectionId: '',
    seriesKey: '',
    codec: '',
    favorite: null,
  }
}

const rows = [
  video({ id: 'v_ascii', name: 'Hello World.mp4' }),
  video({ id: 'v_cn', name: '你好世界.mp4' }),
]
const input = {
  videos: rows,
  filters: minimalFilters('hello'),
  faceClusters: [],
  tagNamesById: {},
  seriesInfoByVideoId: new Map(),
  collectionIndexes: new Map(),
}

test('a raw haystack hit never converts pinyin; a miss converts exactly once', async () => {
  // The dictionary loads on demand; wait for it like the app does before the
  // first Chinese keystroke.
  await warmPinyin()
  const startSize = pinyinCacheSize()
  const hits = filterVideos(input)
  assert.deepEqual(hits.map(v => v.id), ['v_ascii'], 'the ASCII row matches through the raw haystack')

  // v_ascii answered via textHit so its name was never converted; v_cn missed
  // the raw haystack and paid one conversion that did not match.
  assert.equal(pinyinCacheSize(), startSize + 1, 'only the raw-missed row was converted')
})

test('pinyin matching answers Chinese queries through the cached keys', async () => {
  await warmPinyin()
  const before = pinyinCacheSize()
  const hits = filterVideos({ ...input, filters: minimalFilters('nihao') })
  assert.deepEqual(hits.map(v => v.id), ['v_cn'], 'the Chinese row matches via full pinyin')
  // Both rows missed the raw haystack this time, so the ASCII row converts
  // now; the Chinese row is already cached from the previous miss.
  assert.equal(pinyinCacheSize(), before + 1, 'only the not-yet-cached row converts')
})

test('the conversion cache makes repeated keystrokes free', async () => {
  await warmPinyin()
  const before = pinyinCacheSize()
  filterVideos(input)
  filterVideos({ ...input, filters: minimalFilters('nihao') })
  filterVideos({ ...input, filters: minimalFilters('nh') })
  assert.equal(pinyinCacheSize(), before, 'no new conversions after the rows are cached')
})
