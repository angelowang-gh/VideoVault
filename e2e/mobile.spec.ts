import { test, expect, type Page } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Phone-sized viewport: the grid must still render and a card must open the
// player, where the controls are reachable without hover. This guards the
// mobile layout the desktop engines cannot see.

// The phone grid is virtualized: a library taller than the screen keeps its
// last clips out of the DOM until they are scrolled to. With four seeded clips
// everything happened to fit one screen; browsing means scrolling, so wheel a
// screen at a time until the card is there.
async function scrollToCard(page: Page, name: string) {
  const card = page.getByRole('link', { name })
  for (let step = 0; step < 12 && !await card.count(); step++) {
    await page.getByRole('region', { name: 'Video library' }).hover()
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(250)
  }
  return card
}

test('a phone viewport can browse the library and open a clip', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  const library = page.getByRole('region', { name: 'Video library' })
  await expect(library).toBeVisible()
  const card = await scrollToCard(page, 'e2e-sunrise.mp4')
  await card.click()

  await expect(page).toHaveURL(/\/video\/[^/]+$/)
  await expect(page.locator('video')).toBeVisible()
  // At 412px the title column can collapse to zero width (the stats strip takes
  // the row), so the stable header signal is the back control, not the heading.
  // The end-of-playback panel also has a Back button when a clip is short.
  await expect(page.getByRole('button', { name: 'Back' }).first()).toBeVisible()
})

// The global bar used to be one h-14 row: with every button carrying its full
// text it wanted ~800px at 375px, and the shell's overflow-hidden cut the far
// end away — Add Folder and the member switcher were invisible and unclickable,
// with no other entry point to either. The bar now wraps into two rows and the
// low-value labels give way to icons on a phone.
test('the top bar wraps on a phone and keeps every control on screen', async ({ page, request }) => {
  await waitForLibrary(request)
  await page.goto('/')
  await page.setViewportSize({ width: 320, height: 640 })

  const header = page.locator('header').first()
  const search = page.getByPlaceholder(/Search — words/)
  await expect(search).toBeInViewport()

  const boxes = await header.locator('button').evaluateAll(nodes =>
    nodes.map(node => {
      const rect = node.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top }
    }),
  )
  expect(boxes.length).toBeGreaterThan(6)
  for (const box of boxes) {
    expect(box.left).toBeGreaterThanOrEqual(0)
    expect(box.right).toBeLessThanOrEqual(320)
  }
  // Search on one row, controls on another — the point of the wrap.
  expect(new Set(boxes.map(box => Math.round(box.top))).size).toBeGreaterThan(1)

  const addFolder = page.getByRole('button', { name: 'Add Folder', exact: true })
  await expect(addFolder).toBeInViewport()
  await expect(addFolder).toBeVisible()

  const member = page.getByTitle(/Current member/)
  await expect(member).toBeInViewport()
  await member.click()
  await expect(page.getByRole('menu')).toBeVisible()
})

// The player header carries up to a dozen icon controls. A phone cannot fit
// them on one line, so the row has to wrap — not run off the left edge of the
// screen — and every control is reachable by a name that says what it opens.
test('a phone changes a player setting from the header, and the header wraps instead of overflowing', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  const card = await scrollToCard(page, 'e2e-sunrise.mp4')
  await card.click()
  await expect(page.locator('video')).toBeVisible()

  const speed = page.getByRole('button', { name: /^Playback speed/ })
  await expect(speed).toHaveText('1x')
  await expect(speed).toBeInViewport()
  await speed.click()
  await page.getByRole('button', { name: '1.5x', exact: true }).click()

  await expect(speed).toHaveText('1.5x')
  expect(await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).playbackRate)).toBe(1.5)

  // Narrower than any phone still sold, so the row cannot fit on one line.
  // It must break into lines inside the screen, with nothing cut off on the
  // left (the row is anchored to the right, which is where it used to grow out).
  await page.setViewportSize({ width: 320, height: 640 })
  const boxes = await page.getByTestId('player-controls').locator('a, button').evaluateAll(nodes =>
    nodes.map(node => {
      const rect = node.getBoundingClientRect()
      return { left: rect.left, right: rect.right, top: rect.top }
    }),
  )
  expect(boxes.length).toBeGreaterThan(5)
  for (const box of boxes) {
    expect(box.left).toBeGreaterThanOrEqual(0)
    expect(box.right).toBeLessThanOrEqual(320)
  }
  expect(new Set(boxes.map(box => Math.round(box.top))).size).toBeGreaterThan(1)
})

// Multi-selection is a pointer-and-hover affair on the desktop (Shift+click a
// range). On a phone it is a mode button in the top bar and a checkbox over
// each card, so both have to be on screen — and so do the cards: the two
// overlays that share the screen with them (the first-run banner, the batch
// bar) once left a 125px strip of grid under a column of buttons.
test('a phone enters Select mode and ticks a card', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  const library = page.getByRole('region', { name: 'Video library' })
  // A fresh profile meets the first-run banner. Kept readable, it is three
  // lines and the library keeps most of the screen.
  const grid = (await library.boundingBox())!
  expect(grid.height).toBeGreaterThan(page.viewportSize()!.height / 2)

  const select = page.getByRole('button', { name: 'Select', exact: true })
  await expect(select).toBeInViewport()
  await select.click()
  await expect(select).toHaveAttribute('aria-pressed', 'true')

  // The batch bar is one line along the bottom edge, not a column over the
  // cards the user is there to tick.
  const bar = (await page.getByTestId('batch-bar').boundingBox())!
  expect(bar.height).toBeLessThan(80)
  expect(bar.y).toBeGreaterThan(page.viewportSize()!.height / 2)

  const tick = page.getByRole('checkbox', { name: 'Select e2e-sunrise.mp4' })
  for (let step = 0; step < 12 && !await tick.count(); step++) {
    await library.hover()
    await page.mouse.wheel(0, 600)
    await page.waitForTimeout(250)
  }
  await tick.click()

  await expect(tick).toBeChecked()
  await expect(page.getByText('Selected 1')).toBeInViewport()
})

// Under md the settings rail is not rendered at all, which used to leave a
// phone on the Common four with no way to reach any other section. The bar at
// the top of the panel opens a sheet with the same list; this goes through it
// to an Advanced section, the ones a phone could never reach before.
test('a phone reaches a settings section through the sheet', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()

  const bar = page.getByRole('button', { name: 'Section: Video Folders' })
  await expect(bar).toBeInViewport()
  await expect(page.getByRole('heading', { name: 'Video Folders' })).toBeVisible()
  // The rail itself is gone on a phone; the sheet stands in for it.
  await expect(page.getByRole('navigation')).toHaveCount(0)

  await bar.click()
  const sheet = page.getByRole('dialog', { name: 'Settings sections' })
  await expect(sheet).toBeInViewport()
  await expect(sheet.getByRole('button', { name: 'Video Folders' })).toHaveAttribute('aria-current', 'true')

  await sheet.getByRole('button', { name: 'Advanced', exact: true }).click()
  await sheet.getByRole('button', { name: 'Offline Content' }).click()

  // Picking closes the sheet, mounts the section, and the bar names it.
  await expect(sheet).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Offline Content' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Section: Offline Content' })).toBeInViewport()
  await expect(page).toHaveURL(/settings=offline/)
})
