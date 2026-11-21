'use strict'

// Share-link primitives: the token is the only credential on the public
// endpoints, so hashing, expiry and the lookup match are covered directly.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..', '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

function load() {
  const module = { exports: {} }
  const source = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'share-links.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require: projectRequire,
    process,
    console,
    URL,
    TextEncoder,
    TextDecoder,
    Buffer,
    setTimeout,
    clearTimeout,
  }, { filename: 'share-links.bundle.cjs' })
  return module.exports
}

const share = load()

test('tokens are random, hashed at rest and never stored in the clear', () => {
  const tokens = new Set()
  for (let i = 0; i < 50; i++) {
    const token = share.newShareToken()
    assert.match(token, /^[A-Za-z0-9_-]{43}$/)
    tokens.add(token)
  }
  assert.equal(tokens.size, 50)
  const { record, token } = share.createShareRecord({ videoId: 'v_abc', days: 7, now: 1000 })
  assert.equal(record.tokenHash, share.hashShareToken(token))
  assert.equal(record.tokenHash.length, 64)
  assert.equal(JSON.stringify(record).includes(token), false)
  assert.equal(record.expiresAt, 1000 + 7 * 24 * 60 * 60 * 1000)
})

test('expiry, pruning and lookup semantics', () => {
  const now = 10_000_000
  const { record } = share.createShareRecord({ videoId: 'v_abc', days: 1, now })
  assert.equal(share.isShareActive(record, now), true)
  assert.equal(share.isShareActive(record, record.expiresAt - 1), true)
  assert.equal(share.isShareActive(record, record.expiresAt), false)

  const expired = { ...record, expiresAt: now - 1 }
  assert.deepEqual(share.pruneShares([record, expired], now), [record])

  const { token, record: active } = share.createShareRecord({ videoId: 'v_abc', days: 7, now })
  assert.equal(share.findShareByToken([active], token, now)?.id, active.id)
  assert.equal(share.findShareByToken([active], 'x'.repeat(43), now), null)
  assert.equal(share.findShareByToken([active], '', now), null)
  assert.equal(share.findShareByToken([expired], share.newShareToken(), now), null)
  const expiredLookup = share.createShareRecord({ videoId: 'v_abc', days: 1, now: 0 })
  assert.equal(share.findShareByToken([expiredLookup.record], expiredLookup.token, expiredLookup.record.expiresAt), null)
})

test('record validation rejects malformed settings rows', () => {
  const { record } = share.createShareRecord({ videoId: 'v_abc', days: 7 })
  assert.equal(share.isValidShareRecord(record), true)
  assert.equal(share.isValidShareRecord({ ...record, tokenHash: 'plain-token' }), false)
  assert.equal(share.isValidShareRecord({ ...record, videoId: 42 }), false)
  assert.equal(share.isValidShareRecord(null), false)
  assert.equal(share.isShareExpiryDays(1), true)
  assert.equal(share.isShareExpiryDays(7), true)
  assert.equal(share.isShareExpiryDays(30), true)
  assert.equal(share.isShareExpiryDays(0), false)
  assert.equal(share.isShareExpiryDays('7'), false)
})
