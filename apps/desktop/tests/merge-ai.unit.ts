import { describe, expect, it } from 'vitest'
import { parseConflicts, type ConflictBlock } from '@opengit/core'
import { attachDiff3Bases, formatBaseContext, formatOperationContext } from '../src/main/mergeAi'

function block(ours: string[], theirs: string[], base: string[] | null = null, index = 0): ConflictBlock {
  return { index, start: 0, end: ours.length + theirs.length + (base === null ? 2 : 3), ours, theirs, base }
}

describe('attachDiff3Bases', () => {
  it('preserves a base the block already carries', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'], ['c'])], [])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('attaches the base on an exact ours+theirs match', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'])], [block(['a'], ['b'], ['c'])])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('picks the closest exact match among duplicates', () => {
    const enriched = attachDiff3Bases(
      [block(['x'], ['x'], null, 0), block(['a'], ['b'], null, 1), block(['x'], ['x'], null, 2)],
      [block(['a'], ['b'], ['far']), block(['a'], ['b'], ['near'])],
    )
    expect(enriched[1]!.resolvedBase).toEqual(['near'])
    expect(enriched[0]!.resolvedBase).toBeNull()
    expect(enriched[2]!.resolvedBase).toBeNull()
  })

  it('never reuses the same diff3 block twice', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b']), block(['a'], ['b'])], [block(['a'], ['b'], ['only'])])
    expect(enriched[0]!.resolvedBase).toEqual(['only'])
    expect(enriched[1]!.resolvedBase).toBeNull()
  })

  it('falls back to a positional one-side match when counts are equal', () => {
    const enriched = attachDiff3Bases([block(['a'], ['new'])], [block(['a'], ['old'], ['c'])])
    expect(enriched[0]!.resolvedBase).toEqual(['c'])
  })

  it('leaves blocks unmatched when nothing corresponds', () => {
    const enriched = attachDiff3Bases([block(['a'], ['b'])], [block(['z'], ['y'], ['c'])])
    expect(enriched[0]!.resolvedBase).toBeNull()
  })

  it('parses diff3 output so real merge-file results attach correctly', () => {
    const diff3 = [
      'head',
      '<<<<<<< ours',
      'ours-line',
      '||||||| base',
      'base-line',
      '=======',
      'theirs-line',
      '>>>>>>> theirs',
      'tail',
    ].join('\n')
    const twoWay = ['head', '<<<<<<< ours', 'ours-line', '=======', 'theirs-line', '>>>>>>> theirs', 'tail'].join('\n')
    const enriched = attachDiff3Bases(parseConflicts(twoWay).conflicts, parseConflicts(diff3).conflicts)
    expect(enriched[0]!.resolvedBase).toEqual(['base-line'])
  })
})

describe('formatOperationContext', () => {
  it('renders labels, commits, and the note for a merge', () => {
    const text = formatOperationContext(
      {
        kind: 'merge',
        oursLabel: 'main',
        theirsLabel: 'feature/x',
        oursCommits: ['abc1234 ours work'],
        theirsCommits: ['def5678 theirs work'],
        note: 'Merge message: Merge branch feature/x',
      },
      true,
    )
    expect(text).toContain('Operation: merge')
    expect(text).toContain('OURS: main')
    expect(text).toContain('  - abc1234 ours work')
    expect(text).toContain('THEIRS: feature/x')
    expect(text).toContain('Note: Merge message: Merge branch feature/x')
  })

  it('notes the missing base stage when there is no base', () => {
    const text = formatOperationContext(
      { kind: 'stash', oursLabel: 'main', theirsLabel: 'stashed changes', oursCommits: [], theirsCommits: [] },
      false,
    )
    expect(text).toContain('No common ancestor (base) exists')
  })

  it('does not add the no-base note when a base exists', () => {
    const text = formatOperationContext(
      { kind: 'merge', oursLabel: 'main', theirsLabel: 'topic', oursCommits: [], theirsCommits: [] },
      true,
    )
    expect(text).not.toContain('No common ancestor')
  })
})

describe('formatBaseContext', () => {
  it('renders per-block sections for matched blocks', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b']), block(['c'], ['d'])], [block(['a'], ['b'], ['x']), block(['c'], ['d'], ['y'])])
    const text = formatBaseContext(blocks, [0, 1], 'whole file')
    expect(text).toContain('--- Common ancestor (BASE) for conflict #0 ---\nx')
    expect(text).toContain('--- Common ancestor (BASE) for conflict #1 ---\ny')
    expect(text).not.toContain('whole file')
  })

  it('marks an empty ancestor explicitly', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'], [])], [])
    const text = formatBaseContext(blocks, [0], null)
    expect(text).toContain('(empty in the common ancestor)')
  })

  it('falls back to the whole-file base when no block matched', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'])], [block(['z'], ['y'], ['c'])])
    const text = formatBaseContext(blocks, [0], 'the whole base')
    expect(text).toBe('Common ancestor (base):\nthe whole base')
  })

  it('notes the absence of a base when there is none', () => {
    const blocks = attachDiff3Bases([block(['a'], ['b'])], [])
    const text = formatBaseContext(blocks, [0], null)
    expect(text).toContain('No common ancestor (base) exists')
  })
})