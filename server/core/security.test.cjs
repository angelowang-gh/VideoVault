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

test('clientKey buckets by the hop-resolved address when a proxy is declared', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  // Express resolves req.ip against VIDEOVAULT_TRUST_PROXY_HOPS before this
  // runs; host-allowlist.test.cjs drives a two-proxy chain through the real
  // app to prove that resolution. The header itself is not consulted any more.
  const proxied = request({ socketAddress: '172.17.0.1', forwarded: '203.0.113.9, 192.168.1.44', ip: '192.168.1.44' })
  assert.equal(access.clientKey(proxied), '192.168.1.44')
})

test('clientKey never lets a header entry choose the bucket', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  const forged = request({ socketAddress: '172.17.0.1', forwarded: '10.0.0.7', ip: '192.168.1.44' })
  assert.equal(access.clientKey(forged), '192.168.1.44', 'a client-written entry must not mint a bucket')
})

test('clientKey falls back to the socket address when the resolved peer is not an IP literal', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  assert.equal(access.clientKey(request({ socketAddress: '172.17.0.1' })), '172.17.0.1')
  assert.equal(access.clientKey(request({ socketAddress: '172.17.0.1', forwarded: 'not-an-ip', ip: '' })), '172.17.0.1', 'forged text must not create a bucket')
})

test('clientKey spells an IPv4-mapped peer like its plain form', () => {
  const access = load('access.ts', { env: { VIDEOVAULT_TRUST_PROXY: '1' } })
  // Express reports an IPv4 socket peer as ::ffff:a.b.c.d while a proxy
  // writes the plain form into the header; both must share one bucket.
  assert.equal(access.clientKey(request({ socketAddress: '::ffff:172.17.0.1', ip: '::ffff:192.168.1.44' })), '192.168.1.44')
  assert.equal(access.clientKey(request({ socketAddress: '::ffff:172.17.0.1' })), '172.17.0.1')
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
