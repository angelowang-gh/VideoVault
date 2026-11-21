// Manual "is there a newer release?" check behind Settings → About.
//
// The check only runs when the user clicks the button, never on a timer, and
// can be disabled with VIDEOVAULT_UPDATE_CHECK=0. It reads the public Gitee
// release API of this repository; no identifying information is sent.
export const UPDATE_REPO = 'angelowang/VideoVault'
export const UPDATE_API = `https://gitee.com/api/v5/repos/${UPDATE_REPO}/releases/latest`
export const UPDATE_CHECK_DISABLED_ENV = 'VIDEOVAULT_UPDATE_CHECK'

export interface LatestRelease {
  version: string
  url: string | null
}

export function updateCheckEnabled(): boolean {
  return process.env[UPDATE_CHECK_DISABLED_ENV] !== '0'
}

// Numeric comparison, sufficient for the tags this project publishes
// (v0.2.0). A pre-release suffix is ignored: `v0.3.0-rc.1` counts as 0.3.0 and
// therefore as newer than 0.2.0.
export function normalizeVersion(raw: string): number[] {
  const match = String(raw).trim().replace(/^v/i, '').match(/^\d+(?:\.\d+)*/)
  if (!match) return []
  return match[0].split('.').map(part => Number(part))
}

export function compareVersions(left: string, right: string): number {
  const a = normalizeVersion(left)
  const b = normalizeVersion(right)
  if (a.length === 0 || b.length === 0) return 0
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0 ? 1 : -1
  }
  return 0
}

// Accepts the Gitee release payload. Anything unexpected returns null so the
// caller can report "could not check" instead of inventing a version.
export function parseLatestRelease(payload: unknown): LatestRelease | null {
  if (!payload || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const tag = typeof record.tag_name === 'string' ? record.tag_name
    : typeof record.name === 'string' ? record.name : ''
  if (!tag || normalizeVersion(tag).length === 0) return null
  const url = typeof record.html_url === 'string' && /^https?:\/\//.test(record.html_url) ? record.html_url : null
  return { version: tag.trim().replace(/^v/i, ''), url }
}

// The release API is best-effort: a timeout or a non-JSON answer throws so the
// route can surface "unavailable" rather than a fake "up to date".
export async function fetchLatestRelease(
  fetchImpl: typeof fetch | undefined,
  timeoutMs = 5000,
): Promise<LatestRelease> {
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this runtime')
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('update check timed out')), timeoutMs)
  })
  try {
    const response = await Promise.race([
      fetchImpl(UPDATE_API, { headers: { Accept: 'application/json' } }),
      timeout,
    ])
    if (!response.ok) throw new Error(`release API answered ${response.status}`)
    const release = parseLatestRelease(await response.json())
    if (!release) throw new Error('the release API returned no version')
    return release
  } finally {
    if (timer) clearTimeout(timer)
  }
}
