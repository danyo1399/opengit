/** Pure helpers for image path detection, metadata formatting, and zoom math. */

const RASTER_IMAGE_EXT = /\.(png|apng|jpe?g|jfif|gif|webp|bmp|ico|avif)$/i
const SVG_EXT = /\.svg$/i

/** True for binary raster image formats rendered directly by Chromium. */
export const isRasterImagePath = (file: string): boolean => RASTER_IMAGE_EXT.test(file)

/** True for SVG vector image files, which can be both previewed and edited as text. */
export const isSvgPath = (file: string): boolean => SVG_EXT.test(file)

/** True for any image file format supported by the image viewer. */
export const isImagePath = (file: string): boolean => isRasterImagePath(file) || isSvgPath(file)

/** Largest image size (in bytes) previewed inline inside FileView. */
export const MAX_IMAGE_VIEW_BYTES = 32 * 1024 * 1024

const MIME_LABELS: Readonly<Record<string, string>> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
  'image/bmp': 'BMP',
  'image/x-icon': 'ICO',
  'image/vnd.microsoft.icon': 'ICO',
  'image/avif': 'AVIF',
  'image/svg+xml': 'SVG',
}

/** Extract MIME type and decoded byte size from a base64 data URL. */
export function dataUrlMeta(dataUrl: string): { mimeType: string; byteSize: number } | null {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=]*)$/.exec(dataUrl)
  if (!match) return null
  const [, mimeType, b64] = match
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  const byteSize = Math.max(0, Math.floor((b64.length * 3) / 4) - padding)
  return { mimeType: mimeType.toLowerCase(), byteSize }
}

/** Human-readable format label for an image MIME type or file path. */
export function imageFormatLabel(mimeType?: string | null, filePath?: string): string {
  if (mimeType) {
    const label = MIME_LABELS[mimeType.toLowerCase()]
    if (label) return label
  }
  if (filePath) {
    const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
    const base = filePath.slice(slash + 1)
    const dot = base.lastIndexOf('.')
    if (dot > 0 && dot < base.length - 1) return base.slice(dot + 1).toUpperCase()
  }
  return 'Image'
}

/** Encode SVG source markup as a safe UTF-8 data URL for rendering inside `<img>`. */
export function svgToDataUrl(source: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
}

export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8] as const
export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 8

/** Clamp a zoom factor into the supported viewer range. */
export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

/** Step to the next preset zoom level in the requested direction. */
export function stepZoom(current: number, direction: 1 | -1): number {
  if (direction > 0) {
    for (const step of ZOOM_STEPS) {
      if (step > current * 1.001) return clampZoom(step)
    }
    return MAX_ZOOM
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
    const step = ZOOM_STEPS[i]
    if (step < current * 0.999) return clampZoom(step)
  }
  return MIN_ZOOM
}

/** Compute the zoom scale needed to fit an image inside a viewport without upscaling above 100%. */
export function fitZoom(
  naturalWidth: number,
  naturalHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 32,
): number {
  if (naturalWidth <= 0 || naturalHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return 1
  const availableW = Math.max(1, viewportWidth - padding)
  const availableH = Math.max(1, viewportHeight - padding)
  return Math.min(availableW / naturalWidth, availableH / naturalHeight, 1)
}

/** Format a numeric scale factor as a rounded percentage string, e.g. "100%". */
export function formatZoomPercent(scale: number): string {
  return `${Math.round(scale * 100)}%`
}
