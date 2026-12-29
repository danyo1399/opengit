/**
 * Shared types, normalization/validation helpers, and the single code-aware
 * wikilink scanner/rewriter for per-bot tagged Memory documents (`kind='memory'`).
 *
 * Used identically across:
 * - Backend (`botsDb.ts`, `botTools.ts`, `bots.ts`, `remoteWebServer.ts`)
 * - Desktop renderer (`MarkdownView.tsx`, `BotKnowledgeView.tsx`, `botStore.ts`)
 * - Remote Web client (`MarkdownContent.tsx`, `KnowledgeSubView.tsx`, `store.ts`)
 */
import type { BotKnowledgeItem } from './bots'

/** Maximum character length of a normalized memory tag display name (FR-4). */
export const BOT_MEMORY_TAG_MAX_CHARS = 48

/** Internal href prefix used only when rendering memory wikilinks in Markdown views (never external). */
export const MEMORY_WIKILINK_HREF_PREFIX = 'opengit-memory-link:'

// Disallow C0/C1 control characters and Unicode bidi overrides/isolates.
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/
const LINE_BREAK_PATTERN = /[\r\n]/

export interface BotMemoryTagRef {
  id: number
  name: string
}

export interface BotMemoryTagItem {
  id: number
  botId: string
  name: string
  normalizedName: string
  memoryCount: number
  createdAt: number
  updatedAt: number
}

export interface BotMemoryOutgoingLink {
  raw: string
  target: string
  normalizedTarget: string
  label: string | null
  status: 'resolved' | 'unresolved'
  resolvedId: number | null
  resolvedName: string | null
}

export interface SaveBotMemoryInput {
  id?: number
  name: string
  description?: string | null
  content: string
  /** Optional list of existing tag names to replace the document's tag set atomically; omit to preserve existing tags. */
  tags?: string[]
  sourceMessageId?: number | null
}

export interface SaveBotMemoryResult {
  item: BotKnowledgeItem
  updated: boolean
  renamedFrom?: string | null
  rewrittenDocumentIds: number[]
  outgoingLinks: BotMemoryOutgoingLink[]
}

export interface BotMemoryWikilinkMatch {
  raw: string
  target: string
  normalizedTarget: string
  label: string | null
  start: number
  end: number
}

/**
 * Shared case/whitespace-normalized memory title key (FR-2):
 * NFKC normalize, trim, collapse internal whitespace runs to single spaces, lowercase.
 */
export function normalizeMemoryTitleKey(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Validate a memory document title (FR-2). Returns an error string or `null` when valid. */
export function memoryTitleError(title: string): string | null {
  if (typeof title !== 'string') return 'Memory title is required.'
  if (LINE_BREAK_PATTERN.test(title)) {
    return 'Memory title must be a single line without line breaks.'
  }
  if (CONTROL_CHAR_PATTERN.test(title)) {
    return 'Memory title must not contain control characters.'
  }
  const trimmed = title.trim()
  if (!trimmed) return 'Memory title is required.'
  if (!normalizeMemoryTitleKey(trimmed)) return 'Memory title is required.'
  return null
}

/** Normalize an optional memory summary (`description`). Empty/blank normalizes to `null`. */
export function normalizeMemorySummary(description: string | null | undefined): string | null {
  if (description === null || description === undefined) return null
  const normalized = description.replace(/\s+/g, ' ').trim()
  return normalized || null
}

/** Validate memory Markdown content. Returns an error string or `null` when valid. */
export function memoryContentError(content: string): string | null {
  if (typeof content !== 'string' || !content.trim()) {
    return 'Memory content is required.'
  }
  return null
}

/**
 * Validate and normalize a memory tag (FR-4):
 * - Reject newlines, commas, and control characters.
 * - Strip an optional leading `#`.
 * - Trim and collapse internal whitespace runs to single spaces (preserving display casing in `name`).
 * - Cap at 48 characters (`BOT_MEMORY_TAG_MAX_CHARS`).
 * - Compute NFKC/lowercased `normalizedName`.
 */
export function validateMemoryTag(
  raw: string,
): { ok: true; name: string; normalizedName: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Tag must be a non-empty string.' }
  }
  if (LINE_BREAK_PATTERN.test(raw)) {
    return { ok: false, error: 'Tag must not contain newlines.' }
  }
  if (raw.includes(',')) {
    return { ok: false, error: 'Tag must not contain commas.' }
  }
  if (CONTROL_CHAR_PATTERN.test(raw)) {
    return { ok: false, error: 'Tag must not contain control characters.' }
  }
  let display = raw.trim()
  if (display.startsWith('#')) {
    display = display.slice(1).trim()
  }
  display = display.replace(/\s+/g, ' ').trim()
  if (!display) {
    return { ok: false, error: 'Tag name must not be empty.' }
  }
  if (display.length > BOT_MEMORY_TAG_MAX_CHARS) {
    return {
      ok: false,
      error: `Tag name must be ${BOT_MEMORY_TAG_MAX_CHARS} characters or fewer (${display.length}/${BOT_MEMORY_TAG_MAX_CHARS}).`,
    }
  }
  const normalizedName = display.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
  if (!normalizedName) {
    return { ok: false, error: 'Tag name must not be empty.' }
  }
  return { ok: true, name: display, normalizedName }
}

/** Normalize a tag lookup string (optional leading `#`, trim, collapse whitespace, NFKC, lowercase). */
export function normalizeMemoryTagKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (s.startsWith('#')) s = s.slice(1).trim()
  return s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Extract the target title from a plain title or a wikilink string
 * (`[[Document Title]]` or `[[Document Title|Display Label]]`).
 */
export function unwrapWikilinkTarget(input: string): string {
  const trimmed = input.trim()
  if (trimmed.startsWith('[[') && trimmed.endsWith(']]') && trimmed.length > 4) {
    const inner = trimmed.slice(2, -2)
    if (!inner.includes('[') && !inner.includes(']') && !LINE_BREAK_PATTERN.test(inner)) {
      const pipeIdx = inner.indexOf('|')
      const target = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim()
      if (target) return target
    }
  }
  return trimmed
}

/** Detect Bash `[[ ... ]]` conditional expressions (which require whitespace around the expression). */
function looksLikeBashConditional(inner: string, linePrefix: string): boolean {
  const hasPadding = /^\s/.test(inner) && /\s$/.test(inner)
  if (!hasPadding) return false

  // Shell conditional prefix immediately before `[[`: e.g. `if [[ ... ]]`, `elif [[ ... ]]`, `&& [[ ... ]]`.
  if (/(?:^|[;&|]\s*|\b(?:if|elif|while|until)\s+|!\s+)$/.test(linePrefix)) {
    return true
  }
  // Unary file/string test operators: `-f`, `-d`, `-e`, `-n`, `-z`, `-r`, `-w`, `-x`, `-s`, `! -f`, etc.
  if (/^\s+!?(\s+)?-[a-zA-Z]\s/.test(inner)) {
    return true
  }
  // Binary / logical shell test operators inside padded `[[ ... ]]`.
  if (/\s(?:==|!=|=~|&&|\|\||-eq|-ne|-lt|-le|-gt|-ge|-nt|-ot|-ef)\s/.test(inner)) {
    return true
  }
  // Shell variables, quoted expressions, grouping parens, or negation at start of padded `[[ ... ]]`.
  if (/^\s+(?:\$|["'(]|!\s)/.test(inner)) {
    return true
  }
  return false
}

const JS_PRIMITIVE_TOKEN =
  /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|0[xX][0-9a-fA-F]+|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|true|false|null|undefined)$/

/** Detect JavaScript nested array literals such as `[[1, 2]]`, `[['a', 'b']]`, or `const m = [[x, y]]`. */
function looksLikeJsArrayLiteral(target: string, hasPipe: boolean, linePrefix: string): boolean {
  if (hasPipe) return false
  const parts = target.split(',').map((p) => p.trim())
  // Single quoted string or comma-separated quoted strings: `[['a']]`, `[["a", "b"]]`.
  if (parts.length >= 1 && parts.every((p) => /^'(?:\\.|[^'\\])*'$/.test(p) || /^"(?:\\.|[^"\\])*"$/.test(p))) {
    return true
  }
  // Comma-separated JS primitive literals: `[[1, 2]]`, `[[0, 1, 2]]`, `[[true, false]]`.
  if (parts.length >= 2 && parts.every((p) => JS_PRIMITIVE_TOKEN.test(p))) {
    return true
  }
  // Assignment right-hand side with JS identifier/literal array elements: `const a = [[1]]`, `x = [[foo, bar]]`.
  if (/[A-Za-z0-9_$)\]]\s*=\s*$/.test(linePrefix)) {
    if (parts.every((p) => JS_PRIMITIVE_TOKEN.test(p) || /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(p))) {
      return true
    }
  }
  return false
}

interface FenceState {
  char: '`' | '~'
  length: number
}

/** Check if a line starts a fenced code block (supports optional 0-3 spaces or blockquote `>` prefixes). */
function parseOpeningFence(line: string): FenceState | null {
  const stripped = line.replace(/^(?:[ \t]*>[ \t]?)*[ ]{0,3}/, '')
  const match = /^(`{3,}|~{3,})(.*)$/.exec(stripped)
  if (!match) return null
  const fence = match[1]
  const info = match[2]
  const char = fence[0] as '`' | '~'
  // Per CommonMark, backtick fence info strings cannot contain backticks (otherwise it is inline code).
  if (char === '`' && info.includes('`')) return null
  return { char, length: fence.length }
}

/** Check if a line closes the active fenced code block. */
function isClosingFence(line: string, open: FenceState): boolean {
  const stripped = line.replace(/^(?:[ \t]*>[ \t]?)*[ ]{0,3}/, '')
  let count = 0
  while (count < stripped.length && stripped[count] === open.char) {
    count++
  }
  if (count < open.length) return false
  return /^[ \t]*$/.test(stripped.slice(count))
}

/** Count consecutive backslashes immediately before `index`. */
function precedingBackslashCount(text: string, index: number): number {
  let count = 0
  let i = index - 1
  while (i >= 0 && text[i] === '\\') {
    count++
    i--
  }
  return count
}

/**
 * Single shared code-aware wikilink scanner (FR-6).
 *
 * Scans Markdown text and returns all valid `[[Target]]` and `[[Target|Display Label]]`
 * matches with exact character offsets while:
 * - skipping fenced code blocks (`` ``` `` and `~~~`)
 * - skipping CommonMark inline code spans (`` `...` ``, ```` ``...`` ````, etc.)
 * - skipping backslash-escaped `\[[`
 * - rejecting empty, multiline, or bracket-nested targets (`[[1, 2], [3, 4]]`, `[[[x]]]`)
 * - rejecting Bash `[[ ... ]]` test expressions and JavaScript nested array literals
 */
export function scanMemoryWikilinks(markdown: string): BotMemoryWikilinkMatch[] {
  if (!markdown || !markdown.includes('[[')) return []

  const matches: BotMemoryWikilinkMatch[] = []
  const len = markdown.length
  let pos = 0
  let activeFence: FenceState | null = null
  let inlineCodeTickLen = 0

  while (pos < len) {
    // Process line boundaries for fenced code blocks (only when not inside an inline code span).
    const lineStart = pos
    let lineEnd = markdown.indexOf('\n', pos)
    if (lineEnd === -1) lineEnd = len
    const lineContent =
      lineEnd > lineStart && markdown[lineEnd - 1] === '\r'
        ? markdown.slice(lineStart, lineEnd - 1)
        : markdown.slice(lineStart, lineEnd)

    if (activeFence !== null) {
      if (isClosingFence(lineContent, activeFence)) {
        activeFence = null
      }
      pos = lineEnd < len ? lineEnd + 1 : len
      continue
    }

    if (inlineCodeTickLen === 0) {
      const opened = parseOpeningFence(lineContent)
      if (opened) {
        activeFence = opened
        pos = lineEnd < len ? lineEnd + 1 : len
        continue
      }
    }

    // Scan characters within this line.
    let i = lineStart
    while (i < lineEnd) {
      const ch = markdown[i]

      // Inline code span handling (exact CommonMark backtick run matching).
      if (ch === '`') {
        let tickEnd = i
        while (tickEnd < lineEnd && markdown[tickEnd] === '`') tickEnd++
        const runLen = tickEnd - i

        if (inlineCodeTickLen > 0) {
          if (runLen === inlineCodeTickLen) {
            inlineCodeTickLen = 0
          }
          i = tickEnd
          continue
        }

        // Check whether a matching closing backtick run of exact length `runLen` exists ahead
        // (CommonMark inline code spans can span lines within a paragraph, stopping at blank lines).
        let search = tickEnd
        let foundClose = false
        while (search < len) {
          if (markdown[search] === '\n') {
            // Blank line terminates paragraph / unclosed inline code span.
            let nextIdx = search + 1
            while (nextIdx < len && (markdown[nextIdx] === ' ' || markdown[nextIdx] === '\t' || markdown[nextIdx] === '\r')) {
              nextIdx++
            }
            if (nextIdx < len && markdown[nextIdx] === '\n') {
              break
            }
            search++
            continue
          }
          if (markdown[search] === '`') {
            let closeEnd = search
            while (closeEnd < len && markdown[closeEnd] === '`') closeEnd++
            if (closeEnd - search === runLen) {
              foundClose = true
              break
            }
            search = closeEnd
            continue
          }
          search++
        }

        if (foundClose) {
          inlineCodeTickLen = runLen
        }
        i = tickEnd
        continue
      }

      if (inlineCodeTickLen > 0) {
        i++
        continue
      }

      // Candidate wikilink opening `[[`.
      if (ch === '[' && i + 1 < lineEnd && markdown[i + 1] === '[') {
        // Reject escaped `\[[` or triple-bracket `[[[`.
        const isEscaped = precedingBackslashCount(markdown, i) % 2 === 1
        const prevIsBracket = i > lineStart && markdown[i - 1] === '['
        if (isEscaped || prevIsBracket) {
          i += 2
          continue
        }

        // Find matching `]]` on the SAME line, rejecting any nested `[` or `]` before `]]`.
        let scan = i + 2
        let closeIdx = -1
        let hasNestedBracket = false
        while (scan < lineEnd) {
          const c = markdown[scan]
          if (c === '\r') break
          if (c === '[') {
            hasNestedBracket = true
            break
          }
          if (c === ']') {
            if (scan + 1 < lineEnd && markdown[scan + 1] === ']') {
              // Reject triple closing bracket `]]]`.
              if (scan + 2 < lineEnd && markdown[scan + 2] === ']') {
                hasNestedBracket = true
                break
              }
              closeIdx = scan
              break
            }
            hasNestedBracket = true
            break
          }
          scan++
        }

        if (closeIdx !== -1 && !hasNestedBracket) {
          const inner = markdown.slice(i + 2, closeIdx)
          const linePrefix = markdown.slice(lineStart, i)
          if (inner.trim().length > 0 && !looksLikeBashConditional(inner, linePrefix)) {
            const pipeIdx = inner.indexOf('|')
            const rawTarget = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner
            const rawLabel = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : null
            const target = rawTarget.trim()
            const label = rawLabel !== null ? rawLabel.trim() : null
            const validLabel = rawLabel === null || (label !== null && label.length > 0)
            const normalizedTarget = target ? normalizeMemoryTitleKey(target) : ''

            if (
              target.length > 0 &&
              normalizedTarget.length > 0 &&
              validLabel &&
              !looksLikeJsArrayLiteral(target, pipeIdx >= 0, linePrefix)
            ) {
              matches.push({
                raw: markdown.slice(i, closeIdx + 2),
                target,
                normalizedTarget,
                label,
                start: i,
                end: closeIdx + 2,
              })
              i = closeIdx + 2
              continue
            }
          }
        }
      }

      i++
    }

    // Blank line resets any unclosed inline code span.
    if (inlineCodeTickLen > 0 && lineContent.trim().length === 0) {
      inlineCodeTickLen = 0
    }
    pos = lineEnd < len ? lineEnd + 1 : len
  }

  return matches
}

/**
 * Resolve outgoing wikilinks in a memory document against the bot's memory catalog (FR-5).
 * Deduplicates identical `(normalizedTarget, label)` pairs while preserving first-appearance order.
 */
export function resolveMemoryOutgoingLinks(
  content: string,
  memories: readonly Pick<BotKnowledgeItem, 'id' | 'name' | 'kind'>[],
): BotMemoryOutgoingLink[] {
  const scanned = scanMemoryWikilinks(content)
  if (scanned.length === 0) return []

  const byKey = new Map<string, { id: number; name: string }>()
  for (const item of memories) {
    if (item.kind !== 'memory' || !item.name) continue
    const key = normalizeMemoryTitleKey(item.name)
    if (key && !byKey.has(key)) {
      byKey.set(key, { id: item.id, name: item.name })
    }
  }

  const seen = new Set<string>()
  const out: BotMemoryOutgoingLink[] = []
  for (const match of scanned) {
    const dedupeKey = `${match.normalizedTarget}\0${match.label ?? ''}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const resolved = byKey.get(match.normalizedTarget) ?? null
    out.push({
      raw: match.raw,
      target: match.target,
      normalizedTarget: match.normalizedTarget,
      label: match.label,
      status: resolved ? 'resolved' : 'unresolved',
      resolvedId: resolved ? resolved.id : null,
      resolvedName: resolved ? resolved.name : null,
    })
  }
  return out
}

/**
 * Rewrite matching `[[Old Title]]` and `[[Old Title|Label]]` wikilinks in `content`
 * when a memory is renamed (FR-7), using the shared code-aware scanner so aliases are
 * preserved and fenced/inline code is left untouched.
 */
export function rewriteMemoryWikilinks(
  content: string,
  oldTitle: string,
  newTitle: string,
): { content: string; changed: boolean; rewrittenCount: number } {
  const oldKey = normalizeMemoryTitleKey(oldTitle)
  const trimmedNew = newTitle.trim()
  if (!oldKey || !trimmedNew) {
    return { content, changed: false, rewrittenCount: 0 }
  }
  const matches = scanMemoryWikilinks(content)
  if (matches.length === 0) {
    return { content, changed: false, rewrittenCount: 0 }
  }

  let out = ''
  let cursor = 0
  let rewrittenCount = 0
  for (const match of matches) {
    if (match.normalizedTarget !== oldKey) continue
    const replacement = match.label !== null ? `[[${trimmedNew}|${match.label}]]` : `[[${trimmedNew}]]`
    if (replacement === match.raw) continue
    out += content.slice(cursor, match.start)
    out += replacement
    cursor = match.end
    rewrittenCount++
  }

  if (rewrittenCount === 0) {
    return { content, changed: false, rewrittenCount: 0 }
  }
  out += content.slice(cursor)
  return { content: out, changed: true, rewrittenCount }
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]*_`~<>|])/g, '\\$1')
}

function encodeWikilinkTargetForUrl(target: string): string {
  return encodeURIComponent(target).replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29'))
}

/**
 * Transform valid wikilinks in Markdown into opaque internal Markdown links
 * using the shared code-aware scanner so Desktop and Remote Web render them
 * as internal navigation controls (never raw HTML or external URLs).
 */
export function preprocessMemoryWikilinksForMarkdown(markdown: string): string {
  const matches = scanMemoryWikilinks(markdown)
  if (matches.length === 0) return markdown

  let out = ''
  let cursor = 0
  for (const match of matches) {
    out += markdown.slice(cursor, match.start)
    const displayText = escapeMarkdownLinkLabel(match.label ?? match.target)
    const encodedTarget = encodeWikilinkTargetForUrl(match.target)
    out += `[${displayText}](${MEMORY_WIKILINK_HREF_PREFIX}${encodedTarget})`
    cursor = match.end
  }
  out += markdown.slice(cursor)
  return out
}

/** Decode a memory wikilink target from an internal `opengit-memory-link:` href, or return `null`. */
export function parseMemoryWikilinkHref(href: string | undefined): string | null {
  if (!href || !href.startsWith(MEMORY_WIKILINK_HREF_PREFIX)) return null
  try {
    const decoded = decodeURIComponent(href.slice(MEMORY_WIKILINK_HREF_PREFIX.length)).trim()
    return decoded || null
  } catch {
    return null
  }
}
