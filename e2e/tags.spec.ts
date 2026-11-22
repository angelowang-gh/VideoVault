import { test, expect } from '@playwright/test'
import { waitForLibrary, setReleaseYear, deleteTagIfPresent } from './helpers'

// Rule-based tag suggestions end to end: a known release year must produce the
// decade suggestion, applying it must create the tag, and the Tags page must
// then show it. The preview is user-triggered, so this also covers the manager
// controls on the Tags tab.
test('a suggested tag can be applied and shows up on the Tags page', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const sunrise = videos.find(video => video.name === 'e2e-sunrise.mp4')
  expect(sunrise, 'the seeded clip is missing').toBeTruthy()
  // The suite runs once per project against the same server; start from the
  // state a first run would see so the suggestions are still pending.
  await deleteTagIfPresent(request, '1990s')
  await deleteTagIfPresent(request, 'Short')
  await setReleaseYear(request, sunrise!.id, 1994)

  await page.goto('/')
  await page.locator('main').getByRole('button', { name: 'Tags', exact: true }).click()
  await page.getByRole('button', { name: 'Suggest' }).click()

  const dialog = page.getByRole('dialog', { name: 'Suggested tags' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('1990s', { exact: true })).toBeVisible()

  await dialog.getByRole('button', { name: /^Apply/ }).click()
  await expect(page.getByText(/Applied \d+ tags? to \d+ videos?/)).toBeVisible()

  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('button', { name: 'Filter videos by tag 1990s' })).toBeVisible()
})
