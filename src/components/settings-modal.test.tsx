import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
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
vi.mock('./settings/settings-nav', () => ({
  SETTINGS_SECTION_IDS: ['stats', 'caches'],
  NavSection: ({ id, children }: { id: string; children: ReactNode }) => (
    <section id={`settings-${id}`}>{children}</section>
  ),
  SettingsNav: ({ active, onJump }: { active: string; onJump: (id: string) => void }) => (
    <nav>
      <span data-testid="active">{active}</span>
      <button onClick={() => onJump('caches')}>jump-caches</button>
    </nav>
  ),
}))

describe('SettingsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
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
})
