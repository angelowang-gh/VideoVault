import fs from 'node:fs'
import path from 'node:path'
import { closeDatabase, collectCacheStats, execSql, loadData, persistFaces } from '../core/data'
import { DB_FILE, FACES_DIR, getFaceThumbPath } from '../core/paths'

// One-off cleanup of one-appearance face fragments, e.g.:
//   npx tsx server/scripts/delete-singleton-faces.ts [--dry-run]
// Deletes every auto-named, unanchored single-face cluster together with its
// face row and thumbnail — the fragmentation the incremental pipeline keeps
// producing (recluster-faces.ts is the merge side of that cleanup). Renamed
// or anchored singletons are user-curated identities and stay. Also drops
// empty cluster shells and orphan thumbnail files with no face row. Runs
// against the local database directly, so the dev/prod server must be
// stopped first: the server keeps its own in-memory copy of the data and a
// concurrent persist from here would be overwritten.
const AUTO_CLUSTER_NAME_RE = /^Person\s+\d+$/i
const dryRun = process.argv.includes('--dry-run')

function backupDatabase(): string {
  execSql('PRAGMA wal_checkpoint(TRUNCATE)')
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const backupPath = `${DB_FILE}.bak-${stamp}`
  fs.copyFileSync(DB_FILE, backupPath)
  try {
    const manifest = { createdAt: Date.now(), caches: collectCacheStats() }
    fs.writeFileSync(`${backupPath}.manifest.json`, JSON.stringify(manifest, null, 2))
  } catch (err) {
    console.error('[singleton-cleanup] manifest write failed:', err)
  }
  return backupPath
}

async function main(): Promise<void> {
  const data = loadData(true)
  const beforeFaces = Object.keys(data.faces).length
  const beforeClusters = Object.keys(data.faceClusters).length

  // Group by the faces table, same as the People page does — cluster.faceIds
  // can drift from reality, the face rows cannot.
  const facesByCluster = new Map<string, string[]>()
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    const members = facesByCluster.get(face.clusterId)
    if (members) members.push(face.id)
    else facesByCluster.set(face.clusterId, [face.id])
  }

  const deleteFaceIds: string[] = []
  const deleteClusterIds: string[] = []
  let emptyClusters = 0
  const preserved: string[] = []
  for (const cluster of Object.values(data.faceClusters)) {
    if (!cluster) continue
    const memberIds = facesByCluster.get(cluster.id) ?? []
    if (memberIds.length === 0) {
      deleteClusterIds.push(cluster.id)
      emptyClusters++
      continue
    }
    if (memberIds.length !== 1) continue
    if (!AUTO_CLUSTER_NAME_RE.test(cluster.name) || cluster.anchored === true) {
      preserved.push(cluster.name)
      continue
    }
    deleteClusterIds.push(cluster.id)
    deleteFaceIds.push(memberIds[0])
  }

  console.log(`[singleton-cleanup] faces ${beforeFaces} -> ${beforeFaces - deleteFaceIds.length}, `
    + `clusters ${beforeClusters} -> ${beforeClusters - deleteClusterIds.length} `
    + `(${deleteFaceIds.length} singleton faces, ${emptyClusters} empty cluster shells)`)
  if (preserved.length) {
    console.log(`[singleton-cleanup] preserved named singleton clusters: ${preserved.join(', ')}`)
  }
  if (dryRun) {
    closeDatabase()
    return
  }

  const backupPath = backupDatabase()
  console.log(`[singleton-cleanup] backup: ${backupPath}`)

  for (const faceId of deleteFaceIds) delete data.faces[faceId]
  for (const clusterId of deleteClusterIds) delete data.faceClusters[clusterId]
  persistFaces(deleteFaceIds, deleteClusterIds, [])

  let thumbsDeleted = 0
  for (const faceId of deleteFaceIds) {
    try {
      fs.rmSync(getFaceThumbPath(faceId), { force: true })
      thumbsDeleted++
    } catch { /* a missing thumbnail must not fail the cleanup */ }
  }
  // Thumbnails whose face row is already gone (failed deletes, purged videos).
  const liveFaceIds = new Set(Object.keys(data.faces))
  let orphanThumbs = 0
  for (const name of fs.readdirSync(FACES_DIR)) {
    if (!name.endsWith('.jpg') || liveFaceIds.has(name.slice(0, -'.jpg'.length))) continue
    try {
      fs.rmSync(path.join(FACES_DIR, name), { force: true })
      orphanThumbs++
    } catch { /* best effort */ }
  }

  console.log(`[singleton-cleanup] removed ${thumbsDeleted} thumbnails, ${orphanThumbs} orphan thumbnails`)
  closeDatabase()
}

void main().catch(err => {
  console.error('[singleton-cleanup] failed:', err)
  process.exitCode = 1
})
