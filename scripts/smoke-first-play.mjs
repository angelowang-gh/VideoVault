#!/usr/bin/env node
// End-to-end "download -> first play" smoke test.
//
// Boots the real server on a throwaway data directory, adds a folder holding
// one clip generated with the bundled FFmpeg, waits for the scan, generates
// the thumbnail and finally asks for the first bytes of the stream. Every
// phase is timed, so a regression that pushes the first playback from seconds
// into minutes shows up as a number instead of a user complaint.
//
// Usage: npm run smoke
//
// It deliberately disables the background face/metadata/scene pipelines: they
// would download ~190MB of models and compete for the ffmpeg pool, which is
// not what "can this install play a video" means.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// A fresh sibling of the OS temp dir keeps cleanup local to this run.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-smoke-'))
const mediaDir = path.join(workDir, 'media')
const dataDir = path.join(workDir, 'data')
fs.mkdirSync(mediaDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

let child = null
let serverLog = ''

function fail(message) {
  throw new Error(message)
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.unref()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

function runFfmpeg(args) {
  const result = spawnSync(require('ffmpeg-static'), args, { encoding: 'utf8' })
  if (result.status !== 0) {
    fail(`ffmpeg exited with ${result.status}: ${(result.stderr || '').trim().slice(-500)}`)
  }
}

async function request(base, pathname, init = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...init,
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  let body = null
  try { body = JSON.parse(text) } catch { /* HTML, an image or an empty body */ }
  return { response, body, text }
}

async function waitFor(base, label, timeoutMs, probe) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (child && child.exitCode !== null) {
      fail(`the server exited with code ${child.exitCode} while waiting for ${label}\n${serverLog.slice(-2000)}`)
    }
    try {
      const value = await probe()
      if (value) return value
    } catch { /* the server is still starting or the phase is not ready */ }
    await sleep(300)
  }
  fail(`${label} did not finish within ${Math.round(timeoutMs / 1000)}s\n${serverLog.slice(-2000)}`)
}

function startServer(port) {
  const env = { ...process.env, PORT: String(port), VIDEOVAULT_DATA_DIR: dataDir }
  // A smoke run must not inherit a password or a LAN-trust decision from the
  // shell it is invoked in: the checks below drive host-only routes.
  delete env.VIDEOVAULT_PASSWORD
  delete env.VIDEOVAULT_TRUST_LAN
  delete env.VIDEOVAULT_TRUST_PROXY
  // Keep the run short and offline; none of these is needed for playback.
  env.VIDEOVAULT_FACE_PIPELINE = '0'
  env.VIDEOVAULT_META_BACKFILL = '0'
  env.VIDEOVAULT_SCENE_UPGRADE = '0'
  env.VIDEOVAULT_DUPLICATES_PAUSED = '1'
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc.stdout.on('data', (chunk) => { serverLog += chunk.toString() })
  proc.stderr.on('data', (chunk) => { serverLog += chunk.toString() })
  return proc
}

async function main() {
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
    fail('dist/index.html is missing — run `npm run build` first (the smoke checks the same tree a user would open)')
  }

  console.log('[smoke] generating a 2s sample clip…')
  runFfmpeg([
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    path.join(mediaDir, 'smoke-sample.mp4'),
  ])

  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const startedAt = Date.now()
  child = startServer(port)

  // 1. Health: the database must accept writes and ffmpeg must answer.
  const health = await waitFor(base, 'the health check', 90_000, async () => {
    const { response, body } = await request(base, '/api/health')
    if (!body || body.success !== true) return null
    if (response.status !== 200) {
      fail(`health check reports a broken dependency: ${JSON.stringify(body.data ?? body).slice(0, 600)}`)
    }
    if (!body.data?.database?.writable || !body.data?.ffmpeg?.available) return null
    return body.data
  })
  const healthAt = Date.now()
  console.log(`[smoke] health ok in ${healthAt - startedAt}ms (database writable, ffmpeg ${health.ffmpeg?.versionCheck})`)

  // 2. Add the media folder; a production listener starts the first scan
  //    automatically.
  const added = await request(base, '/api/scan-paths', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: mediaDir }),
  })
  if (!added.body?.success) fail(`adding the scan path failed: ${added.text.slice(0, 400)}`)

  // 3. Wait for the scan to index the clip.
  const video = await waitFor(base, 'the first scan', 120_000, async () => {
    const { body } = await request(base, '/api/videos?limit=50')
    const videos = body?.data?.videos
    return Array.isArray(videos) && videos.length > 0 ? videos[0] : null
  })
  const scannedAt = Date.now()
  console.log(`[smoke] indexed "${video.name}" in ${scannedAt - healthAt}ms`)

  // 4. Thumbnail generation is a POST (a card GET never spawns ffmpeg).
  await waitFor(base, 'the thumbnail', 120_000, async () => {
    const generated = await request(base, `/api/thumbnails/${encodeURIComponent(video.id)}/generate`, { method: 'POST' })
    if (generated.response.status === 429) return null
    if (!generated.body?.success) return null
    const image = await fetch(`${base}/api/thumbnails/${encodeURIComponent(video.id)}`)
    return image.status === 200 ? image : null
  })
  const thumbAt = Date.now()
  console.log(`[smoke] thumbnail ready in ${thumbAt - scannedAt}ms`)

  // 5. First playable bytes: the player's first request is a ranged GET.
  const play = await waitFor(base, 'the first playable bytes', 120_000, async () => {
    const { response } = await request(base, `/video-stream/${encodeURIComponent(video.id)}`, {
      headers: { Range: 'bytes=0-4095' },
    })
    if (response.status !== 206 && response.status !== 200) return null
    return response
  })
  const contentType = play.headers.get('content-type') || ''
  if (!contentType.startsWith('video/')) {
    fail(`the stream answered with "${contentType}" instead of a video type`)
  }
  const playedAt = Date.now()

  const total = playedAt - startedAt
  console.log(`[smoke] first bytes served in ${playedAt - thumbAt}ms (${contentType})`)
  console.log(`[smoke] PASS — download to first playback in ${total}ms on this machine`)
  return total
}

let exitCode = 0
try {
  await main()
} catch (err) {
  console.error(`[smoke] FAIL — ${err instanceof Error ? err.message : err}`)
  exitCode = 1
} finally {
  if (child && child.exitCode === null) {
    child.kill('SIGTERM')
    // Give the graceful drain a moment, then make sure the temp directory is
    // not held open (Windows keeps files locked while a process runs).
    for (let attempt = 0; attempt < 50 && child.exitCode === null; attempt += 1) await sleep(100)
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  await sleep(200)
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
process.exit(exitCode)
