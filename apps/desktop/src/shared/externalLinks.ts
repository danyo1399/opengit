/**
 * Shared validation, canonicalization, and log-sanitization helpers for
 * external web URLs (`http:` / `https:`) opened via the system browser.
 */

const ALLOWED_EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:'])
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/
const CONTROL_CHAR_GLOBAL_PATTERN = /[\u0000-\u001f\u007f]/g
const MAX_LOG_PATHNAME_LENGTH = 96
const EMBEDDED_WEB_URL_PATTERN = /https?:\/\/[^\s"'<>)\]]+/gi
const SANITIZED_URL_SENTINEL = '\u0000__OPENGIT_SANITIZED_URL__\u0000'

export interface SanitizedExternalUrl {
  origin: string
  pathname: string
  hasQuery: boolean
  hasFragment: boolean
  protocol?: string
}

/**
 * Parse and validate an external web URL. Rejects non-string/empty inputs,
 * ASCII control characters (including `\r`, `\n`, `\0`, `\t`), malformed URLs,
 * and any protocol outside `http:` / `https:`.
 */
export function parseAllowedExternalUrl(rawUrl: unknown): URL {
  if (typeof rawUrl !== 'string') {
    throw new Error('Invalid external URL')
  }
  if (CONTROL_CHAR_PATTERN.test(rawUrl)) {
    throw new Error('Refusing to open a link containing control characters')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error('Invalid external URL')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid external URL')
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Refusing to open a link with protocol "${parsed.protocol}"`)
  }
  return parsed
}

/** Return true when `rawUrl` is a valid `http:` or `https:` URL free of control characters. */
export function isAllowedExternalUrl(rawUrl: unknown): boolean {
  try {
    parseAllowedExternalUrl(rawUrl)
    return true
  } catch {
    return false
  }
}

function truncatePathname(pathname: string, maxLength = MAX_LOG_PATHNAME_LENGTH): string {
  const clean = pathname.replace(CONTROL_CHAR_GLOBAL_PATTERN, '')
  if (clean.length <= maxLength) return clean
  return `${clean.slice(0, maxLength - 1)}…`
}

/**
 * Produce a log-safe summary of a URL: `{ origin, pathname (truncated), hasQuery, hasFragment }`.
 * Never includes query strings, fragments, userinfo, or raw unparsed URL tokens.
 */
export function sanitizeExternalUrlForLog(rawUrl: unknown): SanitizedExternalUrl {
  if (rawUrl instanceof URL) {
    const allowed = ALLOWED_EXTERNAL_PROTOCOLS.has(rawUrl.protocol)
    return {
      origin: allowed && rawUrl.origin !== 'null' ? rawUrl.origin : '',
      pathname: allowed ? truncatePathname(rawUrl.pathname) : '',
      hasQuery: rawUrl.search.length > 0,
      hasFragment: rawUrl.hash.length > 0,
      ...(allowed ? {} : { protocol: rawUrl.protocol }),
    }
  }
  if (typeof rawUrl !== 'string') {
    return { origin: '', pathname: '', hasQuery: false, hasFragment: false }
  }
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(trimmed)
    const allowed = ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)
    return {
      origin: allowed && parsed.origin !== 'null' ? parsed.origin : '',
      pathname: allowed ? truncatePathname(parsed.pathname) : '',
      hasQuery: parsed.search.length > 0,
      hasFragment: parsed.hash.length > 0,
      ...(allowed ? {} : { protocol: parsed.protocol }),
    }
  } catch {
    return {
      origin: '',
      pathname: '',
      hasQuery: trimmed.includes('?'),
      hasFragment: trimmed.includes('#'),
    }
  }
}

/** Compact log/activity display label for a URL with userinfo, query, and fragment stripped. */
export function formatSanitizedExternalUrl(rawUrl: unknown): string {
  const safe = sanitizeExternalUrlForLog(rawUrl)
  if (safe.origin) return `${safe.origin}${safe.pathname}`
  if (safe.protocol) return `${safe.protocol}//`
  return '(invalid URL)'
}

/**
 * Strip query strings, fragments, and userinfo from any URLs echoed inside an
 * OS or runtime error message before logging or returning it to the renderer.
 */
export function sanitizeErrorTextForExternalUrl(message: string, parsed?: URL, rawUrl?: string): string {
  const replacement = parsed ? formatSanitizedExternalUrl(parsed) : rawUrl ? formatSanitizedExternalUrl(rawUrl) : '(redacted URL)'
  let sanitized = message
  if (parsed?.href) {
    sanitized = sanitized.split(parsed.href).join(SANITIZED_URL_SENTINEL)
  }
  const trimmedRaw = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (trimmedRaw && trimmedRaw !== parsed?.href) {
    sanitized = sanitized.split(trimmedRaw).join(SANITIZED_URL_SENTINEL)
  }
  sanitized = sanitized.replace(EMBEDDED_WEB_URL_PATTERN, (match) => formatSanitizedExternalUrl(match))
  return sanitized.split(SANITIZED_URL_SENTINEL).join(replacement)
}
