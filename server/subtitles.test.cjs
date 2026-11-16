'use strict'

// Subtitle/audio track discovery: sidecar files next to a video must be found
// with their language and flags, embedded text streams must be listed while
// bitmap subtitles (PGS/DVD/DVB) are skipped, and multi-track audio must keep
// its container order — that order is what the HLS transcode maps by index.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const { makeIsolatedProcess } = require('./test-process.cjs')
const vm = require('node:vm')

const projectRoot = path.resolve(__dirname, '..')
const projectRequire = createRequire(path.join(projectRoot, 'package.json'))
const express = projectRequire('express')
const compiledServer = require('./server-bundle.cjs')

function bootServer(tempRoot) {
  let capturedApp
  const wrappedExpress = Object.assign(function (...args) {
    capturedApp = express(...args)
    capturedApp.listen = () => capturedApp
    return capturedApp
  }, express)
  const isolatedProcess = makeIsolatedProcess({ cwd: { value: () => tempRoot } })
  const module = { exports: {} }
  vm.runInNewContext(compiledServer, {
    require: id => (id === 'express' ? wrappedExpress : projectRequire(id)),
    module,
    exports: module.exports,
    __filename: path.join(__dirname, 'index.ts'),
    __dirname,
    process: isolatedProcess,
    Buffer,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    setImmediate,
    clearImmediate,
  }, { filename: path.join(__dirname, 'index.ts'), timeout: 20000 })
  assert.ok(capturedApp, 'server bundle did not register its routes')
  return module.exports
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videovault-subs-'))
  const exportsObject = bootServer(root)
  t.after(async () => {
    if (typeof exportsObject.__test.mediaWaitIdle === 'function') await exportsObject.__test.mediaWaitIdle()
    if (typeof exportsObject.__closeDatabase === 'function') exportsObject.__closeDatabase()
    try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* Windows lock */ }
  })
  return { root, test: exportsObject.__test, probeParse: exportsObject.__test.probeParse }
}

test('sidecar subtitles: naming, language and flags', t => {
  const { root, test } = fixture(t)
  const videoPath = path.join(root, 'Movie.2020.1080p.mkv')
  fs.writeFileSync(videoPath, '')
  fs.writeFileSync(path.join(root, 'Movie.2020.1080p.srt'), '')
  fs.writeFileSync(path.join(root, 'Movie.2020.1080p.en.srt'), '')
  fs.writeFileSync(path.join(root, 'Movie.2020.1080p.zh-CN.forced.vtt'), '')
  fs.writeFileSync(path.join(root, 'Movie.2020.1080p.fr.ass'), '')
  // Not subtitles: wrong base name, wrong extension, and the video itself.
  fs.writeFileSync(path.join(root, 'Other.en.srt'), '')
  fs.writeFileSync(path.join(root, 'Movie.2020.1080p.en.txt'), '')

  const tracks = test.subtitleTest.scanSidecars(videoPath)
  const byLabel = new Map(tracks.map(track => [track.label, track]))

  assert.deepEqual([...byLabel.keys()].sort(), ['Chinese (Simplified) (Forced)', 'English', 'French', 'Subtitles'].sort())
  assert.equal(byLabel.get('English').language, 'en')
  assert.equal(byLabel.get('French').format, 'ass')
  assert.equal(byLabel.get('Chinese (Simplified) (Forced)').language, 'zh-CN')
  // Two English files would collide; the plain `.srt` has no language token,
  // so its tail becomes the label instead of a duplicate "English".
  assert.equal(byLabel.get('Subtitles').format, 'srt')
  assert.equal(byLabel.get('Subtitles').language, null)
  for (const track of tracks) {
    assert.match(track.id, /^sc-[0-9a-f]{8}$/)
    assert.equal(track.source, 'sidecar')
  }
  // Ids are stable across rescans (the menu persists the selection by id).
  assert.deepEqual(test.subtitleTest.scanSidecars(videoPath).map(track => track.id), tracks.map(track => track.id))
})

test('sidecar subtitles: duplicate languages get distinct labels', t => {
  const { root, test } = fixture(t)
  const videoPath = path.join(root, 'Show.S01E01.mkv')
  fs.writeFileSync(videoPath, '')
  fs.writeFileSync(path.join(root, 'Show.S01E01.en.srt'), '')
  fs.writeFileSync(path.join(root, 'Show.S01E01.eng.srt'), '')

  const labels = test.subtitleTest.scanSidecars(videoPath).map(track => track.label)
  // The VM realm's arrays have a different prototype, so compare serialized.
  assert.equal(JSON.stringify(labels), JSON.stringify(['English', 'English (2)']))
})

test('embedded streams: text subtitles kept, bitmap skipped, audio ordered', t => {
  const { test, probeParse } = fixture(t)
  const stderr = [
    'Input #0, matroska,webm, from \'Movie.mkv\':',
    '  Duration: 00:42:12.34, start: 0.000000, bitrate: 5000 kb/s',
    '  Stream #0:0(eng): Video: h264 (High), yuv420p(tv, bt709), 1920x1080, 23.98 fps (default)',
    '  Stream #0:1(eng): Audio: aac (LC), 48000 Hz, 5.1, fltp, 384 kb/s (default)',
    '  Stream #0:2(jpn): Audio: eac3, 48000 Hz, stereo, fltp, 192 kb/s',
    '  Stream #0:3(eng): Subtitle: subrip',
    '  Stream #0:4(jpn): Subtitle: hdmv_pgs_subtitle',
    '  Stream #0:5: Subtitle: ass (default)',
  ].join('\n')

  const info = probeParse(stderr)
  assert.equal(info.audioStreams.length, 2)
  assert.equal(info.audioStreams[1].language, 'jpn')
  assert.equal(info.audioStreams[1].channels, 2)
  assert.equal(info.subtitleStreams.length, 2)
  // The PGS stream still consumes an ordinal: `-map 0:s:<n>` counts it.
  assert.equal(JSON.stringify(info.subtitleStreams.map(stream => ({ ordinal: stream.ordinal, codec: stream.codec }))), JSON.stringify([
    { ordinal: 0, codec: 'subrip' },
    { ordinal: 2, codec: 'ass' },
  ]))

  const subtitles = test.subtitleTest.listEmbeddedSubtitles(info)
  assert.equal(JSON.stringify(subtitles.map(track => track.id)), JSON.stringify(['em-0', 'em-2']))
  assert.equal(subtitles[0].label, 'English')
  assert.equal(subtitles[0].language, 'en')
  assert.equal(subtitles[1].label, 'Embedded 2 (ass)')
  assert.equal(subtitles[1].default, true)

  const audio = test.subtitleTest.listAudioTracks(info)
  assert.equal(JSON.stringify(audio.map(track => track.index)), JSON.stringify([0, 1]))
  assert.equal(audio[0].label, 'English · AAC · 5.1')
  assert.equal(audio[0].channels, 6)
  assert.equal(audio[1].language, 'ja')
})

test('converted VTT paths stay inside the per-video cache directory', t => {
  const { test } = fixture(t)
  const cachePath = test.subtitleTest.subtitleCachePath('v_abc123', 'sc-deadbeef')
  assert.match(cachePath, /subtitles[\\/]v_abc123[\\/]sc-deadbeef\.vtt$/)
})

// --- Encoding detection: the wild is full of GBK/Big5/UTF-16 sidecars ---

test('subtitle bytes decode from BOM-marked, UTF-8, GBK and Big5 sources', t => {
  const { test } = fixture(t)
  const decode = test.subtitleTest.decodeSubtitleBytes
  const utf8Text = '1\n00:00:01,000 --> 00:00:02,000\n你好,世界\n'
  // BOMs identify their encodings outright.
  assert.equal(decode(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(utf8Text, 'utf8')])), utf8Text)
  assert.equal(decode(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(utf8Text, 'utf16le')])), utf8Text)
  // Plain UTF-8 survives the strict decode unchanged.
  assert.equal(decode(Buffer.from(utf8Text, 'utf8')), utf8Text)
  // GBK bytes (你 C4E3, 好 BAC3) are invalid UTF-8, so the strict decoder
  // rejects them and the gb18030 fallback gets its turn.
  assert.equal(decode(Buffer.from([0xC4, 0xE3, 0xBA, 0xC3])), '你好')
  // Big5 bytes (你 A741, 好 A66E) are also invalid UTF-8 and invalid GBK.
  assert.equal(decode(Buffer.from([0xA7, 0x41, 0xA6, 0x6E])), '你好')
  // ASCII (the bulk of any timing line) decodes identically everywhere.
  assert.equal(decode(Buffer.from('00:00:01,000 --> 00:00:02,000', 'latin1')), '00:00:01,000 --> 00:00:02,000')
})

test('a GBK-encoded sidecar converts to a readable UTF-8 VTT cache file', async t => {
  const { root, test } = fixture(t)
  const videoPath = path.join(root, 'legacy.mkv')
  fs.writeFileSync(videoPath, '')
  // 你好,世界 in GBK (C4E3 BAC3 2C CAC0 BDE7), written as raw bytes.
  const srt = Buffer.concat([
    Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n'),
    Buffer.from([0xC4, 0xE3, 0xBA, 0xC3, 0x2C, 0xCA, 0xC0, 0xBD, 0xE7]),
    Buffer.from('\n'),
  ])
  fs.writeFileSync(path.join(root, 'legacy.chs.srt'), srt)
  const track = test.subtitleTest.scanSidecars(videoPath)[0]
  const ok = await test.subtitleTest.ensureSubtitleVtt("v_gbk", videoPath, track)
  assert.equal(ok, true)
  const cached = fs.readFileSync(test.subtitleTest.subtitleCachePath("v_gbk", track.id), "utf8")
  assert.match(cached, /你好,世界/, "GBK bytes survived as real characters, not mojibake")
})
