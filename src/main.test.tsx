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
  warmPinyinWhenIdle: vi.fn(),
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
  warmPinyinWhenIdle: (...args: unknown[]) => mocks.warmPinyinWhenIdle(...args),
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

  it('asks for the pinyin dictionary only after the first render, never while the first screen is still booting', async () => {
    let reportVersion!: (value: unknown) => void
    // The status call is held: this is the window in which the first screen
    // is still on its way.
    mocks.getLibraryVersion.mockReturnValue(new Promise(resolve => { reportVersion = resolve }))
    const shell = mountShell()
    await import('./main')
    await Promise.resolve()
    expect(mocks.warmPinyinWhenIdle).not.toHaveBeenCalled()
    expect(mocks.render).not.toHaveBeenCalled()

    reportVersion({
      local: true, capability: 'full', hasPassword: false, dlnaEnabled: false, bindLoopback: true, lanTrusted: false,
    })
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalled())

    // ~287 KB in their own async chunk, asked for once, after the app is mounted.
    expect(mocks.warmPinyinWhenIdle).toHaveBeenCalledTimes(1)
    expect(mocks.warmPinyinWhenIdle.mock.invocationCallOrder[0])
      .toBeGreaterThan(mocks.render.mock.invocationCallOrder[0])
    expect(shell.boot.isConnected).toBe(false)
  })
})