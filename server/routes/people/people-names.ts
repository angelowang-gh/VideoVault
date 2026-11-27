import fs from 'fs'
import path from 'path'
import type { AppData, FaceCluster, VideoInfo } from '../../core/types'
import { app } from '../../app'
import { loadData, persistFaces, persistSetting, persistVideoMeta } from '../../core/data'
import { getActiveVideoIds, scanDirectory, findVideo } from '../../core/scan'
// Cross-module wiring (symbols moved with their owning state).
import { compareStableIds, getActiveFaceClusters, guardWrite } from '../people'


export interface NameEvidence {
  kind: 'filename' | 'subtitle' | 'providedText' | 'manualLabel'
  source: string
  excerpt: string
}

export interface NameCandidate {
  name: string
  evidence: NameEvidence[]
}

export function personNameKey(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function normalizePersonName(value: unknown): string | null {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) return null
  const name = value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (name.length < 2 || name.length > 80 || name.split(' ').length > 6
    || !/^[\p{L}][\p{L}\p{M} '’·・.-]*$/u.test(name)
    || /^(?:other|unknown|新人物|person(?:\s+(?:\d+|n))?|cast|starring|actors?|actress(?:es)?|主演|演员|出演|人物|角色|姓名|名字|name|配音|演出)$/iu.test(name)) return null
  return name
}

export function nameMatchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[_.]/g, ' ').replace(/\s+/gu, ' ').trim()
}

export function findTextName(text: string, name: string): number {
  let start = 0
  while (start <= text.length - name.length) {
    const index = text.indexOf(name, start)
    if (index < 0) return -1
    if ((!/[a-z]/.test(name[0]) || !/[a-z]/.test(text[index - 1] || ''))
      && (!/[a-z]/.test(name[name.length - 1]) || !/[a-z]/.test(text[index + name.length] || ''))) return index
    start = index + 1
  }
  return -1
}

export function readNameSubtitle(filePath: string, directory: string): string {
  const limit = 512 * 1024
  const before = fs.lstatSync(filePath)
  if (before.isSymbolicLink() || !before.isFile()
    || path.dirname(fs.realpathSync(filePath)) !== directory) throw new Error('unsafe subtitle')
  if (before.size > limit) throw new Error('oversized subtitle')
  const file = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0))
  let bytes: Buffer
  try {
    const opened = fs.fstatSync(file)
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino
      || fs.lstatSync(filePath).isSymbolicLink()
      || path.dirname(fs.realpathSync(filePath)) !== directory) throw new Error('unsafe subtitle')
    if (opened.size > limit) throw new Error('oversized subtitle')
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    while (length < buffer.length) {
      const count = fs.readSync(file, buffer, length, buffer.length - length, length)
      if (!count) break
      length += count
    }
    if (length > limit) throw new Error('oversized subtitle')
    bytes = buffer.subarray(0, length)
  } finally {
    fs.closeSync(file)
  }
  let text: string
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    const littleEndian = bytes[0] === 0xff
    bytes = bytes.subarray(2)
    if (bytes.length % 2) throw new Error('unsupported subtitle encoding')
    if (!littleEndian) bytes = Buffer.from(bytes).swap16()
    text = bytes.toString('utf16le')
  } else {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3)
    text = bytes.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error('unsupported subtitle encoding')
  }
  // Control characters and lone surrogates are what a mis-decoded subtitle
  // turns into; the range is the point, not an accident.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\uD800-\uDFFF]/u.test(text)) throw new Error('unsupported subtitle encoding')
  return text
}

export function getNameSuggestions(data: AppData, video: VideoInfo, providedText?: string) {
  const warnings = new Set<string>()
  const candidates = new Map<string, NameCandidate>()
  const vocabulary = new Map<string, string>()
  const basename = path.basename(video.path)
  const stem = path.basename(basename, path.extname(basename))
  const manualName = normalizePersonName(video.meta.person)
  for (const value of [manualName, ...(Array.isArray(data.persons) ? data.persons : [])]) {
    const name = normalizePersonName(value)
    if (name && !vocabulary.has(personNameKey(name))) vocabulary.set(personNameKey(name), name)
  }
  const knownNames = [...vocabulary.values()].map(name => ({ name, match: nameMatchText(name) }))
  let scannedSources = 0
  const add = (name: string, kind: NameEvidence['kind'], source: string, text: string, start = 0) => {
    const key = personNameKey(name)
    const candidate = candidates.get(key) || { name, evidence: [] }
    const excerptText = text.replace(/\s+/gu, ' ').trim()
    if (excerptText.length > 240) warnings.add('Evidence excerpts truncated to 240 characters.')
    const evidence = { kind, source: path.basename(source), excerpt: excerptText.slice(start, start + 240) }
    if (candidate.evidence.some(item => item.kind === evidence.kind
      && personNameKey(item.source) === personNameKey(evidence.source)
      && personNameKey(item.excerpt) === personNameKey(evidence.excerpt))) return
    if (candidate.evidence.length < 5) candidate.evidence.push(evidence)
    else warnings.add('Evidence truncated to 5 entries per candidate.')
    candidates.set(key, candidate)
  }
  const scan = (kind: NameEvidence['kind'], source: string, text: string) => {
    scannedSources++
    for (const rawLine of text.split(/\r\n|[\n\r\u2028\u2029]/u)) {
      const line = rawLine.normalize('NFKC').replace(/\s+/gu, ' ').trim()
      if (!line) continue
      const displayLine = line.replace(/[_.]/g, ' ').replace(/\s+/gu, ' ').trim()
      const matchedText = displayLine.toLowerCase()
      for (const known of knownNames) {
        const index = findTextName(matchedText, known.match)
        const start = line.length <= 240 ? 0 : Math.max(0, index - 60)
        if (index >= 0) add(known.name, kind, source, line.length <= 240 ? line : displayLine, start)
      }
      const label = kind === 'filename'
        ? /(?:^|[_.\s-])(?:主演|演员|出演|cast|starring)\s*:\s*(.+)$/iu.exec(line)
        : /^(?:主演|演员|出演|cast|starring)\s*:\s*(.+)$/iu.exec(line)
      if (!label) continue
      const names = kind === 'filename' ? label[1].replace(/[_.]/g, ' ') : label[1]
      let offset = 0
      for (const value of names.split(/[,、;；&/|。]+/u)) {
        const index = names.indexOf(value, offset)
        offset = index + value.length
        const name = normalizePersonName(value)
        const start = line.length <= 240 ? 0 : Math.max(0, label.index + label[0].length - label[1].length + index - 60)
        if (name) add(vocabulary.get(personNameKey(name)) || name, kind, source, line, start)
      }
    }
  }
  if (manualName) {
    scannedSources++
    add(manualName, 'manualLabel', basename, video.meta.person)
  }
  scan('filename', basename, stem)
  if (providedText !== undefined) scan('providedText', 'providedText', providedText)
  try {
    const directory = fs.realpathSync(path.dirname(video.path))
    const sidecars = fs.readdirSync(directory).filter(name => {
      const extension = path.extname(name)
      if (!/^\.(?:srt|vtt)$/i.test(extension)) return false
      const candidateStem = name.slice(0, -extension.length).toLowerCase()
      const videoStem = stem.toLowerCase()
      return candidateStem === videoStem || (candidateStem.startsWith(videoStem)
        && /^\.[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(candidateStem.slice(videoStem.length)))
    }).sort(compareStableIds)
    if (sidecars.length > 6) warnings.add('Subtitle sidecars truncated to 6 files.')
    for (const sidecar of sidecars.slice(0, 6)) {
      try {
        scan('subtitle', sidecar, readNameSubtitle(path.join(directory, sidecar), directory))
      } catch (error) {
        const reason = error instanceof Error && ['unsafe subtitle', 'oversized subtitle', 'unsupported subtitle encoding'].includes(error.message)
          ? error.message : 'unreadable subtitle'
        warnings.add(`${sidecar}: skipped ${reason}.`)
      }
    }
  } catch {
    warnings.add(`${basename}: subtitle directory could not be read.`)
  }
  const sorted = [...candidates.values()].sort((a, b) => b.evidence.length - a.evidence.length
    || compareStableIds(personNameKey(a.name), personNameKey(b.name)) || compareStableIds(a.name, b.name))
  if (sorted.length > 20) warnings.add('Candidates truncated to 20 names.')
  return { candidates: sorted.slice(0, 20), warnings: [...warnings], scannedSources }
}

app.post('/api/videos/:videoId/name-suggestions', (req, res) => {
  if (!guardWrite(req, res)) return
  const { videoId } = req.params
  const body = req.body === undefined ? {} : req.body
  if (!/^v_[a-z0-9]+$/.test(videoId) || !body || typeof body !== 'object' || Array.isArray(body)
    || (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > 20000))) {
    res.status(400).json({ success: false, error: 'Invalid video id or text (maximum 20000 characters)' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    res.json({ success: true, data: getNameSuggestions(data, video, body.text) })
  } catch {
    res.status(500).json({ success: false, error: 'Name suggestions could not be read' })
  }
})

app.put('/api/videos/:videoId/person-name', (req, res) => {
  if (!guardWrite(req, res)) return
  const { videoId } = req.params
  const body = req.body
  if (!/^v_[a-z0-9]+$/.test(videoId) || !body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ success: false, error: 'Invalid video id or confirmation body' })
    return
  }
  const name = normalizePersonName(body.name)
  const { expectedPerson, clusterId, expectedClusterName } = body
  if (!name || typeof expectedPerson !== 'string'
    || (clusterId !== undefined && (typeof clusterId !== 'string' || !clusterId.trim() || clusterId.length > 100
      || typeof expectedClusterName !== 'string'))
    || (expectedClusterName !== undefined && typeof expectedClusterName !== 'string')) {
    res.status(400).json({ success: false, error: 'A valid name and expected current names are required' })
    return
  }
  try {
    const data = loadData(true)
    const video = findVideo(data, videoId)
    if (!video) {
      res.status(404).json({ success: false, error: 'Video not found in loaded folders' })
      return
    }
    if ((video.meta.person || '') !== expectedPerson) {
      res.status(409).json({ success: false, error: 'Video person has changed' })
      return
    }
    let cluster: FaceCluster | null = null
    if (clusterId !== undefined) {
      cluster = Object.prototype.hasOwnProperty.call(data.faceClusters, clusterId) ? data.faceClusters[clusterId] : null
      const activeVideoIds = getActiveVideoIds(data)
      // Membership records, not cached faceIds or identity similarity, establish activity.
      if (!cluster || !Object.values(data.faces).some(face => face && face.clusterId === clusterId && activeVideoIds.has(face.videoId))) {
        res.status(404).json({ success: false, error: 'Cluster not found in loaded folders' })
        return
      }
      if (cluster.name !== expectedClusterName) {
        res.status(409).json({ success: false, error: 'Cluster name has changed' })
        return
      }
    }
    data.videoMeta[videoId] = { ...video.meta, person: name }
    const persons = Array.isArray(data.persons) ? data.persons : []
    if (!persons.some(person => typeof person === 'string' && personNameKey(person) === personNameKey(name))) {
      data.persons = [...persons, name]
    }
    if (cluster) cluster.name = name
    persistVideoMeta(videoId)
    persistSetting('persons')
    if (cluster) persistFaces([], [cluster.id], [])
    res.json({ success: true, data: {
      person: name,
      persons: data.persons.filter(person => typeof person === 'string'),
      cluster: cluster ? { id: cluster.id, name: cluster.name } : null,
    } })
  } catch {
    res.status(500).json({ success: false, error: 'Person name could not be saved' })
  }
})

// --- Cluster name suggestions (metadata inference, nothing leaves the machine) ---
// Performer names travel in filenames: a token that appears in nearly every
// video of one face cluster while staying rare across the rest of the library
// is very likely that performer's name. Studio prefixes and genre words fail
// the concentration test because they repeat across many different clusters.
// No face images are uploaded anywhere; suggestions need explicit confirmation.

export const AUTO_CLUSTER_NAME_RE = /^Person\s+\d+$/i

export const CJK_NAME_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]/
// A capitalized Latin word, allowing internal apostrophes/hyphens (O'Brien,
// Jean-Luc) but demanding an uppercase first letter and lowercase interior:
// real name tokens in filenames look like that, while release tags (x264,
// 1080p, HEVC) and CamelCase compounds (handled separately below) do not.
export const LATIN_NAME_WORD = "[A-Z][\\p{Ll}\\p{M}'’-]{1,15}"
// Two or three such words joined by the filename separators — "Alice_Smith",
// "Bob.Jones". Capped at two words on purpose: a third greedy word swallows
// the title that usually follows the name ("Alice_Smith.Beach" would become
// "Alice Smith Beach"), and first+last is the dominant filename convention.
export const LATIN_NAME_PHRASE_RE = new RegExp(
  `(?:^|[^\\p{L}\\p{M}])(${LATIN_NAME_WORD}[ ._-]${LATIN_NAME_WORD})(?=$|[^\\p{L}\\p{M}])`,
  'gu'
)
// CamelCase compound ("AliceSmith") splits into two capitalized words.
export const CAMEL_NAME_RE = /^[A-Z][a-z]{2,15}[A-Z][a-z]{2,15}(?:[A-Z][a-z]{2,15})*$/

export function tokenizeNameCandidates(stem: string): string[] {
  const tokens = new Set<string>()
  for (const raw of stem.split(/[^\p{L}\p{M}]+/u)) {
    if (raw.length < 2 || raw.length > 12) continue
    // CJK names survive as whole tokens, exactly as before.
    if (CJK_NAME_CHAR_RE.test(raw)) {
      if (normalizePersonName(raw)) tokens.add(raw)
      continue
    }
    // CamelCase compounds become spaced name candidates ("AliceSmith" ->
    // "Alice Smith"); plain lowercase or acronym tokens are noise.
    if (CAMEL_NAME_RE.test(raw)) {
      const split = raw.replace(/([a-z])([A-Z])/g, '$1 $2')
      if (normalizePersonName(split)) tokens.add(split)
    }
  }
  // Multiword capitalized phrases spanning separators ("Alice_Smith",
  // "Jean.Luc_Picard") are the strongest Latin filename signal.
  for (const match of stem.matchAll(LATIN_NAME_PHRASE_RE)) {
    const phrase = match[1].replace(/[._-]+/g, ' ').replace(/\s+/gu, ' ').trim()
    if (normalizePersonName(phrase)) tokens.add(phrase)
  }
  return [...tokens]
}

export interface ClusterNameCandidate {
  name: string
  score: number
  inCluster: number
  inLibrary: number
}

export interface ClusterNameSuggestion {
  clusterId: string
  clusterName: string
  repFaceUrl: string
  faceCount: number
  videoCount: number
  confidence: 'high' | 'medium' | 'low'
  candidates: ClusterNameCandidate[]
}

export function getClusterNameSuggestions(data: AppData): { suggestions: ClusterNameSuggestion[]; total: number } {
  const activeIds = getActiveVideoIds(data)
  const clusters = getActiveFaceClusters(data, activeIds, false)

  // Tokenize every active video filename once, and count token frequency
  // across the whole library for the concentration signal.
  const tokensByVideo = new Map<string, Set<string>>()
  const tokenLibraryCount = new Map<string, number>()
  for (const scanPath of data.scanPaths) {
    for (const video of scanDirectory(scanPath, data.videoTags, data.videoMeta)) {
      const stem = path.basename(video.name, path.extname(video.name))
      const tokens = new Set(tokenizeNameCandidates(stem))
      tokensByVideo.set(video.id, tokens)
      for (const token of tokens) tokenLibraryCount.set(token, (tokenLibraryCount.get(token) || 0) + 1)
    }
  }
  const vocabulary = new Set((Array.isArray(data.persons) ? data.persons : []).map(personNameKey))

  const suggestions: ClusterNameSuggestion[] = []
  for (const cluster of clusters) {
    if (!AUTO_CLUSTER_NAME_RE.test(cluster.name)) continue
    const videoIds = [...new Set(cluster.faceIds
      .map(faceId => data.faces[faceId]?.videoId)
      .filter((videoId): videoId is string => !!videoId && activeIds.has(videoId)))]
    if (videoIds.length === 0) continue
    const inCluster = new Map<string, number>()
    for (const videoId of videoIds) {
      for (const token of tokensByVideo.get(videoId) ?? []) {
        inCluster.set(token, (inCluster.get(token) || 0) + 1)
      }
    }
    const candidates: ClusterNameCandidate[] = []
    for (const [name, count] of inCluster) {
      const inLibrary = tokenLibraryCount.get(name) || count
      const coverage = count / videoIds.length
      // A prolific performer legitimately appears in more videos than one
      // cluster covers, so the library-wide share only needs to separate
      // performer names from studio prefixes and genre words (which repeat
      // across hundreds of videos) — hence the gentle, capped penalty.
      const concentration = inLibrary > 0 ? count / inLibrary : 1
      let score = coverage * (0.5 + 0.5 * Math.min(1, concentration * 2))
      if (vocabulary.has(personNameKey(name))) score *= 1.3
      candidates.push({ name, score, inCluster: count, inLibrary })
    }
    candidates.sort((a, b) => b.score - a.score || compareStableIds(a.name, b.name))
    const top = candidates.slice(0, 3)
    if (top.length === 0) continue
    const best = top[0]
    const coverage = best.inCluster / videoIds.length
    const concentration = best.inLibrary > 0 ? best.inCluster / best.inLibrary : 1
    let confidence: ClusterNameSuggestion['confidence'] = 'low'
    if (videoIds.length >= 3 && best.inCluster >= 3 && coverage >= 0.6 && concentration >= 0.3) confidence = 'high'
    else if (best.inCluster >= 2 && coverage >= 0.5) confidence = 'medium'
    suggestions.push({
      clusterId: cluster.id,
      clusterName: cluster.name,
      repFaceUrl: cluster.faceIds.length > 0 ? `/api/face-thumbs/${cluster.faceIds[0]}` : '',
      faceCount: cluster.faceIds.length,
      videoCount: videoIds.length,
      confidence,
      candidates: top,
    })
  }
  const confidenceRank = { high: 0, medium: 1, low: 2 } as const
  suggestions.sort((a, b) => confidenceRank[a.confidence] - confidenceRank[b.confidence]
    || (b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0)
    || compareStableIds(a.clusterId, b.clusterId))
  return { suggestions, total: suggestions.length }
}

app.get('/api/face-clusters/name-suggestions', (_req, res) => {
  // Even a first request with no data file must not create records or directories.
  const data = loadData(true)
  res.json({ success: true, data: getClusterNameSuggestions(data) })
})

