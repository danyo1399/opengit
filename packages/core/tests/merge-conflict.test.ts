import { describe, expect, it } from 'vitest'
import type { ConflictChoice } from '../src/merge/conflict'
import { countConflicts, parseConflicts, resolveConflicts } from '../src/merge/conflict'

function file(lines: readonly string[], eol = '\n', trailing = true): string {
  return lines.join(eol) + (trailing ? eol : '')
}

const ONE = [
  'const a = 1',
  '<<<<<<< HEAD',
  'const b = 2',
  '=======',
  'const b = 3',
  '>>>>>>> topic',
  'const c = 4',
]

const DIFF3 = [
  '<<<<<<< HEAD',
  'const b = 2',
  '||||||| merged common ancestors',
  'const b = 1',
  '=======',
  'const b = 3',
  '>>>>>>> topic',
]

const THREE = [
  'const a = 1',
  '<<<<<<< HEAD',
  'const b = 2',
  '=======',
  'const b = 3',
  '>>>>>>> topic',
  'const c = 4',
  '<<<<<<< HEAD',
  '||||||| merged common ancestors',
  'const d = 4',
  '=======',
  '>>>>>>> topic',
  'const e = 5',
  '<<<<<<< HEAD',
  '=======',
  'const f = 6',
  '>>>>>>> topic',
  'const g = 7',
]

describe('parseConflicts', () => {
  it('finds nothing in a file without markers', () => {
    const parse = parseConflicts(file(['const a = 1', '', 'const c = 3 // ======= not a marker']))
    expect(parse).toEqual({ lines: ['const a = 1', '', 'const c = 3 // ======= not a marker'], conflicts: [], eol: '\n', endsWithNewline: true })
    expect(countConflicts(file(['a', 'b']))).toBe(0)
  })

  it('finds one conflict with its sides and labels', () => {
    const parse = parseConflicts(file(ONE))
    expect(parse.lines).toEqual(ONE)
    expect(parse.conflicts).toEqual([
      {
        index: 0,
        start: 1,
        end: 5,
        ours: ['const b = 2'],
        base: null,
        theirs: ['const b = 3'],
        oursLabel: 'HEAD',
        baseLabel: '',
        theirsLabel: 'topic',
      },
    ])
    expect(countConflicts(file(ONE))).toBe(1)
  })

  it('reads the base section of a diff3 conflict', () => {
    const [conflict] = parseConflicts(file(DIFF3)).conflicts
    expect(conflict).toMatchObject({
      start: 0,
      end: 6,
      ours: ['const b = 2'],
      base: ['const b = 1'],
      theirs: ['const b = 3'],
      oursLabel: 'HEAD',
      baseLabel: 'merged common ancestors',
      theirsLabel: 'topic',
    })
  })

  it('finds two and three conflicts in one file', () => {
    const two = parseConflicts(file(THREE.slice(0, 12)))
    expect(two.conflicts.map((conflict) => [conflict.index, conflict.start, conflict.end])).toEqual([
      [0, 1, 5],
      [1, 7, 11],
    ])
    expect(two.conflicts[1]).toMatchObject({ ours: [], base: ['const d = 4'], theirs: [] })

    const three = parseConflicts(file(THREE))
    expect(three.conflicts.map((conflict) => [conflict.index, conflict.start, conflict.end])).toEqual([
      [0, 1, 5],
      [1, 7, 11],
      [2, 13, 16],
    ])
    expect(three.conflicts[2]).toMatchObject({ ours: [], base: null, theirs: ['const f = 6'] })
    expect(countConflicts(file(THREE))).toBe(3)
  })

  it('detects CRLF line endings and strips them from the lines', () => {
    const parse = parseConflicts(file(ONE, '\r\n'))
    expect(parse.eol).toBe('\r\n')
    expect(parse.lines).toEqual(ONE)
    expect(parse.conflicts[0]).toMatchObject({ start: 1, end: 5, ours: ['const b = 2'], theirs: ['const b = 3'] })
    expect(resolveConflicts(parse, ['ours'])).toBe(file(['const a = 1', 'const b = 2', 'const c = 4'], '\r\n'))
  })

  it('keeps CRLF when git wrote the markers with bare line feeds', () => {
    for (const content of [
      `const a = 1\r\n<<<<<<< HEAD\nconst b = 2\r\n=======\nconst b = 3\r\n>>>>>>> topic\nconst c = 4\r\n`,
      'const a = 1\r\n<<<<<<< HEAD\n=======\n>>>>>>> topic\n',
      `const a = 1\r\n<<<<<<< HEAD\nconst b = 2\r\n||||||| base\nconst b = 1\r\n=======\nconst b = 3\r\n>>>>>>> topic\n`,
    ]) {
      const parse = parseConflicts(content)
      expect(parse.eol).toBe('\r\n')
      expect(parse.lines.every((line) => !line.includes('\r'))).toBe(true)
    }
    const parse = parseConflicts(`const a = 1\r\n<<<<<<< HEAD\nconst b = 2\r\n=======\nconst b = 3\r\n>>>>>>> topic\nconst c = 4\r\n`)
    expect(parse.lines).toEqual(ONE)
    expect(resolveConflicts(parse, ['theirs'])).toBe(file(['const a = 1', 'const b = 3', 'const c = 4'], '\r\n'))
  })

  it('detects a missing final newline', () => {
    const open = parseConflicts(file(ONE, '\n', false))
    expect(open.endsWithNewline).toBe(false)
    expect(open.conflicts[0]).toMatchObject({ start: 1, end: 5 })
    expect(resolveConflicts(open, ['ours'])).toBe('const a = 1\nconst b = 2\nconst c = 4')

    // The last line is inside the conflict.
    const closed = parseConflicts(file(ONE.slice(0, 6), '\n', false))
    expect(closed.endsWithNewline).toBe(false)
    expect(closed.conflicts[0]).toMatchObject({ start: 1, end: 5, theirsLabel: 'topic' })
    expect(resolveConflicts(closed, ['ours'])).toBe('const a = 1\nconst b = 2')
    expect(resolveConflicts(closed, ['theirs'])).toBe('const a = 1\nconst b = 3')

    // Same block, with the final newline.
    const newline = parseConflicts(file(ONE.slice(0, 6)))
    expect(newline.endsWithNewline).toBe(true)
    expect(resolveConflicts(newline, ['theirs'])).toBe('const a = 1\nconst b = 3\n')
    expect(resolveConflicts(newline, ['base'])).toBe('const a = 1\n')
  })

  it('reads labels with spaces and special characters', () => {
    const content = file(['<<<<<<< HEAD "ours" (a/b) [c] {d}', 'x', '=======', 'y', '>>>>>>> refs/heads/it\'s theirs'])
    const [conflict] = parseConflicts(content).conflicts
    expect(conflict).toMatchObject({ oursLabel: 'HEAD "ours" (a/b) [c] {d}', theirsLabel: "refs/heads/it's theirs" })
  })

  it('accepts empty labels', () => {
    for (const [start, end] of [
      ['<<<<<<<', '>>>>>>>'],
      ['<<<<<<< ', '>>>>>>> '],
    ]) {
      const [conflict] = parseConflicts(file([start, 'x', '=======', 'y', end])).conflicts
      expect(conflict).toMatchObject({ oursLabel: '', theirsLabel: '', ours: ['x'], theirs: ['y'] })
    }
  })

  it('ignores markers that are indented', () => {
    const lookAlike = ['  <<<<<<< HEAD', '    x', '\t=======', '  y', '   >>>>>>> topic']
    const parse = parseConflicts(file(lookAlike))
    expect(parse.conflicts).toEqual([])
    expect(countConflicts(file(lookAlike))).toBe(0)

    // An indented rule inside a block is content, not a separator.
    const [conflict] = parseConflicts(file(['<<<<<<< HEAD', 'Title', '=======', '  x', '>>>>>>> topic'])).conflicts
    expect(conflict).toMatchObject({ end: 4, ours: ['Title'], theirs: ['  x'] })
  })

  it('ignores lines that only start like a marker', () => {
    expect(parseConflicts(file(['<<<<<<<HEAD', 'x', '=======', 'y', '>>>>>>>topic'])).conflicts).toEqual([])
    expect(countConflicts(file(['<<<<<<<HEAD']))).toBe(0)
  })

  it('leaves incomplete blocks alone but still finds the complete ones', () => {
    const unterminated = ['<<<<<<< HEAD', 'x', 'y']
    expect(parseConflicts(file(unterminated)).conflicts).toEqual([])
    expect(countConflicts(file(unterminated))).toBe(1)

    const noSeparator = ['<<<<<<< HEAD', 'x', '>>>>>>> topic']
    expect(parseConflicts(file(noSeparator)).conflicts).toEqual([])

    const before = parseConflicts(file([...noSeparator, ...ONE]))
    expect(before.conflicts.map((conflict) => [conflict.start, conflict.end])).toEqual([[4, 8]])

    const after = parseConflicts(file([...ONE.slice(0, 6), ...noSeparator]))
    expect(after.conflicts.map((conflict) => [conflict.start, conflict.end])).toEqual([[1, 5]])
  })

  it('lets the theirs side contain lines that look like markers', () => {
    const content = file(['<<<<<<< HEAD', 'a', '=======', 'Title', '=======', 'text', '>>>>>>> topic', 'b'])
    const [conflict] = parseConflicts(content).conflicts
    expect(conflict).toMatchObject({ end: 6, ours: ['a'], theirs: ['Title', '=======', 'text'] })
  })
})

describe('resolveConflicts', () => {
  const around = ['const a = 1', 'const z = 9']

  it('replaces a diff3 conflict with every choice', () => {
    const content = file([around[0], ...DIFF3, around[1]])
    const expected: [ConflictChoice, string[]][] = [
      ['ours', ['const b = 2']],
      ['theirs', ['const b = 3']],
      ['base', ['const b = 1']],
      ['both', ['const b = 2', 'const b = 3']],
      ['both-reversed', ['const b = 3', 'const b = 2']],
      [{ lines: ['const b = 1 + 1', ''] }, ['const b = 1 + 1', '']],
      [{ lines: [] }, []],
    ]
    for (const [choice, lines] of expected) {
      expect(resolveConflicts(parseConflicts(content), [choice])).toBe(file([...around.slice(0, 1), ...lines, around[1]]))
    }
  })

  it('resolves a conflict without a base to nothing when base is chosen', () => {
    const content = file([around[0], ...ONE.slice(1, 6), around[1]])
    expect(resolveConflicts(parseConflicts(content), ['base'])).toBe(file(around))
    expect(resolveConflicts(parseConflicts(content), ['both'])).toBe(file([around[0], 'const b = 2', 'const b = 3', around[1]]))
  })

  it('applies one choice per conflict in order', () => {
    const result = resolveConflicts(parseConflicts(file(THREE)), ['theirs', 'base', { lines: ['const f = 6', 'const f2 = 7'] }])
    expect(result).toBe(
      file([
        'const a = 1',
        'const b = 3',
        'const c = 4',
        'const d = 4',
        'const e = 5',
        'const f = 6',
        'const f2 = 7',
        'const g = 7',
      ]),
    )
  })

  it('leaves no markers once every conflict is resolved', () => {
    const choices: ConflictChoice[] = ['ours', 'theirs', 'both-reversed']
    const result = resolveConflicts(parseConflicts(file(THREE)), choices)
    expect(countConflicts(result)).toBe(0)
    expect(result).not.toMatch(/^(<{7}|={7}|>{7})/)
    expect(parseConflicts(result).conflicts).toEqual([])
  })

  it('keeps the blocks that have no choice yet', () => {
    const parse = parseConflicts(file(THREE))
    const result = resolveConflicts(parse, ['ours'])
    expect(result).toBe(file(['const a = 1', 'const b = 2', ...THREE.slice(6)]))
    expect(parseConflicts(result).conflicts.map((conflict) => conflict.index)).toEqual([0, 1])
    expect(resolveConflicts(parse, [])).toBe(file(THREE))
  })

  it('round-trips a file that is not changed, byte for byte', () => {
    const files = [
      '',
      '\n',
      '\n\n',
      'a',
      'a\n',
      'a\r\n',
      'a\r\nb\r\n',
      'a\r\nb',
      file(['', 'a', '', '  b  ', '\tc', 'd\re']),
      file(ONE),
      file(ONE, '\r\n'),
      file(THREE, '\n', false),
      '<<<<<<< HEAD\r\n\r\n=======\r\n>>>>>>> topic\r\n',
    ]
    for (const content of files) {
      expect(resolveConflicts(parseConflicts(content), [])).toBe(content)
    }
  })

  it('normalises mixed line endings to the majority', () => {
    expect(parseConflicts('a\r\nb\nc\r\n').eol).toBe('\r\n')
    expect(parseConflicts('a\nb\r\nc\n').eol).toBe('\n')
    expect(resolveConflicts(parseConflicts('a\r\nb\nc\r\n'), [])).toBe('a\r\nb\r\nc\r\n')
    expect(resolveConflicts(parseConflicts('a\nb\r\nc\n'), [])).toBe('a\nb\nc\n')
    // Git writes bare line feeds for markers unless the file goes through eol conversion.
    const wart = parseConflicts('const a = 1\r\n<<<<<<< HEAD\nx\r\n=======\ny\r\n>>>>>>> topic\n')
    expect(wart.eol).toBe('\r\n')
    expect(resolveConflicts(wart, ['both'])).toBe('const a = 1\r\nx\r\ny\r\n')
  })
})
