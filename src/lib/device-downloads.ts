// "Download to device" hands the file to the browser, which puts it in the
// device's Downloads folder. A web app cannot read that folder: it cannot
// list what landed there, play it or remove it. So this registry is not a
// list of files — it is the note VideoVault keeps of the downloads started
// from this browser, so Settings can show what was taken and offer it again.
// Every copy saved by an older build stays as it is; nothing else reads this.

const KEY = 'videovault-device-downloads'
const LIMIT = 50

export interface DeviceDownload {
  videoId: string
  name: string
  size: number
  startedAt: number
}

export function listDeviceDownloads(): DeviceDownload[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is DeviceDownload =>
      !!entry && typeof entry === 'object'
      && typeof (entry as DeviceDownload).videoId === 'string'
      && typeof (entry as DeviceDownload).name === 'string')
  } catch {
    return []
  }
}

// A download is noted when it starts, not when it finishes: the page never
// learns whether the browser saved the file or the user cancelled the prompt.
export function recordDeviceDownload(video: { id: string; name: string; size: number }): void {
  try {
    const rest = listDeviceDownloads().filter(entry => entry.videoId !== video.id)
    const entries = [{ videoId: video.id, name: video.name, size: video.size, startedAt: Date.now() }, ...rest].slice(0, LIMIT)
    localStorage.setItem(KEY, JSON.stringify(entries))
  } catch { /* private mode: the note is a convenience, never a requirement */ }
}

export function forgetDeviceDownload(videoId: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(listDeviceDownloads().filter(entry => entry.videoId !== videoId)))
  } catch { /* private mode */ }
}
