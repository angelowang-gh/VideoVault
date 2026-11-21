// PWA install promotion: the browser fires `beforeinstallprompt` exactly once
// when the installation criteria are met; capturing it lets the settings page
// offer an explicit "Install this app" button instead of relying on the
// browser's own (easily missed) address-bar icon. iOS Safari has no such
// event — there the button simply never appears and users install through
// "Add to Home Screen" as before.

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

let deferred: BeforeInstallPromptEvent | null = null
const listeners = new Set<() => void>()

export function captureInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event: Event) => {
    event.preventDefault()
    deferred = event as BeforeInstallPromptEvent
    listeners.forEach(listener => listener())
  })
  window.addEventListener('appinstalled', () => {
    deferred = null
    listeners.forEach(listener => listener())
  })
}

export function canInstall(): boolean {
  return deferred !== null
}

export async function promptInstall(): Promise<'accepted' | 'dismissed' | null> {
  const event = deferred
  if (!event) return null
  deferred = null
  try {
    await event.prompt()
    const choice = await event.userChoice
    listeners.forEach(listener => listener())
    return choice.outcome
  } catch {
    return null
  }
}

export function onInstallAvailabilityChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
