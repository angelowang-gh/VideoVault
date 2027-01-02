import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import { MODELS_DIR } from './paths'

// --- The model package archive ---
// Everything the face engine does to `buffalo_l.zip` as a file: where the two
// weights live inside the models directory, what an acceptable package is
// (the official bytes, or a digest the operator pins), and how an archive on
// disk is checked and unpacked into the staging directory. The engine proper
// (face-engine.ts) owns the network download, the live swap and the ONNX
// sessions; this module owns the package. All of it is covered by
// server/core/face-engine.download.test.cjs.

export const DETECTOR_FILE = 'det_10g.onnx'
export const RECOGNIZER_FILE = 'w600k_r50.onnx'
export const MODEL_FILES = [DETECTOR_FILE, RECOGNIZER_FILE] as const
// Extraction and its checks happen in a staging directory beside the models
// directory — the same volume, so moving a file in is a rename and not a
// copy, and nothing else walks it.
export const STAGING_DIR = `${MODELS_DIR}.staging`
// Where a swap parks the installed file it is about to replace.
export const PREVIOUS_SUFFIX = '.previous'

// What every source has to deliver, byte for byte: the official buffalo_l.zip
// from the v0.7 release. Without this a mirror — or a redirect on the way to
// one — could put any ONNX graphs in front of the host, and the entry checks
// below would vouch for them, because a zip's records are the package's own
// word about itself. The digest and the size were taken from the asset the
// release host serves — the package downloaded whole from its CDN and hashed
// — and cross-checked against the digests public copies of the same bytes
// record; the two models inside also match the SHA-256s the immich project
// publishes for its buffalo_l copy.
export const OFFICIAL_PACKAGE_SHA256 = '80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f'
export const OFFICIAL_PACKAGE_BYTES = 288_621_354

// Nothing legitimate comes near this (the recognizer is ≈166 MiB). It bounds
// what a forged directory record can make the extraction write before the
// size check catches the lie.
const MAX_MODEL_BYTES = 1024 * 1024 * 1024
// An extracted weight below this is a truncated entry, not a model.
export const MIN_MODEL_BYTES = 1 * 1024 * 1024

export class DownloadError extends Error {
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
export class ArchiveError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
  }
}

export const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export interface ExpectedPackage {
  sha256: string
  // Known only for the official package. An installation that pins a package
  // of its own does not state its size.
  bytes: number | null
}

// VIDEOVAULT_MODEL_SHA256 replaces the official digest for an installation
// that vouches for a package of its own — rebuilt, or rezipped so the archive
// no longer hashes the same. It has to be a digest: anything else would turn
// the check it stands for off without saying so.
export function expectedPackage(): ExpectedPackage {
  const override = process.env.VIDEOVAULT_MODEL_SHA256?.trim().toLowerCase()
  if (!override) return { sha256: OFFICIAL_PACKAGE_SHA256, bytes: OFFICIAL_PACKAGE_BYTES }
  if (!/^[0-9a-f]{64}$/.test(override)) {
    throw new DownloadError('VIDEOVAULT_MODEL_SHA256 must be a SHA-256 digest (64 hexadecimal characters); no package can be checked against it as it stands', false)
  }
  return { sha256: override, bytes: null }
}

// The archive on disk is accepted in three steps, the same for a download and
// for an import — a file picked by hand is a mirror all the same. First its
// directory has to be readable: a zip cut short shows only in its missing
// end record, and that is the one failure a second download can end
// differently, so it must be classified before anything else. Then its bytes
// have to be the expected package. Only then are the entries extracted and
// held against their records.
export async function verifyPackage(zipPath: string, expected: ExpectedPackage, sha256: string, origin: string): Promise<void> {
  await readArchiveEntries(zipPath)
  if (sha256 !== expected.sha256) {
    throw new DownloadError(`${origin}: the package's SHA-256 is ${sha256}, not the expected ${expected.sha256}`
      + ' (a package of your own is installed by naming its digest in VIDEOVAULT_MODEL_SHA256)', false)
  }
}

export async function sha256OfFile(file: string): Promise<string> {
  const digest = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(file), digest)
  return digest.digest('hex')
}

// --- Reading the archive ---
// The package is ≈275 MiB. adm-zip would read all of it into memory and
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

// Structural on purpose: under the VM test harness zlib comes from the host
// realm, and its errors are not `instanceof Error` inside the sandbox.
const isZlibError = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' && err.code.startsWith('Z_')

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

// Extracts both models into the staging directory and checks them there.
// Returns the staged paths in the order of MODEL_FILES; the caller owns the
// staging directory's cleanup.
export async function stageModels(zipPath: string): Promise<string[]> {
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
