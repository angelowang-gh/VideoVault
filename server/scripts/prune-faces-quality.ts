import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { closeDatabase, collectCacheStats, execSql, loadData, persistFaces } from '../core/data'
import { DB_FILE, FACES_DIR, getFaceThumbPath } from '../core/paths'
import { alignedSharpness } from '../core/face-engine'

// One-off face quality prune, e.g.:
//   npx tsx server/scripts/prune-faces-quality.ts [--dry-run]
// Phase 1 measures the Laplacian variance directly on every stored 96px
// thumbnail and drops faces below the blur floor. The floor is calibrated
// against the collection gate (face-pipeline.ts, live since 2026-10-18):
// measured on thumbnails, faces that passed the real full-resolution gate
// sit at p5 ≈ 181, so the floor keeps ~95% of gate-passers while the
// pre-gate stock — most of the library — separates cleanly below it.
// Re-running the detector on the crops is NOT viable for pose: SCRFD
// empirically cannot re-detect tight face crops (letterbox upscaling
// suppresses all detections), so frontality can only be enforced by a real
// re-analysis from source frames, not here.
// Phase 2 dissolves auto-named, unanchored clusters left with two or fewer
// faces — same curation rule as delete-singleton-faces.ts (renamed or
// anchored clusters keep their members and identity; surviving clusters get
// faceIds + centroid rebuilt). Thumbnails of deleted faces and orphan
// thumbnail files are removed. Runs against the local database directly, so
// the dev/prod server must be stopped first: the server keeps its own
// in-memory copy of the data and a concurrent persist from here would be
// overwritten.
const require = createRequire(path.join(process.cwd(), 'package.json'))
const jpeg = require('jpeg-js') as typeof import('jpeg-js')
const AUTO_CLUSTER_NAME_RE = /^Person\s+\d+$/i
const MIN_THUMB_SHARPNESS = 180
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
    console.error('[face-prune] manifest write failed:', err)
  }
  return backupPath
}

function computeFaceCentroid(descriptors: number[][]): number[] {
  if (descriptors.length === 0) return []
  return descriptors[0].map((_, i) =>
    descriptors.reduce((sum, descriptor) => sum + descriptor[i] / descriptors.length, 0)
  )
}

function thumbnailSharpness(faceId: string): number | null {
  const thumbPath = getFaceThumbPath(faceId)
  if (!fs.existsSync(thumbPath)) return null
  const image = jpeg.decode(fs.readFileSync(thumbPath), { useTArray: true, formatAsRGBA: true })
  return alignedSharpness(new Uint8Array(image.data), image.width)
}

async function main(): Promise<void> {
  const data = loadData(true)
  const facesBefore = Object.keys(data.faces).length
  const clustersBefore = Object.keys(data.faceClusters).length

  // --- Phase 1: blur gate on every stored thumbnail ---
  const deleteFaceIds = new Set<string>()
  let missingThumbs = 0
  let checked = 0
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    checked++
    if (checked % 1000 === 0) await new Promise(resolve => setImmediate(resolve))
    const sharpness = thumbnailSharpness(face.id)
    if (sharpness === null) {
      deleteFaceIds.add(face.id)
      missingThumbs++
      continue
    }
    if (sharpness < MIN_THUMB_SHARPNESS) deleteFaceIds.add(face.id)
  }
  console.log(`[face-prune] blur gate (floor ${MIN_THUMB_SHARPNESS}): ${facesBefore} faces -> `
    + `${facesBefore - deleteFaceIds.size} (${deleteFaceIds.size} blurry/broken, ${missingThumbs} without thumbnail)`)

  // --- Phase 2: cluster hygiene on the survivors ---
  for (const faceId of deleteFaceIds) delete data.faces[faceId]
  const survivorsByCluster = new Map<string, string[]>()
  for (const face of Object.values(data.faces)) {
    if (!face) continue
    const members = survivorsByCluster.get(face.clusterId)
    if (members) members.push(face.id)
    else survivorsByCluster.set(face.clusterId, [face.id])
  }
  const deleteClusterIds: string[] = []
  const touchedClusterIds: string[] = []
  let emptyCurated = 0
  const sizeDeleted: Record<number, number> = {}
  for (const cluster of Object.values(data.faceClusters)) {
    if (!cluster) continue
    const members = survivorsByCluster.get(cluster.id) ?? []
    const curated = !AUTO_CLUSTER_NAME_RE.test(cluster.name) || cluster.anchored === true
    if (members.length === 0) {
      if (curated) { emptyCurated++; continue }
      deleteClusterIds.push(cluster.id)
      continue
    }
    if (!curated && members.length <= 2) {
      deleteClusterIds.push(cluster.id)
      sizeDeleted[members.length] = (sizeDeleted[members.length] ?? 0) + 1
      for (const faceId of members) deleteFaceIds.add(faceId)
      delete data.faceClusters[cluster.id]
      continue
    }
    const kept = new Set(members)
    if (cluster.faceIds.some(id => !kept.has(id))) {
      cluster.faceIds = members
      cluster.centroid = computeFaceCentroid(members.map(id => data.faces[id]!.descriptor))
      touchedClusterIds.push(cluster.id)
    }
  }
  for (const clusterId of deleteClusterIds) {
    for (const faceId of survivorsByCluster.get(clusterId) ?? []) deleteFaceIds.add(faceId)
    delete data.faceClusters[clusterId]
  }
  console.log(`[face-prune] cluster pass: ${clustersBefore} -> ${Object.keys(data.faceClusters).length} `
    + `(≤2-face auto clusters deleted by size: ${JSON.stringify(sizeDeleted)}, ${emptyCurated} empty curated clusters kept)`)

  if (dryRun) {
    closeDatabase()
    return
  }

  const backupPath = backupDatabase()
  console.log(`[face-prune] backup: ${backupPath}`)
  // Cluster members deleted in phase 2 are still in data.faces at this point;
  // persistFacesTx upserts whatever is present in memory, so every doomed
  // face must be gone from memory before the persist or it dangles.
  for (const faceId of deleteFaceIds) delete data.faces[faceId]
  persistFaces(deleteFaceIds, [...deleteClusterIds, ...touchedClusterIds], [])

  let thumbsDeleted = 0
  for (const faceId of deleteFaceIds) {
    try {
      fs.rmSync(getFaceThumbPath(faceId), { force: true })
      thumbsDeleted++
    } catch { /* a missing thumbnail must not fail the cleanup */ }
  }
  const liveFaceIds = new Set(Object.keys(data.faces))
  let orphanThumbs = 0
  for (const name of fs.readdirSync(FACES_DIR)) {
    if (!name.endsWith('.jpg') || liveFaceIds.has(name.slice(0, -'.jpg'.length))) continue
    try {
      fs.rmSync(path.join(FACES_DIR, name), { force: true })
      orphanThumbs++
    } catch { /* best effort */ }
  }

  console.log(`[face-prune] done: ${deleteFaceIds.size} faces and ${deleteClusterIds.length} clusters removed, `
    + `${thumbsDeleted} thumbnails deleted, ${orphanThumbs} orphans swept`)
  closeDatabase()
}

void main().catch(err => {
  console.error('[face-prune] failed:', err)
  process.exitCode = 1
})
