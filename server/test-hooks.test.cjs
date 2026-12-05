'use strict'

// The __test hook object used to sit in server/index.ts, 160 lines of the
// production entry. It is built by server/test-hooks.ts now, and only from
// inside the entry's CommonJS guard. This file pins what that rests on:
//
//   - the packaged app runs the entry as ESM (package.json says "type":
//     "module"), where `module` does not exist — the server must start there
//     without it, and nothing is registered;
//   - the VM harness, which does provide `module`, gets every hook.
//
// It also exercises the HLS content sample the hooks expose, without an
// ffmpeg run.

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

// Loads the server bundle the way every harness does, except that `commonJs`
// decides whether `module` and `exports` exist in the sandbox at all.
async function boot(t, { commonJs = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-test-hooks-'))
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  // Every database the server opens. The path without `module` has no
  // __closeDatabase to call, and an open handle would keep Windows from
  // removing the fixture directory. (A Proxy rather than a subclass:
  // better-sqlite3 refuses to be subclassed.)
  const databases = []
  const RealDatabase = projectRequire('better-sqlite3')
  const TrackedDatabase = new Proxy(RealDatabase, {
    construct(target, args) {
      const instance = Reflect.construct(target, args, target)
      databases.push(instance)
      return instance
    },
  })
  const isolated = makeIsolatedProcess({ cwd: { value: () => root } })
  const module = { exports: {} }
  const sandbox = {
    require: id => {
      if (id === 'express') return wrappedExpress
      if (id === 'better-sqlite3') return TrackedDatabase
      return projectRequire(id)
    },
    __filename: sourcePath,
    __dirname,
    process: isolated,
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
  }
  if (commonJs) {
    sandbox.module = module
    sandbox.exports = module.exports
  }
  t.after(() => {
    for (const database of databases) {
      try { database.close() } catch { /* __closeDatabase got there first */ }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  vm.runInNewContext(compiledServer, sandbox, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  return { exports: module.exports, root }
}

test('the server starts without CommonJS globals, as the packaged app does', async t => {
  // ESM is how tsx runs server/index.ts under "type": "module". Any unguarded
  // `module`/`exports` in the entry would throw here, in the one environment
  // that has no test harness to provide them.
  const { exports } = await boot(t, { commonJs: false })
  assert.equal(exports.__test, undefined)
  assert.equal(exports.__closeDatabase, undefined)
})

test('the harness gets every hook, and the entry registers them in one place only', async t => {
  const { exports } = await boot(t)
  const hooks = exports.__test
  assert.equal(typeof hooks, 'object')
  for (const name of ['getState', 'collectCacheStats', 'mediaWaitIdle', 'hlsFingerprint', 'hlsSourceSample']) {
    assert.equal(typeof hooks[name], 'function', `${name} is a hook`)
  }

  // The entry no longer spells the object out: it calls the collector, from
  // inside the guard the ESM run never enters.
  const entry = fs.readFileSync(sourcePath, 'utf8')
  const guard = entry.indexOf("typeof module !== 'undefined'")
  const registration = entry.indexOf('exports.__test = collectServerTestHooks()')
  assert.ok(guard !== -1, 'the entry keeps its CommonJS guard')
  assert.notEqual(registration, -1, 'the entry registers the hooks through the collector')
  assert.ok(guard < registration, 'the registration sits inside the guard')
  assert.doesNotMatch(entry, /exports\.__test = \{/, 'the hook object itself lives in test-hooks.ts')
  const collected = fs.readFileSync(path.join(__dirname, 'test-hooks.ts'), 'utf8')
  assert.match(collected, /export function collectServerTestHooks\(\)/)
})

test('the dead linkableAllowedHosts() is gone', () => {
  // It filtered the wildcard pseudo-entries out of the Host allowlist for an
  // error page that stopped listing addresses long before; defined, exported,
  // never called.
  const access = fs.readFileSync(path.join(__dirname, 'core', 'access.ts'), 'utf8')
  assert.doesNotMatch(access, /linkableAllowedHosts/)
})

test('the HLS content sample hashes short files whole and long files head to tail', async t => {
  const { exports, root } = await boot(t)
  const { hlsSourceSample, HLS_SAMPLE_BYTES: span } = exports.__test
  const dir = path.join(root, 'samples')
  fs.mkdirSync(dir)
  const sha = (...chunks) => crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex')
  const write = (name, bytes) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, bytes)
    return file
  }

  // No longer than two spans: the whole file.
  const short = Buffer.alloc(span + 10, 7)
  assert.equal(hlsSourceSample(write('short.bin', short), short.length), sha(short))
  const edge = Buffer.alloc(span * 2, 9)
  assert.equal(hlsSourceSample(write('edge.bin', edge), edge.length), sha(edge))
  assert.equal(hlsSourceSample(write('empty.bin', Buffer.alloc(0)), 0), sha(Buffer.alloc(0)))

  // Longer: the first span and the last, nothing in between.
  const long = Buffer.alloc(span * 6, 1)
  long.fill(2, span, span * 5)
  const longFile = write('long.bin', long)
  const expected = sha(long.subarray(0, span), long.subarray(long.length - span))
  assert.equal(hlsSourceSample(longFile, long.length), expected)

  // The blind spot, stated: a change confined to the middle is not seen.
  const edited = Buffer.from(long)
  edited[span * 3] ^= 0xff
  fs.writeFileSync(longFile, edited)
  assert.equal(hlsSourceSample(longFile, edited.length), expected, 'a change in the middle of a file is outside the sample')

  // The tail is not.
  edited[edited.length - 1] ^= 0xff
  fs.writeFileSync(longFile, edited)
  assert.notEqual(hlsSourceSample(longFile, edited.length), expected, 'a change at the end of a file changes the sample')

  // No identity where there are no bytes to read.
  assert.equal(hlsSourceSample(path.join(dir, 'missing.bin'), 10), null, 'a file that cannot be opened')
  assert.equal(hlsSourceSample(longFile, edited.length + 4096), null, 'a size past the end of the file')
})

test('the HLS stamp carries the sample, and an unreadable source gets no stamp', async t => {
  const { exports, root } = await boot(t)
  const file = path.join(root, 'source.mp4')
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 5))
  const stamp = exports.__test.hlsFingerprint(file, 1)
  assert.equal(stamp.version, 4)
  assert.match(stamp.sample, /^[0-9a-f]{64}$/)
  assert.equal(stamp.sample, exports.__test.hlsSourceSample(file, 300 * 1024))
  assert.equal(exports.__test.hlsFingerprint(path.join(root, 'nowhere.mp4'), 1), null)
})
