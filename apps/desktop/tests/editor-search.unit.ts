import { describe, expect, it } from 'vitest'
import {
  findEditorMatches,
  matchesByLine,
  nearestMatchIndex,
  offsetForPosition,
  parseLineTarget,
  positionAtOffset,
  replaceAllMatches,
  replaceMatch,
} from '../src/renderer/src/components/code/editorSearch'

describe('editorSearch', () => {
  const sample = 'Hello world\nhello WORLD_two\nfoo bar foo'

  it('finds case-insensitive, case-sensitive, whole-word, and regex matches', () => {
    expect(findEditorMatches(sample, 'hello').matches).toHaveLength(2)
    expect(findEditorMatches(sample, 'hello', { caseSensitive: true }).matches).toEqual([
      { line: 1, start: 0, end: 5, offset: 12, length: 5, text: 'hello' },
    ])
    expect(findEditorMatches(sample, 'world', { wholeWord: true }).matches).toEqual([
      { line: 0, start: 6, end: 11, offset: 6, length: 5, text: 'world' },
    ])
    expect(findEditorMatches(sample, 'foo\\s+bar', { regex: true }).matches).toEqual([
      { line: 2, start: 0, end: 7, offset: 28, length: 7, text: 'foo bar' },
    ])
  })

  it('reports invalid regex errors and ignores zero-length matches without looping', () => {
    const invalid = findEditorMatches(sample, '[unclosed', { regex: true })
    expect(invalid.matches).toEqual([])
    expect(invalid.error).toBeTruthy()

    const zeroLen = findEditorMatches('baa', 'a*', { regex: true })
    expect(zeroLen.error).toBeUndefined()
    expect(zeroLen.matches).toEqual([{ line: 0, start: 1, end: 3, offset: 1, length: 2, text: 'aa' }])
  })

  it('replaces single matches and all matches cleanly (plain and regex captures)', () => {
    const { matches } = findEditorMatches(sample, 'hello')
    const single = replaceMatch(sample, matches[1]!, 'hi', 'hello')
    expect(single.nextText).toBe('Hello world\nhi WORLD_two\nfoo bar foo')
    expect(single.nextOffset).toBe(14)

    const plainDollar = replaceAllMatches('a b a', 'a', '$1')
    expect(plainDollar.nextText).toBe('$1 b $1')
    expect(plainDollar.count).toBe(2)

    const regexReplace = replaceAllMatches('item-1 item-22', 'item-(\\d+)', '#$1', { regex: true })
    expect(regexReplace.nextText).toBe('#1 #22')
    expect(regexReplace.count).toBe(2)
  })

  it('computes line grouping, nearest match, positions, and Go-to-Line targets', () => {
    const { matches } = findEditorMatches(sample, 'foo')
    expect(matches).toHaveLength(2)
    expect(nearestMatchIndex(matches, 0)).toBe(0)
    expect(nearestMatchIndex(matches, 30)).toBe(1)
    expect(nearestMatchIndex(matches, 999)).toBe(0)

    const byLine = matchesByLine(matches, 1)
    expect(byLine.get(2)).toEqual([
      { start: 0, end: 3, active: false },
      { start: 8, end: 11, active: true },
    ])

    const lines = sample.split('\n')
    const offset = offsetForPosition(lines, 1, 6)
    expect(sample.slice(offset, offset + 5)).toBe('WORLD')
    expect(positionAtOffset(lines, offset)).toEqual({ line: 2, column: 7, offset })

    expect(parseLineTarget('2:7', lines.length)).toEqual({ line: 1, column: 6 })
    expect(parseLineTarget(':99', lines.length)).toEqual({ line: 2, column: 0 })
    expect(parseLineTarget('0', lines.length)).toBeNull()
    expect(parseLineTarget('abc', lines.length)).toBeNull()
  })
})
