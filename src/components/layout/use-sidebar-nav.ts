import { useState, useCallback } from 'react'

// --- Sidebar navigation state (desktop collapse + mobile drawer) ---

export interface SidebarNav {
  /** Desktop only: the sidebar is collapsed to zero width. */
  collapsed: boolean
  toggleCollapsed: () => void
  /** Mobile only: the sidebar is open as a floating drawer. */
  mobileOpen: boolean
  openMobile: () => void
  closeMobile: () => void
}

export function useSidebarNav(): SidebarNav {
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem('videovault-sidebar-collapsed') === '1' } catch { return false }
  })
  const [mobileOpen, setMobileOpen] = useState(false)
  const toggleCollapsed = useCallback(() => {
    setCollapsed(prev => {
      try { localStorage.setItem('videovault-sidebar-collapsed', prev ? '0' : '1') } catch { /* private mode */ }
      return !prev
    })
  }, [])
  const openMobile = useCallback(() => setMobileOpen(true), [])
  const closeMobile = useCallback(() => setMobileOpen(false), [])
  return { collapsed, toggleCollapsed, mobileOpen, openMobile, closeMobile }
}