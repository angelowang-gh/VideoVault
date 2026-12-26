'use strict'

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const projectRoot = path.resolve(__dirname, '../..')

// Runs the real exported sweep in an isolated process with VIDEOVAULT_DATA_DIR
// pointing at a temp root: DATA_DIR is a module-load constant in core/paths.ts,
// so the child process is the honest way to drive it without touching data/.
function runSweep(dataDir) {
  const script = `
    import { cleanupStaleFaceFrameDirs } from './server/core/face-pipeline.ts'
    process.stdout.write(String(cleanupStaleFaceFrameDirs()))
  `
  const result = spawnSync(process.execPath, ['--import', 'tsx', '-e', script], {
    cwd: projectRoot,
    env: { ...process.env, VIDEOVAULT_DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(result.status, 0, `sweep failed: ${result.stderr}`)
  assert.match(result.stdout, /^\d+$/, `unexpected sweep output: ${result.stdout}`)
  return Number(result.stdout)
}

test('boot sweep removes orphaned per-video frame directories, leaves everything else', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-faceframes-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))

  const frames = path.join(root, 'face-frames')
  const staleA = path.join(frames, 'v_abc123')
  const staleB = path.join(frames, 'v_def456')
  fs.mkdirSync(staleA, { recursive: true })
  fs.mkdirSync(staleB, { recursive: true })
  fs.writeFileSync(path.join(staleA, '1.jpg'), 'frame')
  fs.writeFileSync(path.join(staleB, '2.jpg'), 'frame')
  // An unrelated folder and a stray file inside the same tree must not be swept.
  fs.mkdirSync(path.join(frames, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(frames, 'keep.txt'), 'keep')

  assert.equal(runSweep(root), 2)
  assert.equal(fs.existsSync(staleA), false)
  assert.equal(fs.existsSync(staleB), false)
  assert.equal(fs.existsSync(path.join(frames, 'notes')), true)
  assert.equal(fs.existsSync(path.join(frames, 'keep.txt')), true)
})

test('boot sweep is a no-op when the face-frames directory does not exist', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-faceframes-empty-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  assert.equal(runSweep(root), 0)
})
