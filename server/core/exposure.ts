// Exposure policy: who may reach the listener at all.
//
// The safe default is loopback-only. Opening the library to the LAN is a
// deliberate choice, made once per install, in one of two ways:
//
//   * set an access password (LAN browsers then have to sign in), or
//   * explicitly trust this network (no password: every device on it can read
//     and edit the library — the old default, now opt-in), or
//   * start the process with VIDEOVAULT_TRUST_LAN=1 (containers and service
//     managers, where an operator wrote the deployment file knowingly).
//
// VIDEOVAULT_BIND=loopback still pins the listener to 127.0.0.1 regardless of
// the above. Before this module existed the default was "all interfaces, no
// password": a fresh install was readable and writable by every device on the
// network until someone noticed the dismissible banner.
import fs from 'fs'
import path from 'path'
import { DATA_DIR } from './paths'
import { BIND_LOOPBACK } from './server-config'

// Kept beside the database, so deleting data/ resets the install to the safe
// default. The file records only the explicit trust decision.
const EXPOSURE_FILE = path.join(DATA_DIR, 'exposure.json')

const ENV_TRUSTS_LAN = process.env.VIDEOVAULT_TRUST_LAN === '1'
  || process.env.VIDEOVAULT_TRUST_LAN === 'true'

function readStoredTrust(): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(EXPOSURE_FILE, 'utf8')) as { lanTrusted?: unknown }
    return raw.lanTrusted === true
  } catch {
    return false
  }
}

let lanTrusted = readStoredTrust()

export function envTrustsLan(): boolean {
  return ENV_TRUSTS_LAN
}

// True when opening the listener to the LAN was an explicit decision (UI
// opt-in or the env var), not an accident of the old default.
export function isLanTrusted(): boolean {
  return ENV_TRUSTS_LAN || lanTrusted
}

export function setLanTrusted(trusted: boolean): void {
  lanTrusted = trusted
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    if (!trusted) {
      fs.rmSync(EXPOSURE_FILE, { force: true })
      return
    }
    fs.writeFileSync(EXPOSURE_FILE, `${JSON.stringify({
      lanTrusted: true,
      decidedAt: new Date().toISOString(),
    }, null, 2)}\n`)
  } catch (err) {
    console.error('[security] persisting the LAN trust decision failed:', err instanceof Error ? err.message : err)
  }
}

// The bind address the server should use for the given password state. The
// password is passed in rather than imported from core/auth so this module
// stays free of the session machinery (and of an import cycle through access).
export function shouldBindLoopback(passwordSet: boolean): boolean {
  if (BIND_LOOPBACK) return true
  return !passwordSet && !isLanTrusted()
}

export type ExposureMode = 'loopback' | 'password' | 'trusted-lan'

// One word for the UI and the startup log: why the listener is where it is.
export function exposureMode(passwordSet: boolean): ExposureMode {
  if (BIND_LOOPBACK) return 'loopback'
  if (!passwordSet) return isLanTrusted() ? 'trusted-lan' : 'loopback'
  return 'password'
}

// The HTTP listener lives in index.ts, which cannot be imported from a route
// without a cycle. The route that changes the decision calls applyLanBinding,
// and index.ts registers the callback that actually moves the listener.
type LanBindingListener = (bindLoopback: boolean) => void
let lanBindingListener: LanBindingListener | null = null

export function registerLanBindingListener(listener: LanBindingListener): void {
  lanBindingListener = listener
}

export function applyLanBinding(passwordSet: boolean): void {
  lanBindingListener?.(shouldBindLoopback(passwordSet))
}
