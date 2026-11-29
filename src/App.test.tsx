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
// assertions themselves untouched.
configure({ asyncUtilTimeout: 3000 })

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
      return { videos, total: videos.length, nextCursor: null }
    }
    case '/api/videos/v1': return stub.videos[0] ?? null
    case '/api/scan-paths': return stub.scanPaths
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
        hasPassword: false, dlnaEnabled: false, bindLoopback: false, lanTrusted: true,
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
  // main.tsx normally applies the client context before App mounts; the shell
  // test renders App directly, so the tabs that need manager rights are
  // unlocked explicitly where a case asks for them.
  applyClientContext(false, 'viewer')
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
    stub.scanPaths = ['C:\\Media']
    stub.trash = [{ id: 't1', name: 'Old.mp4', path: 'C:\\Media\\Old.mp4', size: 1024, deletedAt: 1_700_000_000_000, kind: 'video' }]
    render(<App />)

    expect(await screen.findByText('No videos found in the scanned folders')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Trash' })).toBeInTheDocument()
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
