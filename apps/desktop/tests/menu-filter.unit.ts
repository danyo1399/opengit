import { describe, expect, it } from 'vitest'
import type { MenuItem } from '../src/renderer/src/state/uiStore'
import { bestMatchIndex, filterMenuItems, firstEnabledIndex, highlightRanges, lastEnabledIndex, matchMenuLabel } from '../src/renderer/src/util/menuFilter'

describe('matchMenuLabel', () => {
  it('scores exact, prefix, word-start, and mid-word substring matches in descending tiers', () => {
    const exact = matchMenuLabel('Pull', 'Pull')!
    const prefix = matchMenuLabel('Pull', 'Pull origin/main')!
    const wordStart = matchMenuLabel('patch', 'Apply patch…')!
    const midWord = matchMenuLabel('stream', 'Unset upstream')!

    expect(exact.score).toBeGreaterThan(prefix.score)
    expect(prefix.score).toBeGreaterThan(wordStart.score)
    expect(wordStart.score).toBeGreaterThan(midWord.score)
  })

  it('prefers word-start occurrences for contiguous substring highlights', () => {
    expect(matchMenuLabel('pat', 'Apply patch…')?.indices).toEqual([6, 7, 8])
    expect(matchMenuLabel('up', 'Unset upstream')?.indices).toEqual([6, 7])
  })

  it('matches multi-token whitespace queries in-order and any-order', () => {
    const inOrder = matchMenuLabel('copy sha', 'Copy commit sha')!
    const anyOrder = matchMenuLabel('sha copy', 'Copy commit sha')!
    const multi = matchMenuLabel('ann tag', 'Create annotated tag here…')!
    const trailingSpace = matchMenuLabel('copy ', 'Copy branch name')!

    expect(inOrder.indices).toEqual([0, 1, 2, 3, 12, 13, 14])
    expect(inOrder.score).toBeGreaterThan(anyOrder.score)
    expect(anyOrder.indices).toEqual([0, 1, 2, 3, 12, 13, 14])
    expect(multi.indices).toEqual([7, 8, 9, 17, 18, 19])
    expect(trailingSpace.indices).toEqual([0, 1, 2, 3])
  })

  it('matches IntelliJ-style word-boundary and camelCase acronyms', () => {
    expect(matchMenuLabel('cbn', 'Copy branch name')?.indices).toEqual([0, 5, 12])
    expect(matchMenuLabel('ccs', 'Copy commit sha')?.indices).toEqual([0, 5, 12])
    expect(matchMenuLabel('cp', 'Cherry-pick commit')?.indices).toEqual([0, 7])
    expect(matchMenuLabel('crbr', 'Create branch here…')?.indices).toEqual([0, 1, 7, 8])
    expect(matchMenuLabel('cc', 'camelCase')?.indices).toEqual([0, 5])
  })

  it('rejects noisy mid-word subsequence false positives', () => {
    expect(matchMenuLabel('ren', 'Create branch here…')).toBeNull()
    expect(matchMenuLabel('pat', 'Push main and start a pull request…')).toBeNull()
    expect(matchMenuLabel('rem', 'Revert commit')).toBeNull()
  })
})

describe('filterMenuItems', () => {
  const sampleMenu: MenuItem[] = [
    { type: 'label', label: 'Sync' },
    { label: 'Pull' },
    { label: 'Push', disabled: true },
    { type: 'separator' },
    { type: 'label', label: 'Branch' },
    { label: 'Create branch here…' },
    { label: 'Rename branch…' },
    { label: 'Delete branch…', disabled: true },
    { type: 'separator' },
    { label: 'Copy branch name' },
    { label: 'Copy commit sha' },
  ]

  it('returns the full list unchanged when query is empty or whitespace', () => {
    const empty = filterMenuItems(sampleMenu, '')
    const spaces = filterMenuItems(sampleMenu, '   ')
    expect(empty.map((e) => e.originalIndex)).toEqual(sampleMenu.map((_, i) => i))
    expect(spaces.map((e) => e.originalIndex)).toEqual(sampleMenu.map((_, i) => i))
  })

  it('preserves menu order, retains disabled matches, and tidies separators and labels', () => {
    const filtered = filterMenuItems(sampleMenu, 'branch')
    expect(filtered.map((e) => e.item.label)).toEqual([
      'Branch',
      'Create branch here…',
      'Rename branch…',
      'Delete branch…',
      undefined, // separator
      'Copy branch name',
    ])
    expect(filtered[4].item.type).toBe('separator')
  })

  it('drops empty section labels and leading/trailing/consecutive separators', () => {
    const pushOnly = filterMenuItems(sampleMenu, 'push')
    expect(pushOnly.map((e) => e.item.label)).toEqual(['Sync', 'Push'])
    expect(pushOnly[1].item.disabled).toBe(true)

    const copyOnly = filterMenuItems(sampleMenu, 'copy')
    expect(copyOnly.map((e) => e.item.label)).toEqual(['Copy branch name', 'Copy commit sha'])
  })
})

describe('bestMatchIndex, firstEnabledIndex, lastEnabledIndex', () => {
  it('selects the highest-scoring enabled item and breaks ties by menu order', () => {
    const items: MenuItem[] = [
      { label: 'Push main and start a pull request…' },
      { label: 'Pull', disabled: true },
      { label: 'Pull' },
      { label: 'Pull later' },
    ]
    const entries = filterMenuItems(items, 'pull')
    expect(bestMatchIndex(entries)).toBe(2)

    const tied = filterMenuItems([{ label: 'Copy branch name' }, { label: 'Copy commit sha' }], 'copy')
    expect(bestMatchIndex(tied)).toBe(0)
  })

  it('returns -1 when no enabled item matches', () => {
    const entries = filterMenuItems([{ label: 'Push', disabled: true }], 'push')
    expect(bestMatchIndex(entries)).toBe(-1)
    expect(firstEnabledIndex(entries)).toBe(-1)
    expect(lastEnabledIndex(entries)).toBe(-1)
  })
})

describe('highlightRanges', () => {
  it('merges contiguous indices into half-open ranges', () => {
    expect(highlightRanges([])).toEqual([])
    expect(highlightRanges([0, 1, 2, 5, 7, 8])).toEqual([
      [0, 3],
      [5, 6],
      [7, 9],
    ])
  })
})
