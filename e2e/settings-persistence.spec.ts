import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary, removeCountryIfPresent } from './helpers'

// A deep link lands with a scroll of its own, one frame after the panel
// mounts. Acting before it has finished can hand the click to whatever
// scrolls under the pointer — which is exactly what WebKit did to "Add" — so
// wait until the container's position holds still for two frames.
async function settleLanding(page: Page, sectionId: string) {
  const scroller = page.locator(`#${sectionId}`).locator('xpath=ancestor::*[contains(@class,"overflow-y-auto")][1]')
  await expect.poll(async () => {
    const before = await scroller.evaluate(element => element.scrollTop)
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    return (await scroller.evaluate(element => element.scrollTop)) === before
  }, { message: 'the settings panel never stopped scrolling' }).toBe(true)
}

// A settings edit has to outlive the page: the classification lists feed
// dropdowns all over the UI and live in the database. Add an entry, reload,
// and it is still there; remove it and the server agrees.
test('a classification list edited in Settings is still edited after a reload', async ({ page, request }) => {
  await waitForLibrary(request)
  await removeCountryIfPresent(request, 'Testland')

  try {
    await page.goto('/?settings=countries')
    const section = page.locator('#settings-countries')
    await expect(section).toBeVisible()
    await settleLanding(page, 'settings-countries')
    await section.getByPlaceholder('Add new countries item').fill('Testland')
    await section.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(section.getByText('Testland', { exact: true })).toBeVisible()

    // The reload lands on the same section again: the link in the address bar
    // is the one the panel wrote.
    await page.reload()
    await expect(page.locator('#settings-countries').getByText('Testland', { exact: true })).toBeVisible()
    const listed = await request.get('/api/countries')
    expect((await listed.json()).data).toContain('Testland')

    await settleLanding(page, 'settings-countries')
    await page.getByRole('button', { name: 'Remove Testland' }).click()
    await expect(page.getByText('Testland', { exact: true })).toHaveCount(0)
    const after = await request.get('/api/countries')
    expect((await after.json()).data).not.toContain('Testland')
  } finally {
    await removeCountryIfPresent(request, 'Testland')
  }
})
