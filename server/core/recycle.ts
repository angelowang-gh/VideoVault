import { spawn } from 'child_process'
import { toExternalPath } from './paths'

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
export function deleteToRecycleBin(paths: string[]): Promise<void> {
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

// Per-volume bin usage (summed $I record sizes) plus the registry capacities.
export async function getRecycleBinQuotas(): Promise<RecycleBinQuota[]> {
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
export async function verifyInRecycleBinBatch(items: Array<{ name: string; size: number }>): Promise<boolean[]> {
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
