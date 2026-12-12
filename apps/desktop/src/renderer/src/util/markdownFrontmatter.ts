/**
 * YAML frontmatter extraction and validation for MarkdownView.
 */
import { parse as parseYaml } from 'yaml'

export interface FrontmatterEntry {
  key: string
  value: unknown
}

export interface ParsedFrontmatter {
  raw: string
  entries: FrontmatterEntry[] | null
  error?: string
}

export interface ExtractedFrontmatter {
  frontmatter: ParsedFrontmatter | null
  body: string
}

const OPENING_FENCE = /^---[ \t]*\r?\n/
const CLOSING_FENCE = /^(?:---|\.\.\.)[ \t]*$/
const YAML_KEY_LINE = /^(?:[A-Za-z0-9_@$-][\w.@$-]*|"[^"\n]+"|'[^'\n]+')[ \t]*:(?:[ \t]|$)/
const MARKDOWN_CODE_FENCE = /^[ \t]{0,3}(?:`{3,}|~{3,})/m
const HTTP_URL = /^https?:\/\/\S+$/i

/** True when `value` is a single HTTP(S) URL. */
export function isHttpUrl(value: string): boolean {
  return HTTP_URL.test(value.trim())
}

/** True when `value` is a plain key-value object (not null, an Array, or a Date). */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

/** True when `value` is a non-empty array of scalar values (strings, numbers, or booleans). */
export function isScalarArray(value: unknown): value is Array<string | number | boolean> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')
  )
}

function looksLikeYamlFrontmatter(raw: string): boolean {
  if (MARKDOWN_CODE_FENCE.test(raw)) return false
  const lines = raw.split(/\r?\n/)
  const firstContentLine = lines.find((line) => {
    const trimmed = line.trim()
    return trimmed !== '' && !trimmed.startsWith('#')
  })
  return firstContentLine !== undefined && YAML_KEY_LINE.test(firstContentLine)
}

function firstErrorLine(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? 'Invalid YAML'
}

/**
 * Extracts leading YAML frontmatter (`---` ... `---` or `...`) from a Markdown document.
 * Leaves Setext headings (`---\nHeading\n---`), empty blocks, mid-document horizontal rules,
 * and Markdown prose untouched as `frontmatter: null` with the original `source` as `body`.
 */
export function extractFrontmatter(source: string): ExtractedFrontmatter {
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source
  const openMatch = OPENING_FENCE.exec(text)
  if (!openMatch) return { frontmatter: null, body: source }

  const contentStart = openMatch[0].length
  let pos = contentStart

  while (pos < text.length) {
    const nlIndex = text.indexOf('\n', pos)
    const rawLine = nlIndex === -1 ? text.slice(pos) : text.slice(pos, nlIndex)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const afterLine = nlIndex === -1 ? text.length : nlIndex + 1

    if (CLOSING_FENCE.test(line)) {
      const raw = text.slice(contentStart, pos).replace(/\r?\n$/, '')
      const body = text.slice(afterLine)
      if (raw.trim() === '') return { frontmatter: null, body: source }

      try {
        const parsed: unknown = parseYaml(raw, { maxAliasCount: 50 })
        if (isPlainRecord(parsed)) {
          const entries = Object.entries(parsed).map(([key, value]) => ({ key, value }))
          if (entries.length > 0) {
            return { frontmatter: { raw, entries }, body }
          }
        }
        return { frontmatter: null, body: source }
      } catch (cause) {
        if (looksLikeYamlFrontmatter(raw)) {
          return {
            frontmatter: { raw, entries: null, error: firstErrorLine(cause) },
            body,
          }
        }
        return { frontmatter: null, body: source }
      }
    }

    pos = afterLine
  }

  return { frontmatter: null, body: source }
}
