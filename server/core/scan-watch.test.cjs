'use strict'

// The library watcher must spend nothing on the sidecar photos a camera
// folder holds. chokidar 5 opened a native fs.watch for every non-ignored
// file at startup, and a real library with ~25k .jpg files kept the event
// loop busy for minutes: /api/health timed out, the process sat on one core
// and the log stayed empty. chokidar 6 no longer opens a handle per file but
// still stats and reports every non-ignored file, so the path filter is what
// protects both versions. These tests pin the filter itself, the options
// handed to chokidar, and the behaviour of the real watcher.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire, syncBuiltinESMExports } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')
const sourceDir = __dirname

// The paths module is the one dependency kept real: the filter has to agree
// with the scanner about what a video is.
let videoExtensions = null
function videos() {
  videoExtensions ??= (async () => {
    const built = await esbuild.build({
      entryPoints: [path.join(sourceDir, 'paths.ts')],
      bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false, logLevel: 'silent',
    })
    const mod = { exports: {} }
    vm.runInNewContext(built.outputFiles[0].text, {
      module: mod, exports: mod.exports, require: projectRequire, process, Buffer, URL,
      __filename: path.join(sourceDir, 'paths.ts'), __dirname: sourceDir,
    }, { filename: 'paths.ts' })
    return [...mod.exports.VIDEO_EXTENSIONS]
  })()
  return videoExtensions
}

// Bundles scan-watch.ts with its two heavy neighbours replaced by stubs. The
// watcher's behaviour depends on chokidar, the filter and one debounce timer,
// not on the database, and the stubs let a test read what the watcher asks
// the scan core to do. `chokidar` is whatever the caller provides: the real
// one, or a spy.
async function loadWatcher(t, { chokidar, scanPaths = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-scan-watch-'))
  const stubs = {
    '../data': 'export const defaultMeta = {}; export const loadData = () => __watchData',
    '../scan': [
      'export const forceScanRevalidate = new Set()',
      'export const scanCacheInvalidatedPaths = new Set()',
      'export const scanRevalidateStartedAt = new Map()',
      'export const scanDirectoryRaw = () => []',
      'export const invalidateScanCache = () => { __watchCalls.invalidations += 1 }',
      'export const scheduleScanRevalidate = dirPath => { __watchCalls.revalidations.push(dirPath) }',
    ].join('\n'),
  }
  const built = await esbuild.build({
    entryPoints: [path.join(sourceDir, 'scan', 'scan-watch.ts')],
    bundle: true, platform: 'node', format: 'cjs', target: 'es2022', packages: 'external', write: false, logLevel: 'silent',
    plugins: [{
      name: 'scan-watch-stubs',
      setup(build) {
        build.onResolve({ filter: /^\.\.\/(data|scan)$/ }, args => ({ path: args.path, namespace: 'scan-watch-stub' }))
        build.onLoad({ filter: /.*/, namespace: 'scan-watch-stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
      },
    }],
  })
  const calls = { revalidations: [], invalidations: 0 }
  const data = { scanPaths }
  const previousDataDir = process.env.VIDEOVAULT_DATA_DIR
  process.env.VIDEOVAULT_DATA_DIR = path.join(root, 'data')
  const mod = { exports: {} }
  try {
    vm.runInNewContext(built.outputFiles[0].text, {
      module: mod, exports: mod.exports,
      require: id => (id === 'chokidar' ? chokidar : projectRequire(id)),
      Buffer, URL, TextDecoder, TextEncoder, process, console,
      setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
      __watchCalls: calls, __watchData: data,
      __filename: path.join(sourceDir, 'scan', 'scan-watch.ts'), __dirname: path.join(sourceDir, 'scan'),
    }, { filename: 'scan-watch.ts', timeout: 10000 })
  } finally {
    if (previousDataDir === undefined) delete process.env.VIDEOVAULT_DATA_DIR
    else process.env.VIDEOVAULT_DATA_DIR = previousDataDir
  }
  // Persistent handles outlive the test unless they are closed first, and on
  // Windows an open handle keeps its directory from being removed.
  t.after(async () => {
    const watcher = mod.exports.libraryWatcher
    mod.exports.closeLibraryWatchers()
    await watcher?.close?.().catch(() => {})
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  return { api: mod.exports, calls, data, root }
}

test('the watch filter ignores sidecar files and keeps videos, directories and stat-less probes', async t => {
  const { api } = await loadWatcher(t)
  const ignored = api.isIgnoredLibraryWatchPath
  const file = { isFile: () => true, isDirectory: () => false }
  const directory = { isFile: () => false, isDirectory: () => true }

  for (const name of ['DCIM/GH010086.JPG', 'DCIM/IMG_0001.jpg', 'poster.png', 'clip.thm', 'clip.heic', 'clip.onnx', 'notes.txt', 'clip']) {
    assert.equal(ignored(name, file), true, `${name} is not a video`)
  }
  for (const extension of await videos()) {
    assert.equal(ignored(`clip${extension}`, file), false, `a ${extension} file is watched`)
    assert.equal(ignored(`CLIP${extension.toUpperCase()}`, file), false, 'the extension match ignores case')
  }
  for (const name of ['vacation.jpg', 'trip.2024', '.hidden', 'clip.mp4']) {
    assert.equal(ignored(name, directory), false, `the directory ${name} is watched`)
    assert.equal(ignored(name), false, `a probe of ${name} without stats passes`)
  }
  assert.equal(ignored('DCIM/GH010086.JPG'), false, 'without stats the type is not known yet, so the name alone never decides')
  for (const extension of api.DOWNLOAD_TEMP_EXTENSIONS) {
    assert.equal(ignored(`clip.mp4${extension}`, file), true, `${extension} stays ignored`)
    assert.equal(ignored(`clip.mp4${extension}`), true, `${extension} is ignored before the stats arrive`)
  }
})

test('the watcher starts with the filter and persistent handles, only once the server listens', async t => {
  const started = []
  const spy = {
    watch(paths, options) {
      const watcher = {
        paths, options, closed: 0,
        on() { return this },
        async close() { this.closed += 1 },
      }
      started.push(watcher)
      return watcher
    },
  }
  const { api } = await loadWatcher(t, { chokidar: spy })

  api.syncLibraryWatchers(['C:/lib'])
  assert.equal(started.length, 0, 'nothing is watched before the HTTP listener is up')

  api.markProductionListening()
  api.syncLibraryWatchers(['C:/lib'])
  api.syncLibraryWatchers(['C:/lib'])
  assert.equal(started.length, 1, 'the same roots are not watched twice')
  assert.deepEqual(started[0].paths, ['C:/lib'])
  assert.equal(started[0].options.persistent, true, 'handles stay persistent: shared, with their error listener')
  assert.equal(started[0].options.ignoreInitial, true)
  assert.equal(started[0].options.ignored, api.isIgnoredLibraryWatchPath, 'the sidecar filter is what chokidar is told to ignore')

  api.syncLibraryWatchers(['C:/lib', 'D:/more'])
  assert.equal(started.length, 2, 'other roots mean another watcher')
  assert.equal(started[0].closed, 1, 'and the previous one is closed')
  assert.deepEqual(started[1].paths, ['C:/lib', 'D:/more'])

  api.syncLibraryWatchers([])
  assert.equal(started.length, 2, 'no roots means no watcher')
  assert.equal(started[1].closed, 1)
  api.closeLibraryWatchers()
})

test('a real watcher spends nothing on photos and still reports a new video', { timeout: 30000 }, async t => {
  // Count every native handle chokidar opens. It binds fs.watch as a named
  // import, so the builtin's ESM exports are re-synced after the swap.
  const handles = []
  const realWatch = fs.watch
  fs.watch = function (target, ...rest) { handles.push(String(target)); return realWatch.call(fs, target, ...rest) }
  syncBuiltinESMExports()
  t.after(() => { fs.watch = realWatch; syncBuiltinESMExports() })

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-scan-watch-library-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const library = path.join(root, 'DCIM')
  // A folder that looks like a photo from its name.
  const nested = path.join(library, 'vacation.jpg')
  fs.mkdirSync(nested, { recursive: true })
  for (let index = 0; index < 600; index += 1) fs.writeFileSync(path.join(library, `G${String(index).padStart(6, '0')}.JPG`), '')
  fs.writeFileSync(path.join(library, 'clip one.mp4'), '')
  fs.writeFileSync(path.join(nested, 'clip two.MKV'), '')

  const { api, calls } = await loadWatcher(t, { chokidar: projectRequire('chokidar'), scanPaths: [library] })
  const reported = []
  api.markProductionListening()
  api.syncLibraryWatchers([library])
  const watcher = api.libraryWatcher
  watcher.on('all', (event, changed) => reported.push(`${event} ${path.relative(library, changed)}`))
  await new Promise((resolve, reject) => { watcher.on('ready', resolve); watcher.on('error', reject) })

  const watched = new Set(await videos())
  const sidecarHandles = handles.filter(opened => fs.statSync(opened).isFile() && !watched.has(path.extname(opened).toLowerCase()))
  assert.ok(handles.length > 0, 'the watcher did open native handles')
  assert.deepEqual(sidecarHandles, [], 'no native handle is spent on a file the library does not list')
  assert.deepEqual(reported, [], 'files that were already there are not reported')

  // Longer than the write-stability window plus the watcher's own debounce.
  fs.writeFileSync(path.join(library, 'G999999.JPG'), '')
  await new Promise(resolve => setTimeout(resolve, 2000))
  assert.deepEqual(reported.filter(entry => entry.endsWith('.JPG')), [], 'a photo arriving later is not reported')
  assert.deepEqual(calls.revalidations, [], 'and schedules no rescan')

  fs.writeFileSync(path.join(library, 'new arrival.mp4'), '')
  for (let step = 0; step < 400 && calls.revalidations.length === 0; step += 1) await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(calls.revalidations, [library], 'a video arriving later revalidates its own scan path')
  assert.ok(reported.includes('add new arrival.mp4'), `the video was reported: ${reported.join(', ')}`)
})
