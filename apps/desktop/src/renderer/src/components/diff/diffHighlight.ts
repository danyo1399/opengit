/**
 * Syntax highlighting for the diff view. Hunks are highlighted as a whole,
 * one pass for the old text and one for the new, and the tokens are cached by
 * what the hunk contains, so a diff that is computed again with the same
 * lines does not need highlighting twice.
 */
import type { Hunk } from '@opengit/core'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from './highlight'

/** Tokens of one hunk: one array per line of the old text, and one per line of the new text. */
export interface HunkHighlight {
  old: SyntaxToken[][]
  new: SyntaxToken[][]
}

interface HunkText {
  old: string[]
  new: string[]
  key: string
}

/** Highlighted hunks to keep before the cache starts over. */
const CACHE_LIMIT = 500

const texts = new WeakMap<Hunk, HunkText>()
/** Highlighted hunks by language and content. */
const cache = new Map<string, Map<string, HunkHighlight>>()

// Tokens carry the colours of the theme they were made for, so they cannot outlive a theme change.
subscribeHighlighting(() => cache.clear())

function sides(hunk: Hunk): HunkText {
  let text = texts.get(hunk)
  if (!text) {
    const old = hunk.lines.filter((line) => line.type !== 'insert').map((line) => line.text)
    const next = hunk.lines.filter((line) => line.type !== 'delete').map((line) => line.text)
    text = { old, new: next, key: `${old.join('\n')}\u0000${next.join('\n')}` }
    texts.set(hunk, text)
  }
  return text
}

/**
 * `highlightLines` addresses tokens in the joined text of all its lines.
 * Tokens tile their line from its first character, so subtracting the first
 * token's offset moves them to where they are inside the line.
 */
function perLine(tokens: SyntaxToken[][], lines: string[]): SyntaxToken[][] {
  return tokens.map((line, index) => {
    const start = line[0]?.offset ?? 0
    const end = start + (lines[index]?.length ?? 0)
    return line.map((token, i) => ({ ...token, offset: token.offset - start, length: (line[i + 1]?.offset ?? end) - token.offset }))
  })
}

/** The tokens of a hunk, or null until it has been highlighted in `language`. */
export function lookupHighlight(hunk: Hunk, language: string): HunkHighlight | null {
  return cache.get(language)?.get(sides(hunk).key) ?? null
}

/** Highlights a hunk. Synchronous work: call it from a scheduled callback, never during a render. */
export function highlightHunk(hunk: Hunk, language: string): void {
  let highlighted = cache.get(language)
  if (!highlighted || highlighted.size >= CACHE_LIMIT) {
    highlighted = new Map()
    cache.set(language, highlighted)
  }
  const text = sides(hunk)
  if (highlighted.has(text.key)) return
  highlighted.set(text.key, {
    old: perLine(highlightLines(text.old, language), text.old),
    new: perLine(highlightLines(text.new, language), text.new),
  })
}
