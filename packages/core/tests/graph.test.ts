import { describe, expect, it } from 'vitest'
import {
  BRANCH_PALETTE,
  BRANCH_PALETTE_DARK,
  assignBranchColors,
  colorIndexFor,
  layoutGraph,
  type GraphCommit,
  type GraphLayout,
} from '../src/graph/layout'

const c = (sha: string, ...parents: string[]): GraphCommit => ({ sha, parents })
const noColors: Record<string, number> = {}

/**
 * main: B <- A <- M, with the feature branch B <- F1 <- F2 merged into M.
 * Display order is newest first; the feature commits are newer than A.
 */
const fork = [c('M', 'A', 'F2'), c('F2', 'F1'), c('F1', 'B'), c('A', 'B'), c('B')]
const forkColors = { M: 0, A: 0, B: 0, F2: 1, F1: 1 }

/** The colour a node is drawn in: that of its first edge, or of its now empty lane for a root. */
function nodeColor(layout: GraphLayout, index: number): number {
  const row = layout.rows[index]
  return row.outgoing[0]?.color ?? layout.boundaries[index + 1][row.lane].color
}

function expectWellFormed(commits: readonly GraphCommit[], layout: GraphLayout, colorByLane = true): void {
  const { rows, boundaries, laneCount } = layout
  const problems: string[] = []
  const check = (ok: boolean, what: string) => {
    if (!ok) problems.push(what)
  }

  check(JSON.stringify(rows.map((row) => row.sha)) === JSON.stringify(commits.map((commit) => commit.sha)), 'rows follow the input order')
  check(boundaries.length === rows.length + 1, 'one boundary more than rows')
  check(laneCount === Math.max(...boundaries.map((boundary) => boundary.length)), 'laneCount is the widest boundary')

  boundaries.forEach((boundary, i) => {
    const row = rows[i - 1]
    if (i === 0) check(boundaries[0].length === 0, 'no lanes above the first row')
    boundary.forEach((lane, index) => {
      check(index < laneCount, `boundary ${i} fits in laneCount`)
      if (lane.sha === null) return
      check(BRANCH_PALETTE[lane.color] !== undefined, `boundary ${i} lane ${index} has a palette colour`)
      if (colorByLane) check(lane.color === index % BRANCH_PALETTE.length, `boundary ${i} lane ${index} takes its lane colour`)
      // A line below a row either passed through it or was started by one of its edges.
      const passed = i > 0 && boundaries[i - 1][index]?.sha === lane.sha
      const started = row?.outgoing.some((edge) => edge.to === index) === true
      check(passed || started, `boundary ${i} lane ${index} (${lane.sha}) came from somewhere`)
    })
  })

  rows.forEach((row, i) => {
    const above = boundaries[i]
    const below = boundaries[i + 1]
    check(row.lane >= 0 && row.lane < laneCount, `${row.sha}: node lane is in range`)
    for (const lane of row.incoming) check(lane < laneCount, `${row.sha}: incoming lane is in range`)
    const carrying = above.filter((lane) => lane.sha === row.sha)
    if (carrying.length > 0) {
      // Lines reach the node: it sits in the first lane that leads to it, the rest are incoming.
      check(above[row.lane]?.sha === row.sha, `${row.sha}: its lane leads to it`)
      for (const lane of row.incoming) check(above[lane]?.sha === row.sha, `${row.sha}: incoming lanes lead to it`)
      check(carrying.length === row.incoming.length + 1, `${row.sha}: every lane leading to it is known`)
      check(row.incoming.every((lane) => lane > row.lane), `${row.sha}: the node sits in the first lane that leads to it`)
    } else {
      // A tip: nothing above points at it, so it takes a lane that is free.
      check(row.incoming.length === 0, `${row.sha}: a tip has no incoming lanes`)
      check(above[row.lane] === undefined || above[row.lane].sha === null, `${row.sha}: a tip takes a free lane`)
    }
    check(below[row.lane]?.sha !== row.sha, `${row.sha}: its lanes are freed below`)

    check(JSON.stringify(row.outgoing.map((edge) => edge.parent)) === JSON.stringify(commits[i].parents), `${row.sha}: one edge per parent, in order`)
    check(row.outgoing.every((edge) => edge.from === row.lane), `${row.sha}: edges leave the node's lane`)
    if (row.outgoing.length > 0) check(row.outgoing[0].to === row.lane, `${row.sha}: the first parent carries on down the node's lane`)
    for (const edge of row.outgoing) {
      if (colorByLane) check(edge.color === edge.to % BRANCH_PALETTE.length, `${row.sha}: edge to ${edge.parent} takes lane ${edge.to}'s colour`)
      check(JSON.stringify(below[edge.to]) === JSON.stringify({ sha: edge.parent, color: edge.color, tip: edge.tip }), `${row.sha}: edge to ${edge.parent} lands in boundary ${i + 1}`)
    }
    above.forEach((lane, index) => {
      if (lane.sha === null) return
      // A line above a row either passes through it or ends at its node.
      check(below[index]?.sha === lane.sha || lane.sha === row.sha, `${row.sha}: lane ${index} (${lane.sha}) continues or arrives`)
      if (lane.sha !== row.sha) {
        check(below[index]?.color === lane.color, `${row.sha}: lane ${index} keeps its colour`)
        check(below[index]?.tip === lane.tip, `${row.sha}: lane ${index} keeps its tip shade`)
      }
    })
  })
  expect(problems).toEqual([])
}

/** A random DAG whose index order has every child before its parents. */
function randomHistory(size: number, seed: number): GraphCommit[] {
  let state = (seed * 0x9e3779b1) >>> 0
  const next = (bound: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % bound
  }
  return Array.from({ length: size }, (_, i) => {
    const roll = next(10)
    const wanted = roll < 1 ? 0 : roll < 7 ? 1 : roll < 9 ? 2 : 3
    const parents = new Set<string>()
    for (let tries = 0; tries < wanted * 3 && parents.size < Math.min(wanted, size - i - 1); tries++) {
      if (size - i - 1 > 0) parents.add(`c${i + 1 + next(size - i - 1)}`)
    }
    return c(`c${i}`, ...parents)
  })
}

describe('layoutGraph', () => {
  it('keeps a linear history in one lane', () => {
    const layout = layoutGraph([c('c', 'b'), c('b', 'a'), c('a')], noColors)
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 0, 0])
    expect(layout.rows.map((row) => row.incoming)).toEqual([[], [], []])
    expect(layout.rows.map((row) => row.outgoing)).toEqual([
      [{ from: 0, to: 0, color: 0, tip: true, parent: 'b' }],
      [{ from: 0, to: 0, color: 0, tip: true, parent: 'a' }],
      [],
    ])
    expect(layout.rows.map((row) => row.tip)).toEqual([true, false, false])
    expect(layout.laneCount).toBe(1)
    expectWellFormed([c('c', 'b'), c('b', 'a'), c('a')], layout)
  })

  it('gives a merged feature branch lane 1 while main keeps lane 0', () => {
    const layout = layoutGraph(fork, forkColors)
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 1, 1, 0, 0])
    expect(layout.laneCount).toBe(2)
    const [merge, tip] = layout.rows
    expect(merge.outgoing).toEqual([
      { from: 0, to: 0, color: 0, tip: true, parent: 'A' },
      { from: 0, to: 1, color: 1, tip: true, parent: 'F2' },
    ])
    expect(merge.incoming).toEqual([])
    expect(merge.tip).toBe(true)
    // The feature line stays in its own lane until the fork point, where both lines meet.
    expect(tip.tip).toBe(true)
    expect(tip.outgoing).toEqual([{ from: 1, to: 1, color: 1, tip: true, parent: 'F1' }])
    // `F1` is in `forkColors` (`preferred`), so its outgoing edge transitions to follower shade (`tip: false`).
    expect(layout.rows[2]).toEqual({ sha: 'F1', lane: 1, tip: false, incoming: [], outgoing: [{ from: 1, to: 1, color: 1, tip: false, parent: 'B' }] })
    expect(layout.rows[4]).toEqual({
      sha: 'B',
      lane: 0,
      tip: false,
      incoming: [1],
      outgoing: [],
    })
    expect(layout.boundaries[4].map((lane) => [lane.sha, lane.color])).toEqual([
      ['B', 0],
      ['B', 1],
    ])
    expectWellFormed(fork, layout)
  })

  it('gives a fork two distinct lane hues regardless of preferred colours', () => {
    const layout = layoutGraph(fork, { M: 3, F2: 7 })
    expect(layout.rows[0].outgoing).toEqual([
      { from: 0, to: 0, color: 0, tip: true, parent: 'A' },
      { from: 0, to: 1, color: 1, tip: true, parent: 'F2' },
    ])
    expect(layout.rows.map((_, index) => nodeColor(layout, index))).toEqual([0, 1, 1, 0, 0])
  })

  it('lays out an octopus merge with one lane per extra parent', () => {
    const history = [c('O', 'P', 'Q', 'R'), c('Q', 'Base'), c('R', 'Base'), c('P', 'Base'), c('Base')]
    const layout = layoutGraph(history, { O: 0, Q: 4, R: 6 })
    expect(layout.rows[0].outgoing).toEqual([
      { from: 0, to: 0, color: 0, tip: true, parent: 'P' },
      { from: 0, to: 1, color: 1, tip: true, parent: 'Q' },
      { from: 0, to: 2, color: 2, tip: true, parent: 'R' },
    ])
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 1, 2, 0, 0])
    expect(layout.laneCount).toBe(3)
    // All three lines meet at the base commit, which sits in the first lane that leads to it.
    expect(layout.rows[4].incoming).toEqual([1, 2])
    expectWellFormed(history, layout)
  })

  it('runs two siblings in parallel until they share their parent', () => {
    const history = [c('X', 'P'), c('Y', 'P'), c('P', 'Root'), c('Root')]
    const layout = layoutGraph(history, noColors)
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 1, 0, 0])
    expect(layout.rows[1].outgoing).toEqual([{ from: 1, to: 1, color: 1, tip: true, parent: 'P' }])
    expect(layout.rows[2].incoming).toEqual([1])
    expect(layout.boundaries[2].map((lane) => lane.sha)).toEqual(['P', 'P'])
    // The siblings are drawn in different colours, and so are their lines.
    expect(nodeColor(layout, 0)).not.toBe(nodeColor(layout, 1))
    expectWellFormed(history, layout)
  })

  it('places a root commit in the first lane and leaves it free', () => {
    const layout = layoutGraph([c('A')], noColors)
    expect(layout.rows).toEqual([{ sha: 'A', lane: 0, tip: true, incoming: [], outgoing: [] }])
    expect(layout.boundaries).toEqual([[], [{ sha: null, color: 0, tip: false }]])
    expect(layout.laneCount).toBe(1)
    expect(nodeColor(layout, 0)).toBe(0)
    expectWellFormed([c('A')], layout)
  })

  it('stacks two unrelated roots in the same lane', () => {
    const history = [c('A'), c('B')]
    const layout = layoutGraph(history, noColors)
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 0])
    expect(layout.rows.every((row) => row.outgoing.length === 0)).toBe(true)
    expect(layout.boundaries).toHaveLength(3)
    expect(layout.boundaries[2].every((lane) => lane.sha === null)).toBe(true)
    expect(layout.laneCount).toBe(1)
    expectWellFormed(history, layout)
  })

  it('appends a lane when a new tip has nowhere to go, and reuses freed lanes', () => {
    // A second tip above an unbroken line: no lane is free, so one is appended.
    const layout = layoutGraph([c('T2', 'R2'), c('T1', 'Base'), c('Base'), c('R2')], noColors)
    expect(layout.rows.map((row) => row.lane)).toEqual([0, 1, 1, 0])
    expect(layout.boundaries[2].map((lane) => lane.sha)).toEqual(['R2', 'Base'])
    expect(layout.laneCount).toBe(2)

    // Once the root frees lane 0, the next commit that needs a lane takes it.
    const reused = layoutGraph([c('T', 'A'), c('A', 'Base'), c('Base'), c('Orphan', 'R2'), c('R2')], noColors)
    expect(reused.rows.map((row) => row.lane)).toEqual([0, 0, 0, 0, 0])
    expect(reused.laneCount).toBe(1)
  })

  it('colours every edge and lane by lane index modulo palette length', () => {
    const width = BRANCH_PALETTE.length + 2
    const tips = Array.from({ length: width }, (_, i) => c(`t${i}`, 'root'))
    const history = [...tips, c('root')]
    const layout = layoutGraph(history, noColors)
    expect(layout.laneCount).toBe(width)
    for (let i = 0; i < width; i++) {
      expect(layout.rows[i].lane).toBe(i)
      expect(layout.rows[i].tip).toBe(true)
      expect(layout.rows[i].outgoing).toEqual([{ from: i, to: i, color: i % BRANCH_PALETTE.length, tip: true, parent: 'root' }])
    }
    expect(layout.rows[width].tip).toBe(false)
    expectWellFormed(history, layout)
  })

  it('sets tip on the lane-creating commit and switches to follower shade below a follower head', () => {
    // feature (f2 -> f1 -> m2 -> m1 -> root), with follower branch main pointing at m2.
    const history = [c('f2', 'f1'), c('f1', 'm2'), c('m2', 'm1'), c('m1', 'root'), c('root')]
    const layout = layoutGraph(history, { f2: 0, m2: 1 })
    expect(layout.rows.map((row) => ({ sha: row.sha, lane: row.lane, tip: row.tip }))).toEqual([
      { sha: 'f2', lane: 0, tip: true },
      { sha: 'f1', lane: 0, tip: false },
      { sha: 'm2', lane: 0, tip: false },
      { sha: 'm1', lane: 0, tip: false },
      { sha: 'root', lane: 0, tip: false },
    ])
    // Tip branch edges stay primary (tip: true) down to follower m2; below m2 edges take follower shade (tip: false).
    expect(layout.rows.slice(0, 4).map((row) => row.outgoing[0].tip)).toEqual([true, true, false, false])
    expectWellFormed(history, layout)
  })

  it('keeps the colour and shade of a lane that an extra parent joins', () => {
    // X already leads to P when the merge looks for it, so the merge's edge joins X's line.
    const history = [c('X', 'P'), c('M', 'A', 'P'), c('A', 'P'), c('P')]
    const layout = layoutGraph(history, { M: 4, P: 9 })
    expect(layout.rows[1].outgoing).toEqual([
      { from: 1, to: 1, color: 1, tip: true, parent: 'A' },
      { from: 1, to: 0, color: 0, tip: true, parent: 'P' },
    ])
    expect(layout.rows[3].incoming).toEqual([1])
    expectWellFormed(history, layout)
  })

  it('supports legacy branch-name colour inheritance when colorByLane is false', () => {
    const layout = layoutGraph(fork, { M: 3, F2: 7 }, [], { colorByLane: false })
    expect(layout.rows.map((_, index) => nodeColor(layout, index))).toEqual([3, 7, 7, 3, 3])
    expect(layout.rows.every((row) => row.tip)).toBe(true)
    expect(layout.rows.every((row) => row.outgoing.every((edge) => edge.tip))).toBe(true)
    expectWellFormed(fork, layout, false)
  })

  it('records the lane state at every row boundary', () => {
    const layout = layoutGraph(fork, forkColors)
    expect(layout.boundaries).toHaveLength(layout.rows.length + 1)
    expect(layout.boundaries.map((boundary) => boundary.map((lane) => lane.sha))).toEqual([
      [],
      ['A', 'F2'],
      ['A', 'F1'],
      ['A', 'B'],
      ['B', 'B'],
      [null, null],
    ])
    expect(layout.boundaries[0]).toEqual([])
    expect(layout.boundaries.at(-1)?.every((lane) => lane.sha === null)).toBe(true)
  })

  it('finds every parent in the boundary below its row, at the lane its edge points to', () => {
    const history = [c('M', 'A', 'F2'), c('F2', 'F1'), c('F1', 'B'), c('A', 'B'), c('O', 'B', 'Y', 'Z'), c('Z', 'B'), c('Y', 'B'), c('B')]
    const layout = layoutGraph(history, noColors)
    layout.rows.forEach((row, i) => {
      for (const edge of row.outgoing) {
        expect(layout.boundaries[i + 1][edge.to]).toEqual({ sha: edge.parent, color: edge.color, tip: edge.tip })
      }
    })
    expectWellFormed(history, layout)
  })

  it('is prefix-stable: appending commits leaves earlier rows and boundaries untouched', () => {
    const full = layoutGraph(fork, forkColors)
    const head = fork.slice(0, 3)
    const partial = layoutGraph(head, forkColors)
    expect(partial.rows).toEqual(full.rows.slice(0, 3))
    expect(partial.boundaries).toEqual(full.boundaries.slice(0, 4))

    // The cut must fall where lanes are still open, not only at a quiet point.
    const long = randomHistory(8, 11)
    const whole = layoutGraph(long, noColors)
    for (let length = 1; length < long.length; length++) {
      const prefix = layoutGraph(long.slice(0, length), noColors)
      expect(prefix.rows).toEqual(whole.rows.slice(0, length))
      expect(prefix.boundaries).toEqual(whole.boundaries.slice(0, length + 1))
    }
  })

  it('is deterministic', () => {
    const history = randomHistory(30, 7)
    const first = layoutGraph(history, noColors)
    expect(layoutGraph(history, noColors)).toEqual(first)
    expect(layoutGraph([...history], noColors)).toEqual(first)
  })

  it('lays out an empty history', () => {
    expect(layoutGraph([], noColors)).toEqual({ rows: [], boundaries: [[]], laneCount: 0 })
  })

  it('keeps every invariant on random histories', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const history = randomHistory(1 + (seed % 24), seed)
      expectWellFormed(history, layoutGraph(history, noColors))
      expectWellFormed(
        history,
        layoutGraph(history, { c0: 3, [history[history.length - 1].sha]: 8 }),
      )
    }
  })

  it('pins a branch lineage to lane 0 even when newer commits sit above it', () => {
    // `feature` (F2 -> F1 -> B) has newer commits than `main` (M -> A -> B).
    const history = [c('F2', 'F1'), c('F1', 'B'), c('M', 'A'), c('A', 'B'), c('B')]
    const plain = layoutGraph(history, noColors)
    // Normally the newest tip F2 takes lane 0 and M is pushed to lane 1.
    expect(plain.rows.map((row) => [row.sha, row.lane])).toEqual([
      ['F2', 0],
      ['F1', 0],
      ['M', 1],
      ['A', 1],
      ['B', 0],
    ])

    // Pinning M reserves lane 0 for M -> A -> B, pushing F2 -> F1 to lane 1.
    const pinned = layoutGraph(history, noColors, ['M'])
    expect(pinned.rows.map((row) => [row.sha, row.lane])).toEqual([
      ['F2', 1],
      ['F1', 1],
      ['M', 0],
      ['A', 0],
      ['B', 0],
    ])
    expect(pinned.rows[2].tip).toBe(true)
    expect(pinned.rows[2].outgoing[0].color).toBe(0)
    expect(pinned.rows[0].outgoing[0].color).toBe(1)
    expect(pinned.rows[4].incoming).toEqual([1])
    expect(pinned.laneCount).toBe(2)
  })

  it('pins an ancestor commit (e.g. origin/main behind main) to lane 0 and bends incoming lines into it', () => {
    const history = [c('M', 'A'), c('A', 'B'), c('B')]
    const layout = layoutGraph(history, noColors, ['A'])
    expect(layout.rows.map((row) => [row.sha, row.lane])).toEqual([
      ['M', 1],
      ['A', 0],
      ['B', 0],
    ])
    // M's line from lane 1 arrives at A in lane 0 as an incoming edge.
    expect(layout.rows[1].tip).toBe(true)
    expect(layout.rows[1].incoming).toEqual([1])
    expect(layout.rows[1].outgoing).toEqual([{ from: 0, to: 0, color: 0, tip: true, parent: 'B' }])
  })

  it('pins multiple branches in order to consecutive leftmost lanes and ignores missing tips', () => {
    const history = [c('X', 'B'), c('F', 'B'), c('M', 'B'), c('B')]
    const layout = layoutGraph(history, noColors, ['missing', 'M', 'F', 'M'])
    expect(layout.rows.map((row) => [row.sha, row.lane])).toEqual([
      ['X', 2],
      ['F', 1],
      ['M', 0],
      ['B', 0],
    ])
    expect(layout.rows[3].incoming).toEqual([1, 2])
    expect(layout.laneCount).toBe(3)
  })

  it('marks stash rows/edges/lanes and keeps lane 0 open for wipHead while keeping base commits as tips', () => {
    const stashCommit: GraphCommit = { sha: 'ST', parents: ['H'], stash: true }
    const history = [stashCommit, c('H', 'P'), c('P')]
    const layout = layoutGraph(history, noColors, [], { wipHead: 'H' })

    expect(layout.rows[0]).toEqual({
      sha: 'ST',
      lane: 1,
      tip: true,
      stash: true,
      incoming: [],
      outgoing: [{ from: 1, to: 1, color: 1, tip: true, parent: 'H', stash: true }],
    })
    expect(layout.boundaries[1][1]).toEqual({ sha: 'H', color: 1, tip: true, stash: true })
    // Base commit H takes lane 0 (left free for WIP -> H), stays tip: true, and receives stash from lane 1.
    expect(layout.rows[1]).toEqual({
      sha: 'H',
      lane: 0,
      tip: true,
      incoming: [1],
      outgoing: [{ from: 0, to: 0, color: 0, tip: true, parent: 'P' }],
    })
  })

  it('does not let a stash above a branch tip demote it to follower or let merge extra parents join a stash lane', () => {
    const stashOnly = layoutGraph([{ sha: 'ST', parents: ['B'], stash: true }, c('B')], noColors)
    expect(stashOnly.rows[1]).toEqual({ sha: 'B', lane: 0, tip: true, incoming: [], outgoing: [] })

    const stashCommit: GraphCommit = { sha: 'ST', parents: ['B'], stash: true }
    const history = [stashCommit, c('M', 'A', 'B'), c('A', 'R'), c('B', 'R'), c('R')]
    const layout = layoutGraph(history, noColors)

    // M's extra parent B must not join ST's stash lane 0; it opens a fresh commit lane instead.
    expect(layout.rows[1].outgoing[1]).toEqual({ from: 1, to: 2, color: 2, tip: true, parent: 'B' })
    expect(layout.rows[3].tip).toBe(true)
    expect(layout.rows[3].lane).toBe(2)
    expect(layout.rows[3].incoming).toEqual([0])
  })

  it('keeps lane continuity and edge integrity on random histories with pinned tips', () => {
    for (let seed = 1; seed <= 80; seed++) {
      const history = randomHistory(2 + (seed % 20), seed)
      const tipA = history[Math.floor(history.length / 2)].sha
      const tipB = history[history.length - 1].sha
      const layout = layoutGraph(history, noColors, [tipA, tipB])
      expect(layout.rows.map((r) => r.sha)).toEqual(history.map((h) => h.sha))
      expect(layout.boundaries).toHaveLength(history.length + 1)
      // Every commit along tipA's first-parent chain sits in lane 0.
      const bySha = new Map(history.map((item) => [item.sha, item]))
      const rowBySha = new Map(layout.rows.map((row) => [row.sha, row]))
      let sha: string | undefined = tipA
      while (sha && bySha.has(sha)) {
        expect(rowBySha.get(sha)?.lane).toBe(0)
        sha = bySha.get(sha)?.parents[0]
      }
      // Every outgoing edge lands in the boundary directly below its row.
      layout.rows.forEach((row, i) => {
        for (const edge of row.outgoing) {
          expect(layout.boundaries[i + 1][edge.to]).toEqual({ sha: edge.parent, color: edge.color, tip: edge.tip })
        }
      })
    }
  })
})

describe('branch colours', () => {
  it('hashes a name to a stable palette index', () => {
    for (const name of ['main', 'feature/search', '日本語/ブランチ', 'a', '']) {
      const color = colorIndexFor(name)
      expect(Number.isInteger(color)).toBe(true)
      expect(color).toBeGreaterThanOrEqual(0)
      expect(color).toBeLessThan(BRANCH_PALETTE.length)
      expect(colorIndexFor(name)).toBe(color)
    }
    const names = ['main', 'master', 'develop', 'release', 'hotfix', 'bugfix/login', 'feature/search', 'ui/polish']
    expect(new Set(names.map(colorIndexFor)).size).toBeGreaterThanOrEqual(5)
  })

  it('gives each branch its own colour, moving later ones off collisions', () => {
    const colors = assignBranchColors(['main', 'master', 'develop'])
    expect(colors.main).toBe(colorIndexFor('main'))
    expect(new Set(Object.values(colors)).size).toBe(3)
    // `chore/deps` hashes to the colour `master` already took, so it gets the next free one.
    expect(colorIndexFor('chore/deps')).toBe(colorIndexFor('master'))
    const more = assignBranchColors(['master', 'chore/deps'])
    expect(more.master).toBe(colorIndexFor('master'))
    expect(more['chore/deps']).toBe((colorIndexFor('master') + 1) % BRANCH_PALETTE.length)
    expect(BRANCH_PALETTE[more['chore/deps']]).toBeDefined()
  })

  it('ignores repeated names and stays stable across reloads', () => {
    const names = ['main', 'feature/x', 'main', 'feature/x']
    expect(assignBranchColors(names)).toEqual(assignBranchColors(names))
    expect(Object.keys(assignBranchColors(names))).toEqual(['main', 'feature/x'])
  })

  it('wraps around the palette once every colour is taken', () => {
    const names = Array.from({ length: 14 }, (_, i) => `branch-${i}`)
    const colors = assignBranchColors(names)
    const used = new Set(Object.values(colors))
    expect(used.size).toBe(BRANCH_PALETTE.length)
    expect(Math.max(...Object.values(colors))).toBeLessThan(BRANCH_PALETTE.length)
    expect(colors).toEqual(assignBranchColors(names))
  })

  it('provides a darker sibling palette matching BRANCH_PALETTE in length and format', () => {
    expect(BRANCH_PALETTE_DARK).toHaveLength(BRANCH_PALETTE.length)
    const channelSum = (hex: string) =>
      parseInt(hex.slice(1, 3), 16) + parseInt(hex.slice(3, 5), 16) + parseInt(hex.slice(5, 7), 16)
    BRANCH_PALETTE_DARK.forEach((dark, index) => {
      const primary = BRANCH_PALETTE[index]
      expect(dark).toMatch(/^#[0-9a-f]{6}$/i)
      expect(dark.toLowerCase()).not.toBe(primary.toLowerCase())
      expect(channelSum(dark)).toBeLessThan(channelSum(primary))
    })
  })
})
