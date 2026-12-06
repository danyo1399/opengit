import { describe, expect, it } from 'vitest'
import { parseConflicts, type MergeStages } from '@opengit/core'
import {
  isBlockMarker,
  MARK_BASE,
  MARK_BASE_MARKER,
  MARK_END,
  MARK_OURS,
  MARK_PLAIN,
  MARK_RESOLVED,
  MARK_RESOLVED_CURRENT,
  MARK_SEPARATOR,
  MARK_START,
  MARK_STRAY,
  MARK_THEIRS,
  markLines,
} from '../src/renderer/src/components/merge/lineMarks'
import { initialState, mergeReducer, sameStages } from '../src/renderer/src/components/merge/mergeState'
import {
  findMatches,
  matchesByLine,
  nearestMatchIndex,
  offsetForPosition,
  parseLineTarget,
} from '../src/renderer/src/components/merge/outputSearch'
import { locateResolvedRegions } from '../src/renderer/src/components/merge/resolvedRegions'
import { locateBaseSections, locateSections } from '../src/renderer/src/components/merge/sideRanges'
import { buildMergeChatSelection, findRelevantConflictBlock } from '../src/renderer/src/components/merge/mergeChatContext'
import { summarizeConflictDeletions } from '../src/renderer/src/components/merge/conflictDeletions'

describe('sameStages', () => {
  const baseStage: MergeStages = {
    base: 'base\n',
    ours: 'ours\n',
    theirs: 'theirs\n',
    result: '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> topic\n',
    binary: false,
  }

  it('returns false when previous stages are null', () => {
    expect(sameStages(null, baseStage)).toBe(false)
  })

  it('returns true across distinct object instances with identical content', () => {
    expect(sameStages(baseStage, { ...baseStage })).toBe(true)
  })

  it('returns false when any stage field differs', () => {
    expect(sameStages(baseStage, { ...baseStage, base: 'other\n' })).toBe(false)
    expect(sameStages(baseStage, { ...baseStage, ours: 'other\n' })).toBe(false)
    expect(sameStages(baseStage, { ...baseStage, theirs: 'other\n' })).toBe(false)
    expect(sameStages(baseStage, { ...baseStage, result: 'changed\n' })).toBe(false)
    expect(sameStages(baseStage, { ...baseStage, binary: true })).toBe(false)
  })
})

describe('markLines and isBlockMarker', () => {
  it('marks complete conflict blocks and hides only complete block markers', () => {
    const lines = [
      'const top = 0',
      '<<<<<<< HEAD',
      'const x = 1',
      '||||||| base',
      'const x = 0',
      '=======',
      'const x = 2',
      '>>>>>>> topic',
      '<<<<<<< leftover',
      'const bottom = 3',
    ]
    const blocks = parseConflicts(lines.join('\n')).conflicts
    const marks = Array.from(markLines(lines, blocks))

    expect(marks).toEqual([
      MARK_PLAIN,
      MARK_START,
      MARK_OURS,
      MARK_BASE_MARKER,
      MARK_BASE,
      MARK_SEPARATOR,
      MARK_THEIRS,
      MARK_END,
      MARK_STRAY,
      MARK_PLAIN,
    ])

    expect(marks.map((mark) => isBlockMarker(mark))).toEqual([
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      false,
    ])
  })

  it('marks resolved regions without overwriting unresolved blocks or stray markers', () => {
    const lines = ['top', 'resolved a', 'resolved b', '<<<<<<< stray', 'resolved c', 'tail']
    const marks = Array.from(markLines(lines, [], [{ slot: 0, start: 1, end: 3 }, { slot: 1, start: 3, end: 5 }], 0))
    expect(marks).toEqual([MARK_PLAIN, MARK_RESOLVED_CURRENT, MARK_RESOLVED_CURRENT, MARK_STRAY, MARK_RESOLVED, MARK_PLAIN])
    expect(marks.map((mark) => isBlockMarker(mark))).toEqual([false, false, false, false, false, false])
  })
})

describe('locateResolvedRegions', () => {
  const twoConflicts = [
    'line 0',
    'line 1',
    '<<<<<<< HEAD',
    'ours 1',
    '=======',
    'theirs 1',
    '>>>>>>> feature',
    'middle 1',
    'middle 2',
    '<<<<<<< HEAD',
    'ours 2',
    '=======',
    'theirs 2',
    '>>>>>>> feature',
    'end',
    '',
  ].join('\n')

  it('returns empty when no conflicts are resolved yet', () => {
    const original = parseConflicts(twoConflicts)
    expect(locateResolvedRegions(original, twoConflicts, original.conflicts, [0, 1])).toEqual([])
  })

  it('locates a single resolved conflict while keeping the remaining conflict anchored', () => {
    const original = parseConflicts(twoConflicts)
    const state = mergeReducer(initialState(twoConflicts), { type: 'resolve', block: 0, choice: 'both' })
    const regions = locateResolvedRegions(original, state.history[state.index]!.text, state.blocks, state.blockSlots)
    expect(regions).toEqual([{ slot: 0, start: 2, end: 4 }])
  })

  it('locates empty (base/removed) resolutions with start === end', () => {
    const original = parseConflicts(twoConflicts)
    const state = mergeReducer(initialState(twoConflicts), { type: 'resolve', block: 0, choice: 'base' })
    const regions = locateResolvedRegions(original, state.history[state.index]!.text, state.blocks, state.blockSlots)
    expect(regions).toEqual([{ slot: 0, start: 2, end: 2 }])
  })

  it('locates all resolved regions after AI blended resolution and ignores trailing newline', () => {
    const original = parseConflicts(twoConflicts)
    const aiText = [
      'line 0',
      'line 1',
      'blended 1a',
      'blended 1b',
      'middle 1',
      'middle 2',
      'theirs 2',
      'end',
      '',
    ].join('\n')
    expect(locateResolvedRegions(original, aiText, [], [])).toEqual([
      { slot: 0, start: 2, end: 4 },
      { slot: 1, start: 6, end: 7 },
    ])
  })

  it('handles edits to unrelated context lines and clearing the entire file', () => {
    const original = parseConflicts(twoConflicts)
    const withExtraHeader = ['extra header', 'line 0', 'line 1', 'ours 1', 'middle 1', 'middle 2', 'theirs 2', 'end', ''].join('\n')
    expect(locateResolvedRegions(original, withExtraHeader, [], [])).toEqual([
      { slot: 0, start: 3, end: 4 },
      { slot: 1, start: 6, end: 7 },
    ])
    expect(locateResolvedRegions(original, '', [], [])).toEqual([
      { slot: 0, start: 0, end: 0 },
      { slot: 1, start: 0, end: 0 },
    ])
  })
})

describe('mergeReducer review navigation and AI proposals', () => {
  const twoConflicts = [
    'top',
    '<<<<<<< HEAD',
    'a1',
    '=======',
    'b1',
    '>>>>>>> topic',
    'mid',
    '<<<<<<< HEAD',
    'a2',
    '=======',
    'b2',
    '>>>>>>> topic',
    'bot',
    '',
  ].join('\n')

  it('records resolution origins, allows stepping through resolved conflicts, and supports undoable AI proposals', () => {
    let state = initialState(twoConflicts)
    state = mergeReducer(state, { type: 'resolve', block: 0, choice: 'ours' })
    expect(state.history[state.index]!.origins).toEqual(['ours', null])

    const proposedText = ['top', 'ai 1', 'mid', 'ai 2', 'bot', ''].join('\n')
    state = mergeReducer(state, { type: 'propose', text: proposedText })
    expect(state.history[state.index]!.resolved).toEqual([true, true])
    expect(state.history[state.index]!.origins).toEqual(['ai', 'ai'])
    expect(state.current).toBe(0)

    state = mergeReducer(state, { type: 'step', delta: 1 })
    expect(state.current).toBe(1)
    state = mergeReducer(state, { type: 'step', delta: 1 })
    expect(state.current).toBe(0)
    state = mergeReducer(state, { type: 'show', slot: 1 })
    expect(state.current).toBe(1)

    state = mergeReducer(state, { type: 'undo' })
    expect(state.history[state.index]!.resolved).toEqual([true, false])
    expect(state.history[state.index]!.origins).toEqual(['ours', null])

    state = mergeReducer(state, { type: 'redo' })
    expect(state.history[state.index]!.origins).toEqual(['ai', 'ai'])
  })
})

describe('outputSearch', () => {
  it('finds matches across lines, honors case/whole-word options, and skips hidden block markers', () => {
    const lines = [
      'const value = Value + valueOne',
      '<<<<<<< main',
      'const mainVal = 1',
      '=======',
      'const mainVal = 2',
      '>>>>>>> feature',
      '<<<<<<< strayMain',
    ]
    const blocks = parseConflicts(lines.join('\n')).conflicts
    const marks = markLines(lines, blocks)

    const allValue = findMatches(lines, 'value', {}, marks)
    expect(allValue.map((m) => [m.line, m.start, m.end, m.offset])).toEqual([
      [0, 6, 11, 6],
      [0, 14, 19, 14],
      [0, 22, 27, 22],
    ])

    const sensitiveWhole = findMatches(lines, 'Value', { caseSensitive: true, wholeWord: true }, marks)
    expect(sensitiveWhole.map((m) => [m.line, m.start])).toEqual([[0, 14]])

    // Hidden block markers (`<<<<<<< main`) are skipped, while visible stray markers (`<<<<<<< strayMain`) are searched.
    const mainMatches = findMatches(lines, 'main', {}, marks)
    expect(mainMatches.map((m) => m.line)).toEqual([2, 4, 6])

    const grouped = matchesByLine(allValue, 1)
    expect(grouped.get(0)).toEqual([
      { start: 6, end: 11, active: false },
      { start: 14, end: 19, active: true },
      { start: 22, end: 27, active: false },
    ])

    expect(nearestMatchIndex(allValue, 0)).toBe(0)
    expect(nearestMatchIndex(allValue, 10)).toBe(1)
    expect(nearestMatchIndex(allValue, 999)).toBe(0)
    expect(nearestMatchIndex([], 0)).toBe(-1)
  })

  it('parses line and column targets and converts them to text offsets', () => {
    expect(parseLineTarget('42', 100)).toEqual({ line: 41, column: 0 })
    expect(parseLineTarget(':10:5', 100)).toEqual({ line: 9, column: 4 })
    expect(parseLineTarget('999', 12)).toEqual({ line: 11, column: 0 })
    expect(parseLineTarget('0', 10)).toBeNull()
    expect(parseLineTarget('abc', 10)).toBeNull()

    const lines = ['first', 'second line', 'third']
    expect(offsetForPosition(lines, 0, 0)).toBe(0)
    expect(offsetForPosition(lines, 1, 7)).toBe(13)
    expect(offsetForPosition(lines, 10, 99)).toBe(23)
  })
})

describe('locateBaseSections', () => {
  it('finds base ranges even when conflict markers lack diff3 base sections', () => {
    const baseLines = ['top', 'old one', 'old two', 'mid', 'old three', 'bot']
    const resultLines = [
      'top',
      '<<<<<<< ours',
      'ours one',
      '=======',
      'theirs one',
      '>>>>>>> theirs',
      'mid',
      '<<<<<<< ours',
      'ours three',
      '=======',
      'theirs three',
      '>>>>>>> theirs',
      'bot',
    ]
    const blocks = parseConflicts(resultLines.join('\n')).conflicts
    expect(locateBaseSections(baseLines, resultLines, blocks)).toEqual([
      { start: 1, end: 3 },
      { start: 4, end: 5 },
    ])
  })
})

describe('mergeReducer checkbox picking and structured AI hunks', () => {
  const twoConflicts = [
    'top',
    '<<<<<<< HEAD',
    'ours 1a',
    'ours 1b',
    '=======',
    'theirs 1a',
    '>>>>>>> topic',
    'mid',
    '<<<<<<< HEAD',
    'ours 2',
    '=======',
    'theirs 2',
    '>>>>>>> topic',
    'bot',
    '',
  ].join('\n')

  it('toggles lines in exact click order, restores the block when last pick is unchecked, and supports undo/redo', () => {
    let state = initialState(twoConflicts)
    // Pick theirs first, then ours second: order is preserved.
    state = mergeReducer(state, { type: 'toggle-pick', slot: 0, side: 'theirs', index: 0, text: 'theirs 1a' })
    expect(state.history[state.index]!.resolved).toEqual([true, false])
    expect(state.history[state.index]!.origins).toEqual(['picked', null])
    expect(state.current).toBe(0)
    expect(state.history[state.index]!.text).toContain('top\ntheirs 1a\nmid\n')

    state = mergeReducer(state, { type: 'toggle-pick', slot: 0, side: 'ours', index: 1, text: 'ours 1b' })
    expect(state.history[state.index]!.text).toContain('top\ntheirs 1a\nours 1b\nmid\n')
    expect(state.history[state.index]!.picks[0]).toHaveLength(2)

    // Undo/redo on a picked conflict keeps focus on that conflict instead of jumping away.
    state = mergeReducer(state, { type: 'undo' })
    expect(state.current).toBe(0)
    expect(state.history[state.index]!.picks[0]).toHaveLength(1)
    state = mergeReducer(state, { type: 'redo' })
    expect(state.current).toBe(0)
    expect(state.history[state.index]!.picks[0]).toHaveLength(2)

    // Unchecking theirs leaves ours 1b.
    state = mergeReducer(state, { type: 'toggle-pick', slot: 0, side: 'theirs', index: 0, text: 'theirs 1a' })
    expect(state.history[state.index]!.text).toContain('top\nours 1b\nmid\n')

    // Unchecking the last line restores the original conflict block.
    state = mergeReducer(state, { type: 'toggle-pick', slot: 0, side: 'ours', index: 1, text: 'ours 1b' })
    expect(state.history[state.index]!.resolved).toEqual([false, false])
    expect(state.history[state.index]!.text).toBe(twoConflicts)

    // Undo brings back the 1-line picked resolution.
    state = mergeReducer(state, { type: 'undo' })
    expect(state.current).toBe(0)
    expect(state.history[state.index]!.resolved).toEqual([true, false])
    expect(state.history[state.index]!.origins).toEqual(['picked', null])
  })

  it('applies selected AI hunks in one undoable step without overwriting prior manual resolutions', () => {
    let state = initialState(twoConflicts)
    state = mergeReducer(state, { type: 'resolve', block: 0, choice: 'ours' })
    state = mergeReducer(state, {
      type: 'apply-ai-hunks',
      hunks: [{ slot: 1, lines: ['ours 2', 'theirs 2'] }],
    })
    expect(state.history[state.index]!.resolved).toEqual([true, true])
    expect(state.history[state.index]!.origins).toEqual(['ours', 'ai'])
    expect(state.history[state.index]!.text).toContain('ours 1a\nours 1b\nmid\nours 2\ntheirs 2\nbot\n')

    state = mergeReducer(state, { type: 'undo' })
    expect(state.history[state.index]!.origins).toEqual(['ours', null])
  })

  it('resolves all remaining open conflicts in one undoable step with resolve-all while preserving prior resolutions', () => {
    let state = initialState(twoConflicts)
    state = mergeReducer(state, { type: 'resolve', block: 0, choice: 'theirs' })
    state = mergeReducer(state, { type: 'resolve-all', choice: 'ours' })
    expect(state.history[state.index]!.resolved).toEqual([true, true])
    expect(state.history[state.index]!.origins).toEqual(['theirs', 'ours'])
    expect(state.history[state.index]!.text).toContain('top\ntheirs 1a\nmid\nours 2\nbot\n')

    state = mergeReducer(state, { type: 'undo' })
    expect(state.history[state.index]!.origins).toEqual(['theirs', null])
  })

  it('compares isImage and stageShas in sameStages', () => {
    const img: MergeStages = {
      base: 'b',
      ours: 'o',
      theirs: 't',
      result: '',
      binary: true,
      isImage: true,
      stageShas: { base: '111', ours: '222', theirs: '333' },
    }
    expect(sameStages(img, { ...img, stageShas: { base: '111', ours: '222', theirs: '333' } })).toBe(true)
    expect(sameStages(img, { ...img, isImage: false })).toBe(false)
    expect(sameStages(img, { ...img, stageShas: { base: '111', ours: '999', theirs: '333' } })).toBe(false)
  })
})

describe('mergeChatContext', () => {
  it('extracts surrounding pane lines and matching conflict block for ours, theirs, base, and output', () => {
    const resultLines = [
      'const header = 1',
      '<<<<<<< HEAD',
      'const value = "ours"',
      '||||||| base',
      'const value = "base"',
      '=======',
      'const value = "theirs"',
      '>>>>>>> feat/branch',
      'const footer = 2',
    ]
    const parsed = parseConflicts(resultLines.join('\n'))
    const oursLines = ['const header = 1', 'const value = "ours"', 'const footer = 2']
    const theirsLines = ['const header = 1', 'const value = "theirs"', 'const footer = 2']
    const baseLines = ['const header = 1', 'const value = "base"', 'const footer = 2']
    const oursRanges = locateSections(oursLines, resultLines, parsed.conflicts, (b) => b.ours)
    const theirsRanges = locateSections(theirsLines, resultLines, parsed.conflicts, (b) => b.theirs)
    const baseRanges = locateBaseSections(baseLines, resultLines, parsed.conflicts)

    const theirsConflict = findRelevantConflictBlock({
      pane: 'theirs',
      startLine: 2,
      endLine: 2,
      blocks: parsed.conflicts,
      oursRanges,
      theirsRanges,
      baseRanges,
    })
    expect(theirsConflict).toBeDefined()

    const theirsSelection = buildMergeChatSelection({
      pane: 'theirs',
      label: 'feat/branch',
      lines: theirsLines,
      startLine: 2,
      endLine: 2,
      selectedText: 'value = "theirs"',
      conflictBlock: theirsConflict,
      labels: { ours: 'main', theirs: 'feat/branch' },
    })
    expect(theirsSelection.pane).toBe('theirs')
    expect(theirsSelection.selectedText).toBe('value = "theirs"')
    expect(theirsSelection.surroundingDiff).toContain('theirs (feat/branch) lines 1-3:')
    expect(theirsSelection.surroundingDiff).toContain('> 2 | const value = "theirs"')
    expect(theirsSelection.surroundingDiff).toContain('Conflict comparison:')
    expect(theirsSelection.surroundingDiff).toContain('Ours (main):\nconst value = "ours"')
    expect(theirsSelection.surroundingDiff).toContain('Base:\nconst value = "base"')
    expect(theirsSelection.surroundingDiff).toContain('Theirs (feat/branch):\nconst value = "theirs"')

    const outputConflict = findRelevantConflictBlock({
      pane: 'output',
      startLine: 3,
      endLine: 7,
      blocks: parsed.conflicts,
    })
    expect(outputConflict).toBe(parsed.conflicts[0])

    const baseSelection = buildMergeChatSelection({
      pane: 'base',
      label: 'common ancestor',
      lines: baseLines,
      startLine: 1,
      endLine: 3,
      selectedText: '',
    })
    expect(baseSelection.selectedText).toBe(baseLines.join('\n'))
    expect(baseSelection.surroundingDiff).toContain('base (common ancestor) lines 1-3:')
  })
})

describe('summarizeConflictDeletions', () => {
  it('identifies empty-side deletions from diff3 base and external base slices', () => {
    const diff3 = parseConflicts([
      '<<<<<<< ours',
      'onClick={onClick}',
      'onContextMenu={onContextMenu}',
      '||||||| base',
      'onClick={onClick}',
      '=======',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(diff3.conflicts[0]!, null)).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: true, deletedLines: ['onClick={onClick}'] },
    })

    const twoWay = parseConflicts([
      '<<<<<<< ours',
      'onClick={onClick}',
      'onContextMenu={onContextMenu}',
      '=======',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(twoWay.conflicts[0]!, ['onClick={onClick}'])).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: true, deletedLines: ['onClick={onClick}'] },
    })
  })

  it('handles empty ours, pure additions, mutual modifications, partial deletions, and null base', () => {
    const emptyOurs = parseConflicts([
      '<<<<<<< ours',
      '=======',
      'theirs kept',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(emptyOurs.conflicts[0]!, ['base line'])).toEqual({
      ours: { empty: true, deletedLines: ['base line'] },
      theirs: { empty: false, deletedLines: [] },
    })

    const pureAddition = parseConflicts([
      '<<<<<<< ours',
      'added line',
      '=======',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(pureAddition.conflicts[0]!, [])).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: true, deletedLines: [] },
    })

    const bothModified = parseConflicts([
      '<<<<<<< ours',
      'ours val',
      '=======',
      'theirs val',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(bothModified.conflicts[0]!, ['base val'])).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: false, deletedLines: [] },
    })

    const partialDeletion = parseConflicts([
      '<<<<<<< ours',
      'line A',
      'line B',
      'line C',
      '=======',
      'line B',
      '>>>>>>> theirs',
    ].join('\n'))
    expect(summarizeConflictDeletions(partialDeletion.conflicts[0]!, ['line A', 'line B'])).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: false, deletedLines: ['line A'] },
    })

    expect(summarizeConflictDeletions(bothModified.conflicts[0]!, null)).toEqual({
      ours: { empty: false, deletedLines: [] },
      theirs: { empty: false, deletedLines: [] },
    })
  })
})
