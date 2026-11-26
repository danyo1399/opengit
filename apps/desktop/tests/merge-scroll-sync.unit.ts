import { describe, expect, it } from 'vitest'
import type { ConflictBlock } from '@opengit/core'
import { anchorsFor, mapLine } from '../src/renderer/src/components/merge/scrollSync'

const block = (start: number, end: number): ConflictBlock =>
  ({ index: 0, start, end, ours: [], base: null, theirs: [], oursLabel: '', baseLabel: '', theirsLabel: '' }) as ConflictBlock

describe('merge scroll sync', () => {
  // Output: 10 plain lines, a conflict on lines 10–16, then 20 plain lines (37 lines).
  // The side has the same 10 lines, its 2-line section at 10–11, then the same 20 lines (32 lines).
  const anchors = anchorsFor([block(10, 16)], [{ start: 10, end: 12 }], 37, 32)

  it('lines up the conflict with its section in the side', () => {
    expect(mapLine(anchors, 10, 0)).toBe(10)
    expect(mapLine(anchors, 17, 0)).toBe(12)
    expect(mapLine(anchors, 12, 1)).toBe(17)
  })

  it('keeps the lines after the conflict in step', () => {
    expect(mapLine(anchors, 27, 0)).toBe(22)
    expect(mapLine(anchors, 22, 1)).toBe(27)
    expect(mapLine(anchors, 5.5, 0)).toBe(5.5)
  })

  it('maps inside the conflict proportionally', () => {
    expect(mapLine(anchors, 13.5, 0)).toBeCloseTo(11)
  })

  it('clamps past the end', () => {
    expect(mapLine(anchors, 100, 0)).toBe(32)
  })
})
