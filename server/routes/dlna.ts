import dgram from 'dgram'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import express from 'express'
import { app, PORT } from '../app'
import { loadData, readLibrarySnapshotRows, getSettingValue, persistSettingScalar, getWatchState, getProfileMeta, DEFAULT_PROFILE_ID } from '../core/data'
import { hasPassword } from '../core/auth'
import { getLibraryVersion, lookupVideoRaw, scanPathsHealthCached } from '../core/scan'
import { v4 as uuidv4 } from 'uuid'

// --- DLNA/UPnP MediaServer ---
// Lets DLNA renderers (smart TVs, consoles, media boxes) browse and play the
// library with zero client install. Hand-rolled minimal stack instead of a
// dependency: SSDP discovery is ~80 lines, and the only SOAP action renderers
// actually require is ContentDirectory Browse — everything else (HTTP range
// streaming, remux twins, thumbnails) the normal routes already provide.
// Discovery only runs in the real server (the start happens in the listen
// callback); the HTTP side is testable on its own.

const SSDP_MULTICAST_ADDR = '239.255.255.250'
const SSDP_PORT = 1900
const DLNA_MAX_AGE_S = 1800
const SERVER_PRODUCT = 'VideoVault/0.1 UPnP/1.0'
const MEDIA_SERVER_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1'
const CONTENT_DIRECTORY_TYPE = 'urn:schemas-upnp-org:service:ContentDirectory:1'
const CONNECTION_MANAGER_TYPE = 'urn:schemas-upnp-org:service:ConnectionManager:1'

const DLNA_MIME: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mov: 'video/quicktime', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', webm: 'video/webm',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', ts: 'video/mp2t', '3gp': 'video/3gpp',
}

// When DLNA sharing is off, the whole HTTP surface (descriptions, Browse,
// events) answers 404 — a disabled MediaServer must not half-exist for anyone
// who learned the URL while it was on. The same applies while an access
// password is set: DLNA cannot authenticate, so it must not leak the library
// around the gate.
app.use('/dlna', (_req, res, next) => {
  if (loadData().dlnaEnabled !== false && !hasPassword()) { next(); return }
  res.status(404).json({ success: false, error: 'DLNA sharing is disabled' })
})

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, ch => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  }[ch] as string))
}

// SOAP bodies are XML: field values may carry entities a strict stack added.
function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

function formatUpnpDuration(seconds: number): string {
  if (!(seconds > 0)) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function requestBaseUrl(req: express.Request): string {
  const host = req.headers.host
  if (typeof host === 'string' && host.length > 0) return `http://${host}`
  const local = (req.socket.localAddress ?? '127.0.0.1').replace(/^::ffff:/, '')
  const literal = local.includes(':') ? `[${local}]` : local
  return `http://${literal}:${PORT}`
}

function dlnaFriendlyName(): string {
  return `VideoVault (${os.hostname().split('.')[0]})`
}

// LAN IPv4 addresses of this host, shared by the DLNA announcements and the
// Chromecast sender (a cast URL pointing at "localhost" would leave the
// Chromecast device unable to reach the media).
function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(entry => entry && entry.family === 'IPv4' && !entry.internal)
    .map(entry => entry!.address)
}

// Cast senders need a device-reachable absolute URL for the media.
app.get('/api/lan-addresses', (_req, res) => {
  res.json({ success: true, data: { addresses: lanAddresses() } })
})

// --- Content tree ---
// 0 = root; p<path-hash> = one scan path; d<path-hash>:<encoded relative dir> =
// virtual subfolder. Ids hash the scan path instead of its position in the
// "currently available paths" list: an unplugged drive used to shift every
// later index, so a TV's cached container silently pointed at a different
// folder's content. The relative path is still URL-encoded inside the id, so
// no separator can collide and traversal attempts fail decoding into a guard.

// FNV-1a over the absolute path, case-folded on Windows the same way the rest
// of the library compares paths. Two independent 32-bit passes are joined, so
// the id is 64 bits wide: with a single pass a collision made the second
// scan path permanently invisible (the resolver always picked the first match).
function fnv1a32(canonical: string, seed: number): number {
  let hash = seed >>> 0
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function canonicalScanPath(scanPath: string): string {
  return process.platform === 'win32'
    ? path.resolve(scanPath).toLowerCase()
    : path.resolve(scanPath)
}

function scanPathKey(scanPath: string): string {
  const canonical = canonicalScanPath(scanPath)
  // Fixed width keeps the two halves unambiguous when concatenated.
  return fnv1a32(canonical, 0x811c9dc5).toString(36).padStart(7, '0')
    + fnv1a32(canonical, 0x9e3779b9).toString(36).padStart(7, '0')
}

// The previous release keyed containers with the bare 32-bit hash. TVs cache
// container ids indefinitely, so those ids must keep resolving for a release.
function legacyScanPathKey(scanPath: string): string {
  return fnv1a32(canonicalScanPath(scanPath), 0x811c9dc5).toString(36)
}

// Resolve against the configured list, not the available list: a cached id for
// a temporarily offline path must map back to that path so the client sees an
// explicit "no such container" instead of another folder's content.
function scanPathForKey(key: string): string | null {
  const scanPaths = loadData().scanPaths
  for (const scanPath of scanPaths) {
    if (scanPathKey(scanPath) === key) return scanPath
  }
  // One-version compatibility with the 32-bit scheme. A collision here is
  // ambiguous, so it resolves to nothing instead of another folder's content.
  const legacy = scanPaths.filter(scanPath => legacyScanPathKey(scanPath) === key)
  return legacy.length === 1 ? legacy[0] : null
}

// The first stable-id release still cached `p<index>` / `d<index>:<relDir>`
// from the older positional scheme. Those TVs would otherwise get 710 for
// every cached container until power-cycled.
function legacyIndexScanPath(index: number): string | null {
  const scanPaths = loadData().scanPaths
  // Positional ids must keep mapping to the same root, so the configured order
  // is preserved; only availability comes from the shared health cache instead
  // of a synchronous stat of every root on each cached-id Browse.
  const available = availableScanPaths(scanPaths)
  return scanPaths.filter(scanPath => available.has(scanPath))[index] ?? null
}

function resolveScanPathKey(key: string): string | null {
  const resolved = scanPathForKey(key)
  if (resolved) return resolved
  // Old positional ids were plain decimal indexes.
  return /^\d+$/.test(key) ? legacyIndexScanPath(Number(key)) : null
}

interface ResolvedContainer { scanPath: string; relDir: string }
type VirtualKey = 'unwatched' | 'favorites' | 'collections'
type Browsable =
  | { kind: 'root' }
  | { kind: 'container' } & ResolvedContainer
  | { kind: 'virtual'; key: VirtualKey }
  | { kind: 'collection'; id: string }
  | { kind: 'item'; videoId: string }

function resolveBrowsable(rawId: string): Browsable | null {
  const id = rawId === '0' ? '0' : decodeURIComponent(rawId)
  if (id === '0') return { kind: 'root' }
  if (/^v_[a-z0-9]{1,16}$/.test(id)) return { kind: 'item', videoId: id }
  const folder = /^p([a-z0-9]+)$/.exec(id)
  if (folder) {
    const scanPath = resolveScanPathKey(folder[1])
    return scanPath ? { kind: 'container', scanPath, relDir: '' } : null
  }
  const dir = /^d([a-z0-9]+):(.+)$/.exec(id)
  if (dir) {
    const scanPath = resolveScanPathKey(dir[1])
    if (!scanPath) return null
    const relDir = dir[2]
    const segments = relDir.split('/')
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null
    return { kind: 'container', scanPath, relDir }
  }
  const virtual = /^virtual:(unwatched|favorites|collections)$/.exec(id)
  if (virtual) return { kind: 'virtual', key: virtual[1] as VirtualKey }
  const collection = /^collection:(.+)$/.exec(id)
  if (collection) return { kind: 'collection', id: collection[1] }
  return null
}

// Availability comes from the shared, briefly cached scan health. The root
// browse used to statSync every path again for every child container (N²
// synchronous stats on a network drive); one health snapshot per Browse keeps
// the answer consistent and off the request's hot path.
function availableScanPaths(scanPaths: string[]): Set<string> {
  return new Set(scanPathsHealthCached(scanPaths)
    .filter(entry => entry.status === 'online')
    .map(entry => entry.path))
}

interface TreeEntry { videoId: string; name: string; size: number; segments: string[] }

function libraryEntries(scanPath: string, snapshotRows: SnapshotRows): TreeEntry[] {
  const entries: TreeEntry[] = []
  for (const [videoId, row] of Object.entries(snapshotRows)) {
    let rel: string
    try { rel = path.relative(scanPath, row.path) } catch { continue }
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    entries.push({ videoId, name: row.name, size: row.size, segments: rel.split(path.sep) })
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name))
}

// Children of a container: the videos directly inside plus one container per
// distinct next-level subfolder.
function browseContainerChildren(scanPath: string, relDir: string, snapshotRows: SnapshotRows): { subFolders: string[]; videos: TreeEntry[] } {
  const depth = relDir ? relDir.split('/').length : 0
  const subFolders = new Set<string>()
  const videos: TreeEntry[] = []
  for (const entry of libraryEntries(scanPath, snapshotRows)) {
    if (entry.segments.length < depth) continue
    if (relDir && entry.segments.slice(0, depth).join('/') !== relDir) continue
    if (entry.segments.length === depth + 1) {
      // A video directly inside this container: its last segment is the file.
      videos.push(entry)
    } else {
      subFolders.add(entry.segments[depth])
    }
  }
  videos.sort((a, b) => a.name.localeCompare(b.name))
  return { subFolders: [...subFolders].sort((a, b) => a.localeCompare(b)), videos }
}

function containerId(scanPath: string, relDir: string): string {
  const key = scanPathKey(scanPath)
  return relDir ? `d${key}:${encodeURIComponent(relDir)}` : `p${key}`
}

function containerXml(id: string, parentId: string, title: string, childCount: number): string {
  return [
    `<container id="${escapeXml(id)}" parentID="${escapeXml(parentId)}" childCount="${childCount}" restricted="1">`,
    `<dc:title>${escapeXml(title)}</dc:title>`,
    '<upnp:class>object.container.storageFolder</upnp:class>',
    '</container>',
  ].join('')
}

function itemXml(videoId: string, name: string, size: number, extension: string, parentId: string, base: string): string {
  const container = extension.toLowerCase()
  const mime = DLNA_MIME[container] || 'video/mp4'
  const meta = loadData().videoMeta[videoId]
  const duration = formatUpnpDuration(meta?.duration ?? 0)
  const resAttrs = [
    `protocolInfo="http-get:*:${mime}:*"`,
    `size="${size}"`,
    duration ? `duration="${duration}"` : '',
    meta?.width && meta?.height ? `resolution="${meta.width}x${meta.height}"` : '',
  ].filter(Boolean).join(' ')
  const resources = [
    `<res ${resAttrs}>${escapeXml(`${base}/video-stream/${videoId}`)}</res>`,
  ]
  // Renderers that cannot open the original container (MKV/AVI/WMV...) get a
  // second resource: the same file remuxed to MP4 on first request and cached
  // afterwards. The list order is a hint, not a promise — a TV picks whichever
  // protocolInfo it understands, so both point at the identical video.
  if (container !== 'mp4' && container !== 'm4v') {
    const remuxDuration = duration ? ` duration="${duration}"` : ''
    resources.push(
      `<res protocolInfo="http-get:*:video/mp4:*"${remuxDuration}>${escapeXml(`${base}/video-stream/${videoId}?remux=1`)}</res>`,
    )
  }
  return [
    `<item id="${escapeXml(videoId)}" parentID="${escapeXml(parentId)}" restricted="1">`,
    `<dc:title>${escapeXml(name)}</dc:title>`,
    '<upnp:class>object.item.videoItem.movie</upnp:class>',
    `<upnp:albumArtURI>${escapeXml(`${base}/api/thumbnails/${videoId}`)}</upnp:albumArtURI>`,
    ...resources,
    '</item>',
  ].join('')
}

const DIDL_HEADER = '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'

// Snapshot lookup for virtual containers: items only need name/size/extension
// here, and play-time lookups re-validate against the live library anyway.
// Every helper below takes the caller's snapshot rows: browse() reads the
// table exactly once per Browse — re-reading it per entry (an 8000-item
// container meant ~8000 full SELECTs) made large libraries unusable on TVs.
type SnapshotRows = ReturnType<typeof readLibrarySnapshotRows>

function snapshotEntry(videoId: string, snapshotRows: SnapshotRows): { name: string; size: number; extension: string } | null {
  const row = snapshotRows[videoId]
  if (!row) return null
  return { name: row.name, size: row.size, extension: path.extname(row.name).slice(1) }
}

function virtualVideoIds(key: Exclude<VirtualKey, 'collections'>, snapshotRows: SnapshotRows): string[] {
  const data = loadData()
  const rows = snapshotRows
  // DLNA renderers cannot pick a household profile, so the host chooses which
  // member's watch state and favorites the TV browses (default: the built-in
  // profile). The setting lives outside AppData so older databases need no
  // migration.
  const profileId = getSettingValue('dlnaProfileId', DEFAULT_PROFILE_ID)
  const ids: string[] = []
  for (const videoId of Object.keys(rows)) {
    const watched = getWatchState(data, profileId, videoId)?.watched === true
    const favorite = getProfileMeta(data, profileId, videoId)?.favorite
      ?? data.videoMeta[videoId]?.favorite === true
    if (key === 'unwatched' ? !watched : favorite) {
      ids.push(videoId)
    }
  }
  return ids.sort((a, b) => rows[a].name.localeCompare(rows[b].name))
}

function containerChildrenCount(scanPath: string, relDir: string, snapshotRows: SnapshotRows): number {
  const { subFolders, videos } = browseContainerChildren(scanPath, relDir, snapshotRows)
  return subFolders.length + videos.length
}

function browse(rawId: string, flag: string, startIndex: number, requestedCount: number, base: string): { result: string; returned: number; total: number } {
  const target = resolveBrowsable(rawId)
  if (!target) throw new DlnaBrowseError(710, 'No such container')
  // Exactly one snapshot read and one health snapshot per Browse — every branch
  // below used to re-read the whole table per entry or per child container, and
  // the root re-statted every scan path for every child (see SnapshotRows and
  // availableScanPaths above).
  const snapshotRows = readLibrarySnapshotRows()
  const scanPaths = loadData().scanPaths
  const available = availableScanPaths(scanPaths)
  const children: string[] = []
  if (target.kind === 'root') {
    // Curated views first — TVs bury deep folder trees, so the filters a
    // viewer actually wants sit at the top. Empty ones are omitted.
    const unwatched = virtualVideoIds('unwatched', snapshotRows)
    if (unwatched.length > 0) {
      children.push(containerXml('virtual:unwatched', '0', 'Unwatched', unwatched.length))
    }
    const favorites = virtualVideoIds('favorites', snapshotRows)
    if (favorites.length > 0) {
      children.push(containerXml('virtual:favorites', '0', 'Favorites', favorites.length))
    }
    const collections = loadData().collections
    if (collections.length > 0) {
      children.push(containerXml('virtual:collections', '0', 'Collections', collections.length))
    }
    for (const scanPath of scanPaths) {
      if (!available.has(scanPath)) continue
      children.push(containerXml(containerId(scanPath, ''), '0', path.basename(scanPath), containerChildrenCount(scanPath, '', snapshotRows)))
    }
  } else if (target.kind === 'virtual') {
    if (target.key === 'collections') {
      for (const collection of loadData().collections) {
        children.push(containerXml(`collection:${collection.id}`, 'virtual:collections', collection.name, collection.items.length))
      }
    } else {
      for (const videoId of virtualVideoIds(target.key, snapshotRows)) {
        const entry = snapshotEntry(videoId, snapshotRows)
        if (entry) children.push(itemXml(videoId, entry.name, entry.size, entry.extension, `virtual:${target.key}`, base))
      }
    }
  } else if (target.kind === 'collection') {
    const collection = loadData().collections.find(entry => entry.id === target.id)
    if (!collection) throw new DlnaBrowseError(710, 'No such container')
    for (const item of collection.items) {
      const entry = snapshotEntry(item.videoId, snapshotRows)
      if (entry) children.push(itemXml(item.videoId, entry.name, entry.size, entry.extension, `collection:${collection.id}`, base))
    }
  } else if (target.kind === 'container') {
    if (!available.has(target.scanPath)) throw new DlnaBrowseError(710, 'No such container')
    const scanPath = target.scanPath
    const id = containerId(scanPath, target.relDir)
    const { subFolders, videos } = browseContainerChildren(scanPath, target.relDir, snapshotRows)
    for (const folder of subFolders) {
      const folderRel = target.relDir ? `${target.relDir}/${folder}` : folder
      children.push(containerXml(containerId(scanPath, folderRel), id, folder, containerChildrenCount(scanPath, folderRel, snapshotRows)))
    }
    for (const video of videos) {
      children.push(itemXml(video.videoId, video.name, video.size, path.extname(video.name).slice(1), id, base))
    }
  } else {
    // Items are leaves: DirectChildren answers empty, BrowseMetadata answers
    // the item itself, and an unknown video id is a 710 fault either way.
    const raw = target.kind === 'item' ? lookupVideoRaw(target.videoId) : null
    if (target.kind === 'item' && !raw) throw new DlnaBrowseError(710, 'No such container')
    if (raw && flag === 'BrowseMetadata') {
      children.push(itemXml(raw.id, raw.name, raw.size, raw.extension, '0', base))
    }
  }
  const start = Number.isFinite(startIndex) && startIndex > 0 ? startIndex : 0
  const count = Number.isFinite(requestedCount) && requestedCount > 0 ? requestedCount : children.length
  const page = children.slice(start, start + count)
  return { result: DIDL_HEADER + page.join('') + '</DIDL-Lite>', returned: page.length, total: children.length }
}

class DlnaBrowseError extends Error {
  constructor(public code: number, message: string) { super(message) }
}

// --- Description documents & control endpoints (plain HTTP, always up) ---

function baseFrom(req: express.Request): string {
  return requestBaseUrl(req)
}

app.get('/dlna/device.xml', (req, res) => {
  const base = baseFrom(req)
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>${MEDIA_SERVER_TYPE}</deviceType>
    <friendlyName>${escapeXml(dlnaFriendlyName())}</friendlyName>
    <manufacturer>VideoVault</manufacturer>
    <modelName>VideoVault Media Server</modelName>
    <UDN>uuid:${dlnaUuid}</UDN>
    <serviceList>
      <service>
        <serviceType>${CONTENT_DIRECTORY_TYPE}</serviceType>
        <serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>
        <SCPDURL>/dlna/content-directory.xml</SCPDURL>
        <controlURL>/dlna/control/content-directory</controlURL>
        <eventSubURL>/dlna/events/content-directory</eventSubURL>
      </service>
      <service>
        <serviceType>${CONNECTION_MANAGER_TYPE}</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <SCPDURL>/dlna/connection-manager.xml</SCPDURL>
        <controlURL>/dlna/control/connection-manager</controlURL>
        <eventSubURL>/dlna/events/connection-manager</eventSubURL>
      </service>
    </serviceList>
    <URLBase>${escapeXml(base)}</URLBase>
  </device>
</root>`
  res.type('xml').send(xml)
})

const CONTENT_DIRECTORY_SCPD = `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action><name>Browse</name>
      <argumentList>
        <argument><name>ObjectID</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_ObjectID</relatedStateVariable></argument>
        <argument><name>BrowseFlag</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_BrowseFlag</relatedStateVariable></argument>
        <argument><name>Filter</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Filter</relatedStateVariable></argument>
        <argument><name>StartingIndex</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Index</relatedStateVariable></argument>
        <argument><name>RequestedCount</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>SortCriteria</name><direction>in</direction><relatedStateVariable>A_ARG_TYPE_SortCriteria</relatedStateVariable></argument>
        <argument><name>Result</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Result</relatedStateVariable></argument>
        <argument><name>NumberReturned</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>TotalMatches</name><direction>out</direction><relatedStateVariable>A_ARG_TYPE_Count</relatedStateVariable></argument>
        <argument><name>UpdateID</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument>
      </argumentList>
    </action>
    <action><name>GetSortCapabilities</name>
      <argumentList><argument><name>SortCaps</name><direction>out</direction><relatedStateVariable>SortCapabilities</relatedStateVariable></argument></argumentList>
    </action>
    <action><name>GetSystemUpdateID</name>
      <argumentList><argument><name>Id</name><direction>out</direction><relatedStateVariable>SystemUpdateID</relatedStateVariable></argument></argumentList>
    </action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="yes"><name>SystemUpdateID</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_ObjectID</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_BrowseFlag</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Filter</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Index</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Count</name><dataType>ui4</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_SortCriteria</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>A_ARG_TYPE_Result</name><dataType>string</dataType></stateVariable>
    <stateVariable sendEvents="no"><name>SortCapabilities</name><dataType>string</dataType></stateVariable>
  </serviceStateTable>
</scpd>`

app.get('/dlna/content-directory.xml', (_req, res) => res.type('xml').send(CONTENT_DIRECTORY_SCPD))

const CONNECTION_MANAGER_SCPD = `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList>
    <action><name>GetProtocolInfo</name>
      <argumentList><argument><name>Source</name><direction>out</direction><relatedStateVariable>SourceProtocolInfo</relatedStateVariable></argument></argumentList>
    </action>
  </actionList>
  <serviceStateTable>
    <stateVariable sendEvents="yes"><name>SourceProtocolInfo</name><dataType>string</dataType></stateVariable>
  </serviceStateTable>
</scpd>`

app.get('/dlna/connection-manager.xml', (_req, res) => res.type('xml').send(CONNECTION_MANAGER_SCPD))

// --- SystemUpdateID + eventing ---
// A constant UpdateID told every renderer its cached tree was current forever;
// library changes never reached it. The id now follows the library versions
// (structure, meta and collections all only ever increase) and subscribers get
// the standard UPnP property-change NOTIFY when it moves.
// A plain sum of the three counters collides (0+1+0 == 1+0+0), which would
// swallow the very first meta-only change, so the id is a monotonic counter
// advanced whenever the observed version tuple differs.
// A counter that restarted at 1 on every process start looked "older" to a
// renderer that had already cached the previous value: UPnP clients ignore a
// SystemUpdateID that does not advance, so the first library edits after a
// restart never reached the TV. The last published value is persisted and every
// increment advances past it.
const DLNA_SYSTEM_UPDATE_SETTING = 'dlnaSystemUpdateId'
let dlnaSystemUpdateId = Math.max(1, Math.floor(Number(getSettingValue<number>(DLNA_SYSTEM_UPDATE_SETTING, 1)) || 1))
let seenLibraryVersion = { structureVersion: 0, metaVersion: 0, collectionsVersion: 0 }

function systemUpdateId(): number {
  const version = getLibraryVersion()
  if (version.structureVersion !== seenLibraryVersion.structureVersion
    || version.metaVersion !== seenLibraryVersion.metaVersion
    || version.collectionsVersion !== seenLibraryVersion.collectionsVersion) {
    seenLibraryVersion = version
    dlnaSystemUpdateId++
    try { persistSettingScalar(DLNA_SYSTEM_UPDATE_SETTING, dlnaSystemUpdateId) } catch { /* the next change retries */ }
  }
  return dlnaSystemUpdateId
}

interface DlnaSubscription {
  sid: string
  service: string
  callback: string
  expiresAt: number
  seq: number
}

const dlnaSubscriptions = new Map<string, DlnaSubscription>()
const DLNA_NOTIFY_INTERVAL_MS = 5000
// A living-room renderer needs one or two subscriptions; this cap keeps a LAN
// script from filling the map (and the host's outbound NOTIFY queue) forever.
const DLNA_MAX_SUBSCRIPTIONS = 64

// Notification targets must stay on the local network. SUBSCRIBE is reachable
// from any LAN client, and without this check it turned the host into a timer
// that pushes requests to an arbitrary host:port (including public ones).
function isAllowedNotifyAddress(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost') return true
  const family = net.isIP(host)
  if (family === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 127 || a === 10 || a === 0
      || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 169 && b === 254)
  }
  if (family === 6) {
    return host === '::1' || /^f[cd]/i.test(host) || /^fe[89ab]/i.test(host)
  }
  // Hostnames are not resolved on purpose: a DNS name could point anywhere.
  return false
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function parseSubscriptionTimeout(value: string | string[] | undefined): number {
  const match = /Second-(\d+)/i.exec(headerValue(value) ?? '')
  const seconds = match ? Number(match[1]) : DLNA_MAX_AGE_S
  return Math.min(Math.max(seconds, 60), 86400)
}

function parseSubscriptionCallback(value: string | string[] | undefined): string | null {
  const match = /<([^>]+)>/.exec(headerValue(value) ?? '')
  if (!match) return null
  try {
    const target = new URL(match[1])
    if (target.protocol !== 'http:') return null
    if (!isAllowedNotifyAddress(target.hostname)) return null
    return target.toString()
  } catch {
    return null
  }
}

function sendDlnaNotify(subscription: DlnaSubscription, updateId: number): void {
  let target: URL
  try {
    target = new URL(subscription.callback)
  } catch {
    dlnaSubscriptions.delete(subscription.sid)
    return
  }
  if (target.protocol !== 'http:' || !isAllowedNotifyAddress(target.hostname)) {
    dlnaSubscriptions.delete(subscription.sid)
    return
  }
  const body = `<?xml version="1.0" encoding="utf-8"?>\r\n`
    + '<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">'
    + `<e:property><SystemUpdateID>${updateId}</SystemUpdateID></e:property>`
    + '</e:propertyset>'
  // UPnP: the first event after SUBSCRIBE carries SEQ 0, then it increments.
  const seq = subscription.seq
  subscription.seq = (subscription.seq + 1) >>> 0
  const request = http.request({
    hostname: target.hostname,
    port: target.port || 80,
    path: `${target.pathname}${target.search}`,
    method: 'NOTIFY',
    headers: {
      'CONTENT-TYPE': 'text/xml; charset="utf-8"',
      NT: 'upnp:event',
      NTS: 'upnp:propchange',
      SID: subscription.sid,
      SEQ: String(seq),
      'CONTENT-LENGTH': Buffer.byteLength(body),
    },
  }, response => response.resume())
  request.setTimeout(5000, () => request.destroy())
  request.once('error', () => { /* renderers come and go; the next change retries */ })
  request.end(body)
}

let lastDlnaUpdateId = 0
let dlnaUpdateTimer: NodeJS.Timeout | null = null

// Expiry must not depend on a library change: the version short-circuit below
// used to return before this loop, so a long-lived unchanged library kept every
// expired subscription alive and the map only grew. Runs on the notify timer.
function pruneExpiredSubscriptions(now = Date.now()): void {
  for (const subscription of dlnaSubscriptions.values()) {
    if (subscription.expiresAt <= now) dlnaSubscriptions.delete(subscription.sid)
  }
}

function publishDlnaUpdate(): void {
  pruneExpiredSubscriptions()
  const current = systemUpdateId()
  if (current === lastDlnaUpdateId) return
  lastDlnaUpdateId = current
  for (const subscription of [...dlnaSubscriptions.values()]) {
    if (subscription.service === 'content-directory') sendDlnaNotify(subscription, current)
  }
}

app.all('/dlna/events/:service', (req, res) => {
  const service = req.params.service
  const sidHeader = headerValue(req.headers.sid)
  if (req.method === 'UNSUBSCRIBE') {
    if (sidHeader) dlnaSubscriptions.delete(sidHeader)
    res.status(200).end()
    return
  }
  if (req.method !== 'SUBSCRIBE') {
    res.status(200).end()
    return
  }
  const timeout = parseSubscriptionTimeout(req.headers.timeout)
  // Renewal: a known SID keeps its callback and sequence.
  if (sidHeader && dlnaSubscriptions.has(sidHeader)) {
    const existing = dlnaSubscriptions.get(sidHeader)!
    existing.expiresAt = Date.now() + timeout * 1000
    res.setHeader('SID', existing.sid)
    res.setHeader('TIMEOUT', `Second-${timeout}`)
    res.status(200).end()
    // A renewal restarts the event channel too; the renderer still needs the
    // current UpdateID even when the library has not changed since.
    if (existing.service === 'content-directory') {
      setImmediate(() => {
        if (dlnaSubscriptions.get(existing.sid) === existing) sendDlnaNotify(existing, systemUpdateId())
      })
    }
    return
  }
  const callback = parseSubscriptionCallback(req.headers.callback)
  if (!callback) {
    // UPnP answers a bad subscription request with 412 Precondition Failed.
    // A non-LAN callback also lands here: the host must not be used as a
    // scheduled request emitter for arbitrary addresses.
    res.status(412).end()
    return
  }
  pruneExpiredSubscriptions()
  if (dlnaSubscriptions.size >= DLNA_MAX_SUBSCRIPTIONS) {
    res.status(503).end()
    return
  }
  const sid = `uuid:${uuidv4()}`
  const subscription: DlnaSubscription = { sid, service, callback, expiresAt: Date.now() + timeout * 1000, seq: 0 }
  dlnaSubscriptions.set(sid, subscription)
  res.setHeader('SID', sid)
  res.setHeader('TIMEOUT', `Second-${timeout}`)
  res.status(200).end()
  // UPnP requires an initial event immediately after SUBSCRIBE: without it a
  // TV has no UpdateID until the next library change. Send it after the
  // response so the renderer's callback listener is already up.
  if (service === 'content-directory') {
    setImmediate(() => {
      if (dlnaSubscriptions.get(sid) !== subscription) return
      sendDlnaNotify(subscription, systemUpdateId())
    })
  }
})

function soapEnvelope(action: string, serviceType: string, inner: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body><u:${action}Response xmlns:u="${serviceType}">${inner}</u:${action}Response></s:Body>
</s:Envelope>`
}

function soapFault(code: number, description: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body><s:Fault>
    <faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring>
    <detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${escapeXml(description)}</errorDescription></UPnPError></detail>
  </s:Fault></s:Body>
</s:Envelope>`
}

function soapField(name: string, value: string | number): string {
  return `<${name}>${typeof value === 'number' ? value : escapeXml(value)}</${name}>`
}

app.post('/dlna/control/content-directory', express.text({ type: '*/*', limit: '256kb' }), (req, res) => {
  const body = typeof req.body === 'string' ? req.body : ''
  const field = (name: string) => {
    const match = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(body)
    return match ? decodeXmlEntities(match[1].trim()) : ''
  }
  // The action element carries a prefix (<u:Browse xmlns:u=...>) — capture the
  // local name, not the prefix.
  const action = /<(?:\w+:)?(\w+)[^>]*xmlns:u=/.exec(body)?.[1] ?? ''
  const base = baseFrom(req)
  try {
    if (action === 'Browse') {
      const { result, returned, total } = browse(
        field('ObjectID') || '0',
        field('BrowseFlag'),
        Number(field('StartingIndex') || 0),
        Number(field('RequestedCount') || 0),
        base,
      )
      res.type('xml').send(soapEnvelope('Browse', CONTENT_DIRECTORY_TYPE,
        soapField('Result', result) + soapField('NumberReturned', returned) + soapField('TotalMatches', total) + soapField('UpdateID', systemUpdateId())))
    } else if (action === 'GetSortCapabilities') {
      res.type('xml').send(soapEnvelope('GetSortCapabilities', CONTENT_DIRECTORY_TYPE, soapField('SortCaps', 'dc:title')))
    } else if (action === 'GetSearchCapabilities') {
      res.type('xml').send(soapEnvelope('GetSearchCapabilities', CONTENT_DIRECTORY_TYPE, soapField('SearchCaps', '')))
    } else if (action === 'GetSystemUpdateID') {
      res.type('xml').send(soapEnvelope('GetSystemUpdateID', CONTENT_DIRECTORY_TYPE, soapField('Id', systemUpdateId())))
    } else {
      res.type('xml').status(401).send(soapFault(401, `Unsupported action ${action || '(none)'}`))
    }
  } catch (err) {
    const browseError = err instanceof DlnaBrowseError ? err : null
    if (browseError) {
      res.type('xml').status(200).send(soapFault(browseError.code, browseError.message))
    } else {
      console.error('[dlna] browse failed:', err)
      res.type('xml').status(500).send(soapFault(501, 'Browse failed'))
    }
  }
})

app.post('/dlna/control/connection-manager', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  const body = typeof req.body === 'string' ? req.body : ''
  const action = /<(?:\w+:)?(\w+)[^>]*xmlns:u=/.exec(body)?.[1] ?? ''
  if (action === 'GetProtocolInfo') {
    const source = Object.values(DLNA_MIME).map(mime => `http-get:*:${mime}:*`).join(',')
    res.type('xml').send(soapEnvelope('GetProtocolInfo', CONNECTION_MANAGER_TYPE, soapField('Source', source)))
  } else {
    res.type('xml').status(401).send(soapFault(401, `Unsupported action ${action || '(none)'}`))
  }
})

// --- SSDP discovery (started with the real listener only) ---

let dlnaUuid = uuidv4()
let dlnaRunning = false
const dlnaSockets: Array<{ socket: dgram.Socket; address: string; reannounce?: NodeJS.Timeout }> = []

function ssdpAdvertisedTargets(): Array<{ nt: string; usn: string }> {
  return [
    { nt: 'upnp:rootdevice', usn: `uuid:${dlnaUuid}::upnp:rootdevice` },
    { nt: `uuid:${dlnaUuid}`, usn: `uuid:${dlnaUuid}` },
    { nt: MEDIA_SERVER_TYPE, usn: `uuid:${dlnaUuid}::${MEDIA_SERVER_TYPE}` },
    { nt: CONTENT_DIRECTORY_TYPE, usn: `uuid:${dlnaUuid}::${CONTENT_DIRECTORY_TYPE}` },
    { nt: CONNECTION_MANAGER_TYPE, usn: `uuid:${dlnaUuid}::${CONNECTION_MANAGER_TYPE}` },
  ]
}

function sendSsdp(socket: dgram.Socket, target: string, message: string, rinfo?: { address: string; port: number }): void {
  const packet = Buffer.from(message)
  const to = rinfo ?? { address: SSDP_MULTICAST_ADDR, port: SSDP_PORT }
  socket.send(packet, to.port, to.address)
}

function announceAlive(socket: dgram.Socket, address: string): void {
  for (const { nt, usn } of ssdpAdvertisedTargets()) {
    sendSsdp(socket, nt, [
      'NOTIFY * HTTP/1.1',
      `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
      `CACHE-CONTROL: max-age=${DLNA_MAX_AGE_S}`,
      `LOCATION: http://${address}:${PORT}/dlna/device.xml`,
      `NT: ${nt}`,
      'NTS: ssdp:alive',
      `SERVER: ${SERVER_PRODUCT}`,
      `USN: ${usn}`,
      '', '',
    ].join('\r\n'))
  }
}

function handleMsearch(socket: dgram.Socket, address: string, message: Buffer, rinfo: { address: string; port: number }): void {
  const text = message.toString('utf8')
  if (!/^M-SEARCH/i.test(text)) return
  const st = /ST:\s*(.+)/i.exec(text)?.[1]?.trim()
  if (!st) return
  const targets = st === 'ssdp:all'
    ? ssdpAdvertisedTargets()
    : ssdpAdvertisedTargets().filter(t => t.nt === st)
  for (const { nt, usn } of targets) {
    sendSsdp(socket, nt, [
      'HTTP/1.1 200 OK',
      `CACHE-CONTROL: max-age=${DLNA_MAX_AGE_S}`,
      'EXT:',
      `LOCATION: http://${address}:${PORT}/dlna/device.xml`,
      `SERVER: ${SERVER_PRODUCT}`,
      `ST: ${nt}`,
      `USN: ${usn}`,
      '', '',
    ].join('\r\n'), rinfo)
  }
}

// Advertises the MediaServer on every LAN interface. Best-effort: a blocked
// multicast socket must never keep the server from serving HTTP.
export function startDlna(): void {
  if (dlnaRunning) return
  // The node:test runner spawns its children with NODE_TEST_CONTEXT set; the
  // toggle route is reachable from fixtures, and discovery must never bind
  // real UDP sockets (or announce!) from a test VM.
  if (process.env.NODE_TEST_CONTEXT) {
    dlnaRunning = true
    return
  }
  if (hasPassword()) {
    console.log('[dlna] access password is on — discovery stays off')
    return
  }
  dlnaRunning = true
  dlnaUuid = uuidv4()
  // Renderers only learn about library changes through the event channel;
  // without this poll a TV keeps its cached tree until it is power-cycled.
  lastDlnaUpdateId = systemUpdateId()
  const updateTimer = setInterval(publishDlnaUpdate, DLNA_NOTIFY_INTERVAL_MS)
  updateTimer.unref()
  dlnaUpdateTimer = updateTimer
  const addresses = lanAddresses()
  if (addresses.length === 0) {
    console.log('[dlna] no LAN interface found — discovery disabled (renderers can still use http://<host>:3001/dlna/device.xml)')
    return
  }
  for (const address of addresses) {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    // The HTTP listener keeps the process alive; an SSDP socket must never be
    // the last standing handle.
    socket.unref()
    socket.on('error', err => console.error(`[dlna] ssdp socket ${address}:`, err.message))
    socket.on('message', (message, rinfo) => handleMsearch(socket, address, message, rinfo))
    try {
      socket.bind(SSDP_PORT, () => {
        try { socket.addMembership(SSDP_MULTICAST_ADDR, address) } catch (err) {
          console.error(`[dlna] multicast join ${address} failed:`, err instanceof Error ? err.message : err)
        }
        announceAlive(socket, address)
        // TVs expire devices at max-age/2 in practice; reannounce at half.
        const reannounce = setInterval(() => announceAlive(socket, address), (DLNA_MAX_AGE_S / 2) * 1000)
        reannounce.unref()
        dlnaSockets.push({ socket, address, reannounce })
      })
    } catch (err) {
      console.error(`[dlna] ssdp bind ${address} failed:`, err instanceof Error ? err.message : err)
    }
  }
  console.log(`[dlna] MediaServer "${dlnaFriendlyName()}" announced on ${addresses.join(', ')} port ${PORT}`)
}

// Best-effort goodbye so renderers drop the device promptly on shutdown.
export function stopDlna(): void {
  for (const entry of dlnaSockets) {
    if (entry.reannounce) clearInterval(entry.reannounce)
    for (const { nt, usn } of ssdpAdvertisedTargets()) {
      try {
        sendSsdp(entry.socket, nt, [
          'NOTIFY * HTTP/1.1',
          `HOST: ${SSDP_MULTICAST_ADDR}:${SSDP_PORT}`,
          `LOCATION: http://${entry.address}:${PORT}/dlna/device.xml`,
          `NT: ${nt}`,
          'NTS: ssdp:byebye',
          `SERVER: ${SERVER_PRODUCT}`,
          `USN: ${usn}`,
          '', '',
        ].join('\r\n'))
      } catch { /* closing anyway */ }
    }
    try { entry.socket.close() } catch { /* already closed */ }
  }
  dlnaSockets.length = 0
  if (dlnaUpdateTimer) { clearInterval(dlnaUpdateTimer); dlnaUpdateTimer = null }
  dlnaSubscriptions.clear()
  dlnaRunning = false
}
