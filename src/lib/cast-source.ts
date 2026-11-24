// The Chromecast Default Media Receiver is pickier than the local browser: it
// plays MP4/WebM with common codecs, and otherwise expects an adaptive stream.
// Sending the raw /video-stream URL for an MKV or HEVC file produced a black
// screen on the TV even though the desktop player had already transcoded it.
// This picks the same ABR ladder the player uses when the container or codec
// is outside the receiver's comfort zone.

export interface CastSourceInput {
  id: string
  extension?: string
  meta?: { codec?: string } | null
}

export interface CastSource {
  url: string
  contentType: string
}

const DIRECT_CONTAINERS = new Set(['mp4', 'm4v', 'webm'])
const DIRECT_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1'])

export function castSource(video: CastSourceInput, origin: string): CastSource {
  const extension = (video.extension ?? '').toLowerCase()
  const codec = (video.meta?.codec ?? '').toLowerCase()
  const direct = DIRECT_CONTAINERS.has(extension) && (codec === '' || DIRECT_CODECS.has(codec))
  if (direct) {
    return {
      url: `${origin}/video-stream/${video.id}`,
      contentType: extension === 'webm' ? 'video/webm' : 'video/mp4',
    }
  }
  return {
    url: `${origin}/video-stream/${video.id}/hls/master.m3u8`,
    contentType: 'application/x-mpegURL',
  }
}
