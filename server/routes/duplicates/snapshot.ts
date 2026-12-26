import fs from 'fs'
import path from 'path'
import { VIDEO_EXTENSIONS } from '../../core/paths'
import { generateVideoId } from '../../core/scan'
import { compareStableIds } from '../people'

// --- Library snapshot walk for duplicate detection ---
// Moved from duplicates.ts. The only wiring change: scanDuplicateSnapshot now
// receives an isCurrent() callback instead of reading duplicatePathVersion
// from the enclosing module, so the run-state stays in duplicates.ts.

// --- Read-only duplicate detection ---
export interface DuplicateFile {
  id: string
  path: string
  root: string
  size: number
  key: string
}

export interface DuplicateSnapshot {
  files: DuplicateFile[]
  rejected: string[]
  signature: string
}

function canonicalVideoPath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isInsideVideoRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath)
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

export function videoStatKey(filePath: string, stat: fs.BigIntStats): string {
  // ctime catches replacements whose size and restored mtime would otherwise reuse a digest.
  return JSON.stringify([canonicalVideoPath(filePath), ...[
    stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino, stat.dev, stat.mode,
  ].map(value => value.toString())])
}

export function scanPathsKey(scanPaths: string[]): string {
  return JSON.stringify(scanPaths)
}

export async function validateDuplicateFile(file: DuplicateFile): Promise<void> {
  // Containment is judged between RESOLVED paths on both sides. The registered
  // root can reach the engine through an alias — an 8.3 short name (GitHub's
  // windows runners expose TEMP as C:\Users\RUNNER~1\...), a subst drive, a
  // junction — whose realpath differs from its literal form while naming the
  // same directory. Comparing the literal strings here branded every real file
  // "Unsafe video path" on such layouts, and the census then published no
  // groups at all. A symlink escape stays caught: the resolved file must live
  // inside the resolved root.
  const realPath = await fs.promises.realpath(file.path)
  const realRoot = await fs.promises.realpath(file.root)
  if (!isInsideVideoRoot(realPath, realRoot)) throw new Error('Unsafe video path')
  await fs.promises.access(file.path, fs.constants.R_OK)
  const stat = await fs.promises.lstat(file.path, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isFile() || videoStatKey(file.path, stat) !== file.key
    || !VIDEO_EXTENSIONS.has(path.extname(file.path).toLowerCase())) throw new Error('Video changed')
}

export async function scanDuplicateSnapshot(scanPaths: string[], isCurrent: () => boolean): Promise<DuplicateSnapshot> {
  const files = new Map<string, DuplicateFile>()
  const rejected = new Set<string>()
  const seen = new Set<string>()
  const visited = new Set<string>()
  const current = isCurrent
  async function walk(directory: string, root: string, realRoot: string): Promise<void> {
    if (!current() || visited.has(directory)) return
    visited.add(directory)
    try {
      const stat = await fs.promises.lstat(directory)
      const realDirectory = await fs.promises.realpath(directory)
      if (!current()) return
      // Containment on resolved paths (see validateDuplicateFile): an alias
      // root must not turn its own whole tree into "Unsafe directory" rejects.
      // The root itself is inside by definition, so equality passes too.
      if (stat.isSymbolicLink() || !stat.isDirectory()
        || (canonicalVideoPath(realDirectory) !== canonicalVideoPath(realRoot)
          && !isInsideVideoRoot(realDirectory, realRoot))) throw new Error('Unsafe directory')
      const entries = await fs.promises.readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        if (!current()) return
        const filePath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
          await walk(filePath, root, realRoot)
        } else if (VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          const id = generateVideoId(filePath)
          if (seen.has(id)) continue
          seen.add(id)
          try {
            const stat = await fs.promises.lstat(filePath, { bigint: true })
            if (!current()) return
            if (!entry.isFile() || !stat.isFile() || stat.isSymbolicLink()
              || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Unsafe video')
            await fs.promises.access(filePath, fs.constants.R_OK)
            const absolutePath = path.resolve(filePath)
            files.set(id, { id, path: absolutePath, root, size: Number(stat.size), key: videoStatKey(absolutePath, stat) })
          } catch {
            rejected.add(filePath)
          }
        } else if (entry.isSymbolicLink()) {
          rejected.add(filePath)
        }
      }
    } catch {
      rejected.add(directory)
    }
  }
  for (const scanPath of scanPaths) {
    const root = path.resolve(scanPath)
    let realRoot: string
    try {
      realRoot = await fs.promises.realpath(root)
    } catch {
      // Same outcome as the walk's own catch for a root that vanished.
      rejected.add(scanPath)
      continue
    }
    await walk(scanPath, root, realRoot)
  }
  const sortedFiles = [...files.values()].sort((a, b) => compareStableIds(a.id, b.id))
  const sortedRejected = [...rejected].sort(compareStableIds)
  return {
    files: sortedFiles,
    rejected: sortedRejected,
    signature: JSON.stringify([sortedFiles.map(file => [file.id, file.key]), sortedRejected]),
  }
}
