import { test, expect } from '@playwright/test'
import { waitForLibrary, HOST_HEADERS, deleteMemberIfPresent } from './helpers'

// "TV browses as" decides which household member's watch state and favorites
// the DLNA views use. Picking another member is saved with sharing left as it
// was — off, on this instance — and has to survive a reload.
test('the TV can be pointed at another member, and the choice survives a reload', async ({ page, request }) => {
  await waitForLibrary(request)
  await deleteMemberIfPresent(request, 'Ada')

  // A second member has to exist for there to be a choice.
  const created = await request.post('/api/profiles', { data: { name: 'Ada' }, headers: HOST_HEADERS })
  expect(created.ok(), `creating the member failed: ${await created.text()}`).toBe(true)
  const ada = (await created.json()).data as { id: string }

  try {
    await page.goto('/?settings=dlna')
    const tv = page.getByLabel(/TV browses as/)
    await expect(tv).toBeEnabled()
    await expect(tv).not.toHaveValue(ada.id)

    await tv.selectOption(ada.id)
    await expect(page.getByText('DLNA now browses that household profile')).toBeVisible()

    await page.reload()
    await expect(page.getByLabel(/TV browses as/)).toHaveValue(ada.id)
    // Sharing itself was not switched on along the way.
    const saved = await request.get('/api/library/dlna')
    expect((await saved.json()).data.enabled).toBe(false)
  } finally {
    await deleteMemberIfPresent(request, 'Ada')
  }
})
