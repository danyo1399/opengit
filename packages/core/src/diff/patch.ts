import type { DiffLine, FileDiff, Hunk } from '../types'

// ---------------------------------------------------------------------------
// Side by side rows
// ---------------------------------------------------------------------------

/** One row of a side-by-side diff: an old line, a new line, or a change pairing both. */
export interface DiffRow {
  old: DiffLine | null
  new: DiffLine | null
  /** True when the row differs between the sides. */
  changed: boolean
}

/**
 * Pair the lines of a hunk for side-by-side display: deletions and additions
 * are shown next to each other, context lines span both sides.
 */
export function splitRows(hunk: Hunk): DiffRow[] {
  const rows: DiffRow[] = []
  const lines = hunk.lines
  for (let start = 0; start < lines.length; ) {
    if (lines[start].type === 'context') {
      rows.push({ old: lines[start], new: lines[start], changed: false })
      start++
      continue
    }
    // Within one run of changed lines, pair each deletion with the addition at the same position.
    let end = start
    while (end < lines.length && lines[end].type !== 'context') end++
    const removed: DiffLine[] = []
    const added: DiffLine[] = []
    for (let index = start; index < end; index++) {
      (lines[index].type === 'delete' ? removed : added).push(lines[index])
    }
    const count = Math.max(removed.length, added.length)
    for (let index = 0; index < count; index++) {
      const old = removed[index] ?? null
      const next = added[index] ?? null
      rows.push({ old, new: next, changed: old?.text !== next?.text })
    }
    start = end
  }
  return rows
}

// ---------------------------------------------------------------------------
// Hunks of a whole-file diff
// ---------------------------------------------------------------------------

/**
 * The hunks git makes of the same changes when it shows `context` lines
 * around each: changes no more than twice that apart share a hunk. For a diff
 * read with the whole file as context, so that the file is shown whole while
 * staging and discarding still go hunk by hunk. The hunks keep the line
 * objects of `hunks`; git's section headings are not worked out again.
 */
export function regroupHunks(hunks: readonly Hunk[], context: number): Hunk[] {
  const around = Math.max(0, Math.trunc(context))
  const out: Hunk[] = []
  for (const hunk of hunks) {
    const { lines } = hunk
    // The old and new line number at each line. A side without lines starts after the line its header names.
    const oldAt: number[] = []
    const newAt: number[] = []
    let old = hunk.oldLines === 0 ? hunk.oldStart + 1 : hunk.oldStart
    let next = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart
    for (const line of lines) {
      oldAt.push(old)
      newAt.push(next)
      if (line.type !== 'insert') old++
      if (line.type !== 'delete') next++
    }
    for (let first = 0; first < lines.length; ) {
      if (lines[first].type === 'context') {
        first++
        continue
      }
      let last = first
      for (let index = first + 1; index < lines.length; index++) {
        if (lines[index].type === 'context') continue
        if (index - last - 1 > 2 * around) break
        last = index
      }
      const start = Math.max(0, first - around)
      const slice = lines.slice(start, Math.min(lines.length, last + around + 1))
      const oldLines = slice.filter((line) => line.type !== 'insert').length
      const newLines = slice.filter((line) => line.type !== 'delete').length
      // As git writes it, an empty side starts at the line before it.
      out.push({
        oldStart: oldLines === 0 ? oldAt[start] - 1 : oldAt[start],
        oldLines,
        newStart: newLines === 0 ? newAt[start] - 1 : newAt[start],
        newLines,
        lines: slice,
      })
      first = last + 1
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Word level differences
// ---------------------------------------------------------------------------

export interface WordChange {
  text: string
  /** The text was removed from the old line. */
  removed?: boolean
  /** The text was added in the new line. */
  added?: boolean
}

/** Runs of word characters, runs of whitespace and single punctuation characters are the units of a word-level diff. */
const WORDS = /[\p{L}\p{N}_]+|\s+|[^\s\p{L}\p{N}_]/gu

/** The most comparison steps a single pair of lines may cost; past it every token counts as changed. */
const DIFF_BUDGET = 1_000_000

const UNREACHABLE = 0x7fffffff

/**
 * Word-level differences between an old and a new line, tokenized by whitespace and word boundaries.
 * Concatenating the `text` of `old` gives `oldLine`, and likewise `new` gives `newLine`.
 */
export function wordChanges(oldLine: string, newLine: string): { old: WordChange[]; new: WordChange[] } {
  const old = oldLine.match(WORDS) ?? []
  const next = newLine.match(WORDS) ?? []
  const { removed, added } = changedTokens(old, next)
  return {
    old: old.map((text, index) => (removed[index] ? { text, removed: true } : { text })),
    new: next.map((text, index) => (added[index] ? { text, added: true } : { text })),
  }
}

/** Marks the tokens of `a` and `b` that are not part of a longest common subsequence. */
function changedTokens(a: readonly string[], b: readonly string[]): { removed: Uint8Array; added: Uint8Array } {
  const removed = new Uint8Array(a.length)
  const added = new Uint8Array(b.length)
  const budget = { steps: DIFF_BUDGET }
  // Diagonals are addressed by `diagonal + base`, the furthest x reached on each one.
  const base = b.length + 1
  const forward = new Int32Array(a.length + b.length + 3)
  const reverse = new Int32Array(a.length + b.length + 3)
  // Boxes of a and b still to compare: [start in a, end in a, start in b, end in b].
  const pending: number[][] = [[0, a.length, 0, b.length]]
  while (pending.length > 0) {
    const [a0, a1, b0, b1] = pending.pop()!
    // What the box already shares at both ends needs no diffing.
    let head = 0
    while (a0 + head < a1 && b0 + head < b1 && a[a0 + head] === b[b0 + head]) head++
    let tail = 0
    while (a1 - tail > a0 + head && b1 - tail > b0 + head && a[a1 - tail - 1] === b[b1 - tail - 1]) tail++
    const aEnd = a1 - tail
    const bEnd = b1 - tail
    const middle = middlePoint(a, a0 + head, aEnd, b, b0 + head, bEnd, base, forward, reverse, budget)
    if (middle) {
      pending.push([a0 + head, middle.a, b0 + head, middle.b], [middle.a, aEnd, middle.b, bEnd])
    } else if (a0 + head === aEnd) {
      added.fill(1, b0 + head, bEnd)
    } else if (b0 + head === bEnd) {
      removed.fill(1, a0 + head, aEnd)
    } else {
      removed.fill(1, a0 + head, aEnd)
      added.fill(1, b0 + head, bEnd)
    }
  }
  return { removed, added }
}

interface Point {
  a: number
  b: number
}

/**
 * A point that lies on both a shortest path from the start of the box and a
 * shortest path to its end, so the box can be split there (Myers' linear
 * space diff). Null when one side of the box is empty or the budget runs out.
 */
function middlePoint(
  a: readonly string[],
  a0: number,
  a1: number,
  b: readonly string[],
  b0: number,
  b1: number,
  base: number,
  forward: Int32Array,
  reverse: Int32Array,
  budget: { steps: number },
): Point | null {
  if (a0 === a1 || b0 === b1) return null
  const dmin = a0 - b1
  const dmax = a1 - b0
  const fmid = a0 - b0
  const bmid = a1 - b1
  // The two searches meet on a forward path of the same length as the reverse
  // one when the sides differ by an even number of tokens, and one longer otherwise.
  const odd = ((fmid - bmid) & 1) !== 0
  forward[fmid + base] = a0
  reverse[bmid + base] = a1
  let fmin = fmid
  let fmax = fmid
  let bmin = bmid
  let bmax = bmid
  for (let distance = 1; ; distance++) {
    // Widen the searched diagonals by one on each side, or drop the outermost one once it leaves the box.
    if (fmin > dmin) {
      fmin--
      forward[fmin - 1 + base] = -1
    } else fmin++
    if (fmax < dmax) {
      fmax++
      forward[fmax + 1 + base] = -1
    } else fmax--
    for (let diagonal = fmax; diagonal >= fmin; diagonal -= 2) {
      const fromLeft = forward[diagonal - 1 + base]
      const fromRight = forward[diagonal + 1 + base]
      let x = fromLeft >= fromRight ? fromLeft + 1 : fromRight
      let y = x - diagonal
      const from = x
      while (x < a1 && y < b1 && a[x] === b[y]) {
        x++
        y++
      }
      forward[diagonal + base] = x
      budget.steps -= x - from + 1
      if (odd && diagonal >= bmin && diagonal <= bmax && x >= reverse[diagonal + base]) return { a: x, b: y }
    }
    if (bmin > dmin) {
      bmin--
      reverse[bmin - 1 + base] = UNREACHABLE
    } else bmin++
    if (bmax < dmax) {
      bmax++
      reverse[bmax + 1 + base] = UNREACHABLE
    } else bmax--
    for (let diagonal = bmax; diagonal >= bmin; diagonal -= 2) {
      const fromLeft = reverse[diagonal - 1 + base]
      const fromRight = reverse[diagonal + 1 + base]
      let x = fromLeft < fromRight ? fromLeft : fromRight - 1
      let y = x - diagonal
      const from = x
      while (x > a0 && y > b0 && a[x - 1] === b[y - 1]) {
        x--
        y--
      }
      reverse[diagonal + base] = x
      budget.steps -= from - x + 1
      if (!odd && diagonal >= fmin && diagonal <= fmax && x <= forward[diagonal + base]) return { a: x, b: y }
    }
    if (budget.steps <= 0) return null
  }
}

// ---------------------------------------------------------------------------
// Partial patches
// ---------------------------------------------------------------------------

/** Changed lines the user picked inside one hunk; indices are into `hunk.lines`. */
export interface LineSelection {
  hunk: number
  lines: number[]
}

const NO_NEWLINE = '\\ No newline at end of file'

/**
 * A unified diff containing only some of `file`'s hunks — or only some changed
 * lines within them — ready for `git apply`. Line numbers account for the
 * changes left out, so the patch applies with `git apply --recount`.
 *
 * Deletions that were not picked stay in the file, so they become context
 * lines of the patch; additions that were not picked are simply left out.
 * The result is empty when nothing of the file is changed.
 *
 * That is for applying the patch to the file as it was, to stage the picked
 * changes. With `mirror`, the patch is for applying in reverse to the file
 * as it is with every change made, to unstage or discard the picked ones:
 * an addition that was not picked is already there and becomes a context
 * line, and a deletion that was not picked is already gone and is left out.
 */
export function buildHunkPatch(
  file: FileDiff,
  hunks: readonly number[],
  selectedLines: readonly LineSelection[] = [],
  options: { mirror?: boolean } = {},
): string {
  const wanted = new Set(hunks)
  const picked = new Map<number, Set<number>>()
  for (const selection of selectedLines) {
    const lines = file.hunks[selection.hunk]?.lines
    if (!lines) continue
    const kept = new Set<number>()
    for (const index of selection.lines) {
      if (lines[index] && lines[index].type !== 'context') kept.add(index)
    }
    picked.set(selection.hunk, kept)
  }

  let body = ''
  // Lines the full diff would have added before the current position but this patch leaves out.
  let leftOut = 0
  let droppedDeletes = 0
  for (const [index, hunk] of file.hunks.entries()) {
    const draft = wanted.has(index) ? draftHunk(hunk, picked.get(index), Boolean(options.mirror)) : null
    if (!draft || draft.changes === 0) {
      for (const line of hunk.lines) {
        if (line.type === 'insert') leftOut++
        if (line.type === 'delete') {
          leftOut--
          droppedDeletes++
        }
      }
      continue
    }
    // The header counts lines from the top of the file; an empty range starts one line earlier.
    const oldBefore = (hunk.oldLines > 0 ? hunk.oldStart - 1 : hunk.oldStart) + 1
    const newBefore = (hunk.newLines > 0 ? hunk.newStart - 1 : hunk.newStart) - leftOut + 1
    const section = hunk.section ? ` ${hunk.section}` : ''
    body += `@@ -${range(oldBefore, draft.oldCount)} +${range(newBefore, draft.newCount)} @@${section}\n${draft.text}\n`
    leftOut += draft.leftOut
    droppedDeletes += draft.droppedDeletes
  }
  // A deleted file that keeps some of its lines is modified, not deleted.
  const deleted = file.status === 'deleted' && droppedDeletes === 0
  return body ? patchHeader(file, deleted) + body : ''
}

/** One hunk reduced to the lines the user picked. */
interface Draft {
  /** Patch lines, without the `@@` header and without a trailing newline. */
  text: string
  oldCount: number
  newCount: number
  /** Lines added or removed; zero when the hunk changes nothing. */
  changes: number
  /** Net lines the full diff would have added here but the patch leaves out. */
  leftOut: number
  droppedDeletes: number
}

function draftHunk(hunk: Hunk, picked: Set<number> | undefined, mirror: boolean): Draft {
  const lines = hunk.lines
  const out: string[] = []
  const draft: Draft = { text: '', oldCount: 0, newCount: 0, changes: 0, leftOut: 0, droppedDeletes: 0 }
  const emit = (marker: string, line: DiffLine) => {
    out.push(marker + line.text)
    if (line.noNewline) out.push(NO_NEWLINE)
  }
  lines.forEach((line, index) => {
    if (line.type === 'context') {
      draft.oldCount++
      draft.newCount++
      emit(' ', line)
      return
    }
    const selected = picked === undefined || picked.has(index)
    if (line.type === 'insert') {
      if (selected) {
        draft.newCount++
        draft.changes++
        emit('+', line)
      } else if (mirror) {
        draft.oldCount++
        draft.newCount++
        emit(' ', line)
      } else draft.leftOut++
      return
    }
    draft.oldCount++
    if (selected) {
      draft.changes++
      // In reverse, the line comes back among lines that stay: as the last of them was not its
      // ending that changed, it ends with a newline like them.
      const followed = mirror && picked !== undefined && lines.some((other, i) => i > index && other.type === 'insert' && !picked.has(i))
      emit('-', followed ? { ...line, noNewline: false } : line)
    } else if (!mirror && line.noNewline && lines.some((other, i) => i > index && other.type === 'insert' && picked?.has(i))) {
      // The old file ends here without a newline and lines follow: this line now gets one.
      draft.changes++
      draft.newCount++
      emit('-', line)
      emit('+', { ...line, noNewline: false })
    } else {
      draft.leftOut--
      draft.droppedDeletes++
      if (mirror) draft.oldCount--
      else {
        draft.newCount++
        emit(' ', line)
      }
    }
  })
  draft.text = out.join('\n')
  return draft
}

/** A hunk range as git writes it: the count is left out when it is 1, and an empty range starts one line earlier. */
function range(start: number, count: number): string {
  return `${count ? start : start - 1}${count === 1 ? '' : `,${count}`}`
}

/** A path on a `---` or `+++` line. Git adds a tab after a name with a space, to mark where it ends. */
function labelPath(prefix: string, path: string): string {
  const name = patchPath(prefix, path)
  return name.includes(' ') ? `${name}\t` : name
}

function patchHeader(file: FileDiff, deleted: boolean): string {
  const oldName = file.oldPath || file.path
  const newName = file.path
  const { oldMode, newMode } = file
  const out = [`diff --git ${patchPath('a/', oldName)} ${patchPath('b/', newName)}`]
  if (file.status === 'added') {
    if (newMode) out.push(`new file mode ${newMode}`)
  } else if (deleted) {
    if (oldMode) out.push(`deleted file mode ${oldMode}`)
  } else {
    if (file.status === 'renamed' || file.status === 'copied') {
      const verb = file.status === 'renamed' ? 'rename' : 'copy'
      out.push(`${verb} from ${patchPath('', oldName)}`, `${verb} to ${patchPath('', newName)}`)
    }
    if (oldMode && newMode && oldMode !== newMode) out.push(`old mode ${oldMode}`, `new mode ${newMode}`)
  }
  if (file.oldSha && file.newSha) {
    const mode = newMode && !deleted && (!oldMode || oldMode === newMode) ? ` ${newMode}` : ''
    out.push(`index ${file.oldSha}..${file.newSha}${mode}`)
  }
  out.push(`--- ${file.status === 'added' ? '/dev/null' : labelPath('a/', oldName)}`)
  out.push(`+++ ${deleted ? '/dev/null' : labelPath('b/', newName)}`)
  return out.join('\n') + '\n'
}

/** A path as git writes it in a patch header: quoted when it holds anything but plain ASCII text. */
function patchPath(prefix: string, path: string): string {
  if (/^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(path)) return prefix + path
  let quoted = '"'
  for (const byte of new TextEncoder().encode(prefix + path)) {
    if (byte === 0x22 || byte === 0x5c) quoted += `\\${String.fromCharCode(byte)}`
    else if (byte === 0x09) quoted += '\\t'
    else if (byte === 0x0a) quoted += '\\n'
    else if (byte === 0x0d) quoted += '\\r'
    else if (byte < 0x20 || byte > 0x7e) quoted += `\\${byte.toString(8).padStart(3, '0')}`
    else quoted += String.fromCharCode(byte)
  }
  return `${quoted}"`
}
