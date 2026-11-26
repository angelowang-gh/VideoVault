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

  // Saving is allowed on every engine (the button's label carries the caveat
  // where the copy may not decode); this test proves the worker path itself.
  await page.getByRole('button', { name: /^Save an offline copy/ }).click()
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
    //
    // This is the one place WebKit genuinely differs: the worker itself answers
    // ranges correctly there (the 206 above), but a WebKit media element does
    // not route its fetches through the service worker, so the same URL fails
    // with MEDIA_ERR_SRC_NOT_SUPPORTED. Reproduced deterministically in
    // Playwright's WebKit, which is why the save control warns off Chromium
    // (see src/lib/offline.ts and the second test below).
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

// The other half of "honest about offline": a browser that cannot decode a
// saved copy must say so up front (and still let the user save if they want a
// copy anyway — a copy is still a copy), rather than failing silently at
// playback time.
test('a browser that cannot decode a saved copy warns before saving one', async ({ page, request, browserName }) => {
  await waitForLibrary(request)
  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page.locator('video')).toBeVisible()

  const save = page.getByRole('button', { name: /Save an offline copy/ })
  if (browserName === 'chromium') {
    await expect(save).toBeEnabled()
    await expect(save).not.toHaveAttribute('title', /may not play offline/)
  } else {
    await expect(save).toBeEnabled()
    await expect(save).toHaveAttribute('aria-label', 'Save an offline copy (may not play offline in this browser)')
    await expect(save).toHaveAttribute('title', /may not play offline/)
  }
})
