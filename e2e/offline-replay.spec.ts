import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// The other half of the offline story: after the chunks are saved, the service
// worker must answer the playback URL with a ranged 206 from the cache while the
// network is actually down. The save-only spec stops at the button state.
//
// It runs on Chromium only, because that is the one engine where the save
// control exists (see the next test). The evidence that made it so is recorded
// in src/lib/offline.ts: Playwright's WebKit answers the same URL with a
// correct 206 from the worker, while its media element does not route its
// fetches through the worker and fails to decode — reproduced deterministically
// while the save control was still offered there.
test('a saved copy streams from the service worker while offline', async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'in-app offline copies are offered on Chromium only')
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
  } finally {
    await page.context().setOffline(false)
  }
})

// The other half of "honest about offline": an engine that is not known to
// play a saved copy is not offered one under an "offline" name at all — no
// caveat in the label, no "offline copy saved" afterwards. Its player has
// exactly one download control, "Download to device", which is a plain file
// for the device; Settings keeps the two apart and says which one this
// browser offers.
test('the download control follows what the engine is known to play offline', async ({ page, request, browserName }) => {
  await waitForLibrary(request)
  await page.goto('/')
  await page.getByRole('link', { name: 'e2e-sunrise.mp4' }).click()
  await expect(page.locator('video')).toBeVisible()

  // Every engine can take the file. The control is named for what it does
  // and its tooltip makes no promise about playing offline.
  const download = page.getByRole('link', { name: 'Download to device' })
  await expect(download).toHaveAttribute('download', 'e2e-sunrise.mp4')
  await expect(download).not.toHaveAttribute('title', /offline/i)
  await expect(download).toHaveAttribute('href', /\/video-stream\/[^/]+$/)

  if (browserName === 'chromium') {
    await expect(page.getByRole('button', { name: 'Save an offline copy' })).toBeVisible()
  } else {
    // No control on the player carries the word "offline".
    await expect(page.getByRole('button', { name: /offline/i })).toHaveCount(0)
    await expect(page.getByRole('link', { name: /offline/i })).toHaveCount(0)

    // And the one control there is really downloads the file.
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      download.click(),
    ])
    expect(file.suggestedFilename()).toBe('e2e-sunrise.mp4')
  }

  // Settings: two blocks, and the truth about which one this browser offers.
  await page.goto('/?settings=offline')
  await expect(page.getByRole('heading', { name: 'In-app offline copies (Chromium)' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Downloaded to device' })).toBeVisible()
  const unsupported = page.getByTestId('offline-playback-unsupported')
  if (browserName === 'chromium') {
    await expect(unsupported).toHaveCount(0)
  } else {
    await expect(unsupported).toContainText('In-app offline copies are not offered in this browser')
    await expect(unsupported).toContainText('Use "Download to device" in the player instead')
    // The download started above is the first note under the second block.
    const again = page.getByRole('link', { name: 'Download e2e-sunrise.mp4 again' })
    await expect(again).toBeVisible()
    await expect(again).toHaveAttribute('download', 'e2e-sunrise.mp4')
  }
})
