/** One `<<<<<<<` … `=======` … `>>>>>>>` region of a file, with 0-based line numbers. */
export interface ConflictBlock {
  /** Position among the file's conflicts. */
  index: number
  /** Line holding the `<<<<<<<` marker. */
  start: number
  /** Line holding the `>>>>>>>` marker. */
  end: number
  ours: string[]
  /** The common ancestor's lines, when the diff3 style was used. */
  base: string[] | null
  theirs: string[]
  oursLabel: string
  baseLabel: string
  theirsLabel: string
}

export interface ConflictParse {
  lines: string[]
  conflicts: ConflictBlock[]
  /** Line endings to preserve on output, e.g. `\r\n`. */
  eol: string
  /** The file ends with a newline. */
  endsWithNewline: boolean
}

/** Which side replaces a conflict, or lines written by hand. */
export type ConflictChoice =
  | 'ours'
  | 'theirs'
  | 'base'
  /** Ours followed by theirs. */
  | 'both'
  /** Theirs followed by ours. */
  | 'both-reversed'
  | { lines: string[] }

const OURS = '<<<<<<<'
const BASE = '|||||||'
const SEP = '======='
const THEIRS = '>>>>>>>'
const ANY = [OURS, BASE, SEP, THEIRS]

/** A marker sits in the first column and is followed by a space and its label, or by nothing. */
function isMarker(line: string | undefined, marker: string): boolean {
  if (!line?.startsWith(marker)) return false
  const next = line.charAt(marker.length)
  return next === '' || next === ' ' || next === '\t'
}

function labelOf(line: string): string {
  return line.length > OURS.length + 1 ? line.slice(OURS.length + 1) : ''
}

function isAnyMarker(line: string): boolean {
  return ANY.some((marker) => isMarker(line, marker))
}

/**
 * Lines without their endings, plus the endings to put back on output.
 *
 * The file's line ending is the one most of its ordinary lines use: git writes
 * conflict markers with bare line feeds unless the file goes through eol
 * conversion, so marker lines must not outvote the content.
 */
function splitLines(content: string): { lines: string[]; eol: string; endsWithNewline: boolean } {
  const endsWithNewline = content.endsWith('\n')
  const lines = content.split('\n')
  // The newline after the last line does not start another one.
  if (endsWithNewline) lines.pop()
  let crlf = 0
  let lf = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const crlfLine = line.endsWith('\r')
    if (crlfLine) lines[i] = line.slice(0, -1)
    // Only lines followed by a newline have an ending to count.
    const hasEnding = crlfLine || i < lines.length - 1 || endsWithNewline
    if (hasEnding && !isAnyMarker(lines[i])) {
      if (crlfLine) crlf++
      else lf++
    }
  }
  return { lines, eol: crlf > lf ? '\r\n' : '\n', endsWithNewline }
}

/** Find the conflict markers in a file's content. */
export function parseConflicts(content: string): ConflictParse {
  const { lines, eol, endsWithNewline } = splitLines(content)
  const conflicts: ConflictBlock[] = []
  let i = 0
  while (i < lines.length) {
    if (!isMarker(lines[i], OURS)) {
      i++
      continue
    }
    const start = i
    // Only a block closed by its end marker is a conflict; anything else is left as ordinary lines.
    let cursor = i + 1
    while (cursor < lines.length && !isAnyMarker(lines[cursor])) cursor++
    const ours = lines.slice(start + 1, cursor)
    let base: string[] | null = null
    let baseLabel = ''
    if (isMarker(lines[cursor], BASE)) {
      baseLabel = labelOf(lines[cursor])
      const baseStart = ++cursor
      while (cursor < lines.length && !isAnyMarker(lines[cursor])) cursor++
      base = lines.slice(baseStart, cursor)
    }
    if (!isMarker(lines[cursor], SEP)) {
      i = start + 1
      continue
    }
    const theirsStart = ++cursor
    // Theirs runs to the end marker, whatever it contains: markdown rules live there too.
    while (cursor < lines.length && !isMarker(lines[cursor], THEIRS)) cursor++
    if (cursor >= lines.length) {
      i = start + 1
      continue
    }
    conflicts.push({
      index: conflicts.length,
      start,
      end: cursor,
      ours,
      base,
      theirs: lines.slice(theirsStart, cursor),
      oursLabel: labelOf(lines[start]),
      baseLabel,
      theirsLabel: labelOf(lines[cursor]),
    })
    i = cursor + 1
  }
  return { lines, conflicts, eol, endsWithNewline }
}

function chosenLines(lines: string[], conflict: ConflictBlock, choice: ConflictChoice | undefined): string[] {
  // A missing choice leaves the block, markers included.
  if (choice === undefined) return lines.slice(conflict.start, conflict.end + 1)
  if (typeof choice !== 'string') return choice.lines
  switch (choice) {
    case 'ours':
      return conflict.ours
    case 'theirs':
      return conflict.theirs
    case 'base':
      return conflict.base ?? []
    case 'both':
      return [...conflict.ours, ...conflict.theirs]
    case 'both-reversed':
      return [...conflict.theirs, ...conflict.ours]
  }
}

/**
 * Rebuild the file with each conflict replaced by its choice. `choices` has
 * one entry per conflict, in order.
 */
export function resolveConflicts(parse: ConflictParse, choices: readonly ConflictChoice[]): string {
  const output: string[] = []
  let cursor = 0
  const keepUntil = (line: number) => {
    for (; cursor < line; cursor++) output.push(parse.lines[cursor])
  }
  for (const conflict of parse.conflicts) {
    keepUntil(conflict.start)
    output.push(...chosenLines(parse.lines, conflict, choices[conflict.index]))
    cursor = conflict.end + 1
  }
  keepUntil(parse.lines.length)
  if (output.length === 0) return ''
  return output.join(parse.eol) + (parse.endsWithNewline ? parse.eol : '')
}

/** Count the conflicts that still have markers in `content`. */
export function countConflicts(content: string): number {
  let count = 0
  for (const line of splitLines(content).lines) {
    if (isMarker(line, OURS)) count++
  }
  return count
}
