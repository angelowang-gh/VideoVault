import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  ADVANCED_OPEN_KEY, COMMON_SECTION_IDS, NavSection, SETTINGS_SECTION_IDS, SettingsNav,
  readAdvancedOpen, sectionById, sectionMatches, writeAdvancedOpen,
} from './settings-nav'

// The rail lists only what the page mounted (visibleIds), keeps Common and
// Advanced apart, and lets a query reach across both tiers. The Advanced
// disclosure is controlled by the page, so the two can never disagree about
// what is mounted. Labels come from the dictionary, so the English strings
// are the contract.
const ALL = SETTINGS_SECTION_IDS.map(id => id.replace('settings-', ''))
const noop = () => {}

function renderNav(props: Partial<React.ComponentProps<typeof SettingsNav>> = {}) {
  const onToggleAdvanced = vi.fn()
  const utils = render(
    <SettingsNav
      active="folders"
      onJump={noop}
      visibleIds={COMMON_SECTION_IDS}
      advancedOpen={false}
      onToggleAdvanced={onToggleAdvanced}
      {...props}
    />,
  )
  return { ...utils, onToggleAdvanced }
}

describe('SettingsNav tiers', () => {
  it('lists exactly the sections it was given, in tier order', () => {
    renderNav()
    const nav = screen.getByRole('navigation')
    expect(within(nav).getByRole('button', { name: 'Video Folders' })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: 'Appearance & Language' })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: 'Access Password' })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: 'About' })).toBeInTheDocument()
    // Advanced sections are not in the DOM while the page is on Common — the
    // rail never points at something the page has not mounted.
    expect(within(nav).queryByRole('button', { name: 'Transcoding' })).not.toBeInTheDocument()
  })

  it('the Common tier is folders, appearance, access and about', () => {
    expect([...COMMON_SECTION_IDS].sort()).toEqual(['about', 'access', 'appearance', 'folders'])
  })

  it('every section is in exactly one tier and the four common ones come first in the registry', () => {
    for (const id of ALL) expect(sectionById(id)?.tier).toMatch(/^(common|advanced)$/)
    expect(ALL.slice(0, 4).sort()).toEqual(['about', 'access', 'appearance', 'folders'])
  })

  it('the Advanced toggle reports the click and reflects the controlled state', async () => {
    const { onToggleAdvanced } = renderNav({ visibleIds: ALL })
    const toggle = screen.getByRole('button', { name: 'Advanced' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    // The page is still on Common until it acts on the click.
    expect(screen.queryByRole('button', { name: 'Transcoding' })).not.toBeInTheDocument()

    await userEvent.click(toggle)
    expect(onToggleAdvanced).toHaveBeenCalledTimes(1)
  })

  it('lists the Advanced sections once the page says they are open', () => {
    renderNav({ visibleIds: ALL, advancedOpen: true })
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Transcoding' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Face People' })).toBeInTheDocument()
  })

  it('an open disclosure with nothing advanced mounted lists nothing extra', () => {
    // Page on Common but the disclosure says open (e.g. mid-transition): the
    // rail shows no button for a section that is not there.
    renderNav({ visibleIds: COMMON_SECTION_IDS, advancedOpen: true })
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByRole('button', { name: 'Transcoding' })).not.toBeInTheDocument()
  })

  it('remembers the Advanced choice in storage', () => {
    expect(readAdvancedOpen()).toBe(false)
    writeAdvancedOpen(true)
    expect(localStorage.getItem(ADVANCED_OPEN_KEY)).toBe('1')
    expect(readAdvancedOpen()).toBe(true)
    writeAdvancedOpen(false)
    expect(readAdvancedOpen()).toBe(false)
  })
})

describe('SettingsNav search', () => {
  it('matches a section by its label', () => {
    const access = sectionById('access')!
    expect(sectionMatches(access, 'Access Password', 'password')).toBe(true)
    expect(sectionMatches(access, 'Access Password', 'zzz')).toBe(false)
  })

  it('matches by keyword in either language', () => {
    expect(sectionMatches(sectionById('caches')!, 'Derived Caches', 'thumbnail')).toBe(true)
    expect(sectionMatches(sectionById('caches')!, '派生缓存', '缓存')).toBe(true)
    expect(sectionMatches(sectionById('dlna')!, 'LAN Sharing (DLNA)', 'chromecast')).toBe(true)
    expect(sectionMatches(sectionById('transcoding')!, 'Transcoding', '硬件')).toBe(true)
  })

  it('an empty query matches everything', () => {
    for (const id of ALL) expect(sectionMatches(sectionById(id)!, 'anything', '   ')).toBe(true)
  })

  it('typing lists matches from both tiers and reports them to the page', async () => {
    const onSearch = vi.fn()
    renderNav({ onSearch })
    const input = screen.getByRole('searchbox')

    await userEvent.type(input, 'password')
    expect(screen.getByRole('button', { name: 'Access Password' })).toBeInTheDocument()
    expect(screen.getByText('1 match(es)')).toBeInTheDocument()
    // Not a match, and not mounted before: hidden.
    expect(screen.queryByRole('button', { name: 'Video Folders' })).not.toBeInTheDocument()
    expect(onSearch).toHaveBeenLastCalledWith(['access'])
  })

  it('a query that reaches into Advanced surfaces those sections', async () => {
    const onSearch = vi.fn()
    renderNav({ onSearch })
    await userEvent.type(screen.getByRole('searchbox'), 'tv')
    expect(screen.getByRole('button', { name: 'LAN Sharing (DLNA)' })).toBeInTheDocument()
    expect(onSearch).toHaveBeenLastCalledWith(expect.arrayContaining(['dlna']))
  })

  it('hides the Advanced toggle while searching', async () => {
    renderNav({ visibleIds: ALL })
    await userEvent.type(screen.getByRole('searchbox'), 'tv')
    expect(screen.queryByRole('button', { name: 'Advanced' })).not.toBeInTheDocument()
  })

  it('says so when nothing matches', async () => {
    renderNav()
    await userEvent.type(screen.getByRole('searchbox'), 'qqqq')
    expect(screen.getByText('No matching settings')).toBeInTheDocument()
  })

  it('clearing the search restores the tier listing and tells the page', async () => {
    const onSearch = vi.fn()
    renderNav({ onSearch })
    await userEvent.type(screen.getByRole('searchbox'), 'password')
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByRole('button', { name: 'Video Folders' })).toBeInTheDocument()
    expect(onSearch).toHaveBeenLastCalledWith(null)
  })

  it('Escape clears the query without leaving the panel', async () => {
    const onSearch = vi.fn()
    renderNav({ onSearch })
    await userEvent.type(screen.getByRole('searchbox'), 'password')
    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(onSearch).toHaveBeenLastCalledWith(null)
  })

  it('a search hit reports the section when clicked', async () => {
    const onJump = vi.fn()
    renderNav({ onJump })
    await userEvent.type(screen.getByRole('searchbox'), 'backup')
    await userEvent.click(screen.getByRole('button', { name: 'Backup & Restore' }))
    expect(onJump).toHaveBeenCalledWith('backup')
  })
})

describe('SettingsNav behaviour carried over', () => {
  it('marks the active section', () => {
    renderNav({ active: 'access' })
    expect(screen.getByRole('button', { name: 'Access Password' }).className).toContain('text-primary')
    expect(screen.getByRole('button', { name: 'About' }).className).not.toContain('text-primary')
  })
})

describe('SettingsNav section sheet (phones)', () => {
  // The rail is not rendered under md; the bar at the top of the content
  // stands in for it. Same list, same rules — only the surface is different.
  const trigger = () => screen.getByRole('button', { name: 'Section: Video Folders' })
  const sheet = () => screen.getByRole('dialog', { name: 'Settings sections' })

  it('names the section the page is showing on its bar', () => {
    renderNav({ active: 'access' })
    expect(screen.getByRole('button', { name: 'Section: Access Password' })).toBeInTheDocument()
    // Nothing is open until it is asked for.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens on the current section, and a pick jumps and closes it', async () => {
    const onJump = vi.fn()
    renderNav({ onJump })
    await userEvent.click(trigger())

    expect(sheet()).toHaveAttribute('aria-modal', 'true')
    // It opens on where the page is, not at the top of the list.
    expect(document.activeElement).toBe(within(sheet()).getByRole('button', { name: 'Video Folders' }))
    expect(within(sheet()).getByRole('button', { name: 'Video Folders' })).toHaveAttribute('aria-current', 'true')

    await userEvent.click(within(sheet()).getByRole('button', { name: 'Appearance & Language' }))
    expect(onJump).toHaveBeenCalledWith('appearance')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    // Focus goes back to the bar rather than falling to the document.
    expect(document.activeElement).toBe(trigger())
  })

  it('keeps the tier rule: nothing the page has not mounted, and the disclosure reports', async () => {
    const { onToggleAdvanced } = renderNav()
    await userEvent.click(trigger())

    expect(within(sheet()).queryByRole('button', { name: 'Transcoding' })).not.toBeInTheDocument()
    await userEvent.click(within(sheet()).getByRole('button', { name: 'Advanced' }))
    expect(onToggleAdvanced).toHaveBeenCalledTimes(1)
    // The sheet stays: the page answers the disclosure and the list grows in place.
    expect(sheet()).toBeInTheDocument()
  })

  it('lists an Advanced section once the page has mounted it', async () => {
    const onJump = vi.fn()
    renderNav({ onJump, visibleIds: ALL, advancedOpen: true })
    await userEvent.click(trigger())

    await userEvent.click(within(sheet()).getByRole('button', { name: 'Transcoding' }))
    expect(onJump).toHaveBeenCalledWith('transcoding')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes on Escape and on the backdrop without jumping', async () => {
    const onJump = vi.fn()
    const { container } = renderNav({ onJump })
    await userEvent.click(trigger())
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await userEvent.click(trigger())
    await userEvent.click(container.querySelector('div[aria-hidden="true"].absolute')!)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(onJump).not.toHaveBeenCalled()
  })

  it('searches the way the rail does, and a hit reports the section', async () => {
    const onJump = vi.fn()
    const onSearch = vi.fn()
    renderNav({ onJump, onSearch })
    await userEvent.click(trigger())

    await userEvent.type(within(sheet()).getByRole('searchbox'), 'password')
    expect(within(sheet()).queryByRole('button', { name: 'Video Folders' })).not.toBeInTheDocument()
    expect(onSearch).toHaveBeenLastCalledWith(['access'])
    await userEvent.click(within(sheet()).getByRole('button', { name: 'Access Password' }))
    expect(onJump).toHaveBeenCalledWith('access')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('NavSection', () => {
  it('gives the section the id the rail scrolls to', () => {
    render(<NavSection id="stats"><p>the stats</p></NavSection>)
    expect(screen.getByText('the stats').parentElement).toHaveAttribute('id', 'settings-stats')
  })

  it('publishes one anchor id per section', () => {
    expect(SETTINGS_SECTION_IDS).toContain('settings-stats')
    expect(SETTINGS_SECTION_IDS).toContain('settings-transcoding')
    expect(new Set(SETTINGS_SECTION_IDS).size).toBe(SETTINGS_SECTION_IDS.length)
  })
})
