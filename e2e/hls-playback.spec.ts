import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary } from './helpers'

// The HLS/ABR surface the library spec never reaches: the quality menu must
// drive a real hls.js ladder (Auto adaptation plus a pinned tier), the audio
// menu must restart the ladder on the chosen stream, and a failure must degrade
// to native playback or the decode-failure panel instead of a black player.
//
// hls.js needs Media Source Extensions with H.264/AAC support, which the
// Playwright WebKit build does not combine with these fixtures; the same flows
// are asserted on Chromium and skipped elsewhere instead of turning into a
// WebKit-only red.
test.describe('HLS playback', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'hls.js + MSE is exercised on Chromium')

  const qualityButton = (page: Page) =>
    page.locator('button[title="Playback quality: original file or live-transcode tier"]')

  async function openPlayer(page: Page, name: string) {
    await page.goto('/')
    await page.getByRole('link', { name }).click()
    await expect(page).toHaveURL(/\/video\/[^/]+$/)
    await expect(page.locator('video')).toBeVisible()
  }

  // A headless browser may refuse the player's own autoplay, which would make
  // "it switched / it recovered" meaningless. Muting is always allowed, so play
  // explicitly and then prove the stream really advances.
  async function expectPlaybackToAdvance(page: Page) {
    await page.locator('video').evaluate(async element => {
      element.muted = true
      try { await element.play() } catch { /* reported by the poll below */ }
    })
    await expect
      .poll(() => page.locator('video').evaluate(element => element.currentTime), {
        timeout: 60_000,
        message: 'the HLS stream never advanced',
      })
      .toBeGreaterThan(1)
  }

  test('Auto follows the ABR ladder and names the tier it is playing', async ({ page, request }) => {
    await waitForLibrary(request)
    await openPlayer(page, 'e2e-sunrise.mp4')

    await qualityButton(page).click()
    await page.getByRole('button', { name: /^Auto/ }).click()

    // The menu advertises the heights the master actually published: a 320x240
    // source trims the ladder to one 240p rung, never a cosmetic 1080p.
    await expect(qualityButton(page)).toHaveText(/^Auto · 240p/)

    await expectPlaybackToAdvance(page)
  })

  test('a manual tier pins a published rung without reloading the stream', async ({ page, request }) => {
    await waitForLibrary(request)
    await openPlayer(page, 'e2e-sunrise.mp4')

    // Tiers are known only after a master has been parsed, so Auto comes first;
    // that is also the real flow (watching, then locking a quality).
    await qualityButton(page).click()
    await page.getByRole('button', { name: /^Auto/ }).click()
    await expect(qualityButton(page)).toHaveText(/^Auto · 240p/)

    await qualityButton(page).click()
    const impossibleRungs = await page.getByRole('button', { name: /^(1080|720|480)p/ }).count()
    expect(impossibleRungs, 'tiers the source cannot produce must not be offered').toBe(0)
    await page.getByRole('button', { name: /^240p/ }).click()

    await expect(qualityButton(page)).toHaveText(/^240p/)
    await expectPlaybackToAdvance(page)
  })

  test('switching audio restarts the ladder on the chosen track', async ({ page, request }) => {
    await waitForLibrary(request)
    await openPlayer(page, 'e2e-bilingual.mp4')

    const audioButton = page.locator('button[title="Audio track"]')
    // Track discovery is an async ffprobe behind /tracks; the menu renders once
    // it lands.
    await expect(audioButton).toHaveText(/en/, { timeout: 30_000 })
    await audioButton.click()
    await page.getByRole('button', { name: /^Japanese/ }).click()

    await expect(audioButton).toHaveText(/ja/)
    await expectPlaybackToAdvance(page)
  })

  test('a failing HLS manifest falls back to native playback', async ({ page, request }) => {
    await waitForLibrary(request)
    await page.route('**/hls/**', route => route.abort())
    await openPlayer(page, 'e2e-sunrise.mp4')
    await expectPlaybackToAdvance(page)

    await qualityButton(page).click()
    await page.getByRole('button', { name: /^Auto/ }).click()

    // The failed ladder must not leave a black player: the quality control
    // returns to "Source" and the original file keeps playing.
    await expect(qualityButton(page)).toHaveText('', { timeout: 30_000 })
    await expectPlaybackToAdvance(page)
  })

  test('an unreachable stream shows the fallback panel and recovers through a transcode', async ({ page, request }) => {
    await waitForLibrary(request)
    await page.route('**/video-stream/**', route => route.abort())
    await openPlayer(page, 'e2e-harbor.mp4')

    await expect(
      page.getByRole('heading', { name: "This browser can't decode this file" }),
    ).toBeVisible({ timeout: 30_000 })

    // Degrading is only useful if the panel's transcode path works once the
    // network is back.
    await page.unroute('**/video-stream/**')
    await page.getByRole('button', { name: 'Transcode & play' }).click()
    await expectPlaybackToAdvance(page)
  })
})
