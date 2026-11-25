import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NavSection, SETTINGS_SECTION_IDS, SettingsNav } from './settings-nav'

// The rail is pure navigation: it lists the sections, marks the active one
// and reports the jump. The labels come from the dictionary, so the English
// strings are the contract.
describe('SettingsNav', () => {
  it('lists every section it can jump to', () => {
    render(<SettingsNav active="stats" onJump={() => {}} />)

    expect(screen.getByRole('button', { name: 'Library Stats' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Transcoding' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Countries' })).toBeInTheDocument()
  })

  it('reports the section that was clicked', async () => {
    const onJump = vi.fn()
    render(<SettingsNav active="stats" onJump={onJump} />)

    await userEvent.click(screen.getByRole('button', { name: 'Transcoding' }))
    expect(onJump).toHaveBeenCalledWith('transcoding')
  })

  it('marks the active section', () => {
    render(<SettingsNav active="dlna" onJump={() => {}} />)
    expect(screen.getByRole('button', { name: 'LAN Sharing (DLNA)' }).className).toContain('text-primary')
    expect(screen.getByRole('button', { name: 'Library Stats' }).className).not.toContain('text-primary')
  })

  it('groups the sections', () => {
    render(<SettingsNav active="stats" onJump={() => {}} />)
    expect(screen.getByText('Overview')).toBeInTheDocument()
    expect(screen.getByText('Data & Storage')).toBeInTheDocument()
    expect(screen.getByText('Library')).toBeInTheDocument()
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
