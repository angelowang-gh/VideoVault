import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configure, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { VideoFile } from '@/lib/types'
import { applyClientContext } from '@/lib/api'
import App from './App'

// This file renders the whole shell and clicks through it several times per
// case, so the default 1s async budget is too tight when the suite runs in
// parallel with coverage collection: the assertions below fail with
// "Unable to find…" while the page is still painting, not because the UI is
// wrong (a serial run passes). Give the async utils room and keep the
// assertions themselves untouched. 3s covered most runs; on the fullest
// parallel coverage passes even that tripped occasionally (4 of 16 in one
// run, zero in the next), so the budget now sits at 6s.
configure({ asyncUtilTimeout: 6000 })

// The shell test drives the real store and layout against a fetch stub, so a
// rendering regression in App/Sidebar/TopBar/VideoGrid fails here without
// pinning any of their internals.
const stub = {
  videos: [] as VideoFile[],
  scanPaths: [] as string[],
  failVideos: false,
  trash: [] as unknown[],
  faces: [] as unknown[],
  tags: [] as unknown[],
  collections: [] as unknown[],
  // A server that neither has a password nor trusts its network shows the
  // first-run security banner on the landing tab.
  lanTrusted: true,
  profiles: [] as Array<{ id: string; name: string; hasPin: boolean; position: number }>,
  currentProfile: 'default',
}

function video(id: string, name: string): VideoFile {
  return {
    id,
    name,
    path: `C:\\Media\\${name}`,
    folder: 'C:\\Media',
    size: 1024,
    extension: 'mp4',
    lastModified: Date.UTC(2024, 4, 1),
    meta: { height: 720, width: 1280 },
    tagIds: [],
    watch: { position: 0, watched: false },
  } as unknown as VideoFile
}

function ok(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ success: true, data }) }
}

function route(url: string) {
  const parsed = new URL(url, 'http://localhost')
  const usingQuery = parsed.searchParams.get('searchQuery')?.trim().toLowerCase()
  switch (parsed.pathname) {
    case '/api/videos': {
      if (stub.failVideos) throw new Error('server unreachable')
      const videos = usingQuery
        ? stub.videos.filter(v => v.name.toLowerCase().includes(usingQuery))
        : stub.videos
      // Rows answer as the current member; the member switch case gives the
      // second member a resume position on the first clip.
      const rows = videos.map(v => (stub.currentProfile === 'p2' && v.id === 'v1'
        ? { ...v, watch: { ...v.watch, position: 60 } }
        : v))
      return { videos: rows, total: videos.length, nextCursor: null }
    }
    case '/api/profiles': return { profiles: stub.profiles, current: stub.currentProfile }
    case '/api/profiles/switch':
      stub.currentProfile = 'p2'
      return { current: 'p2', name: 'Bea' }
    case '/api/videos/v1': return stub.videos[0] ?? null
    case '/api/scan-paths': return stub.scanPaths
    // Always an object on the server; the folders section indexes it by path,
    // and the `null` fallback below would crash it the moment the panel stays
    // mounted long enough to receive the answer.
    case '/api/scan-paths/defaults': return {}
    case '/api/faces': return { clusters: stub.faces, processedVideoIds: [] }
    case '/api/tags': return stub.tags
    case '/api/collections': return stub.collections
    case '/api/trash': return { items: stub.trash }
    case '/api/countries':
    case '/api/scenes':
    case '/api/persons': return []
    case '/api/library-version':
      return {
        structureVersion: 1, metaVersion: 1, collectionsVersion: 1,
        local: true, capability: 'manager', managerPasswordEnabled: false,
        hasPassword: false, dlnaEnabled: false, bindLoopback: false, lanTrusted: stub.lanTrusted,
      }
    case '/api/videos/convert-queue':
      return { running: false, pending: [], current: null, failed: [] }
    default: return null
  }
}

beforeEach(() => {
  window.history.replaceState({}, '', '/')
  stub.videos = []
  stub.scanPaths = []
  stub.failVideos = false
  stub.trash = []
  stub.lanTrusted = true
  stub.profiles = [
    { id: 'default', name: 'Alex', hasPin: false, position: 0 },
    { id: 'p2', name: 'Bea', hasPin: false, position: 1 },
  ]
  stub.currentProfile = 'default'
  // main.tsx normally applies the client context before App mounts; the shell
  // test renders App directly, so the tabs that need manager rights are
  // unlocked explicitly where a case asks for them.
  applyClientContext(false, 'viewer')
  // A case that follows the security banner dismisses it; the flag outlives the case.
  localStorage.removeItem('videovault-security-banner-dismissed')
  // jsdom has no layout, and the settings panel scrolls a deep-linked section into view.
  Object.defineProperty(window.HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => ok(route(String(input)))))
})

describe('App shell', () => {
  it('renders navigation, the skip link and the first-run onboarding', async () => {
    render(<App />)

    expect(await screen.findByRole('heading', { name: 'Welcome to VideoVault' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Skip to content' })).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toBeInTheDocument()
    for (const name of ['Videos', 'People', 'Tags', 'Collections', 'History']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Choose folder…' })).toBeInTheDocument()
  })

  it('explains an empty library once a folder is configured', async () => {
    stub.scanPaths = ['C:\\Media']
    render(<App />)

    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Welcome to VideoVault' })).not.toBeInTheDocument()
  })

  it('counts the loaded library and filters it from the search box', async () => {
    stub.scanPaths = ['C:\\Media']
    stub.videos = [video('v1', 'Sunrise.mp4'), video('v2', 'Night Drive.mp4')]
    render(<App />)

    // The sidebar total is outside the virtualized list, so it reflects the
    // server-side search result without depending on row measurement in jsdom.
    expect(await screen.findByText('2 videos')).toBeInTheDocument()

    await userEvent.type(screen.getByRole('textbox'), 'night')
    expect(await screen.findByText('1 videos')).toBeInTheDocument()

    await userEvent.type(screen.getByRole('textbox'), 'zzz')
    expect(await screen.findByText('No results for "nightzzz"')).toBeInTheDocument()
  })

  it('surfaces a failed first load and retries in place', async () => {
    stub.failVideos = true
    stub.scanPaths = ['C:\\Media']
    render(<App />)

    const banner = await screen.findByText(/Could not load the library: server unreachable/)
    expect(banner).toBeInTheDocument()

    stub.failVideos = false
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(screen.queryByText(/Could not load the library/)).not.toBeInTheDocument())
    expect(screen.getByText('No videos found in the scanned folders')).toBeInTheDocument()
  })

  it('routes every library tab and comes back to the grid', async () => {
    stub.scanPaths = ['C:\\Media']
    render(<App />)
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'People' }))
    expect(await screen.findByText('No faces detected yet')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Tags' }))
    expect(await screen.findByText('No tags yet')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Collections' }))
    expect(await screen.findByText('No collections yet')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'History' }))
    expect(await screen.findByText('No play history yet')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Videos' }))
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
  })

  it('offers the trash tab only while the recycle bin holds records', async () => {
    // The bin lists the original paths of deleted files and is host-only on
    // the server; the store asks for it as the host and as nobody else.
    applyClientContext(true, 'host')
    stub.scanPaths = ['C:\\Media']
    stub.trash = [{ id: 't1', name: 'Old.mp4', path: 'C:\\Media\\Old.mp4', size: 1024, deletedAt: 1_700_000_000_000, kind: 'video' }]
    render(<App />)

    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Trash' })).toBeInTheDocument()
  })

  it('never asks for the trash list as a LAN client, so the trash tab stays away', async () => {
    // The default context is a LAN viewer.
    stub.scanPaths = ['C:\\Media']
    stub.trash = [{ id: 't1', name: 'Old.mp4', path: 'C:\\Media\\Old.mp4', size: 1024, deletedAt: 1_700_000_000_000, kind: 'video' }]
    render(<App />)
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()

    expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('/api/trash'))).toBe(false)
    expect(screen.queryByRole('button', { name: 'Trash' })).not.toBeInTheDocument()
  })

  // The switch used to reload the page. It now re-reads the grid in place, so
  // what the user had set up is still there afterwards — the open multi-select
  // among it, which a reload always lost.
  it('switches member in place and keeps the filter, the query and the open selection', async () => {
    applyClientContext(true, 'host')
    stub.scanPaths = ['C:\\Media']
    stub.videos = [video('v1', 'Sunrise.mp4'), video('v2', 'Night Drive.mp4')]
    window.history.replaceState({}, '', '/?searchQuery=sun')
    render(<App />)
    expect(await screen.findByText('1 videos')).toBeInTheDocument()
    // Let the query mode's debounced head fetch land before counting reads.
    await new Promise(resolve => setTimeout(resolve, 400))
    // Alex has not started the clip, so there is nothing to continue.
    expect(screen.queryByTitle('Videos you did not finish, most recently played first')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Select' }))
    expect(await screen.findByText(/^Selected \d+$/)).toBeInTheDocument()
    const reads = () => vi.mocked(fetch).mock.calls.filter(([input]) => {
      const url = String(input)
      return url.includes('/api/videos') && url.includes('searchQuery=sun')
    }).length
    const before = reads()

    await userEvent.click(await screen.findByTitle(/Current member/))
    await userEvent.click(await screen.findByRole('menuitem', { name: /Bea/ }))

    // The same query is read again, and the page answers as Bea from now on:
    // she left this clip a minute in, so it is under Continue Watching.
    await waitFor(() => expect(reads()).toBe(before + 1))
    expect(await screen.findByTitle('Videos you did not finish, most recently played first')).toHaveTextContent('1')
    expect(screen.getByTitle(/Current member/)).toHaveTextContent('Bea')
    // What was on the page before the switch is still on it.
    expect(new URLSearchParams(window.location.search).get('searchQuery')).toBe('sun')
    expect(screen.getByRole('textbox')).toHaveValue('sun')
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/^Selected \d+$/)).toBeInTheDocument()
    expect(screen.getByText('1 videos')).toBeInTheDocument()
  })

  it('opens the settings tab from the top bar and returns to the previous tab', async () => {
    stub.scanPaths = ['C:\\Media']
    render(<App />)
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Add Folder' }))
    expect(await screen.findByRole('button', { name: 'Close settings' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Close settings' }))
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close settings' })).not.toBeInTheDocument()
  })

  // The panel only reads `?settings=` once it is mounted, so the page is what
  // has to open it for a link. It used to strip the link instead whenever the
  // panel was closed — including the moment a deep link loaded — which is why
  // the link never worked outside the panel's own test.
  it('opens a deep-linked settings section on a cold start, and drops the link once the panel closes', async () => {
    window.history.replaceState({}, '', '/?settings=access')
    stub.scanPaths = ['C:\\Media']
    render(<App />)

    expect(await screen.findByRole('heading', { name: 'Access Password' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument()
    expect(new URLSearchParams(window.location.search).get('settings')).toBe('access')

    // Leaving through the tab strip is a close too: a refresh must not reopen it.
    await userEvent.click(screen.getByRole('button', { name: 'Videos' }))
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
    expect(new URLSearchParams(window.location.search).has('settings')).toBe(false)
  })

  it('links the first-run security banner to the Access Password section', async () => {
    stub.lanTrusted = false
    stub.scanPaths = ['C:\\Media']
    render(<App />)
    await screen.findByText('No videos found in the scanned folders')

    await userEvent.click(screen.getByRole('button', { name: 'Set a password' }))
    expect(await screen.findByRole('heading', { name: 'Access Password' })).toBeInTheDocument()
    expect(new URLSearchParams(window.location.search).get('settings')).toBe('access')
  })

  // After a visit to settings that ended through the tab strip, the panel is
  // still flagged open — only hidden — so `showSettings` does not change when
  // an entry point asks for it again. The link is what brings it back.
  it('brings the panel back for the security banner after the user left settings through the tab strip', async () => {
    stub.lanTrusted = false
    stub.scanPaths = ['C:\\Media']
    render(<App />)
    await screen.findByText('No videos found in the scanned folders')

    await userEvent.click(screen.getByRole('button', { name: 'Add Folder' }))
    await screen.findByRole('button', { name: 'Close settings' })
    await userEvent.click(screen.getByRole('button', { name: 'Videos' }))
    await screen.findByText('No videos found in the scanned folders')
    expect(screen.getByRole('button', { name: 'Close settings' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Set a password' }))
    expect(await screen.findByRole('heading', { name: 'Access Password' })).toBeInTheDocument()
    expect(new URLSearchParams(window.location.search).get('settings')).toBe('access')
  })

  it('jumps from a person, a tag and a collection back to the filtered grid', async () => {
    stub.scanPaths = ['C:\\Media']
    stub.videos = [video('v1', 'Sunrise.mp4')]
    stub.faces = [{ id: 'c1', name: 'Ada', faceCount: 1, videoIds: ['v1'], repFaceUrl: '/a.jpg' }]
    stub.tags = [{ id: 't1', name: 'Trip', color: '#38bdf8' }]
    stub.collections = [{ id: 'col1', name: 'Trip list', createdAt: 0, items: [{ videoId: 'v1', addedAt: 0 }] }]
    render(<App />)
    // "Add Folder" is rendered by the landing tab's top bar only, so its
    // presence proves a filter jump landed back on the grid.
    await screen.findByRole('button', { name: 'Add Folder' })

    await userEvent.click(screen.getByRole('button', { name: 'People' }))
    await userEvent.click(await screen.findByText('Ada'))
    await screen.findByRole('button', { name: 'Add Folder' })

    // Tab names collide with the sidebar entries once tags exist, so the strip
    // is located through the landing tab and then queried inside it.
    const tabStrip = screen.getByRole('button', { name: 'Videos' }).parentElement as HTMLElement
    await userEvent.click(within(tabStrip).getByRole('button', { name: 'Tags' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Filter videos by tag Trip' }))
    await screen.findByRole('button', { name: 'Add Folder' })

    await userEvent.click(within(tabStrip).getByRole('button', { name: 'Collections' }))
    await userEvent.click((await screen.findAllByText('Trip list'))[0])
    await screen.findByRole('button', { name: 'Add Folder' })
  })

  it('routes the duplicates tab and crosses there from cleanup', async () => {
    applyClientContext(true, 'manager')
    stub.scanPaths = ['C:\\Media']
    render(<App />)
    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Duplicates' }))
    expect(await screen.findByText('No identical files found.')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Cleanup' }))
    await userEvent.click(await screen.findByRole('button', { name: /Review in Duplicates/ }))
    expect(await screen.findByText('No identical files found.')).toBeInTheDocument()
  })

  it('renders the trash page itself while records exist', async () => {
    applyClientContext(true, 'host')
    stub.scanPaths = ['C:\\Media']
    stub.trash = [{ id: 't1', name: 'Old.mp4', path: 'C:\\Media\\Old.mp4', size: 1024, deletedAt: 1_700_000_000_000, kind: 'video' }]
    render(<App />)

    await userEvent.click(await screen.findByRole('button', { name: 'Trash' }))
    expect(await screen.findByRole('heading', { name: 'Trash' })).toBeInTheDocument()
  })

  it('mounts the deep-linked player route with its own chrome', async () => {
    window.history.replaceState({}, '', '/video/v1')
    stub.videos = [video('v1', 'Sunrise.mp4')]
    render(<App />)

    // The player page is a separate route with its own Suspense boundary and
    // toast container; the header's icon-only back button identifies it.
    expect(await screen.findByRole('button', { name: 'Back' })).toBeInTheDocument()
  })
})
