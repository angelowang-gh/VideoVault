import { closeDatabase, loadData, persistFaces } from '../core/data'
import { reclusterFaceClusters } from '../core/face-recluster'

// One-off whole-library face re-cluster, e.g.:
//   npx tsx server/scripts/recluster-faces.ts 0.42
// Runs against the local database directly, so the dev/prod server must be
// stopped first: the server keeps its own in-memory copy of the data and a
// concurrent persist from here would be overwritten.
async function main(): Promise<void> {
  const raw = process.argv[2]
  const threshold = raw && Number.isFinite(Number(raw)) ? Number(raw) : undefined
  const data = loadData(true)
  const before = Object.keys(data.faceClusters).length
  const result = await reclusterFaceClusters(data, { threshold })
  persistFaces(result.touchedFaceIds, result.touchedClusterIds, [])
  const after = Object.keys(data.faceClusters).length
  console.log(`[recluster] merged ${result.mergedCount} clusters, ${before} -> ${after} persons`)
  closeDatabase()
}

void main().catch(err => {
  console.error('[recluster] failed:', err)
  process.exitCode = 1
})
