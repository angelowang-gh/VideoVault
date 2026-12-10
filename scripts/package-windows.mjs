#!/usr/bin/env node
// Builds a self-contained Windows package:
//
//   release/VideoVault-<version>-win-x64/
//     node.exe                     bundled runtime (same version as the host)
//     dist/                        freshly built frontend
//     server/                      Express backend (TypeScript, run through tsx)
//     node_modules/                the server's dependency closure (pruned
//                                  from the checkout, not reinstalled)
//     build-info.json              commit + sha256 of every dist file
//     Start VideoVault.vbs         double-click launcher (no console window)
//     VideoVault.cmd               same thing with a visible console (debugging)
//
// The backend refuses to start when dist/ does not match build-info.json, so
// replacing only part of a package (or copying an older dist/ over it) fails
// loudly instead of silently keeping stale sw.js/icons alive.
//
// Usage: node scripts/package-windows.mjs [--skip-build]

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skipBuild = process.argv.includes('--skip-build')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const useShell = process.platform === 'win32'

if (process.platform !== 'win32') {
  console.error('This packager bundles node.exe; run it on Windows.')
  process.exit(1)
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: useShell })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with ${result.status}`)
  }
}

function copyTree(src, dest, skip = () => false) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip(entry)) continue
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyTree(from, to, skip)
    else if (entry.isFile()) fs.copyFileSync(from, to)
  }
}

// sha256 of every file under dist/, keyed by its POSIX-style relative path.
function hashDist(distDir) {
  const hashes = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const relative = path.relative(distDir, full).split(path.sep).join('/')
        hashes[relative] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
      }
    }
  }
  walk(distDir)
  return hashes
}

function gitCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : 'unknown'
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const outDir = path.join(root, 'release', `VideoVault-${pkg.version}-win-x64`)

if (!skipBuild) run(npm, ['run', 'build'], root)
if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
  throw new Error('dist/index.html is missing — run without --skip-build')
}

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

for (const file of ['package.json', 'package-lock.json', 'LICENSE', 'tsconfig.json', 'tsconfig.app.json', 'tsconfig.server.json']) {
  fs.copyFileSync(path.join(root, file), path.join(outDir, file))
}
copyTree(path.join(root, 'dist'), path.join(outDir, 'dist'))
// The backend imports a few shared helpers from src/lib (search parsing,
// series parsing, pinyin keys), so a package with only server/ would crash on
// its first request — or at startup, when the route modules are loaded.
copyTree(path.join(root, 'src', 'lib'), path.join(outDir, 'src', 'lib'),
  (entry) => entry.name.includes('.test.'))
// Test suites are not part of a distributed install.
copyTree(path.join(root, 'server'), path.join(outDir, 'server'),
  (entry) => entry.name.includes('.test.') || entry.name === 'integration')
fs.copyFileSync(process.execPath, path.join(outDir, 'node.exe'))

console.log('[package] installing production dependencies…')
// The dependencies are copied from this checkout instead of reinstalled: the
// native addons (better-sqlite3, onnxruntime-node) are already built for the
// bundled node.exe and the host OS/arch, and a fresh `npm ci` would need
// node-gyp + Visual Studio whenever no prebuilt binary exists for the host
// Node version — exactly the "cannot install it" failure this package exists
// to remove.
if (!fs.existsSync(path.join(root, 'node_modules'))) {
  throw new Error('node_modules is missing — run npm ci before packaging')
}
// dereference: a node_modules that is itself a junction or symlink (a release
// worktree reusing the main checkout's install) must be copied as the tree it
// points to. Without it cpSync recreates the link inside the package — EPERM
// on a machine without the symlink privilege, and on one that has it the
// pruning below runs through the link and strips the dev checkout's
// devDependencies. Links inside node_modules are dereferenced for the same
// reason: a portable package cannot carry a target that exists only on the
// build machine.
fs.cpSync(path.join(root, 'node_modules'), path.join(outDir, 'node_modules'), { recursive: true, dereference: true })

// --- Then cut the copy down to what the server actually loads. ---
// `npm prune --omit=dev` cannot do this job: the frontend's runtime libraries
// live in `dependencies` too (one list serves the app and its website), so
// pruning by that file kept ~85 MB of packages the server never imports,
// every other platform's native binaries (~250 MB in onnxruntime-node alone),
// and the test artifacts some packages ship. What ships is the closure of
// this list instead.
const SERVER_DEPENDENCIES = [
  // Routes and middleware (app.ts, server/routes/).
  'express', 'compression',
  // Storage, watching, media probing, inference, ids.
  'better-sqlite3', 'chokidar', 'ffmpeg-static', 'jpeg-js', 'onnxruntime-node', 'uuid',
  // Model archive extraction, loaded lazily on first face-engine use.
  'adm-zip',
  // The package runs the server as TypeScript sources: node.exe --import tsx.
  'tsx',
  // Reached through src/lib/pinyin (shared with the frontend).
  'pinyin-pro',
]

// Transitive closure from the lockfile. Optional and peer dependencies count
// only where the lockfile actually installed them, so darwin-only packages
// (fsevents, the other esbuild binaries) drop out by themselves. The module
// probes further down fail the build if this list ever misses something the
// server imports — that probe is the safety net, do not weaken it.
function productionClosure(directNames) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const lockPackages = lock.packages ?? {}
  const resolved = new Set()
  const queue = [...directNames]
  while (queue.length > 0) {
    const name = queue.pop()
    if (resolved.has(name)) continue
    const entry = lockPackages[`node_modules/${name}`]
    if (!entry) {
      if (directNames.includes(name)) throw new Error(`"${name}" is listed as a server dependency but is not in package-lock.json`)
      continue
    }
    resolved.add(name)
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      queue.push(...Object.keys(entry[field] ?? {}))
    }
  }
  return resolved
}

const modulesDir = path.join(outDir, 'node_modules')
const keep = productionClosure(SERVER_DEPENDENCIES)
console.log(`[package] pruning node_modules to the server's closure (${keep.size} packages)…`)
const rmRf = (target) => fs.rmSync(target, { recursive: true, force: true })
for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
  const full = path.join(modulesDir, entry.name)
  // .bin and .vite are build-machine concerns; stray loose files (the
  // install's .package-lock.json) are not loadable anyway.
  if (entry.name.startsWith('.') || !entry.isDirectory()) { rmRf(full); continue }
  if (entry.name.startsWith('@')) {
    for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
      if (!keep.has(`${entry.name}/${sub.name}`)) rmRf(path.join(full, sub.name))
    }
    if (fs.readdirSync(full).length === 0) rmRf(full)
    continue
  }
  if (!keep.has(entry.name)) rmRf(full)
}

// The native addons carry every platform's binaries and, in better-sqlite3's
// case, the whole gyp source tree besides. The loader reads exactly one of
// those on win32-x64; the rest never loads. Each layout below was matched
// against what is actually on disk, and the probes further down load the
// pruned packages before this script can call itself done.
const ortBin = path.join(modulesDir, 'onnxruntime-node', 'bin')
if (fs.existsSync(ortBin)) {
  for (const napiDir of fs.readdirSync(ortBin)) {
    const napiPath = path.join(ortBin, napiDir)
    if (!fs.statSync(napiPath).isDirectory()) continue
    for (const osName of fs.readdirSync(napiPath)) {
      const osPath = path.join(napiPath, osName)
      if (!fs.statSync(osPath).isDirectory()) continue
      for (const archName of fs.readdirSync(osPath)) {
        if (!(osName === 'win32' && archName === 'x64')) rmRf(path.join(osPath, archName))
      }
      if (fs.readdirSync(osPath).length === 0) rmRf(osPath)
    }
  }
}
const bsqlPrebuilds = path.join(modulesDir, 'better-sqlite3', 'prebuilds')
if (fs.existsSync(bsqlPrebuilds)) {
  for (const entry of fs.readdirSync(bsqlPrebuilds)) {
    if (entry !== 'win32-x64.node') rmRf(path.join(bsqlPrebuilds, entry))
  }
}
for (const buildTimeOnly of ['deps', 'src', 'binding.gyp']) {
  rmRf(path.join(modulesDir, 'better-sqlite3', buildTimeOnly))
}

// Published packages can carry test artifacts, caches and TypeScript type
// declarations; nothing here loads any of them — module entry points are
// .js/.cjs/.mjs, and tsx transpiles the server sources, never node_modules
// (the 12 MB coverage/ directory inside fluent-ffmpeg was the record holder,
// and its package is not in the closure at all).
const junkDirs = []
const junkFiles = []
const findJunk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'coverage' || entry.name === '.vite') junkDirs.push(full)
      else findJunk(full)
    } else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.ts') || entry.name.endsWith('.map')) {
      junkFiles.push(full)
    }
  }
}
findJunk(modulesDir)
for (const dir of junkDirs) rmRf(dir)
for (const file of junkFiles) rmRf(file)
if (junkDirs.length + junkFiles.length > 0) {
  console.log(`[package] removed ${junkDirs.length} test/cache directories and ${junkFiles.length} type/map files`)
}

// Fail here, not on the user's machine, if the copied addons do not match the
// bundled runtime.
const smoke = spawnSync(path.join(outDir, 'node.exe'), ['-e',
  "require('better-sqlite3'); require('onnxruntime-node'); require('ffmpeg-static'); console.log('[package] native modules load OK')",
], { cwd: outDir, stdio: 'inherit', shell: false })
if (smoke.status !== 0) {
  throw new Error('the bundled node.exe cannot load the copied native modules')
}

// Load the whole route graph with the packaged file set. Catches a missing
// shared module (src/lib), a tsconfig problem or a stray dev-only import
// before the package is handed to a user.
const probeDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-probe-'))
try {
  const probe = spawnSync(path.join(outDir, 'node.exe'), ['--import', 'tsx', '--eval',
    "import('./server/app.ts').then(() => console.log('[package] server modules load OK'))"
    + ".catch(err => { console.error(err); process.exit(1) })",
  ], {
    cwd: outDir, stdio: 'inherit', shell: false,
    env: { ...process.env, VIDEOVAULT_DATA_DIR: probeDataDir },
  })
  if (probe.status !== 0) throw new Error('the packaged server cannot load its modules')
} finally {
  fs.rmSync(probeDataDir, { recursive: true, force: true })
}

const buildInfo = {
  name: pkg.name,
  version: pkg.version,
  commit: gitCommit(),
  builtAt: new Date().toISOString(),
  node: process.version,
  dist: hashDist(path.join(outDir, 'dist')),
}
fs.writeFileSync(path.join(outDir, 'build-info.json'), `${JSON.stringify(buildInfo, null, 2)}\n`)

// Run the same verifier the server uses at startup against the finished tree.
const verify = spawnSync(process.execPath, ['--import', 'tsx', path.join(root, 'scripts', 'verify-build.ts'), outDir], {
  cwd: root, stdio: 'inherit', shell: false,
})
if (verify.status !== 0) throw new Error('build fingerprint verification failed')

const newline = (text) => text.replace(/\n/g, '\r\n')
fs.writeFileSync(path.join(outDir, 'VideoVault.cmd'), newline(
  '@echo off\n'
  + 'REM Debug launcher: keeps the console open so startup errors stay visible.\n'
  + 'setlocal\n'
  + 'cd /d "%~dp0"\n'
  + '"%~dp0node.exe" --import tsx server\\index.ts\n'
  + 'pause\n'
))

fs.writeFileSync(path.join(outDir, 'Start VideoVault.vbs'), newline(
  `' Double-click launcher: starts the server without a console window and
' opens the browser once /api/health answers.
Option Explicit
Dim fso, shell, http, base, url, attempt, started
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = base
url = "http://127.0.0.1:3001"
started = False
shell.Run """" & base & "\\node.exe"" --import tsx server\\index.ts", 0, False
For attempt = 1 To 60
  WScript.Sleep 500
  On Error Resume Next
  Set http = CreateObject("MSXML2.XMLHTTP")
  http.Open "GET", url & "/api/health", False
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then started = True
  End If
  Err.Clear
  On Error GoTo 0
  If started Then Exit For
Next
If Not started Then
  MsgBox "VideoVault did not start within 30 seconds." & vbCrLf & _
    "Run VideoVault.cmd to see the error (port already in use, or a dist/ " & _
    "directory that does not match this package).", 16, "VideoVault"
  WScript.Quit 1
End If
shell.Run url, 1, False
`))

fs.writeFileSync(path.join(outDir, 'README.txt'), newline(
  `VideoVault portable package
==========================

1. Double-click "Start VideoVault.vbs".
   The server starts without a console window and opens http://127.0.0.1:3001.
2. Runtime data (database, thumbnails, HLS cache, logs) lives in .\\data next
   to this file; media folders are added in Settings -> Scan paths.
3. Stop it with Task Manager (node.exe), or run "taskkill /IM node.exe /F".
4. Do not copy a dist/ directory from another build into this package:
   build-info.json is checked at startup and the server refuses to run if the
   frontend does not match it. Re-run scripts/package-windows.mjs instead.

Troubleshooting: run VideoVault.cmd to see startup output.
`))

console.log(`[package] done: ${outDir}`)
console.log(`[package] ${Object.keys(buildInfo.dist).length} dist files fingerprinted, ${buildInfo.commit.slice(0, 12)}`)
