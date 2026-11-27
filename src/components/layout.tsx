// The app chrome, split by responsibility. This module stays the public entry
// point so existing imports (`@/components/layout`) keep working unchanged.
export { useSidebarNav, type SidebarNav } from './layout/use-sidebar-nav'
export { Sidebar } from './layout/sidebar'
export { MainTabs, type MainTab } from './layout/main-tabs'
export { TopBar } from './layout/topbar'