import fs from 'fs'
import { spawn } from 'child_process'
import ffmpegPath from 'ffmpeg-static'
import type express from 'express'
import { defaultMeta, persistVideoMeta } from './data'
import { noteLibraryChanged } from './scan'
import { loadData } from './data'

// --- Safe file streaming ---
// Destroy the read stream when the client disconnects mid-stream; otherwise
// aborted range requests leak file handles until the server hits EMFILE.
function streamFile(filePath: string, res: express.Response, options?: { start?: number; end?: number }) {
  const stream = fs.createReadStream(filePath, options)
  // Without this handler a read error (file replaced, drive gone) surfaces as an
  // unhandled 'error' event and the response hangs until the socket times out.
  stream.on('error', (err: Error) => {
    if (!stream.destroyed) stream.destroy()
    if (res.headersSent) res.destroy(err)
    else res.status(500).json({ success: false, error: 'Failed to read file' })
  })
  stream.pipe(res)
  res.on('close', () => { if (!stream.destroyed) stream.destroy() })
}

// --- Range header parsing ---
// Returns null when the header should be ignored (reply with the full body),
// 'unsatisfiable' when it is a byte range we cannot serve (reply 416).
type RangeSpec = { start: number; end: number }

function parseRangeHeader(header: string | undefined, fileSize: number): RangeSpec | null | 'unsatisfiable' {
  if (!header) return null
  const match = /^bytes=(.*)$/.exec(header.trim())
  // RFC 7233: a range unit we do not understand must be ignored.
  if (!match) return null
  const spec = match[1].trim()
  // Multi-range responses are not implemented; ignoring the header is allowed.
  if (spec.includes(',')) return null

  const dash = spec.indexOf('-')
  if (dash < 0) return 'unsatisfiable'
  const rawStart = spec.slice(0, dash).trim()
  const rawEnd = spec.slice(dash + 1).trim()
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  if (rawStart && !/^\d+$/.test(rawStart)) return 'unsatisfiable'
  if (rawEnd && !/^\d+$/.test(rawEnd)) return 'unsatisfiable'

  let start: number
  let end: number
  if (!rawStart) {
    // suffix-byte-range-spec: the last N bytes of the representation.
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, fileSize - suffix)
    end = fileSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Math.min(Number(rawEnd), fileSize - 1) : fileSize - 1
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'unsatisfiable'
  if (start > end || start >= fileSize) return 'unsatisfiable'
  return { start, end }
}
// On-demand server-side thumbnail generation with ffmpeg.
// A capped pool of ffmpeg processes keeps burst scrolls from forking hundreds.
const THUMB_WIDTH = 320
const FFMPEG_MAX_CONCURRENT = 4
// Run a pooled ffmpeg process and collect stderr for parsing (scene
// detection, probing). The pool bounds concurrency with thumbnail generation.
function runFfmpegCollect(args: string[], timeoutMs = 60000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeFfmpeg--
      const next = ffmpegWaiters.shift()
      if (next) next()
      fn()
    }
    let timer: NodeJS.Timeout | undefined
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { finish(() => reject(new Error('ffmpeg is unavailable'))); return }
      activeFfmpeg++
      let output = ''
      const proc = spawn(ffmpegPath, ['-hide_banner', '-nostats', '-y', ...args], { windowsHide: true })
      timer = setTimeout(() => {
        proc.kill()
        finish(() => reject(new Error('ffmpeg timed out')))
      }, timeoutMs)
      proc.stderr?.on('data', (d: Buffer) => { output += d.toString() })
      proc.on('close', () => finish(() => resolve(output)))
      proc.on('error', (err: Error) => finish(() => reject(err)))
    }
    launch()
  })
}

function runFfmpeg(args: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve(false); return }
      activeFfmpeg++
      const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true })
      proc.stderr?.on('data', (d: Buffer) => console.error('[ffmpeg]', d.toString().trim()))
      proc.on('close', code => finish(code === 0))
      proc.on('error', (err: Error) => { console.error('[ffmpeg spawn error]', err.message); finish(false) })
      function finish(ok: boolean) {
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(ok)
      }
    }
    launch()
  })
}
// --- Container metadata probing ---
// `ffmpeg -i` prints the input's metadata (duration, EXIF make/model) to
// stderr and exits non-zero because no output file is given. Shares the
// ffmpeg process pool with thumbnail generation.
export interface ProbeInfo {
  duration?: number
  device?: string
  /** First video stream's codec name (h264, vp6f, mpeg4...). */
  codec?: string
}

const probeJobs = new Map<string, Promise<ProbeInfo>>()

function parseProbeOutput(stderr: string): ProbeInfo {
  const result: ProbeInfo = {}
  const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (durationMatch) {
    result.duration = Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
  }
  // "Stream #0:0[0x1](und): Video: vp6f, yuv420p, ..." — the bare codec name
  // sits right after "Video:" before any profile parentheses.
  const codecMatch = stderr.match(/:\s*Video:\s*([a-zA-Z0-9_]+)/)
  if (codecMatch) result.codec = codecMatch[1].toLowerCase()
  const make = stderr.match(/^\s*make\s*:\s*(.+)$/mi)?.[1]?.trim()
  const model = stderr.match(/^\s*model\s*:\s*(.+)$/mi)?.[1]?.trim()
  if (make && model && make.toLowerCase() !== model.toLowerCase()) {
    result.device = `${make} ${model}`
  } else if (make || model) {
    result.device = model || make
  }
  return result
}

function probeVideoInfo(videoPath: string): Promise<ProbeInfo> {
  return new Promise(resolve => {
    let settled = false
    const launch = () => {
      if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) {
        ffmpegWaiters.push(launch)
        return
      }
      if (!ffmpegPath) { resolve({}); return }
      activeFfmpeg++
      const finish = (info: ProbeInfo) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        activeFfmpeg--
        const next = ffmpegWaiters.shift()
        if (next) next()
        resolve(info)
      }
      const proc = spawn(ffmpegPath, ['-hide_banner', '-i', videoPath], { windowsHide: true })
      let stderr = ''
      proc.stdout?.resume()
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timer = setTimeout(() => { try { proc.kill() } catch { /* already gone */ } finish({}) }, 20000)
      proc.on('close', () => finish(parseProbeOutput(stderr)))
      proc.on('error', () => finish({}))
    }
    launch()
  })
}

function probeVideoInfoCached(videoId: string, videoPath: string): Promise<ProbeInfo> {
  const pending = probeJobs.get(videoId)
  if (pending) return pending
  const job = probeVideoInfo(videoPath)
  probeJobs.set(videoId, job)
  job.finally(() => probeJobs.delete(videoId))
  return job
}

// Records the container's video codec once per video so the UI can annotate
// codecs browsers cannot decode (VP6/H.263...). Fire-and-forget from the
// thumbnail path; the write bumps the library version so clients pick the
// badge up on their next refresh.
function captureVideoCodec(videoId: string, videoPath: string): Promise<void> {
  if (typeof loadData().videoMeta[videoId]?.codec === 'string') return Promise.resolve()
  return probeVideoInfoCached(videoId, videoPath).then(info => {
    if (!info.codec) return
    const fresh = loadData()
    const meta = { ...(fresh.videoMeta[videoId] || { ...defaultMeta }) }
    if (typeof meta.codec === 'string') return
    meta.codec = info.codec
    fresh.videoMeta[videoId] = meta
    persistVideoMeta(videoId)
    noteLibraryChanged()
  }, () => { /* probe failed; retried on a later thumbnail request */ })
}

let activeFfmpeg = 0
const ffmpegWaiters: Array<() => void> = []

// The pool handout: domain modules that drive their own long-running ffmpeg
// jobs (remux, HLS, convert) borrow a slot through these instead of touching
// the counters directly.
export function acquireFfmpegSlot(): boolean {
  if (activeFfmpeg >= FFMPEG_MAX_CONCURRENT) return false
  activeFfmpeg++
  return true
}
export function releaseFfmpegSlot(): void {
  activeFfmpeg--
  const next = ffmpegWaiters.shift()
  if (next) next()
}
export function deferFfmpegLaunch(launch: () => void): void { ffmpegWaiters.push(launch) }

export { streamFile, parseRangeHeader, THUMB_WIDTH, FFMPEG_MAX_CONCURRENT, runFfmpeg, runFfmpegCollect, probeVideoInfoCached, captureVideoCodec }