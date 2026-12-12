#!/usr/bin/env node
// The single definition of "what the server actually loads from node_modules",
// shared by the portable Windows package and the Docker runtime image.
//
// A plain `npm ci --omit=dev` is not enough: the frontend's runtime libraries
// live in `dependencies` too, and the native addons ship every platform's
// binaries. Everything below is the closure of the server's imports, resolved
// through package-lock.json, plus the one platform binary the loader will
// actually read. Both consumers finish with the module-load probes they run
// themselves — this script does not pretend to catch a missing import.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Routes/middleware, storage, media probing, inference, ids, archive extraction
// and the TypeScript runtime. `pinyin-pro` is reached through src/lib/pinyin,
// shared with the frontend; the rest are imported only by server/ code.
export const SERVER_DEPENDENCIES = [
  'express', 'compression',
  'better-sqlite3', 'chokidar', 'ffmpeg-static', 'jpeg-js', 'onnxruntime-node', 'uuid',
  'adm-zip',
  'tsx',
  'pinyin-pro',
]

// Transitive closure from the lockfile. Optional and peer dependencies count
// only where the lockfile actually installed them, so darwin-only packages
// (fsevents, the other esbuild binaries) drop out by themselves.
export function productionClosure(lock, directNames = SERVER_DEPENDENCIES) {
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

const rmRf = (target) => fs.rmSync(target, { recursive: true, force: true })

// The expected prebuild file name for better-sqlite3: glibc images use
// linux-<arch>.node, musl images (alpine) use linuxmusl-<arch>.node, Windows
// uses win32-<arch>.node. The image this repository builds is bookworm-slim,
// hence glibc; an alpine image must pass libc: 'musl'.
function sqlitePrebuildName(platform, arch, libc) {
  if (platform === 'win32') return `win32-${arch}.node`
  if (platform === 'linux') return `${libc === 'musl' ? 'linuxmusl' : 'linux'}-${arch}.node`
  throw new Error(`unsupported platform "${platform}" for better-sqlite3`)
}

export function pruneNodeModules({ root, modulesDir, platform, arch, libc = 'glibc', log = () => {} }) {
  if (!['win32', 'linux'].includes(platform)) throw new Error(`unsupported platform "${platform}"`)
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`unsupported arch "${arch}"`)

  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const keep = productionClosure(lock)
  log(`pruning node_modules to the server's closure (${keep.size} packages)…`)

  // .bin and .vite are build-machine concerns; stray loose files (the
  // install's .package-lock.json) are not loadable anyway.
  for (const entry of fs.readdirSync(modulesDir, { withFileTypes: true })) {
    const full = path.join(modulesDir, entry.name)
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

  // onnxruntime-node carries every OS/architecture's native binary. Each napi
  // layout is matched against what is actually on disk; the load probe run by
  // the caller is the safety net if a version changes this layout.
  const ortBin = path.join(modulesDir, 'onnxruntime-node', 'bin')
  if (fs.existsSync(ortBin)) {
    for (const napiDir of fs.readdirSync(ortBin)) {
      const napiPath = path.join(ortBin, napiDir)
      if (!fs.statSync(napiPath).isDirectory()) continue
      for (const osName of fs.readdirSync(napiPath)) {
        const osPath = path.join(napiPath, osName)
        if (!fs.statSync(osPath).isDirectory()) continue
        for (const archName of fs.readdirSync(osPath)) {
          if (osName !== platform || archName !== arch) rmRf(path.join(osPath, archName))
        }
        if (fs.readdirSync(osPath).length === 0) rmRf(osPath)
      }
    }
  }

  // better-sqlite3 carries every prebuilt addon and the whole gyp source tree.
  const bsqlPrebuilds = path.join(modulesDir, 'better-sqlite3', 'prebuilds')
  if (fs.existsSync(bsqlPrebuilds)) {
    const keepPrebuild = sqlitePrebuildName(platform, arch, libc)
    for (const entry of fs.readdirSync(bsqlPrebuilds)) {
      if (entry !== keepPrebuild) rmRf(path.join(bsqlPrebuilds, entry))
    }
  }
  for (const buildTimeOnly of ['deps', 'src', 'binding.gyp']) {
    rmRf(path.join(modulesDir, 'better-sqlite3', buildTimeOnly))
  }

  // Published packages can carry test artifacts, caches and TypeScript type
  // declarations; nothing here loads any of them — module entry points are
  // .js/.cjs/.mjs, and tsx transpiles the server sources, never node_modules.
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
    log(`removed ${junkDirs.length} test/cache directories and ${junkFiles.length} type/map files`)
  }
  return keep
}

// CLI form, used by the Dockerfile's dependency stage:
//   node scripts/prune-node-modules.mjs ./node_modules linux x64
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , modulesDirArg, platformArg, archArg, libcArg] = process.argv
  if (!modulesDirArg || !platformArg || !archArg) {
    console.error('usage: node scripts/prune-node-modules.mjs <modulesDir> <linux|win32> <x64|arm64> [glibc|musl]')
    process.exit(2)
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  pruneNodeModules({
    root,
    modulesDir: path.resolve(modulesDirArg),
    platform: platformArg,
    arch: archArg,
    libc: libcArg ?? 'glibc',
    log: (message) => console.log(`[prune] ${message}`),
  })
}
