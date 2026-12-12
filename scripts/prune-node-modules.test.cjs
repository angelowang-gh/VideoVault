'use strict'
// The whitelist is shared by the Windows package and the Docker image, so a
// mistake here silently bloats both distributions (or, worse, cuts a module
// their load probes need). Exercise the actual function on a small fake tree:
// one case per rule, with both target platforms covered.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const projectRoot = path.resolve(__dirname, '..')
const modPromise = import('./prune-node-modules.mjs')

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-prune-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  const modulesDir = path.join(root, 'node_modules')
  const write = (rel, text = 'x') => {
    const full = path.join(modulesDir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }

  // A kept dependency, two that never belong in a server package, and the
  // native addons with every platform's payload present.
  write('express/index.js')
  write('express/index.d.ts')
  write('express/index.js.map')
  write('lucide-react/index.js')
  write('@scope/frontend-only/index.js')
  for (const [osName, arch] of [['win32', 'x64'], ['win32', 'arm64'], ['linux', 'x64'], ['linux', 'arm64'], ['darwin', 'x64']]) {
    write(`onnxruntime-node/bin/napi-v6/${osName}/${arch}/libonnxruntime.so`)
  }
  for (const name of ['win32-x64.node', 'win32-arm64.node', 'linux-x64.node', 'linuxmusl-x64.node', 'darwin-arm64.node']) {
    write(`better-sqlite3/prebuilds/${name}`)
  }
  write('better-sqlite3/deps/sqlite.c')
  write('better-sqlite3/src/binding.cc')
  write('better-sqlite3/binding.gyp')
  write('better-sqlite3/lib/database.js')
  write('some-package/coverage/lcov.info')
  write('some-package/.vite/cache.js')
  return { modulesDir }
}

async function prune(options) {
  const { pruneNodeModules } = await modPromise
  return pruneNodeModules({ root: projectRoot, log: () => {}, ...options })
}

test('the Windows target keeps only what the bundled node.exe loads', async t => {
  const { modulesDir } = fixture(t)
  const keep = await prune({ modulesDir, platform: 'win32', arch: 'x64' })
  assert.ok(keep.has('express'))
  assert.ok(fs.existsSync(path.join(modulesDir, 'express', 'index.js')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'lucide-react')))
  assert.ok(!fs.existsSync(path.join(modulesDir, '@scope', 'frontend-only')))

  const bin = path.join(modulesDir, 'onnxruntime-node', 'bin', 'napi-v6')
  assert.deepEqual(fs.readdirSync(path.join(bin, 'win32')), ['x64'])
  assert.ok(!fs.existsSync(path.join(bin, 'linux')))
  assert.ok(!fs.existsSync(path.join(bin, 'darwin')))

  const prebuilds = path.join(modulesDir, 'better-sqlite3', 'prebuilds')
  assert.deepEqual(fs.readdirSync(prebuilds), ['win32-x64.node'])
  assert.ok(!fs.existsSync(path.join(modulesDir, 'better-sqlite3', 'deps')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'better-sqlite3', 'src')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'better-sqlite3', 'binding.gyp')))
  assert.ok(fs.existsSync(path.join(modulesDir, 'better-sqlite3', 'lib', 'database.js')))
})

test('the Docker target keeps the glibc linux/x64 payload', async t => {
  const { modulesDir } = fixture(t)
  await prune({ modulesDir, platform: 'linux', arch: 'x64' })
  const bin = path.join(modulesDir, 'onnxruntime-node', 'bin', 'napi-v6')
  assert.deepEqual(fs.readdirSync(path.join(bin, 'linux')), ['x64'])
  assert.ok(!fs.existsSync(path.join(bin, 'win32')))
  assert.ok(!fs.existsSync(path.join(bin, 'darwin')))
  assert.deepEqual(fs.readdirSync(path.join(modulesDir, 'better-sqlite3', 'prebuilds')), ['linux-x64.node'])
})

test('a musl image keeps the matching prebuild', async t => {
  const { modulesDir } = fixture(t)
  await prune({ modulesDir, platform: 'linux', arch: 'x64', libc: 'musl' })
  assert.deepEqual(fs.readdirSync(path.join(modulesDir, 'better-sqlite3', 'prebuilds')), ['linuxmusl-x64.node'])
})

test('test artifacts, caches and type/declaration files are removed', async t => {
  const { modulesDir } = fixture(t)
  await prune({ modulesDir, platform: 'linux', arch: 'x64' })
  assert.ok(!fs.existsSync(path.join(modulesDir, 'express', 'index.d.ts')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'express', 'index.js.map')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'some-package', 'coverage')))
  assert.ok(!fs.existsSync(path.join(modulesDir, 'some-package', '.vite')))
})

test('a direct server dependency missing from the lockfile is a hard error', async () => {
  const { productionClosure } = await modPromise
  assert.throws(() => productionClosure({ packages: {} }, ['express']), /not in package-lock\.json/)
})

test('an unknown target is rejected instead of silently pruning everything', async t => {
  const { modulesDir } = fixture(t)
  await assert.rejects(prune({ modulesDir, platform: 'freebsd', arch: 'x64' }), /unsupported platform/)
  await assert.rejects(prune({ modulesDir, platform: 'linux', arch: 'mips' }), /unsupported arch/)
})
