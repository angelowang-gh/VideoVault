import { spawn } from 'child_process'
import { toExternalPath } from './paths'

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
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('recycle-bin request timed out'))
    }, 120000)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`recycle-bin command failed (${code}): ${stderr.trim().slice(0, 300)}`))
    })
  })
}
