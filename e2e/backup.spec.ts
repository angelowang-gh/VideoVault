import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// Data safety, read-only half: the automatic snapshot created during seeding
// must be listed and pass the built-in quick_check drill. A full restore is
// destructive to the shared fixture, so that path stays covered by the server
// integration tests (db-backup-restore.test.cjs).
test('the newest database backup is listed and passes the drill', async ({ page, request }) => {
  await waitForLibrary(request)

  await page.goto('/')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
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
