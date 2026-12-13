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
import { pruneNodeModules } from './prune-node-modules.mjs'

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

// cpSync can die mid-copy with EIO/EACCES "Access is denied" on a directory
// it just created — real-time AV scanners hold new DLLs for a moment, and a
// 500 MB multi-file copy hits that window repeatedly. Retry the whole copy,
// then fall back to a plain recursive copy (readdir + copyFile walks a
// different code path than cpSync's internal one) before giving up.

// Files the prune step deletes anyway are never copied. The onnxruntime
// arm64/Darwin binaries carry a 22 MB DirectML.dll that reliably trips
// EPERM/EIO on fresh DLL writes — skipping them removes both the recurring
// failure and ~250 MB of throwaway copying.
const OS_DIRS = new Set(['win32', 'linux', 'darwin', 'android'])
function skipDuringCopy(relParent, name, isDirectory) {
  const parent = relParent.split(path.sep).join('\\')
  if (isDirectory && /^onnxruntime-node\\bin\\napi-[^\\]+$/i.test(parent)) {
    if (OS_DIRS.has(name)) return name !== 'win32'
    return false
  }
  if (isDirectory && /^onnxruntime-node\\bin\\napi-[^\\]+\\win32$/i.test(parent)) {
    return name !== 'x64'
  }
  return false
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function copyNodeModules(src, dest) {
  let lastError
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      fs.rmSync(dest, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      fs.cpSync(src, dest, {
        recursive: true,
        dereference: true,
        filter: srcPath => {
          const rel = path.relative(src, srcPath)
          if (!rel) return true
          return !skipDuringCopy(path.dirname(rel), path.basename(rel), true)
        },
      })
      return
    } catch (err) {
      lastError = err
      console.warn(`[package] cpSync pass ${attempt} failed (${err.code ?? err.message}) — falling back to the manual walk`)
      await sleep(1000 * attempt)
    }
  }
  console.warn('[package] cpSync kept failing — falling back to a manual recursive copy')
  fs.rmSync(dest, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  fs.mkdirSync(dest, { recursive: true })
  const walk = (from, to, relParent) => {
    fs.mkdirSync(to, { recursive: true })
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const fromPath = path.join(from, entry.name)
      const toPath = path.join(to, entry.name)
      if (skipDuringCopy(relParent, entry.name, entry.isDirectory())) continue
      if (entry.isSymbolicLink()) {
        // Same rule as cpSync dereference: copy what the link points at.
        const stat = fs.statSync(fromPath)
        if (stat.isDirectory()) { walk(fromPath, toPath, path.join(relParent, entry.name)); continue }
        fs.copyFileSync(fromPath, toPath)
      } else if (entry.isDirectory()) {
        walk(fromPath, toPath, path.join(relParent, entry.name))
      } else if (entry.isFile()) {
        try {
          fs.copyFileSync(fromPath, toPath)
        } catch (err) {
          if (err.code !== 'EPERM' && err.code !== 'EIO') throw err
          // AV filter drivers block the CREATE of some DLL names entirely
          // (360's DirectML.dll false positive). A hard link to a same-
          // volume temp copy lands through a different syscall and is
          // transparent at load time; the package tree always sits on one
          // volume, which is what hard links require.
          const tmp = `${toPath}.tmp-link`
          fs.copyFileSync(fromPath, tmp)
          fs.linkSync(tmp, toPath)
          fs.rmSync(tmp, { force: true })
          console.warn(`[package] linked instead of copied: ${entry.name} (AV name block)`)
        }
      }
    }
  }
  walk(src, dest, '')
  if (lastError) console.warn(`[package] manual copy succeeded after cpSync failures (${lastError.code ?? lastError.message})`)
}

await copyNodeModules(path.join(root, 'node_modules'), path.join(outDir, 'node_modules'))

// --- Then cut the copy down to what the server actually loads. ---
// `npm prune --omit=dev` cannot do this job: the frontend's runtime libraries
// live in `dependencies` too (one list serves the app and its website), so
// pruning by that file kept ~85 MB of packages the server never imports,
// every other platform's native binaries (~250 MB in onnxruntime-node alone),
// and the test artifacts some packages ship. The whitelist below is shared
// with the Docker runtime (scripts/prune-node-modules.mjs); the module-load
// probes further down fail the build if it ever misses something the server
// imports — that probe is the safety net, do not weaken it.
const modulesDir = path.join(outDir, 'node_modules')
pruneNodeModules({
  root,
  modulesDir,
  platform: 'win32',
  arch: 'x64',
  log: (message) => console.log(`[package] ${message}`),
})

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
