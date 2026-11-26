import type { MenuItem } from '@renderer/state/uiStore'

export interface MenuMatch {
  indices: number[]
  score: number
}

export interface FilteredMenuEntry {
  item: MenuItem
  originalIndex: number
  matches: number[]
  score: number
}

const WORD_BREAK = /[\s/._:,-]/

export function isEnabledMenuItem(item: MenuItem): boolean {
  return item.type !== 'separator' && item.type !== 'label' && !item.disabled
}

function isWordStart(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1]
  const curr = text[index]
  return WORD_BREAK.test(prev) || (/[a-z]/.test(prev) && /[A-Z]/.test(curr))
}

function rangeIndices(start: number, length: number): number[] {
  const out: number[] = []
  for (let i = 0; i < length; i++) out.push(start + i)
  return out
}

function findSubstringStart(label: string, haystack: string, token: string, minStart = 0): number {
  let first = -1
  let at = haystack.indexOf(token, minStart)
  while (at >= 0) {
    if (first < 0) first = at
    if (isWordStart(label, at)) return at
    at = haystack.indexOf(token, at + 1)
  }
  return first
}

function allSubstringStarts(label: string, haystack: string, token: string): number[] {
  const wordStarts: number[] = []
  const others: number[] = []
  let at = haystack.indexOf(token)
  while (at >= 0) {
    if (isWordStart(label, at)) wordStarts.push(at)
    else others.push(at)
    at = haystack.indexOf(token, at + 1)
  }
  return [...wordStarts, ...others]
}

function matchTokensInOrder(label: string, haystack: string, tokens: string[]): number[] | null {
  const indices: number[] = []
  let cursor = 0
  for (const token of tokens) {
    const start = findSubstringStart(label, haystack, token, cursor)
    if (start < 0) return null
    indices.push(...rangeIndices(start, token.length))
    cursor = start + token.length
  }
  return indices
}

function matchTokensAnyOrder(label: string, haystack: string, tokens: string[]): number[] | null {
  const candidates = tokens.map((token) => ({
    length: token.length,
    starts: allSubstringStarts(label, haystack, token),
  }))
  if (candidates.some((entry) => entry.starts.length === 0)) return null

  const used = new Array<boolean>(label.length).fill(false)
  const chosen: number[] = []

  const search = (tokenIdx: number): boolean => {
    if (tokenIdx >= candidates.length) return true
    const { length, starts } = candidates[tokenIdx]
    for (const start of starts) {
      let overlaps = false
      for (let i = start; i < start + length; i++) {
        if (used[i]) {
          overlaps = true
          break
        }
      }
      if (overlaps) continue
      for (let i = start; i < start + length; i++) used[i] = true
      chosen.push(start)
      if (search(tokenIdx + 1)) return true
      chosen.pop()
      for (let i = start; i < start + length; i++) used[i] = false
    }
    return false
  }

  if (!search(0)) return null

  const indexSet = new Set<number>()
  for (let i = 0; i < chosen.length; i++) {
    const start = chosen[i]
    for (let offset = 0; offset < candidates[i].length; offset++) {
      indexSet.add(start + offset)
    }
  }
  return [...indexSet].sort((a, b) => a - b)
}

function matchWordBoundarySubsequence(label: string, haystack: string, needle: string): number[] | null {
  if (needle.length === 0 || needle.length > label.length) return null

  const memo = new Map<string, number[] | null>()

  const solve = (queryIdx: number, labelIdx: number, prevIdx: number): number[] | null => {
    if (queryIdx === needle.length) return []
    const key = `${queryIdx}:${labelIdx}:${prevIdx}`
    if (memo.has(key)) return memo.get(key) ?? null

    const ch = needle[queryIdx]

    // Prefer continuing contiguously from the previous matched character.
    if (prevIdx >= 0 && labelIdx === prevIdx + 1 && labelIdx < haystack.length && haystack[labelIdx] === ch) {
      const rest = solve(queryIdx + 1, labelIdx + 1, labelIdx)
      if (rest !== null) {
        const res = [labelIdx, ...rest]
        memo.set(key, res)
        return res
      }
    }

    // Otherwise, jump to a word start in the label.
    for (let i = labelIdx; i < haystack.length; i++) {
      if (haystack[i] === ch && isWordStart(label, i)) {
        const rest = solve(queryIdx + 1, i + 1, i)
        if (rest !== null) {
          const res = [i, ...rest]
          memo.set(key, res)
          return res
        }
      }
    }

    memo.set(key, null)
    return null
  }

  return solve(0, 0, -1)
}

/**
 * Matches a menu filter query against a menu item label using IntelliJ-style speed search:
 * 1. Contiguous case-insensitive substring (exact > prefix > word-start > mid-word).
 * 2. Multi-token whitespace query (in-order > any-order non-overlapping).
 * 3. Word-boundary / camelCase acronym subsequence match.
 */
export function matchMenuLabel(query: string, label: string): MenuMatch | null {
  const trimmed = query.trim()
  if (!trimmed) return { indices: [], score: 0 }

  const needle = trimmed.toLowerCase()
  const haystack = label.toLowerCase()

  // Tier 1: Contiguous substring match
  const subStart = findSubstringStart(label, haystack, needle)
  if (subStart >= 0) {
    let score = 400
    if (subStart === 0 && needle.length === label.length) score = 1000
    else if (subStart === 0) score = 800
    else if (isWordStart(label, subStart)) score = 600
    return { indices: rangeIndices(subStart, needle.length), score }
  }

  // Tier 2: Multi-token whitespace query
  if (/\s/.test(needle)) {
    const tokens = needle.split(/\s+/).filter(Boolean)
    const inOrder = matchTokensInOrder(label, haystack, tokens)
    if (inOrder) return { indices: inOrder, score: 300 }

    const anyOrder = matchTokensAnyOrder(label, haystack, tokens)
    if (anyOrder) return { indices: anyOrder, score: 250 }
    return null
  }

  // Tier 3: Word-boundary / acronym subsequence match
  const acronym = matchWordBoundarySubsequence(label, haystack, needle)
  if (acronym) return { indices: acronym, score: 200 }

  return null
}

/** Filters menu items by `query`, keeping menu order and tidying separators and section labels. */
export function filterMenuItems(items: readonly MenuItem[], query: string): FilteredMenuEntry[] {
  if (query.trim() === '') {
    return items.map((item, originalIndex) => ({ item, originalIndex, matches: [], score: 0 }))
  }

  const result: FilteredMenuEntry[] = []
  let pendingSeparator: FilteredMenuEntry | null = null
  let pendingLabel: FilteredMenuEntry | null = null

  for (let originalIndex = 0; originalIndex < items.length; originalIndex++) {
    const item = items[originalIndex]
    if (item.type === 'separator') {
      pendingLabel = null
      if (result.length > 0) {
        pendingSeparator = { item, originalIndex, matches: [], score: 0 }
      }
      continue
    }
    if (item.type === 'label') {
      pendingLabel = { item, originalIndex, matches: [], score: 0 }
      continue
    }

    const match = matchMenuLabel(query, item.label ?? '')
    if (!match) continue

    if (pendingSeparator) {
      result.push(pendingSeparator)
      pendingSeparator = null
    }
    if (pendingLabel) {
      result.push(pendingLabel)
      pendingLabel = null
    }
    result.push({ item, originalIndex, matches: match.indices, score: match.score })
  }

  return result
}

/** Returns the index in `entries` of the highest-scoring enabled item (breaking ties by menu order), or -1. */
export function bestMatchIndex(entries: readonly FilteredMenuEntry[]): number {
  let bestIdx = -1
  let bestScore = -Infinity
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!isEnabledMenuItem(entry.item)) continue
    if (entry.score > bestScore) {
      bestScore = entry.score
      bestIdx = i
    }
  }
  return bestIdx
}

/** Returns the first enabled index in `entries`, or -1. */
export function firstEnabledIndex(entries: readonly FilteredMenuEntry[]): number {
  return entries.findIndex((entry) => isEnabledMenuItem(entry.item))
}

/** Returns the last enabled index in `entries`, or -1. */
export function lastEnabledIndex(entries: readonly FilteredMenuEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isEnabledMenuItem(entries[i].item)) return i
  }
  return -1
}

/** Merges sorted character indices into contiguous `[start, endExclusive]` highlight ranges. */
export function highlightRanges(indices: readonly number[]): Array<[number, number]> {
  if (indices.length === 0) return []
  const ranges: Array<[number, number]> = []
  let start = indices[0]
  let end = start + 1
  for (let i = 1; i < indices.length; i++) {
    const idx = indices[i]
    if (idx === end) {
      end++
    } else {
      ranges.push([start, end])
      start = idx
      end = idx + 1
    }
  }
  ranges.push([start, end])
  return ranges
}
