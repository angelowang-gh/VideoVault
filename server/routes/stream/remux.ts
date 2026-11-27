import fs from 'fs'
import { spawn } from 'child_process'
import express from 'express'
import ffmpegPath from 'ffmpeg-static'
import { app } from '../../app'
import { REMUX_DIR, getRemuxPath, toExternalPath } from '../../core/paths'
import { acquireFfmpegSlot, releaseFfmpegSlot, tryDeferFfmpegLaunch, trackFfmpegProcess } from '../../core/media'
import { createRateLimiter } from '../../core/rate-limit'

// Cross-module wiring (symbols moved with their owning state).
import { enforceCacheLimitQuietly } from './cache'
export const remuxLimiter = createRateLimiter({ capacity: 6, refillPerSecond: 0.2 })

// --- On-demand container remux ---
// Browsers only demux a handful of containers (MP4/WebM). Files in Flash-era
// or other wrappers (FLV, MKV, AVI, MPEG-PS/TS...) usually still carry
// H.264/AAC streams the browser CAN decode, so a lossless `-c copy` remux into
// MP4 makes them playable without re-encoding. Streams whose codecs themselves
// are unsupported (WMV3...) fail the remux and the client falls back to the
// system player. Generated once per video into data/remuxed/<id>.mp4.
export const REMUX_EXTENSIONS = new Set([
  'flv', 'mkv', 'avi', 'wmv', 'asf', 'divx', 'mpg', 'mpeg', 'mpe', 'ts', 'm2ts', 'vob', '3gp', '3g2',
])

// Codecs no browser can decode even inside a friendly container. Remuxing a
// file that carries one produces an equally unplayable file, so the attempt is
// refused up front. Keep in sync with LEGACY_VIDEO_CODECS in src/lib/types.ts.
export const LEGACY_VIDEO_CODECS = new Set([
  'vp6', 'vp6f', 'vp6a', 'h263', 'h263i', 'flv1', 'wmv1', 'wmv2', 'wmv3',
  'wmv3image', 'wmva', 'vc1', 'mpeg4', 'msmpeg4v1', 'msmpeg4v2', 'msmpeg4v3',
  'rv30', 'rv40', 'theora', 'indeo3', 'indeo4', 'indeo5',
])

// Live remux/convert progress (% of the source duration + encoder speed),
// surfaced through /api/videos/:videoId/remux-progress while a job runs.
// `done`/`error` mark how a finished job ended.
export const remuxProgress = new Map<string, { percent: number; speed: number | null; running: boolean; done?: boolean; error?: string }>()

// A terminal progress entry only needs to survive long enough for the last
// poll to see it. Leaving every finished job in the map for the rest of the
// process run made both progress maps grow with the number of videos ever
// transcoded. The timer deletes only its own entry, so a re-run for the same
// video is never erased by the previous run's expiry.
export const PROGRESS_TERMINAL_TTL_MS = 15 * 60 * 1000
export function setTerminalProgress<T>(map: Map<string, T>, key: string, entry: T, ttlMs = PROGRESS_TERMINAL_TTL_MS): void {
  map.set(key, entry)
  const timer = setTimeout(() => { if (map.get(key) === entry) map.delete(key) }, ttlMs)
  timer.unref?.()
}

export const remuxJobs = new Map<string, Promise<boolean>>()
// Live children by video so a client disconnect can kill only its own remux.
export const remuxProcs = new Map<string, ReturnType<typeof spawn>>()
// Remuxes are full-file copies: cap them independently of the short-lived pool
// jobs so a burst of ?remux=1 requests cannot monopolize every ffmpeg slot.
export const REMUX_MAX_ACTIVE = 2
export let remuxActive = 0
// Responses awaiting one remux job (several viewers can share it). The job is
// only cancelled once the last of them disconnects.
export const remuxWaiters = new Map<string, Set<express.Response>>()

export function cancelRemux(videoId: string): void {
  const proc = remuxProcs.get(videoId)
  if (proc) {
    try { proc.kill() } catch { /* already gone */ }
  }
}

export function trackRemuxWaiter(videoId: string, res: express.Response): (disconnected: boolean) => void {
  let waiters = remuxWaiters.get(videoId)
  if (!waiters) { waiters = new Set(); remuxWaiters.set(videoId, waiters) }
  waiters.add(res)
  let released = false
  return (disconnected: boolean) => {
    if (released) return
    released = true
    waiters!.delete(res)
    if (waiters!.size === 0) {
      remuxWaiters.delete(videoId)
      // Only a genuine disconnect cancels; a successful caller finishing its
      // range request must not kill the shared remux for a still-active viewer.
      if (disconnected) cancelRemux(videoId)
    }
  }
}

// Exported for the spawn-failure leak regression tests (ffmpeg-pool.test.cjs).
export function remuxToMp4(videoId: string, videoPath: string, durationSeconds: number | undefined): Promise<boolean> {
  const pending = remuxJobs.get(videoId)
  if (pending) return pending
  if (remuxActive >= REMUX_MAX_ACTIVE) return Promise.resolve(false)
  remuxActive++
  const job = (async () => {
    const outPath = getRemuxPath(videoId)
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return true
    fs.mkdirSync(REMUX_DIR, { recursive: true })
    const tmpPath = `${outPath}.tmp-${Date.now()}.mp4`
    // Dropped on the retry after a subtitle pass that the MP4 muxer rejects
    // (bitmap subtitles such as PGS/DVD cannot become mov_text).
    let withSubtitles = true
    const ok = await new Promise<boolean>(resolve => {
      let settled = false
      function finish(ok: boolean) {
        // `error` precedes `close` on a failed spawn; both reach this handler,
        // so releasing the shared ffmpeg slot twice would lift the cap.
        if (settled) return
        settled = true
        releaseFfmpegSlot()
        remuxProcs.delete(videoId)
        remuxActive--
        resolve(ok)
      }
      // Runs one ffmpeg attempt. The caller already holds a pool slot, and the
      // subtitle retry reuses it: acquiring a second slot per attempt would
      // leak one every time a bitmap-subtitle file is remuxed, and a handful
      // of those would starve every other ffmpeg job in the app.
      const spawnAttempt = () => {
        if (!ffmpegPath) { finish(false); return }
        let buffer = ''
        // Map every video and audio stream explicitly: the default stream
        // selection keeps only one of each, so a dual-language file lost its
        // second track on remux. Capital -map 0:V matters — ffmpeg reports
        // embedded cover art as a real "Video: mjpeg (attached pic)" stream,
        // so a lowercase 0:v muxes the poster in as a second video track.
        // Text subtitles come along as mov_text (the only subtitle format MP4
        // carries) — bitmap subtitles cannot be converted, so a failure retries
        // without them instead of losing the whole remux. Attachments and data
        // streams stay out on purpose; the MP4 muxer rejects them.
        const streamArgs = withSubtitles
          ? ['-map', '0:V', '-map', '0:a?', '-map', '0:s?', '-c', 'copy', '-c:s', 'mov_text']
          : ['-map', '0:V', '-map', '0:a?', '-sn', '-dn', '-c', 'copy']
        // faststart moves the index to the head so playback starts from the
        // first range request; -progress reports out_time for the UI.
        const proc = spawn(ffmpegPath, [
          '-hide_banner', '-nostats', '-y', '-progress', 'pipe:1',
          '-i', toExternalPath(videoPath), ...streamArgs, '-movflags', '+faststart', '-f', 'mp4', toExternalPath(tmpPath),
        ], { windowsHide: true })
        trackFfmpegProcess(proc)
        remuxProcs.set(videoId, proc)
        proc.stdout?.on('data', (d: Buffer) => {
          buffer += d.toString()
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          const get = (key: string) => lines.find(l => l.startsWith(`${key}=`))
          const outTime = get('out_time_ms') ?? get('out_time_us')
          const speedMatch = get('speed')?.match(/([\d.]+)x/)
          if (outTime !== undefined || speedMatch) {
            // ffmpeg's out_time_ms is misnamed: the value is microseconds.
            const seconds = outTime !== undefined ? Number(outTime.split('=')[1]) / 1e6 : undefined
            const percent = seconds !== undefined && durationSeconds
              ? Math.min(99, Math.max(0, Math.round(seconds / durationSeconds * 100)))
              : 0
            remuxProgress.set(videoId, { percent, speed: speedMatch ? Number(speedMatch[1]) : null, running: true })
          }
        })
        proc.on('close', code => {
          // A failed spawn reaches `error` (which already settled the job)
          // *and* then `close`; the guard lives here at the entry — not only
          // inside finish() — so the subtitle retry can never re-spawn after
          // the job is over, racing the caller's tmp-file cleanup slot-free.
          if (settled) return
          if (code !== 0 && withSubtitles) {
            // The subtitle pass is the only new failure mode the remux can
            // hit: bitmap subtitles (PGS, DVD, DVB) have no mov_text form.
            // Retry once without them — losing subtitles beats losing playback.
            withSubtitles = false
            remuxProgress.set(videoId, { percent: 0, speed: null, running: true })
            console.log('[remux] subtitle pass failed, retrying without subtitles:', videoId)
            spawnAttempt()
            return
          }
          setTerminalProgress(remuxProgress, videoId, {
            percent: 100, speed: null, running: false,
            ...(code === 0 ? { done: true } : { error: `ffmpeg exited with code ${code}` }),
          })
          if (code === 0) enforceCacheLimitQuietly()
          finish(code === 0)
        })
        proc.on('error', err => {
          console.error('[ffmpeg spawn error]', err.message)
          remuxProgress.delete(videoId)
          finish(false)
        })
      }
      const launch = () => {
        if (!acquireFfmpegSlot()) {
          // The old uncapped defer let a burst of remuxes grow the wait list
          // without bound and starve every other ffmpeg user.
          if (!tryDeferFfmpegLaunch(launch)) {
            setTerminalProgress(remuxProgress, videoId, { percent: 0, speed: null, running: false, error: 'transcode queue is full' })
            finish(false)
          }
          return
        }
        spawnAttempt()
      }
      launch()
    })
    if (ok && fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
      fs.renameSync(tmpPath, outPath)
      return true
    }
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch { /* retried next request */ }
    return false
  })()
  remuxJobs.set(videoId, job)
  // The cleanup clone must not outlive the callers' handling: a rejection
  // here (renameSync, shutdown cancel) would otherwise be unhandled.
  void job.finally(() => remuxJobs.delete(videoId)).catch(() => {})
  return job
}

// Pollable remux progress for the player's "Preparing a compatible stream"
// overlay. Silent while no remux is running.
app.get('/api/videos/:videoId/remux-progress', (req, res) => {
  const { videoId } = req.params
  if (!/^\w+$/.test(videoId)) {
    res.status(400).json({ success: false, error: 'Invalid video id' })
    return
  }
  const progress = remuxProgress.get(videoId) ?? { percent: 0, speed: null, running: false }
  res.json({ success: true, data: progress })
})
