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

// The rest of the lifecycle, on the Tags page itself: create, rename, delete.
// A tag's card is the filter button; its edit and delete actions sit inside it
// and only surface on hover.
test('a tag can be created, renamed and deleted from the Tags page', async ({ page, request }) => {
  await waitForLibrary(request)
  const [created, renamed] = ['E2E Tag', 'E2E Tag Renamed']
  for (const name of [created, renamed]) await deleteTagIfPresent(request, name)

  try {
    await page.goto('/')
    await page.locator('main').getByRole('button', { name: 'Tags', exact: true }).click()

    await page.getByRole('button', { name: 'New Tag' }).click()
    await page.getByPlaceholder('Tag name').fill(created)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    const card = page.getByRole('button', { name: `Filter videos by tag ${created}`, exact: true })
    await expect(card).toBeVisible()

    // Renaming is inline: the card gives way to an input followed by Save.
    await card.hover()
    await card.getByTitle('Edit tag').click()
    await page.getByRole('button', { name: 'Save', exact: true }).locator('xpath=preceding-sibling::input[1]').fill(renamed)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const renamedCard = page.getByRole('button', { name: `Filter videos by tag ${renamed}`, exact: true })
    await expect(renamedCard).toBeVisible()
    await expect(page.getByRole('button', { name: `Filter videos by tag ${created}`, exact: true })).toHaveCount(0)

    // Deleting explains itself first, because it untags every video.
    await renamedCard.hover()
    await renamedCard.getByTitle('Delete tag').click()
    await expect(page.getByText(`Delete the tag "${renamed}"?`)).toBeVisible()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page.getByText(`Tag "${renamed}" removed from 0 videos`)).toBeVisible()
    await expect(renamedCard).toHaveCount(0)
  } finally {
    for (const name of [created, renamed]) await deleteTagIfPresent(request, name)
  }
})
