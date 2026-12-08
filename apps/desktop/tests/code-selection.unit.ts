import { describe, expect, it } from 'vitest'
import {
  clampPoint,
  clampSelection,
  comparePoints,
  extractSelectedText,
  isPlatformModKey,
  isSelectionEmpty,
  lineSelectionAt,
  normalizeSelection,
  selectAllRange,
  selectionRangeForLine,
  wordSelectionAt,
} from '../src/renderer/src/components/code/codeSelection'

describe('codeSelection', () => {
  const lines = ['first line', '', 'third word_one two', 'fourth']

  it('clamps points and selections safely within bounds', () => {
    expect(clampPoint({ line: -3, column: 99 }, lines)).toEqual({ line: 0, column: 10 })
    expect(clampPoint({ line: 99, column: 99 }, lines)).toEqual({ line: 3, column: 6 })
    expect(clampPoint({ line: 1, column: 5 }, lines)).toEqual({ line: 1, column: 0 })
    expect(clampPoint({ line: 0, column: 0 }, [])).toEqual({ line: 0, column: 0 })

    expect(
      clampSelection(
        { anchor: { line: -1, column: -2 }, focus: { line: 10, column: 100 } },
        lines,
      ),
    ).toEqual({
      anchor: { line: 0, column: 0 },
      focus: { line: 3, column: 6 },
    })
  })

  it('compares and normalizes forward and reverse selections', () => {
    expect(comparePoints({ line: 0, column: 2 }, { line: 1, column: 0 })).toBeLessThan(0)
    expect(comparePoints({ line: 1, column: 3 }, { line: 1, column: 3 })).toBe(0)
    expect(comparePoints({ line: 2, column: 0 }, { line: 1, column: 5 })).toBeGreaterThan(0)

    const reversed = { anchor: { line: 2, column: 4 }, focus: { line: 0, column: 1 } }
    expect(normalizeSelection(reversed)).toEqual({
      start: { line: 0, column: 1 },
      end: { line: 2, column: 4 },
    })
    expect(isSelectionEmpty(reversed)).toBe(false)
    expect(isSelectionEmpty({ anchor: { line: 1, column: 0 }, focus: { line: 1, column: 0 } })).toBe(true)
    expect(isSelectionEmpty(null)).toBe(true)
  })

  it('extracts single-line, multi-line, reverse, and empty-line selections', () => {
    expect(
      extractSelectedText(lines, { anchor: { line: 0, column: 6 }, focus: { line: 0, column: 10 } }),
    ).toBe('line')

    expect(
      extractSelectedText(lines, { anchor: { line: 2, column: 5 }, focus: { line: 0, column: 6 } }),
    ).toBe('line\n\nthird')

    expect(extractSelectedText(lines, selectAllRange(lines))).toBe(lines.join('\n'))
    expect(selectAllRange([])).toBeNull()
    expect(extractSelectedText([], selectAllRange(lines))).toBe('')
  })

  it('computes per-line selection slices including full-line markers', () => {
    const sel = { anchor: { line: 0, column: 6 }, focus: { line: 3, column: 2 } }
    expect(selectionRangeForLine(0, lines[0]!.length, sel)).toEqual({ start: 6, end: 10, fullLine: true })
    expect(selectionRangeForLine(1, lines[1]!.length, sel)).toEqual({ start: 0, end: 0, fullLine: true })
    expect(selectionRangeForLine(2, lines[2]!.length, sel)).toEqual({ start: 0, end: 18, fullLine: true })
    expect(selectionRangeForLine(3, lines[3]!.length, sel)).toEqual({ start: 0, end: 2, fullLine: false })

    // A selection ending at column 0 of the next line does not highlight that next line.
    const wholeFirst = lineSelectionAt(lines, 0)
    expect(wholeFirst).toEqual({ anchor: { line: 0, column: 0 }, focus: { line: 1, column: 0 } })
    expect(selectionRangeForLine(0, lines[0]!.length, wholeFirst)).toEqual({ start: 0, end: 10, fullLine: true })
    expect(selectionRangeForLine(1, lines[1]!.length, wholeFirst)).toBeNull()
    expect(extractSelectedText(lines, wholeFirst)).toBe('first line\n')

    // Last line triple-click ends at the end of the last line.
    const lastLine = lineSelectionAt(lines, 3)
    expect(lastLine).toEqual({ anchor: { line: 3, column: 0 }, focus: { line: 3, column: 6 } })
    expect(extractSelectedText(lines, lastLine)).toBe('fourth')
  })

  it('selects words on double-click', () => {
    const word = wordSelectionAt(lines, { line: 2, column: 8 })
    expect(word).toEqual({ anchor: { line: 2, column: 6 }, focus: { line: 2, column: 14 } })
    expect(extractSelectedText(lines, word)).toBe('word_one')

    const empty = wordSelectionAt(lines, { line: 1, column: 0 })
    expect(isSelectionEmpty(empty)).toBe(true)
  })

  it('matches OS-specific primary modifier keys', () => {
    expect(isPlatformModKey({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, 'darwin')).toBe(true)
    expect(isPlatformModKey({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, 'darwin')).toBe(false)
    expect(isPlatformModKey({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, 'linux')).toBe(true)
    expect(isPlatformModKey({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, 'win32')).toBe(true)
    expect(isPlatformModKey({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, 'win32')).toBe(false)
    expect(isPlatformModKey({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, 'darwin')).toBe(false)
  })
})
