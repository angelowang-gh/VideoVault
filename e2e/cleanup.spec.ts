import { test, expect } from '@playwright/test'
import { waitForLibrary, setWatched, restoreVideoIfStillTrashed, trashedVideoIds, withCleanup } from './helpers'

// The watched cleanup view: a finished clip must show up under Cleanup with its
// size and a Recycle action, and the low-rated duplicate section must explain
// what it needs. The clip is un-watched again so later projects start clean.
test('cleanup lists watched videos and offers the duplicate review', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const sunrise = videos.find(video => video.name === 'e2e-sunrise.mp4')
  expect(sunrise, 'the seeded clip is missing').toBeTruthy()
  await setWatched(request, sunrise!.id, true)

  await withCleanup(async () => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Cleanup', exact: true }).click()

    await expect(page.getByRole('heading', { name: 'Watched, not deleted' })).toBeVisible()
    await expect(page.getByText(/1 video\(s\)/)).toBeVisible()
    await expect(page.getByRole('link', { name: 'e2e-sunrise.mp4' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Recycle' }).first()).toBeVisible()

    await expect(page.getByRole('heading', { name: 'Low-rated duplicates' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review in Duplicates' })).toBeVisible()
  }, () => setWatched(request, sunrise!.id, false))
})

// The actions themselves. "Review in Duplicates" hands over to that page, and
// "Recycle" confirms, then moves the clip to the recycle bin as a restorable
// record. e2e-cleanup.mp4 exists for this round trip alone, so a failure here
// never takes a clip away from the library or player specs; it is restored
// either way.
test('cleanup hands over to Duplicates and recycles a watched clip to the bin', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const clip = videos.find(video => video.name === 'e2e-cleanup.mp4')
  expect(clip, 'the seeded clip is missing').toBeTruthy()
  await restoreVideoIfStillTrashed(request, clip!.id)
  await setWatched(request, clip!.id, true)

  await withCleanup(async () => {
    await page.goto('/')
    await page.locator('main').getByRole('button', { name: 'Cleanup', exact: true }).click()

    await page.getByRole('button', { name: 'Review in Duplicates' }).click()
    await expect(page.getByRole('heading', { name: 'Duplicates', exact: true })).toBeVisible()
    await page.locator('main').getByRole('button', { name: 'Cleanup', exact: true }).click()

    const row = page.getByRole('link', { name: 'e2e-cleanup.mp4' }).first()
      .locator('xpath=ancestor::div[.//button[normalize-space()="Recycle"]][1]')
    await row.getByRole('button', { name: 'Recycle', exact: true }).click()
    await expect(page.getByText('Recycle "e2e-cleanup.mp4"?')).toBeVisible()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    // The round trip through the system recycle bin is the slow part (the shell
    // does the move), so the outcome gets the same room the trash spec gives it.
    await expect(page.getByText('Recycled "e2e-cleanup.mp4" — restorable from the recycle bin')).toBeVisible({ timeout: 60_000 })
    await expect(page.getByRole('link', { name: 'e2e-cleanup.mp4' })).toHaveCount(0)
    expect(await trashedVideoIds(request)).toContain(clip!.id)
  }, async () => {
    // Both halves must run whatever the other one did: a clip left watched
    // would change what the listing test counts on the next run.
    try {
      await restoreVideoIfStillTrashed(request, clip!.id)
    } finally {
      await setWatched(request, clip!.id, false)
    }
  })
})
