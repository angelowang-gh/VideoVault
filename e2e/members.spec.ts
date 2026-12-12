import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary, deleteMemberIfPresent } from './helpers'

// Household members, driven through the switcher in the top bar: a member is
// created, protected with a PIN, and switched into through the PIN prompt.
// The switch re-reads the page in place; the profile cookie is what remembers
// the choice, so a later reload lands on the same member — watch progress,
// ratings and favorites are per member.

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
    // A list view is a URL filter: it has to come through the switch untouched.
    await page.goto('/?view=list')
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

    // A wrong PIN is refused where it was typed: the prompt stays open with
    // an inline error, so the next attempt needs no reopening and no toast.
    await switchInto(page, MEMBER, '0000')
    await expect(page.getByText('Incorrect PIN')).toBeVisible()
    await expect(page.getByLabel('Profile PIN', { exact: true })).toBeVisible()
    await expect(page.getByText('This profile is protected by a PIN')).toHaveCount(0)

    // The right one switches in place: the store re-reads the rows for the new
    // member and nothing of the page is thrown away. The marker lives on the
    // window, so a reload would take it — the filter is read back from the URL.
    await page.evaluate(() => { (window as unknown as { beforeSwitch: boolean }).beforeSwitch = true })
    const reread = page.waitForResponse(r => r.url().includes('/api/videos') && r.request().method() === 'GET')
    await page.getByLabel('Profile PIN', { exact: true }).fill(PIN)
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    await reread
    await expect(trigger(page)).toContainText(MEMBER)
    expect(await page.evaluate(() => (window as unknown as { beforeSwitch?: boolean }).beforeSwitch)).toBe(true)
    expect(new URL(page.url()).searchParams.get('view')).toBe('list')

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

test.describe('the freshly-protected member race', () => {
  // The switcher's list fetch must be interceptable: the production build's
  // service worker swallows page.route() (the duplicates suite hit the same
  // wall).
  test.use({ serviceWorkers: 'block' })

  test('clicking a freshly PIN-protected member opens the prompt, not a 403', async ({ page, request }) => {
    // The race the switcher used to lose: the toast announcing the new PIN
    // appeared before the list refresh landed, and a click in that window went
    // through the no-PIN branch — the switch came back 403 and no prompt ever
    // opened. The request that refreshes the list is held below, so the click
    // here lands squarely inside the old window; it must open the prompt and
    // the switch must go through with the PIN.
    const NAME = 'Noor'
  const PIN = '1357'

  await waitForLibrary(request)
  await deleteMemberIfPresent(request, NAME)
  // The list refresh must not land before the click: every GET /api/profiles
  // is held for four seconds once the flag is up, the same hold that made the
  // race reproducible on a busy machine.
  let holdList = false
  await page.route('**/api/profiles', async route => {
    if (holdList && route.request().method() === 'GET') {
      await new Promise(resolve => setTimeout(resolve, 4000))
    }
    await route.continue()
  })

  try {
    await page.goto('/')
    await openSwitcher(page)
    await page.getByRole('menuitem', { name: 'New member' }).click()
    await page.getByPlaceholder('Member name').fill(NAME)
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await expect(page.getByText(`Member "${NAME}" created`)).toBeVisible()

    holdList = true
    await memberRow(page, NAME).hover()
    await memberRow(page, NAME).getByRole('button', { name: 'Set PIN' }).click()
    await page.getByLabel('New profile PIN', { exact: true }).fill(PIN)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText(`"${NAME}" is now PIN-protected`)).toBeVisible()

    // The click the old build lost: the list has not refreshed yet.
    await page.getByRole('menuitem', { name: NAME }).click()
    const pinBox = page.getByLabel('Profile PIN', { exact: true })
    await expect(pinBox).toBeVisible()
    await pinBox.fill(PIN)
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    await expect(page.getByText(new RegExp(`Switched to "${NAME}"`))).toBeVisible()
    } finally {
      await deleteMemberIfPresent(request, NAME)
    }
  })
})
