/**
 * Shared validation, Markdown placeholder manipulation, and filename sanitization
 * helpers for attaching images when creating an issue.
 */

export const MAX_ISSUE_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_ISSUE_IMAGES = 20

export const SUPPORTED_ISSUE_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
] as const

export type SupportedIssueImageMimeType = (typeof SUPPORTED_ISSUE_IMAGE_TYPES)[number]

export const ISSUE_IMAGE_ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,image/svg+xml,.png,.jpg,.jpeg,.gif,.webp,.svg'

const MIME_TO_EXT: Record<SupportedIssueImageMimeType, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
}

const EXT_TO_MIME: Record<string, SupportedIssueImageMimeType> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
}

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_ISSUE_IMAGE_TYPES)

function baseNameOf(fileName: string): string {
  return fileName.split(/[\\/]/).pop() || ''
}

function extNameOf(fileName: string): string {
  const base = baseNameOf(fileName)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Resolve a supported issue image MIME type from a declared MIME type or filename extension. */
export function detectIssueImageMimeType(name: string, declaredType?: string): SupportedIssueImageMimeType | null {
  const normalized = (declaredType ?? '').split(';')[0].trim().toLowerCase()
  const mapped = normalized === 'image/jpg' ? 'image/jpeg' : normalized
  if (SUPPORTED_SET.has(mapped)) {
    return mapped as SupportedIssueImageMimeType
  }
  const ext = extNameOf(name)
  return EXT_TO_MIME[ext] ?? null
}

/** Default alt text derived from a filename (strips extension and replaces dots with spaces). */
export function defaultIssueImageAlt(name: string): string {
  const base = baseNameOf(name).trim()
  if (!base) return 'image'
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const clean = stem.replace(/\./g, ' ').replace(/\s+/g, ' ').trim()
  return clean || 'image'
}

/** Escape characters that can break out of Markdown image alt text. */
export function escapeMarkdownAlt(alt: string): string {
  return alt
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/[\r\n]+/g, ' ')
}

/** Escape characters that can break out of an inline Markdown image URL destination. */
export function escapeMarkdownUrl(url: string): string {
  return url.replace(/\)/g, '%29').replace(/"/g, '%22').replace(/\s/g, '%20')
}

/** Sanitize a filename to a safe basename with a matching supported image extension. */
export function sanitizeIssueImageFilename(name: string, mimeType: string): string {
  const resolvedMime = detectIssueImageMimeType(name, mimeType) ?? 'image/png'
  const rawBase = baseNameOf(name)
  const sanitized = rawBase.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'image'
  const ext = extNameOf(sanitized)
  if (ext && EXT_TO_MIME[ext]) return sanitized
  const stem = ext ? sanitized.slice(0, -ext.length) : sanitized
  return `${stem || 'image'}${MIME_TO_EXT[resolvedMime]}`
}

/** Deduplicate filenames case-insensitively by appending `-2`, `-3`, etc. before the extension. */
export function uniqueIssueImageFilename(filename: string, used: Set<string>): string {
  const ext = extNameOf(filename)
  const stem = ext ? filename.slice(0, -ext.length) : filename
  let candidate = filename
  let attempt = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${attempt++}${ext}`
  }
  used.add(candidate.toLowerCase())
  return candidate
}

/** Format byte count cleanly for UI chips and validation messages. */
export function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

/** Validate a staged image's type and size, returning an error message or `null` if valid. */
export function validateIssueImage(image: { name: string; mimeType: string; sizeBytes: number }): string | null {
  const label = baseNameOf(image.name) || 'image'
  const mime = detectIssueImageMimeType(label, image.mimeType)
  if (!mime) {
    return `${label}: unsupported image format. Use PNG, JPEG, GIF, WebP, or SVG.`
  }
  if (!Number.isFinite(image.sizeBytes) || image.sizeBytes <= 0) {
    return `${label}: image file is empty.`
  }
  if (image.sizeBytes > MAX_ISSUE_IMAGE_BYTES) {
    return `${label}: image is ${formatImageSize(image.sizeBytes)}, which exceeds the 10 MB limit.`
  }
  return null
}

/** Build the Markdown placeholder inserted into the description for a staged image. */
export function issueImagePlaceholder(id: string, alt: string): string {
  return `![${escapeMarkdownAlt(alt)}](attachment:${id})`
}

/**
 * Insert one or more Markdown placeholders at `[selectionStart, selectionEnd]`
 * with clean blank-line separation from surrounding text.
 */
export function insertImagePlaceholders(
  body: string,
  selectionStart: number,
  selectionEnd: number,
  placeholders: readonly string[],
): { body: string; cursor: number } {
  if (placeholders.length === 0) {
    return { body, cursor: selectionEnd }
  }
  const start = Math.max(0, Math.min(selectionStart, body.length))
  const end = Math.max(start, Math.min(selectionEnd, body.length))
  const before = body.slice(0, start)
  const after = body.slice(end)
  const block = placeholders.join('\n\n')

  let prefix = ''
  if (before.length > 0) {
    if (before.endsWith('\n\n')) prefix = ''
    else if (before.endsWith('\n')) prefix = '\n'
    else prefix = '\n\n'
  }

  let suffix = ''
  if (after.length > 0) {
    if (after.startsWith('\n\n')) suffix = ''
    else if (after.startsWith('\n')) suffix = '\n'
    else suffix = '\n\n'
  }

  const nextBody = `${before}${prefix}${block}${suffix}${after}`
  const cursor = before.length + prefix.length + block.length
  return { body: nextBody, cursor }
}

/** Remove the Markdown placeholder(s) for `id` and tidy surrounding blank lines. */
export function removeImagePlaceholder(body: string, id: string): string {
  const escapedId = escapeRegExp(id)
  const pattern = new RegExp(`!\\[[^\\]]*\\]\\(attachment:${escapedId}\\)`, 'g')
  if (!pattern.test(body)) return body
  const stripped = body.replace(pattern, '')
  return stripped
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
}

/**
 * Replace `attachment:<id>` placeholders in `body` with their uploaded URLs in-place,
 * preserving user-customized position and alt text. Any uploaded image whose placeholder
 * is missing from `body` is appended at the end.
 */
export function embedUploadedIssueImages(
  body: string,
  uploaded: readonly { id: string; alt: string; url: string }[],
): string {
  let next = body
  const unreferenced: string[] = []
  for (const item of uploaded) {
    const escapedUrl = escapeMarkdownUrl(item.url)
    const tokenPattern = new RegExp(`(\\]\\()attachment:${escapeRegExp(item.id)}(\\))`, 'g')
    let replaced = false
    next = next.replace(tokenPattern, (_match, open: string, close: string) => {
      replaced = true
      return `${open}${escapedUrl}${close}`
    })
    if (!replaced) {
      unreferenced.push(`![${escapeMarkdownAlt(item.alt)}](${escapedUrl})`)
    }
  }
  if (unreferenced.length === 0) return next
  const trimmedEnd = next.replace(/\s+$/, '')
  const appendix = unreferenced.join('\n\n')
  return trimmedEnd ? `${trimmedEnd}\n\n${appendix}` : appendix
}
