/**
 * Everything the diff view needs to lay out a file: rows, their heights and
 * widths, and the text spans a line is rendered as.
 */
import { regroupHunks, splitRows, wordChanges } from '@opengit/core'
import type { DiffLine, FileDiff, Hunk, WordChange } from '@opengit/core'
import type { DiffLayout } from './diffTypes'
import type { SyntaxToken, TokenStyle } from './highlight'

export const ROW_HEIGHT = 20
export const HEADER_HEIGHT = 24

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
}

/** The hunks to show: the file's own, or for a file shown whole its regrouped hunks and the lines between. */
function partsOf(file: FileDiff, context: number | undefined): Part[] {
  if (context === undefined) return file.hunks.map((hunk, index) => ({ hunk, source: index, paint: hunk, oldBase: 0, newBase: 0 }))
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
  const hunks = partsOf(file, options.wholeFileContext).map((segment, index): HunkModel => {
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

    const bar = segment.source >= 0 && (options.wholeFileContext === undefined || Boolean(options.wholeFileBars))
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
export function wrapColumns(width: number, charWidth: number, digits: number, layout: DiffLayout): WrapColumns {
  // Each line number column is `digits` characters and 18px of padding; each code column has its padding and a border.
  const code = width - 2 * (digits * charWidth + 18)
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
 * Splits a line into spans: wherever a syntax token begins or ends, and
 * wherever a changed word does.
 */
export function segments(text: string, tokens: readonly SyntaxToken[] | undefined, marks: readonly Mark[] | undefined): Segment[] {
  const out: Segment[] = []
  let start = 0
  let token = 0
  let mark = 0
  while (start < text.length) {
    const tokenEnd = tokens && token < tokens.length ? tokens[token].offset + tokens[token].length : text.length
    const current = marks && mark < marks.length ? marks[mark] : undefined
    // Until a changed word begins, the text ends where that word starts.
    const changed = current !== undefined && current.start <= start
    const end = Math.min(tokenEnd, current ? (changed ? current.end : current.start) : text.length)
    if (end > start) {
      const syntax = tokens?.[token]
      const segment: Segment = {
        text: text.slice(start, end),
        color: syntax?.color,
        style: syntax?.style,
        mark: changed ? current?.mark : undefined,
      }
      const previous = out[out.length - 1]
      if (previous && previous.color === segment.color && previous.style === segment.style && previous.mark === segment.mark) {
        previous.text += segment.text
      } else out.push(segment)
      start = end
    }
    if (tokenEnd <= end) token++
    if (changed && current.end <= end) mark++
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
