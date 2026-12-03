import { test, expect } from '@playwright/test'
import { waitForLibrary, recycleVideo, restoreVideoIfStillTrashed, trashedVideoIds, withCleanup } from './helpers'

// The recycle-bin round trip, end to end through the UI. Nothing else covered it:
// the component suite mocks the API, and the unit case runs on whatever token the
// developer happens to have. On Windows the restore used to fail for every
// recycled file — the script moved the `$R` copy out of `C:\$Recycle.Bin`, which a
// standard account may not do, then reported the swallowed error as "not in the
// recycle bin". A permission path tied to the OS belongs in the browser suite,
// where it runs on both engines.
//
// The clip is one the other specs never touch, and the cleanup puts it back even
// if an assertion fails mid-way, so a red run does not leave recycled files
// behind in the real bin. The cleanup cannot hide the assertion either: see
// withCleanup.
test('a recycled clip is listed in Trash and restores back into the library', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const trashed = videos.find(video => video.name === 'e2e-trash.mp4')
  expect(trashed, 'the seeded trash clip is missing').toBeTruthy()

  await recycleVideo(request, trashed!.id)
  await withCleanup(async () => {
    // The record is written after the shell has moved the file; on a machine
    // under load that takes longer than the default poll window.
    await expect
      .poll(async () => (await trashedVideoIds(request)).includes(trashed!.id),
        { timeout: 60_000, message: 'the delete left no restore record' })
      .toBe(true)

    await page.goto('/')
    // The tab only exists while something is restorable, so seeing it is itself
    // the assertion that the deletion was recorded.
    await page.getByRole('button', { name: 'Trash', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(page.getByText(/Restored "e2e-trash\.mp4" to its original location/)).toBeVisible({ timeout: 60_000 })

    // The record is consumed, the file is back at its original path, and the
    // library lists the clip again under its old id.
    await expect(page.getByRole('link', { name: 'e2e-trash.mp4' })).toBeVisible({ timeout: 60_000 })
    await expect(page.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0)
  }, () => restoreVideoIfStillTrashed(request, trashed!.id))
})
