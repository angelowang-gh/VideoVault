'use strict'

// Coverage for modules the route-level suites never touch: the rate-limit key
// (access.ts) and the crash-resume journal. Both are compiled on demand with
// esbuild — the same dependency the main VM bundle uses — so a test can load
// them with its own process.env/cwd instead of booting the whole server.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function compile(entry) {
  return esbuild.buildSync({
    entryPoints: [path.join(__dirname, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
}

function load(entry, { env = {}, cwd = projectRoot } = {}) {
  const module = { exports: {} }
  const isolatedProcess = Object.create(process, {
    env: { value: { ...process.env, ...env } },
    cwd: { value: () => cwd },
  })
  vm.runInNewContext(compile(entry), {
    module,
    exports: module.exports,
    require: projectRequire,
    process: isolatedProcess,
    console,
    URL,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })
  return module.exports
}

function request({ socketAddress = '192.168.1.20', forwarded, ip }) {
  const headers = {}
  if (forwarded !== undefined) headers['x-forwarded-for'] = forwarded
  return {
    socket: { remoteAddress: socketAddress },
    ip,
    get: name => headers[String(name).toLowerCase()],
  }
}

test('clientKey ignores X-Forwarded-For unless a proxy is declared', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '' } })
  const direct = request({ socketAddress: '192.168.1.20', forwarded: '10.9.9.9' })
  assert.equal(access.clientKey(direct), '192.168.1.20', 'a direct client cannot mint a new bucket with a header')
})

test('clientKey uses the last forwarded hop when a proxy is declared', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  const proxied = request({ socketAddress: '172.17.0.1', forwarded: '203.0.113.9, 192.168.1.44', ip: '172.17.0.1' })
  assert.equal(access.clientKey(proxied), '192.168.1.44', 'our own proxy appends the unforgeable peer last')
})

test('clientKey rejects a non-IP forwarded value', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  const forged = request({ socketAddress: '172.17.0.1', forwarded: 'not-an-ip', ip: '172.17.0.1' })
  assert.equal(access.clientKey(forged), '172.17.0.1', 'forged text must not create a bucket')
})

test('job journal round-trips entries and scopes batches', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vv-journal-'))
  try {
    const journal = load('job-journal.ts', { cwd })
    journal.journalJob('batch-delete', { pending: ['a'] })
    journal.journalJob('batch-delete', { pending: ['b'] }, 'second')
    const plain = value => JSON.parse(JSON.stringify(value))
    assert.deepEqual(plain(journal.readJob('batch-delete')?.data), { pending: ['a'] })
    assert.deepEqual(plain(journal.readJob('batch-delete', 'second')?.data), { pending: ['b'] })
    assert.equal(journal.readJobs('batch-delete').length, 2)

    journal.clearJob('batch-delete', 'second')
    assert.equal(journal.readJob('batch-delete', 'second'), null)
    assert.deepEqual(plain(journal.readJob('batch-delete')?.data), { pending: ['a'] }, 'clearing one batch keeps the other')

    journal.clearJob('batch-delete')
    assert.equal(journal.readJobs('batch-delete').length, 0)
    assert.equal(fs.existsSync(path.join(cwd, 'data', 'job-journal.json')), false, 'the file is removed with the last entry')
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
