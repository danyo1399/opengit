import type { Sha } from '../types'

/** Colours for branches and graph lanes, in order. Mirrors `--branch-0` … `--branch-9`. */
export const BRANCH_PALETTE: readonly string[] = [
  '#57ab5a',
  '#e0b23e',
  '#a878d6',
  '#4d9be6',
  '#e5554e',
  '#43b8b0',
  '#d97bb0',
  '#8fbf4d',
  '#c98a5b',
  '#7f95e8',
]

/** The topology of one commit, in the order rows are displayed. */
export interface GraphCommit {
  sha: Sha
  parents: Sha[]
}

/** What travels through a lane between two rows: the commit it leads to, or nothing. */
export interface GraphLane {
  sha: Sha | null
  /** Index into `BRANCH_PALETTE`. */
  color: number
}

/** A line leaving a commit's node towards one of its parents. */
export interface GraphEdge {
  /** Lane of the node the edge starts from. */
  from: number
  /** Lane the line occupies at the bottom of the row. */
  to: number
  /** Index into `BRANCH_PALETTE`. */
  color: number
  parent: Sha
}

export interface GraphRow {
  sha: Sha
  /** Lane the node is drawn in. */
  lane: number
  /** Other lanes entering the node from above: lines from other children of this commit. */
  incoming: number[]
  outgoing: GraphEdge[]
}

export interface GraphLayout {
  /** One row per commit, same order as the input. */
  rows: GraphRow[]
  /** Lanes entering row `i`: the lines between row `i - 1` and row `i`. */
  boundaries: GraphLane[][]
  /** Number of lanes needed, i.e. the widest boundary. */
  laneCount: number
}

/** A stable palette index for a name, so a branch keeps its colour across reloads. */
export function colorIndexFor(name: string): number {
  // FNV-1a over the UTF-16 code units.
  let hash = 0x811c9dc5
  for (let i = 0; i < name.length; i++) {
    hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193)
  }
  return (hash >>> 0) % BRANCH_PALETTE.length
}

/** Distinct colour per name: the hashed colour, or the next free one on a collision. */
export function assignBranchColors(names: readonly string[]): Record<string, number> {
  const colors: Record<string, number> = {}
  const used = new Set<number>()
  for (const name of names) {
    if (Object.hasOwn(colors, name)) continue
    const hashed = colorIndexFor(name)
    let color = hashed
    // Try the colours after the hashed one; when every colour is taken this ends on it again.
    for (let step = 1; used.has(color) && step <= BRANCH_PALETTE.length; step++) {
      color = (hashed + step) % BRANCH_PALETTE.length
    }
    colors[name] = color
    used.add(color)
  }
  return colors
}

/**
 * Assign commits to lanes so the graph can be drawn row by row. `commits` must
 * be in display order with every child before its parents. `preferred` maps a
 * commit sha to the colour its node should use (e.g. its branch colour).
 *
 * A line to a commit's first parent carries straight on down the node's own
 * lane, and every lane leading to a commit converges on its node when it gets
 * there, so a line never changes lanes because of what other rows do. That
 * keeps the first-parent chain of the newest commit in lane 0, and makes the
 * layout prefix-stable: appending commits never changes earlier rows.
 */
export function layoutGraph(
  commits: readonly GraphCommit[],
  preferred: Readonly<Record<string, number>>,
): GraphLayout {
  const lanes: GraphLane[] = []
  const rows: GraphRow[] = []
  const boundaries: GraphLane[][] = []

  for (const commit of commits) {
    boundaries.push([...lanes])

    // Every lane leading here arrives at the node, which sits in the first of them.
    const arriving: number[] = []
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i].sha === commit.sha) arriving.push(i)
    }
    const lane = arriving.length > 0 ? arriving[0] : freeLane(lanes)
    const wanted = preference(preferred, commit.sha)
    const color = wanted ?? (arriving.length > 0 ? lanes[arriving[0]].color : unusedColor(lanes))
    // Lanes are snapshotted in `boundaries`, so they are replaced rather than edited.
    for (const i of arriving) {
      if (i !== lane) lanes[i] = { sha: null, color: lanes[i].color }
    }
    lanes[lane] = { sha: null, color }

    const outgoing: GraphEdge[] = []
    commit.parents.forEach((parent, index) => {
      const first = index === 0
      let to = first ? -1 : lanes.findIndex((candidate) => candidate.sha === parent)
      let edgeColor: number
      if (to >= 0) {
        // Joining a line that is already on its way to the same parent: keep its colour.
        edgeColor = lanes[to].color
      } else {
        to = first ? lane : freeLane(lanes)
        edgeColor = first ? color : (preference(preferred, parent) ?? unusedColor(lanes))
        lanes[to] = { sha: parent, color: edgeColor }
      }
      outgoing.push({ from: lane, to, color: edgeColor, parent })
    })
    rows.push({ sha: commit.sha, lane, incoming: arriving.slice(1), outgoing })
  }

  boundaries.push([...lanes])
  const laneCount = boundaries.reduce((widest, boundary) => Math.max(widest, boundary.length), 0)
  return { rows, boundaries, laneCount }
}

/** Index of the first lane without a commit, appending one when they are all taken. */
function freeLane(lanes: GraphLane[]): number {
  let index = lanes.findIndex((lane) => lane.sha === null)
  if (index < 0) {
    index = lanes.length
    lanes.push({ sha: null, color: 0 })
  }
  return index
}

/** The lowest colour that the fewest occupied lanes use: an unused one when there is one. */
function unusedColor(lanes: readonly GraphLane[]): number {
  const uses: number[] = new Array(BRANCH_PALETTE.length).fill(0)
  for (const lane of lanes) {
    if (lane.sha !== null) uses[lane.color]++
  }
  let best = 0
  for (let color = 1; color < uses.length; color++) {
    if (uses[color] < uses[best]) best = color
  }
  return best
}

/** The colour the host asked for, or undefined when it has no preference. */
function preference(preferred: Readonly<Record<string, number>>, sha: Sha): number | undefined {
  return Object.hasOwn(preferred, sha) ? preferred[sha] : undefined
}
