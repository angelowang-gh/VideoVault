import fs from 'fs'
import http from 'http'
import https from 'https'
import os from 'os'
import path from 'path'
import tls from 'tls'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import { createRequire } from 'node:module'
import type { Socket } from 'net'
import { URL } from 'url'
import type { InferenceSession, Tensor } from 'onnxruntime-node'
import { MODELS_DIR, ensureDataDir } from './paths'

// --- Server-side face engine (insightface buffalo family) ---
// Detection (SCRFD-10GF) and recognition (ArcFace r50) run fully on the server
// through onnxruntime-node: the browser is never involved, so closing every
// tab (or watching a video) cannot stop the pipeline. The two models come from
// the official insightface buffalo_l release; they are downloaded once into
// data/models/ when the operator explicitly asks for it (the settings panel's
// download button), never silently from a background tick.

// The require is built at call time so merely importing this module never
// loads onnxruntime (the VM test harness stubs half the world and must not
// pay for a native ML runtime it never uses). __filename does not exist in
// ESM contexts (tsx dev runs this file as ESM), so resolve from the project
// root then.
function lazyRequire() {
  const base = typeof __filename === 'string'
    ? __filename
    : path.join(process.cwd(), 'package.json')
  return createRequire(base)
}

export const FACE_ENGINE_ID = 'buffalo-l-arc512'
// insightface's ArcFace reference: descriptor length doubles face-api's, and
// cosine similarity on the L2-normalized vectors is the similarity metric.
export const FACE_DESCRIPTOR_LENGTH = 512
// Legacy browser-engine records keep their 128-d descriptors; they stay valid
// for display and can only cluster among themselves.
export const LEGACY_FACE_DESCRIPTOR_LENGTH = 128

// Cosine similarity thresholds. Same-person scores for buffalo_l land mostly
// above 0.5, different-person mostly below 0.35. The auto-join bar sits just
// above the different-person band: the library owner prefers an occasional
// wrong merge (splittable in the Manage UI) over the flood of single-face
// "Person N" fragments a stricter bar produced.
export const FACE_JOIN_SIMILARITY = 0.4
export const FACE_MERGE_SUGGESTION_SIMILARITY = 0.36
// Duplicate faces of one person within a single video (many frames, same
// head) are near-identical; this only needs to separate "same head" from
// "different person", not impostors.
export const FACE_VIDEO_DEDUPE_SIMILARITY = 0.6
// A detection whose descriptor is this close to a suppressed (user-marked
// false-positive) descriptor is the same wrong face again — drop it.
export const FACE_SUPPRESS_SIMILARITY = 0.6

export type FaceModelState = 'ready' | 'missing' | 'downloading' | 'error' | 'disabled'

export interface FaceModelStatus {
  state: FaceModelState
  receivedBytes: number
  totalBytes: number
  error?: string
}

const DETECTOR_FILE = 'det_10g.onnx'
const RECOGNIZER_FILE = 'w600k_r50.onnx'
// The official model zoo package; both models ship inside this one archive
// (275,951,529 bytes ≈ 263 MiB). Sources are tried in the order below. The
// GitHub API asset endpoint comes first: on networks where plain github.com
// is unreachable, api.github.com and its asset CDN host still answer (the
// API hands out a 302 to that CDN), so it is the one address this download
// can complete on. The release-page link follows for networks where it is
// the other way around, and VIDEOVAULT_MODEL_URL last, for deployments with
// a mirror of their own.
const MODEL_ASSET_API_URL = 'https://api.github.com/repos/deepinsight/insightface/releases/assets/372348396'
const MODEL_RELEASE_URL = 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip'

function modelPackageUrls(): string[] {
  const urls = [MODEL_ASSET_API_URL, MODEL_RELEASE_URL]
  const custom = process.env.VIDEOVAULT_MODEL_URL?.trim()
  if (custom) urls.push(custom)
  return urls
}

function modelPath(file: string): string {
  return path.join(MODELS_DIR, file)
}

function hasModels(): boolean {
  try {
    return fs.existsSync(modelPath(DETECTOR_FILE)) && fs.existsSync(modelPath(RECOGNIZER_FILE))
  } catch {
    return false
  }
}

export function hasFaceModels(): boolean {
  return hasModels()
}

// --- One-time model download ---
// The archive is ≈263 MiB (275,951,529 bytes), so it is streamed to a
// temporary file (never held in memory), its length is asserted against the
// server's Content-Length, and the request gets an inactivity timeout plus
// retries. A proxy is honored through HTTPS_PROXY/HTTP_PROXY (+ NO_PROXY)
// for installations whose only route to GitHub is an explicit proxy. Nothing
// here runs unless ensureFaceModels() is called — the pipeline tick never
// downloads on its own.

const MODEL_DOWNLOAD_ATTEMPTS = 3
const MODEL_DOWNLOAD_RETRY_DELAY_MS = 5_000
// Inactivity, not total duration: a slow-but-alive download may take minutes.
const MODEL_DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
const MODEL_DOWNLOAD_MAX_REDIRECTS = 5
const MIN_ARCHIVE_BYTES = 1 * 1024 * 1024
const MIN_MODEL_BYTES = 1 * 1024 * 1024
const MODEL_DOWNLOAD_HEADERS: http.OutgoingHttpHeaders = {
  'user-agent': 'VideoVault/0.1 (+insightface buffalo_l download)',
  accept: 'application/octet-stream',
}

class DownloadError extends Error {
  constructor(message: string, readonly retryable: boolean = true) {
    super(message)
  }
}

let download: Promise<void> | null = null
const modelStatus: FaceModelStatus = { state: hasModels() ? 'ready' : 'missing', receivedBytes: 0, totalBytes: 0 }

function setModelState(state: FaceModelState, patch: Partial<FaceModelStatus> = {}): void {
  modelStatus.state = state
  modelStatus.receivedBytes = patch.receivedBytes ?? modelStatus.receivedBytes
  modelStatus.totalBytes = patch.totalBytes ?? modelStatus.totalBytes
  modelStatus.error = patch.error
}

export function getFaceModelStatus(): FaceModelStatus {
  if (modelStatus.state === 'missing' && hasModels()) setModelState('ready')
  return { ...modelStatus }
}

// Honors the conventional proxy environment variables; only plain HTTP
// proxies are supported (CONNECT tunneling), which is what corporate and
// local proxy clients expose.
function proxyForTarget(target: URL): URL | null {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY
    || process.env.http_proxy || process.env.HTTP_PROXY
  if (!raw) return null
  const noProxy = process.env.no_proxy || process.env.NO_PROXY
  if (noProxy) {
    const hostname = target.hostname.toLowerCase()
    for (const rule of noProxy.split(',')) {
      const pattern = rule.trim().toLowerCase()
      if (!pattern) continue
      if (pattern === '*') return null
      const suffix = pattern.replace(/^\./, '').split(':')[0]
      if (hostname === suffix || hostname.endsWith(`.${suffix}`)) return null
    }
  }
  try {
    const proxy = new URL(raw)
    return proxy.protocol === 'http:' ? proxy : null
  } catch {
    return null
  }
}

function openTunnel(target: URL, proxy: URL): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const authority = `${target.hostname}:${target.port || 443}`
    const headers: http.OutgoingHttpHeaders = { host: authority }
    if (proxy.username || proxy.password) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
      headers['proxy-authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`
    }
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: authority,
      headers,
      setHost: false,
    })
    req.setTimeout(MODEL_DOWNLOAD_IDLE_TIMEOUT_MS, () => {
      req.destroy(new DownloadError('proxy CONNECT timed out'))
    })
    req.once('connect', (response, socket) => {
      if ((response.statusCode ?? 0) !== 200) {
        socket.destroy()
        reject(new DownloadError(`proxy CONNECT failed: HTTP ${response.statusCode}`, false))
        return
      }
      resolve(socket)
    })
    req.once('error', reject)
    req.end()
  })
}

// One HTTP GET, following redirects (GitHub releases redirect to a CDN host),
// with an inactivity timeout on the request and on the response body.
function requestOnce(target: URL, redirects: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const onResponse = (response: http.IncomingMessage): void => {
      const status = response.statusCode ?? 0
      const location = response.headers.location
      if (status >= 300 && status < 400 && location && redirects < MODEL_DOWNLOAD_MAX_REDIRECTS) {
        response.resume()
        resolve(requestOnce(new URL(location, target), redirects + 1))
        return
      }
      if (status !== 200) {
        response.resume()
        reject(new DownloadError(`HTTP ${status} from ${target.hostname}`, status >= 500 || status === 408 || status === 429))
        return
      }
      response.setTimeout(MODEL_DOWNLOAD_IDLE_TIMEOUT_MS, () => {
        response.destroy(new DownloadError('model download stalled (no data for 60 s)'))
      })
      resolve(response)
    }
    const start = (transport: typeof http | typeof https, agent?: http.Agent): void => {
      const request = (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void): http.ClientRequest => (
        transport === https ? https.request(url, options, callback) : http.request(url, options, callback)
      )
      const req = request(target, { headers: MODEL_DOWNLOAD_HEADERS, ...(agent ? { agent } : {}) }, onResponse)
      req.setTimeout(MODEL_DOWNLOAD_IDLE_TIMEOUT_MS, () => {
        req.destroy(new DownloadError('model download timed out (no connection activity for 60 s)'))
      })
      req.once('error', reject)
      req.end()
    }
    const proxy = proxyForTarget(target)
    if (!proxy || target.protocol !== 'https:') {
      start(target.protocol === 'https:' ? https : http)
      return
    }
    void (async () => {
      try {
        const socket = await openTunnel(target, proxy)
        const tlsSocket = tls.connect({
          socket,
          servername: target.hostname,
          ALPNProtocols: ['http/1.1'],
        })
        await new Promise<void>((resolved, failed) => {
          tlsSocket.once('secureConnect', resolved)
          tlsSocket.once('error', failed)
        })
        // The tunnel already owns the connected TLS socket; the agent hands it
        // to the request instead of opening a second connection.
        const agent = new https.Agent({ keepAlive: false })
        ;(agent as unknown as { createConnection: () => tls.TLSSocket }).createConnection = () => tlsSocket
        start(https, agent)
      } catch (err) {
        reject(err as Error)
      }
    })()
  })
}

// Streams the archive to `<zip>.part`, then atomically promotes it once the
// received byte count matches the advertised Content-Length.
async function streamArchive(response: http.IncomingMessage, partPath: string): Promise<number> {
  const total = Number(response.headers['content-length'] || 0)
  setModelState('downloading', { receivedBytes: 0, totalBytes: total })
  let received = 0
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      modelStatus.receivedBytes = received
      callback(null, chunk)
    },
  })
  await pipeline(response, counter, fs.createWriteStream(partPath))
  if (total > 0 && received !== total) {
    throw new DownloadError(`download truncated: ${received} of ${total} bytes`)
  }
  if (received < MIN_ARCHIVE_BYTES) {
    throw new DownloadError(`download is implausibly small: ${received} bytes`)
  }
  return received
}

// Tries every source in order and keeps each failure; the thrown error names
// all of them, so the operator sees which mirrors were reached and why each
// one failed instead of one opaque address.
async function downloadArchive(zipPath: string): Promise<number> {
  const partPath = `${zipPath}.part`
  const failures: string[] = []
  // Carry the per-source verdict out of the aggregate: a 404 from every
  // mirror must stop at once, while a truncated stream or a 500 is worth the
  // three outer attempts. Collapsing everything to "not retryable" used to
  // make the retry counter and requestOnce's classification dead code.
  let retryable = false
  const record = (err: unknown): void => {
    if (!(err instanceof DownloadError) || err.retryable) retryable = true
  }
  for (const source of modelPackageUrls()) {
    fs.rmSync(partPath, { force: true })
    let response: http.IncomingMessage
    try {
      response = await requestOnce(new URL(source), 0)
    } catch (err) {
      record(err)
      failures.push(`${source}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }
    try {
      const received = await streamArchive(response, partPath)
      fs.renameSync(partPath, zipPath)
      return received
    } catch (err) {
      record(err)
      fs.rmSync(partPath, { force: true })
      failures.push(`${source}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  throw new DownloadError(`all model sources failed — ${failures.join('; ')}`, retryable)
}

function extractModels(zipPath: string): void {
  const AdmZip = lazyRequire()('adm-zip') as new (data: string) => {
    getEntries: () => Array<{ entryName: string }>
    extractEntryTo: (entryName: string, targetPath: string, maintainEntryPath: boolean, overwrite: boolean) => boolean
  }
  // adm-zip inflates through zlib, which rejects corrupted deflate streams, so
  // a damaged archive fails here instead of loading a broken ONNX session.
  const zip = new AdmZip(zipPath)
  const names = zip.getEntries().map(entry => entry.entryName)
  // Strict whitelist instead of a suffix match: the entry is either the bare
  // file name or `<package-dir>/<file>` where the directory has no `..` and no
  // further separators, so the accepted name can only resolve inside the
  // models directory no matter what adm-zip does with entry paths.
  const matchesModelEntry = (entryName: string, file: string): boolean => {
    if (entryName === file) return true
    const parts = entryName.split('/')
    return parts.length === 2 && parts[0] !== '..' && parts[1] === file
  }
  for (const file of [DETECTOR_FILE, RECOGNIZER_FILE]) {
    const entryName = names.find(name => matchesModelEntry(name, file))
    if (!entryName) throw new Error(`package is missing ${file}`)
    zip.extractEntryTo(entryName, MODELS_DIR, false, true)
  }
  for (const file of [DETECTOR_FILE, RECOGNIZER_FILE]) {
    const size = fs.statSync(modelPath(file)).size
    if (size < MIN_MODEL_BYTES) throw new Error(`${file} looks truncated (${size} bytes)`)
  }
}

async function downloadModels(): Promise<void> {
  ensureDataDir()
  fs.mkdirSync(MODELS_DIR, { recursive: true })
  const zipPath = path.join(MODELS_DIR, 'buffalo_l.zip')
  setModelState('downloading', { receivedBytes: 0, totalBytes: 0 })
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= MODEL_DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const received = await downloadArchive(zipPath)
      extractModels(zipPath)
      fs.rmSync(zipPath, { force: true })
      setModelState('ready', { receivedBytes: received, totalBytes: received })
      return
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      fs.rmSync(zipPath, { force: true })
      fs.rmSync(`${zipPath}.part`, { force: true })
      const retryable = err instanceof DownloadError ? err.retryable : true
      if (attempt < MODEL_DOWNLOAD_ATTEMPTS && retryable) {
        console.error(`[face-engine] model download attempt ${attempt} failed — retrying:`, lastError.message)
        await new Promise(resolve => setTimeout(resolve, MODEL_DOWNLOAD_RETRY_DELAY_MS))
        setModelState('downloading', { receivedBytes: 0, totalBytes: 0 })
        continue
      }
      break
    }
  }
  setModelState('error', {
    error: `${lastError?.message ?? 'model download failed'}`
      + ' Set VIDEOVAULT_MODEL_URL to a reachable mirror, or import buffalo_l.zip from disk (Settings → Face engine → Import model zip).',
    receivedBytes: 0,
    totalBytes: 0,
  })
  throw lastError ?? new Error('model download failed')
}

// Import from an archive the operator already has — downloaded on a machine
// with better connectivity, or handed over by an admin. The same strict
// entry checks as the download path apply. The archive file itself is kept:
// it is the operator's file, not this function's temporary one. Concurrent
// with a running download this must not be called (the route refuses).
export function importModelPackage(zipPath: string): void {
  ensureDataDir()
  fs.mkdirSync(MODELS_DIR, { recursive: true })
  let stat: fs.Stats
  try {
    stat = fs.statSync(zipPath)
  } catch {
    throw new Error(`no such file: ${zipPath}`)
  }
  if (!stat.isFile()) throw new Error(`not a file: ${zipPath}`)
  extractModels(zipPath)
  const [detectorBytes, recognizerBytes] = [DETECTOR_FILE, RECOGNIZER_FILE]
    .map(file => fs.statSync(modelPath(file)).size)
  setModelState('ready', {
    receivedBytes: detectorBytes + recognizerBytes,
    totalBytes: detectorBytes + recognizerBytes,
  })
}

// What the operator's "download" button may do given the current state. Kept
// pure so the HTTP layer's force/concurrency contract can be tested without a
// 263 MiB download: a second request while one is streaming must be a 409,
// not a silent join, and `force` is what starts a fresh download when the
// weights are already on disk.
export function planModelDownload(state: FaceModelState, force: boolean): 'start' | 'noop' | 'conflict' {
  if (state === 'downloading') return 'conflict'
  if (force || state !== 'ready') return 'start'
  return 'noop'
}

// Kick the download off once; `force` lets the settings panel retry after a
// failure or replace weights already on disk. Resolves only when the models
// are on disk. Concurrent callers still join the one in-flight writer.
export function ensureFaceModels(options: { force?: boolean } = {}): Promise<void> {
  if (!options.force && hasModels()) return Promise.resolve()
  // Never start a second writer on the same `.part` file: two concurrent
  // downloads interleave into one stream and extract a corrupt archive. A
  // force retry only matters after the previous attempt settled (the finally
  // clears `download`), so an active job is always joined instead.
  if (download) return download
  download = downloadModels().finally(() => { download = null })
  return download
}

// --- Raw model sessions ---

interface ScrfdFace {
  bbox: [number, number, number, number] // x1, y1, x2, y2 in source pixels
  score: number
  kps: Array<[number, number]> // 5 landmarks in source pixels
}

export interface AlignedFace {
  // RGBA pixels of the aligned 112x112 crop, ready for the recognizer.
  rgba: Uint8Array
  size: number
}

interface Sessions {
  detect: { run: InferenceSession['run']; inputNames: readonly string[] }
  recognize: { run: InferenceSession['run']; inputNames: readonly string[] }
}

let sessions: Sessions | null = null
let sessionsPromise: Promise<Sessions> | null = null

// Settings-driven override of the inference thread cap (null = auto). The face
// pipeline applies the persisted value at startup. The sessions capture
// intraOpNumThreads when they are created, so changing the cap drops them and
// lets the next job rebuild with the new value.
let threadOverride: number | null = null

export function setFaceInferenceThreads(threads: number | null): void {
  const next = threads === null || !Number.isInteger(threads) || threads < 1 ? null : threads
  if (next === threadOverride) return
  threadOverride = next
  sessions = null
  sessionsPromise = null
}

// Inference thread cap — the core-side sibling of the ffmpeg pool's background
// limit. onnxruntime sizes its intra-op pool to every logical core by default,
// so one detection run saturates the whole machine and browse-path work
// (HTTP handlers, ffmpeg children, the event loop itself) starves at the OS
// level. The settings panel value wins; otherwise VIDEOVAULT_FACE_THREADS; the
// fallback keeps half the cores for everything else.
export function faceInferenceThreads(): number {
  if (threadOverride !== null) return threadOverride
  const envOverride = Number(process.env.VIDEOVAULT_FACE_THREADS)
  if (Number.isInteger(envOverride) && envOverride >= 1) return envOverride
  const cores = os.availableParallelism ? os.availableParallelism() : os.cpus().length
  return Math.max(1, Math.floor(cores / 2))
}

async function loadSessions(): Promise<Sessions> {
  // No implicit download: the pipeline only reaches this point when the models
  // are already on disk (the settings panel owns the download).
  const ort = lazyRequire()('onnxruntime-node')
  const threads = faceInferenceThreads()
  const sessionOptions = { graphOptimizationLevel: 'all', intraOpNumThreads: threads }
  const [detect, recognize] = await Promise.all([
    ort.InferenceSession.create(modelPath(DETECTOR_FILE), sessionOptions),
    ort.InferenceSession.create(modelPath(RECOGNIZER_FILE), sessionOptions),
  ])
  return {
    detect: { run: detect.run.bind(detect), inputNames: detect.inputNames },
    recognize: { run: recognize.run.bind(recognize), inputNames: recognize.inputNames },
  }
}

async function getSessions(): Promise<Sessions | null> {
  if (!sessions) {
    if (!sessionsPromise) {
      sessionsPromise = loadSessions().then(result => {
        sessions = result
        setModelState('ready')
        return result
      }, err => {
        sessionsPromise = null
        throw err
      })
    }
    try {
      await sessionsPromise
    } catch {
      return null
    }
  }
  return sessions
}

// --- SCRFD-10GF decoding ---

const DETECT_SIZE = 640
const DETECT_STRIDES = [8, 16, 32]
const DETECT_ANCHORS = 2
const DETECT_SCORE_THRESHOLD = 0.5
const DETECT_NMS_IOU = 0.4

// insightface letterboxes the frame into 640x640 (fit + pad, then round up to
// the stride grid); detected coordinates divide by the scale to get back to
// source pixels.
function letterbox(width: number, height: number): { paddedWidth: number; paddedHeight: number; scale: number } {
  const scale = Math.min(DETECT_SIZE / width, DETECT_SIZE / height)
  let paddedWidth = Math.round(width * scale)
  let paddedHeight = Math.round(height * scale)
  paddedWidth += (DETECT_STRIDES[0] - paddedWidth % DETECT_STRIDES[0]) % DETECT_STRIDES[0]
  paddedHeight += (DETECT_STRIDES[0] - paddedHeight % DETECT_STRIDES[0]) % DETECT_STRIDES[0]
  return { paddedWidth, paddedHeight, scale }
}

function iou(a: ScrfdFace, b: ScrfdFace): number {
  const x1 = Math.max(a.bbox[0], b.bbox[0])
  const y1 = Math.max(a.bbox[1], b.bbox[1])
  const x2 = Math.min(a.bbox[2], b.bbox[2])
  const y2 = Math.min(a.bbox[3], b.bbox[3])
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const areaA = (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1])
  const areaB = (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1])
  const union = areaA + areaB - inter
  return union > 0 ? inter / union : 0
}

function nms(faces: ScrfdFace[]): ScrfdFace[] {
  const sorted = [...faces].sort((a, b) => b.score - a.score)
  const kept: ScrfdFace[] = []
  for (const face of sorted) {
    if (kept.some(other => iou(face, other) > DETECT_NMS_IOU)) continue
    kept.push(face)
  }
  return kept
}

// The det_10g graph exports its nine outputs under opaque numeric names, so
// they are identified by shape instead: three levels, each contributing a
// score column (…,1), a bbox distance row (…,4) and a keypoints row (…,10)
// with the same anchor count. A level's anchor count is
// ceil(width/stride) * ceil(height/stride) * 2, which pins it to its stride.
// Within a level the rows are position-major with the two anchors
// interleaved, matching insightface's SCRFD head layout.
function decodeScrfdOutputs(outputs: Record<string, { dims: readonly number[]; data: Float32Array }>, paddedWidth: number, paddedHeight: number, scale: number): ScrfdFace[] {
  const byKind: Record<'score' | 'bbox' | 'kps', Array<{ count: number; data: Float32Array }>> = { score: [], bbox: [], kps: [] }
  for (const tensor of Object.values(outputs)) {
    const dims = tensor.dims
    if (dims.length !== 2) continue
    if (dims[1] === 1) byKind.score.push({ count: dims[0], data: tensor.data })
    else if (dims[1] === 4) byKind.bbox.push({ count: dims[0], data: tensor.data })
    else if (dims[1] === 10) byKind.kps.push({ count: dims[0], data: tensor.data })
  }
  const faces: ScrfdFace[] = []
  for (const stride of DETECT_STRIDES) {
    const expected = Math.ceil(paddedWidth / stride) * Math.ceil(paddedHeight / stride) * DETECT_ANCHORS
    const score = byKind.score.find(tensor => tensor.count === expected)
    const bbox = byKind.bbox.find(tensor => tensor.count === expected)
    const kps = byKind.kps.find(tensor => tensor.count === expected)
    if (!score || !bbox || !kps) continue
    const cols = Math.ceil(paddedWidth / stride)
    const rows = Math.ceil(paddedHeight / stride)
    const scores = score.data
    const bboxes = bbox.data
    const kpss = kps.data
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const anchorX = col * stride
        const anchorY = row * stride
        for (let anchor = 0; anchor < DETECT_ANCHORS; anchor++) {
          const index = (row * cols + col) * DETECT_ANCHORS + anchor
          const score = scores[index]
          if (score < DETECT_SCORE_THRESHOLD) continue
          // The raw outputs are distances in stride units: scale them up
          // before mapping back through the letterbox factor.
          const base = index * 4
          const x1 = (anchorX - bboxes[base] * stride) / scale
          const y1 = (anchorY - bboxes[base + 1] * stride) / scale
          const x2 = (anchorX + bboxes[base + 2] * stride) / scale
          const y2 = (anchorY + bboxes[base + 3] * stride) / scale
          const kps: Array<[number, number]> = []
          for (let point = 0; point < 5; point++) {
            const kbase = index * 10 + point * 2
            kps.push([(anchorX + kpss[kbase] * stride) / scale, (anchorY + kpss[kbase + 1] * stride) / scale])
          }
          faces.push({ bbox: [x1, y1, x2, y2], score, kps })
        }
      }
    }
  }
  return nms(faces)
}

// --- Face quality metrics (pose + sharpness) ---

// Geometric proxies computed from the five SCRFD landmarks, normalized by the
// interocular distance so they are resolution-independent.
export interface FaceQuality {
  // Horizontal nose offset from the eye midpoint / interocular distance.
  // 0 = perfectly frontal; profile views push it toward and past 0.5.
  yaw: number
  // Eye-to-mouth vertical distance / interocular distance. A frontal face
  // sits near 1.15 (the ArcFace reference geometry); pitching the head up or
  // down foreshortens it toward and below 0.9.
  pitchRatio: number
  // Laplacian variance of the aligned grayscale crop: sharp faces score
  // high, motion blur and defocus score low. The crop is always the fixed
  // 112x112 alignment, so the value is comparable across detections.
  sharpness: number
}

export function facePoseMetrics(kps: Array<[number, number]>): { yaw: number; pitchRatio: number } {
  const [leftEye, rightEye, nose, leftMouth, rightMouth] = kps
  const eyeMidX = (leftEye[0] + rightEye[0]) / 2
  const eyeMidY = (leftEye[1] + rightEye[1]) / 2
  const mouthMidY = (leftMouth[1] + rightMouth[1]) / 2
  const interocular = Math.hypot(rightEye[0] - leftEye[0], rightEye[1] - leftEye[1]) || 1
  return {
    yaw: Math.abs(nose[0] - eyeMidX) / interocular,
    pitchRatio: Math.abs(mouthMidY - eyeMidY) / interocular,
  }
}

// Variance of the Laplacian over the aligned crop. The warp leaves the
// out-of-source border at alpha 0; skipping kernels that touch it keeps the
// hard synthetic face-to-black edge from inflating the score of a blurry
// face near the frame edge.
export function alignedSharpness(rgba: Uint8Array, size: number): number {
  const gray = new Float32Array(size * size)
  for (let i = 0; i < gray.length; i++) {
    gray[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]
  }
  let sum = 0
  let sumSq = 0
  let count = 0
  for (let y = 1; y < size - 1; y++) {
    for (let x = 1; x < size - 1; x++) {
      const index = y * size + x
      if (rgba[index * 4 + 3] === 0 || rgba[(index - 1) * 4 + 3] === 0 || rgba[(index + 1) * 4 + 3] === 0
        || rgba[(index - size) * 4 + 3] === 0 || rgba[(index + size) * 4 + 3] === 0) continue
      const value = 4 * gray[index] - gray[index - 1] - gray[index + 1] - gray[index - size] - gray[index + size]
      sum += value
      sumSq += value * value
      count++
    }
  }
  // A crop that is almost entirely zero-padded (face mostly outside the
  // frame) has too little real signal to judge sharpness on.
  if (count < size * size / 8) return 0
  const mean = sum / count
  return Math.max(0, sumSq / count - mean * mean)
}

// --- Similarity transform (Umeyama, no reflection) for ArcFace alignment ---

// The five standard landmark targets inside a 112x112 ArcFace crop.
const ARCFACE_REFERENCE: Array<[number, number]> = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
]

function estimateSimilarityTransform(src: Array<[number, number]>, dst: Array<[number, number]>): { c: number; cos: number; sin: number; tx: number; ty: number } {
  let meanSrcX = 0, meanSrcY = 0, meanDstX = 0, meanDstY = 0
  for (let i = 0; i < src.length; i++) {
    meanSrcX += src[i][0]; meanSrcY += src[i][1]
    meanDstX += dst[i][0]; meanDstY += dst[i][1]
  }
  meanSrcX /= src.length; meanSrcY /= src.length
  meanDstX /= dst.length; meanDstY /= dst.length
  let a = 0, b = 0, srcNorm = 0
  for (let i = 0; i < src.length; i++) {
    const sx = src[i][0] - meanSrcX
    const sy = src[i][1] - meanSrcY
    const dx = dst[i][0] - meanDstX
    const dy = dst[i][1] - meanDstY
    a += sx * dx + sy * dy
    b += sx * dy - sy * dx
    srcNorm += sx * sx + sy * sy
  }
  const norm = Math.sqrt(a * a + b * b)
  if (norm < 1e-9 || srcNorm < 1e-9) return { c: 1, cos: 1, sin: 0, tx: meanDstX - meanSrcX, ty: meanDstY - meanSrcY }
  const c = norm / srcNorm
  const cos = a / norm
  const sin = b / norm
  // t = meanDst - c * R * meanSrc
  const tx = meanDstX - c * (cos * meanSrcX - sin * meanSrcY)
  const ty = meanDstY - c * (sin * meanSrcX + cos * meanSrcY)
  return { c, cos, sin, tx, ty }
}

// Warp the source RGBA frame into an aligned 112x112 RGBA crop by inverse
// mapping (output pixel -> source pixel, bilinear).
export function alignFace(rgba: Uint8Array, width: number, height: number, kps: Array<[number, number]>): AlignedFace | null {
  if (kps.length !== 5) return null
  const matrix = estimateSimilarityTransform(kps, ARCFACE_REFERENCE)
  const size = 112
  const out = new Uint8Array(size * size * 4)
  // The inverse transform maps destination pixels back into the source image.
  const det = matrix.c * (matrix.cos * matrix.cos + matrix.sin * matrix.sin)
  if (!Number.isFinite(det) || det < 1e-9) return null
  const invC = 1 / matrix.c
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // src = R^-1 ((dst - t) / c)
      const ox = x - matrix.tx
      const oy = y - matrix.ty
      const sx = invC * (matrix.cos * ox + matrix.sin * oy)
      const sy = invC * (-matrix.sin * ox + matrix.cos * oy)
      const x0 = Math.floor(sx)
      const y0 = Math.floor(sy)
      const fx = sx - x0
      const fy = sy - y0
      const outIndex = (y * size + x) * 4
      if (x0 < 0 || y0 < 0 || x0 + 1 >= width || y0 + 1 >= height) continue
      for (let channel = 0; channel < 4; channel++) {
        const p00 = rgba[(y0 * width + x0) * 4 + channel]
        const p10 = rgba[(y0 * width + x0 + 1) * 4 + channel]
        const p01 = rgba[((y0 + 1) * width + x0) * 4 + channel]
        const p11 = rgba[((y0 + 1) * width + x0 + 1) * 4 + channel]
        const top = p00 + (p10 - p00) * fx
        const bottom = p01 + (p11 - p01) * fx
        out[outIndex + channel] = top + (bottom - top) * fy
      }
    }
  }
  return { rgba: out, size }
}

// Square crop around the detection box (with margin), downscaled to `size` —
// the stored avatar, same idea as the old client-side crop but server-side.
export function cropFaceThumb(rgba: Uint8Array, width: number, height: number, bbox: [number, number, number, number], size = 96): { rgba: Uint8Array; size: number } {
  const boxWidth = bbox[2] - bbox[0]
  const boxHeight = bbox[3] - bbox[1]
  const boxSize = Math.max(boxWidth, boxHeight) * 1.5
  const cx = (bbox[0] + bbox[2]) / 2
  const cy = (bbox[1] + bbox[3]) / 2
  let sx = Math.max(0, cx - boxSize / 2)
  let sy = Math.max(0, cy - boxSize / 2)
  let cropSize = Math.min(boxSize, width - sx, height - sy)
  if (cropSize < 10) {
    sx = 0
    sy = 0
    cropSize = Math.min(width, height)
  }
  const out = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) {
    const sourceY = Math.min(height - 1, sy + (y / size) * cropSize)
    const y0 = Math.floor(sourceY)
    const fy = sourceY - y0
    for (let x = 0; x < size; x++) {
      const sourceX = Math.min(width - 1, sx + (x / size) * cropSize)
      const x0 = Math.floor(sourceX)
      const fx = sourceX - x0
      const outIndex = (y * size + x) * 4
      for (let channel = 0; channel < 4; channel++) {
        const p00 = rgba[(y0 * width + x0) * 4 + channel]
        const p10 = rgba[(y0 * width + Math.min(width - 1, x0 + 1)) * 4 + channel]
        const p01 = rgba[(Math.min(height - 1, y0 + 1) * width + x0) * 4 + channel]
        const p11 = rgba[(Math.min(height - 1, y0 + 1) * width + Math.min(width - 1, x0 + 1)) * 4 + channel]
        const top = p00 + (p10 - p00) * fx
        const bottom = p01 + (p11 - p01) * fx
        out[outIndex + channel] = top + (bottom - top) * fy
      }
    }
  }
  return { rgba: out, size }
}

// --- Public engine surface ---

export interface EngineDetection {
  descriptor: number[]
  score: number
  bbox: [number, number, number, number]
  // 96x96 RGBA avatar crop for the stored thumbnail.
  thumbRgba: Uint8Array
  // Pose + sharpness of this detection. Optional because fake engines in
  // tests do not produce it; the pipeline treats a missing quality as
  // "not measurable" and keeps the size floor as the only gate.
  quality?: FaceQuality
}

export interface FaceEngine {
  detect: (rgba: Uint8Array, width: number, height: number) => Promise<EngineDetection[]>
}

// Faces smaller than this (in source pixels) yield unreliable descriptors —
// the same trade-off the old client pipeline made with its 8%-of-frame rule,
// but an absolute floor suits the server because frames arrive at a fixed
// working width.
export const MIN_FACE_PIXELS = 28

export function getFaceEngine(): FaceEngine | null {
  return {
    async detect(rgba, width, height) {
      const loaded = await getSessions()
      if (!loaded) throw new Error('face models are not available')
      const ort = lazyRequire()('onnxruntime-node')
      const { paddedWidth, paddedHeight, scale } = letterbox(width, height)
      const input = new Float32Array(3 * paddedHeight * paddedWidth)
      // Letterbox into NCHW (channels first — the onnx blob layout): RGB,
      // mean 127.5 / std 127.5 normalization, padded with zeros (= mid-gray
      // after normalization) at the bottom/right.
      const plane = paddedHeight * paddedWidth
      for (let y = 0; y < height; y++) {
        const sourceRow = y * width * 4
        const scaledY = Math.round(y * scale)
        const destRow = scaledY * paddedWidth
        for (let x = 0; x < width; x++) {
          const source = sourceRow + x * 4
          const dest = destRow + Math.round(x * scale)
          input[dest] = (rgba[source] - 127.5) / 127.5
          input[plane + dest] = (rgba[source + 1] - 127.5) / 127.5
          input[2 * plane + dest] = (rgba[source + 2] - 127.5) / 127.5
        }
      }
      const feeds: Record<string, Tensor> = { [loaded.detect.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, paddedHeight, paddedWidth]) }
      const outputs = await loaded.detect.run(feeds) as Record<string, { dims: readonly number[]; data: Float32Array }>
      const faces = decodeScrfdOutputs(outputs, paddedWidth, paddedHeight, scale)
      const results: EngineDetection[] = []
      for (const face of faces) {
        const faceSize = Math.max(face.bbox[2] - face.bbox[0], face.bbox[3] - face.bbox[1])
        if (faceSize < MIN_FACE_PIXELS) continue
        const aligned = alignFace(rgba, width, height, face.kps)
        if (!aligned) continue
        const pixels = new Float32Array(3 * aligned.size * aligned.size)
        const facePlane = aligned.size * aligned.size
        for (let i = 0; i < facePlane; i++) {
          pixels[i] = (aligned.rgba[i * 4] - 127.5) / 127.5
          pixels[facePlane + i] = (aligned.rgba[i * 4 + 1] - 127.5) / 127.5
          pixels[2 * facePlane + i] = (aligned.rgba[i * 4 + 2] - 127.5) / 127.5
        }
        const embedFeeds: Record<string, Tensor> = { [loaded.recognize.inputNames[0]]: new ort.Tensor('float32', pixels, [1, 3, aligned.size, aligned.size]) }
        const embedOutputs = await loaded.recognize.run(embedFeeds) as Record<string, { dims: readonly number[]; data: Float32Array }>
        const embedding = embedOutputs[loaded.recognize.inputNames[1] ?? 'fc1']?.data ?? Object.values(embedOutputs)[0]?.data
        if (!embedding || embedding.length !== FACE_DESCRIPTOR_LENGTH) continue
        let norm = 0
        for (let i = 0; i < embedding.length; i++) norm += embedding[i] * embedding[i]
        norm = Math.sqrt(norm) || 1
        const descriptor = new Array<number>(embedding.length)
        for (let i = 0; i < embedding.length; i++) descriptor[i] = embedding[i] / norm
        results.push({
          descriptor,
          score: face.score,
          bbox: face.bbox,
          thumbRgba: cropFaceThumb(rgba, width, height, face.bbox).rgba,
          quality: {
            ...facePoseMetrics(face.kps),
            sharpness: alignedSharpness(aligned.rgba, aligned.size),
          },
        })
      }
      return results
    },
  }
}

// --- Descriptor helpers shared with the route layer ---

export function faceEngineOfDescriptor(descriptor: number[]): string {
  return descriptor.length === FACE_DESCRIPTOR_LENGTH ? FACE_ENGINE_ID : 'faceapi'
}

export function isValidFaceDescriptorForEngine(descriptor: unknown, engine: string): descriptor is number[] {
  if (!Array.isArray(descriptor)) return false
  const expected = engine === FACE_ENGINE_ID ? FACE_DESCRIPTOR_LENGTH : LEGACY_FACE_DESCRIPTOR_LENGTH
  if (descriptor.length !== expected) return false
  for (const value of descriptor) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false
  }
  return true
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) dot += a[i] * b[i]
  return dot
}
