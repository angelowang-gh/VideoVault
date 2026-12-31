// Minimal, dependency-free log channel. Every line carries an ISO timestamp and
// a level, so starting the server with output redirected to a file yields
// something diagnosable instead of bare console output locked inside a
// terminal window.
//
// Server output is also appended to data/logs/server.log. The desktop app is
// usually launched by double-clicking a shortcut with no terminal attached, so
// stdout alone is lost the moment something goes wrong overnight. The file is
// rotated at a fixed size and capped at a few archives, so long-running
// instances cannot fill the disk with logs.
//
// The older (112) bare console.* call sites are captured by patching the
// console in installLogFile(): one hook gives every one of them a timestamp,
// a level and a file destination without touching each call site.
import fs from 'fs'
import path from 'path'
import util from 'util'
import { DATA_DIR } from './paths'

const LOG_DIR = path.join(DATA_DIR, 'logs')
const LOG_FILE = path.join(LOG_DIR, 'server.log')
const LOG_MAX_BYTES = 5 * 1024 * 1024
const LOG_MAX_ARCHIVES = 3

let logFd: number | null = null
let logBytes = 0
let logDisabled = false
let consolePatched = false
// Off until the process actually owns the port. Request logging happens in the
// test harness too, and a read-only fixture test asserts that no file other
// than the database is written.
let fileSinkEnabled = false

function stringify(value: unknown): string {
  return typeof value === 'string' ? value : util.inspect(value)
}

function line(level: string, message: string, rest: unknown[]): string {
  const suffix = rest.length ? ` ${rest.map(stringify).join(' ')}` : ''
  // Redaction sits here — the single choke point every writer goes through —
  // so a credential that travelled in a URL can never reach stdout, stderr or
  // the log file, whichever of the three sinks the line ends up in. The
  // diagnostics bundle applies its own redaction afterwards; the two are
  // independent boundaries (see core/diagnostics.ts).
  return redactSensitiveQuery(`${new Date().toISOString()} [${level}] ${message}${suffix}`)
}

// HLS and cast playback append `?token=...` to media URLs (see
// routes/stream/hls-playlist.ts appendHlsToken), and request/audit/error logs
// embed req.originalUrl verbatim. Values of credential-bearing query
// parameters are replaced with a placeholder; the parameter names and the rest
// of the URL stay, so the line remains diagnosable.
const SENSITIVE_QUERY_RE = /([?&#](?:token|access[_-]?token|auth|authorization|key|api[_-]?key|apikey|secret|password|passwd|passphrase|passcode)=)[^&\s"']*/gi

export function redactSensitiveQuery(text: string): string {
  return text.replace(SENSITIVE_QUERY_RE, '$1<redacted>')
}

function ensureSink(): boolean {
  if (logDisabled) return false
  if (logFd !== null) return true
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0
    logFd = fs.openSync(LOG_FILE, 'a')
    return true
  } catch {
    // A read-only data directory must not turn every log call into a throw.
    logDisabled = true
    return false
  }
}

function rotateIfNeeded(): void {
  if (logBytes < LOG_MAX_BYTES) return
  try {
    if (logFd !== null) { fs.closeSync(logFd); logFd = null }
    // server.log.3 is the oldest; drop it as the others shift down.
    try { fs.unlinkSync(`${LOG_FILE}.${LOG_MAX_ARCHIVES}`) } catch { /* not there yet */ }
    for (let i = LOG_MAX_ARCHIVES - 1; i >= 1; i -= 1) {
      const from = `${LOG_FILE}.${i}`
      if (fs.existsSync(from)) fs.renameSync(from, `${LOG_FILE}.${i + 1}`)
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`)
    logBytes = 0
    logFd = fs.openSync(LOG_FILE, 'a')
  } catch {
    // Rotation is best effort: if a rename is refused (antivirus, open
    // handle) keep appending instead of losing the line.
    if (logFd === null) {
      try { logFd = fs.openSync(LOG_FILE, 'a') } catch { logDisabled = true }
    }
  }
}

function writeFileLine(text: string): void {
  if (!fileSinkEnabled) return
  if (!ensureSink() || logFd === null) return
  try {
    rotateIfNeeded()
    if (logFd === null) return
    fs.writeSync(logFd, `${text}\n`)
    logBytes += Buffer.byteLength(text) + 1
  } catch {
    // Logging must never throw into the request path.
  }
}

function emit(level: 'info' | 'warn' | 'error', message: string, rest: unknown[]): void {
  const text = line(level, message, rest)
  if (level === 'error') process.stderr.write(`${text}\n`)
  else if (level === 'warn') process.stderr.write(`${text}\n`)
  else process.stdout.write(`${text}\n`)
  writeFileLine(text)
}

export function logInfo(message: string, ...rest: unknown[]): void {
  emit('info', message, rest)
}

export function logWarn(message: string, ...rest: unknown[]): void {
  emit('warn', message, rest)
}

export function logError(message: string, ...rest: unknown[]): void {
  emit('error', message, rest)
}

// Routes every pre-existing console.* call through the same timestamped,
// file-backed channel. The original console methods still run, so a terminal
// session keeps its familiar output.
export function installLogFile(): void {
  if (consolePatched) return
  consolePatched = true
  fileSinkEnabled = true
  ensureSink()
  const original = { log: console.log, warn: console.warn, error: console.error }
  console.log = (...args: unknown[]) => {
    original.log(...args)
    writeFileLine(line('info', args.map(stringify).join(' '), []))
  }
  console.warn = (...args: unknown[]) => {
    original.warn(...args)
    writeFileLine(line('warn', args.map(stringify).join(' '), []))
  }
  console.error = (...args: unknown[]) => {
    original.error(...args)
    writeFileLine(line('error', args.map(stringify).join(' '), []))
  }
}

export function logFilePath(): string {
  return LOG_FILE
}
