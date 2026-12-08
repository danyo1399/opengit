import { layoutGraph, type GraphCommit } from '@opengit/core'
import { describe, expect, it } from 'vitest'
import { laneAreaWidth, laneCenter, nodeRadius, planGraphRows, wipLane } from '@renderer/components/graph/graphDraw'
import { pathKey } from '@renderer/util/paths'
import { COMPACT_GRAPH_LAYOUT, DEFAULT_GRAPH_LAYOUT, DEFAULT_SETTINGS, mergeSettings, visibleGraphColumnCount } from '../src/shared/settings'
import type { CheckoutSummary } from '../src/shared/types'
import { selectWorktreeWip } from '../src/shared/worktreeStatus'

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

describe('planGraphRows', () => {
  it('places multiple worktree WIP rows directly above their shared older commit in distinct free lanes', () => {
    // Linear history c3 -> c2 -> c1 -> c0: c1 has an active line entering lane 0 from c2.
    const layout = layoutGraph([commit('c3', 'c2'), commit('c2', 'c1'), commit('c1', 'c0'), commit('c0')], {})
    const plan = planGraphRows(layout, null, [
      { id: 'wt-a', color: 2, baseRow: 2 },
      { id: 'wt-b', color: 4, baseRow: 2 },
    ])

    // Rows: c3, c2, wt-a, wt-b, c1, c0.
    expect(plan.rows.map((row) => (row.kind === 'worktree' ? row.worktree.id : row.kind === 'commit' ? layout.rows[row.commitIndex].sha : 'wip'))).toEqual([
      'c3',
      'c2',
      'wt-a',
      'wt-b',
      'c1',
      'c0',
    ])
    expect(plan.commitDisplayRow).toEqual([0, 1, 4, 5])

    const wtA = plan.rows[2]
    const wtB = plan.rows[3]
    const c1 = plan.rows[4]
    expect(wtA.kind === 'worktree' && wtA.lane).toBe(1)
    expect(wtA.kind === 'worktree' && wtA.passThrough).toEqual([])
    expect(wtB.kind === 'worktree' && wtB.lane).toBe(2)
    expect(wtB.kind === 'worktree' && wtB.passThrough).toEqual([{ lane: 1, color: 2 }])
    expect(c1.kind === 'commit' && c1.incomingWorktrees).toEqual([
      { lane: 1, color: 2 },
      { lane: 2, color: 4 },
    ])
    expect(plan.laneCount).toBe(3)
  })

  it('uses the commit’s own lane when no branch line enters it from above', () => {
    // Side branch `s` sits on its own tip lane with nothing above it in that lane.
    const layout = layoutGraph([commit('m', 'r'), commit('s', 'r'), commit('r')], {})
    const tipLane = layout.rows[1].lane
    const plan = planGraphRows(layout, null, [{ id: 'wt-s', color: 3, baseRow: 1 }])
    const wt = plan.rows[1]
    expect(wt.kind).toBe('worktree')
    expect(wt.kind === 'worktree' && wt.lane).toBe(tipLane)
  })

  it('avoids colliding with the current checkout’s WIP line passing down to an older HEAD', () => {
    const layout = layoutGraph([commit('c2', 'c1'), commit('c1', 'c0'), commit('c0')], {})
    // Main WIP sits at row 0 in lane 1 running down to c1 (index 1).
    const plan = planGraphRows(layout, { lane: 1, color: 0, headRow: 1 }, [{ id: 'wt-c1', color: 5, baseRow: 1 }])
    const wt = plan.rows[2]
    expect(wt.kind).toBe('worktree')
    // Lane 0 has the commit line from c2 -> c1 and lane 1 has main's WIP line, so wt-c1 takes lane 2.
    expect(wt.kind === 'worktree' && wt.lane).toBe(2)
  })

  it('places unattached worktrees at the top when their base commit is not loaded', () => {
    const layout = layoutGraph([commit('c1', 'c0'), commit('c0')], {})
    const plan = planGraphRows(layout, { lane: 0, color: 0, headRow: 0 }, [{ id: 'wt-old', color: 6, baseRow: -1 }])
    expect(plan.rows[0].kind).toBe('worktree')
    expect(plan.rows[1].kind).toBe('wip')
    expect(plan.wipDisplayRow).toBe(1)
    expect(plan.commitDisplayRow).toEqual([2, 3])
  })
})

describe('compact graph geometry and settings', () => {
  it('uses narrower lanes and dot radii in compact mode while keeping lane 0 left-aligned', () => {
    expect(laneAreaWidth(4, false)).toBe(6 + 4 * 24)
    expect(laneAreaWidth(4, true)).toBe(6 + 4 * 14)
    expect(laneAreaWidth(4, true)).toBeLessThan(laneAreaWidth(4, false))

    // Both normal (18 - 10 = 8) and compact (13 - 5 = 8) align lane 0's left edge with the Graph heading.
    expect(laneCenter(0, false) - nodeRadius(1, false)).toBe(8)
    expect(laneCenter(0, true) - nodeRadius(1, true)).toBe(8)
    expect(laneCenter(2, true) - laneCenter(1, true)).toBe(14)

    expect(nodeRadius(1, false)).toBe(10)
    expect(nodeRadius(2, false)).toBe(5)
    expect(nodeRadius(1, true)).toBe(5)
    expect(nodeRadius(2, true)).toBe(5)
  })

  it('defaults compactGraph to false and merges patches cleanly', () => {
    expect(DEFAULT_SETTINGS.graph.compactGraph).toBe(false)
    const updated = mergeSettings(DEFAULT_SETTINGS, { graph: { compactGraph: true } })
    expect(updated.graph.compactGraph).toBe(true)
    expect(updated.graph.showDate).toBe(DEFAULT_SETTINGS.graph.showDate)
  })

  it('provides default and compact column presets and counts visible columns', () => {
    expect(DEFAULT_GRAPH_LAYOUT).toEqual({
      showRefs: true,
      showGraph: true,
      showMessage: true,
      showAuthor: false,
      showDate: true,
      showSha: false,
      compactGraph: false,
    })
    expect(COMPACT_GRAPH_LAYOUT).toEqual({
      showRefs: true,
      showGraph: true,
      showMessage: true,
      showAuthor: false,
      showDate: false,
      showSha: false,
      compactGraph: true,
    })
    expect(visibleGraphColumnCount(DEFAULT_GRAPH_LAYOUT)).toBe(4)
    expect(visibleGraphColumnCount(COMPACT_GRAPH_LAYOUT)).toBe(3)
    expect(
      visibleGraphColumnCount({
        showRefs: false,
        showGraph: false,
        showMessage: true,
        showAuthor: false,
        showDate: false,
        showSha: false,
      }),
    ).toBe(1)
    expect(
      visibleGraphColumnCount({
        showRefs: false,
        showGraph: false,
        showMessage: false,
        showAuthor: false,
        showDate: false,
        showSha: false,
      }),
    ).toBe(0)
  })
})

const makeCheckout = (overrides: Partial<CheckoutSummary> & { path: string; name: string }): CheckoutSummary => ({
  sha: 'abc1234',
  isMain: false,
  locked: false,
  missing: false,
  changed: 0,
  trackedChanged: 0,
  untrackedChanged: 0,
  ignoredUntrackedCount: 0,
  unpushed: 0,
  mergedIntoDefault: false,
  hasMergedCommits: false,
  ahead: 0,
  behind: 0,
  ...overrides,
})

describe('selectWorktreeWip', () => {
  it('excludes clean linked worktrees even when an active, waiting, or done agent session exists', () => {
    const repoPath = '/repo'
    const cleanWorking = makeCheckout({ path: '/repo.worktrees/clean-working', name: 'clean-working', branch: 'feat/a', changed: 0 })
    const cleanWaiting = makeCheckout({ path: '/repo.worktrees/clean-waiting', name: 'clean-waiting', branch: 'feat/b', changed: 0 })
    const cleanDone = makeCheckout({ path: '/repo.worktrees/clean-done', name: 'clean-done', branch: 'feat/c', changed: 0 })
    const sessions = new Map([
      [pathKey(cleanWorking.path), { status: 'On a task', waiting: false }],
      [pathKey(cleanWaiting.path), { status: 'Needs your input', waiting: true }],
      [pathKey(cleanDone.path), { status: 'Done', waiting: false }],
    ])

    expect(selectWorktreeWip([cleanWorking, cleanWaiting, cleanDone], repoPath, sessions, pathKey)).toEqual([])
  })

  it('includes dirty linked worktrees with or without an agent session and preserves attached session metadata', () => {
    const repoPath = '/repo'
    const dirtyNoSession = makeCheckout({ path: '/repo.worktrees/dirty-only', name: 'dirty-only', branch: 'feat/dirty', changed: 2 })
    const dirtyWithSession = makeCheckout({ path: '/repo.worktrees/dirty-agent', name: 'dirty-agent', branch: 'feat/agent', changed: 1 })
    const session = { status: 'Edit app.ts', waiting: false }
    const sessions = new Map([[pathKey(dirtyWithSession.path), session]])

    expect(selectWorktreeWip([dirtyNoSession, dirtyWithSession], repoPath, sessions, pathKey)).toEqual([
      { checkout: dirtyNoSession, session: undefined },
      { checkout: dirtyWithSession, session },
    ])
  })

  it('excludes the current repository checkout and missing checkouts even when dirty', () => {
    const current = makeCheckout({ path: '/repo/', name: 'repo', branch: 'main', isMain: true, changed: 3 })
    const missing = makeCheckout({ path: '/repo.worktrees/gone', name: 'gone', branch: 'feat/gone', missing: true, changed: 4 })
    const linked = makeCheckout({ path: '/repo.worktrees/active', name: 'active', branch: 'feat/active', changed: 1 })

    expect(selectWorktreeWip([current, missing, linked], '/repo', new Map(), pathKey)).toEqual([
      { checkout: linked, session: undefined },
    ])
  })
})
