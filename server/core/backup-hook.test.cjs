'use strict'

// The post-backup hook is the only path that turns a database snapshot into an
// offsite copy (or a copy of the non-rebuildable models directory), so its
// contract matters: it must never run when unset, must pass the snapshot path
// through the environment, and must report failures instead of throwing into
// the backup pipeline.

const assert = require('node:assert/strict')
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
    entryPoints: [path.join(__dirname, 'backup-hook.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'es2022',
    packages: 'external',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text
  vm.runInNewContext(source, {
    module, exports: module.exports, require: projectRequire,
    process, console, Buffer, setTimeout, clearTimeout,
  })
  return module.exports
}

const { runBackupHook, BACKUP_HOOK_ENV, BACKUP_HOOK_PATH_ENV } = load()

async function waitFor(check, timeoutMs = 15_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('the hook never completed')
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-hook-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  return dir
}

test('no hook is started when the variable is unset or blank', () => {
  const errors = []
  assert.equal(runBackupHook('/snapshots/videovault.db.bak-1', {}, message => errors.push(message)), false)
  assert.equal(runBackupHook('/snapshots/videovault.db.bak-1', { [BACKUP_HOOK_ENV]: '   ' }, message => errors.push(message)), false)
  assert.deepEqual(errors, [])
})

test('the hook receives the published snapshot path', async t => {
  const dir = tempDir(t)
  const script = path.join(dir, 'copy-hook.cjs')
  fs.writeFileSync(script, [
    "const fs = require('node:fs')",
    `fs.writeFileSync(process.env.VIDEOVAULT_HOOK_MARKER, process.env.${BACKUP_HOOK_PATH_ENV})`,
  ].join('\n'))
  const marker = path.join(dir, 'marker.txt')
  const backupPath = path.join(dir, 'videovault.db.bak-2026-11-24-12-00-00')
  const errors = []

  assert.equal(runBackupHook(backupPath, {
    ...process.env,
    [BACKUP_HOOK_ENV]: `"${process.execPath}" "${script}"`,
    VIDEOVAULT_HOOK_MARKER: marker,
  }, message => errors.push(message)), true)

  await waitFor(() => fs.existsSync(marker))
  assert.equal(fs.readFileSync(marker, 'utf8'), backupPath)
  assert.deepEqual(errors, [])
})

test('a failing hook is reported, never thrown', async t => {
  const dir = tempDir(t)
  const script = path.join(dir, 'fail-hook.cjs')
  fs.writeFileSync(script, 'process.exit(3)\n')

  const message = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the failing hook was never reported')), 15_000)
    runBackupHook('/snapshots/videovault.db.bak-1', {
      ...process.env,
      [BACKUP_HOOK_ENV]: `"${process.execPath}" "${script}"`,
    }, error => {
      clearTimeout(timer)
      resolve(error)
    })
  })
  assert.match(message, /exited with code 3/)
})
