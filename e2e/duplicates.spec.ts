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
