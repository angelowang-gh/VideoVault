'use strict'

// Compiles the multi-file TypeScript server into one CommonJS script for the
// VM-based test harness. The harness stubs `express` in the sandbox before
// execution, so the bundle must keep bare-package imports as require() calls
// (packages: external) while inlining the relative core/ and routes/ modules.
// esbuild is already in node_modules as vite's dependency.

const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')
const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
// Everything in the manifest stays a runtime require() except uuid: since v14
// it is ESM-only, and the VM harness executes this bundle as CommonJS
// (no dynamic import()), so esbuild has to inline uuid at bundle time.
const external = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
  .filter(name => name !== 'uuid')

let cached = null

function compileServer() {
  if (cached) return cached
  const result = esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    // The sandbox has no dynamic import(), so lower `import()` (used for the
    // on-demand pinyin dictionary) into a promise-wrapped require().
    supported: { 'dynamic-import': false },
    external,
    write: false,
    logLevel: 'silent',
    outfile: 'index.cjs',
  })
  cached = result.outputFiles[0].text
  // uuid v14 is inlined above and uses the global Web Crypto object; Node's
  // VM sandboxes do not always expose `crypto` as a global, and bundle
  // initialization calls v4() before any test code runs. Prepend the shim
  // while keeping 'use strict' as the first directive.
  return "'use strict'; if (typeof crypto === \"undefined\") globalThis.crypto = require(\"node:crypto\").webcrypto;\n" + cached
}

module.exports = compileServer()
