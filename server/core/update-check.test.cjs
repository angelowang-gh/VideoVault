'use strict'

// Version comparison and release-payload parsing for the manual update check.
// The network call itself is exercised with a fake fetch so the suite never
// reaches Gitee.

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
    entryPoints: [path.join(__dirname, 'update-check.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module, exports: module.exports, require: projectRequire, process, console, URL, Buffer,
    setTimeout, clearTimeout,
  })
  return module.exports
}

const { compareVersions, normalizeVersion, parseLatestRelease, fetchLatestRelease } = load()

test('version comparison ignores the v prefix and pre-release suffixes', () => {
  assert.equal(compareVersions('v0.2.0', '0.2.0'), 0)
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1, 'numeric, not lexical')
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
  assert.equal(compareVersions('v0.3.0-rc.1', '0.2.0'), 1)
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1)
  assert.equal(compareVersions('garbage', '0.2.0'), 0, 'unparsable input never claims an update')
  // Values cross the VM realm, so compare JSON rather than prototypes.
  assert.equal(JSON.stringify(normalizeVersion('V1.2.3-beta')), '[1,2,3]')
})

test('release payloads accept a tag or a name and reject an empty version', () => {
  assert.equal(
    JSON.stringify(parseLatestRelease({ tag_name: 'v0.3.0', html_url: 'https://gitee.com/x/y/releases/tag/v0.3.0' })),
    JSON.stringify({ version: '0.3.0', url: 'https://gitee.com/x/y/releases/tag/v0.3.0' }),
  )
  assert.equal(
    JSON.stringify(parseLatestRelease({ name: '0.4.0' })),
    JSON.stringify({ version: '0.4.0', url: null }),
  )
  assert.equal(parseLatestRelease({ tag_name: 'nightly' }), null)
  assert.equal(parseLatestRelease(null), null)
})

test('fetchLatestRelease parses a successful answer', async () => {
  const fake = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ tag_name: 'v0.3.0', html_url: 'https://gitee.com/x/y/releases/tag/v0.3.0' }),
  })
  assert.equal(
    JSON.stringify(await fetchLatestRelease(fake)),
    JSON.stringify({ version: '0.3.0', url: 'https://gitee.com/x/y/releases/tag/v0.3.0' }),
  )
})

test('fetchLatestRelease throws on an HTTP error or an unusable body', async () => {
  await assert.rejects(() => fetchLatestRelease(async () => ({ ok: false, status: 503, json: async () => ({}) })), /503/)
  await assert.rejects(() => fetchLatestRelease(async () => ({ ok: true, status: 200, json: async () => ({}) })), /no version/)
  await assert.rejects(() => fetchLatestRelease(undefined), /fetch is not available/)
})
