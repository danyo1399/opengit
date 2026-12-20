/**
 * Everything the diff view needs to lay out a file: rows, their heights and
 * widths, and the text spans a line is rendered as.
 */
import { regroupHunks, splitRows, wordChanges } from '@opengit/core'
import type { DiffLine, FileDiff, Hunk, WordChange } from '@opengit/core'
import type { DiffLayout } from './diffTypes'
import type { SearchSpan } from './diffSearch'
import type { SyntaxToken, TokenStyle } from './highlight'

export const ROW_HEIGHT = 20
export const HEADER_HEIGHT = 24
export const EXPAND_STEP = 20

/** Rows kept rendered above and below the viewport, so fast scrolling never shows a gap. */
const OVERSCAN_ROWS = 8
/** Columns a tab takes up; `tab-size` in the stylesheet must agree. */
const TAB_COLUMNS = 4
/** Room for the "No newline at end of file" note that follows a line. */
const NOTE_COLUMNS = 30
/** Left and right padding of a code cell, in px; the stylesheet must agree. */
const CODE_PADDING = 26

export type Side = 'old' | 'new'

/** One rendered line of a diff. The indices point into `hunk.lines`, -1 when a side is empty. */
export interface RowModel {
  /** The deletion, or the context line shown on the old side. */
  old: number
  /** The insertion, or the context line shown on the new side. */
  new: number
  /** Position among the hunk's old lines, for syntax highlighting. */
  oldPos: number
  newPos: number
  /** A changed line and the line it is compared with for the word diff. */
  compare: [number, number] | null
}

export interface HunkModel {
  /** Position among the hunks of the model. */
  index: number
  /**
   * Index of the hunk among the file's hunks, which hunk actions name; -1 for the unchanged lines
   * between two hunks of a file shown whole.
   */
  source: number
  hunk: Hunk
  rows: RowModel[]
  /** The hunk is headed by a bar. */
  bar: boolean
  /** Position of the hunk's first item, its bar or else its first row, among all bars and rows. */
  item: number
  /** Position of its first row among all bars and rows. */
  rowsAt: number
  /**
   * The hunk whose syntax highlighting the rows take their colours from, and where the rows of this
   * one start among its old and new lines. A file shown whole is highlighted as a whole.
   */
  paint: Hunk
  oldBase: number
  newBase: number
  /** Word diffs by pair of lines, filled in as rows are rendered. */
  words: Map<string, WordMarks>
  /** Unexpanded context gap attached to this hunk bar or standalone gap bar. */
  gap?: GapBar
}

export interface GapExpansion {
  down: number
  up: number
}

export interface FileContextLines {
  lines: readonly string[]
  noNewlineAtEnd: boolean
}

export interface GapBar {
  gap: number
  remaining: number
  canDown: boolean
  canUp: boolean
  /** True for a dedicated gap separator bar (above expanded-up lines or below the last hunk). */
  standalone: boolean
}

export interface GapInfo {
  gap: number
  oldStart: number
  oldEnd: number
  newStart: number
  newEnd: number
  count: number
  canDown: boolean
  canUp: boolean
}

export interface DiffModel {
  hunks: HunkModel[]
  /** Top of every bar and row, in display order. */
  tops: Uint32Array
  height: number
  /** Width of the line numbers and of the two code columns. */
  columns: { digits: number; old: number; new: number }
}

export interface ModelOptions {
  /**
   * The file was diffed with the whole file as context: it is shown whole, its changes grouped into
   * hunks with this many lines around them, the hunks `regroupHunks` makes for the hunk actions.
   */
  wholeFileContext?: number
  /** Head the hunks of a file shown whole with bars, which carry the hunk actions. */
  wholeFileBars?: boolean
  /** Full lines of the old file, enabling hunk-view context expansion between/around hunks. */
  contextLines?: FileContextLines | null
  /** Per-gap expansion counts in hunk view, keyed by gap index (0 = above first hunk, N = below last). */
  expansions?: ReadonlyMap<number, GapExpansion>
}

/** Columns a line of each side wraps at, when long lines wrap. */
export interface WrapColumns {
  old: number
  new: number
}

/** A character range inside a line whose words changed. */
export interface Mark {
  start: number
  end: number
  mark: 'add' | 'del'
}

export interface WordMarks {
  old: Mark[]
  new: Mark[]
}

export interface Segment {
  text: string
  color: string | undefined
  style: TokenStyle | undefined
  mark: 'add' | 'del' | undefined
  search?: 'match' | 'current'
  searchId?: number
}

export interface ItemRange {
  first: number
  last: number
}

export const NO_RANGE: ItemRange = { first: 0, last: -1 }

/** Columns a line takes up on screen: tabs count as several, wide characters as two. */
export function lineColumns(text: string): number {
  let columns = 0
  for (const char of text) {
    columns += char === '\t' ? TAB_COLUMNS : (char.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1
  }
  return columns
}

/** Splits raw file text into lines matching `parseDiff`'s line semantics. */
export function splitContextLines(content: string): FileContextLines {
  if (content === '') return { lines: [], noNewlineAtEnd: false }
  const noNewlineAtEnd = !content.endsWith('\n')
  const trimmed = noNewlineAtEnd ? content : content.slice(0, -1)
  return { lines: trimmed.split('\n'), noNewlineAtEnd }
}

function hunkOldFirst(hunk: Hunk): number {
  return hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart
}

function hunkOldAfter(hunk: Hunk): number {
  return hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart + hunk.oldLines
}

function hunkNewFirst(hunk: Hunk): number {
  return hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart
}

function hunkNewAfter(hunk: Hunk): number {
  return hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart + hunk.newLines
}

/** Computes the hidden unchanged gaps above, between, and below a file's hunks. */
export function computeGaps(hunks: readonly Hunk[], totalOldLines: number): GapInfo[] {
  const n = hunks.length
  if (n === 0) return []
  const gaps: GapInfo[] = []
  for (let gap = 0; gap <= n; gap++) {
    const canDown = gap > 0
    const canUp = gap < n
    const oldStart = gap === 0 ? 1 : hunkOldAfter(hunks[gap - 1])
    const oldEnd = gap === n ? totalOldLines : hunkOldFirst(hunks[gap]) - 1
    const newStart = gap === 0 ? 1 : hunkNewAfter(hunks[gap - 1])
    const newEnd = gap === n ? newStart + (oldEnd - oldStart) : hunkNewFirst(hunks[gap]) - 1
    const valid =
      oldStart >= 1 &&
      oldEnd >= oldStart &&
      oldEnd <= totalOldLines &&
      (gap === n || oldEnd - oldStart === newEnd - newStart)
    gaps.push({
      gap,
      oldStart,
      oldEnd,
      newStart,
      newEnd,
      count: valid ? oldEnd - oldStart + 1 : 0,
      canDown,
      canUp,
    })
  }
  return gaps
}

/** Returns a new expansion map with `gap` expanded in `direction` by up to `step` lines (or all). */
export function applyGapExpansion(
  expansions: ReadonlyMap<number, GapExpansion>,
  gap: GapInfo,
  direction: 'up' | 'down' | 'all',
  step = EXPAND_STEP,
): Map<number, GapExpansion> {
  const result = new Map(expansions)
  const prev = expansions.get(gap.gap)
  const down = gap.canDown ? Math.max(0, Math.min(prev?.down ?? 0, gap.count)) : 0
  const up = gap.canUp ? Math.max(0, Math.min(prev?.up ?? 0, gap.count - down)) : 0
  const remaining = gap.count - down - up
  if (remaining <= 0) return result

  let next: GapExpansion
  if (direction === 'all' || remaining <= step) {
    if (gap.canDown && !gap.canUp) next = { down: gap.count, up: 0 }
    else if (!gap.canDown && gap.canUp) next = { down: 0, up: gap.count }
    else next = { down: down + remaining, up }
  } else if (direction === 'down' && gap.canDown) {
    next = { down: down + Math.min(step, remaining), up }
  } else if (direction === 'up' && gap.canUp) {
    next = { down, up: up + Math.min(step, remaining) }
  } else {
    return result
  }

  result.set(gap.gap, next)
  return result
}

const EMPTY_HUNK: Hunk = { oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, lines: [] }

/** A hunk of nothing but the unchanged lines between two hunks of a file shown whole. */
function unchanged(lines: DiffLine[]): Hunk {
  const first = lines[0]
  return { oldStart: first.oldLineNumber ?? 0, oldLines: lines.length, newStart: first.newLineNumber ?? 0, newLines: lines.length, lines }
}

interface Part {
  hunk: Hunk
  source: number
  paint: Hunk
  oldBase: number
  newBase: number
  gap?: GapBar
}

interface RawPart {
  hunk: Hunk
  source: number
  gap?: GapBar
}

function assignContiguousPaint(raw: readonly RawPart[]): Part[] {
  const out: Part[] = new Array(raw.length)
  let runStart = 0

  const flushRun = (endExclusive: number) => {
    const count = endExclusive - runStart
    if (count <= 0) return
    if (count === 1) {
      const item = raw[runStart]
      out[runStart] = { ...item, paint: item.hunk, oldBase: 0, newBase: 0 }
      return
    }
    const first = raw[runStart].hunk
    const mergedLines = raw.slice(runStart, endExclusive).flatMap((item) => item.hunk.lines)
    const oldLines = mergedLines.filter((line) => line.type !== 'insert').length
    const newLines = mergedLines.filter((line) => line.type !== 'delete').length
    const merged: Hunk = {
      oldStart: first.oldStart,
      oldLines,
      newStart: first.newStart,
      newLines,
      lines: mergedLines,
    }
    let oldBase = 0
    let newBase = 0
    for (let i = runStart; i < endExclusive; i++) {
      const item = raw[i]
      out[i] = { ...item, paint: merged, oldBase, newBase }
      for (const line of item.hunk.lines) {
        if (line.type !== 'insert') oldBase++
        if (line.type !== 'delete') newBase++
      }
    }
  }

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (item.gap?.standalone) {
      flushRun(i)
      out[i] = { ...item, paint: item.hunk, oldBase: 0, newBase: 0 }
      runStart = i + 1
    } else if (item.gap) {
      // An embedded gap on this hunk means hidden lines sit immediately above it.
      flushRun(i)
      runStart = i
    }
  }
  flushRun(raw.length)
  return out
}

/** The hunks to show: the file's own (with optional expanded context), or for a file shown whole its regrouped hunks and the lines between. */
function partsOf(file: FileDiff, options: ModelOptions): Part[] {
  const context = options.wholeFileContext
  if (context === undefined) {
    const ctx =
      options.contextLines &&
      !file.truncated &&
      file.status !== 'added' &&
      file.status !== 'deleted' &&
      file.status !== 'typechange' &&
      file.status !== 'unmerged' &&
      file.hunks.length > 0
        ? options.contextLines
        : null
    if (!ctx) return file.hunks.map((hunk, index) => ({ hunk, source: index, paint: hunk, oldBase: 0, newBase: 0 }))

    const gaps = computeGaps(file.hunks, ctx.lines.length)
    const expansions = options.expansions
    const contextSlice = (oldStart: number, newStart: number, count: number): Hunk => {
      const lines: DiffLine[] = []
      for (let offset = 0; offset < count; offset++) {
        const oldLine = oldStart + offset
        const newLine = newStart + offset
        lines.push({
          type: 'context',
          oldLineNumber: oldLine,
          newLineNumber: newLine,
          text: ctx.lines[oldLine - 1] ?? '',
          noNewline: ctx.noNewlineAtEnd && oldLine === ctx.lines.length,
        })
      }
      return unchanged(lines)
    }

    const raw: RawPart[] = []
    for (let i = 0; i < file.hunks.length; i++) {
      const g = gaps[i]
      const exp = expansions?.get(i)
      const down = g.canDown ? Math.max(0, Math.min(exp?.down ?? 0, g.count)) : 0
      const up = g.canUp ? Math.max(0, Math.min(exp?.up ?? 0, g.count - down)) : 0
      const remaining = g.count - down - up

      if (g.count > 0 && remaining === 0) {
        raw.push({ hunk: contextSlice(g.oldStart, g.newStart, g.count), source: -1 })
        raw.push({ hunk: file.hunks[i], source: i })
      } else {
        if (down > 0) raw.push({ hunk: contextSlice(g.oldStart, g.newStart, down), source: -1 })
        if (up > 0) {
          if (remaining > 0) {
            raw.push({
              hunk: EMPTY_HUNK,
              source: -1,
              gap: { gap: i, remaining, canDown: g.canDown, canUp: g.canUp, standalone: true },
            })
          }
          raw.push({ hunk: contextSlice(g.oldEnd - up + 1, g.newEnd - up + 1, up), source: -1 })
          raw.push({ hunk: file.hunks[i], source: i })
        } else {
          raw.push({
            hunk: file.hunks[i],
            source: i,
            ...(remaining > 0
              ? { gap: { gap: i, remaining, canDown: g.canDown, canUp: g.canUp, standalone: false } }
              : {}),
          })
        }
      }
    }

    const trailing = gaps[file.hunks.length]
    const trailingDown = trailing.canDown ? Math.max(0, Math.min(expansions?.get(trailing.gap)?.down ?? 0, trailing.count)) : 0
    const trailingRemaining = trailing.count - trailingDown
    if (trailingDown > 0) raw.push({ hunk: contextSlice(trailing.oldStart, trailing.newStart, trailingDown), source: -1 })
    if (trailingRemaining > 0) {
      raw.push({
        hunk: EMPTY_HUNK,
        source: -1,
        gap: { gap: trailing.gap, remaining: trailingRemaining, canDown: true, canUp: false, standalone: true },
      })
    }

    return assignContiguousPaint(raw)
  }

  const out: Part[] = []
  let source = 0
  for (const whole of file.hunks) {
    const lines = whole.lines
    const position = new Map(lines.map((line, index) => [line, index] as const))
    let at = 0
    let oldBase = 0
    let newBase = 0
    const push = (hunk: Hunk, index: number) => {
      out.push({ hunk, source: index, paint: whole, oldBase, newBase })
      for (const line of hunk.lines) {
        if (line.type !== 'insert') oldBase++
        if (line.type !== 'delete') newBase++
      }
      at += hunk.lines.length
    }
    for (const hunk of regroupHunks([whole], context)) {
      const start = position.get(hunk.lines[0]) ?? at
      if (start > at) push(unchanged(lines.slice(at, start)), -1)
      push(hunk, source++)
    }
    if (at < lines.length) push(unchanged(lines.slice(at)), -1)
  }
  return out
}

/** Lays a file's diff out for one of the two layouts. */
export function buildModel(file: FileDiff, layout: DiffLayout, options: ModelOptions = {}): DiffModel {
  const columns = { digits: 1, old: 0, new: 0 }
  const notes = { old: false, new: false }
  let items = 0
  const hunks = partsOf(file, options).map((segment, index): HunkModel => {
    const { hunk } = segment
    // Line numbers are per hunk, and a context line is the same object on both sides.
    const at = new Map(hunk.lines.map((line, i) => [line, i] as const))
    // Deletions and additions of one change are shown against each other by `splitRows`.
    const partner = new Map<number, number>()
    for (const row of splitRows(hunk)) {
      if (row.old && row.new) {
        partner.set(at.get(row.old) ?? -1, at.get(row.new) ?? -1)
        partner.set(at.get(row.new) ?? -1, at.get(row.old) ?? -1)
      }
    }

    let oldPos = 0
    let newPos = 0
    const rows: RowModel[] = []
    const add = (old: DiffLine | null, next: DiffLine | null, compare: [number, number] | null): RowModel => {
      const row: RowModel = {
        old: old ? (at.get(old) ?? -1) : -1,
        new: next ? (at.get(next) ?? -1) : -1,
        oldPos: old ? oldPos++ : -1,
        newPos: next ? newPos++ : -1,
        compare,
      }
      rows.push(row)
      return row
    }

    for (const line of hunk.lines) {
      const width = lineColumns(line.text)
      if (line.type !== 'insert') {
        columns.old = Math.max(columns.old, width)
        notes.old ||= line.noNewline
      }
      if (line.type !== 'delete') {
        columns.new = Math.max(columns.new, width)
        notes.new ||= line.noNewline
      }
      columns.digits = Math.max(columns.digits, String(line.oldLineNumber ?? line.newLineNumber ?? 0).length)
    }

    if (layout === 'split') {
      for (const row of splitRows(hunk)) {
        const model = add(row.old, row.new, null)
        if (row.old?.type === 'delete' && model.new >= 0) model.compare = [model.old, model.new]
      }
    } else {
      hunk.lines.forEach((line, i) => {
        const other = partner.get(i) ?? -1
        if (line.type === 'context') add(line, line, null)
        else if (line.type === 'delete') add(line, null, other >= 0 ? [i, other] : null)
        else add(null, line, other >= 0 ? [other, i] : null)
      })
    }

    const bar = Boolean(segment.gap?.standalone) || (segment.source >= 0 && (options.wholeFileContext === undefined || Boolean(options.wholeFileBars)))
    const item = items
    items += (bar ? 1 : 0) + rows.length
    return { ...segment, index, rows, bar, item, rowsAt: item + (bar ? 1 : 0), words: new Map() }
  })

  if (layout === 'inline') columns.old = columns.new = Math.max(columns.old, columns.new)
  if (layout === 'inline') notes.old = notes.new = notes.old || notes.new
  return placeRows(
    {
      hunks,
      tops: new Uint32Array(0),
      height: 0,
      columns: {
        digits: columns.digits,
        old: columns.old + (notes.old ? NOTE_COLUMNS : 0),
        new: columns.new + (notes.new ? NOTE_COLUMNS : 0),
      },
    },
    layout,
    null,
  )
}

const widths = new WeakMap<DiffLine, number>()

/** Columns a line takes up with the note that may follow it. */
function widthOf(line: DiffLine): number {
  let width = widths.get(line)
  if (width === undefined) {
    width = lineColumns(line.text) + (line.noNewline ? NOTE_COLUMNS : 0)
    widths.set(line, width)
  }
  return width
}

/**
 * The model with the top of every bar and row worked out: one line of text a row, or with `wrap`
 * as many as its longer side wraps into.
 */
export function placeRows(model: DiffModel, layout: DiffLayout, wrap: WrapColumns | null): DiffModel {
  const tops = new Uint32Array(model.hunks.reduce((count, hunk) => count + (hunk.bar ? 1 : 0) + hunk.rows.length, 0))
  let height = 0
  let item = 0
  const linesOf = (line: DiffLine | null, columns: number) => (line ? Math.max(1, Math.ceil(widthOf(line) / columns)) : 1)
  for (const hunk of model.hunks) {
    if (hunk.bar) {
      tops[item++] = height
      height += HEADER_HEIGHT
    }
    const lines = hunk.hunk.lines
    for (const row of hunk.rows) {
      tops[item++] = height
      if (!wrap) {
        height += ROW_HEIGHT
        continue
      }
      const old = row.old >= 0 ? lines[row.old] : null
      const next = row.new >= 0 ? lines[row.new] : null
      const count =
        layout === 'split' ? Math.max(linesOf(old, wrap.old), linesOf(next, wrap.new)) : linesOf(old ?? next, wrap.new)
      height += count * ROW_HEIGHT
    }
  }
  return { ...model, tops, height }
}

/**
 * Columns each code column holds when long lines wrap, for a diff `width` pixels wide whose
 * characters are `charWidth` wide.
 */
export function wrapColumns(width: number, charWidth: number, digits: number, layout: DiffLayout, gutterPadding = 18): WrapColumns {
  // Each line number column is `digits` characters and `gutterPadding` of padding; each code column has its padding and a border.
  const code = width - 2 * (digits * charWidth + gutterPadding)
  const side = (layout === 'split' ? code / 2 : code) - CODE_PADDING - 1
  const columns = Math.max(1, Math.floor(side / charWidth))
  return { old: columns, new: columns }
}

/** The bars and rows that fall into a viewport, plus a few rows above and below it. */
export function visibleRange(model: DiffModel, scrollTop: number, viewportHeight: number): ItemRange {
  const { tops } = model
  if (tops.length === 0 || viewportHeight <= 0) return NO_RANGE
  const top = Math.max(0, scrollTop - OVERSCAN_ROWS * ROW_HEIGHT)
  const bottom = scrollTop + viewportHeight + OVERSCAN_ROWS * ROW_HEIGHT
  // The item the viewport starts in, and the last one it reaches.
  return { first: Math.max(0, upperBound(tops, top + 1) - 1), last: Math.min(tops.length - 1, upperBound(tops, bottom) - 1) }
}

/** Top and bottom spacer heights keeping `.og-diff__content` equal to `model.height` for a rendered window. */
export function spacerHeights(model: DiffModel, range: ItemRange): { top: number; bottom: number } {
  const { tops, height } = model
  if (tops.length === 0) return { top: 0, bottom: 0 }
  const last = tops.length - 1
  const first = Math.max(0, Math.min(range.first, last))
  const end = Math.min(range.last, last)
  if (first > end) return { top: 0, bottom: height }
  return {
    top: tops[first],
    bottom: end + 1 < tops.length ? height - tops[end + 1] : 0,
  }
}

/** Number of items whose top lies above `value`. */
function upperBound(tops: Uint32Array, value: number): number {
  let low = 0
  let high = tops.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (tops[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

/** The word diff of two lines of a hunk, computed once and kept on the hunk. */
export function wordMarks(hunk: HunkModel, compare: readonly [number, number]): WordMarks {
  const key = `${compare[0]}:${compare[1]}`
  let marks = hunk.words.get(key)
  if (!marks) {
    const changes = wordChanges(hunk.hunk.lines[compare[0]].text, hunk.hunk.lines[compare[1]].text)
    marks = { old: marked(changes.old, 'del'), new: marked(changes.new, 'add') }
    hunk.words.set(key, marks)
  }
  return marks
}

function marked(changes: WordChange[], mark: 'add' | 'del'): Mark[] {
  const marks: Mark[] = []
  let offset = 0
  for (const change of changes) {
    if (change.removed || change.added) marks.push({ start: offset, end: offset + change.text.length, mark })
    offset += change.text.length
  }
  return marks
}

/**
 * Splits a line into spans: wherever a syntax token begins or ends,
 * wherever a changed word does, and wherever a search match span does.
 */
export function segments(
  text: string,
  tokens: readonly SyntaxToken[] | undefined,
  marks: readonly Mark[] | undefined,
  searchSpans?: readonly SearchSpan[],
): Segment[] {
  const out: Segment[] = []
  let start = 0
  let token = 0
  let mark = 0
  let searchIdx = 0
  while (start < text.length) {
    while (tokens && token < tokens.length && tokens[token].offset + tokens[token].length <= start) token++
    while (marks && mark < marks.length && marks[mark].end <= start) mark++
    while (searchSpans && searchIdx < searchSpans.length && searchSpans[searchIdx].end <= start) searchIdx++

    const tokenEnd = tokens && token < tokens.length ? tokens[token].offset + tokens[token].length : text.length
    const current = marks && mark < marks.length ? marks[mark] : undefined
    const currentSearch = searchSpans && searchIdx < searchSpans.length ? searchSpans[searchIdx] : undefined
    // Until a changed word or search span begins, the text ends where that span starts.
    const changed = current !== undefined && current.start <= start
    const inSearch = currentSearch !== undefined && currentSearch.start <= start
    const markBound = current ? (changed ? current.end : current.start) : text.length
    const searchBound = currentSearch ? (inSearch ? currentSearch.end : currentSearch.start) : text.length
    const end = Math.min(tokenEnd, markBound, searchBound)
    if (end > start) {
      const syntax = tokens && token < tokens.length && tokens[token].offset <= start ? tokens[token] : undefined
      const search = inSearch ? (currentSearch.active ? 'current' : 'match') : undefined
      const searchId = inSearch ? currentSearch.id : undefined
      const segment: Segment = {
        text: text.slice(start, end),
        color: syntax?.color,
        style: syntax?.style,
        mark: changed ? current?.mark : undefined,
        ...(search !== undefined ? { search, searchId } : {}),
      }
      const previous = out[out.length - 1]
      if (
        previous &&
        previous.color === segment.color &&
        previous.style === segment.style &&
        previous.mark === segment.mark &&
        previous.search === segment.search &&
        previous.searchId === segment.searchId
      ) {
        previous.text += segment.text
      } else out.push(segment)
      start = end
    } else {
      if (tokenEnd <= start && tokens && token < tokens.length) token++
      else if (current && markBound <= start) mark++
      else if (currentSearch && searchBound <= start) searchIdx++
      else break
    }
    if (tokenEnd <= end) token++
    if (changed && current.end <= end) mark++
    if (inSearch && currentSearch.end <= end) searchIdx++
  }
  return out
}

/** A hunk range as git writes it, e.g. `12,7`, or just `12` when it covers a single line. */
export function formatRange(start: number, count: number): string {
  return count === 1 ? `${start}` : `${start},${count}`
}

/** Minimum width of a code column: its longest line, plus the cell padding. */
export function columnWidth(columns: number): string {
  return `calc(${columns}ch + ${CODE_PADDING}px)`
}

// ---------------------------------------------------------------------------
// Change navigation and overview markers
// ---------------------------------------------------------------------------

/** Minimum height of a marker bar on the scrollbar overview rail, in px. */
export const MIN_MARKER_HEIGHT = 3

/** A contiguous block of changed rows within a hunk, used for previous/next change navigation. */
export interface ChangeBlock {
  /** Index of the first changed row among all bars and rows (`model.tops`). */
  firstItem: number
  /** Index of the last changed row among all bars and rows (`model.tops`). */
  lastItem: number
  /** Vertical bounds in pixels from the top of the diff. */
  top: number
  bottom: number
  hasDelete: boolean
  hasInsert: boolean
}

/** A vertical span of deletions or additions in document coordinates, for the overview rail. */
export interface ChangeMarker {
  kind: 'delete' | 'insert'
  top: number
  bottom: number
}

/** A pixel-snapped marker band ready to paint on the overview rail. */
export interface RenderedMarker {
  kind: 'delete' | 'insert'
  top: number
  height: number
}

/** Contiguous runs of changed rows across the diff, in display order. */
export function changeBlocks(model: DiffModel): ChangeBlock[] {
  const { tops, height } = model
  const blocks: ChangeBlock[] = []
  for (const hunk of model.hunks) {
    if (hunk.source < 0) continue
    const lines = hunk.hunk.lines
    let current: ChangeBlock | null = null
    for (let i = 0; i < hunk.rows.length; i++) {
      const row = hunk.rows[i]
      const hasDelete = row.old >= 0 && lines[row.old].type === 'delete'
      const hasInsert = row.new >= 0 && lines[row.new].type === 'insert'
      if (hasDelete || hasInsert) {
        const item = hunk.rowsAt + i
        const rowTop = tops[item]
        const rowBottom = item + 1 < tops.length ? tops[item + 1] : height
        if (current) {
          current.lastItem = item
          current.bottom = rowBottom
          current.hasDelete ||= hasDelete
          current.hasInsert ||= hasInsert
        } else {
          current = { firstItem: item, lastItem: item, top: rowTop, bottom: rowBottom, hasDelete, hasInsert }
          blocks.push(current)
        }
      } else {
        current = null
      }
    }
  }
  return blocks
}

/** Deletion and addition spans in document coordinates, tracked independently per lane. */
export function changeMarkers(model: DiffModel): ChangeMarker[] {
  const { tops, height } = model
  const markers: ChangeMarker[] = []
  for (const hunk of model.hunks) {
    if (hunk.source < 0) continue
    const lines = hunk.hunk.lines
    let openDelete: ChangeMarker | null = null
    let openInsert: ChangeMarker | null = null
    for (let i = 0; i < hunk.rows.length; i++) {
      const row = hunk.rows[i]
      const hasDelete = row.old >= 0 && lines[row.old].type === 'delete'
      const hasInsert = row.new >= 0 && lines[row.new].type === 'insert'
      const item = hunk.rowsAt + i
      const rowTop = tops[item]
      const rowBottom = item + 1 < tops.length ? tops[item + 1] : height
      if (hasDelete) {
        if (openDelete) openDelete.bottom = rowBottom
        else {
          openDelete = { kind: 'delete', top: rowTop, bottom: rowBottom }
          markers.push(openDelete)
        }
      } else {
        openDelete = null
      }
      if (hasInsert) {
        if (openInsert) openInsert.bottom = rowBottom
        else {
          openInsert = { kind: 'insert', top: rowTop, bottom: rowBottom }
          markers.push(openInsert)
        }
      } else {
        openInsert = null
      }
    }
  }
  return markers
}

/** Projects a document vertical span onto the overview rail, guaranteeing a visible minimum height. */
export function markerBand(
  top: number,
  bottom: number,
  totalHeight: number,
  trackHeight: number,
): { top: number; height: number } | null {
  if (totalHeight <= 0 || trackHeight <= 0) return null
  const scale = trackHeight / Math.max(totalHeight, trackHeight)
  const minHeight = Math.min(MIN_MARKER_HEIGHT, Math.ceil(trackHeight))
  const maxTop = Math.max(0, Math.floor(trackHeight) - minHeight)
  const y0 = Math.max(0, Math.min(Math.floor(top * scale), maxTop))
  const y1 = Math.min(Math.ceil(trackHeight), Math.max(y0 + minHeight, Math.ceil(bottom * scale)))
  return { top: y0, height: y1 - y0 }
}

/** Maps document markers onto the overview rail and merges overlapping/adjacent bands per kind. */
export function coalesceMarkers(
  markers: readonly ChangeMarker[],
  totalHeight: number,
  trackHeight: number,
): RenderedMarker[] {
  if (markers.length === 0 || totalHeight <= 0 || trackHeight <= 0) return []
  const out: RenderedMarker[] = []
  let lastDelete: RenderedMarker | null = null
  let lastInsert: RenderedMarker | null = null
  for (const marker of markers) {
    const band = markerBand(marker.top, marker.bottom, totalHeight, trackHeight)
    if (!band) continue
    const prev = marker.kind === 'delete' ? lastDelete : lastInsert
    if (prev && band.top <= prev.top + prev.height) {
      prev.height = Math.max(prev.height, band.top + band.height - prev.top)
    } else {
      const next: RenderedMarker = { kind: marker.kind, top: band.top, height: band.height }
      out.push(next)
      if (marker.kind === 'delete') lastDelete = next
      else lastInsert = next
    }
  }
  return out
}

/** Top margin left above a navigated change so a few lines of context (or its hunk bar) stay visible. */
export function focusMargin(viewportHeight: number): number {
  return Math.min(Math.floor(viewportHeight * 0.25), 96)
}

/** Target `scrollTop` that brings `change` into view near the top of the viewport. */
export function scrollTopForChange(change: ChangeBlock, viewportHeight: number, maxScrollTop: number): number {
  if (maxScrollTop <= 0) return 0
  return Math.max(0, Math.min(change.top - focusMargin(viewportHeight), maxScrollTop))
}

/**
 * Picks the next or previous change block to jump to.
 * When stepping from an already active change, advances cyclically; otherwise chooses relative to the viewport.
 */
export function stepChangeIndex(
  changes: readonly ChangeBlock[],
  current: number | null,
  direction: 'previous' | 'next',
  scrollTop: number,
  viewportHeight: number,
  maxScrollTop: number,
): number {
  const count = changes.length
  if (count === 0) return -1
  if (current !== null && current >= 0 && current < count) {
    return direction === 'next' ? (current + 1) % count : (current - 1 + count) % count
  }
  const anchor = scrollTop + focusMargin(viewportHeight)
  if (direction === 'next') {
    const found = changes.findIndex((change) => change.top > anchor + 1)
    return found >= 0 ? found : 0
  }
  for (let i = count - 1; i >= 0; i--) {
    const target = scrollTopForChange(changes[i], viewportHeight, maxScrollTop)
    if (changes[i].top < anchor - 1 && (target < scrollTop - 1 || (maxScrollTop > 0 && scrollTop >= maxScrollTop - 1))) {
      return i
    }
  }
  return count - 1
}

/** Index of the change block closest to `trackY` on the overview rail within `tolerance` px, or -1. */
export function nearestChangeAt(
  changes: readonly ChangeBlock[],
  trackY: number,
  totalHeight: number,
  trackHeight: number,
  tolerance = 6,
): number {
  if (changes.length === 0 || totalHeight <= 0 || trackHeight <= 0) return -1
  let best = -1
  let bestDistance = tolerance
  for (let i = 0; i < changes.length; i++) {
    const band = markerBand(changes[i].top, changes[i].bottom, totalHeight, trackHeight)
    if (!band) continue
    const end = band.top + band.height
    const distance = trackY < band.top ? band.top - trackY : trackY > end ? trackY - end : 0
    if (distance <= bestDistance) {
      bestDistance = distance
      best = i
      if (distance === 0) break
    }
  }
  return best
}

/** Item index of the first diff row matching 1-based new-file line `line`, or -1 when absent. */
export function itemForNewLine(model: DiffModel, line: number): number {
  if (!Number.isInteger(line) || line <= 0) return -1
  for (const hunk of model.hunks) {
    for (let r = 0; r < hunk.rows.length; r++) {
      const row = hunk.rows[r]
      if (row.new >= 0 && hunk.hunk.lines[row.new]?.newLineNumber === line) {
        return hunk.rowsAt + r
      }
    }
  }
  return -1
}
