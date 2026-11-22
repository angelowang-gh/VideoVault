import { test, expect } from '@playwright/test'
import { waitForLibrary } from './helpers'

// The recipient side of a share: the standalone /s/:token page must render the
// title and a playable stream without the library chrome, and an unknown token
// must not leak anything.
test('a share page plays for a recipient and rejects unknown tokens', async ({ page, request }) => {
  const videos = await waitForLibrary(request)
  const sunrise = videos.find(video => video.name === 'e2e-sunrise.mp4')
  expect(sunrise, 'the seeded clip is missing').toBeTruthy()

  const created = await request.post('/api/shares', {
    data: { videoId: sunrise!.id, expiresInDays: 1 },
    headers: { 'X-VideoVault-Client': '1' },
  })
  expect(created.ok(), `creating a share link failed: ${created.status()} ${await created.text()}`).toBe(true)
  const { url } = (await created.json())?.data as { url: string }
  expect(url).toMatch(/^\/s\//)

  await page.goto(url)
  await expect(page.getByRole('heading', { name: 'e2e-sunrise.mp4' })).toBeVisible()
  await expect(page.getByText(/read-only.*expires/)).toBeVisible()
  await expect(page.locator('video')).toHaveAttribute('src', /^\/api\/share\/.+\/stream$/)

  await page.goto('/s/not-a-real-token')
  await expect(page.getByText('This share link is invalid, expired or revoked.')).toBeVisible()
})
