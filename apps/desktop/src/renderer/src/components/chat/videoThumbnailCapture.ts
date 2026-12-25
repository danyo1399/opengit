/**
 * Renderer-side offscreen `<video>` + `<canvas>` poster frame capture and
 * basic media metadata extraction (duration, width, height). Never throws;
 * gracefully returns `null` on unsupported codecs or unreadable streams.
 */

export interface CapturedVideoPoster {
  dataUrl: string
  mediaDurationMs: number | null
  mediaWidth: number | null
  mediaHeight: number | null
}

const attemptedKeys = new Set<string>()
const CAPTURE_TIMEOUT_MS = 8_000

/** Mark a key as attempted so unsupported codecs do not retry in a loop. */
export function hasAttemptedPosterCapture(key: string): boolean {
  return attemptedKeys.has(key)
}

export function markAttemptedPosterCapture(key: string): void {
  attemptedKeys.add(key)
}

export function resetPosterCaptureAttempts(): void {
  attemptedKeys.clear()
}

/**
 * Decode one poster frame from `mediaUrl` using an offscreen `<video>` element
 * and downscale to at most `maxDimension` pixels on the longest edge.
 */
export async function captureVideoPosterFrame(
  mediaUrl: string,
  maxDimension = 320,
): Promise<CapturedVideoPoster | null> {
  if (typeof document === 'undefined') return null

  return new Promise<CapturedVideoPoster | null>((resolve) => {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.crossOrigin = 'anonymous'

    let settled = false
    let seekAttempted = false

    const cleanup = () => {
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('loadeddata', onFrameReady)
      video.removeEventListener('seeked', onFrameReady)
      video.removeEventListener('error', onError)
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
      } catch {
        // Ignore cleanup errors.
      }
    }

    const finish = (result: CapturedVideoPoster | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      cleanup()
      resolve(result)
    }

    const captureCurrentFrame = (): CapturedVideoPoster | null => {
      const width = video.videoWidth
      const height = video.videoHeight
      if (!width || !height) return null
      const durationMs =
        Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : null

      const scale = Math.min(1, maxDimension / Math.max(width, height))
      const targetW = Math.max(1, Math.round(width * scale))
      const targetH = Math.max(1, Math.round(height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = targetW
      canvas.height = targetH
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      try {
        ctx.drawImage(video, 0, 0, targetW, targetH)
        let dataUrl = canvas.toDataURL('image/webp', 0.82)
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.82)
        }
        if (!dataUrl || !dataUrl.startsWith('data:image/')) return null
        return {
          dataUrl,
          mediaDurationMs: durationMs,
          mediaWidth: width,
          mediaHeight: height,
        }
      } catch {
        return null
      }
    }

    const onLoadedMetadata = () => {
      if (settled) return
      if (!seekAttempted && Number.isFinite(video.duration) && video.duration > 0.25) {
        seekAttempted = true
        try {
          video.currentTime = Math.min(0.15, video.duration / 4)
        } catch {
          // If seek throws, wait for loadeddata.
        }
      }
    }

    const onFrameReady = () => {
      if (settled) return
      if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return
      finish(captureCurrentFrame())
    }

    const onError = () => {
      finish(null)
    }

    const timer = window.setTimeout(() => {
      // If we have video dimensions at timeout, still capture the current frame before giving up.
      finish(captureCurrentFrame())
    }, CAPTURE_TIMEOUT_MS)

    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('loadeddata', onFrameReady)
    video.addEventListener('seeked', onFrameReady)
    video.addEventListener('error', onError)
    video.src = mediaUrl
    video.load()
  })
}
