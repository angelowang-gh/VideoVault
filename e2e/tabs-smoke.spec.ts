import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary, setWatched } from './helpers'

// The three biggest tab pages had no browser-level verification at all: thick
// component and server tests, but nobody had ever opened them in a real page.
// Each case here takes one user-visible path through its tab and asserts the
// page still works after the in-place store rewrite the rest of the suite does.

async function openTab(page: Page, name: string) {
  await page.locator('main').getByRole('button', { name, exact: true }).click()
}

test('the People tab renders and opens the merge-review entry points', async ({ page, request }) => {
  await waitForLibrary(request)
  await page.goto('/')
  await openTab(page, 'People')

  // No model is downloaded in this suite, so there can be no clusters to
  // rename; the page must still say so and keep its review tools reachable.
  await expect(page.getByText('No faces detected yet')).toBeVisible()
  await page.getByRole('button', { name: 'Merge Suggestions' }).click()
  const review = page.getByRole('region', { name: 'People merge suggestions' })
  await expect(review).toBeVisible()
  await expect(review.getByRole('button', { name: 'Scan for merge suggestions' })).toBeVisible()

  await page.getByRole('button', { name: 'Merge history' }).click()
  await expect(page.getByRole('region', { name: 'Merge history' })).toBeVisible()
})

test('the Collections tab creates a list, shows an added clip and deletes it', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const clip = videos[0]
  // A unique name keeps a failed earlier run from being mistaken for this one.
  const name = `E2E Smoke ${Date.now()}`

  await page.goto('/')
  await openTab(page, 'Collections')
  await page.getByRole('button', { name: 'New Collection' }).click()
  await page.getByPlaceholder('Collection name').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  // The sidebar also lists collections, so scope every lookup to the tab.
  const main = page.locator('main')
  const card = main.getByText(name, { exact: true })
  await expect(card).toBeVisible()

  const listing = await request.get('/api/collections')
  expect(listing.ok()).toBeTruthy()
  const collection = (await listing.json()).data.find((entry: { name: string }) => entry.name === name)
  expect(collection, 'the created collection is not on the server').toBeTruthy()
  const add = await request.post(`/api/collections/${collection.id}/videos`, { data: { videoIds: [clip.id] } })
  expect(add.ok(), await add.text()).toBeTruthy()

  await page.reload()
  await openTab(page, 'Collections')
  await expect(main.getByText(name, { exact: true })).toBeVisible()
  await expect(main.getByText('1 video(s)')).toBeVisible()
  await page.getByTitle('Expand collection').click()
  await expect(main.getByText(clip.name, { exact: true }).first()).toBeVisible()

  // Delete through the page, not the API: this is the path a user takes.
  try {
    await main.getByText(name, { exact: true }).hover()
    await page.getByTitle('Delete collection').click()
    await expect(page.getByText(new RegExp(`Delete the collection "${name}"`))).toBeVisible()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(main.getByText(name, { exact: true })).toHaveCount(0)
  } finally {
    // A failed assertion must not leave the seeded library polluted.
    const after = await request.get('/api/collections')
    const leftover = (await after.json()).data.find((entry: { name: string }) => entry.name === name)
    if (leftover) {
      const impact = await request.get(`/api/collections/${leftover.id}/impact`)
      const token = (await impact.json()).data.previewToken
      await request.delete(`/api/collections/${leftover.id}`, { data: { previewToken: token } })
    }
  }
})

test('the History tab records a watched clip and clears the list', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const clip = videos[0]
  await setWatched(request, clip.id, true)

  try {
    await page.goto('/')
    await openTab(page, 'History')
    await expect(page.getByRole('heading', { name: 'Play History' })).toBeVisible()
    await expect(page.getByText(clip.name, { exact: true }).first()).toBeVisible()

    await page.getByRole('button', { name: 'Clear history' }).click()
    await expect(page.getByText(/Clear all \d+ history entries/)).toBeVisible()
    await page.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(page.getByText('No play history yet')).toBeVisible()
  } finally {
    await setWatched(request, clip.id, false)
  }
})
