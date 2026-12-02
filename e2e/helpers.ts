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

// The cleanup view lists finished videos; marking one through the public API
// keeps the spec independent of how playback marks a clip at 95%.
export async function setWatched(request: APIRequestContext, videoId: string, watched: boolean): Promise<void> {
  const response = await request.put(`/api/videos/${videoId}/watched`, {
    data: { watched },
    headers: { 'X-VideoVault-Client': '1' },
  })
  expect(response.ok(), `setting the watched flag failed: ${response.status()} ${await response.text()}`).toBe(true)
}

// Recycling through the public route is what the library's delete action calls, so
// the trash spec stays independent of the grid's multi-select mechanics while
// still writing a real restore record and a real recycle-bin entry.
export async function recycleVideo(request: APIRequestContext, videoId: string): Promise<void> {
  const response = await request.post('/api/videos/batch-delete', {
    data: { videoIds: [videoId] },
    headers: { 'X-VideoVault-Client': '1' },
  })
  expect(response.ok(), `recycling the clip failed: ${response.status()} ${await response.text()}`).toBe(true)
}

// Used by the trash spec's teardown: a run that failed on an assertion must not
// leave the clip sitting in the system recycle bin.
export async function restoreVideoIfStillTrashed(request: APIRequestContext, videoId: string): Promise<void> {
  const listed = await request.get('/api/trash')
  const items = ((await listed.json())?.data?.items ?? []) as Array<{ videoId: string }>
  if (!items.some(item => item.videoId === videoId)) return
  await request.post(`/api/trash/${videoId}/restore`, { headers: { 'X-VideoVault-Client': '1' } })
}

// Projects share one server, so the Chromium pass would consume the tag before
// WebKit runs and the dialog would legitimately say "nothing to suggest". Remove
// the tags this suite creates first; deleting a tag requires the impact token.
export async function deleteTagIfPresent(request: APIRequestContext, name: string): Promise<void> {
  const listed = await request.get('/api/tags')
  expect(listed.ok(), `listing tags failed: ${listed.status()}`).toBe(true)
  const tags = (await listed.json())?.data as Array<{ id: string; name: string }> | undefined
  const tag = tags?.find(entry => entry.name === name)
  if (!tag) return

  const impact = await request.get(`/api/tags/${tag.id}/impact`)
  expect(impact.ok(), `reading the tag impact failed: ${impact.status()}`).toBe(true)
  const previewToken = (await impact.json())?.data?.previewToken
  const removed = await request.delete(`/api/tags/${tag.id}`, {
    data: { previewToken },
    headers: { 'X-VideoVault-Client': '1' },
  })
  expect(removed.ok(), `deleting the tag failed: ${removed.status()} ${await removed.text()}`).toBe(true)
}

// Every write the specs make goes to the loopback host; this header is what
// makes the server treat it as a same-origin write rather than a LAN visitor's.
export const HOST_HEADERS = { 'X-VideoVault-Client': '1' }

// Members and classification entries outlive a failed run on the shared
// server, so each spec removes what it created, or would have created.
export async function deleteMemberIfPresent(request: APIRequestContext, name: string): Promise<void> {
  const listed = await request.get('/api/profiles')
  expect(listed.ok(), `listing members failed: ${listed.status()}`).toBe(true)
  const profiles = (await listed.json())?.data?.profiles as Array<{ id: string; name: string }> | undefined
  const member = profiles?.find(profile => profile.name === name)
  if (!member) return
  const removed = await request.delete(`/api/profiles/${member.id}`, { data: {}, headers: HOST_HEADERS })
  expect(removed.ok(), `deleting the member failed: ${removed.status()} ${await removed.text()}`).toBe(true)
}

export async function removeCountryIfPresent(request: APIRequestContext, name: string): Promise<void> {
  const listed = await request.get('/api/countries')
  expect(listed.ok(), `listing countries failed: ${listed.status()}`).toBe(true)
  const countries = (await listed.json())?.data as string[] | undefined
  if (!countries?.includes(name)) return
  const saved = await request.put('/api/countries', {
    data: { countries: countries.filter(country => country !== name) },
    headers: HOST_HEADERS,
  })
  expect(saved.ok(), `removing the country failed: ${saved.status()} ${await saved.text()}`).toBe(true)
}

// The recycle bin's records, by video id.
export async function trashedVideoIds(request: APIRequestContext): Promise<string[]> {
  const listed = await request.get('/api/trash')
  expect(listed.ok(), `listing the recycle bin failed: ${listed.status()}`).toBe(true)
  const items = ((await listed.json())?.data?.items ?? []) as Array<{ videoId: string }>
  return items.map(item => item.videoId)
}
