import { layoutGraph, type GraphCommit } from '@opengit/core'
import { describe, expect, it } from 'vitest'
import { wipLane } from '@renderer/components/graph/graphDraw'

const commit = (sha: string, ...parents: string[]): GraphCommit => ({ sha, parents })

describe('wipLane', () => {
  it('uses HEAD’s lane when HEAD is the newest commit', () => {
    const layout = layoutGraph([commit('b', 'a'), commit('a')], {})
    expect(wipLane(layout, 0)).toBe(layout.rows[0].lane)
  })

  it('moves beside newer commits of a branch ahead of HEAD on the same line', () => {
    // feature (f2, f1) is ahead of main (m), which is checked out: the history is one straight lane.
    const layout = layoutGraph([commit('f2', 'f1'), commit('f1', 'm'), commit('m', 'r'), commit('r')], {})
    expect(layout.rows.every((row) => row.lane === 0)).toBe(true)
    expect(wipLane(layout, 2)).toBe(1)
  })

  it('keeps HEAD’s lane when the commits above it are in other lanes', () => {
    // A side branch (s) forked from r, newer than main's tip (m).
    const layout = layoutGraph([commit('s', 'r'), commit('m', 'r'), commit('r')], {})
    const head = layout.rows[1]
    expect(head.lane).not.toBe(layout.rows[0].lane)
    expect(wipLane(layout, 1)).toBe(head.lane)
  })

  it('falls back to the first lane when HEAD is not loaded', () => {
    const layout = layoutGraph([commit('a')], {})
    expect(wipLane(layout, -1)).toBe(0)
  })
})
