import dgram from 'dgram'
import fs from 'fs'
import os from 'os'
import path from 'path'
import express from 'express'
import { app, PORT } from '../app'
import { loadData, readLibrarySnapshotRows } from '../core/data'
import { hasPassword } from '../core/auth'
import { lookupVideoRaw } from '../core/scan'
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
// 0 = root; p<index> = one scan path; d<index>:<encoded relative dir> =
// virtual subfolder (paths are URL-encoded inside the id, so no separator can
// collide and traversal attempts fail decoding into a guard).

interface ResolvedContainer { index: number; relDir: string }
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
  const folder = /^p(\d+)$/.exec(id)
  if (folder) return { kind: 'container', index: Number(folder[1]), relDir: '' }
  const dir = /^d(\d+):(.+)$/.exec(id)
  if (dir) {
    const relDir = dir[2]
    const segments = relDir.split('/')
    if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return null
    return { kind: 'container', index: Number(dir[1]), relDir }
  }
  const virtual = /^virtual:(unwatched|favorites|collections)$/.exec(id)
  if (virtual) return { kind: 'virtual', key: virtual[1] as VirtualKey }
  const collection = /^collection:(.+)$/.exec(id)
  if (collection) return { kind: 'collection', id: collection[1] }
  return null
}

// The in-memory scan-path list is authoritative (the settings routes keep it
// current); forcing a database reload per browse would be wasteful.
function existingScanPaths(): string[] {
  return loadData().scanPaths.filter(p => {
    try { return fs.statSync(p).isDirectory() } catch { return false }
  })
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

function containerId(index: number, relDir: string): string {
  return relDir ? `d${index}:${encodeURIComponent(relDir)}` : `p${index}`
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
  const mime = DLNA_MIME[extension.toLowerCase()] || 'video/mp4'
  const meta = loadData().videoMeta[videoId]
  const duration = formatUpnpDuration(meta?.duration ?? 0)
  const resAttrs = [
    `protocolInfo="http-get:*:${mime}:*"`,
    `size="${size}"`,
    duration ? `duration="${duration}"` : '',
    meta?.width && meta?.height ? `resolution="${meta.width}x${meta.height}"` : '',
  ].filter(Boolean).join(' ')
  return [
    `<item id="${escapeXml(videoId)}" parentID="${escapeXml(parentId)}" restricted="1">`,
    `<dc:title>${escapeXml(name)}</dc:title>`,
    '<upnp:class>object.item.videoItem.movie</upnp:class>',
    `<upnp:albumArtURI>${escapeXml(`${base}/api/thumbnails/${videoId}`)}</upnp:albumArtURI>`,
    `<res ${resAttrs}>${escapeXml(`${base}/video-stream/${videoId}`)}</res>`,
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
  const ids: string[] = []
  for (const videoId of Object.keys(rows)) {
    if (key === 'unwatched' ? !data.watchState[videoId]?.watched : data.videoMeta[videoId]?.favorite === true) {
      ids.push(videoId)
    }
  }
  return ids.sort((a, b) => rows[a].name.localeCompare(rows[b].name))
}

function containerChildrenCount(index: number, relDir: string, snapshotRows: SnapshotRows): number {
  const scanPath = existingScanPaths()[index]
  if (!scanPath) return 0
  const { subFolders, videos } = browseContainerChildren(scanPath, relDir, snapshotRows)
  return subFolders.length + videos.length
}

function browse(rawId: string, flag: string, startIndex: number, requestedCount: number, base: string): { result: string; returned: number; total: number } {
  const target = resolveBrowsable(rawId)
  if (!target) throw new DlnaBrowseError(710, 'No such container')
  // Exactly one snapshot read per Browse — every branch below used to re-read
  // the whole table per entry or per child container (see SnapshotRows above).
  const snapshotRows = readLibrarySnapshotRows()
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
    existingScanPaths().forEach((scanPath, index) => {
      children.push(containerXml(containerId(index, ''), '0', path.basename(scanPath), containerChildrenCount(index, '', snapshotRows)))
    })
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
    const scanPath = existingScanPaths()[target.index]
    if (!scanPath) throw new DlnaBrowseError(710, 'No such container')
    const id = containerId(target.index, target.relDir)
    const { subFolders, videos } = browseContainerChildren(scanPath, target.relDir, snapshotRows)
    for (const folder of subFolders) {
      const folderRel = target.relDir ? `${target.relDir}/${folder}` : folder
      children.push(containerXml(containerId(target.index, folderRel), id, folder, containerChildrenCount(target.index, folderRel, snapshotRows)))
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

// Renderers may subscribe; acknowledging with a SID is enough — nothing ever
// changes server-side that a TV would need evented refreshes for.
app.all('/dlna/events/:service', (req, res) => {
  if (req.method === 'SUBSCRIBE') {
    res.setHeader('SID', `uuid:${uuidv4()}`)
    res.setHeader('TIMEOUT', `Second-${DLNA_MAX_AGE_S}`)
    res.status(200).end()
    return
  }
  res.status(200).end()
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
        soapField('Result', result) + soapField('NumberReturned', returned) + soapField('TotalMatches', total) + soapField('UpdateID', 1)))
    } else if (action === 'GetSortCapabilities') {
      res.type('xml').send(soapEnvelope('GetSortCapabilities', CONTENT_DIRECTORY_TYPE, soapField('SortCaps', 'dc:title')))
    } else if (action === 'GetSearchCapabilities') {
      res.type('xml').send(soapEnvelope('GetSearchCapabilities', CONTENT_DIRECTORY_TYPE, soapField('SearchCaps', '')))
    } else if (action === 'GetSystemUpdateID') {
      res.type('xml').send(soapEnvelope('GetSystemUpdateID', CONTENT_DIRECTORY_TYPE, soapField('Id', 1)))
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
  dlnaRunning = false
}
