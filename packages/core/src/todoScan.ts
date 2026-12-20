/**
 * Pure diff-based TODO comment detection over added/changed lines.
 * Safe to import in the renderer (zero Node or Git dependencies).
 */
import type { FileDiff, TodoChangeSource, TodoMatch, TodoScanResult } from './types'

const UPPER_TODO = /\bTODO\b/
const LOWER_PREFIX_TODO = /^\s*(todo)(?=\s*[:(])/i

export interface TodoHit {
  /** 1-based character column where the TODO marker begins on the line. */
  column: number
  /** Character length of the matched marker (`4` for `TODO`). */
  length: number
}

function matchTodoInComment(commentText: string, offset: number): TodoHit | null {
  const upper = UPPER_TODO.exec(commentText)
  if (upper) return { column: offset + upper.index + 1, length: upper[0].length }
  const lower = LOWER_PREFIX_TODO.exec(commentText)
  if (lower) {
    const start = commentText.indexOf(lower[1], lower.index)
    return { column: offset + start + 1, length: lower[1].length }
  }
  return null
}

/**
 * Find the first `TODO` comment marker on a single source line, or null when the line
 * does not contain a TODO comment. Ignores non-comment code, string literals, URLs,
 * and other marker words (FIXME, HACK, XXX, NOTE).
 */
export function findTodoInLine(line: string): TodoHit | null {
  const len = line.length
  if (len < 4) return null

  // Fast reject: line must contain "todo" in some casing before doing character-level parsing.
  if (!/todo/i.test(line)) return null

  let i = 0
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i++
  if (i >= len) return null

  // Leading block-comment continuation `*`, or start-of-line `;` / `%` comments.
  if ((line[i] === '*' && line[i + 1] !== '/') || line[i] === ';' || line[i] === '%') {
    return matchTodoInComment(line.slice(i + 1), i + 1)
  }

  let quote: string | null = null
  for (; i < len; i++) {
    const ch = line[i]
    const next = line[i + 1]

    if (quote !== null) {
      if (ch === '\\') {
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }

    // `//` line comment (skip `://` in URLs like `https://...`).
    if (ch === '/' && next === '/') {
      if (i > 0 && line[i - 1] === ':') continue
      return matchTodoInComment(line.slice(i + 2), i + 2)
    }

    // `/* ... */` block comment (may close on the same line, followed by more code/comments).
    if (ch === '/' && next === '*') {
      const contentStart = i + 2
      const close = line.indexOf('*/', contentStart)
      const contentEnd = close >= 0 ? close : len
      const hit = matchTodoInComment(line.slice(contentStart, contentEnd), contentStart)
      if (hit) return hit
      if (close < 0) return null
      i = close + 1
      continue
    }

    // `<!-- ... -->` HTML / XML / Markdown comment.
    if (ch === '<' && line.startsWith('<!--', i)) {
      const contentStart = i + 4
      const close = line.indexOf('-->', contentStart)
      const contentEnd = close >= 0 ? close : len
      const hit = matchTodoInComment(line.slice(contentStart, contentEnd), contentStart)
      if (hit) return hit
      if (close < 0) return null
      i = close + 2
      continue
    }

    // `#` comment (at start of line or preceded by whitespace).
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return matchTodoInComment(line.slice(i + 1), i + 1)
    }

    // `--` SQL / Lua / Haskell comment (at start or after whitespace, followed by whitespace or end).
    if (
      ch === '-' &&
      next === '-' &&
      (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t') &&
      (i + 2 >= len || line[i + 2] === ' ' || line[i + 2] === '\t')
    ) {
      return matchTodoInComment(line.slice(i + 2), i + 2)
    }
  }

  return null
}

/**
 * Scan parsed `FileDiff`s for TODO comments on added/changed (`insert`) lines only.
 * Unchanged context lines, deleted lines, and binary files are skipped.
 */
export function scanFileDiffsForTodos(
  diffs: readonly FileDiff[],
  source: TodoChangeSource,
  maxMatches = 500,
): TodoScanResult {
  const limit = Math.max(0, Math.trunc(maxMatches))
  const matches: TodoMatch[] = []
  let truncated = false

  for (const file of diffs) {
    if (file.binary || file.status === 'deleted') continue
    const oldPath = file.oldPath && file.oldPath !== file.path ? file.oldPath : undefined
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type !== 'insert' || line.newLineNumber === null) continue
        const hit = findTodoInLine(line.text)
        if (!hit) continue
        if (matches.length >= limit) {
          truncated = true
          return { matches, truncated }
        }
        matches.push({
          path: file.path,
          ...(oldPath ? { oldPath } : {}),
          line: line.newLineNumber,
          column: hit.column,
          text: line.text,
          source,
        })
      }
    }
  }

  return { matches, truncated }
}
