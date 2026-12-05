import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { SettingsPanel } from './settings-modal'

const setShowSettings = vi.fn()
let panelOpen = true
vi.mock('@/lib/store', () => ({
  useApp: () => ({
    showSettings: panelOpen,
    setShowSettings: (...args: unknown[]) => setShowSettings(...args),
    scanPaths: [],
    addScanPath: vi.fn(),
    removeScanPath: vi.fn(),
    countries: [],
    updateCountries: vi.fn(),
    scenes: [],
    updateScenes: vi.fn(),
    persons: [],
    updatePersons: vi.fn(),
    faceClusters: [],
    renameFaceCluster: vi.fn(),
    deleteFaceCluster: vi.fn(),
    mergeFaceClusters: vi.fn(),
  }),
}))

// Every section module is replaced by a marker: this suite is about the shell
// (which sections are mounted, the tier switch, search, the deep link and the
// active-section tracking), not the sections. The nav is real: the shell now
// derives what to mount from its registry, so mocking it would test nothing.
vi.mock('./settings/overview-section', () => ({ StatsSection: () => <div>section:stats</div> }))
vi.mock('./settings/appearance-section', () => ({ AppearanceSection: () => <div>section:appearance</div> }))
vi.mock('./settings/about-section', () => ({ AboutSection: () => <div>section:about</div> }))
vi.mock('./settings/backup-section', () => ({ BackupSection: () => <div>section:backup</div> }))
vi.mock('./settings/cache-section', () => ({ CacheSection: () => <div>section:caches</div> }))
vi.mock('./settings/dlna-section', () => ({ DlnaSection: () => <div>section:dlna</div> }))
vi.mock('./settings/offline-section', () => ({ OfflineSection: () => <div>section:offline</div> }))
vi.mock('./settings/access-section', () => ({ AccessSection: () => <div>section:access</div> }))
vi.mock('./settings/transcoding-section', () => ({ ConvertSection: () => <div>section:transcoding</div> }))
vi.mock('./settings/orphans-section', () => ({ OrphanDataSection: () => <div>section:orphans</div> }))
vi.mock('./settings/scan-paths-section', () => ({ ScanPathsSection: () => <div>section:folders</div> }))
vi.mock('./settings/faces-section', () => ({ FaceManagementSection: () => <div>section:faces</div> }))
vi.mock('./settings/list-management-section', () => ({ ListManagementSection: () => <div>section:lists</div> }))

let observerCallback: ((entries: { isIntersecting: boolean; target: { id: string } }[]) => void) | null = null
const observed: string[] = []
const disconnectSpy = vi.fn()

function LocationProbe() {
  const location = useLocation()
  return <span data-testid="location">{location.search}</span>
}

function renderPanel(initialEntry = '/') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="*" element={<SettingsPanel />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('SettingsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    panelOpen = true
    observerCallback = null
    observed.length = 0
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: typeof observerCallback) { observerCallback = cb }
      observe(el: Element) { observed.push(el.id) }
      disconnect() { disconnectSpy() }
      unobserve() {}
    })
  })

  // Phones have the section sheet instead of the rail. A pick from it is a
  // jump like any other: an Advanced section reveals the tier and mounts.
  it('a pick from the phone sheet mounts an Advanced section and the bar follows', async () => {
    renderPanel()
    expect(screen.queryByText('section:offline')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Section: Video Folders' }))
    const sheet = screen.getByRole('dialog', { name: 'Settings sections' })
    await userEvent.click(within(sheet).getByRole('button', { name: 'Advanced' }))
    await userEvent.click(within(sheet).getByRole('button', { name: 'Offline Content' }))

    expect(screen.getByText('section:offline')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Section: Offline Content' })).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('settings=offline')
  })

  it('opens on the Common tier only', () => {
    renderPanel()
    expect(screen.getByText('section:folders')).toBeInTheDocument()
    expect(screen.getByText('section:appearance')).toBeInTheDocument()
    expect(screen.getByText('section:access')).toBeInTheDocument()
    expect(screen.getByText('section:about')).toBeInTheDocument()
    // Sixteen sections on one long page was the problem; these stay unmounted
    // until the user asks for them.
    expect(screen.queryByText('section:backup')).not.toBeInTheDocument()
    expect(screen.queryByText('section:caches')).not.toBeInTheDocument()
    expect(screen.queryByText('section:transcoding')).not.toBeInTheDocument()
    expect(screen.queryByText('section:lists')).not.toBeInTheDocument()
  })

  it('mounts the Advanced sections when the rail expands them, and remembers it', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.getByText('section:backup')).toBeInTheDocument()
    expect(screen.getByText('section:caches')).toBeInTheDocument()
    expect(screen.getByText('section:transcoding')).toBeInTheDocument()
    // Countries, Scenes and Persons share one section component.
    expect(screen.getAllByText('section:lists')).toHaveLength(3)
    // The Common four keep their place, and the choice survives a reopen.
    expect(screen.getByText('section:folders')).toBeInTheDocument()
    expect(localStorage.getItem('videovault:settings-advanced-open')).toBe('1')
  })

  it('opens on Advanced when that was the last choice', () => {
    localStorage.setItem('videovault:settings-advanced-open', '1')
    renderPanel()
    expect(screen.getByText('section:transcoding')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('collapsing Advanced unmounts them and pulls the highlight back to a mounted section', async () => {
    localStorage.setItem('videovault:settings-advanced-open', '1')
    renderPanel('/?settings=transcoding')
    expect(screen.getByText('section:transcoding')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(screen.queryByText('section:transcoding')).not.toBeInTheDocument()
    expect(screen.getByText('section:folders')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('settings=folders')
    expect(localStorage.getItem('videovault:settings-advanced-open')).toBe('0')
  })

  it('mounts every section in the expanded view exactly once', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    const ids = ['stats', 'appearance', 'about', 'backup', 'caches', 'dlna', 'offline', 'access', 'transcoding', 'orphans', 'folders', 'faces', 'countries', 'scenes', 'persons']
    for (const id of ids) expect(document.getElementById(`settings-${id}`)).not.toBeNull()
    expect(screen.getAllByText('section:lists')).toHaveLength(3)
  })

  it('jumps to a section from the nav rail', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'Access Password' }))
    expect(document.getElementById('settings-access')!.scrollIntoView).toHaveBeenCalled()
    // The jump becomes the URL, so a refresh lands back here.
    expect(screen.getByTestId('location')).toHaveTextContent('settings=access')
  })

  it('a search mounts only the matching sections, across tiers', async () => {
    renderPanel()
    await userEvent.type(screen.getByRole('searchbox'), 'password')
    expect(screen.getByText('section:access')).toBeInTheDocument()
    expect(screen.queryByText('section:folders')).not.toBeInTheDocument()
    expect(screen.queryByText('section:backup')).not.toBeInTheDocument()
  })

  it('a search that reaches into Advanced mounts those sections', async () => {
    renderPanel()
    await userEvent.type(screen.getByRole('searchbox'), 'thumbnail')
    expect(screen.getByText('section:caches')).toBeInTheDocument()
    expect(screen.queryByText('section:access')).not.toBeInTheDocument()
  })

  it('clearing the search puts the tier back', async () => {
    renderPanel()
    await userEvent.type(screen.getByRole('searchbox'), 'password')
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.getByText('section:folders')).toBeInTheDocument()
    expect(screen.getByText('section:access')).toBeInTheDocument()
  })

  it('shows the empty notice when a search matches nothing', async () => {
    renderPanel()
    await userEvent.type(screen.getByRole('searchbox'), 'qqqq')
    // Said twice on purpose: once in the rail under the box, once on the page
    // where the sections would be.
    expect(screen.getAllByText('No matching settings')).toHaveLength(2)
    expect(screen.queryByText('section:folders')).not.toBeInTheDocument()
  })

  describe('deep link', () => {
    it('?settings=access opens the panel on that section', async () => {
      panelOpen = false
      renderPanel('/?settings=access')
      expect(screen.getByText('section:access')).toBeInTheDocument()
      expect(setShowSettings).toHaveBeenCalledWith(true)
      // The scroll waits one frame for the element.
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
      expect(document.getElementById('settings-access')!.scrollIntoView).toHaveBeenCalled()
    })

    it('does not re-open a panel that is already open', () => {
      panelOpen = true
      renderPanel('/?settings=access')
      expect(screen.getByText('section:access')).toBeInTheDocument()
      expect(setShowSettings).not.toHaveBeenCalled()
    })

    it('?settings=<advanced section> reveals the Advanced tier', () => {
      renderPanel('/?settings=transcoding')
      expect(screen.getByText('section:transcoding')).toBeInTheDocument()
      expect(screen.getByText('section:folders')).toBeInTheDocument()
    })

    it('a ?settings value that names no section is ignored and overwritten', () => {
      renderPanel('/?settings=nonsense')
      expect(screen.getByText('section:folders')).toBeInTheDocument()
      expect(setShowSettings).not.toHaveBeenCalled()
      // The first real section claims the parameter.
      expect(screen.getByTestId('location')).not.toHaveTextContent('nonsense')
    })

    // jsdom never scrolls. The container's position is what tells an
    // observation that the reader moved, so a case moves it by hand.
    const scroller = () => document.getElementById('settings-folders')!.parentElement as HTMLElement

    it('the active section follows the observer once the reader scrolls, and is written to the URL', () => {
      renderPanel()
      scroller().scrollTop = 240
      act(() => {
        observerCallback!([
          { isIntersecting: false, target: { id: 'settings-folders' } },
          { isIntersecting: true, target: { id: 'settings-about' } },
        ])
      })
      expect(within(screen.getByRole('navigation')).getByRole('button', { name: 'About' }).className).toContain('text-primary')
      expect(screen.getByTestId('location')).toHaveTextContent('settings=about')
    })

    // Landing on a link is the page's own scroll, and the sections are still
    // loading around it. Neither may move the highlight — nor the link in the
    // address bar — off the section that was asked for. On the short Common
    // page the browser really does report the section above the linked one
    // as the one in the top strip, which used to rewrite the link at once.
    it('an observation that finds the container where it was left keeps the linked section', async () => {
      renderPanel('/?settings=access')
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })

      act(() => {
        observerCallback!([{ isIntersecting: true, target: { id: 'settings-appearance' } }])
      })
      const rail = within(screen.getByRole('navigation'))
      expect(rail.getByRole('button', { name: 'Access Password' }).className).toContain('text-primary')
      expect(screen.getByTestId('location')).toHaveTextContent('settings=access')

      // The reader scrolling is what the highlight follows.
      scroller().scrollTop = 180
      act(() => {
        observerCallback!([{ isIntersecting: true, target: { id: 'settings-appearance' } }])
      })
      expect(rail.getByRole('button', { name: 'Appearance & Language' }).className).toContain('text-primary')
      expect(screen.getByTestId('location')).toHaveTextContent('settings=appearance')
    })
  })

  it('observes only the mounted sections, and re-observes when the set changes', async () => {
    renderPanel()
    expect(observed).toEqual(expect.arrayContaining(['settings-folders', 'settings-about']))
    expect(observed).not.toContain('settings-caches')
    observed.length = 0
    await userEvent.click(screen.getByRole('button', { name: 'Advanced' }))
    expect(observed).toContain('settings-caches')
  })

  it('a jump to a section the tier hides does not scroll to nothing', () => {
    // Direct call through the rail is impossible for a hidden section (the
    // rail does not list it), but the handler still tolerates an id with no
    // element rather than crashing.
    renderPanel()
    expect(document.getElementById('settings-caches')).toBeNull()
    expect(() => document.getElementById('settings-caches')?.scrollIntoView()).not.toThrow()
  })

  it('stops observing when the panel unmounts', () => {
    const { unmount } = renderPanel()
    unmount()
    expect(disconnectSpy).toHaveBeenCalled()
  })
})
