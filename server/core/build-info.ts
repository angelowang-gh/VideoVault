// Build fingerprint for packaged builds.
//
// `npm start` always rebuilds before serving, so a stale dist/ cannot happen
// there. A portable/NAS package is different: the frontend is shipped
// pre-built, and users (or an installer that only replaces part of the tree)
// can leave an old dist/ next to a newer server. Non-hashed assets such as
// public/sw.js and the icons only reach dist/ during a build, so mixing
// versions silently keeps old frontend code alive.
//
// The packaging script writes build-info.json (version, commit, build time and
// a sha256 per dist file). When that file exists the server refuses to start
// unless dist/ still matches it. Unpackaged checkouts have no manifest and are
// left untouched.
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export const BUILD_INFO_FILE = 'build-info.json'

export interface BuildFingerprintResult {
  ok: boolean
  // Human-readable refusal reason; only set when ok is false.
  reason?: string
}

interface BuildInfoManifest {
  version?: unknown
  commit?: unknown
  builtAt?: unknown
  dist?: unknown
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// Verifies dist/ against the manifest written at packaging time. `root` is the
// install directory (the process working directory in production).
export function verifyBuildFingerprint(root: string = process.cwd()): BuildFingerprintResult {
  const manifestPath = path.join(root, BUILD_INFO_FILE)
  let raw: string
  try {
    raw = fs.readFileSync(manifestPath, 'utf8')
  } catch {
    // No manifest: a source checkout or a container image built by `npm run
    // build` inside the image, where dist/ is guaranteed fresh.
    return { ok: true }
  }

  let manifest: BuildInfoManifest
  try {
    manifest = JSON.parse(raw) as BuildInfoManifest
  } catch (err) {
    return { ok: false, reason: `${manifestPath} is not valid JSON (${(err as Error).message})` }
  }

  const dist = manifest.dist
  if (!dist || typeof dist !== 'object' || Array.isArray(dist) || Object.keys(dist).length === 0) {
    return { ok: false, reason: `${manifestPath} has no dist file hashes — rebuild the package` }
  }
  const entries = dist as Record<string, unknown>
  if (typeof entries['index.html'] !== 'string') {
    return { ok: false, reason: `${manifestPath} does not list dist/index.html — rebuild the package` }
  }

  // The About panel and the update check report package.json's version; the
  // startup log and the diagnostics export report build-info.json's. If the
  // two disagree the package would tell the user it is on one version while
  // comparing another against the latest release, so a package whose
  // manifest was not written from this very package.json is refused.
  const manifestVersion = typeof manifest.version === 'string' ? manifest.version : ''
  const packageVersion = readPackageVersion(root)
  if (manifestVersion && packageVersion !== 'unknown' && manifestVersion !== packageVersion) {
    return {
      ok: false,
      reason: `${BUILD_INFO_FILE} records version ${manifestVersion} but package.json says ${packageVersion} — rebuild the package so the two agree`,
    }
  }

  for (const [relative, expected] of Object.entries(entries)) {
    if (typeof expected !== 'string') {
      return { ok: false, reason: `${manifestPath} has a malformed hash for dist/${relative}` }
    }
    const file = path.join(root, 'dist', relative)
    let actual: string
    try {
      actual = sha256(file)
    } catch {
      return {
        ok: false,
        reason: `dist/${relative} is missing but the package manifest lists it — rebuild or replace the whole dist/ directory`,
      }
    }
    if (actual !== expected) {
      return {
        ok: false,
        reason: `dist/${relative} does not match the package build (expected ${expected.slice(0, 12)}…, found ${actual.slice(0, 12)}…) — the dist/ directory is from a different build`,
      }
    }
  }

  return { ok: true }
}

// Version of the running package. Read from the working directory because a
// packaged install ships package.json beside server/; a source checkout has it
// at the repository root. "unknown" keeps the About panel and diagnostics
// useful even when the file is missing.
export function readPackageVersion(root: string = process.cwd()): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : 'unknown'
  } catch {
    return 'unknown'
  }
}

export interface BuildSummary {
  version: string
  commit: string
  builtAt: string
}

// Structured form of the manifest for the in-app "About" panel; null when the
// install has no build-info.json (a source checkout).
export function readBuildSummary(root: string = process.cwd()): BuildSummary | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, BUILD_INFO_FILE), 'utf8')) as BuildInfoManifest
    return {
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
      commit: typeof parsed.commit === 'string' ? parsed.commit.slice(0, 12) : 'unknown',
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : 'unknown',
    }
  } catch {
    return null
  }
}

// Small summary line for the startup log, so an operator can tell which build
// is running without opening build-info.json.
export function describeBuild(root: string = process.cwd()): string | null {
  const summary = readBuildSummary(root)
  return summary ? `v${summary.version} (${summary.commit}, built ${summary.builtAt})` : null
}
