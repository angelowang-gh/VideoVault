import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import https from 'https'
import { isIPv4, isIPv6 } from 'net'
import os from 'os'
import path from 'path'
import tls from 'tls'
import zlib from 'zlib'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import { createRequire } from 'node:module'
import type { Socket } from 'net'
import { URL } from 'url'
import type { InferenceSession, Tensor } from 'onnxruntime-node'
import { MODELS_DIR, ensureDataDir } from './paths'
import { readPackageVersion } from './build-info'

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
const MODEL_FILES = [DETECTOR_FILE, RECOGNIZER_FILE] as const
// Extraction and its checks happen in a staging directory beside the models
// directory — the same volume, so moving a file in is a rename and not a
// copy, and nothing else walks it.
const STAGING_DIR = `${MODELS_DIR}.staging`
// Where a swap parks the installed file it is about to replace.
const PREVIOUS_SUFFIX = '.previous'
// The official model zoo package; both models ship inside this one archive
// (288,621,354 bytes ≈ 275 MiB). Sources are tried in the order below. The
// GitHub API asset endpoint comes first: on networks where plain github.com
// is unreachable, api.github.com and its asset CDN host still answer (the
// API hands out a 302 to that CDN), so it is the one address this download
// can complete on. The release-page link follows for networks where it is
// the other way around, and VIDEOVAULT_MODEL_URL last, for deployments with
// a mirror of their own.
const MODEL_ASSET_API_URL = 'https://api.github.com/repos/deepinsight/insightface/releases/assets/372348396'
const MODEL_RELEASE_URL = 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip'
// What every source has to deliver, byte for byte: the official buffalo_l.zip
// from the v0.7 release. Without this a mirror — or a redirect on the way to
// one — could put any ONNX graphs in front of the host, and the entry checks
// below would vouch for them, because a zip's records are the package's own
// word about itself. The digest and the size were taken from the asset the
// release host serves, and cross-checked against the digests public copies
// of the same bytes record; the two models inside also match the SHA-256s
// the immich project publishes for its buffalo_l copy.
const OFFICIAL_PACKAGE_SHA256 = '80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f'
const OFFICIAL_PACKAGE_BYTES = 288_621_354

function modelPackageUrls(): string[] {
  const urls = [MODEL_ASSET_API_URL, MODEL_RELEASE_URL]
  const custom = process.env.VIDEOVAULT_MODEL_URL?.trim()
  if (custom) urls.push(custom)
  return urls
}

// A model package decides which graphs the host loads, so the connection it
// comes over has to be one nobody can tamper with in transit. HTTPS is the
// rule for VIDEOVAULT_MODEL_URL and for every redirect on the way; plain HTTP
// is admitted only for a host that is private to the machine or the LAN,
// where a certificate is rarely on hand. Names do not count as private: only
// `localhost` and address literals, so nothing depends on how a name resolves.
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (isIPv4(host)) {
    const [first, second] = host.split('.').map(Number)
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168) || (first === 169 && second === 254)
  }
  if (isIPv6(host)) {
    if (host === '::1' || host === '::') return true
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
    return mapped ? isPrivateHost(mapped[1]) : false
  }
  return false
}

// The URL a package may be fetched from, or a refusal that names the reason.
function sourceUrl(raw: string): URL {
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    throw new DownloadError(`not a valid URL: ${raw}`, false)
  }
  if (target.protocol === 'https:') return target
  if (target.protocol === 'http:' && isPrivateHost(target.hostname)) return target
  const what = target.protocol === 'http:' ? 'plain HTTP' : `the ${target.protocol} scheme`
  throw new DownloadError(`${what} is not accepted for a model package source (${target.host || raw}); use https://, or http:// on a loopback or private address`, false)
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
// The archive is ≈275 MiB (288,621,354 bytes), so it is streamed to a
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
  // The version a mirror or a release host sees in its logs is the one this
  // install reports everywhere else. It used to be a literal left at 0.1.
  'user-agent': `VideoVault/${readPackageVersion()} (+insightface buffalo_l download)`,
  accept: 'application/octet-stream',
}

class DownloadError extends Error {
  constructor(message: string, readonly retryable: boolean = true) {
    super(message)
  }
}

// Why an archive could not be staged. `retryable` says whether fetching the
// bytes again could end differently. Only a zip cut short can: with no length
// advertised, a body missing its tail passes every transport check, and the
// absent end record is the sole evidence. Everything else is what the source
// serves — not a zip, a zip without the models, an entry that fails its
// record — and a second download brings back the same package.
class ArchiveError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
  }
}

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err))

interface ExpectedPackage {
  sha256: string
  // Known only for the official package. An installation that pins a package
  // of its own does not state its size.
  bytes: number | null
}

// VIDEOVAULT_MODEL_SHA256 replaces the official digest for an installation
// that vouches for a package of its own — rebuilt, or rezipped so the archive
// no longer hashes the same. It has to be a digest: anything else would turn
// the check it stands for off without saying so.
function expectedPackage(): ExpectedPackage {
  const override = process.env.VIDEOVAULT_MODEL_SHA256?.trim().toLowerCase()
  if (!override) return { sha256: OFFICIAL_PACKAGE_SHA256, bytes: OFFICIAL_PACKAGE_BYTES }
  if (!/^[0-9a-f]{64}$/.test(override)) {
    throw new DownloadError('VIDEOVAULT_MODEL_SHA256 must be a SHA-256 digest (64 hexadecimal characters); no package can be checked against it as it stands', false)
  }
  return { sha256: override, bytes: null }
}

// The one writer that may touch the models directory — a download or an
// import — for the whole install, extraction and swap included. The HTTP
// layer asks isModelInstallInFlight() to refuse a second one.
let writer: Promise<void> | null = null

export function isModelInstallInFlight(): boolean {
  return writer !== null
}

// Puts the models directory back into a known state after a swap that did not
// run to its end — the process was killed, or the rollback of a failed swap
// failed itself. Files parked as `.previous` are the installed pair: without
// this the next swap swept them away as leftovers, which is how a good pair
// came to be lost, and until then hasModels() reported it missing. A swap
// parks every installed file before it moves a staged one in, and it only
// ever starts from a whole pair or from nothing, so what is on disk is never
// ambiguous:
//   - parked files, and every installed file in place: the new pair had been
//     moved in whole and only the cleanup remained. It stays; the parked
//     files go.
//   - parked files, and an installed file missing: the swap was still under
//     way. Whatever was parked goes back over what stands in its place.
//   - a staging directory is an extraction or a swap that never finished.
//     Its files were never announced, and a half-written entry looks exactly
//     like a whole one, so they are dropped — unless the caller is the swap
//     about to move them in (`keepStaging`).
// Returns what it did, for the log.
export function recoverInterruptedModelSwap(options: { keepStaging?: boolean } = {}): string[] {
  const done: string[] = []
  try {
    const parked = MODEL_FILES.filter(file => fs.existsSync(modelPath(file) + PREVIOUS_SUFFIX))
    if (parked.length > 0) {
      const complete = MODEL_FILES.every(file => fs.existsSync(modelPath(file)))
      for (const file of parked) {
        if (complete) {
          fs.rmSync(modelPath(file) + PREVIOUS_SUFFIX, { force: true })
          done.push(`removed the parked ${file}.previous: the swap had moved the new pair in whole`)
        } else {
          fs.renameSync(modelPath(file) + PREVIOUS_SUFFIX, modelPath(file))
          done.push(`restored ${file} from ${file}.previous`)
        }
      }
    }
    if (!options.keepStaging) fs.rmSync(STAGING_DIR, { recursive: true, force: true })
  } catch (err) {
    console.warn(`[face-engine] recovering an interrupted model swap failed: ${describeError(err)}`)
  }
  return done
}

for (const action of recoverInterruptedModelSwap()) console.log(`[face-engine] ${action} (an interrupted model swap)`)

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
        // Every hop is held to the same rule as the source: a mirror that
        // answers with a redirect to plain HTTP has not made anything safe.
        let hop: string
        try {
          hop = new URL(location, target).href
        } catch {
          reject(new DownloadError(`invalid redirect from ${target.hostname}: ${location}`, false))
          return
        }
        let next: URL
        try {
          next = sourceUrl(hop)
        } catch (err) {
          reject(err as Error)
          return
        }
        resolve(requestOnce(next, redirects + 1))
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
// received byte count matches the advertised Content-Length. The SHA-256 is
// taken on the way through; the caller holds it against the expected package
// once the file has proved to be a readable archive (see verifyPackage).
async function streamArchive(response: http.IncomingMessage, partPath: string, expected: ExpectedPackage): Promise<{ received: number; sha256: string }> {
  const total = Number(response.headers['content-length'] || 0)
  // A source that states what it will send, and states another size, is
  // refused before a byte is stored. The official package has one size, and
  // this is what makes a mirror of a different package — another release's
  // model set, for instance — cost a request instead of a 275 MiB download.
  if (expected.bytes !== null && total > 0 && total !== expected.bytes) {
    response.destroy()
    throw new DownloadError(`the source advertises ${total} bytes; the official buffalo_l.zip is ${expected.bytes} bytes`, false)
  }
  setModelState('downloading', { receivedBytes: 0, totalBytes: total })
  let received = 0
  const digest = crypto.createHash('sha256')
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      modelStatus.receivedBytes = received
      digest.update(chunk)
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
  return { received, sha256: digest.digest('hex') }
}

// Tries every source in order and keeps each failure; the thrown error names
// all of them, so the operator sees which mirrors were reached and why each
// one failed instead of one opaque address. Resolves with what the source
// that answered delivered: its byte count, the SHA-256 taken while streaming,
// and the address it came from.
async function downloadArchive(zipPath: string, expected: ExpectedPackage): Promise<{ received: number; sha256: string; source: string }> {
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
      response = await requestOnce(sourceUrl(source), 0)
    } catch (err) {
      record(err)
      failures.push(`${source}: ${describeError(err)}`)
      continue
    }
    try {
      const delivered = await streamArchive(response, partPath, expected)
      fs.renameSync(partPath, zipPath)
      return { ...delivered, source }
    } catch (err) {
      record(err)
      fs.rmSync(partPath, { force: true })
      failures.push(`${source}: ${describeError(err)}`)
    }
  }
  throw new DownloadError(`all model sources failed — ${failures.join('; ')}`, retryable)
}

// --- Reading the archive ---
// The package is ≈263 MiB. adm-zip would read all of it into memory and
// inflate synchronously, freezing every HTTP request on the event loop for
// the duration. Instead the two entries are located through the archive's
// central directory — the only part held in memory — and streamed through
// zlib, which inflates on the thread pool. Each entry has to come out exactly
// as its directory record says, byte count and CRC32 both, so a damaged or
// forged package fails here instead of loading a broken ONNX session.

const END_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
// The end record is 22 bytes; the archive comment after it may be 65535.
const END_MAX_BYTES = 22 + 0xffff
// Nothing legitimate comes near this (the recognizer is ≈166 MiB). It bounds
// what a forged directory record can make the extraction write before the
// size check catches the lie.
const MAX_MODEL_BYTES = 1024 * 1024 * 1024

interface ArchiveEntry {
  name: string
  flags: number
  method: number
  crc: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

// zlib.crc32 is native but only exists from Node 22.2, and the engines field
// admits 22.0; the table-driven original stands in below that.
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value
  }
  return table
})()

function crc32(seed: number, bytes: Buffer): number {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes, seed)
  let value = (seed ^ 0xffffffff) >>> 0
  for (let index = 0; index < bytes.length; index += 1) {
    value = (CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8)) >>> 0
  }
  return (value ^ 0xffffffff) >>> 0
}

// Every entry, from the central directory at the end of the archive.
async function readArchiveEntries(zipPath: string): Promise<ArchiveEntry[]> {
  const handle = await fs.promises.open(zipPath, 'r')
  try {
    const { size } = await handle.stat()
    const tailLength = Math.min(size, END_MAX_BYTES)
    if (tailLength < 22) throw new ArchiveError('not a zip archive: no end-of-central-directory record', false)
    const tail = Buffer.alloc(tailLength)
    await handle.read(tail, 0, tailLength, size - tailLength)
    // Scan backwards for the end record. An archive comment may itself
    // contain the signature bytes, so the comment length must also reach
    // exactly to the end of the file.
    let end = -1
    for (let offset = tailLength - 22; offset >= 0; offset -= 1) {
      if (tail.readUInt32LE(offset) !== END_SIGNATURE) continue
      if (offset + 22 + tail.readUInt16LE(offset + 20) === tailLength) { end = offset; break }
    }
    if (end < 0) {
      // What the file begins with tells a zip cut short from something that
      // was never a zip: a local header is the first thing a zip writes.
      const start = Buffer.alloc(4)
      await handle.read(start, 0, 4, 0)
      throw new ArchiveError('not a zip archive: no end-of-central-directory record', start.readUInt32LE(0) === LOCAL_SIGNATURE)
    }
    const totalEntries = tail.readUInt16LE(end + 10)
    const directorySize = tail.readUInt32LE(end + 12)
    const directoryOffset = tail.readUInt32LE(end + 16)
    if (totalEntries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
      throw new ArchiveError('zip64 archives are not supported', false)
    }
    // Offsets count from the start of the archive. A package appended to
    // another file carries a prefix that shifts them all by the same amount;
    // the directory ends right before the end record, which fixes the shift.
    const prefix = size - tailLength + end - directorySize - directoryOffset
    if (prefix < 0 || prefix + directoryOffset + directorySize > size) {
      throw new ArchiveError('corrupt zip archive: the central directory lies outside the file', false)
    }
    const directory = Buffer.alloc(directorySize)
    await handle.read(directory, 0, directorySize, prefix + directoryOffset)
    const entries: ArchiveEntry[] = []
    let position = 0
    for (let index = 0; index < totalEntries; index += 1) {
      if (position + 46 > directory.length || directory.readUInt32LE(position) !== CENTRAL_SIGNATURE) {
        throw new ArchiveError('corrupt zip archive: the central directory is truncated', false)
      }
      const nameLength = directory.readUInt16LE(position + 28)
      const next = position + 46 + nameLength + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32)
      if (next > directory.length) throw new ArchiveError('corrupt zip archive: the central directory is truncated', false)
      entries.push({
        name: directory.toString('utf8', position + 46, position + 46 + nameLength),
        flags: directory.readUInt16LE(position + 8),
        method: directory.readUInt16LE(position + 10),
        crc: directory.readUInt32LE(position + 16),
        compressedSize: directory.readUInt32LE(position + 20),
        uncompressedSize: directory.readUInt32LE(position + 24),
        localOffset: prefix + directory.readUInt32LE(position + 42),
      })
      position = next
    }
    return entries
  } finally {
    await handle.close()
  }
}

// Streams one entry to `targetPath`, which must not exist yet, and holds the
// result against its directory record: byte count and CRC32 both have to
// agree.
async function extractArchiveEntry(zipPath: string, entry: ArchiveEntry, targetPath: string): Promise<void> {
  if (entry.flags & 0x1) throw new ArchiveError(`${entry.name} is encrypted`, false)
  if (entry.method !== 8 && entry.method !== 0) throw new ArchiveError(`${entry.name} uses an unsupported compression method`, false)
  if (entry.uncompressedSize > MAX_MODEL_BYTES) throw new ArchiveError(`${entry.name} is implausibly large (${entry.uncompressedSize} bytes)`, false)
  if (entry.compressedSize === 0) throw new ArchiveError(`${entry.name} looks truncated (0 of ${entry.uncompressedSize} bytes)`, false)
  const handle = await fs.promises.open(zipPath, 'r')
  let source: fs.ReadStream | undefined
  try {
    // The local header repeats the name and extra field, possibly with other
    // lengths than the central record; the data starts after whatever is here.
    const header = Buffer.alloc(30)
    const { bytesRead } = await handle.read(header, 0, 30, entry.localOffset)
    if (bytesRead < 30 || header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new ArchiveError(`corrupt zip archive: no local header for ${entry.name}`, false)
    const dataOffset = entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
    const { size } = await handle.stat()
    if (dataOffset + entry.compressedSize > size) throw new ArchiveError(`corrupt zip archive: ${entry.name} lies outside the file`, false)
    let written = 0
    let checksum = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length
        if (written > entry.uncompressedSize) { callback(new ArchiveError(`${entry.name} is larger than its directory entry claims`, false)); return }
        checksum = crc32(checksum, chunk)
        callback(null, chunk)
      },
    })
    source = handle.createReadStream({ start: dataOffset, end: dataOffset + entry.compressedSize - 1 })
    const sink = fs.createWriteStream(targetPath, { flags: 'wx' })
    try {
      if (entry.method === 8) await pipeline(source, zlib.createInflateRaw(), meter, sink)
      else await pipeline(source, meter, sink)
    } catch (err) {
      // zlib reports a damaged stream under one of its own codes; anything
      // else that fails here is the disk's doing, not the package's.
      if (isZlibError(err)) throw new ArchiveError(`corrupt zip archive: ${entry.name} could not be inflated — ${describeError(err)}`, false)
      throw err
    }
    if (written !== entry.uncompressedSize) throw new ArchiveError(`${entry.name} looks truncated (${written} of ${entry.uncompressedSize} bytes)`, false)
    if (checksum !== entry.crc) throw new ArchiveError(`${entry.name} fails its CRC32 check (${checksum.toString(16)} instead of ${entry.crc.toString(16)})`, false)
  } finally {
    source?.destroy()
    await handle.close()
  }
}

// Structural on purpose: under the VM test harness zlib comes from the host
// realm, and its errors are not `instanceof Error` inside the sandbox.
const isZlibError = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' && err.code.startsWith('Z_')

// --- Staging and activation ---
// The live weights are only ever replaced by a pair that was extracted into
// the staging directory and checked there.

// How long a running detection may keep the old sessions before the swap
// releases them anyway.
const SWAP_DRAIN_MS = 30_000

// The archive on disk is accepted in three steps, the same for a download and
// for an import — a file picked by hand is a mirror all the same. First its
// directory has to be readable: a zip cut short shows only in its missing
// end record, and that is the one failure a second download can end
// differently, so it must be classified before anything else. Then its bytes
// have to be the expected package. Only then are the entries extracted and
// held against their records.
async function verifyPackage(zipPath: string, expected: ExpectedPackage, sha256: string, origin: string): Promise<void> {
  await readArchiveEntries(zipPath)
  if (sha256 !== expected.sha256) {
    throw new DownloadError(`${origin}: the package's SHA-256 is ${sha256}, not the expected ${expected.sha256}`
      + ' (a package of your own is installed by naming its digest in VIDEOVAULT_MODEL_SHA256)', false)
  }
}

async function sha256OfFile(file: string): Promise<string> {
  const digest = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(file), digest)
  return digest.digest('hex')
}

// Extracts both models into the staging directory and checks them there.
// Returns the staged paths in the order of MODEL_FILES; the caller owns the
// staging directory's cleanup.
async function stageModels(zipPath: string): Promise<string[]> {
  fs.rmSync(STAGING_DIR, { recursive: true, force: true })
  fs.mkdirSync(STAGING_DIR, { recursive: true })
  const entries = await readArchiveEntries(zipPath)
  // Strict whitelist instead of a suffix match: the entry is either the bare
  // file name or `<package-dir>/<file>` where the directory has no `..` and
  // no further separators. The staged name is always this module's own, so
  // no entry name can choose where a file lands.
  const matchesModelEntry = (entryName: string, file: string): boolean => {
    if (entryName === file) return true
    const parts = entryName.split('/')
    return parts.length === 2 && parts[0] !== '..' && parts[1] === file
  }
  const staged: string[] = []
  for (const file of MODEL_FILES) {
    const entry = entries.find(candidate => matchesModelEntry(candidate.name, file))
    if (!entry) throw new ArchiveError(`package is missing ${file}`, false)
    const target = path.join(STAGING_DIR, file)
    await extractArchiveEntry(zipPath, entry, target)
    const size = fs.statSync(target).size
    if (size < MIN_MODEL_BYTES) throw new ArchiveError(`${file} looks truncated (${size} bytes)`, false)
    staged.push(target)
  }
  return staged
}

// Moves the staged pair over the live one. The sessions still mapping the
// old files are released first — on Windows a mapped model cannot be
// replaced at all — and every live file is parked as `.previous` until both
// renames have succeeded, so a failure half-way puts the installed pair back
// exactly as it was.
async function activateModels(staged: string[]): Promise<void> {
  let finishSwap!: () => void
  weightsSwapping = new Promise<void>(resolve => { finishSwap = resolve })
  try {
    await retireSessions()
    // A retried swap starts from the installed pair, never from the remains
    // of the last one: whatever is still parked goes back first (see
    // recoverInterruptedModelSwap), while the pair staged for this swap
    // stays where it is. Parked files that would not go back end the swap
    // here, with the directory as it is — the log says why the move failed.
    recoverInterruptedModelSwap({ keepStaging: true })
    if (MODEL_FILES.some(file => fs.existsSync(modelPath(file) + PREVIOUS_SUFFIX))) {
      throw new Error('the weights parked by an interrupted swap could not be put back; they are left as they are, see the log')
    }
    // And a half pair on disk — one file deleted by hand, or the one file an
    // interrupted first install had moved in — is of no use to the engine and
    // would make that recovery ambiguous, so the swap starts from nothing
    // instead.
    if (!hasModels()) for (const file of MODEL_FILES) fs.rmSync(modelPath(file), { force: true })
    const live = MODEL_FILES.map(file => modelPath(file))
    const parked: number[] = []
    const movedIn: number[] = []
    try {
      for (let index = 0; index < live.length; index += 1) {
        if (fs.existsSync(live[index])) {
          fs.renameSync(live[index], live[index] + PREVIOUS_SUFFIX)
          parked.push(index)
        }
      }
      for (let index = 0; index < staged.length; index += 1) {
        fs.renameSync(staged[index], live[index])
        movedIn.push(index)
      }
    } catch (err) {
      const failures: string[] = []
      for (const index of movedIn) {
        try { fs.rmSync(live[index], { force: true }) } catch (restoreErr) { failures.push(describeError(restoreErr)) }
      }
      for (const index of parked) {
        try { fs.renameSync(live[index] + PREVIOUS_SUFFIX, live[index]) } catch (restoreErr) { failures.push(describeError(restoreErr)) }
      }
      if (failures.length > 0) {
        throw new Error(`replacing the weights failed (${describeError(err)}) and putting the old pair back failed too: ${failures.join('; ')}`, { cause: err })
      }
      throw err
    }
    for (const index of parked) fs.rmSync(live[index] + PREVIOUS_SUFFIX, { force: true })
  } finally {
    finishSwap()
    weightsSwapping = null
  }
}

async function downloadModels(): Promise<void> {
  ensureDataDir()
  fs.mkdirSync(MODELS_DIR, { recursive: true })
  const zipPath = path.join(MODELS_DIR, 'buffalo_l.zip')
  // A malformed pin stops the download before a single request — no source
  // can pass it — and names the variable to fix.
  let expected: ExpectedPackage
  try {
    expected = expectedPackage()
  } catch (err) {
    setModelState('error', { error: describeError(err), receivedBytes: 0, totalBytes: 0 })
    throw err
  }
  setModelState('downloading', { receivedBytes: 0, totalBytes: 0 })
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= MODEL_DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      const delivered = await downloadArchive(zipPath, expected)
      await verifyPackage(zipPath, expected, delivered.sha256, delivered.source)
      // The archive has done its job once both entries are staged.
      const staged = await stageModels(zipPath)
      fs.rmSync(zipPath, { force: true })
      try {
        await activateModels(staged)
      } catch (err) {
        // Another download would end at the same renames.
        throw new DownloadError(`the new weights could not be activated — ${describeError(err)}`, false)
      }
      fs.rmSync(STAGING_DIR, { recursive: true, force: true })
      setModelState('ready', { receivedBytes: delivered.received, totalBytes: delivered.received })
      return
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      fs.rmSync(STAGING_DIR, { recursive: true, force: true })
      fs.rmSync(zipPath, { force: true })
      fs.rmSync(`${zipPath}.part`, { force: true })
      // A transport failure or a zip cut short may end differently next time;
      // a package whose contents are wrong will not. Anything unclassified is
      // given the benefit of the doubt.
      const retryable = err instanceof DownloadError || err instanceof ArchiveError ? err.retryable : true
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
      + ' Set VIDEOVAULT_MODEL_URL to a reachable https mirror, or import buffalo_l.zip from disk (Settings → Face engine → Import model zip).',
    receivedBytes: 0,
    totalBytes: 0,
  })
  throw lastError ?? new Error('model download failed')
}

// Import from an archive the operator already has — downloaded on a machine
// with better connectivity, or handed over by an admin. The same strict
// entry checks and the same activation as the download path: the pair is
// staged and checked before it replaces the live one, and the sessions built
// on the old files are released. The archive file itself is kept: it is the
// operator's file, not this function's temporary one. Resolves when the
// weights are in place; a package that fails its checks leaves the installed
// pair, and the model state, as they were.
export async function importModelPackage(zipPath: string): Promise<void> {
  ensureDataDir()
  fs.mkdirSync(MODELS_DIR, { recursive: true })
  let stat: fs.Stats
  try {
    stat = fs.statSync(zipPath)
  } catch {
    throw new Error(`no such file: ${zipPath}`)
  }
  if (!stat.isFile()) throw new Error(`not a file: ${zipPath}`)
  if (writer) throw new Error('a model download or import is already in flight')
  const completeBefore = hasModels()
  writer = (async () => {
    try {
      // Pinned like a download: an archive fetched by hand is a mirror all
      // the same, and the checks on the entries vouch only for the package's
      // own word about itself.
      const expected = expectedPackage()
      await verifyPackage(zipPath, expected, await sha256OfFile(zipPath), zipPath)
      await activateModels(await stageModels(zipPath))
    } finally {
      fs.rmSync(STAGING_DIR, { recursive: true, force: true })
    }
  })().finally(() => { writer = null })
  try {
    await writer
  } catch (err) {
    // Only a swap that could not be undone changes what is on disk.
    if (completeBefore && !hasModels()) {
      setModelState('error', {
        error: `replacing the weights left the installed pair incomplete — ${describeError(err)}`,
        receivedBytes: 0,
        totalBytes: 0,
      })
    }
    throw err
  }
  const [detectorBytes, recognizerBytes] = MODEL_FILES.map(file => fs.statSync(modelPath(file)).size)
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
  // Never start a second writer on the same staging area and `.part` file:
  // two installs interleave and leave a half-replaced pair. A force retry
  // only matters after the previous attempt settled (the finally clears
  // `writer`), so an active job is always joined instead.
  if (writer) return writer
  writer = downloadModels().finally(() => { writer = null })
  return writer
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

interface Session {
  run: InferenceSession['run']
  inputNames: readonly string[]
  // Lets the native side drop the model file it has mapped. Without this the
  // file stays pinned until the session is collected, and on Windows a
  // mapped model cannot be replaced at all.
  release: InferenceSession['release']
}

interface Sessions {
  detect: Session
  recognize: Session
}

let sessions: Sessions | null = null
let sessionsPromise: Promise<Sessions> | null = null
// Set while the live weights are being replaced. getSessions() waits on it
// rather than building a session that would pin the old files or straddle
// the rename.
let weightsSwapping: Promise<void> | null = null
// detect() calls that have taken the current sessions and not finished their
// last run.
let inferenceInFlight = 0

// Settings-driven override of the inference thread cap (null = auto). The face
// pipeline applies the persisted value at startup. The sessions capture
// intraOpNumThreads when they are created, so changing the cap retires them
// and lets the next job rebuild with the new value.
let threadOverride: number | null = null

export function setFaceInferenceThreads(threads: number | null): void {
  const next = threads === null || !Number.isInteger(threads) || threads < 1 ? null : threads
  if (next === threadOverride) return
  threadOverride = next
  // The same retirement a weight swap performs, and for the same reason. A
  // session that is only dropped keeps its model file mapped until it is
  // released, and on Windows a mapped file cannot be renamed: the next import
  // or re-download would then fail at the swap with nothing left to release,
  // and only a restart cleared it. Retiring also covers a load still under
  // way — it waits for the pair that load produces and releases that, where
  // dropping the reference used to let the load's own completion put the old
  // pair back. The caller does not wait: the next detection asks for the
  // sessions and finds them gone.
  void retireSessions().catch(err => {
    console.error('[face-engine] releasing the sessions after a thread change failed:', describeError(err))
  })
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
  const session = (native: InferenceSession): Session => ({
    run: native.run.bind(native),
    inputNames: native.inputNames,
    release: native.release.bind(native),
  })
  return { detect: session(detect), recognize: session(recognize) }
}

// Ends the current sessions so their files can be replaced. A load still in
// progress is waited for first — its result would pin the old files with
// nobody left to release it — and a running detection is given time to
// finish: released under it, that frame's detection throws, and the pipeline
// skips a frame whose detection throws.
// One retirement at a time: a weight swap and a thread change can both call
// for one, and the swap must not reach its renames while a release is still
// under way. A second call waits for the first, then finds nothing — or the
// pair loaded meanwhile — and acts on that.
let retiring: Promise<void> | null = null

function retireSessions(): Promise<void> {
  const run = async (): Promise<void> => {
    if (sessionsPromise) {
      try { await sessionsPromise } catch { /* the load failed; nothing to release */ }
    }
    const retired = sessions
    sessions = null
    sessionsPromise = null
    const deadline = Date.now() + SWAP_DRAIN_MS
    while (inferenceInFlight > 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20))
    if (inferenceInFlight > 0) console.warn(`[face-engine] a detection is still running after ${SWAP_DRAIN_MS / 1000}s; releasing the sessions anyway`)
    if (!retired) return
    await Promise.all([retired.detect.release(), retired.recognize.release()])
  }
  const settled = (retiring ? retiring.then(run, run) : run()).finally(() => {
    if (retiring === settled) retiring = null
  })
  retiring = settled
  return settled
}

async function getSessions(): Promise<Sessions | null> {
  for (;;) {
    if (weightsSwapping) await weightsSwapping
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
    if (sessions) return sessions
    // The sessions just awaited were retired while loading — the weights were
    // replaced, or the thread cap changed, underneath. Go around for the new
    // pair.
  }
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
      // Counted from here until the last run settles: replacing the weights
      // waits for this to drain before it releases the sessions.
      inferenceInFlight += 1
      try {
        return await runDetection(loaded, rgba, width, height)
      } finally {
        inferenceInFlight -= 1
      }
    },
  }
}

async function runDetection(loaded: Sessions, rgba: Uint8Array, width: number, height: number): Promise<EngineDetection[]> {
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
