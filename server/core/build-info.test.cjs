'use strict'

// The packaged-build fingerprint is the only thing standing between a stale
// dist/ and a running server: these tests exercise the refusal paths, not just
// the happy one.

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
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
    entryPoints: [path.join(__dirname, 'build-info.ts')],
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

const { verifyBuildFingerprint, describeBuild } = load()

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-build-'))
  fs.mkdirSync(path.join(root, 'dist', 'assets'), { recursive: true })
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), '<div id="root"></div>')
  fs.writeFileSync(path.join(root, 'dist', 'assets', 'app.js'), 'console.log(1)')
  fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({
    version: '0.1.0',
    commit: 'abcdef1234567890',
    builtAt: '2026-11-21T00:00:00.000Z',
    dist: {
      'index.html': sha256('<div id="root"></div>'),
      'assets/app.js': sha256('console.log(1)'),
    },
  }))
  return root
}

test('a source checkout without build-info.json is accepted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-build-'))
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), 'anything')
  const result = verifyBuildFingerprint(root)
  assert.equal(result.ok, true)
  assert.equal(result.reason, undefined)
})

test('a manifest that matches dist passes and is described', () => {
  const root = fixture()
  try {
    assert.equal(verifyBuildFingerprint(root).ok, true)
    assert.equal(describeBuild(root), 'v0.1.0 (abcdef123456, built 2026-11-21T00:00:00.000Z)')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a tampered asset is refused', () => {
  const root = fixture()
  try {
    fs.writeFileSync(path.join(root, 'dist', 'assets', 'app.js'), 'console.log(2)')
    const result = verifyBuildFingerprint(root)
    assert.equal(result.ok, false)
    assert.match(result.reason, /assets\/app\.js does not match/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a missing dist file is refused', () => {
  const root = fixture()
  try {
    fs.rmSync(path.join(root, 'dist', 'index.html'))
    const result = verifyBuildFingerprint(root)
    assert.equal(result.ok, false)
    assert.match(result.reason, /dist\/index\.html is missing/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a manifest without hashes is refused', () => {
  const root = fixture()
  try {
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify({ version: '0.1.0', dist: {} }))
    assert.equal(verifyBuildFingerprint(root).ok, false)
    assert.equal(describeBuild(root), 'v0.1.0 (unknown, built unknown)')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a corrupted manifest is refused', () => {
  const root = fixture()
  try {
    fs.writeFileSync(path.join(root, 'build-info.json'), '{not json')
    const result = verifyBuildFingerprint(root)
    assert.equal(result.ok, false)
    assert.match(result.reason, /not valid JSON/)
    assert.equal(describeBuild(root), null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// The About panel and the update check report package.json's version while the
// startup log reports build-info.json's, so a package whose manifest was not
// written from its own package.json would compare one version against the
// latest release while claiming another.
function withPackage(root, version) {
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'video-manager', version }))
  return root
}

test('a manifest whose version matches package.json is accepted', () => {
  const root = withPackage(fixture(), '0.1.0')
  try {
    const result = verifyBuildFingerprint(root)
    assert.equal(result.ok, true)
    assert.equal(result.reason, undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a manifest whose version disagrees with package.json is refused', () => {
  const root = withPackage(fixture(), '0.2.0')
  try {
    const result = verifyBuildFingerprint(root)
    assert.equal(result.ok, false)
    assert.match(result.reason, /records version 0\.1\.0 but package\.json says 0\.2\.0/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a package.json that is missing or unreadable does not block the version check', () => {
  const root = withPackage(fixture(), '0.2.0')
  try {
    // No package.json at all (the pre-existing fixture shape): only the dist
    // hashes are checked.
    fs.rmSync(path.join(root, 'package.json'))
    assert.equal(verifyBuildFingerprint(root).ok, true)
    // A package.json without a usable version is treated the same way.
    fs.writeFileSync(path.join(root, 'package.json'), '{not json')
    assert.equal(verifyBuildFingerprint(root).ok, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a manifest without a version string skips the version check', () => {
  const root = withPackage(fixture(), '0.2.0')
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'))
    delete manifest.version
    fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify(manifest))
    assert.equal(verifyBuildFingerprint(root).ok, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
