import assert from 'node:assert/strict'
import { test } from 'node:test'
import { castSource } from './cast-source.ts'

test('a receiver-friendly MP4 is cast directly', () => {
  assert.deepEqual(castSource({ id: 'v1', extension: 'mp4', meta: { codec: 'h264' } }, 'http://tv'), {
    url: 'http://tv/video-stream/v1',
    contentType: 'video/mp4',
  })
  assert.deepEqual(castSource({ id: 'v2', extension: 'MP4' }, 'http://tv'), {
    url: 'http://tv/video-stream/v2',
    contentType: 'video/mp4',
  })
  assert.deepEqual(castSource({ id: 'v3', extension: 'webm', meta: { codec: 'vp9' } }, 'http://tv'), {
    url: 'http://tv/video-stream/v3',
    contentType: 'video/webm',
  })
})

test('containers or codecs the receiver cannot open go through the ABR ladder', () => {
  const hls = id => ({
    url: `http://tv/video-stream/${id}/hls/master.m3u8`,
    contentType: 'application/x-mpegURL',
  })
  // Container it does not demux.
  assert.deepEqual(castSource({ id: 'v4', extension: 'mkv', meta: { codec: 'h264' } }, 'http://tv'), hls('v4'))
  assert.deepEqual(castSource({ id: 'v5', extension: 'avi' }, 'http://tv'), hls('v5'))
  // Container it accepts, codec it does not decode.
  assert.deepEqual(castSource({ id: 'v6', extension: 'mp4', meta: { codec: 'hevc' } }, 'http://tv'), hls('v6'))
  assert.deepEqual(castSource({ id: 'v7', extension: 'm4v', meta: { codec: 'mpeg4' } }, 'http://tv'), hls('v7'))
})
