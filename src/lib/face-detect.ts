import * as faceapi from '@vladmandic/face-api'

// Lazy singleton: models are loaded on first use (~7MB from /models)
let modelsPromise: Promise<boolean> | null = null

export function loadFaceModels(): Promise<boolean> {
  if (!modelsPromise) {
    modelsPromise = (async () => {
      try {
        await faceapi.nets.tinyFaceDetector.loadFromUri('/models')
        await faceapi.nets.faceLandmark68Net.loadFromUri('/models')
        await faceapi.nets.faceRecognitionNet.loadFromUri('/models')
        return true
      } catch (err) {
        console.error('Failed to load face recognition models:', err)
        modelsPromise = null
        return false
      }
    })()
  }
  return modelsPromise
}

export interface DetectedFace {
  descriptor: number[]
  thumbDataUrl: string
}

// Detect faces on a captured video frame, returning descriptors + cropped avatars
export async function detectFacesInCanvas(canvas: HTMLCanvasElement): Promise<DetectedFace[]> {
  const results = await faceapi
    .detectAllFaces(canvas, new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.6 }))
    .withFaceLandmarks()
    .withFaceDescriptors()

  const faces: DetectedFace[] = []
  // Faces below this size yield unreliable descriptors and are usually
  // detector noise on low-quality frames; skipping them beats matching junk.
  const minFaceSize = Math.min(canvas.width, canvas.height) * 0.08
  for (const r of results) {
    const box = r.detection.box
    if (box.width < minFaceSize || box.height < minFaceSize) continue
    // Expand the box and crop a square region for the avatar
    const size = Math.max(box.width, box.height) * 1.5
    const cx = box.x + box.width / 2
    const cy = box.y + box.height / 2
    const sx = Math.max(0, cx - size / 2)
    const sy = Math.max(0, cy - size / 2)
    const sw = Math.min(size, canvas.width - sx)
    const sh = Math.min(size, canvas.height - sy)
    if (sw < 10 || sh < 10) continue

    const faceCanvas = document.createElement('canvas')
    faceCanvas.width = 96
    faceCanvas.height = 96
    const ctx = faceCanvas.getContext('2d')
    if (!ctx) continue
    ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, 96, 96)

    faces.push({
      descriptor: Array.from(r.descriptor),
      thumbDataUrl: faceCanvas.toDataURL('image/jpeg', 0.8),
    })
  }
  return faces
}

// Keep one face per person within a single video (dedupe similar descriptors)
export function dedupeFaces(faces: DetectedFace[]): DetectedFace[] {
  const kept: DetectedFace[] = []
  for (const f of faces) {
    let dup = false
    for (const k of kept) {
      let sum = 0
      for (let i = 0; i < f.descriptor.length; i++) {
        const d = f.descriptor[i] - k.descriptor[i]
        sum += d * d
      }
      if (Math.sqrt(sum) < 0.45) { dup = true; break }
    }
    if (!dup) kept.push(f)
  }
  return kept
}
