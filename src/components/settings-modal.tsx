import { useEffect, useRef, useState } from 'react'
import { useApp } from '@/lib/store'
import { Globe, Clapperboard, Users } from 'lucide-react'
import { SettingsNav, NavSection, SETTINGS_SECTION_IDS } from './settings/settings-nav'
import { StatsSection } from './settings/overview-section'
import { BackupSection } from './settings/backup-section'
import { CacheSection } from './settings/cache-section'
import { DlnaSection } from './settings/dlna-section'
import { AccessSection } from './settings/access-section'
import { OfflineSection } from './settings/offline-section'
import { ConvertSection } from './settings/transcoding-section'
import { OrphanDataSection } from './settings/orphans-section'
import { ScanPathsSection } from './settings/scan-paths-section'
import { AppearanceSection } from './settings/appearance-section'
import { FaceManagementSection } from './settings/faces-section'
import { ListManagementSection } from './settings/list-management-section'
import { AboutSection } from './settings/about-section'

// Orchestration only: composes the nav rail with the section modules living
// in ./settings/, owns the scroll container and the active-section tracking.
export function SettingsPanel() {
  const {
    scanPaths, addScanPath, removeScanPath,
    countries, updateCountries,
    scenes, updateScenes,
    persons, updatePersons,
    faceClusters, renameFaceCluster, deleteFaceCluster, mergeFaceClusters,
  } = useApp()
  const contentRef = useRef<HTMLDivElement>(null)
  const [activeSection, setActiveSection] = useState('stats')

  // Track which section is near the top of the scroll container so the rail
  // follows manual scrolling too, not just clicks.
  useEffect(() => {
    const rootEl = contentRef.current
    if (!rootEl) return
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) setActiveSection(entry.target.id.replace('settings-', ''))
      }
    }, { root: rootEl, rootMargin: '-8% 0px -85% 0px' })
    for (const id of SETTINGS_SECTION_IDS) {
      const el = document.getElementById(id)
      if (el) observer.observe(el)
    }
    return () => observer.disconnect()
  }, [])

  const jumpToSection = (id: string) => {
    setActiveSection(id)
    document.getElementById(`settings-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="flex min-h-0 flex-1">
      <SettingsNav active={activeSection} onJump={jumpToSection} />
      <div ref={contentRef} className="min-w-0 flex-1 overflow-y-auto scrollbar-thin p-6 space-y-8">
          <NavSection id="stats"><StatsSection /></NavSection>
          <NavSection id="appearance"><AppearanceSection /></NavSection>
          <NavSection id="about"><AboutSection /></NavSection>
          <NavSection id="backup"><BackupSection /></NavSection>
          <NavSection id="caches"><CacheSection /></NavSection>
          <NavSection id="dlna"><DlnaSection /></NavSection>
          <NavSection id="offline"><OfflineSection /></NavSection>
          <NavSection id="access"><AccessSection /></NavSection>
          <NavSection id="transcoding"><ConvertSection /></NavSection>
          <NavSection id="orphans"><OrphanDataSection /></NavSection>
          <NavSection id="folders">
            <ScanPathsSection
              scanPaths={scanPaths}
              countries={countries}
              scenes={scenes}
              onAdd={addScanPath}
              onRemove={removeScanPath}
            />
          </NavSection>
          <NavSection id="faces">
            <FaceManagementSection
              clusters={faceClusters}
              onRename={renameFaceCluster}
              onDelete={deleteFaceCluster}
              onMerge={mergeFaceClusters}
            />
          </NavSection>
          <NavSection id="countries">
            <ListManagementSection
              icon={<Globe className="h-5 w-5 text-primary" />}
              title="Countries"
              description="Manage country classification options for videos."
              items={countries}
              onUpdate={updateCountries}
            />
          </NavSection>
          <NavSection id="scenes">
            <ListManagementSection
              icon={<Clapperboard className="h-5 w-5 text-primary" />}
              title="Scenes"
              description="Manage scene/category classification options for videos."
              items={scenes}
              onUpdate={updateScenes}
            />
          </NavSection>
          <NavSection id="persons">
            <ListManagementSection
              icon={<Users className="h-5 w-5 text-primary" />}
              title="Persons"
              description="Manage person/character classification options for videos."
              items={persons}
              onUpdate={updatePersons}
            />
          </NavSection>
      </div>
    </div>
  )
}
