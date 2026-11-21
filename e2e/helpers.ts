import { expect, type APIRequestContext } from '@playwright/test'

export interface SeededVideo {
  id: string
  name: string
}

// scripts/e2e-server.mjs starts listening before its scan finishes, and
// Playwright treats any 200 on the base URL as "web server ready" — so the
// clip the specs expect may still be missing at the first page load. Waiting on
// the API here keeps every spec independent of that startup window.
export async function waitForLibrary(request: APIRequestContext, minimum = 2): Promise<SeededVideo[]> {
  let videos: SeededVideo[] = []
  await expect
    .poll(async () => {
      const response = await request.get('/api/videos?limit=50')
      if (!response.ok()) return 0
      const body = await response.json()
      const rows = body?.data?.videos
      if (!Array.isArray(rows)) return 0
      videos = rows.map((video: { id: string; name: string }) => ({ id: video.id, name: video.name }))
      return videos.length
    }, { timeout: 60_000, message: 'the seeded library never appeared' })
    .toBeGreaterThanOrEqual(minimum)
  return videos
}

// Metadata is written through the same endpoint the tag dialog uses, so the
// suggestion rules see exactly what a user's edit would have produced.
export async function setReleaseYear(request: APIRequestContext, videoId: string, year: number): Promise<void> {
  const response = await request.put(`/api/videos/${videoId}/meta`, {
    data: { year },
    headers: { 'X-VideoVault-Client': '1' },
  })
  expect(response.ok(), `setting the release year failed: ${response.status()} ${await response.text()}`).toBe(true)
}
