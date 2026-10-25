'use strict'

// Tests for the ffmpeg pool's foreground/background priority handout (the
// "background yield"): background jobs cap at two of the four slots so
// interactive work always has a free slot, and a freed slot goes to the
// earliest waiter that is actually allowed to hold it — a foreground waiter
// jumps queued background ones.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

// Boots the server bundle in a throwaway cwd without opening an HTTP port —
// the background drivers gate on production-listening, so nothing forks.
function bootServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = Object.create(process, { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  return {
    state: module.exports.__test,
    close() { if (typeof closeDatabase === 'function') closeDatabase() },
  }
}

test('background jobs cap below the foreground reserve while foreground fills the rest', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-ffmpeg-pool-'))
  t.after(() => {
    server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const server = bootServer(root)
  const pool = server.state.ffmpegPool
  assert.equal(server.state.FFMPEG_BACKGROUND_LIMIT, server.state.FFMPEG_MAX_CONCURRENT - 2)

  // Two background probes settle in; the third is refused even though the
  // pool has room — the foreground reserve holds.
  assert.equal(pool.acquire('background'), true)
  assert.equal(pool.acquire('background'), true)
  assert.equal(pool.acquire('background'), false, 'background must not take a reserved slot')

  // Interactive work takes exactly the slots the background budget spared.
  assert.equal(pool.acquire(), true, 'foreground acquires despite full background budget')
  assert.equal(pool.acquire(), true)
  assert.equal(pool.acquire(), false, 'the hard concurrency cap still holds for foreground too')

  while (server.state.ffmpegActive() > 0) pool.release()
  assert.equal(server.state.ffmpegActive(), 0)
})

test('a freed slot goes to the earliest eligible waiter — foreground jumps queued background', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-ffmpeg-pool-'))
  t.after(() => {
    server.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const server = bootServer(root)
  const pool = server.state.ffmpegPool
  const events = []
  const deferred = (name, priority) => () => {
    if (pool.acquire(priority)) events.push(`${name}:acquired`)
    else events.push(`${name}:refused`)
  }

  // The pool is fully occupied by interactive work; two background jobs and
  // one foreground job queue for the next slot, background first in line.
  for (let i = 0; i < server.state.FFMPEG_MAX_CONCURRENT; i++) assert.equal(pool.acquire(), true)
  pool.defer(deferred('bgA', 'background'), 'background')
  pool.defer(deferred('fgB'), 'foreground')
  pool.defer(deferred('bgC', 'background'), 'background')

  // Slot frees: the background budget is still spent (3 of 4 held), so the
  // foreground waiter jumps both queued background jobs.
  pool.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['fgB:acquired'])

  // Two more frees at 3 and 2 held: still no room under the background cap.
  pool.release()
  await new Promise(resolve => setImmediate(resolve))
  pool.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['fgB:acquired'], 'background stays parked while above its budget')

  // Under the budget the queued background jobs resume, earliest first.
  pool.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['fgB:acquired', 'bgA:acquired'])
  pool.release()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['fgB:acquired', 'bgA:acquired', 'bgC:acquired'])

  while (server.state.ffmpegActive() > 0) pool.release()
  assert.equal(server.state.ffmpegActive(), 0)
})
