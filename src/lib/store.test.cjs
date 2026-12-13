'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const sourcePath = path.join(__dirname, 'store', 'index.tsx')
// Read-only negative control: compile Git HEAD in memory, never replace the store.
const sourceOverride = process.env.VIDEO_VAULT_STORE_TEST_SOURCE
assert.ok(sourceOverride === undefined || sourceOverride === 'HEAD', 'Only HEAD is supported as a source override')
const source = sourceOverride === 'HEAD'
  ? execFileSync('git', ['-C', path.resolve(__dirname, '../..'), 'show', 'HEAD:src/lib/store/index.tsx'], { encoding: 'utf8' })
  : fs.readFileSync(sourcePath, 'utf8')
// The provider now spans several modules (types/utils/derive-view/use-duplicates),
// so the sandbox runs an esbuild bundle instead of one transpiled file. Bare
// packages and the stub boundaries (./api, ./series — plus their ../ spellings
// from inside store/) stay external for the sandbox require shim to serve.
const esbuild = require('esbuild')
const compiled = esbuild.buildSync({
  stdin: { contents: source, sourcefile: 'store.tsx', loader: 'tsx', resolveDir: path.join(__dirname, 'store') },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'es2022',
  // Same lowering as the other harnesses: the VM has no dynamic import().
  supported: { 'dynamic-import': false },
  packages: 'external',
  external: ['./api', '../api', './series', '../series', '../../components/ui/toast'],
  write: false,
  logLevel: 'silent',
}).outputFiles[0].text

// The real series parser (no runtime imports of its own) for './series'.
const seriesSourcePath = path.join(__dirname, 'series.ts')
const seriesSandbox = { exports: {}, module: { exports: {} }, require: () => { throw new Error('series.ts must stay import-free') }, console }
vm.runInNewContext(ts.transpileModule(fs.readFileSync(seriesSourcePath, 'utf8'), {
  fileName: seriesSourcePath,
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, seriesSandbox, { filename: seriesSourcePath })

const clone = value => JSON.parse(JSON.stringify(value))
const sameDeps = (a, b) => a !== undefined && b !== undefined
  && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

// Only React's provider/hook lifecycle is modeled here, not the duplicate queue.
// State updates are batched until flush; effects run after commit, with dependency
// comparison and cleanup before replacement/unmount. No DOM or child effects.
function createHooks() {
  const slots = []
  const stateUpdates = []
  const commits = []
  let cursor = 0
  let component
  let dirty = false
  let mounted = true
  let effects = []
  let contextValue
  function slot(kind, initialize) {
    const index = cursor++
    if (!slots[index]) slots[index] = { kind, ...initialize() }
    assert.equal(slots[index].kind, kind, 'Hook order must stay stable')
    return slots[index]
  }
  const react = {
    createContext(value) {
      const context = { value }
      context.Provider = { context }
      return context
    },
    createElement(type, props, ...children) { return { type, props: { ...props, children } } },
    useContext(context) { return context.value },
    useState(initial) {
      const entry = slot('state', () => ({ value: typeof initial === 'function' ? initial() : initial }))
      entry.set ??= update => {
        if (!mounted) return
        const next = typeof update === 'function' ? update(entry.value) : update
        // Record setter boundaries as batching could otherwise hide split writes.
        stateUpdates.push({ previous: entry.value, next, functional: typeof update === 'function' })
        if (!Object.is(next, entry.value)) {
          entry.value = next
          dirty = true
        }
      }
      return [entry.value, entry.set]
    },
    useRef(initial) { return slot('ref', () => ({ value: { current: initial } })).value },
    useMemo(factory, deps) {
      const entry = slot('memo', () => ({}))
      if (!entry.initialized || !sameDeps(entry.deps, deps)) {
        entry.value = factory()
        entry.deps = deps
        entry.initialized = true
      }
      return entry.value
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps) },
    useEffect(effect, deps) {
      const entry = slot('effect', () => ({}))
      if (!entry.initialized || !sameDeps(entry.deps, deps)) {
        effects.push({ entry, effect })
        entry.deps = deps
        entry.initialized = true
      }
    },
  }
  function render() {
    dirty = false
    cursor = 0
    effects = []
    const element = component({ children: null })
    // The provider nests the domain contexts (actions/library/catalog/view/
    // selection/member/derived) inside the merged store context. Find the
    // store's own Provider element by context identity — not by depth — so
    // reordering or adding wrappers cannot hand this fixture the wrong value.
    assert.ok(hooks.storeContext, 'the fixture must receive AppContext from the sandbox exports')
    let storeProvider = element
    let guard = 0
    while (storeProvider && storeProvider.type?.context !== hooks.storeContext) {
      const children = storeProvider.props?.children
      storeProvider = Array.isArray(children) ? children.find(child => child?.props) : children
      if (++guard > 16) { storeProvider = null; break }
    }
    assert.ok(storeProvider, 'AppProvider must render its store context provider (AppContext)')
    contextValue = storeProvider.props.value
    storeProvider.type.context.value = contextValue
    commits.push(contextValue)
    for (const { entry } of effects) entry.cleanup?.()
    for (const { entry, effect } of effects) entry.cleanup = effect()
  }
  const hooks = {
    react, stateUpdates, commits,
    // Set by the fixture from the sandbox exports: the AppContext identity the
    // traversal below matches against.
    storeContext: null,
    get value() { return contextValue },
    mount(provider) { component = provider; render() },
    async flush() {
      // An event-loop turn drains native promise continuations without advancing
      // the virtual clock or relying on real elapsed time.
      for (let turn = 0; turn < 100; turn++) {
        await new Promise(resolve => setImmediate(resolve))
        if (!dirty) return
        render()
      }
      assert.fail('Provider did not settle after 100 render/promise turns')
    },
    unmount() {
      mounted = false
      dirty = false
      for (const entry of slots) if (entry.kind === 'effect') entry.cleanup?.()
    },
  }
  return hooks
}

function createClock(flush) {
  let now = 1700000000000
  let nextId = 0
  const timers = new Map()
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  return {
    Date: ClockDate,
    timers,
    get now() { return now },
    setTimeout(callback, delay = 0) {
      const id = ++nextId
      timers.set(id, { at: now + Math.max(0, Number(delay)), callback })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    async advance(milliseconds) {
      await flush()
      const end = now + milliseconds
      for (let count = 0; ; count++) {
        assert.ok(count < 10000, 'Virtual timers must not spin indefinitely')
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
        if (!next) break
        const [id, timer] = next
        timers.delete(id)
        now = timer.at
        timer.callback()
        await flush()
      }
      now = end
      await flush()
    },
  }
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.name = 'ApiError'; this.status = status }
}

function video(id, name = id) {
  return {
    id, name, path: `/fixture/${id}.mp4`, size: 100, extension: '.mp4',
    lastModified: 1700000000000, tagIds: [],
    meta: { rating: 0, country: '', scene: '', person: '' },
  }
}

function createApi(videos, clock, holdGets, tags) {
  const backend = {
    calls: [], checkPlans: [], scopePlans: [], holdGets, activePosts: 0, peakPosts: 0,
    tags: clone(tags), tagGets: 0, createTagPlans: [], updateTagPlans: [], videoTagPlans: [],
    classificationPlans: [],
    collections: [],
    snapshot: {
      groups: [], generation: 'g1', scope: 'filtered', libraryTotal: videos.length,
      running: false, paused: false, processed: 0, total: 0, failed: 0, deferred: 0,
    },
  }
  function request(kind, input, signal, plan, defaultResult, accept = () => {}) {
    // Only duplicate-control requests participate in the serial-POST assertion.
    const isPost = ['check', 'scope', 'pause'].includes(kind)
    let resolvePromise
    let rejectPromise
    const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject })
    const call = {
      kind, input: clone(input), signal, at: clock.now, settled: false,
      resolve(result = defaultResult()) {
        if (call.settled) return
        call.settled = true
        signal?.removeEventListener('abort', onAbort)
        if (isPost) backend.activePosts--
        accept(result)
        resolvePromise(clone(result))
      },
      reject(error) {
        if (call.settled) return
        call.settled = true
        signal?.removeEventListener('abort', onAbort)
        if (isPost) backend.activePosts--
        rejectPromise(error)
      },
    }
    // Held POSTs deliberately remain unsettled on abort: a server may already
    // have accepted one, and the provider must retain its serial-request lock.
    function onAbort() { if (!isPost) call.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })) }
    backend.calls.push(call)
    if (isPost) {
      backend.activePosts++
      backend.peakPosts = Math.max(backend.peakPosts, backend.activePosts)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    if (!plan?.hold) {
      if (plan?.error) call.reject(plan.error)
      else call.resolve(plan?.result)
    }
    return promise
  }
  const api = {
    // Page-aware stand-in for the cursor endpoint: no argument keeps the
    // legacy whole-library behavior; a page argument applies the same
    // (lastModified desc, id asc) ordering and cursor slicing as the server.
    getVideos: async page => {
      backend.calls.push({ kind: 'getVideos', input: page ?? null, settled: true })
      if (!page) return { videos }
      const sorted = [...videos].sort((a, b) => b.lastModified - a.lastModified
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      let start = 0
      if (page.cursor) {
        const sep = page.cursor.indexOf(':')
        const cursorModified = Number(page.cursor.slice(0, sep))
        const cursorId = page.cursor.slice(sep + 1)
        start = sorted.findIndex(v => v.lastModified < cursorModified
          || (v.lastModified === cursorModified && v.id > cursorId))
        if (start === -1) start = sorted.length
      }
      const slice = sorted.slice(start, start + page.limit)
      const last = slice[slice.length - 1]
      return {
        videos: slice,
        total: sorted.length,
        nextCursor: last && start + slice.length < sorted.length
          ? `${last.lastModified}:${last.id}`
          : null,
      }
    },
    getScanPaths: async () => ['/fixture'],
    getFaces: async () => ({ clusters: [], processedVideoIds: [] }),
    mergeFaceClusters: (sourceId, targetId, previewToken) => request('mergeFaceClusters', { sourceId, targetId, previewToken }, null, null, () => null),
    getLibraryVersion: async () => ({ structureVersion: 0, metaVersion: 0, collectionsVersion: 0 }),
    getVideoMetaDelta: async () => ({ reset: false, metaVersion: 0, videos: [] }),
    getTags: async () => { backend.tagGets++; return clone(backend.tags) },
    createTag: (name, color) => request('createTag', { name, color }, null, backend.createTagPlans.shift(),
      () => ({ id: `server-tag-${backend.tags.length + 1}`, name, color }),
      result => { backend.tags.push(clone(result)) }),
    updateTag: (id, name, color) => request('updateTag', { id, name, color }, null, backend.updateTagPlans.shift(),
      () => ({ id, name, color }),
      result => { backend.tags = backend.tags.map(tag => tag.id === id ? clone(result) : tag) }),
    updateVideoTags: (videoId, tagIds) => request('updateVideoTags', { videoId, tagIds }, null, backend.videoTagPlans.shift(),
      () => ({ id: videoId, tagIds })),
    updateVideoClassification: (videoId, tagChanges, meta) => request('updateVideoClassification', { videoId, tagChanges, meta },
      null, backend.classificationPlans.shift(),
      () => assert.fail('Classification tests must supply an authoritative server response')),
    getCountries: async () => [], getScenes: async () => [], getPersons: async () => [],
    getCollections: async () => clone(backend.collections),
    getTrash: async () => ({ items: [] }),
    updateVideoMeta: (id, patch) => request('updateVideoMeta', { id, patch }, null, null,
      () => ({ ...videos.find(item => item.id === id).meta, ...patch })),
    getVideoDuplicates: signal => request('get', {}, signal, { hold: backend.holdGets }, () => backend.snapshot),
    // The store polls through the explicit same-origin refresh POST; the fixture
    // treats that poll as read-like, never as a serialized batch POST.
    refreshVideoDuplicates: signal => request('refresh', {}, signal, { hold: backend.holdGets }, () => backend.snapshot),
    checkVideoDuplicates: (input, signal) => request('check', input, signal, backend.checkPlans.shift(),
      () => ({ generation: backend.snapshot.generation })),
    setVideoDuplicatesScope: (input, signal) => request('scope', input, signal, backend.scopePlans.shift(),
      () => ({ generation: backend.snapshot.generation, paused: input.resume ? false : backend.snapshot.paused }),
      result => Object.assign(backend.snapshot, { generation: result.generation, paused: result.paused, scope: 'filtered' })),
    setVideoDuplicatesPaused: (paused, signal) => request('pause', { paused }, signal, null,
      () => ({ paused }), result => { backend.snapshot.paused = result.paused }),
  }
  backend.api = new Proxy(api, {
    get(target, key) {
      assert.ok(Object.hasOwn(target, key), `Unexpected API call: ${String(key)}`)
      return target[key]
    },
  })
  backend.releaseGets = () => {
    backend.holdGets = false
    for (const call of backend.calls) if (['get', 'refresh'].includes(call.kind) && !call.settled) call.resolve(backend.snapshot)
  }
  return backend
}

async function fixture(t, { videos = [video('a'), video('b'), video('c')], tags = [], holdGets = false, checkAll = false } = {}) {
  const hooks = createHooks()
  const clock = createClock(() => hooks.flush())
  const backend = createApi(videos, clock, holdGets, tags)
  const errors = []
  const toasts = []
  const exports = {}
  const sandboxModule = { exports }
  const sandbox = {
    exports, module: sandboxModule, AbortController,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    console: { error: (...args) => errors.push(args) },
    require(name) {
      if (name === 'react') return hooks.react
      // The fixture plays the host: the trash list is host-only and the store
      // asks for it only as isLocalClient.
      if (name === './api' || name === '../api') return { api: backend.api, ApiError, isLocalClient: true }
      if (name === './series' || name === '../series') return seriesSandbox.exports
      if (name === 'pinyin-pro') return require('pinyin-pro')
      if (name === '../../components/ui/toast') return { toast: (message, type) => toasts.push({ message, type }) }
      throw new Error(`Unexpected runtime import: ${name}`)
    },
  }
  vm.runInNewContext(compiled, sandbox, { filename: sourcePath })
  // esbuild's CJS output replaces module.exports wholesale; the fixture reads
  // the pre-created exports object, so copy the namespace onto it.
  Object.assign(exports, sandboxModule.exports)
  assert.ok(sandboxModule.exports.AppContext, 'index.tsx must export AppContext for the fixture')
  hooks.storeContext = sandboxModule.exports.AppContext
  t.after(async () => {
    hooks.unmount()
    for (const call of backend.calls) if (!call.settled) call.reject(new Error('Fixture disposed'))
    await hooks.flush()
    assert.equal(clock.timers.size, 0, 'Unmount must clear provider timers')
    assert.deepEqual(errors, [], 'Fixture initialization must not hide provider errors')
    assert.ok(backend.peakPosts <= 1, 'Duplicate POSTs must be serial, even while aborted POSTs settle')
    for (const call of backend.calls.filter(call => call.kind === 'check')) {
      if (call.input.all === true) {
        // Only the check-all tests ask for the whole library, and that request names no ids.
        assert.ok(checkAll, 'Previewing must never implicitly request all:true')
        assert.equal(Object.hasOwn(call.input, 'videoIds'), false, 'A check-all names no ids')
        continue
      }
      assert.ok(Array.isArray(call.input.videoIds) && call.input.videoIds.length > 0 && call.input.videoIds.length <= 100,
        'Visible-check batches must contain between 1 and 100 IDs')
    }
  })
  hooks.mount(exports.AppProvider)
  await hooks.flush()
  return {
    backend, clock, stateUpdates: hooks.stateUpdates, commits: hooks.commits,
    get app() { return hooks.value },
    get checks() { return backend.calls.filter(call => call.kind === 'check') },
    get scopes() { return backend.calls.filter(call => call.kind === 'scope') },
    get toasts() { return toasts },
    flush: () => hooks.flush(),
    advance: milliseconds => clock.advance(milliseconds),
    preview(id) { hooks.value.registerVisibleDuplicateVideo(id)() },
    async ready() {
      await clock.advance(200)
      assert.equal(hooks.value.duplicateScopeBusy, false, 'Initial filter scope must be established')
      assert.equal(backend.calls.filter(call => call.kind === 'check').length, 0, 'Unpreviewed library IDs must not be checked')
    },
  }
}

function assertCheckedExactly(calls, ids) {
  const actual = calls.flatMap(call => call.input.videoIds)
  assert.deepEqual([...actual].sort(), [...ids].sort(), 'Every previewed ID must be checked exactly once')
  assert.equal(new Set(actual).size, actual.length, 'Successful submissions must be deduplicated')
}

test('preview survives unregister before the 200ms submission window', async t => {
  const f = await fixture(t)
  await f.ready()
  const unregister = f.app.registerVisibleDuplicateVideo('a')
  await f.advance(100)
  unregister()
  f.app.setViewMode('list')
  await f.advance(99)
  assert.equal(f.checks.length, 0, 'The batching window must not fire early')
  await f.advance(1)
  assertCheckedExactly(f.checks, ['a'])
  f.preview('a')
  await f.advance(60000)
  assertCheckedExactly(f.checks, ['a'])
})

for (const phase of ['initial GET', 'post-batch GET']) {
  test(`337 previewed IDs survive a 42-second ${phase}, with serial batches of at most 100`, async t => {
    const ids = Array.from({ length: 337 }, (_, index) => `v${String(index).padStart(3, '0')}`)
    const f = await fixture(t, { videos: [...ids.map(id => video(id)), video('never-previewed')], holdGets: phase === 'initial GET' })
    let remaining = ids
    if (phase === 'post-batch GET') {
      await f.ready()
      const unregister = f.app.registerVisibleDuplicateVideo(ids[0])
      f.backend.holdGets = true
      await f.advance(200)
      assert.equal(f.checks.length, 1)
      unregister()
      remaining = ids.slice(1)
    }
    assert.ok(f.backend.calls.some(call => ['get', 'refresh'].includes(call.kind) && !call.settled && !call.signal.aborted), 'A state poll must actually be held')
    for (const id of remaining) f.preview(id)
    const before = f.checks.length
    await f.advance(42000)
    assert.equal(f.checks.length, before, 'No batch may race ahead of the held snapshot')
    f.backend.releaseGets()
    await f.flush()
    await f.advance(2000)
    assertCheckedExactly(f.checks, ids)
    for (const id of ids) f.preview(id)
    await f.advance(60000)
    assertCheckedExactly(f.checks, ids)
  })
}

test('unregistration does not abort a held visible POST or permit overlapping submissions', async t => {
  const f = await fixture(t)
  await f.ready()
  f.backend.checkPlans.push({ hold: true })
  const offA = f.app.registerVisibleDuplicateVideo('a')
  const offB = f.app.registerVisibleDuplicateVideo('b')
  await f.advance(200)
  assert.equal(f.checks.length, 1)
  const held = f.checks[0]
  offA()
  offB()
  f.preview('c')
  await f.advance(42000)
  assert.equal(held.signal.aborted, false, 'Leaving the screen must not cancel an already-submitted batch')
  assert.equal(f.checks.length, 1, 'The next batch must wait for the held POST')
  held.resolve()
  await f.flush()
  await f.advance(200)
  assertCheckedExactly(f.checks, ['a', 'b', 'c'])
})

test('failed offscreen checks retry with bounded backoff and deduplicate after success', async t => {
  const f = await fixture(t)
  await f.ready()
  f.backend.checkPlans.push({ hold: true }, ...Array.from({ length: 6 }, () => ({ error: new Error('temporary failure') })))
  const unregister = f.app.registerVisibleDuplicateVideo('a')
  await f.advance(200)
  assert.equal(f.checks.length, 1)
  unregister()
  f.checks[0].reject(new Error('temporary failure'))
  await f.flush()
  assert.match(f.app.duplicateQueueError, /temporary failure/)
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const count = f.checks.length
    await f.advance(delay - 1)
    assert.equal(f.checks.length, count, 'Retries must respect their backoff deadline')
    await f.advance(1)
    assert.equal(f.checks.length, count + 1, 'Offscreen IDs must remain eligible for retry')
  }
  assert.ok(f.checks.every(call => call.input.videoIds.length === 1 && call.input.videoIds[0] === 'a'))
  assert.equal(f.app.duplicateQueueError, null)
  f.preview('a')
  await f.advance(60000)
  assert.equal(f.checks.length, 8, 'A successful retry must stop further submissions in this generation')
})

// --- Check-all: a request the user made must run, or say why it did not -----
//
// The 'all' POST of a check-all: at most one per request, naming no ids.
const allChecks = f => f.backend.calls.filter(call => call.kind === 'check' && call.input.all === true)

test('a check-all asked for before the library state is known is kept, not dropped', async t => {
  // The Duplicates page's button clicked while the first status poll is still
  // out — right after a restore, or on a slow server. The click used to return
  // without a trace: no busy state, no error, no scan, ever.
  const f = await fixture(t, { holdGets: true, checkAll: true })
  f.app.checkAllDuplicates()
  await f.flush()
  assert.equal(f.app.duplicateCheckAllBusy, true, 'the request is acknowledged at once')
  assert.equal(f.app.duplicateCheckAllError, null)
  assert.equal(allChecks(f).length, 0, 'nothing can be sent before the generation is known')

  f.backend.releaseGets()
  await f.advance(1000)
  assert.equal(allChecks(f).length, 1, 'it goes out once the snapshot arrives, behind the scope sync')
  assert.equal(f.scopes.length, 1, 'and the scope is synced first, as for any other request')
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, null)
})

test('a waiting check-all goes out against the library it finds, not the one it was asked in', async t => {
  const f = await fixture(t, { holdGets: true, checkAll: true })
  f.app.checkAllDuplicates()
  await f.flush()
  // The library changes while the request waits: a restore landing, a scan
  // finishing. The old engine cancelled the request here and told the user to
  // click again — on a surface the page did not show.
  f.backend.snapshot.generation = 'g2'
  f.backend.releaseGets()
  await f.advance(1000)
  assert.equal(allChecks(f).length, 1)
  assert.equal(allChecks(f)[0].input.generation, 'g2')
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, null, 'nothing asks for a second click: the first one was honoured')
})

test('a library refresh that starts after the click does not swallow the request', async t => {
  // refreshVideos resets the queue and, with a fresh scanPaths array, restarts
  // the effect: the whole request has to live through both. This is the E2E
  // flake — a twin restored from the recycle bin, the page opened, the button
  // clicked, the restore's refresh landing a moment later.
  const f = await fixture(t, { holdGets: true, checkAll: true })
  f.app.checkAllDuplicates()
  await f.flush()
  const refreshing = f.app.refreshVideos()
  f.backend.releaseGets()
  await f.flush()
  await refreshing
  await f.advance(1000)
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(allChecks(f).length, 1, 'the request is still the user\'s after the refresh')
})

test('changing a filter does not cancel a check-all that has not been sent', async t => {
  const f = await fixture(t, { videos: [video('a', 'keep'), video('b')], holdGets: true, checkAll: true })
  f.app.checkAllDuplicates()
  await f.flush()
  f.app.setFilter('searchQuery', 'keep')
  f.backend.releaseGets()
  await f.advance(1500)
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(allChecks(f).length, 1, 'the check-all follows the scope sync for the new filter: it never depended on it')
  assert.deepEqual(f.scopes.at(-1).input.videoIds, ['a'])
})

test('a check-all the server or the network refuses is sent again, as its message says', async t => {
  const f = await fixture(t, { checkAll: true })
  await f.ready()
  f.backend.checkPlans.push({ error: new Error('connection reset') })
  f.app.checkAllDuplicates()
  await f.advance(1000)
  assert.equal(allChecks(f).length, 1)
  assert.equal(f.app.duplicateCheckAllBusy, true, 'still what the user asked for')
  assert.match(f.app.duplicateCheckAllError, /Check-all submit failed, retrying: connection reset/)
  // A first failure backs off for a second, and nothing goes out before it.
  await f.advance(199)
  assert.equal(allChecks(f).length, 1, 'The retry must respect its backoff deadline')
  await f.advance(1)
  assert.equal(allChecks(f).length, 2)
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, null)
})

test('a stale-generation refusal asks for the click again instead of retrying', async t => {
  // 409 is the server saying the library changed under the request. Whether
  // the user still wants the check is theirs to say.
  const f = await fixture(t, { checkAll: true })
  await f.ready()
  f.backend.checkPlans.push({ error: new ApiError('The video index changed; refresh before requesting checks', 409) })
  f.app.checkAllDuplicates()
  await f.advance(60000)
  assert.equal(allChecks(f).length, 1, 'a refused check-all is not sent again on its own')
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, 'Library updated — click "Check all" again')
})

test('a paused check says so instead of ignoring the click', async t => {
  const f = await fixture(t, { holdGets: true })
  f.backend.snapshot.paused = true
  f.backend.releaseGets()
  await f.advance(1000)
  f.app.checkAllDuplicates()
  await f.advance(1000)
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, 'Check is paused — resume it before checking all')
  assert.equal(allChecks(f).length, 0)
})

test('a waiting check-all that finds the check paused says so instead of running', async t => {
  // Asked for before the snapshot existed; the snapshot then says "paused".
  const f = await fixture(t, { holdGets: true, checkAll: true })
  f.app.checkAllDuplicates()
  await f.flush()
  f.backend.snapshot.paused = true
  f.backend.releaseGets()
  await f.advance(1000)
  assert.equal(allChecks(f).length, 0, 'a paused check is not started from behind')
  assert.equal(f.app.duplicateCheckAllBusy, false)
  assert.equal(f.app.duplicateCheckAllError, 'Check is paused — resume it before checking all')
})

test('filter ID-set changes discard seen-only history, seed live IDs, and ignore a stale POST response', async t => {
  const f = await fixture(t, { videos: [video('outside'), video('seen', 'keep seen'), video('live', 'keep live'), video('unseen', 'keep unseen')] })
  await f.ready()
  f.backend.checkPlans.push({ hold: true })
  const offOutside = f.app.registerVisibleDuplicateVideo('outside')
  const offSeen = f.app.registerVisibleDuplicateVideo('seen')
  const offLive = f.app.registerVisibleDuplicateVideo('live')
  await f.advance(200)
  assert.equal(f.checks.length, 1)
  const old = f.checks[0]
  offOutside()
  offSeen()
  f.app.setFilter('searchQuery', 'keep')
  await f.flush()
  assert.equal(old.signal.aborted, true, 'Changing the selection must invalidate the old batch')
  const postsBefore = f.backend.calls.filter(call => !['get', 'refresh', 'getVideos'].includes(call.kind)).length
  await f.advance(1000)
  // The searchQuery change now legitimately fires a debounced getVideos query
  // fetch; the lock under test is on the duplicates POST, so those are exempt.
  assert.equal(f.backend.calls.filter(call => !['get', 'refresh', 'getVideos'].includes(call.kind)).length, postsBefore,
    'An aborted but unsettled POST must retain the lock')
  old.resolve({ generation: 'obsolete-response' })
  await f.flush()
  assert.equal(f.app.duplicateQueueError, null, 'A stale response must not become a current-scope generation error')
  await f.advance(400)
  assert.notEqual(f.app.duplicateScan.generation, 'obsolete-response')
  assert.deepEqual([...f.scopes.at(-1).input.videoIds].sort(), ['live', 'seen', 'unseen'])
  assertCheckedExactly(f.checks.slice(1), ['live'])
  offLive()
  f.app.clearFilters()
  await f.flush()
  await f.advance(1000)
  assert.equal(f.checks.length, 2, 'Returning to an earlier scope must not resurrect its old seen-only history')
})

test('double thumbnail registrations retain visibility until the last idempotent cleanup', async t => {
  const f = await fixture(t, { videos: [video('shared', 'keep shared'), video('unseen', 'keep unseen'), video('outside')] })
  await f.ready()
  const first = f.app.registerVisibleDuplicateVideo('shared')
  const second = f.app.registerVisibleDuplicateVideo('shared')
  first()
  first()
  f.app.setFilter('searchQuery', 'keep')
  await f.flush()
  await f.advance(1000)
  assertCheckedExactly(f.checks, ['shared'])
  second()
  second()
  f.app.clearFilters()
  await f.flush()
  await f.advance(1000)
  assertCheckedExactly(f.checks, ['shared'])
})

test('same-scope pause/resume reset preserves offscreen history for the resumed generation', async t => {
  const f = await fixture(t)
  await f.ready()
  f.preview('a')
  await f.advance(200)
  assertCheckedExactly(f.checks, ['a'])
  await f.app.setDuplicateScanPaused(true)
  await f.flush()
  assert.equal(f.app.duplicateScan.paused, true)
  // Metadata and display changes leave the actual selection ID set unchanged.
  await f.app.updateVideoMeta('a', { rating: 3 })
  f.app.setSortDirection('asc')
  await f.flush()
  f.backend.scopePlans.push({ result: { generation: 'g2', paused: false } })
  await f.app.setDuplicateScanPaused(false)
  await f.flush()
  assert.equal(f.app.duplicateScan.paused, false)
  assert.ok(f.scopes.some(call => call.input.resume === true))
  await f.advance(1000)
  assertCheckedExactly(f.checks.filter(call => call.input.generation === 'g2'), ['a'])
  await f.advance(60000)
  assert.equal(f.checks.length, 2)
})

for (const conflict of ['HTTP 409', 'changed-generation response']) {
  test(`${conflict} replays submitted and pending offscreen IDs after a metadata generation change`, async t => {
    const f = await fixture(t)
    await f.ready()
    f.preview('a')
    await f.advance(200)
    assertCheckedExactly(f.checks, ['a'])
    f.backend.checkPlans.push({ hold: true })
    const unregister = f.app.registerVisibleDuplicateVideo('b')
    await f.advance(200)
    assert.equal(f.checks.length, 2)
    unregister()
    await f.app.updateVideoMeta('a', { rating: 4 })
    await f.flush()
    f.backend.snapshot.generation = 'g2'
    if (conflict === 'HTTP 409') f.checks[1].reject(new ApiError('generation changed', 409))
    else f.checks[1].resolve({ generation: 'g2' })
    await f.flush()
    await f.advance(3000)
    assertCheckedExactly(f.checks.filter(call => call.input.generation === 'g2'), ['a', 'b'])
    assert.equal(f.app.duplicateQueueError, null)
    await f.advance(60000)
    assert.equal(f.checks.length, 3)
  })
}

function yearVideo(id, year, overrides = {}) {
  return { ...video(id), lastModified: Date.UTC(year, 5, 15), ...overrides }
}

async function duplicateFixture(t, videos, groups = []) {
  const f = await fixture(t, { videos, holdGets: true })
  f.backend.snapshot.groups = groups
  f.backend.releaseGets()
  await f.flush()
  await f.ready()
  return f
}

test('year totals stay library-wide while duplicate counts count live member IDs, including unknown dates', async t => {
  const f = await duplicateFixture(t, [
    yearVideo('a', 2023), yearVideo('b', 2023), yearVideo('c', 2023),
    yearVideo('unique-2023', 2023), yearVideo('survivor', 2023), yearVideo('singleton', 2023),
    yearVideo('d', 2024), yearVideo('unique-2024', 2024),
    { ...video('unknown-zero'), lastModified: 0 },
    { ...video('unknown-invalid'), lastModified: Number.NaN },
    { ...video('unknown-unique'), lastModified: 1e20 },
  ], [
    ['a', 'b', 'c', 'deleted'],
    ['d', 'unknown-zero', 'unknown-invalid'],
    ['survivor', 'deleted'], ['singleton'], ['deleted', 'stale'],
  ])
  const totals = { 2023: 6, 2024: 2, unknown: 3 }
  const members = { 2023: 3, 2024: 1, unknown: 2 }
  assert.equal(f.app.filters.duplicateYear, null)
  assert.deepEqual(clone(f.app.yearCounts), totals)
  assert.deepEqual(clone(f.app.yearDuplicateCounts), members, 'Count members, not groups or excess copies')
  assert.equal(f.app.duplicateScopeCount, 11)
  assert.equal(f.app.filteredVideos.length, 11, 'Duplicates do not restrict the default display')
  assert.deepEqual(Object.keys(f.app.duplicatesByVideoId).sort(), ['a', 'b', 'c', 'd', 'unknown-invalid', 'unknown-zero'],
    'A stale group needs at least two members still in the library')

  f.app.setFilter('duplicateYear', 'unknown')
  await f.flush()
  // The paged endpoint orders by (lastModified desc, id asc); among the
  // unknown-mtime rows the mtime tiebreak is unusable (0/NaN), so id asc wins.
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['unknown-invalid', 'unknown-zero'])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), members, 'Selecting a result year must not narrow the counts')
  assert.deepEqual(clone(f.app.yearCounts), totals)
  assert.equal(f.app.duplicateScopeCount, 11)

  f.app.setFilter('duplicateYear', '2023')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['a', 'b', 'c'])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), members)
})

test('duplicate results AND with base filters, whose scope and counts include nonduplicates and other years', async t => {
  const matching = { path: '/fixture/keep/file.mp4', tagIds: ['chosen'], meta: { ...video('template').meta, rating: 4 } }
  const f = await duplicateFixture(t, [
    yearVideo('keep-a', 2023, matching), yearVideo('keep-b', 2023, matching),
    yearVideo('keep-unique', 2023, matching), yearVideo('keep-2024', 2024, matching),
    yearVideo('skip-search', 2023, matching),
    yearVideo('keep-other-path', 2023, { ...matching, path: '/fixture/other/file.mp4' }),
    yearVideo('keep-other-tag', 2023, { ...matching, tagIds: [] }),
    yearVideo('keep-other-rating', 2023, { ...matching, meta: { ...matching.meta, rating: 0 } }),
  ], [
    ['keep-a', 'skip-search'], ['keep-b', 'keep-other-path'],
    ['keep-2024', 'keep-other-tag', 'keep-other-rating'],
  ])
  const totals = { 2023: 7, 2024: 1 }
  f.app.setFilter('searchQuery', 'KEEP')
  f.app.setFilter('selectedPath', '/fixture/keep/')
  f.app.setFilter('selectedTagIds', ['chosen'])
  f.app.setFilter('rating', 4)
  f.app.setFilter('duplicateYear', '2023')
  await f.advance(1000)
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['keep-a', 'keep-b'])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 2, 2024: 1 },
    'A confirmed member still counts when its duplicate partner is outside the base filters')
  assert.equal(f.app.duplicateScopeCount, 4)
  assert.deepEqual(f.scopes.at(-1).input.videoIds, ['keep-2024', 'keep-a', 'keep-b', 'keep-unique'])
  assert.deepEqual(clone(f.app.yearCounts), totals)

  f.app.setFilter('year', '2024')
  await f.advance(1000)
  assert.equal(f.app.filters.duplicateYear, '2023', 'The generic API does not perform the UI-only result-filter clearing')
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), [])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2024: 1 }, 'Ordinary year is part of the base count scope')
  assert.equal(f.app.duplicateScopeCount, 1)
  assert.deepEqual(f.scopes.at(-1).input.videoIds, ['keep-2024'])
  assert.deepEqual(clone(f.app.yearCounts), totals)

  f.app.setFilter('duplicateYear', '2024')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['keep-2024'])
  f.app.clearFilters()
  await f.advance(1000)
  assert.equal(f.app.filters.duplicateYear, null)
  assert.equal(f.app.filters.year, null)
  assert.equal(f.app.filters.searchQuery, '')
  assert.equal(f.app.filters.selectedPath, null)
  assert.deepEqual(Array.from(f.app.filters.selectedTagIds), [])
  assert.equal(f.app.filters.rating, null)
  assert.equal(f.app.filteredVideos.length, 8)
  assert.equal(f.app.duplicateScopeCount, 8)
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 6, 2024: 1 })
  assert.deepEqual(clone(f.app.yearCounts), totals)
})

const tagFixtureTags = [
  { id: 't-trip', name: 'Japan Trip', color: 'red' },
  { id: 't-family', name: 'Family', color: 'blue' },
]

function taggedVideo(id, name, tagIds, meta = {}) {
  return { ...video(id, name), tagIds, meta: { ...video(id).meta, ...meta } }
}

test('search matches tags, person, country and scene, not just the filename', async t => {
  const f = await fixture(t, {
    tags: tagFixtureTags,
    videos: [
      video('by-name', 'GOPR7381.MP4'),
      taggedVideo('by-tag', 'unlabeled.mp4', ['t-trip']),
      taggedVideo('by-person', 'unlabeled.mp4', [], { person: 'Alice' }),
      taggedVideo('by-country', 'unlabeled.mp4', [], { country: 'France' }),
      taggedVideo('by-scene', 'unlabeled.mp4', [], { scene: 'Travel' }),
      video('unrelated'),
    ],
  })
  await f.ready()

  f.app.setFilter('searchQuery', 'GOPR7381')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['by-name'], 'filenames still match')

  f.app.setFilter('searchQuery', 'japan trip')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['by-tag'], 'tag names match')

  f.app.setFilter('searchQuery', 'alice')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['by-person'], 'person metadata matches')

  f.app.setFilter('searchQuery', 'france')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['by-country'], 'country metadata matches')

  f.app.setFilter('searchQuery', 'travel')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['by-scene'], 'scene metadata matches')
})

test('search falls back to pinyin matching for Chinese filenames and person labels', async t => {
  const f = await fixture(t, {
    videos: [
      video('cn-name', '你好世界.mp4'),
      taggedVideo('cn-person', 'vacation.mp4', [], { person: '周杰伦' }),
      video('latin'),
    ],
  })
  await f.ready()

  f.app.setFilter('searchQuery', 'nihao')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['cn-name'], 'full pinyin matches filenames')

  f.app.setFilter('searchQuery', 'NHSJ')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['cn-name'], 'pinyin initials match filenames case-insensitively')

  f.app.setFilter('searchQuery', 'zjl')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['cn-person'], 'pinyin initials match person labels')

  f.app.setFilter('searchQuery', 'zhoujielun')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['cn-person'], 'full pinyin matches person labels')

  f.app.setFilter('searchQuery', 'vacation')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['cn-person'], 'latin text still matches directly')
})

test('person filter selects exactly the labeled videos and reports per-person counts', async t => {
  const f = await fixture(t, {
    videos: [
      taggedVideo('alice-a', 'a.mp4', [], { person: 'Alice' }),
      taggedVideo('alice-b', 'b.mp4', [], { person: 'Alice' }),
      taggedVideo('bob', 'c.mp4', [], { person: 'Bob' }),
      video('unlabeled'),
    ],
  })
  await f.ready()
  assert.deepEqual(clone(f.app.personCounts), { Alice: 2, Bob: 1 })

  f.app.setFilter('person', 'Alice')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['alice-a', 'alice-b'])

  f.app.setFilter('person', 'Bob')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['bob'])

  f.app.setFilter('person', null)
  await f.flush()
  assert.equal(f.app.filteredVideos.length, 4)
})

test('multi-tag selection supports any and all match modes', async t => {
  const f = await fixture(t, {
    tags: tagFixtureTags,
    videos: [
      taggedVideo('both', 'both.mp4', ['t-trip', 't-family']),
      taggedVideo('only-trip', 'trip.mp4', ['t-trip']),
      taggedVideo('only-family', 'family.mp4', ['t-family']),
      video('none'),
    ],
  })
  await f.ready()
  assert.deepEqual(clone(f.app.tagCounts), { 't-trip': 2, 't-family': 2 })

  f.app.setFilter('selectedTagIds', ['t-trip', 't-family'])
  await f.flush()
  assert.equal(f.app.filters.tagMatch, 'any', 'matching starts in the inclusive mode')
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id).sort(), ['both', 'only-family', 'only-trip'])

  f.app.setFilter('tagMatch', 'all')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['both'])

  f.app.setFilter('selectedTagIds', ['t-family'])
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['both', 'only-family'],
    'a single tag matches the same way in either mode')

  f.app.clearFilters()
  await f.flush()
  assert.equal(f.app.filters.tagMatch, 'any', 'clearing filters resets the match mode')
  assert.equal(f.app.filteredVideos.length, 4)
})

test('duplicate-year display retains the selected sort field, direction, and default library order', async t => {
  const f = await duplicateFixture(t, [
    yearVideo('large', 2023, { size: 90 }), yearVideo('small', 2023, { size: 10 }),
    yearVideo('medium', 2023, { size: 50 }), yearVideo('other-year', 2024, { size: 20 }),
    yearVideo('unique', 2023, { size: 30 }),
  ], [['large', 'small', 'medium', 'other-year']])
  f.app.setSortField('size')
  f.app.setSortDirection('asc')
  f.app.setFilter('duplicateYear', '2023')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['small', 'medium', 'large'])
  assert.equal(f.app.sortField, 'size')
  assert.equal(f.app.sortDirection, 'asc')

  f.app.setSortDirection('desc')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['large', 'medium', 'small'])
  f.app.setFilter('duplicateYear', null)
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['large', 'medium', 'unique', 'other-year', 'small'])
  assert.equal(f.app.sortField, 'size')
  assert.equal(f.app.sortDirection, 'desc')

  f.app.setFilter('duplicateYear', '2023')
  f.app.setSortField('default')
  await f.flush()
  // Default view order is the paged endpoint's (lastModified desc, id asc):
  // the 2023 rows share one mtime, so they come out id-ascending.
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['large', 'medium', 'small'])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 3, 2024: 1 })
  assert.equal(f.app.duplicateScopeCount, 5)
})

test('switching or clearing only duplicateYear never changes scan scope, resets progress, or invalidates preview history', async t => {
  const f = await duplicateFixture(t, [
    yearVideo('a', 2023), yearVideo('b', 2023), yearVideo('c', 2024), yearVideo('unique', 2023),
  ], [['a', 'b', 'c']])
  Object.assign(f.backend.snapshot, { processed: 3, total: 4, failed: 1 })
  f.preview('a')
  await f.advance(200)
  assertCheckedExactly(f.checks, ['a'])
  assert.equal(f.app.duplicateScan.processed, 3, 'The post-check GET must load nonzero progress')
  f.backend.checkPlans.push({ hold: true })
  f.preview('b')
  await f.advance(200)
  assert.equal(f.checks.length, 2)
  const held = f.checks[1]
  const scan = clone(f.app.duplicateScan)
  const posts = f.backend.calls.filter(call => !['get', 'refresh'].includes(call.kind)).length
  const scopeCount = f.scopes.length

  for (const { year, ids, clear } of [
    { year: '2023', ids: ['a', 'b'] },
    { year: '2024', ids: ['c'] },
    { year: '2099', ids: [] },
    // duplicateYear null shows the whole library in paged-endpoint order:
    // 2024 (newest) first, then the 2023 rows by id.
    { year: null, ids: ['c', 'a', 'b', 'unique'] },
    { year: 'unknown', ids: [] },
    { year: null, ids: ['c', 'a', 'b', 'unique'], clear: true },
  ]) {
    if (clear) f.app.clearFilters()
    else f.app.setFilter('duplicateYear', year)
    await f.flush()
    assert.equal(f.app.filters.duplicateYear, year)
    assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ids)
    assert.equal(f.app.duplicateScopeBusy, false, 'Display-only changes must not request scope reconciliation')
    assert.equal(held.signal.aborted, false, 'A result filter must not invalidate an in-flight check')
    assert.deepEqual(clone(f.app.duplicateScan), scan, 'Generation, groups, and progress must survive result filtering')
    assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 2, 2024: 1 })
    assert.equal(f.app.duplicateScopeCount, 4)
    await f.advance(1000)
    assert.equal(f.backend.calls.filter(call => !['get', 'refresh'].includes(call.kind)).length, posts, 'No POST is caused by result filtering')
  }

  held.resolve()
  await f.flush()
  f.preview('a')
  f.preview('b')
  await f.advance(60000)
  assertCheckedExactly(f.checks, ['a', 'b'])
  assert.equal(f.scopes.length, scopeCount, 'No delayed scope POST is allowed after the held check settles')
  assert.deepEqual(clone(f.app.duplicateScan), scan)
  assert.equal(f.app.duplicateQueueError, null)
})

test('polling updates active duplicate-year results through empty, new, and stale groups without changing scope', async t => {
  const f = await duplicateFixture(t, [
    yearVideo('a', 2023), yearVideo('b', 2023), yearVideo('c', 2024), yearVideo('unique', 2023),
  ])
  f.app.setFilter('duplicateYear', '2023')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), [])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), {})
  const scopeCount = f.scopes.length
  const generation = f.app.duplicateScan.generation

  for (const { groups, ids, counts } of [
    { groups: [['a', 'b']], ids: ['a', 'b'], counts: { 2023: 2 } },
    { groups: [], ids: [], counts: {} },
    { groups: [['b', 'c', 'deleted'], ['a', 'stale'], ['unique']], ids: ['b'], counts: { 2023: 1, 2024: 1 } },
  ]) {
    f.backend.snapshot.groups = groups
    await f.advance(30000)
    assert.equal(f.app.filters.duplicateYear, '2023')
    assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ids)
    assert.deepEqual(clone(f.app.yearDuplicateCounts), counts)
    assert.deepEqual(clone(f.app.yearCounts), { 2023: 3, 2024: 1 })
    assert.equal(f.app.duplicateScopeCount, 4)
    assert.equal(f.app.duplicateScan.generation, generation)
    assert.equal(f.scopes.length, scopeCount)
    assert.equal(f.checks.length, 0, 'Result filtering must not implicitly check all or preview unseen IDs')
  }
  assert.deepEqual(Object.keys(f.app.duplicatesByVideoId).sort(), ['b', 'c'])
  f.app.setFilter('duplicateYear', '2024')
  await f.flush()
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['c'])
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 1, 2024: 1 })
})

test('pause/resume uses the full base scope even when duplicate-year display is empty', async t => {
  const f = await duplicateFixture(t, [
    yearVideo('keep-a', 2023), yearVideo('keep-b', 2023),
    yearVideo('keep-unique', 2024), yearVideo('outside', 2023),
  ], [['keep-a', 'keep-b']])
  const baseIds = ['keep-a', 'keep-b', 'keep-unique']
  const initialScopeCount = f.scopes.length
  f.app.setFilter('searchQuery', 'keep')
  await f.advance(1000)
  f.preview('keep-unique')
  await f.advance(200)
  assertCheckedExactly(f.checks, ['keep-unique'])
  f.app.setFilter('duplicateYear', '2099')
  await f.advance(1000)
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), [])
  assert.equal(f.app.duplicateScopeCount, 3)
  assert.deepEqual(clone(f.app.yearDuplicateCounts), { 2023: 2 })

  await f.app.setDuplicateScanPaused(true)
  await f.flush()
  assert.equal(f.app.duplicateScan.paused, true)
  assert.equal(f.backend.calls.filter(call => call.kind === 'pause').length, 1)
  f.backend.scopePlans.push({ result: { generation: 'g2', paused: false } })
  await f.app.setDuplicateScanPaused(false)
  await f.flush()
  const resumes = f.scopes.filter(call => call.input.resume === true)
  assert.equal(resumes.length, 1, 'An empty display must not prevent resuming a nonempty base scope')
  assert.deepEqual(resumes[0].input, { generation: 'g1', videoIds: baseIds, resume: true })
  await f.advance(1000)
  assert.equal(f.app.duplicateScan.paused, false)
  assert.equal(f.app.duplicateScan.generation, 'g2')
  assert.equal(f.app.duplicateScopeBusy, false)
  assert.equal(f.app.filters.duplicateYear, '2099')
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), [])
  assert.equal(f.app.duplicateScopeCount, 3)
  assertCheckedExactly(f.checks.filter(call => call.input.generation === 'g2'), ['keep-unique'])
  for (const call of f.scopes.slice(initialScopeCount)) {
    assert.deepEqual(call.input.videoIds, baseIds, 'Scope reconciliation must never use the empty displayed set')
  }
})

async function tagFixture(t) {
  const f = await fixture(t, {
    tags: [
      { id: 'shared', name: 'Original', color: '#123456' },
      { id: 'other', name: 'Other', color: '#654321' },
    ],
    videos: [
      { ...video('a'), tagIds: ['shared', 'other'] },
      { ...video('b'), tagIds: ['shared'] },
      { ...video('c'), tagIds: ['other'] },
    ],
  })
  f.app.setFilter('selectedTagIds', ['shared'])
  await f.ready()
  return f
}

function tagState(f) {
  return clone({
    tags: f.app.tags, videos: f.app.videos, filters: f.app.filters,
    filteredIds: Array.from(f.app.filteredVideos, item => item.id),
  })
}

test('addTag returns the server Tag and appends it without assigning any video', async t => {
  const f = await tagFixture(t)
  const before = tagState(f)
  const videos = f.app.videos
  const filters = f.app.filters
  const tagGets = f.backend.tagGets
  const serverTag = { id: 'server-created-42', name: 'Server name', color: '#ABCDEF' }
  f.backend.createTagPlans.push({ hold: true })
  const pending = f.app.addTag('Requested name', '#abcdef')
  await f.flush()
  assert.deepEqual(tagState(f), before, 'Creation must wait for the server response')
  const call = f.backend.calls.find(call => call.kind === 'createTag')
  assert.deepEqual(call.input, { name: 'Requested name', color: '#abcdef' })
  call.resolve(serverTag)
  const created = await pending
  await f.flush()
  assert.deepEqual(created, serverTag, 'Return the authoritative server ID, name, and color')
  assert.equal(f.app.tags.at(-1), created, 'Store the returned Tag itself')
  assert.deepEqual(tagState(f), { ...before, tags: [...before.tags, serverTag] })
  assert.equal(f.app.videos, videos)
  assert.equal(f.app.filters, filters)
  assert.equal(f.backend.tagGets, tagGets, 'Creation must not refresh the tag list')
  assert.equal(f.backend.calls.filter(call => call.kind === 'updateVideoTags').length, 0)
})

test('overlapping addTag responses append to current state without losing intervening changes', async t => {
  const f = await tagFixture(t)
  const before = tagState(f)
  const tagGets = f.backend.tagGets
  const firstTag = { id: 'server-first', name: 'First', color: '#111111' }
  const secondTag = { id: 'server-second', name: 'Second', color: '#222222' }
  f.backend.createTagPlans.push({ hold: true }, { hold: true })
  const addTag = f.app.addTag
  const first = addTag(firstTag.name, firstTag.color)
  const second = addTag(secondTag.name, secondTag.color)
  f.app.setViewMode('list')
  await f.flush()
  assert.deepEqual(tagState(f), before)
  const calls = f.backend.calls.filter(call => call.kind === 'createTag')
  assert.equal(calls.length, 2)
  calls[1].resolve(secondTag)
  assert.deepEqual(await second, secondTag)
  await f.flush()
  assert.deepEqual(tagState(f), { ...before, tags: [...before.tags, secondTag] })
  calls[0].resolve(firstTag)
  assert.deepEqual(await first, firstTag)
  await f.flush()
  assert.deepEqual(tagState(f), { ...before, tags: [...before.tags, secondTag, firstTag] })
  assert.equal(f.app.viewMode, 'list')
  assert.equal(f.backend.tagGets, tagGets)
})

test('updateTag uses the rename/color response while preserving IDs, assignments, and filter selection', async t => {
  const f = await tagFixture(t)
  const before = tagState(f)
  const videos = f.app.videos
  const filters = f.app.filters
  const otherTag = f.app.tags[1]
  const tagGets = f.backend.tagGets
  const serverTag = { id: 'shared', name: 'Server rename', color: '#AABBCC' }
  f.backend.updateTagPlans.push({ hold: true })
  const pending = f.app.updateTag('shared', 'Requested rename', '#aabbcc')
  await f.flush()
  assert.deepEqual(tagState(f), before, 'Editing must wait for the server response')
  const call = f.backend.calls.find(call => call.kind === 'updateTag')
  assert.deepEqual(call.input, { id: 'shared', name: 'Requested rename', color: '#aabbcc' })
  call.resolve(serverTag)
  await pending
  await f.flush()
  assert.deepEqual(tagState(f), { ...before, tags: [serverTag, before.tags[1]] })
  assert.deepEqual(Array.from(f.app.tags, tag => tag.id), before.tags.map(tag => tag.id))
  assert.equal(f.app.tags[1], otherTag, 'An unrelated tag must not be replaced')
  assert.equal(f.app.videos, videos)
  assert.equal(f.app.filters, filters)
  assert.equal(f.backend.tagGets, tagGets, 'Editing must not issue a refreshTags GET')
  assert.equal(f.backend.calls.filter(call => call.kind === 'updateVideoTags').length, 0)
})

test('updateVideoTags waits for PUT and changes only the selected video tagIds', async t => {
  const f = await tagFixture(t)
  const before = tagState(f)
  const videos = f.app.videos
  const tags = f.app.tags
  const filters = f.app.filters
  const tagGets = f.backend.tagGets
  f.backend.videoTagPlans.push({ hold: true })
  const pending = f.app.updateVideoTags('a', ['other'])
  await f.flush()
  assert.deepEqual(tagState(f), before, 'Assignments must not change before PUT succeeds')
  const call = f.backend.calls.find(call => call.kind === 'updateVideoTags')
  assert.deepEqual(call.input, { videoId: 'a', tagIds: ['other'] })
  call.resolve()
  await pending
  await f.flush()
  assert.deepEqual(tagState(f), {
    ...before,
    videos: before.videos.map(item => item.id === 'a' ? { ...item, tagIds: ['other'] } : item),
    filteredIds: ['b'],
  })
  assert.notEqual(f.app.videos[0], videos[0])
  assert.equal(f.app.videos[1], videos[1], 'A video sharing the removed tag must remain untouched')
  assert.equal(f.app.videos[2], videos[2], 'A video sharing the retained tag must remain untouched')
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters)
  assert.equal(f.backend.tagGets, tagGets)
})

for (const operation of [
  {
    name: 'createTag', plans: 'createTagPlans',
    invoke: app => app.addTag('Retry created', '#112233'),
    input: { name: 'Retry created', color: '#112233' },
    response: { id: 'server-retry', name: 'Retry created', color: '#112233' },
    expected: (before, tag) => ({ ...before, tags: [...before.tags, tag] }),
  },
  {
    name: 'updateTag', plans: 'updateTagPlans',
    invoke: app => app.updateTag('shared', 'Retry renamed', '#334455'),
    input: { id: 'shared', name: 'Retry renamed', color: '#334455' },
    response: { id: 'shared', name: 'Retry renamed', color: '#334455' },
    expected: (before, tag) => ({ ...before, tags: [tag, before.tags[1]] }),
  },
  {
    name: 'updateVideoTags', plans: 'videoTagPlans',
    invoke: app => app.updateVideoTags('a', []),
    input: { videoId: 'a', tagIds: [] },
    response: { id: 'a', tagIds: [] },
    expected: before => ({
      ...before,
      videos: before.videos.map(item => item.id === 'a' ? { ...item, tagIds: [] } : item),
      filteredIds: ['b'],
    }),
  },
]) {
  test(`${operation.name} propagates failure without state mutation and allows a successful retry`, async t => {
    const f = await tagFixture(t)
    const before = tagState(f)
    const tags = f.app.tags
    const videos = f.app.videos
    const filters = f.app.filters
    const tagGets = f.backend.tagGets
    const failure = new ApiError(`${operation.name} unavailable`, 503)
    f.backend[operation.plans].push({ hold: true }, { hold: true })
    const pending = operation.invoke(f.app)
    await f.flush()
    assert.deepEqual(tagState(f), before, 'A pending request must leave state unchanged')
    const failedCall = f.backend.calls.find(call => call.kind === operation.name)
    assert.deepEqual(failedCall.input, operation.input)
    const rejected = assert.rejects(pending, error => error === failure, 'Propagate the original API error')
    failedCall.reject(failure)
    await rejected
    await f.flush()
    assert.deepEqual(tagState(f), before, 'A rejected request must leave state unchanged')
    assert.equal(f.app.tags, tags)
    assert.equal(f.app.videos, videos)
    assert.equal(f.app.filters, filters)

    const retry = operation.invoke(f.app)
    await f.flush()
    assert.deepEqual(tagState(f), before, 'Retry must also wait for server success')
    const calls = f.backend.calls.filter(call => call.kind === operation.name)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].input, operation.input)
    calls[1].resolve(operation.response)
    const result = await retry
    await f.flush()
    if (operation.name === 'createTag') assert.deepEqual(result, operation.response)
    assert.deepEqual(tagState(f), operation.expected(before, operation.response))
    assert.equal(f.backend.tagGets, tagGets, 'Neither failure nor retry may trigger a tag refresh')
  })
}

async function classificationFixture(t) {
  const meta = {
    rating: 1, country: 'Japan', scene: 'Daily', person: 'Before',
    resolution: '720p', orientation: 'landscape', durationCategory: '1-5min',
    width: 1280, height: 720, duration: 90, device: 'Fixture camera',
    cover: { version: 1, shotIndex: 2, shotVersion: 3 },
  }
  const f = await fixture(t, {
    tags: [
      { id: 'shared', name: 'Shared', color: '#123456' },
      { id: 'other', name: 'Other', color: '#654321' },
    ],
    videos: [
      { ...video('a'), tagIds: ['shared', 'other'], meta: clone(meta) },
      { ...video('b'), tagIds: ['shared'], meta: clone(meta) },
      { ...video('c'), tagIds: ['other'] },
    ],
  })
  f.app.setFilter('selectedTagIds', ['shared'])
  await f.ready()
  f.stateUpdates.length = 0
  f.commits.length = 0
  return f
}

function classificationSnapshot(app) {
  return clone({
    videos: app.videos, tags: app.tags, filters: app.filters,
    filteredIds: Array.from(app.filteredVideos, item => item.id),
    counts: {
      country: app.countryCounts, scene: app.sceneCounts, rating: app.ratingCounts,
      resolution: app.resolutionCounts, orientation: app.orientationCounts,
      duration: app.durationCounts, person: app.personCounts,
    },
  })
}

function classificationCalls(f) {
  assert.equal(f.backend.calls.filter(call => ['updateVideoTags', 'updateVideoMeta'].includes(call.kind)).length, 0,
    'Classification must not fall back to separate tag or metadata requests')
  return f.backend.calls.filter(call => call.kind === 'updateVideoClassification')
}

test('classification saves atomically from the authoritative response and recomputes counts and selected-tag results', async t => {
  const f = await classificationFixture(t)
  const before = classificationSnapshot(f.app)
  const { videos, tags, filters } = f.app
  const tagGets = f.backend.tagGets
  const tagChanges = Object.freeze({ addedTagIds: Object.freeze(['other', 'other']), removedTagIds: Object.freeze([]) })
  const meta = Object.freeze({ country: 'Requested country', scene: 'Requested scene', rating: 4 })
  const response = {
    id: 'a', tagIds: ['other'],
    meta: {
      rating: 5, country: 'France', scene: 'Travel', person: 'Server person',
      resolution: '4K', orientation: 'portrait', durationCategory: '10-30min',
      width: 2160, height: 3840, duration: 900,
      cover: { version: 4, shotIndex: 5, shotVersion: 6 },
      // No device: a full response must replace, not merge with, stale metadata.
    },
  }
  assert.deepEqual(before.filteredIds, ['a', 'b'])
  assert.deepEqual(before.counts, {
    country: { Japan: 2 }, scene: { Daily: 2 },
    rating: { 0: 1, 1: 2, 2: 0, 3: 0, 4: 0, 5: 0 },
    resolution: { '720p': 2 }, orientation: { landscape: 2 },
    duration: { '1-5min': 2 }, person: { Before: 2 },
  })
  f.backend.classificationPlans.push({ hold: true })
  const pending = f.app.updateVideoClassification('a', tagChanges, meta)
  await f.advance(30000)
  const calls = classificationCalls(f)
  assert.equal(calls.length, 1, 'Exactly one classification request per save')
  assert.equal(calls[0].settled, false)
  assert.deepEqual(calls[0].input, { videoId: 'a', tagChanges, meta },
    'Forward only the tag increments and sparse edited metadata, not a stale full-video snapshot')
  assert.deepEqual(classificationSnapshot(f.app), before, 'Neither tags nor metadata may change while the response is held')
  assert.equal(f.app.videos, videos)
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters)
  assert.equal(f.stateUpdates.filter(update => update.previous?.videos).length, 0)
  for (const commit of f.commits) assert.deepEqual(classificationSnapshot(commit), before)
  const commitStart = f.commits.length

  calls[0].resolve(response)
  await pending
  await f.flush()
  const expected = {
    ...before,
    videos: [{ ...before.videos[0], tagIds: response.tagIds, meta: response.meta }, ...before.videos.slice(1)],
    filteredIds: ['b'],
    counts: {
      country: { Japan: 1, France: 1 }, scene: { Daily: 1, Travel: 1 },
      rating: { 0: 1, 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 },
      resolution: { '720p': 1, '4K': 1 }, orientation: { landscape: 1, portrait: 1 },
      duration: { '1-5min': 1, '10-30min': 1 }, person: { Before: 1, 'Server person': 1 },
    },
  }
  assert.deepEqual(classificationSnapshot(f.app), expected,
    'Counts stay library-wide even though the saved video leaves the selected-tag results')
  assert.ok(f.commits.length > commitStart, 'The successful response must become visible')
  for (const commit of f.commits.slice(commitStart)) {
    assert.deepEqual(classificationSnapshot(commit), expected, 'No committed render may contain a partial classification')
  }
  const updates = f.stateUpdates.filter(update => update.previous?.videos)
  assert.equal(updates.length, 1, 'Batching must not conceal separate tag and metadata state updates')
  assert.equal(updates[0].functional, true)
  assert.equal(updates[0].previous.videos, videos)
  assert.equal(updates[0].next.videos, f.app.videos)
  assert.notEqual(f.app.videos, videos)
  assert.notEqual(f.app.videos[0], videos[0])
  assert.equal(f.app.videos[1], videos[1])
  assert.equal(f.app.videos[2], videos[2])
  assert.deepEqual(clone(videos), before.videos, 'Do not mutate any previous video or nested metadata')
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters)
  assert.equal(f.app.filters.selectedTagIds, filters.selectedTagIds)
  assert.equal(f.backend.tagGets, tagGets)
  assert.equal(classificationCalls(f).length, 1)
})

test('overlapping classification saves preserve intervening video, filter, and display changes', async t => {
  const f = await classificationFixture(t)
  const original = f.app.videos
  const tags = f.app.tags
  const save = f.app.updateVideoClassification
  f.backend.classificationPlans.push({ hold: true }, { hold: true })
  const first = save('a', { addedTagIds: ['shared'], removedTagIds: ['other'] }, {})
  const second = save('b', { addedTagIds: ['other'], removedTagIds: ['shared'] }, { country: 'Canada' })
  f.app.setFilter('selectedTagIds', ['other'])
  f.app.setViewMode('list')
  await f.flush()
  const filters = f.app.filters
  const calls = classificationCalls(f)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].input, { videoId: 'a', tagChanges: { addedTagIds: ['shared'], removedTagIds: ['other'] }, meta: {} }, 'Tag-only edits keep metadata sparse')
  assert.deepEqual(calls[1].input, { videoId: 'b', tagChanges: { addedTagIds: ['other'], removedTagIds: ['shared'] }, meta: { country: 'Canada' } })
  assert.equal(f.app.videos, original)
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['a', 'c'])
  f.stateUpdates.length = 0

  const secondResponse = { id: 'b', tagIds: ['other'], meta: { ...clone(original[1].meta), country: 'Canada' } }
  calls[1].resolve(secondResponse)
  await second
  await f.flush()
  const savedB = f.app.videos[1]
  assert.deepEqual(clone(savedB), { ...clone(original[1]), tagIds: secondResponse.tagIds, meta: secondResponse.meta })
  assert.equal(f.app.videos[0], original[0], 'The first request is still pending')
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['a', 'b', 'c'])

  const firstResponse = { id: 'a', tagIds: ['shared'], meta: { ...clone(original[0].meta), duration: 123, person: 'Server refreshed' } }
  calls[0].resolve(firstResponse)
  await first
  await f.flush()
  assert.deepEqual(clone(f.app.videos[0]), { ...clone(original[0]), tagIds: firstResponse.tagIds, meta: firstResponse.meta })
  assert.equal(f.app.videos[1], savedB, 'The later response must not overwrite another completed save')
  assert.equal(f.app.videos[2], original[2])
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters, 'Use current state, not the filters captured when the request started')
  assert.equal(f.app.viewMode, 'list')
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['b', 'c'])
  const updates = f.stateUpdates.filter(update => update.previous?.videos)
  assert.equal(updates.length, 2)
  assert.ok(updates.every(update => update.functional), 'Each response uses one functional update')
  assert.equal(classificationCalls(f).length, 2)
})

test('classification rejection preserves state and counts, and retry accepts empty tags and sparse cleared metadata', async t => {
  const f = await classificationFixture(t)
  const before = classificationSnapshot(f.app)
  const { videos, tags, filters } = f.app
  const tagGets = f.backend.tagGets
  const meta = { rating: 0, country: '' }
  const failure = new ApiError('Classification unavailable', 503)
  f.backend.classificationPlans.push({ hold: true }, { hold: true })
  const pending = f.app.updateVideoClassification('a', { addedTagIds: [], removedTagIds: [] }, meta)
  await f.flush()
  const calls = classificationCalls(f)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].input, { videoId: 'a', tagChanges: { addedTagIds: [], removedTagIds: [] }, meta })
  assert.deepEqual(classificationSnapshot(f.app), before)
  const rejected = assert.rejects(pending, error => error === failure, 'Propagate the original API rejection')
  calls[0].reject(failure)
  await rejected
  await f.advance(30000)
  assert.deepEqual(classificationSnapshot(f.app), before)
  assert.equal(f.app.videos, videos)
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters)
  assert.equal(f.stateUpdates.filter(update => update.previous?.videos).length, 0)
  assert.equal(classificationCalls(f).length, 1, 'A failed classification must not automatically resubmit')

  const retry = f.app.updateVideoClassification('a', { addedTagIds: [], removedTagIds: [] }, meta)
  await f.flush()
  assert.deepEqual(classificationSnapshot(f.app), before, 'Retry also waits for its response')
  const retriedCalls = classificationCalls(f)
  assert.equal(retriedCalls.length, 2)
  assert.deepEqual(retriedCalls[1].input, calls[0].input)
  const response = { id: 'a', tagIds: [], meta: { ...before.videos[0].meta, rating: 0, country: '' } }
  retriedCalls[1].resolve(response)
  await retry
  await f.flush()
  assert.deepEqual(classificationSnapshot(f.app), {
    ...before,
    videos: [{ ...before.videos[0], tagIds: [], meta: response.meta }, ...before.videos.slice(1)],
    filteredIds: ['b'],
    counts: {
      ...before.counts, country: { Japan: 1 },
      rating: { 0: 2, 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 },
    },
  })
  const updates = f.stateUpdates.filter(update => update.previous?.videos)
  assert.equal(updates.length, 1)
  assert.equal(updates[0].functional, true)
  assert.equal(f.app.videos[1], videos[1])
  assert.equal(f.app.videos[2], videos[2])
  assert.deepEqual(clone(videos), before.videos)
  assert.equal(f.app.tags, tags)
  assert.equal(f.app.filters, filters)
  assert.equal(f.backend.tagGets, tagGets)
  assert.equal(classificationCalls(f).length, 2)
})

test('windowed library: refresh fetches one page, loadMore appends page by page', async t => {
  const ids = Array.from({ length: 1200 }, (_, index) => `v${String(index).padStart(4, '0')}`)
  const f = await fixture(t, { videos: ids.map(id => video(id)) })
  assert.equal(f.app.videos.length, 500, 'The first refresh must paint only one window')
  assert.equal(f.app.videosFullyLoaded, false)
  assert.equal(f.app.videos[0].id, 'v0000')
  await f.app.loadMoreVideos()
  await f.flush()
  assert.equal(f.app.videos.length, 1000)
  assert.equal(f.app.videosFullyLoaded, false)
  await f.app.loadMoreVideos()
  await f.flush()
  assert.equal(f.app.videos.length, 1200, 'The final page completes the library')
  assert.equal(f.app.videosFullyLoaded, true)
  assert.equal(new Set(f.app.videos.map(v => v.id)).size, 1200, 'Appended pages must not duplicate rows')
  const got = f.app.videos.map(v => v.id)
  assert.deepEqual(clone(got), ids, 'Cursor order (id asc within equal mtime) must be exact')
  await f.app.loadMoreVideos()
  await f.flush()
  assert.equal(f.app.videos.length, 1200, 'Loading past the end is a no-op')
})

test('concurrent loadMore callers share one in-flight page fetch', async t => {
  const ids = Array.from({ length: 1200 }, (_, index) => `v${String(index).padStart(4, '0')}`)
  const f = await fixture(t, { videos: ids.map(id => video(id)) })
  const pageRequests = () => f.backend.calls.filter(call => call.kind === 'getVideos')
  await Promise.all([f.app.loadMoreVideos(), f.app.loadMoreVideos()])
  await f.flush()
  assert.equal(f.app.videos.length, 1000, 'One shared fetch appends exactly one page')
  assert.ok(pageRequests().length <= 3, `Expected at most 3 getVideos calls (initial + shared page), got ${pageRequests().length}`)
})

test('query mode: filter criteria debounce-fetch the server query and replace the window', async t => {
  const ids = Array.from({ length: 1200 }, (_, index) => `v${String(index).padStart(4, '0')}`)
  const f = await fixture(t, { videos: ids.map(id => video(id)) })
  const pageRequests = () => f.backend.calls.filter(call => call.kind === 'getVideos')
  const callsBefore = pageRequests().length

  f.app.setFilter('searchQuery', 'tokyo')
  await f.advance(50)
  const settledMidDebounce = pageRequests().filter(call => call.settled).length
  await f.advance(200)
  await f.flush()
  const queryCalls = pageRequests().slice(callsBefore)
  assert.equal(queryCalls.length, 1, 'One debounced query request after the criteria settle')
  // Field-wise comparison: the criteria object crosses the VM realm, so a
  // prototype-strict deepEqual would fail on identical shapes.
  assert.equal(queryCalls[0].input.query.searchQuery, 'tokyo', 'Query criteria must reach getVideos')
  assert.equal(Object.keys(queryCalls[0].input.query).length, 1)
  assert.equal(f.app.queryTotal, 1200, 'queryTotal mirrors the server filtered total')
  assert.equal(f.app.videos.length, 500, 'The query window replaces the grid (no full-library download)')
  assert.equal(f.app.videosFullyLoaded, false, 'The filtered window can still page')
  assert.equal(settledMidDebounce, pageRequests().filter(call => call.settled).length - 1,
    'The debounce window itself must not have fired a request')

  // loadMore carries the same query criteria and the query cursor.
  const before = pageRequests().length
  await f.app.loadMoreVideos()
  await f.flush()
  const more = pageRequests()[before]
  assert.ok(more.input.cursor, 'loadMore in query mode pages the query cursor')
  assert.equal(more.input.query.searchQuery, 'tokyo')

  // Clearing the query returns to default browsing with a fresh plain page.
  const afterClear = pageRequests().length
  f.app.setFilter('searchQuery', '')
  await f.advance(300)
  await f.flush()
  const cleared = pageRequests().slice(afterClear)
  assert.ok(cleared.length > 0)
  assert.ok(cleared.every(call => !call.input.query), 'Leaving query mode fetches a plain page')
  assert.equal(f.app.queryTotal, null)
})

test('reviewed face merge forwards its token without resetting loaded video pages', async t => {
  const f = await fixture(t, { videos: Array.from({ length: 1200 }, (_, index) => video(`v${String(index).padStart(4, '0')}`)) })
  await f.app.loadMoreVideos()
  await f.flush()
  const videos = f.app.videos
  const pageRequests = f.backend.calls.filter(call => call.kind === 'getVideos').length
  await f.app.mergeFaceClusters('fragment', 'alice', 'reviewed-token')
  await f.flush()
  assert.deepEqual(f.backend.calls.find(call => call.kind === 'mergeFaceClusters').input, {
    sourceId: 'fragment', targetId: 'alice', previewToken: 'reviewed-token',
  })
  assert.equal(f.app.videos, videos)
  assert.equal(f.app.videos.length, 1000)
  assert.equal(f.backend.calls.filter(call => call.kind === 'getVideos').length, pageRequests)
  await f.app.loadMoreVideos()
  await f.flush()
  assert.equal(f.app.videos.length, 1200)
})

test('shuffle: the seed travels to the server and the client keeps the server order', async t => {
  const ids = Array.from({ length: 20 }, (_, index) => `v${String(index).padStart(2, '0')}`)
  const f = await fixture(t, { videos: ids.map(id => video(id)) })
  const before = f.backend.calls.filter(call => call.kind === 'getVideos').length

  f.app.reshuffle()
  await f.advance(200)
  await f.flush()

  const calls = f.backend.calls.filter(call => call.kind === 'getVideos').slice(before)
  assert.equal(calls.length, 1, 'one debounced query request after the seed changes')
  assert.equal(calls[0].input.query.shuffle, String(f.app.shuffleSeed >>> 0), 'the seed must reach the server')
  assert.equal(Object.hasOwn(calls[0].input.query, 'sort'), false, 'the random order replaces the sort')
  assert.ok(calls[0].input.query.shuffle !== undefined, 'the shuffle is a query criterion of its own')
  // The client must not reshuffle the window it received: the random order is
  // the server's, and it covers the whole scope rather than the loaded page.
  assert.deepEqual(clone(f.app.filteredVideos.map(v => v.id)), clone(f.app.videos.map(v => v.id)),
    'the loaded window keeps the order the server sent')
})
