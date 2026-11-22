import { test, expect } from '@playwright/test'

// First-run state: this project points at the second webServer, which never
// adds a scan path. With no folders configured the grid shows the welcome card
// instead of "No videos found", and its "Advanced: add by path" link must land
// on the settings path input.
test('an empty library guides the user to add a folder', async ({ page }) => {
  await page.goto('/')

  await expect(page.getByRole('heading', { name: 'Welcome to VideoVault' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Choose folder…' })).toBeVisible()

  await page.getByRole('button', { name: 'Advanced: add by path' }).click()
  await expect(page.getByPlaceholder(/Enter folder path/)).toBeVisible()
  await expect(page.getByText('No folders added yet')).toBeVisible()
})
