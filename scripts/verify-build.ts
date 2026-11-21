// Standalone check for a packaged install: `node --import tsx scripts/verify-build.ts [dir]`
// Exits non-zero with the same message the server prints when dist/ does not
// match build-info.json.
import { verifyBuildFingerprint, describeBuild } from '../server/core/build-info'

const root = process.argv[2] ?? process.cwd()
const result = verifyBuildFingerprint(root)
if (!result.ok) {
  console.error(`[verify-build] ${result.reason}`)
  process.exit(1)
}
console.log(`[verify-build] dist matches build-info.json (${describeBuild(root) ?? 'unpackaged build'})`)
