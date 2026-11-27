import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { DATA_DIR, toExternalPath } from './paths'

// `platform` and `trashRoot` are injectable so the non-Windows branch can be
// exercised on any host (and so a future portable/Docker build can point the
// app-owned trash somewhere else). Production callers pass nothing.
export interface RecycleOptions {
  platform?: NodeJS.Platform
  trashRoot?: string
}

interface ResolvedOptions {
  platform: NodeJS.Platform
  trashRoot: string
}

function resolveOptions(options: RecycleOptions = {}): ResolvedOptions {
  return {
    platform: options.platform ?? process.platform,
    trashRoot: options.trashRoot ?? path.join(DATA_DIR, 'trash'),
  }
}

// --- App-owned trash (macOS / Linux) ---
// Windows has a real per-volume recycle bin, but macOS and Linux do not expose
// one portably (osascript is unreliable from a background server, gio is not
// installed everywhere). Instead the app moves deleted files into its own trash
// directory and keeps an index beside them, so restore and permanent delete
// work the same way they do on Windows — without shelling out to a desktop
// session.

export interface AppTrashEntry {
  id: string
  storedName: string
  originalPath: string
  name: string
  size: number
  deletedAt: number
}

const APP_TRASH_INDEX = 'index.json'
const APP_TRASH_TMP = 'index.json.tmp'

function appTrashIndexPath(trashRoot: string): string {
  return path.join(trashRoot, APP_TRASH_INDEX)
}

export function readAppTrashIndex(trashRoot: string): AppTrashEntry[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(appTrashIndexPath(trashRoot), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is AppTrashEntry => (
      !!entry && typeof entry === 'object'
      && typeof (entry as AppTrashEntry).id === 'string'
      && typeof (entry as AppTrashEntry).storedName === 'string'
      && typeof (entry as AppTrashEntry).originalPath === 'string'
      && typeof (entry as AppTrashEntry).name === 'string'
      && typeof (entry as AppTrashEntry).size === 'number'
    ))
  } catch {
    return []
  }
}

function writeAppTrashIndex(trashRoot: string, entries: AppTrashEntry[]): void {
  fs.mkdirSync(trashRoot, { recursive: true })
  const file = appTrashIndexPath(trashRoot)
  const tmp = path.join(trashRoot, APP_TRASH_TMP)
  fs.writeFileSync(tmp, JSON.stringify(entries))
  fs.renameSync(tmp, file)
}

// rename() is atomic but fails with EXDEV when the source lives on another
// volume than the app's data directory; fall back to copy + unlink so a movie
// on an external drive can still be trashed.
async function moveFile(source: string, destination: string): Promise<void> {
  try {
    await fsp.rename(source, destination)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await fsp.copyFile(source, destination)
    try {
      await fsp.unlink(source)
    } catch (unlinkError) {
      await fsp.rm(destination, { force: true }).catch(() => {})
      throw unlinkError
    }
  }
}

async function moveIntoAppTrash(paths: string[], trashRoot: string): Promise<void> {
  fs.mkdirSync(trashRoot, { recursive: true })
  const entries = readAppTrashIndex(trashRoot)
  for (const original of paths) {
    const absolute = path.resolve(original)
    let stat: fs.Stats
    try {
      stat = await fsp.lstat(absolute)
    } catch {
      // Already gone (a racing watcher, or the user deleted it by hand).
      continue
    }
    if (!stat.isFile()) continue
    const id = randomUUID()
    const storedName = `${id}${path.extname(absolute)}`
    await moveFile(absolute, path.join(trashRoot, storedName))
    entries.push({
      id,
      storedName,
      originalPath: absolute,
      name: path.basename(absolute),
      size: stat.size,
      deletedAt: Date.now(),
    })
    // Persist after every file: a crash mid-batch must not leave moved files
    // in the trash with no index entry pointing at them.
    writeAppTrashIndex(trashRoot, entries)
  }
}

function verifyInAppTrash(items: Array<{ name: string; size: number; path?: string }>, trashRoot: string): boolean[] {
  const entries = readAppTrashIndex(trashRoot)
  const claimed = new Set<string>()
  return items.map(item => {
    const target = item.path ? path.resolve(item.path) : null
    const match = entries.find(entry => {
      if (claimed.has(entry.id)) return false
      if (entry.size !== item.size) return false
      if (target && entry.originalPath !== target) return false
      if (!target && entry.name !== item.name) return false
      return fs.existsSync(path.join(trashRoot, entry.storedName))
    })
    if (!match) return false
    claimed.add(match.id)
    return true
  })
}

async function restoreFromAppTrash(
  name: string,
  size: number,
  targetPath: string,
  trashRoot: string,
): Promise<boolean> {
  const target = path.resolve(targetPath)
  const entries = readAppTrashIndex(trashRoot)
  // Prefer the exact original path (two folders can hold equally sized files
  // with the same name); name+size stays as the legacy fallback.
  let matchIndex = entries.findIndex(entry => entry.originalPath === target && entry.size === size)
  if (matchIndex < 0) matchIndex = entries.findIndex(entry => entry.name === name && entry.size === size)
  if (matchIndex < 0) {
    throw new Error('No matching file found in the recycle bin (matched by name and size — it may have been purged or deleted by hand)')
  }
  const entry = entries[matchIndex]
  const stored = path.join(trashRoot, entry.storedName)
  if (!fs.existsSync(stored)) {
    entries.splice(matchIndex, 1)
    writeAppTrashIndex(trashRoot, entries)
    throw new Error('No matching file found in the recycle bin (the stored copy is missing)')
  }
  if (fs.existsSync(target)) {
    throw new Error('A file with the same name already exists at the original location. Resolve the conflict or restore it manually.')
  }
  fs.mkdirSync(path.dirname(target), { recursive: true })
  await moveFile(stored, target)
  entries.splice(matchIndex, 1)
  writeAppTrashIndex(trashRoot, entries)
  return true
}

async function purgeFromAppTrash(originalPath: string, trashRoot: string): Promise<number> {
  const target = path.resolve(originalPath)
  const entries = readAppTrashIndex(trashRoot)
  const match = entries.find(entry => entry.originalPath === target)
  if (!match) return 0
  await fsp.rm(path.join(trashRoot, match.storedName), { force: true }).catch(() => {})
  writeAppTrashIndex(trashRoot, entries.filter(entry => entry.id !== match.id))
  return 1
}

// --- Windows recycle bin ---

function runPowerShell(script: string, what: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${what} timed out`))
    }, timeoutMs)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${what} failed (${code}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}

// PowerShell's VisualBasic FileIO is the only reliable per-file way into the
// recycle bin; "in use" errors surface as dialogs the local user can dismiss.
// Shared by the batch-delete pipeline and the duplicates resolver.
function deleteToWindowsRecycleBin(paths: string[]): Promise<void> {
  // The VisualBasic recycle-bin API cannot take a \\?\ path, and past MAX_PATH
  // it would fail file by file with no explanation. Refuse up front so the
  // caller can tell the user which file needs to be shortened or deleted by hand.
  const tooLong = paths.find(p => toExternalPath(p) !== p)
  if (tooLong) return Promise.reject(new Error(`the recycle bin cannot handle paths longer than 260 characters: ${tooLong}`))
  const list = paths.map(p => `'${p.replace(/'/g, "''")}'`).join(',')
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `foreach ($p in @(${list})) {`,
    '  if (Test-Path -LiteralPath $p) {',
    '    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin, [Microsoft.VisualBasic.FileIO.UICancelOption]::DoNothing)',
    '  }',
    '}',
  ].join('\r\n')
  return runPowerShell(script, 'recycle-bin request', 120000).then(() => undefined)
}

// --- Recycle-bin quota precheck + presence verification ---
// Windows answers a full recycle bin with its own "permanently delete?" dialog
// (UIOption cannot turn it off). That hangs the server's request for as long
// as the dialog sits open and, when the user clicks Yes, the file is really
// gone — while the caller would still record a "restorable" trash entry that
// can never restore. Two helpers close that hole: the quota precheck refuses
// a deletion that would overflow a known bin capacity (the client then asks
// for an explicit permanent-delete confirmation), and the post-delete
// verification only stamps a trash record for files a $I/$R pair actually
// proves are in the bin.

export interface RecycleBinQuota {
  drive: string
  usedBytes: number
  // The user-configured per-volume MaxCapacity in bytes, or null when the
  // volume has no registry entry (Windows then applies its built-in default,
  // which cannot be read reliably — the precheck skips those volumes and the
  // post-delete verification still catches the dialog outcome).
  maxBytes: number | null
}

async function getWindowsRecycleBinQuotas(): Promise<RecycleBinQuota[]> {
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$caps = @{}",
    "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\*' -ErrorAction SilentlyContinue | ForEach-Object { $caps[$_.PSChildName] = [long]$_.MaxCapacity }",
    "$volumes = @{}",
    "Get-CimInstance Win32_Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter } | ForEach-Object { $volumes[$_.DriveLetter] = $_.DeviceID }",
    "$out = @()",
    "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
    "  if (-not $drive.IsReady) { continue }",
    "  $root = $drive.RootDirectory.FullName",
    "  $binRoot = Join-Path $root '$Recycle.Bin'",
    "  $used = [long]0",
    "  if (Test-Path -LiteralPath $binRoot) {",
    "    foreach ($sid in Get-ChildItem -Force -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue) {",
    "      foreach ($metaFile in Get-ChildItem -Force -LiteralPath $sid.FullName -Filter '$I*' -File -ErrorAction SilentlyContinue) {",
    "        try {",
    "          $bytes = [System.IO.File]::ReadAllBytes($metaFile.FullName)",
    "          if ($bytes.Length -ge 16) { $used += [BitConverter]::ToInt64($bytes, 8) }",
    "        } catch { }",
    "      }",
    "    }",
    "  }",
    "  $max = $null",
    "  $guid = $volumes[$drive.Name]",
    "  if ($guid -and $caps.ContainsKey($guid)) { $max = $caps[$guid] * 1MB }",
    "  $out += @{drive=$root; used=$used; max=$max}",
    "}",
    "$out | ConvertTo-Json -Compress",
  ].join('\r\n')
  const stdout = await runPowerShell(script, 'recycle-bin quota', 30000)
  const parsed: unknown = JSON.parse(stdout.trim() || '[]')
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && typeof (row as Record<string, unknown>).drive === 'string')
    .map(row => ({
      drive: row.drive as string,
      usedBytes: typeof row.used === 'number' ? row.used : 0,
      maxBytes: typeof row.max === 'number' ? row.max : null,
    }))
}

// Presence proof for a whole delete batch in ONE PowerShell pass: every file
// the caller wants a restorable record for must have a matching $I record
// (size + name, leaf name for v2 full-path records) with a live $R content
// file. A file without one was permanently deleted — the user answered the
// "permanently delete?" prompt, or the bin auto-evicted — and must not get a
// restorable record.
async function verifyInWindowsRecycleBin(items: Array<{ name: string; size: number }>): Promise<boolean[]> {
  if (items.length === 0) return []
  const esc = (value: string) => value.replace(/'/g, "''")
  const list = items.map(item => `@{n='${esc(item.name)}';s=[long]${Math.max(0, Math.floor(item.size))}}`).join(',')
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$items = @(${list})`,
    "$results = New-Object bool[] $items.Count",
    "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
    "  if (-not $drive.IsReady) { continue }",
    "  $binRoot = Join-Path $drive.RootDirectory.FullName '$Recycle.Bin'",
    "  if (-not (Test-Path -LiteralPath $binRoot)) { continue }",
    "  foreach ($sid in Get-ChildItem -Force -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue) {",
    "    foreach ($metaFile in Get-ChildItem -Force -LiteralPath $sid.FullName -Filter '$I*' -File -ErrorAction SilentlyContinue) {",
    "      try {",
    "        $bytes = [System.IO.File]::ReadAllBytes($metaFile.FullName)",
    "        if ($bytes.Length -lt 28) { continue }",
    "        $nameLen = [BitConverter]::ToInt32($bytes, 24)",
    "        if ($nameLen -le 0 -or $nameLen -gt 4096) { continue }",
    "        if ($bytes.Length -lt 28 + $nameLen * 2) { continue }",
    "        $origName = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)",
    "        $leaf = Split-Path -Leaf $origName",
    "        $origSize = [BitConverter]::ToInt64($bytes, 8)",
    "        for ($i = 0; $i -lt $items.Count; $i++) {",
    "          if ($results[$i]) { continue }",
    "          if ($origSize -ne $items[$i].s) { continue }",
    "          if ($leaf -cne $items[$i].n) { continue }",
    "          $rPath = $metaFile.FullName.Replace('$I', '$R')",
    "          if (-not (Test-Path -LiteralPath $rPath)) { continue }",
    "          $results[$i] = $true",
    "        }",
    "      } catch { continue }",
    "    }",
    "  }",
    "}",
    "Write-Output (($results | ForEach-Object { if ($_) { '1' } else { '0' } }) -join '')",
  ].join('\r\n')
  const stdout = await runPowerShell(script, 'recycle-bin verification', 60000)
  const line = stdout.trim()
  return items.map((_, i) => line[i] === '1')
}

// --- Public API (platform-dispatched) ---

export function deleteToRecycleBin(
  paths: string[],
  options: RecycleOptions = {},
): Promise<void> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform === 'win32') return deleteToWindowsRecycleBin(paths)
  return moveIntoAppTrash(paths, trashRoot)
}

export async function getRecycleBinQuotas(options: RecycleOptions = {}): Promise<RecycleBinQuota[]> {
  const { platform } = resolveOptions(options)
  // No portable per-volume bin capacity outside Windows; the precheck is a
  // Windows-only safety net and the caller treats an empty list as "skip".
  if (platform !== 'win32') return []
  return getWindowsRecycleBinQuotas()
}

export async function verifyInRecycleBinBatch(
  items: Array<{ name: string; size: number; path?: string }>,
  options: RecycleOptions = {},
): Promise<boolean[]> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform === 'win32') return verifyInWindowsRecycleBin(items)
  return verifyInAppTrash(items, trashRoot)
}

// Restore a recycled file to its original path. Windows reads the on-disk
// `$I` metadata to IDENTIFY the record and then hands the move to the shell's
// own restore verb; macOS/Linux read the app-owned trash index.
// Exported for the batch-delete compensation: an interrupted or rolled-back
// batch leaves recycled files whose database side must be undone by moving
// them back out of the trash, exactly like a manual trash restore.
export async function restoreFromRecycleBin(
  name: string,
  size: number,
  targetPath: string,
  options: RecycleOptions = {},
): Promise<boolean> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform === 'win32') return restoreFromWindowsRecycleBin(name, size, targetPath)
  return restoreFromAppTrash(name, size, targetPath, trashRoot)
}

function restoreFromWindowsRecycleBin(name: string, size: number, targetPath: string): Promise<boolean> {
  const esc = (value: string) => value.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$name = '" + esc(name) + "'",
    "$size = [long]" + size,
    "$target = '" + esc(targetPath) + "'",
    "if (Test-Path -LiteralPath $target) { exit 4 }",
    "$exactR = ''",
    "$leafR = ''",
    "foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {",
    "  if (-not $drive.IsReady) { continue }",
    "  $binRoot = Join-Path $drive.RootDirectory.FullName '$Recycle.Bin'",
    "  if (-not (Test-Path -LiteralPath $binRoot)) { continue }",
    "  foreach ($sid in Get-ChildItem -Force -LiteralPath $binRoot -Directory -ErrorAction SilentlyContinue) {",
    "    foreach ($metaFile in Get-ChildItem -Force -LiteralPath $sid.FullName -Filter '$I*' -File -ErrorAction SilentlyContinue) {",
    "      try {",
    "        $bytes = [System.IO.File]::ReadAllBytes($metaFile.FullName)",
    "        if ($bytes.Length -lt 28) { continue }",
    "        $nameLen = [BitConverter]::ToInt32($bytes, 24)",
    "        if ($nameLen -le 0 -or $nameLen -gt 4096) { continue }",
    "        if ($bytes.Length -lt 28 + $nameLen * 2) { continue }",
    "        $origName = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)",
    "        if ([BitConverter]::ToInt64($bytes, 8) -ne $size) { continue }",
    "        $rPath = $metaFile.FullName.Replace('$I', '$R')",
    "        if (-not (Test-Path -LiteralPath $rPath)) { continue }",
    "        # The name field holds the full original path (plus a trailing NUL) on",
    "        # Vista-and-later records and the bare file name in the legacy case, so",
    "        # compare the whole path first and the leaf name only as a fallback.",
    "        if ($origName -ieq $target) { $exactR = $rPath; break }",
    "        if (-not $leafR -and ($origName -ieq $name -or (Split-Path -Leaf $origName) -ieq $name)) { $leafR = $rPath }",
    "      } catch { continue }",
    "    }",
    "    if ($exactR) { break }",
    "  }",
    "  if ($exactR) { break }",
    "}",
    "$rPath = if ($exactR) { $exactR } else { $leafR }",
    "if (-not $rPath) { exit 3 }",
    "try {",
    "  $bin = (New-Object -ComObject Shell.Application).Namespace(0xA)",
    "  $item = $bin.ParseName($rPath)",
    "  if (-not $item) {",
    "    foreach ($candidate in $bin.Items()) { if ($candidate.Path -ieq $rPath) { $item = $candidate; break } }",
    "  }",
    "  if (-not $item) { exit 3 }",
    "  $item.InvokeVerb('undelete')",
    "} catch { exit 5 }",
    "for ($pass = 0; $pass -lt 60; $pass++) {",
    "  if (Test-Path -LiteralPath $target) { exit 0 }",
    "  Start-Sleep -Milliseconds 500",
    "}",
    "if (Test-Path -LiteralPath $target) { exit 0 }",
    "exit 5",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin restore timed out'))
    // Scanning a large bin takes a few seconds and the restore verb itself is
    // asynchronous, so the script polls the target path for up to 30s.
    }, 90000)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(code === 3 ? 'No matching file found in the recycle bin (matched by name and size — it may have been emptied or permanently deleted)'
        : code === 4 ? 'A file with the same name already exists at the original location. Resolve the conflict or restore manually from the recycle bin.'
        // The record was found but the shell would not (or did not yet) put the
        // file back: a locked target, a bin that ignores the verb, or a restore
        // still in flight. Distinct from "not in the bin", which sends the user
        // looking in the wrong place.
        : code === 5 ? 'The recycle bin did not put the file back. Try Restore again, or restore it from the recycle bin window.'
        : `recycle-bin restore failed (${code}): ${stderr.trim().slice(0, 200)}`))
    })
  })
}

// Permanently destroys a recycled file. Returns how many bin entries were
// purged (0 when the user already emptied the trash or it was restored).
export async function purgeFromRecycleBin(originalPath: string, options: RecycleOptions = {}): Promise<number> {
  const { platform, trashRoot } = resolveOptions(options)
  if (platform !== 'win32') return purgeFromAppTrash(originalPath, trashRoot)
  return purgeFromWindowsRecycleBin(originalPath)
}

// Locates the $I/$R metadata pair Windows stores for the original path and
// removes both, freeing the space and making the file unrecoverable.
function purgeFromWindowsRecycleBin(originalPath: string): Promise<number> {
  const target = originalPath.replace(/'/g, "''")
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$target = '${target}'`,
    `$binRoot = Join-Path ($target.Substring(0,2)) '$Recycle.Bin'`,
    '$purged = 0',
    `Get-ChildItem -LiteralPath $binRoot -Force -Recurse -Filter '$I*' | ForEach-Object {`,
    '  $iPath = $_.FullName',
    '  $bytes = [System.IO.File]::ReadAllBytes($iPath)',
    '  if (-not $bytes -or $bytes.Length -lt 32) { return }',
    '  $version = [BitConverter]::ToInt64($bytes, 0)',
    '  if ($version -ge 2) {',
    '    $nameLen = [BitConverter]::ToInt32($bytes, 24)',
    '    if ($bytes.Length -lt 28 + $nameLen * 2) { return }',
    '    $orig = [System.Text.Encoding]::Unicode.GetString($bytes, 28, $nameLen * 2).TrimEnd([char]0)',
    '  } else {',
    '    $orig = ([System.Text.Encoding]::ASCII.GetString($bytes, 24, $bytes.Length - 24)).TrimEnd([char]0)',
    '  }',
    '  if ($orig -ieq $target) {',
    "    Remove-Item -LiteralPath $iPath.Replace('$I', '$R') -Force",
    '    Remove-Item -LiteralPath $iPath -Force',
    '    $script:purged++',
    '  }',
    '}',
    "Write-Output ('PURGED ' + $purged)",
  ].join('\r\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin purge timed out'))
    }, 120000)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.on('close', () => {
      clearTimeout(timer)
      if (stderr.trim()) console.error('[purge]', stderr.trim())
      const match = stdout.match(/PURGED (\d+)/)
      resolve(match ? Number(match[1]) : 0)
    })
    child.on('error', (err: Error) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}
