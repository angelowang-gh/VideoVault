import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary, deleteMemberIfPresent } from './helpers'

// Household members, driven through the switcher in the top bar: a member is
// created, protected with a PIN, and switched into through the PIN prompt.
// The profile cookie is what remembers the choice, so a reload lands on the
// same member — watch progress, ratings and favorites are per member.

const MEMBER = 'Ada'
const PIN = '2468'

const trigger = (page: Page) => page.getByTitle(/Current member/)
const menu = (page: Page) => page.getByRole('menu')

async function openSwitcher(page: Page) {
  await trigger(page).click()
  await expect(menu(page)).toBeVisible()
}

// The per-member controls sit in the row next to the member's own item.
const memberRow = (page: Page, name: string) =>
  page.getByRole('menuitem', { name }).locator('xpath=ancestor::div[contains(@class,"group")][1]')

async function switchInto(page: Page, name: string, pin: string) {
  if (!await menu(page).isVisible()) await openSwitcher(page)
  await page.getByRole('menuitem', { name }).click()
  await page.getByLabel('Profile PIN', { exact: true }).fill(pin)
  await page.getByRole('button', { name: 'Enter', exact: true }).click()
}

test('a member with a PIN is switched into through the prompt and remembered after a reload', async ({ page, request }) => {
  await waitForLibrary(request)
  // A failed earlier run leaves the member behind, and the name has to be free.
  await deleteMemberIfPresent(request, MEMBER)

  try {
    await page.goto('/')
    await openSwitcher(page)

    await page.getByRole('menuitem', { name: 'New member' }).click()
    await page.getByPlaceholder('Member name').fill(MEMBER)
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByText(`Member "${MEMBER}" created`)).toBeVisible()

    // Protect it. The row's controls only appear on hover.
    await memberRow(page, MEMBER).hover()
    await memberRow(page, MEMBER).getByRole('button', { name: 'Set PIN' }).click()
    await page.getByLabel('New profile PIN', { exact: true }).fill(PIN)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(`"${MEMBER}" is now PIN-protected`)).toBeVisible()

    // A wrong PIN is refused and stays on the prompt's own error.
    await switchInto(page, MEMBER, '0000')
    await expect(page.getByText('This profile is protected by a PIN')).toBeVisible()
    await expect(page.getByLabel('Profile PIN', { exact: true })).toHaveCount(0)

    // The right one switches: the page reloads on purpose, so every cached view
    // agrees with the new member's slice.
    await switchInto(page, MEMBER, PIN)
    await expect(trigger(page)).toContainText(MEMBER)

    // The choice is the cookie's, not the page's.
    await page.reload()
    await expect(trigger(page)).toContainText(MEMBER)
    const profiles = await page.evaluate(async () => (await fetch('/api/profiles')).json())
    const ada = profiles.data.profiles.find((profile: { name: string }) => profile.name === 'Ada')
    expect(profiles.data.current).toBe(ada.id)
  } finally {
    await deleteMemberIfPresent(request, MEMBER)
  }
})
