import { spawn } from 'node:child_process'

// Post-backup hook for disaster recovery beyond the database: the automatic
// snapshot only carries the database, the cache manifest and the job journal,
// while the ONNX models and the rest of data/ are not reproducible offline.
// Setting VIDEOVAULT_BACKUP_HOOK to a shell command lets an operator copy the
// snapshot (and anything else) to another disk, a NAS or object storage.
//
// The snapshot path is exported as VIDEOVAULT_BACKUP_PATH instead of being
// appended to the command line: a path with spaces then needs no quoting and
// the hook can decide what else to copy (e.g. the models directory). The hook
// is fire-and-forget — the snapshot is already durable when it starts, so a
// slow or broken hook must never delay or fail the backup itself.
export const BACKUP_HOOK_ENV = 'VIDEOVAULT_BACKUP_HOOK'
export const BACKUP_HOOK_PATH_ENV = 'VIDEOVAULT_BACKUP_PATH'
export const BACKUP_HOOK_TIMEOUT_ENV = 'VIDEOVAULT_BACKUP_HOOK_TIMEOUT_MS'
const DEFAULT_TIMEOUT_MS = 5 * 60_000

export type BackupHookErrorHandler = (message: string) => void

// Returns true when a hook was started. Every failure (missing shell, non-zero
// exit, timeout) is reported through onError instead of being thrown: a backup
// must not lose its "published" status because the offsite copy misfired.
export function runBackupHook(
  backupPath: string,
  env: NodeJS.ProcessEnv = process.env,
  onError: BackupHookErrorHandler = () => {},
): boolean {
  const command = (env[BACKUP_HOOK_ENV] ?? '').trim()
  if (!command) return false
  const configuredTimeout = Number(env[BACKUP_HOOK_TIMEOUT_ENV])
  const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : DEFAULT_TIMEOUT_MS
  try {
    const child = spawn(command, {
      // A shell line, so `rclone copy …` or `restic backup …` work as typed.
      shell: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...env, [BACKUP_HOOK_PATH_ENV]: backupPath },
    })
    const timer = setTimeout(() => {
      onError(`${BACKUP_HOOK_ENV} did not finish within ${Math.round(timeoutMs / 1000)}s; killing it`)
      child.kill()
    }, timeoutMs)
    // A hung hook must not hold the process open during shutdown.
    timer.unref?.()
    child.once('error', err => {
      clearTimeout(timer)
      onError(`${BACKUP_HOOK_ENV} could not start: ${err.message}`)
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return
      onError(code === null
        ? `${BACKUP_HOOK_ENV} was killed (${signal ?? 'unknown signal'})`
        : `${BACKUP_HOOK_ENV} exited with code ${code}`)
    })
    return true
  } catch (err) {
    onError(`${BACKUP_HOOK_ENV} could not start: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}
