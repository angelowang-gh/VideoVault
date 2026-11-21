'use strict'

// Passphrase encryption for off-site backups: round-trip, wrong passphrase,
// tampering and the format guard. The passphrase is never stored by the app,
// so "cannot decrypt without it" is the property under test.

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
    entryPoints: [path.join(__dirname, 'backup-crypto.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, { module, exports: module.exports, require: projectRequire, process, console, Buffer })
  return module.exports
}

const { encryptBuffer, decryptBuffer, isEncryptedBackup, isValidPassphrase } = load()
const passphrase = 'correct horse battery'
const plain = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096, 7)])

test('a backup round-trips through the passphrase', () => {
  const sealed = encryptBuffer(plain, passphrase)
  assert.equal(isEncryptedBackup(sealed), true)
  assert.equal(sealed.subarray(0, 7).toString('ascii'), 'VVBAK1\n')
  assert.equal(sealed.includes(plain), false, 'the payload is not stored verbatim')
  const opened = decryptBuffer(sealed, passphrase)
  assert.equal(Buffer.compare(opened, plain), 0)
})

test('each encryption uses a fresh salt and IV', () => {
  const first = encryptBuffer(plain, passphrase)
  const second = encryptBuffer(plain, passphrase)
  assert.notEqual(first.toString('base64'), second.toString('base64'))
})

test('a wrong passphrase and a tampered file are both rejected', () => {
  const sealed = encryptBuffer(plain, passphrase)
  assert.throws(() => decryptBuffer(sealed, 'wrong passphrase'), /Wrong passphrase/)
  const tampered = Buffer.from(sealed)
  tampered[tampered.length - 1] ^= 0xff
  assert.throws(() => decryptBuffer(tampered, passphrase), /Wrong passphrase/)
})

test('non-encrypted input and short passphrases are refused', () => {
  assert.throws(() => decryptBuffer(plain, passphrase), /not a VideoVault encrypted backup/)
  assert.throws(() => encryptBuffer(plain, 'short'), /at least 8/)
  assert.equal(isValidPassphrase('12345678'), true)
  assert.equal(isValidPassphrase('1234567'), false)
  assert.equal(isValidPassphrase(undefined), false)
})
