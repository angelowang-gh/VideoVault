'use strict'

// The preview-token primitive is the only thing standing between a stale
// preview and a destructive action that runs wider than the user agreed to, so
// it gets direct coverage instead of only riding along in route tests.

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
    entryPoints: [path.join(__dirname, 'preview-token.ts')],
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
    Buffer,
  })
  return module.exports
}

test('a token verifies against the exact scope and payload it was issued for', () => {
  const { previewToken, verifyPreviewToken } = load()
  const payload = { ids: ['f1', 'f2'], cascade: true }
  const token = previewToken('face-delete', payload)
  assert.equal(token.length, 32)
  assert.equal(verifyPreviewToken('face-delete', payload, token), true)
})

test('object key order does not change the token', () => {
  const { previewToken } = load()
  assert.equal(
    previewToken('scope', { ids: ['f1'], cascade: true }),
    previewToken('scope', { cascade: true, ids: ['f1'] })
  )
})

test('array order is significant: the scope names an ordered list', () => {
  const { previewToken } = load()
  assert.notEqual(previewToken('scope', ['a', 'b']), previewToken('scope', ['b', 'a']))
})

test('undefined members are ignored but null is not', () => {
  const { previewToken } = load()
  assert.equal(previewToken('scope', { a: 1, b: undefined }), previewToken('scope', { a: 1 }))
  assert.notEqual(previewToken('scope', { a: 1, b: null }), previewToken('scope', { a: 1 }))
})

test('a different scope or a grown payload is rejected', () => {
  const { previewToken, verifyPreviewToken } = load()
  const token = previewToken('face-delete', { ids: ['f1'] })
  assert.equal(verifyPreviewToken('face-merge', { ids: ['f1'] }, token), false)
  assert.equal(verifyPreviewToken('face-delete', { ids: ['f1', 'f2'] }, token), false)
})

test('malformed tokens are rejected instead of throwing', () => {
  const { verifyPreviewToken } = load()
  const payload = { ids: ['f1'] }
  for (const bad of [undefined, null, '', 'x'.repeat(31), 'x'.repeat(33), 12345, {}]) {
    assert.equal(verifyPreviewToken('scope', payload, bad), false)
  }
})
