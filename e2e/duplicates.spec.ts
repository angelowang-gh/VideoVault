import { test, expect } from '@playwright/test'
import { waitForLibrary, restoreAllIfStillTrashed, trashedVideoIds, withCleanup } from './helpers'

// A confirmed duplicate group, resolved from the page: the keeper stays in the
// library and the other copy moves to the recycle bin, restorable like any
// other deletion. The fixture seeds two byte-identical clips for this; a
// confirmed group is the detector's own output (one size, one full hash).
test('a confirmed duplicate group can be resolved from the Duplicates page', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const ids = ['e2e-twin-a.mp4', 'e2e-twin-b.mp4'].map(name => videos.find(video => video.name === name)?.id)
  expect(ids.every(Boolean), 'the seeded twins are missing').toBe(true)
  // A failed earlier run may have left a copy in the recycle bin.
  await restoreAllIfStillTrashed(request, ids as string[])

  await withCleanup(async () => {
    await page.goto('/')
    await page.locator('main').getByRole('button', { name: 'Duplicates', exact: true }).click()

    await page.getByRole('button', { name: 'Scan for duplicates' }).click()
    await expect(page.getByText('Group 1 · 2 copies')).toBeVisible({ timeout: 60_000 })
    for (const name of ['e2e-twin-a.mp4', 'e2e-twin-b.mp4']) {
      await expect(page.getByText(name, { exact: true })).toBeVisible()
    }

    await page.getByRole('button', { name: 'Keep first, recycle the rest' }).click()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    // The resolve answers once the shell has moved the copy and the server has
    // verified it; under load that outlasts the default wait.
    await expect(page.getByText(/Kept 1, recycled 1 cop/)).toBeVisible({ timeout: 60_000 })
    // The page rescans once the resolve lands; with one copy left there is no group.
    await expect(page.getByText('No identical files found.')).toBeVisible({ timeout: 60_000 })

    // Exactly one of the two is in the bin, and it is a restorable record.
    const twinsInBin = (await trashedVideoIds(request)).filter(id => ids.includes(id))
    expect(twinsInBin).toHaveLength(1)
  }, () => restoreAllIfStillTrashed(request, ids as string[]))
})

// The scan is asked for before the page knows the library state: every status
// request is held back until the button has been clicked, so there is no
// generation to submit against at that moment. The click used to be dropped
// there — no scan, no message, the page idle for good — which is what the
// spec above runs into whenever a restore from an earlier run is still landing.
//
// The gate is a page.route(), and a request the service worker takes over
// never reaches one — whether it does depends on the engine and the moment
// (WebKit let the first status request through in two of three runs). The
// worker has nothing to do with the duplicate engine, so this spec runs
// without it.
test.describe('without the service worker', () => {
  test.use({ serviceWorkers: 'block' })

  test('a scan asked for before the library state is known still runs', async ({ page, request }) => {
    const videos = await waitForLibrary(request)
    const ids = ['e2e-twin-a.mp4', 'e2e-twin-b.mp4'].map(name => videos.find(video => video.name === name)?.id)
    expect(ids.every(Boolean), 'the seeded twins are missing').toBe(true)
    await restoreAllIfStillTrashed(request, ids as string[])

    let openGate!: () => void
    const gate = new Promise<void>(resolve => { openGate = resolve })
    let held = 0
    await page.route('**/api/video-duplicates/refresh', async route => {
      held += 1
      await gate
      await route.continue()
    })

    await page.goto('/')
    await page.locator('main').getByRole('button', { name: 'Duplicates', exact: true }).click()
    // The click has to land inside the window: a status request is out and held.
    await expect.poll(() => held).toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Scan for duplicates' }).click()
    await expect(page.getByRole('button', { name: 'Waiting for the library…' })).toBeVisible()

    openGate()
    await expect(page.getByText('Group 1 · 2 copies')).toBeVisible({ timeout: 60_000 })
  })
})
