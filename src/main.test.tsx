import { beforeEach, describe, expect, it, vi } from 'vitest'

// main.tsx runs its boot sequence on import, so every collaborator is stubbed
// and the module is re-evaluated per scenario with vi.resetModules().
const mocks = vi.hoisted(() => ({
  createRoot: vi.fn(),
  render: vi.fn(),
  getLibraryVersion: vi.fn(),
  applyClientContext: vi.fn(),
  guessLocalClient: vi.fn(),
  captureInstallPrompt: vi.fn(),
  warmPinyin: vi.fn(),
}))

vi.mock('react-dom/client', () => ({ default: { createRoot: mocks.createRoot } }))
vi.mock('./App', () => ({ default: () => null }))
vi.mock('./components/error-boundary', () => ({
  ErrorBoundary: ({ children }: { children: unknown }) => children,
}))
vi.mock('./lib/api', () => ({
  api: { getLibraryVersion: (...args: unknown[]) => mocks.getLibraryVersion(...args) },
  applyClientContext: (...args: unknown[]) => mocks.applyClientContext(...args),
  guessLocalClient: (...args: unknown[]) => mocks.guessLocalClient(...args),
}))
vi.mock('./lib/pwa-install', () => ({
  captureInstallPrompt: (...args: unknown[]) => mocks.captureInstallPrompt(...args),
}))
vi.mock('./lib/pinyin', () => ({
  warmPinyin: (...args: unknown[]) => mocks.warmPinyin(...args),
}))
vi.mock('./index.css', () => ({}))

function mountShell() {
  document.body.innerHTML = ''
  const boot = document.createElement('div')
  boot.id = 'boot'
  const root = document.createElement('div')
  root.id = 'root'
  document.body.append(boot, root)
  return { boot, root }
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.createRoot.mockReturnValue({ render: mocks.render })
  mocks.guessLocalClient.mockReturnValue({ local: true, capability: 'full' })
})

async function boot() {
  const shell = mountShell()
  await import('./main')
  await vi.waitFor(() => expect(mocks.render).toHaveBeenCalled())
  return shell
}

describe('main.tsx boot', () => {
  it('applies the server-reported capability before the first render', async () => {
    mocks.getLibraryVersion.mockResolvedValue({
      local: false, capability: 'viewer', hasPassword: true, dlnaEnabled: false, bindLoopback: false, lanTrusted: false,
    })
    const { boot: skeleton, root } = await boot()

    expect(mocks.captureInstallPrompt).toHaveBeenCalled()
    expect(mocks.applyClientContext).toHaveBeenCalledWith(false, 'viewer', {
      hasPassword: true, dlnaEnabled: false, bindLoopback: false, lanTrusted: false,
    })
    // The static skeleton is handed off explicitly, and the app mounts on #root.
    expect(skeleton.isConnected).toBe(false)
    expect(mocks.createRoot).toHaveBeenCalledWith(root)
    expect(mocks.render).toHaveBeenCalledTimes(1)
    expect(mocks.guessLocalClient).not.toHaveBeenCalled()
  })

  it('falls back to the hostname guess when the status call fails', async () => {
    mocks.getLibraryVersion.mockRejectedValue(new Error('timeout'))
    const { root } = await boot()

    expect(mocks.applyClientContext).toHaveBeenCalledWith({ local: true, capability: 'full' })
    expect(mocks.createRoot).toHaveBeenCalledWith(root)
    expect(mocks.render).toHaveBeenCalledTimes(1)
  })

  it('warms the pinyin chunk off the critical path, after the shell renders', async () => {
    mocks.getLibraryVersion.mockResolvedValue({
      local: true, capability: 'full', hasPassword: false, dlnaEnabled: false, bindLoopback: true, lanTrusted: false,
    })
    await boot()

    // The ~317 KB dictionary is a separate async chunk: it loads without
    // blocking the first screen, and the app is already mounted when it lands.
    await vi.waitFor(() => expect(mocks.warmPinyin).toHaveBeenCalled())
    expect(mocks.render).toHaveBeenCalledTimes(1)
  })
})