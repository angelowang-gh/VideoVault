// "Download to device" notes: the app cannot see the Downloads folder, so the
// registry is the only record of what was taken. It must survive corrupt
// storage, keep one note per video, stay bounded and never throw.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createRequire } from 'node:module'

const projectRoot = path.resolve(import.meta.dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

const result = esbuild.buildSync({
  entryPoints: [path.join(projectRoot, 'src/lib/device-downloads.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
})

// A localStorage double with the one behaviour that matters here: a full or
// blocked store throws on write instead of failing silently.
function load(store = new Map(), { refuseWrites = false } = {}) {
  const localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => {
      if (refuseWrites) throw new Error('QuotaExceededError')
      store.set(key, value)
    },
  }
  const module = { exports: {} }
  new Function('module', 'exports', 'localStorage', result.outputFiles[0].text)(module, module.exports, localStorage)
  return module.exports
}

const clip = (id, name = `${id}.mp4`, size = 1024) => ({ id, name, size })

test('a download is noted with its name and size, most recent first', () => {
  const notes = load()
  assert.deepEqual(notes.listDeviceDownloads(), [])

  notes.recordDeviceDownload(clip('v1', 'sunrise.mp4', 2048))
  notes.recordDeviceDownload(clip('v2', 'trip.mp4', 4096))

  const listed = notes.listDeviceDownloads()
  assert.deepEqual(listed.map(entry => [entry.videoId, entry.name, entry.size]), [
    ['v2', 'trip.mp4', 4096],
    ['v1', 'sunrise.mp4', 2048],
  ])
  assert.equal(typeof listed[0].startedAt, 'number')
})

test('downloading the same video again moves its note up instead of adding one', () => {
  const notes = load()
  notes.recordDeviceDownload(clip('v1'))
  notes.recordDeviceDownload(clip('v2'))
  // A rename on the server: the note follows the file's current name.
  notes.recordDeviceDownload(clip('v1', 'sunrise-renamed.mp4'))

  const listed = notes.listDeviceDownloads()
  assert.deepEqual(listed.map(entry => entry.videoId), ['v1', 'v2'])
  assert.equal(listed[0].name, 'sunrise-renamed.mp4')
})

test('forgetting a note removes only that one', () => {
  const notes = load()
  notes.recordDeviceDownload(clip('v1'))
  notes.recordDeviceDownload(clip('v2'))

  notes.forgetDeviceDownload('v1')

  assert.deepEqual(notes.listDeviceDownloads().map(entry => entry.videoId), ['v2'])
  // Forgetting a note that is not there is not an error.
  notes.forgetDeviceDownload('gone')
  assert.equal(notes.listDeviceDownloads().length, 1)
})

test('the list stays bounded', () => {
  const notes = load()
  for (let index = 0; index < 80; index++) notes.recordDeviceDownload(clip(`v${index}`))

  const listed = notes.listDeviceDownloads()
  assert.equal(listed.length, 50)
  // What is kept is the most recent half.
  assert.equal(listed[0].videoId, 'v79')
  assert.equal(listed.at(-1).videoId, 'v30')
})

test('a corrupt or foreign store reads as no notes and is replaced by the next write', () => {
  const store = new Map([['videovault-device-downloads', '{not json']])
  const corrupt = load(store)
  assert.deepEqual(corrupt.listDeviceDownloads(), [])

  store.set('videovault-device-downloads', JSON.stringify([{ videoId: 7 }, 'junk', null, { name: 'no id' }]))
  assert.deepEqual(load(store).listDeviceDownloads(), [])

  const notes = load(store)
  notes.recordDeviceDownload(clip('v1'))
  assert.deepEqual(notes.listDeviceDownloads().map(entry => entry.videoId), ['v1'])
})

test('a store that refuses writes never breaks the download', () => {
  const notes = load(new Map(), { refuseWrites: true })

  assert.doesNotThrow(() => notes.recordDeviceDownload(clip('v1')))
  assert.doesNotThrow(() => notes.forgetDeviceDownload('v1'))
  assert.deepEqual(notes.listDeviceDownloads(), [])
})
