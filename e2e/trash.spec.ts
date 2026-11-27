import { test, expect } from '@playwright/test'
import { waitForLibrary, recycleVideo, restoreVideoIfStillTrashed } from './helpers'

// The recycle-bin round trip, end to end through the UI. Nothing else covered it:
// the component suite mocks the API, and the unit case runs on whatever token the
// developer happens to have. On Windows the restore used to fail for every
// recycled file — the script moved the `$R` copy out of `C:\$Recycle.Bin`, which a
// standard account may not do, then reported the swallowed error as "not in the
// recycle bin". A permission path tied to the OS belongs in the browser suite,
// where it runs on both engines.
//
// The clip is one the other specs never touch, and the teardown puts it back even
// if an assertion fails mid-way, so a red run does not leave recycled files
// behind in the real bin.
test('a recycled clip is listed in Trash and restores back into the library', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const trashed = videos.find(video => video.name === 'e2e-trash.mp4')
  expect(trashed, 'the seeded trash clip is missing').toBeTruthy()

  await recycleVideo(request, trashed!.id)
  await expect
    .poll(async () => {
      const response = await request.get('/api/trash')
      const items = (await response.json())?.data?.items as Array<{ videoId: string }> | undefined
      return Array.isArray(items) && items.some(item => item.videoId === trashed!.id)
    }, { timeout: 30_000, message: 'the delete left no restore record' })
    .toBe(true)

  try {
    await page.goto('/')
    // The tab only exists while something is restorable, so seeing it is itself
    // the assertion that the deletion was recorded.
    await page.getByRole('button', { name: 'Trash', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Restore', exact: true }).click()
    await expect(page.getByText(/Restored "e2e-trash\.mp4" to its original location/)).toBeVisible()

    // The record is consumed, the file is back at its original path, and the
    // library lists the clip again under its old id.
    await expect(page.getByRole('link', { name: 'e2e-trash.mp4' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Trash', exact: true })).toHaveCount(0)
  } finally {
    await restoreVideoIfStillTrashed(request, trashed!.id)
  }
})
