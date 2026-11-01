'use strict'

// Compiles the multi-file TypeScript server into one CommonJS script for the
// VM-based test harness. The harness stubs `express` in the sandbox before
// execution, so the bundle must keep bare-package imports as require() calls
// (packages: external) while inlining the relative core/ and routes/ modules.
// esbuild is already in node_modules as vite's dependency.

const path = require('node:path')
const { createRequire } = require('node:module')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const esbuild = projectRequire('esbuild')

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
    packages: 'external',
    write: false,
    logLevel: 'silent',
    outfile: 'index.cjs',
  })
  cached = result.outputFiles[0].text
  return cached
}

module.exports = compileServer()
