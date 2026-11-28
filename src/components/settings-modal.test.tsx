import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SettingsPanel } from './settings-modal'

vi.mock('@/lib/store', () => ({
  useApp: () => ({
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
// (nav wiring, section wrappers, active-section jump), not the sections.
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
// 'ghost' deliberately has no matching section element: the shell must skip ids
// it cannot resolve instead of observing nothing and throwing on the jump.
vi.mock('./settings/settings-nav', () => ({
  SETTINGS_SECTION_IDS: ['settings-stats', 'settings-ghost', 'settings-caches'],
  NavSection: ({ id, children }: { id: string; children: ReactNode }) => (
    <section id={`settings-${id}`}>{children}</section>
  ),
  SettingsNav: ({ active, onJump }: { active: string; onJump: (id: string) => void }) => (
    <nav>
      <span data-testid="active">{active}</span>
      <button onClick={() => onJump('caches')}>jump-caches</button>
      <button onClick={() => onJump('ghost')}>jump-ghost</button>
    </nav>
  ),
}))

let observerCallback: ((entries: { isIntersecting: boolean; target: { id: string } }[]) => void) | null = null
const observed: string[] = []
const disconnectSpy = vi.fn()

describe('SettingsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

  it('renders every section inside its navigation wrapper', () => {
    render(<SettingsPanel />)
    expect(screen.getByText('section:stats')).toBeInTheDocument()
    expect(screen.getByText('section:caches')).toBeInTheDocument()
    expect(document.getElementById('settings-backup')).not.toBeNull()
    expect(document.getElementById('settings-folders')).not.toBeNull()
  })

  it('jumps to a section from the nav rail', async () => {
    render(<SettingsPanel />)
    await userEvent.click(screen.getByRole('button', { name: 'jump-caches' }))
    expect(screen.getByTestId('active')).toHaveTextContent('caches')
    expect(document.getElementById('settings-caches')!.scrollIntoView).toHaveBeenCalled()
  })

  it('jumps to a section that has no element yet without throwing', async () => {
    render(<SettingsPanel />)
    await userEvent.click(screen.getByRole('button', { name: 'jump-ghost' }))

    // The rail highlight follows the click even though there is nothing to
    // scroll to; the jump goes through the optional-chain, not a crash.
    expect(screen.getByTestId('active')).toHaveTextContent('ghost')
    expect(document.getElementById('settings-ghost')).toBeNull()
  })

  it('observes only sections that exist', () => {
    render(<SettingsPanel />)
    // 'settings-ghost' has no element, so the shell must skip it rather than
    // hand a null target to the observer.
    expect(observed).toEqual(['settings-stats', 'settings-caches'])
  })

  it('follows the observer into a section and ignores entries leaving the band', () => {
    render(<SettingsPanel />)
    act(() => {
      observerCallback!([
        { isIntersecting: false, target: { id: 'settings-stats' } },
        { isIntersecting: true, target: { id: 'settings-caches' } },
      ])
    })
    expect(screen.getByTestId('active')).toHaveTextContent('caches')
  })

  it('stops observing when the panel unmounts', () => {
    const { unmount } = render(<SettingsPanel />)
    unmount()
    expect(disconnectSpy).toHaveBeenCalled()
  })
})

