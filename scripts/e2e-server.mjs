#!/usr/bin/env node
// Boots a throwaway VideoVault instance for the Playwright suite.
//
// Same shape as scripts/smoke-first-play.mjs: a temp data directory, a temp
// media folder holding clips generated with the bundled FFmpeg, and a real
// `node --import tsx server/index.ts` listener on a fixed port. The fixed port
// (E2E_PORT, default 3179) is what playwright.config.ts points its webServer
// at; keeping it stable lets the specs use a plain baseURL.
//
// The first scan is triggered through the same HTTP route a user's "add folder"
// uses, so the specs open a library that was populated exactly like a real one.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const port = Number(process.env.E2E_PORT ?? 3179)
const base = `http://127.0.0.1:${port}`
// A second, empty instance lets the onboarding spec see the first-run library
// without having to undo the seeded one.
const empty = process.env.E2E_EMPTY === '1'
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

// Deterministic names: the specs assert on them, so they must not change. The
// clips are deliberately long enough that the player does not reach its
// end-of-playback recommendations while a spec is still clicking header
// controls; 2-second clips made the WebKit runs race the panel.
const SAMPLES = [
  { file: 'e2e-sunrise.mp4', source: 'testsrc=size=320x240:rate=25', tone: 440, seconds: 30 },
  { file: 'e2e-harbor.mp4', source: 'testsrc2=size=320x240:rate=25', tone: 554, seconds: 40 },
  // Two language-tagged audio streams: the player's audio menu (and its HLS
  // `?a=1` ladder) only exists for multi-track sources.
  {
    file: 'e2e-bilingual.mp4',
    source: 'testsrc=size=320x240:rate=25',
    tone: 440,
    secondTone: 660,
    languages: ['eng', 'jpn'],
    seconds: 30,
  },
  // A fourth clip exists so the trash spec can delete and restore something that
  // no other spec asserts on: a recycle-bin round trip should not make the
  // library/player specs race a missing file when it fails.
  { file: 'e2e-trash.mp4', source: 'testsrc=size=320x240:rate=25', tone: 880, seconds: 20 },
  // Byte-identical twins for the duplicates spec: a confirmed group needs two
  // files of one size with one full hash, and two separately encoded clips
  // cannot be relied on to match. The copy is written after encoding below.
  { file: 'e2e-twin-a.mp4', source: 'testsrc=size=320x240:rate=25', tone: 330, seconds: 20, twin: 'e2e-twin-b.mp4' },
  // Reserved for the cleanup spec's Recycle round trip, on the same terms as
  // e2e-trash.mp4 above.
  { file: 'e2e-cleanup.mp4', source: 'testsrc2=size=320x240:rate=25', tone: 660, seconds: 20 },
]

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-e2e-'))
const mediaDir = path.join(workDir, 'media')
const dataDir = path.join(workDir, 'data')
fs.mkdirSync(mediaDir, { recursive: true })
fs.mkdirSync(dataDir, { recursive: true })

// Playwright force-kills the webServer on Windows, so the signal handlers below
// never fire for a normal run. Sweep leftovers from earlier runs; a directory
// touched within the last hour may belong to a concurrently running suite, so
// leave it alone.
function pruneStaleRuns() {
  try {
    for (const entry of fs.readdirSync(os.tmpdir(), { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('videovault-e2e-')) continue
      const dir = path.join(os.tmpdir(), entry.name)
      if (dir === workDir) continue
      const { mtimeMs } = fs.statSync(dir)
      if (Date.now() - mtimeMs < 60 * 60 * 1000) continue
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    }
  } catch { /* another process may hold a file; next run retries */ }
}
pruneStaleRuns()

let child = null
let serverLog = ''
let cleanedUp = false

function fail(message) {
  throw new Error(message)
}

function runFfmpeg(args) {
  const result = spawnSync(require('ffmpeg-static'), args, { encoding: 'utf8' })
  if (result.status !== 0) {
    fail(`ffmpeg exited with ${result.status}: ${(result.stderr || '').trim().slice(-500)}`)
  }
}

async function request(pathname, init = {}) {
  const response = await fetch(`${base}${pathname}`, {
    ...init,
    headers: { 'X-VideoVault-Client': '1', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(10_000),
  })
  const text = await response.text()
  let body = null
  try { body = JSON.parse(text) } catch { /* HTML or an empty body */ }
  return { response, body, text }
}

async function waitFor(label, timeoutMs, probe) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (child && child.exitCode !== null) {
      fail(`the server exited with code ${child.exitCode} while waiting for ${label}\n${serverLog.slice(-2000)}`)
    }
    try {
      const value = await probe()
      if (value) return value
    } catch { /* still starting, or the phase is not ready */ }
    await sleep(250)
  }
  fail(`${label} did not finish within ${Math.round(timeoutMs / 1000)}s\n${serverLog.slice(-2000)}`)
}

function startServer() {
  const env = { ...process.env, PORT: String(port), VIDEOVAULT_DATA_DIR: dataDir }
  // Never inherit a shell's password/LAN decision: the specs need host rights
  // and a login-free loopback session.
  delete env.VIDEOVAULT_PASSWORD
  delete env.VIDEOVAULT_TRUST_LAN
  delete env.VIDEOVAULT_TRUST_PROXY
  // The metadata and scene-upgrade pipelines spawn ffmpeg for every clip at
  // startup and compete with the specs' own transcodes; neither is part of what
  // these tests assert.
  env.VIDEOVAULT_META_BACKFILL = '0'
  env.VIDEOVAULT_SCENE_UPGRADE = '0'
  // The face pipeline and duplicate checks stay on, as they are on a real
  // install. The face pipeline downloads nothing on its own: with no models in
  // the throwaway data directory it holds its queue until the settings panel's
  // Download button asks for them (server/core/face-pipeline.ts), so the People
  // page shows its real state instead of a switched-off feature. Point
  // E2E_FACE_MODELS at a data/models directory to seed them and let it run.
  delete env.VIDEOVAULT_FACE_PIPELINE
  delete env.VIDEOVAULT_DUPLICATES_PAUSED
  const proc = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc.stdout.on('data', (chunk) => {
    serverLog += chunk.toString()
    process.stdout.write(chunk)
  })
  proc.stderr.on('data', (chunk) => {
    serverLog += chunk.toString()
    process.stderr.write(chunk)
  })
  return proc
}

function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  if (child && child.exitCode === null) child.kill('SIGKILL')
  try {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch { /* Windows may still hold a file; the temp dir is disposable */ }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => { cleanup(); process.exit(0) })
}
process.on('exit', cleanup)
process.on('uncaughtException', (err) => {
  console.error(`[e2e] ${err instanceof Error ? err.stack : err}`)
  cleanup()
  process.exit(1)
})

async function main() {
  if (!fs.existsSync(path.join(root, 'dist', 'index.html'))) {
    fail('dist/index.html is missing — run `npm run build` first (the suite drives the built app)')
  }

  if (!empty) {
    console.log('[e2e] generating sample clips…')
    for (const sample of SAMPLES) {
      const args = [
        '-y', '-loglevel', 'error',
        '-f', 'lavfi', '-i', sample.source,
        '-f', 'lavfi', '-i', `sine=frequency=${sample.tone}`,
      ]
      if (sample.secondTone) args.push('-f', 'lavfi', '-i', `sine=frequency=${sample.secondTone}`)
      args.push('-map', '0:v:0', '-map', '1:a:0')
      if (sample.secondTone) args.push('-map', '2:a:0')
      args.push('-t', String(sample.seconds))
      if (sample.languages) {
        args.push('-metadata:s:a:0', `language=${sample.languages[0]}`)
        args.push('-metadata:s:a:1', `language=${sample.languages[1]}`)
      }
      args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(mediaDir, sample.file))
      runFfmpeg(args)
      if (sample.twin) fs.copyFileSync(path.join(mediaDir, sample.file), path.join(mediaDir, sample.twin))
    }
    // A language-tagged sidecar: the player discovers it next to the video and
    // labels it "English", which is what the subtitle menu spec asserts.
    fs.writeFileSync(
      path.join(mediaDir, 'e2e-sunrise.en.srt'),
      '1\n00:00:01,000 --> 00:00:05,000\nE2E subtitle line\n',
    )
  }

  if (process.env.E2E_FACE_MODELS) {
    fs.cpSync(path.resolve(process.env.E2E_FACE_MODELS), path.join(dataDir, 'models'), { recursive: true })
    console.log(`[e2e] face models seeded from ${process.env.E2E_FACE_MODELS}`)
  }

  console.log(`[e2e] starting the server on ${base}${empty ? ' (empty library)' : ''}…`)
  child = startServer()

  await waitFor('the health check', 120_000, async () => {
    const { response, body } = await request('/api/health')
    if (response.status !== 200 || !body?.success) return null
    if (!body.data?.database?.writable || !body.data?.ffmpeg?.available) return null
    return body.data
  })

  if (!empty) {
    const added = await request('/api/scan-paths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: mediaDir }),
    })
    if (!added.body?.success) fail(`adding the scan path failed: ${added.text.slice(0, 400)}`)

    const videos = await waitFor('the first scan', 120_000, async () => {
      const { body } = await request('/api/videos?limit=50')
      const rows = body?.data?.videos
      return Array.isArray(rows) && rows.length >= SAMPLES.length ? rows : null
    })
    console.log(`[e2e] indexed ${videos.length} clip(s): ${videos.map(video => video.name).join(', ')}`)
  }
  console.log('[e2e] ready')

  // Stay attached for as long as Playwright keeps the webServer alive; an
  // unexpected server exit must end this wrapper (and the run) instead of
  // leaving a dead URL that only fails later inside the specs.
  await new Promise((resolve) => {
    child.once('exit', (code) => {
      if (!cleanedUp) console.error(`[e2e] the server exited unexpectedly with code ${code}`)
      resolve()
    })
  })
  if (!cleanedUp) process.exitCode = 1
}

try {
  await main()
} catch (err) {
  console.error(`[e2e] FAIL — ${err instanceof Error ? err.message : err}`)
  process.exitCode = 1
} finally {
  cleanup()
}
