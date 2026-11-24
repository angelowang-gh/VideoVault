'use strict'

// Tests for the DLNA/UPnP MediaServer's HTTP surface: description documents,
// ContentDirectory Browse over the virtual folder tree, pagination, item
// metadata, and the traversal guards. SSDP discovery is deliberately not
// exercised here — it only starts in the real listener callback, so these
// tests never open UDP sockets.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const sourcePath = path.join(__dirname, 'index.ts')
const compiledServer = require('./server-bundle.cjs')

function generateVideoId(filePath) {
  let hash = 0
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath.charCodeAt(i)
    hash = ((hash << 5) - hash) + char
    hash = hash & hash
  }
  return 'v_' + Math.abs(hash).toString(36)
}

async function startServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    assert.equal(capturedApp, undefined)
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess( { cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => {
      if (id === 'express') return wrappedExpress
      return projectRequire(id)
    },
    module,
    exports: module.exports,
    __filename: sourcePath,
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: sourcePath, timeout: 10000 })
  assert.equal(typeof capturedApp, 'function')
  const closeDatabase = typeof module.exports.__closeDatabase === 'function'
    ? module.exports.__closeDatabase
    : null
  const server = http.createServer(capturedApp)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    state: module.exports.__test,
    async stop() {
      if (typeof closeDatabase === 'function') closeDatabase()
      if (!server.listening) return
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
    request(method, route, { body, raw, headers } = {}) {
      return new Promise((resolve, reject) => {
        const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body))
        const req = http.request({
          hostname: '127.0.0.1', port: server.address().port, path: route, method, agent: false,
          headers: {
            ...(payload === undefined ? {} : {
              'Content-Type': raw !== undefined ? 'text/xml; charset="utf-8"' : 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }),
            HOST: '127.0.0.1:' + server.address().port,
            ...headers,
          },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('error', reject)
          res.on('end', () => resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }))
        })
        req.on('error', reject)
        req.setTimeout(10000, () => req.destroy(new Error(`${method} ${route} timed out`)))
        req.end(payload)
      })
    },
  }
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-dlna-'))
  let server
  t.after(async () => {
    try { await server?.stop() } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
  const library = path.join(root, 'My Videos')
  fs.mkdirSync(path.join(library, '2024'), { recursive: true })
  const clipPath = path.join(library, 'clip.mp4')
  fs.writeFileSync(clipPath, Buffer.alloc(2048, 1))
  const nestedPath = path.join(library, '2024', 'holiday.mkv')
  fs.writeFileSync(nestedPath, Buffer.alloc(2048, 2))
  server = await startServer(root)
  const scan = await server.request('POST', '/api/scan-paths', { body: { path: library } })
  assert.equal(scan.status, 200, scan.text)
  const warm = await server.request('GET', '/api/videos')
  assert.equal(warm.status, 200)
  // DLNA defaults OFF since the hardening round (the protocol cannot
  // authenticate): every DLNA test opts in explicitly.
  const enable = await server.request('PUT', '/api/library/dlna', { body: { enabled: true } })
  assert.equal(enable.status, 200, enable.text)
  return { root, server, library, clipId: generateVideoId(clipPath), nestedId: generateVideoId(nestedPath) }
}

function browseEnvelope(objectId, flag = 'BrowseDirectChildren', startIndex = 0, count = 0) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    '<s:Body>',
    '<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">',
    `<ObjectID>${objectId}</ObjectID>`,
    `<BrowseFlag>${flag}</BrowseFlag>`,
    '<Filter>*</Filter>',
    `<StartingIndex>${startIndex}</StartingIndex>`,
    `<RequestedCount>${count}</RequestedCount>`,
    '<SortCriteria></SortCriteria>',
    '</u:Browse>',
    '</s:Body>',
    '</s:Envelope>',
  ].join('\n')
}

function soapField(response, name) {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(response)
  if (!match) return ''
  // Result carries an XML-escaped DIDL payload per the UPnP spec.
  return match[1]
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

// Container ids are stable hashes of the scan path, not positions in the
// available list, so tests read them from the browse response instead of
// assuming p0/d0.
function scanPathId(result) {
  const match = /<container id="(p[a-z0-9]+)"/.exec(result)
  assert.ok(match, 'root browse lists a scan path container')
  return match[1]
}

function subFolderId(result) {
  const match = /<container id="(d[a-z0-9]+:[^"]+)"/.exec(result)
  assert.ok(match, 'the scan path browse lists a subfolder container')
  return match[1]
}

test('description documents expose a MediaServer with ContentDirectory', async t => {
  const f = await fixture(t)
  const device = await f.server.request('GET', '/dlna/device.xml')
  assert.equal(device.status, 200)
  assert.match(device.text, /<deviceType>urn:schemas-upnp-org:device:MediaServer:1<\/deviceType>/)
  assert.match(device.text, /<friendlyName>VideoVault \(/)
  assert.match(device.text, /\/dlna\/control\/content-directory<\/controlURL>/)

  const scpd = await f.server.request('GET', '/dlna/content-directory.xml')
  assert.equal(scpd.status, 200)
  assert.match(scpd.text, /<name>Browse<\/name>/)
})

test('browsing the root lists curated virtual containers then scan paths', async t => {
  const f = await fixture(t)
  const response = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  assert.equal(response.status, 200, response.text)
  assert.match(response.headers['content-type'], /xml/)
  // Both clips are unwatched and nothing is favorited and no collections
  // exist: exactly the Unwatched virtual container plus the folder tree.
  assert.equal(soapField(response.text, 'NumberReturned'), '2')
  assert.equal(soapField(response.text, 'TotalMatches'), '2')
  const result = soapField(response.text, 'Result')
  assert.match(result, /<container id="virtual:unwatched" parentID="0" childCount="2"/)
  assert.match(result, /<dc:title>Unwatched<\/dc:title>/)
  assert.match(result, /<container id="p[a-z0-9]+" parentID="0" childCount="2"/, 'the scan path holds one video plus one subfolder')
  assert.match(result, /My Videos/)
})

test('virtual containers filter by watch state, favorite and collections', async t => {
  const f = await fixture(t)

  // Watching one clip shrinks Unwatched; favoriting the other raises Favorites.
  await f.server.request('PUT', `/api/videos/${f.clipId}/watched`, { body: { watched: true } })
  await f.server.request('PUT', `/api/videos/${f.nestedId}/meta`, { body: { favorite: true } })

  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const rootResult = soapField(root.text, 'Result')
  assert.match(rootResult, /<container id="virtual:unwatched" parentID="0" childCount="1"/)
  assert.match(rootResult, /<container id="virtual:favorites" parentID="0" childCount="1"/)

  const unwatched = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('virtual:unwatched') })
  assert.match(soapField(unwatched.text, 'Result'), new RegExp(`\\/video-stream\\/${f.nestedId}`))
  assert.ok(!soapField(unwatched.text, 'Result').includes(f.clipId), 'the watched clip is excluded')

  const favorites = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('virtual:favorites') })
  assert.match(soapField(favorites.text, 'Result'), new RegExp(`\\/video-stream\\/${f.nestedId}`))
})

test('collections appear as browsable virtual containers', async t => {
  const f = await fixture(t)
  const created = await f.server.request('POST', '/api/collections', { body: { name: 'Trip' } })
  assert.equal(created.status, 200, created.text)
  const collectionId = JSON.parse(created.text).data.id
  const add = await f.server.request('POST', `/api/collections/${collectionId}/videos`, { body: { videoIds: [f.clipId] } })
  assert.equal(add.status, 200, add.text)

  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  assert.match(soapField(root.text, 'Result'), /<container id="virtual:collections" parentID="0" childCount="1"/)

  const collections = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('virtual:collections') })
  assert.match(soapField(collections.text, 'Result'), new RegExp(`id="collection:${collectionId}"`))
  assert.match(soapField(collections.text, 'Result'), /<dc:title>Trip<\/dc:title>/)

  const inside = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(`collection:${collectionId}`) })
  assert.match(soapField(inside.text, 'Result'), new RegExp(`\\/video-stream\\/${f.clipId}`))

  const unknown = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('collection:not-a-real-id') })
  assert.match(unknown.text, /<errorCode>710<\/errorCode>/)
})

test('the dlnaEnabled switch stops the HTTP surface and restarts it', async t => {
  const f = await fixture(t)
  const off = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: false } })
  assert.equal(off.status, 200, off.text)
  assert.equal(JSON.parse(off.text).data.enabled, false)
  const disabled = await f.server.request('GET', '/dlna/device.xml')
  assert.equal(disabled.status, 404, 'a disabled MediaServer must not half-exist')
  const stats = await f.server.request('GET', '/api/library/dlna')
  assert.equal(JSON.parse(stats.text).data.enabled, false)

  const on = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: true } })
  assert.equal(on.status, 200, on.text)
  const enabled = await f.server.request('GET', '/dlna/device.xml')
  assert.equal(enabled.status, 200, 're-enabling restores the description document')

  const invalid = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: 'yes' } })
  assert.equal(invalid.status, 400)
})

test('a container the renderer may not know gains a remuxed MP4 resource', async t => {
  const f = await fixture(t)
  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const folder = scanPathId(soapField(root.text, 'Result'))
  const listing = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(folder) })
  const result = soapField(listing.text, 'Result')

  // MP4 keeps a single resource: remuxing it would be a no-op.
  const clipBlock = result.slice(result.indexOf('<dc:title>clip.mp4</dc:title>'), result.indexOf('</item>'))
  assert.equal((clipBlock.match(/<res /g) ?? []).length, 1, 'clip.mp4 must not advertise a second resource')

  // The MKV lives in the subfolder; browse there to inspect its item.
  const nested = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(subFolderId(result)) })
  const nestedResult = soapField(nested.text, 'Result')
  // MKV advertises the original plus an on-demand MP4 remux.
  const mkvBlock = nestedResult.slice(nestedResult.indexOf('<dc:title>holiday.mkv</dc:title>'), nestedResult.indexOf('</item>'))
  assert.match(mkvBlock, new RegExp(`<res protocolInfo="http-get:\\*:video/x-matroska:\\*"[^>]*>[^<]*\\/video-stream\\/${f.nestedId}</res>`))
  assert.match(mkvBlock, new RegExp(`<res protocolInfo="http-get:\\*:video/mp4:\\*"[^>]*>[^<]*\\/video-stream\\/${f.nestedId}\\?remux=1</res>`))

  // The compatible resource is a real endpoint, not a dead link.
  const remux = await f.server.request('GET', `/video-stream/${f.nestedId}?remux=1`)
  assert.notEqual(remux.status, 404)
})

test('the host can pin which household profile DLNA browses', async t => {
  const f = await fixture(t)
  const initial = await f.server.request('GET', '/api/library/dlna')
  const firstProfile = JSON.parse(initial.text).data.profileId
  assert.equal(typeof firstProfile, 'string')

  const profilesResponse = await f.server.request('GET', '/api/profiles')
  const profiles = JSON.parse(profilesResponse.text).data.profiles
  assert.ok(profiles.length >= 1)

  const unknown = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: true, profileId: 'nobody' } })
  assert.equal(unknown.status, 400)
  assert.match(JSON.parse(unknown.text).error, /existing household profile/)

  const picked = await f.server.request('PUT', '/api/library/dlna', { body: { enabled: true, profileId: profiles[0].id } })
  assert.equal(picked.status, 200, picked.text)
  assert.equal(JSON.parse(picked.text).data.profileId, profiles[0].id)
  const reread = await f.server.request('GET', '/api/library/dlna')
  assert.equal(JSON.parse(reread.text).data.profileId, profiles[0].id, 'the choice survives a reload')
})

test('browsing a scan path lists direct videos and virtual subfolders', async t => {
  const f = await fixture(t)
  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const parentId = scanPathId(soapField(root.text, 'Result'))
  const response = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(parentId) })
  assert.equal(response.status, 200, response.text)
  const result = soapField(response.text, 'Result')
  // The direct video carries a playable res URL and album art.
  assert.match(result, new RegExp(`<res protocolInfo="http-get:\\*:video/mp4:\\*" size="2048"[^>]*>[^<]*\\/video-stream\\/${f.clipId}</res>`))
  assert.match(result, new RegExp(`<upnp:albumArtURI>[^<]*\\/api\\/thumbnails\\/${f.clipId}</upnp:albumArtURI>`))
  assert.match(result, /<dc:title>clip\.mp4<\/dc:title>/)
  // The 2024 subfolder is a container whose id encodes the relative path.
  const folderId = subFolderId(result)
  assert.match(folderId, new RegExp(`^d${parentId.slice(1)}:2024$`))
  assert.match(result, new RegExp(`<container id="${folderId}" parentID="${parentId}" childCount="1"`))
})

test('nested folders resolve through the encoded relative path', async t => {
  const f = await fixture(t)
  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const parentId = scanPathId(soapField(root.text, 'Result'))
  const listing = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(parentId) })
  const folderId = subFolderId(soapField(listing.text, 'Result'))
  const response = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(folderId) })
  assert.equal(response.status, 200, response.text)
  const result = soapField(response.text, 'Result')
  assert.match(result, new RegExp(`\\/video-stream\\/${f.nestedId}`))
  assert.match(result, /video\/x-matroska/, 'the mkv keeps its own mime in protocolInfo')
})

test('pagination honors StartingIndex and RequestedCount', async t => {
  const f = await fixture(t)
  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const parentId = scanPathId(soapField(root.text, 'Result'))
  const page = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(parentId, 'BrowseDirectChildren', 0, 1) })
  assert.equal(soapField(page.text, 'NumberReturned'), '1')
  assert.equal(soapField(page.text, 'TotalMatches'), '2')
  const second = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(parentId, 'BrowseDirectChildren', 1, 1) })
  assert.equal(soapField(second.text, 'NumberReturned'), '1')
  assert.notEqual(soapField(page.text, 'Result'), soapField(second.text, 'Result'))
})

test('BrowseMetadata returns exactly the requested item', async t => {
  const f = await fixture(t)
  const response = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(f.clipId, 'BrowseMetadata') })
  assert.equal(response.status, 200, response.text)
  assert.equal(soapField(response.text, 'TotalMatches'), '1')
  assert.match(soapField(response.text, 'Result'), new RegExp(`id="${f.clipId}"`))
})

test('unknown ids fault with 710 and traversal never escapes the library', async t => {
  const f = await fixture(t)
  const root = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const parentKey = scanPathId(soapField(root.text, 'Result')).slice(1)
  for (const objectId of ['pzzzzzzzz', 'dzzzzzzzz:nope', `d${parentKey}:..%2F..%2Fsecrets`, 'v_nonexistent', 'garbage']) {
    const response = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope(objectId) })
    assert.equal(response.status, 200, `${objectId}: UPnP faults ride a 200 envelope`)
    assert.match(response.text, /<errorCode>710<\/errorCode>/, `${objectId} must fault as "no such container"`)
    assert.ok(!response.text.includes('/video-stream/'), `${objectId} must not leak any media URLs`)
  }
})

test('the connection manager answers GetProtocolInfo with the served mimes', async t => {
  const f = await fixture(t)
  const body = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">',
    '<s:Body><u:GetProtocolInfo xmlns:u="urn:schemas-upnp-org:service:ConnectionManager:1"></u:GetProtocolInfo></s:Body>',
    '</s:Envelope>',
  ].join('\n')
  const response = await f.server.request('POST', '/dlna/control/connection-manager', { raw: body })
  assert.equal(response.status, 200, response.text)
  assert.match(response.text, /http-get:\*:video\/mp4:\*/)
})

test('container ids stay stable when another scan path goes offline', async t => {
  const f = await fixture(t)
  const extra = path.join(f.root, 'Extra Library')
  fs.mkdirSync(extra, { recursive: true })
  fs.writeFileSync(path.join(extra, 'extra.mp4'), Buffer.alloc(1024, 3))
  const added = await f.server.request('POST', '/api/scan-paths', { body: { path: extra } })
  assert.equal(added.status, 200, added.text)
  await f.server.request('GET', '/api/videos')

  const listIds = result => {
    const ids = new Map()
    for (const match of result.matchAll(/<container id="(p[a-z0-9]+)"[^>]*>[\s\S]*?<dc:title>([^<]+)<\/dc:title>/g)) {
      ids.set(match[2], match[1])
    }
    return ids
  }
  const first = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const before = listIds(soapField(first.text, 'Result'))
  const extraId = before.get('Extra Library')
  const libraryId = before.get('My Videos')
  assert.ok(extraId && libraryId, 'both scan paths are listed')

  // Unplug the first drive: the second one must keep the id the TV cached.
  fs.rmSync(f.library, { recursive: true, force: true })
  const second = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const after = soapField(second.text, 'Result')
  assert.match(after, new RegExp(`<container id="${extraId}"`))
  assert.ok(!after.includes(libraryId), 'the offline path is omitted from the root')
})

test('SystemUpdateID moves with library changes instead of staying 1', async t => {
  const f = await fixture(t)
  const before = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const beforeId = Number(soapField(before.text, 'UpdateID'))
  assert.ok(beforeId >= 1)

  await f.server.request('PUT', `/api/videos/${f.clipId}/meta`, { body: { favorite: true } })

  const after = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('0') })
  const afterId = Number(soapField(after.text, 'UpdateID'))
  assert.ok(afterId > beforeId, `UpdateID must increase (${beforeId} -> ${afterId})`)

  const direct = await f.server.request('POST', '/dlna/control/content-directory', {
    raw: [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">',
      '<s:Body><u:GetSystemUpdateID xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"></u:GetSystemUpdateID></s:Body>',
      '</s:Envelope>',
    ].join('\n'),
  })
  assert.equal(Number(soapField(direct.text, 'Id')), afterId)
})

test('event subscriptions are acknowledged, renewed and removed', async t => {
  const f = await fixture(t)
  const callback = '<http://127.0.0.1:1/dlna/notify>'
  const subscribed = await f.server.request('SUBSCRIBE', '/dlna/events/content-directory', {
    headers: { CALLBACK: callback, NT: 'upnp:event', TIMEOUT: 'Second-1800' },
  })
  assert.equal(subscribed.status, 200)
  assert.match(subscribed.headers.sid, /^uuid:/)
  assert.equal(subscribed.headers.timeout, 'Second-1800')
  const sid = subscribed.headers.sid

  const renewed = await f.server.request('SUBSCRIBE', '/dlna/events/content-directory', {
    headers: { SID: sid, TIMEOUT: 'Second-600' },
  })
  assert.equal(renewed.status, 200)
  assert.equal(renewed.headers.sid, sid)
  assert.equal(renewed.headers.timeout, 'Second-600')

  const missingCallback = await f.server.request('SUBSCRIBE', '/dlna/events/content-directory', {
    headers: { NT: 'upnp:event' },
  })
  assert.equal(missingCallback.status, 412)

  const unsubscribed = await f.server.request('UNSUBSCRIBE', '/dlna/events/content-directory', { headers: { SID: sid } })
  assert.equal(unsubscribed.status, 200)
})

test('subscriptions refuse callbacks outside the local network', async t => {
  const f = await fixture(t)
  const remote = await f.server.request('SUBSCRIBE', '/dlna/events/content-directory', {
    headers: { CALLBACK: '<http://203.0.113.5:9000/notify>', NT: 'upnp:event' },
  })
  assert.equal(remote.status, 412, 'a public callback would turn the host into a request emitter')
  const hostname = await f.server.request('SUBSCRIBE', '/dlna/events/content-directory', {
    headers: { CALLBACK: '<http://example.com/notify>', NT: 'upnp:event' },
  })
  assert.equal(hostname.status, 412, 'hostnames are not resolved')
})

test('legacy positional container ids still resolve', async t => {
  const f = await fixture(t)
  // The pre-stable-id release cached p<index> ids; a TV must not get 710 for it.
  const legacy = await f.server.request('POST', '/dlna/control/content-directory', { raw: browseEnvelope('p0') })
  assert.equal(legacy.status, 200, legacy.text)
  assert.match(soapField(legacy.text, 'Result'), new RegExp(f.clipId))
})

test('lan-addresses returns IPv4 entries cast senders can target', async t => {
  const f = await fixture(t)
  const response = await f.server.request('GET', '/api/lan-addresses')
  assert.equal(response.status, 200, response.text)
  const data = JSON.parse(response.text).data
  assert.ok(Array.isArray(data.addresses), 'addresses is a list')
  // Loopback and IPv6 must never appear — cast targets need device-reachable
  // LAN IPv4s. On a machine without LAN interfaces the list is simply empty.
  for (const address of data.addresses) {
    assert.match(address, /^\d+\.\d+\.\d+\.\d+$/)
    assert.notEqual(address, '127.0.0.1')
  }
})
