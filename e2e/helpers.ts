import { expect, test, type APIRequestContext } from '@playwright/test'

export interface SeededVideo {
  id: string
  name: string
}

// The suite's server is one process on the developer's machine. When another
// heavy job runs beside it — a build, the component suite — a request can be
// reset at the socket instead of answered. That says nothing about the route,
// so a connection-level failure is retried a few times before it is taken at
// face value. Calls that change something decide for themselves whether a
// repeat is safe.
const TRANSIENT_NETWORK_ERROR = /ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed/i

async function withNetworkRetry<T>(send: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await send()
    } catch (error) {
      lastError = error
      if (!TRANSIENT_NETWORK_ERROR.test(String((error as Error)?.message ?? error))) throw error
      await new Promise(resolve => { setTimeout(resolve, 500 * (attempt + 1)) })
    }
  }
  throw lastError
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
  const response = await withNetworkRetry(async () => {
    try {
      return await request.post('/api/videos/batch-delete', {
        data: { videoIds: [videoId] },
        headers: HOST_HEADERS,
      })
    } catch (error) {
      // The request may have been recycled before the answer was lost; a
      // repeat would then be refused for a file that is already gone.
      if ((await trashedVideoIds(request)).includes(videoId)) return null
      throw error
    }
  })
  if (response) {
    expect(response.ok(), `recycling the clip failed: ${response.status()} ${await response.text()}`).toBe(true)
  }
}

// Used by the trash specs' teardown: a run that failed on an assertion must not
// leave the clip sitting in the system recycle bin. Tolerates a restore that
// went through before its answer was lost, and keeps trying through a reset
// connection; a clip that is still listed after that is reported as an error.
export async function restoreVideoIfStillTrashed(request: APIRequestContext, videoId: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!(await trashedVideoIds(request)).includes(videoId)) return
    try {
      await request.post(`/api/trash/${videoId}/restore`, { headers: HOST_HEADERS })
      return
    } catch (error) {
      if (!TRANSIENT_NETWORK_ERROR.test(String((error as Error)?.message ?? error))) throw error
      await new Promise(resolve => { setTimeout(resolve, 500 * (attempt + 1)) })
    }
  }
  if ((await trashedVideoIds(request)).includes(videoId)) {
    throw new Error(`the clip ${videoId} is still in the recycle bin after four restore attempts`)
  }
}

// Restores every clip independently: one clip that refuses must not leave the
// others behind. The first failure is rethrown once all have been tried.
export async function restoreAllIfStillTrashed(request: APIRequestContext, videoIds: string[]): Promise<void> {
  const outcomes = await Promise.allSettled(videoIds.map(videoId => restoreVideoIfStillTrashed(request, videoId)))
  const failed = outcomes.find(outcome => outcome.status === 'rejected')
  if (failed && failed.status === 'rejected') throw failed.reason
}

// Runs what a spec owes its fixture after the body, without letting the
// cleanup's own failure hide why the body failed. On a loaded machine the
// teardown's request can be reset at the socket; reported on its own, that
// replaced the assertion the developer actually needed to see. The cleanup
// failure is kept as an annotation on the test instead.
export async function withCleanup<T>(body: () => Promise<T>, cleanup: () => Promise<unknown>): Promise<T> {
  let failure: { error: unknown } | null = null
  let value: T | undefined
  try {
    value = await body()
  } catch (error) {
    failure = { error }
  }
  try {
    await cleanup()
  } catch (cleanupError) {
    if (!failure) throw cleanupError
    const note = `teardown failed after the body did; the body's error is the one reported: ${(cleanupError as Error).message}`
    test.info().annotations.push({ type: 'cleanup-error', description: note })
    console.warn(`[e2e] ${note}`)
  }
  if (failure) throw failure.error
  return value as T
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

// The recycle bin's records, by video id. Read-only, so a reset connection
// is simply retried.
export async function trashedVideoIds(request: APIRequestContext): Promise<string[]> {
  const listed = await withNetworkRetry(() => request.get('/api/trash'))
  expect(listed.ok(), `listing the recycle bin failed: ${listed.status()}`).toBe(true)
  const items = ((await listed.json())?.data?.items ?? []) as Array<{ videoId: string }>
  return items.map(item => item.videoId)
}
