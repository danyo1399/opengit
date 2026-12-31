import type { UserContextSettings } from './types'

/** Maximum character length for the optional profile-level user display name. */
export const USER_CONTEXT_NAME_MAX_CHARS = 100

/** Maximum character length for the optional profile-level free-form "About you" text. */
export const USER_CONTEXT_ABOUT_MAX_CHARS = 4_000

/** Fallback IANA timezone identifier used when the host timezone cannot be resolved. */
export const DEFAULT_USER_CONTEXT_TIMEZONE = 'UTC'

const OFFSET_TIMEZONE_PATTERN = /^[+-]\d/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_TEST_PATTERN = /[\u0000-\u001F\u007F-\u009F]/
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_STRIP_PATTERN = /[\u0000-\u001F\u007F-\u009F]/g
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHAR_STRIP_PATTERN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g

let cachedSupportedTimezones: readonly string[] | null = null

/**
 * Validate and canonicalize an IANA timezone identifier using `Intl.DateTimeFormat`.
 * Rejects blank values, whitespace, control characters, and raw UTC offset strings (e.g. `+05:00`).
 * Returns the canonical IANA identifier (e.g. `'UTC'`, `'America/New_York'`), or `null` when invalid.
 */
export function normalizeIanaTimezone(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (CONTROL_CHAR_TEST_PATTERN.test(value)) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128) return null
  if (/\s/.test(trimmed)) return null
  if (OFFSET_TIMEZONE_PATTERN.test(trimmed)) return null
  try {
    const resolved = new Intl.DateTimeFormat(undefined, { timeZone: trimmed }).resolvedOptions().timeZone
    if (typeof resolved !== 'string') return null
    const canonical = resolved.trim()
    if (!canonical || OFFSET_TIMEZONE_PATTERN.test(canonical)) return null
    return canonical
  } catch {
    return null
  }
}

/**
 * Resolve the host system's IANA timezone via `Intl.DateTimeFormat`,
 * falling back to `'UTC'` on any error or missing/invalid value.
 */
export function resolveSystemTimezone(): string {
  try {
    const raw = Intl.DateTimeFormat().resolvedOptions().timeZone
    return normalizeIanaTimezone(raw) ?? DEFAULT_USER_CONTEXT_TIMEZONE
  } catch {
    return DEFAULT_USER_CONTEXT_TIMEZONE
  }
}

function supportedIntlTimezones(): readonly string[] {
  if (cachedSupportedTimezones) return cachedSupportedTimezones
  const intlWithSupported = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] }
  if (typeof intlWithSupported.supportedValuesOf !== 'function') {
    cachedSupportedTimezones = []
    return cachedSupportedTimezones
  }
  try {
    const list = intlWithSupported.supportedValuesOf('timeZone').filter((zone) => {
      const trimmed = zone.trim()
      return Boolean(trimmed) && !OFFSET_TIMEZONE_PATTERN.test(trimmed)
    })
    cachedSupportedTimezones = list
    return cachedSupportedTimezones
  } catch {
    return []
  }
}

/**
 * List selectable valid IANA timezone identifiers, always including `'UTC'`,
 * the resolved system timezone, and the currently stored timezone when valid.
 */
export function listIanaTimezones(currentTimezone?: string): string[] {
  const zones = new Set<string>([DEFAULT_USER_CONTEXT_TIMEZONE])
  for (const zone of supportedIntlTimezones()) {
    zones.add(zone)
  }
  zones.add(resolveSystemTimezone())
  const current = normalizeIanaTimezone(currentTimezone)
  if (current) zones.add(current)
  return [...zones].sort((a, b) => {
    if (a === DEFAULT_USER_CONTEXT_TIMEZONE) return -1
    if (b === DEFAULT_USER_CONTEXT_TIMEZONE) return 1
    return a.localeCompare(b)
  })
}

/**
 * Normalize the optional profile-level user display name as trimmed single-line text:
 * converts line breaks to spaces, strips control characters, collapses internal whitespace,
 * and caps length at `USER_CONTEXT_NAME_MAX_CHARS` (empty allowed).
 */
export function normalizeUserContextName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const singleLine = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(CONTROL_CHAR_STRIP_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (singleLine.length <= USER_CONTEXT_NAME_MAX_CHARS) return singleLine
  return singleLine.slice(0, USER_CONTEXT_NAME_MAX_CHARS).trimEnd()
}

/**
 * Normalize and sanitize the optional profile-level user display name for embedding inside
 * bracketed model prompt headers (e.g. `[Message from user "...":]` and
 * `[Replying to earlier message from user "..." (...):]`).
 * Applies `normalizeUserContextName` (single-line, control characters stripped, max length)
 * and strips/replaces double quotes (`"`) and square brackets (`[` / `]`) so configured
 * names cannot break out of prompt headers or defeat inspector prompt-addition regexes.
 */
export function sanitizeUserContextNameForPrompt(raw: unknown): string {
  const normalized = normalizeUserContextName(raw)
  if (!normalized) return ''
  return normalized
    .replace(/["[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Normalize the optional profile-level free-form "About you" text:
 * converts CRLF/CR line endings to LF, strips NUL and disallowed control characters
 * while preserving tabs and newlines, trims outer whitespace, and safely clamps persisted/API
 * values at `USER_CONTEXT_ABOUT_MAX_CHARS` (without splitting UTF-16 surrogate pairs).
 * Empty or whitespace-only values normalize to `''`.
 */
export function normalizeUserContextAboutMe(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(MULTILINE_CONTROL_CHAR_STRIP_PATTERN, '')
    .trim()
  if (normalized.length <= USER_CONTEXT_ABOUT_MAX_CHARS) return normalized
  let clamped = normalized.slice(0, USER_CONTEXT_ABOUT_MAX_CHARS)
  if (clamped.length > 0) {
    const lastCode = clamped.charCodeAt(clamped.length - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      clamped = clamped.slice(0, -1)
    }
  }
  return clamped.trimEnd()
}

/** Fresh default profile-level user context (blank name, resolved system IANA timezone or `'UTC'`, blank aboutMe). */
export function defaultUserContextSettings(): UserContextSettings {
  return {
    name: '',
    timezone: resolveSystemTimezone(),
    aboutMe: '',
  }
}

/** Default profile-level user context evaluated via shared normalization helpers. */
export const DEFAULT_USER_CONTEXT_SETTINGS: UserContextSettings = defaultUserContextSettings()

/**
 * Normalize profile-level user context settings from disk or a partial patch.
 * Missing or invalid timezones fall back to `base.timezone` (when valid) or the resolved
 * system timezone / `'UTC'`, without discarding valid stored fields on unrelated or partial updates.
 */
export function normalizeUserContextSettings(
  raw: unknown,
  base?: Partial<UserContextSettings>,
): UserContextSettings {
  const baseName = typeof base?.name === 'string' ? normalizeUserContextName(base.name) : ''
  const baseTimezone = normalizeIanaTimezone(base?.timezone) ?? resolveSystemTimezone()
  const baseAboutMe = typeof base?.aboutMe === 'string' ? normalizeUserContextAboutMe(base.aboutMe) : ''
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { name: baseName, timezone: baseTimezone, aboutMe: baseAboutMe }
  }
  const obj = raw as Record<string, unknown>
  const name = 'name' in obj && typeof obj.name === 'string' ? normalizeUserContextName(obj.name) : baseName
  const timezone = 'timezone' in obj ? (normalizeIanaTimezone(obj.timezone) ?? baseTimezone) : baseTimezone
  const aboutMe = 'aboutMe' in obj && typeof obj.aboutMe === 'string' ? normalizeUserContextAboutMe(obj.aboutMe) : baseAboutMe
  return { name, timezone, aboutMe }
}
