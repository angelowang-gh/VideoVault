import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// The other half of the offline story: after the chunks are saved, the service
// worker must answer the playback URL with a ranged 206 from the cache while the
// network is actually down. The save-only spec stops at the button state.
test('a saved copy streams from the service worker while offline', async ({ page, request, browserName }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page).toHaveURL(/\/video\/([^/]+)$/)
  const videoId = page.url().match(/\/video\/([^/]+)$/)![1]
  await expect(page.locator('video')).toBeVisible()

  await page.getByRole('button', { name: 'Save an offline copy' }).click()
  await expect(page.getByRole('button', { name: 'Offline copy saved' })).toBeVisible({ timeout: 60_000 })

  // The first visit registers the worker but may not control the page yet.
  await page.evaluate(async () => { await navigator.serviceWorker.ready })
  if (!await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) {
    await page.reload()
    await expect(page.locator('video')).toBeVisible()
  }

  await page.context().setOffline(true)
  try {
    const replay = await page.evaluate(async (id) => {
      const response = await fetch(`/offline-stream/${id}`, { headers: { Range: 'bytes=0-1023' } })
      return {
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        bytes: (await response.arrayBuffer()).byteLength,
      }
    }, videoId)
    expect(replay.status).toBe(206)
    expect(replay.contentType).toContain('video/')
    expect(replay.bytes).toBe(1024)

    // Presence of a 206 is not playback: point the element at the offline
    // stream and let it decode for real. Advancing time plus a decoded frame
    // size proves the worker served a seekable stream the demuxer accepted.
    // WebKit routes media-element fetches around the service worker, so the
    // in-page decode loop only applies to Chromium — the 206 above already
    // proves the worker itself answers ranges on both engines.
    if (browserName === 'chromium') {
      const playback = await page.evaluate(async (id) => {
        const el = document.querySelector('video') as HTMLVideoElement
        el.pause()
        el.muted = true
        el.src = `/offline-stream/${id}`
        el.load()
        await el.play()
        await new Promise(resolve => setTimeout(resolve, 3000))
        return {
          currentTime: el.currentTime,
          videoWidth: el.videoWidth,
          error: el.error ? el.error.code : null,
        }
      }, videoId)
      expect(playback.error).toBeNull()
      expect(playback.videoWidth).toBeGreaterThan(0)
      expect(playback.currentTime).toBeGreaterThan(1)
    }
  } finally {
    await page.context().setOffline(false)
  }
})
