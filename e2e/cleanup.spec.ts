import { test, expect } from '@playwright/test'
import { waitForLibrary, setWatched } from './helpers'

// The watched cleanup view: a finished clip must show up under Cleanup with its
// size and a Recycle action, and the low-rated duplicate section must explain
// what it needs. The clip is un-watched again so later projects start clean.
test('cleanup lists watched videos and offers the duplicate review', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const sunrise = videos.find(video => video.name === 'e2e-sunrise.mp4')
  expect(sunrise, 'the seeded clip is missing').toBeTruthy()
  await setWatched(request, sunrise!.id, true)

  try {
    await page.goto('/')
    await page.getByRole('button', { name: 'Cleanup', exact: true }).click()

    await expect(page.getByRole('heading', { name: 'Watched, not deleted' })).toBeVisible()
    await expect(page.getByText(/1 video\(s\)/)).toBeVisible()
    await expect(page.getByRole('link', { name: 'e2e-sunrise.mp4' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Recycle' }).first()).toBeVisible()

    await expect(page.getByRole('heading', { name: 'Low-rated duplicates' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review in Duplicates' })).toBeVisible()
  } finally {
    await setWatched(request, sunrise!.id, false)
  }
})
