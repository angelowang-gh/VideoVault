'use strict'

const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const sourcePath = path.join(__dirname, 'store.tsx')
// Read-only negative control: compile Git HEAD in memory, never replace store.tsx.
const sourceOverride = process.env.VIDEO_VAULT_STORE_TEST_SOURCE
assert.ok(sourceOverride === undefined || sourceOverride === 'HEAD', 'Only HEAD is supported as a source override')
const source = sourceOverride === 'HEAD'
  ? execFileSync('git', ['-C', path.resolve(__dirname, '../..'), 'show', 'HEAD:src/lib/store.tsx'], { encoding: 'utf8' })
  : fs.readFileSync(sourcePath, 'utf8')
const compiled = ts.transpileModule(source, {
  fileName: sourcePath,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
    esModuleInterop: true,
  },
}).outputText

const clone = value => JSON.parse(JSON.stringify(value))
const sameDeps = (a, b) => a !== undefined && b !== undefined
  && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

// Only React's provider/hook lifecycle is modeled here, not the duplicate queue.
// State updates are batched until flush; effects run after commit, with dependency
// comparison and cleanup before replacement/unmount. No DOM or child effects.
function createHooks() {
  const slots = []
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
    assert.ok(element.type.context, 'AppProvider must return its context provider')
    contextValue = element.props.value
    element.type.context.value = contextValue
    for (const { entry } of effects) entry.cleanup?.()
    for (const { entry, effect } of effects) entry.cleanup = effect()
  }
  return {
    react,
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
    snapshot: {
      groups: [], generation: 'g1', scope: 'filtered', libraryTotal: videos.length,
      running: false, paused: false, processed: 0, total: 0, failed: 0,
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
    getVideos: async () => ({ videos }),
    getScanPaths: async () => ['/fixture'],
    getFaces: async () => ({ clusters: [], processedVideoIds: [] }),
    getTags: async () => { backend.tagGets++; return clone(backend.tags) },
    createTag: (name, color) => request('createTag', { name, color }, null, backend.createTagPlans.shift(),
      () => ({ id: `server-tag-${backend.tags.length + 1}`, name, color }),
      result => { backend.tags.push(clone(result)) }),
    updateTag: (id, name, color) => request('updateTag', { id, name, color }, null, backend.updateTagPlans.shift(),
      () => ({ id, name, color }),
      result => { backend.tags = backend.tags.map(tag => tag.id === id ? clone(result) : tag) }),
    updateVideoTags: (videoId, tagIds) => request('updateVideoTags', { videoId, tagIds }, null, backend.videoTagPlans.shift(),
      () => ({ id: videoId, tagIds })),
    getCountries: async () => [], getScenes: async () => [], getPersons: async () => [],
    updateVideoMeta: async (id, patch) => ({ ...videos.find(item => item.id === id).meta, ...patch }),
    getVideoDuplicates: signal => request('get', {}, signal, { hold: backend.holdGets }, () => backend.snapshot),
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
    for (const call of backend.calls) if (call.kind === 'get' && !call.settled) call.resolve(backend.snapshot)
  }
  return backend
}

async function fixture(t, { videos = [video('a'), video('b'), video('c')], tags = [], holdGets = false } = {}) {
  const hooks = createHooks()
  const clock = createClock(() => hooks.flush())
  const backend = createApi(videos, clock, holdGets, tags)
  const errors = []
  const exports = {}
  const sandbox = {
    exports, module: { exports }, AbortController,
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    console: { error: (...args) => errors.push(args) },
    require(name) {
      if (name === 'react') return hooks.react
      if (name === './api') return { api: backend.api, ApiError }
      throw new Error(`Unexpected runtime import: ${name}`)
    },
  }
  vm.runInNewContext(compiled, sandbox, { filename: sourcePath })
  t.after(async () => {
    hooks.unmount()
    for (const call of backend.calls) if (!call.settled) call.reject(new Error('Fixture disposed'))
    await hooks.flush()
    assert.equal(clock.timers.size, 0, 'Unmount must clear provider timers')
    assert.deepEqual(errors, [], 'Fixture initialization must not hide provider errors')
    assert.ok(backend.peakPosts <= 1, 'Duplicate POSTs must be serial, even while aborted POSTs settle')
    for (const call of backend.calls.filter(call => call.kind === 'check')) {
      assert.equal(Object.hasOwn(call.input, 'all'), false, 'Previewing must never implicitly request all:true')
      assert.ok(Array.isArray(call.input.videoIds) && call.input.videoIds.length > 0 && call.input.videoIds.length <= 100,
        'Visible-check batches must contain between 1 and 100 IDs')
    }
  })
  hooks.mount(exports.AppProvider)
  await hooks.flush()
  return {
    backend, clock,
    get app() { return hooks.value },
    get checks() { return backend.calls.filter(call => call.kind === 'check') },
    get scopes() { return backend.calls.filter(call => call.kind === 'scope') },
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
    assert.ok(f.backend.calls.some(call => call.kind === 'get' && !call.settled && !call.signal.aborted), 'A state GET must actually be held')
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
  const postsBefore = f.backend.calls.filter(call => call.kind !== 'get').length
  await f.advance(1000)
  assert.equal(f.backend.calls.filter(call => call.kind !== 'get').length, postsBefore, 'An aborted but unsettled POST must retain the lock')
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
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['unknown-zero', 'unknown-invalid'])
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
  assert.deepEqual(Array.from(f.app.filteredVideos, item => item.id), ['large', 'small', 'medium'])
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
  const posts = f.backend.calls.filter(call => call.kind !== 'get').length
  const scopeCount = f.scopes.length

  for (const { year, ids, clear } of [
    { year: '2023', ids: ['a', 'b'] },
    { year: '2024', ids: ['c'] },
    { year: '2099', ids: [] },
    { year: null, ids: ['a', 'b', 'c', 'unique'] },
    { year: 'unknown', ids: [] },
    { year: null, ids: ['a', 'b', 'c', 'unique'], clear: true },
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
    assert.equal(f.backend.calls.filter(call => call.kind !== 'get').length, posts, 'No POST is caused by result filtering')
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
