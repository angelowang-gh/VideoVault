// Text helpers for the diagnostics bundle. Kept free of I/O so the redaction
// rules can be unit-tested: a support bundle must never carry a path from the
// user's home drive, a media folder name, or anything that looks like a
// credential.
//
// This is the SECOND redaction boundary. The first sits in core/logger.ts
// (redactSensitiveQuery), which scrubs credential-bearing query parameters
// before a line reaches stdout/stderr or server.log. Log files written before
// that rule existed may still carry raw values, so this bundle-level pass must
// stay independent — it re-redacts on export rather than trusting the source.
export interface PathReplacement {
  value: string
  placeholder: string
}

// `VIDEOVAULT_PASSWORD=hunter2` — the leading word boundary in the pair rule
// below does not fire after an underscore, so environment-style names get
// their own pattern. Only names ending in a secret keyword are touched;
// VIDEOVAULT_TRUST_LAN=1 stays readable.
const ENV_SECRET_RE = /\b([A-Z][A-Z0-9_]*_(?:PASSWORD|PASSPHRASE|TOKEN|API[_-]?KEY|SECRET|KEY))\s*=\s*([^\s,;"'&]+)/g

// `password = hunter2`, `"passphrase":"...", Authorization: Bearer ...` and
// similar key/value pairs. The key itself stays so the reader knows what was
// removed.
const SECRET_PAIR_RE = /\b(password|passphrase|token|api[_-]?key|apikey|secret|authorization|cookie)\b(\s*[:=]\s*|\s+)(Bearer\s+)?([^\s,;"'&]+)/gi

export function redactSecrets(text: string): string {
  return text
    .replace(ENV_SECRET_RE, (_match, key: string) => `${key}=<redacted>`)
    .replace(SECRET_PAIR_RE, (_match, key: string, separator: string, bearer: string | undefined) =>
      `${key}${separator}${bearer ? 'Bearer ' : ''}<redacted>`)
}

// Replaces absolute paths with stable placeholders. Longer values go first so
// a media folder nested inside the data directory does not get partially
// rewritten by the shorter entry.
export function redactPaths(text: string, replacements: PathReplacement[]): string {
  const ordered = replacements
    .filter(entry => entry.value.length > 0)
    .sort((left, right) => right.value.length - left.value.length)
  let result = text
  for (const { value, placeholder } of ordered) {
    // Log files can mix separators when a Windows path is printed by ffmpeg.
    const alternate = value.includes('\\') ? value.replace(/\\/g, '/') : value.replace(/\//g, '\\')
    // The report is redacted after JSON.stringify, where every backslash is
    // doubled; a Windows path therefore needs its escaped spelling too.
    const variants = new Set([value, alternate, value.replace(/\\/g, '\\\\'), alternate.replace(/\\/g, '\\\\')])
    for (const variant of variants) {
      if (variant) result = result.split(variant).join(placeholder)
    }
  }
  return result
}

export interface LogTail {
  lines: string[]
  truncated: boolean
}

// Splits a log tail into lines and caps it. `startedMidFile` tells the caller
// the first line may be incomplete, so it is dropped rather than shipped as a
// broken entry.
export function tailLogLines(text: string, options: { maxLines: number; startedMidFile?: boolean }): LogTail {
  let body = text
  if (options.startedMidFile) {
    const firstBreak = body.indexOf('\n')
    body = firstBreak >= 0 ? body.slice(firstBreak + 1) : ''
  }
  const lines = body.split(/\r?\n/).filter(line => line.length > 0)
  return { lines: lines.slice(-options.maxLines), truncated: lines.length > options.maxLines }
}
