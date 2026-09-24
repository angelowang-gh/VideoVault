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

function createApi(videos, clock, holdGets) {
  const backend = {
    calls: [], checkPlans: [], scopePlans: [], holdGets, activePosts: 0, peakPosts: 0,
    snapshot: {
      groups: [], generation: 'g1', scope: 'filtered', libraryTotal: videos.length,
      running: false, paused: false, processed: 0, total: 0, failed: 0,
    },
  }
  function request(kind, input, signal, plan, defaultResult, accept = () => {}) {
    const isPost = kind !== 'get'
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
    getTags: async () => [], getCountries: async () => [], getScenes: async () => [], getPersons: async () => [],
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

async function fixture(t, { videos = [video('a'), video('b'), video('c')], holdGets = false } = {}) {
  const hooks = createHooks()
  const clock = createClock(() => hooks.flush())
  const backend = createApi(videos, clock, holdGets)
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
