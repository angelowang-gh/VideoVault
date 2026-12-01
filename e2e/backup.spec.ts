import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Data safety, read-only half: the automatic snapshot created during seeding
// must be listed and pass the built-in quick_check drill.
test('the newest database backup is listed and passes the drill', async ({ page, request }) => {
  await waitForLibrary(request)

  // Database backups sit in Derived Caches, an Advanced section that the panel
  // does not mount on its Common page. The deep link reveals the tier and
  // lands on the section, whatever the panel last opened on.
  await page.goto('/?settings=caches')
  const panel = page.getByRole('heading', { name: 'Database backups' })
  await panel.scrollIntoViewIfNeeded()

  // The seeded instance may not have tripped the daily gate yet; a manual
  // snapshot makes the list/drill assertion deterministic.
  await page.getByRole('button', { name: 'Back up now' }).click()
  const verify = page.getByRole('button', { name: 'Verify latest backup' })
  await expect(verify).toBeEnabled({ timeout: 30_000 })
  await verify.click()

  await expect(page.getByText(/Backup verified: quick_check ok/)).toBeVisible({ timeout: 60_000 })
})

// The write half: a restore must actually roll the database back, not just
// report success. Playwright runs one worker here, so mutating and restoring
// the shared fixture cannot race another spec — and the snapshot is taken
// before the mutation, so only the marker disappears.
test('restoring a snapshot really rolls the database back', async ({ request }) => {
  await waitForLibrary(request)

  const snapshot = await request.post('/api/library/db-backups')
  expect(snapshot.ok(), await snapshot.text()).toBeTruthy()
  const name = (await snapshot.json()).data.name as string

  const marker = `e2e-restore-${Date.now()}`
  const created = await request.post('/api/tags', { data: { name: marker, color: '#123456' } })
  expect(created.ok(), await created.text()).toBeTruthy()
  const before = await (await request.get('/api/tags')).text()
  expect(before).toContain(marker)

  const restored = await request.post('/api/library/db-backups/restore', { data: { name } })
  expect(restored.ok(), await restored.text()).toBeTruthy()

  // The tag only ever existed after the snapshot: a real restore removes it.
  const after = await (await request.get('/api/tags')).text()
  expect(after).not.toContain(marker)

  // The restored database is reloaded in place: the library must come back.
  const videos = await waitForLibrary(request)
  expect(videos.length).toBeGreaterThan(0)
  expect((await request.get('/api/health')).ok()).toBeTruthy()
})
