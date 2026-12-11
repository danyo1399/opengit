import { BRANCH_PALETTE, BRANCH_PALETTE_DARK, type GraphLayout } from '@opengit/core'

/** Hex colour for a lane index: primary shade on the tip branch, darker shade on followers. */
export function colourOf(color: number, tip = true): string {
  return tip ? BRANCH_PALETTE[color] : BRANCH_PALETTE_DARK[color]
}

/** Height of one commit row. Hosts use it to turn row indexes into pixel positions. */
export const GRAPH_ROW_HEIGHT = 30

/** Horizontal space one lane takes: an avatar, its ring and the line on either side fit in it. */
const LANE_WIDTH = 24
/** Horizontal space one lane takes in compact mode, sized for dots instead of avatars. */
const COMPACT_LANE_WIDTH = 14
/** Room between the edge of the graph and the first lane. */
const LANE_INSET = 6
const LINE_WIDTH = 2
/** Commits are drawn as their author's avatar, in a ring of the branch's colour. */
const AVATAR_RADIUS = 10
/** Merge commits and compact nodes are drawn as a small dot instead. */
const MERGE_RADIUS = 5
const COMPACT_NODE_RADIUS = 5
/** Space cleared around a node, so that no line touches it. */
const CLEARANCE = 2
const RING_WIDTH = 2
/** The working-directory row is joined to the newest commit with a dashed line. */
const WIP_DASH = [3, 3]
const COMPACT_WIP_DASH = [2, 2]
const STASH_DASH = [2, 2]
const COMPACT_STASH_DASH = [1.5, 1.5]
/** The tinted band behind each row runs from its node to the messages, where a bar of its colour ends it. */
const BAND_INSET = 3
const BAND_ALPHA = 0.16
const BAR_WIDTH = 3
/** Room between the bar and the message. */
export const BAR_GAP = 6

/** What a commit's node shows: its author's avatar when there is one, their initials otherwise. */
export interface NodeFace {
  avatarUrl?: string
  initials: string
}

/** Minimal description of a worktree WIP row needed to place and draw it in the graph. */
export interface WorktreeWipSpec {
  color: number
  /** Index of the commit the worktree is on, or -1 when not in the loaded history. */
  baseRow: number
}

/** One visual row of the commit graph, in display order from top to bottom. */
export type PlannedRow<T extends WorktreeWipSpec = WorktreeWipSpec> =
  | {
      kind: 'worktree'
      worktree: T
      lane: number
      /** Commit index this worktree attaches to, or -1 when unattached at the top. */
      baseCommit: number
      /** Earlier worktrees on the same commit whose dashed lines pass straight through this row. */
      passThrough: readonly { lane: number; color: number }[]
    }
  | { kind: 'wip' }
  | {
      kind: 'commit'
      commitIndex: number
      /** Worktree WIP rows sitting directly above this commit, whose dashed lines bend into its node. */
      incomingWorktrees: readonly { lane: number; color: number }[]
    }

/** Display order of commits, the current WIP row, and inline worktree WIP rows. */
export interface GraphRowPlan<T extends WorktreeWipSpec = WorktreeWipSpec> {
  rows: PlannedRow<T>[]
  /** Maps each commit index to its visual row index in `rows`. */
  commitDisplayRow: number[]
  /** Visual row index of the current checkout's WIP row, or -1 when clean. */
  wipDisplayRow: number
  /** Total lanes needed across commits, the WIP row, and inline worktree WIP rows. */
  laneCount: number
}

/**
 * Interleave worktree WIP rows directly above their base commits, allocating collision-free
 * lanes that avoid active pass-through lines and the current checkout's WIP line.
 */
export function planGraphRows<T extends WorktreeWipSpec>(
  layout: GraphLayout,
  wip: { lane: number; color: number; headRow?: number } | null,
  worktrees: readonly T[] = [],
): GraphRowPlan<T> {
  const headRow = wip ? (wip.headRow ?? 0) : -1
  const unattached: T[] = []
  const byCommit = new Map<number, T[]>()
  for (const worktree of worktrees) {
    if (worktree.baseRow >= 0 && worktree.baseRow < layout.rows.length) {
      const list = byCommit.get(worktree.baseRow)
      if (list) list.push(worktree)
      else byCommit.set(worktree.baseRow, [worktree])
    } else {
      unattached.push(worktree)
    }
  }

  const rows: PlannedRow<T>[] = []
  const commitDisplayRow = new Array<number>(layout.rows.length)
  let laneCount = Math.max(layout.laneCount, wip ? wip.lane + 1 : 0)

  for (const worktree of unattached) {
    rows.push({ kind: 'worktree', worktree, lane: 0, baseCommit: -1, passThrough: [] })
    laneCount = Math.max(laneCount, 1)
  }

  let wipDisplayRow = -1
  if (wip) {
    wipDisplayRow = rows.length
    rows.push({ kind: 'wip' })
  }

  for (let commitIndex = 0; commitIndex < layout.rows.length; commitIndex++) {
    const attached = byCommit.get(commitIndex)
    const incomingWorktrees: { lane: number; color: number }[] = []
    if (attached && attached.length > 0) {
      const busy = new Set<number>()
      layout.boundaries[commitIndex]?.forEach((entry, at) => {
        if (entry.sha !== null) busy.add(at)
      })
      if (wip && headRow >= 0 && commitIndex <= headRow) busy.add(wip.lane)

      const commitLane = layout.rows[commitIndex].lane
      for (const worktree of attached) {
        let lane: number
        if (!busy.has(commitLane)) {
          lane = commitLane
        } else {
          lane = 0
          while (busy.has(lane)) lane++
        }
        busy.add(lane)
        laneCount = Math.max(laneCount, lane + 1)
        rows.push({
          kind: 'worktree',
          worktree,
          lane,
          baseCommit: commitIndex,
          passThrough: [...incomingWorktrees],
        })
        incomingWorktrees.push({ lane, color: worktree.color })
      }
    }
    commitDisplayRow[commitIndex] = rows.length
    rows.push({ kind: 'commit', commitIndex, incomingWorktrees })
  }

  return { rows, commitDisplayRow, wipDisplayRow, laneCount }
}

/** What to draw: the layout, its planned visual rows, and where the viewport is in it. Sizes are in CSS pixels. */
export interface GraphScene {
  layout: GraphLayout
  /**
   * Lane and colour of the working-directory row, when it is shown above the commits, and the index of the
   * commit it is on (HEAD; -1 when not loaded, 0 when omitted). Its dashed line runs down to that commit.
   */
  wip: { lane: number; color: number; headRow?: number } | null
  /** Planned visual rows combining commits, the WIP row, and inline worktree WIP rows. */
  plan: GraphRowPlan
  /** The face of the node of the commit at an index. */
  face: (index: number) => NodeFace
  /** Where the lanes start: they sit right of the branch and tag column. */
  originX: number
  /** Where the messages start; each row's band ends just before. */
  messageX: number
  /** Draw all commits as compact dots on narrower lanes instead of author avatars. */
  compact?: boolean
  width: number
  height: number
  scrollTop: number
}

/** Width of the lanes area, where the lines run, between the ref labels and the messages. */
export function laneAreaWidth(laneCount: number, compact = false): number {
  return LANE_INSET + laneCount * (compact ? COMPACT_LANE_WIDTH : LANE_WIDTH)
}

/** The x of a lane's centre, from the left of the lanes area. */
export function laneCenter(lane: number, compact = false): number {
  const width = compact ? COMPACT_LANE_WIDTH : LANE_WIDTH
  return LANE_INSET + width / 2 + lane * width
}

/** Radius of a commit's node: a dot for merges or compact mode, an avatar for the rest. */
export function nodeRadius(parents: number, compact = false): number {
  if (compact) return COMPACT_NODE_RADIUS
  return parents > 1 ? MERGE_RADIUS : AVATAR_RADIUS
}

const images = new Map<string, HTMLImageElement>()
const listeners = new Set<() => void>()

/** Call `listener` whenever an avatar finishes loading, so the graph can draw it. */
export function onAvatarLoad(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** An avatar ready to draw, or null while it loads or when it cannot be loaded. */
function avatarImage(url: string): HTMLImageElement | null {
  let image = images.get(url)
  if (!image) {
    image = new Image()
    image.decoding = 'async'
    image.addEventListener('load', () => listeners.forEach((listener) => listener()), { once: true })
    image.src = url
    images.set(url, image)
  }
  return image.complete && image.naturalWidth > 0 ? image : null
}

/** Up to two initials from an author's name. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/[\s._-]+/).filter(Boolean)
  const letters = words.length > 1 ? [words[0][0], words[words.length - 1][0]] : [...(words[0] ?? '?')].slice(0, 2)
  return letters.join('').toUpperCase()
}

let initialsFont: string | undefined

function stashColour(): string {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') return '#4d88eb'
  return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#4d88eb'
}

/**
 * Draw the rows visible in the viewport. Every row keeps its lines inside its
 * own band of the canvas, so drawing is proportional to the rows on screen.
 */
export function drawGraph(ctx: CanvasRenderingContext2D, scene: GraphScene): void {
  const { layout, wip, plan, face, originX, messageX, width, height, scrollTop } = scene
  const compact = Boolean(scene.compact)
  const ratio = window.devicePixelRatio || 1
  const lineWidth = crisp(LINE_WIDTH, ratio)
  const x = (lane: number) => aligned(originX + laneCenter(lane, compact), lineWidth, ratio)
  const half = GRAPH_ROW_HEIGHT / 2
  const stashHex = stashColour()
  const stashDash = compact ? COMPACT_STASH_DASH : STASH_DASH
  initialsFont ??= `700 9px ${getComputedStyle(document.documentElement).getPropertyValue('--font-ui') || 'sans-serif'}`

  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.lineCap = 'butt'
  ctx.lineWidth = lineWidth

  const line = (fromLane: number, fromY: number, toLane: number, toY: number, color: number, tip = true) => {
    const fromX = x(fromLane)
    const toX = x(toLane)
    // Set each time: drawing a node changes it.
    ctx.lineWidth = lineWidth
    ctx.beginPath()
    ctx.moveTo(fromX, fromY)
    if (fromX === toX) {
      ctx.lineTo(toX, toY)
    } else {
      // An S-bend between two lanes, with its control points at the vertical midpoint.
      const middle = (fromY + toY) / 2
      ctx.bezierCurveTo(fromX, middle, toX, middle, toX, toY)
    }
    ctx.strokeStyle = colourOf(color, tip)
    ctx.stroke()
  }

  /** The tinted band from a node to the messages, and the bar that ends it. */
  const band = (nodeX: number, top: number, fill: string, alpha: number) => {
    const barX = messageX - BAR_GAP - BAR_WIDTH
    if (barX <= nodeX) return
    ctx.fillStyle = fill
    ctx.globalAlpha = alpha
    ctx.fillRect(nodeX, top + BAND_INSET, barX - nodeX, GRAPH_ROW_HEIGHT - BAND_INSET * 2)
    ctx.globalAlpha = 1
    ctx.fillRect(barX, top + BAND_INSET, BAR_WIDTH, GRAPH_ROW_HEIGHT - BAND_INSET * 2)
  }

  /** Draw a dashed stroke in `stroke`. */
  const dashed = (stroke: string, draw: () => void, pattern: readonly number[] = WIP_DASH) => {
    ctx.lineWidth = lineWidth
    ctx.beginPath()
    ctx.setLineDash(pattern as number[])
    ctx.strokeStyle = stroke
    draw()
    ctx.stroke()
    ctx.setLineDash([])
  }

  /** Connect a dashed line from `(fromX, top)` down and into `(toX, centre)` with a crisp rounded elbow. */
  const connectDashedElbow = (
    fromX: number,
    toX: number,
    top: number,
    centre: number,
    stroke: string,
    pattern: readonly number[] = WIP_DASH,
  ) => {
    dashed(
      stroke,
      () => {
        ctx.moveTo(fromX, top)
        if (fromX === toX) {
          ctx.lineTo(toX, centre)
        } else {
          const dir = toX > fromX ? 1 : -1
          const radius = Math.min(8, Math.abs(toX - fromX), centre - top)
          ctx.lineTo(fromX, centre - radius)
          ctx.quadraticCurveTo(fromX, centre, fromX + dir * radius, centre)
          ctx.lineTo(toX, centre)
        }
      },
      pattern,
    )
  }

  // The commit the working directory is on. When it is not loaded the line just trails off below the row,
  // rather than ending in a commit the working directory is not on top of.
  const headRow = wip ? (wip.headRow ?? 0) : -1
  const head = layout.rows[headRow]
  const headDisplayRow = head ? plan.commitDisplayRow[headRow] : -1

  const first = Math.max(0, Math.floor(scrollTop / GRAPH_ROW_HEIGHT))
  const last = Math.min(plan.rows.length, Math.ceil((scrollTop + height) / GRAPH_ROW_HEIGHT))

  for (let displayIndex = first; displayIndex < last; displayIndex++) {
    const entry = plan.rows[displayIndex]
    const top = displayIndex * GRAPH_ROW_HEIGHT - scrollTop
    const centre = top + half
    const bottom = top + GRAPH_ROW_HEIGHT

    if (entry.kind === 'wip' && wip) {
      const fromX = x(wip.lane)
      band(fromX, top, BRANCH_PALETTE[wip.color], BAND_ALPHA / 2)
      if (layout.rows.length > 0) {
        dashed(BRANCH_PALETTE[wip.color], () => {
          ctx.moveTo(fromX, centre)
          ctx.lineTo(fromX, bottom)
        })
      }
      drawWipNode(ctx, fromX, centre, wip.color, lineWidth, compact)
      continue
    }

    if (entry.kind === 'worktree') {
      const nodeX = x(entry.lane)
      band(nodeX, top, BRANCH_PALETTE[entry.worktree.color], BAND_ALPHA / 2)
      // Commit branch lines passing through this inserted row stay uninterrupted.
      if (entry.baseCommit >= 0) {
        layout.boundaries[entry.baseCommit]?.forEach((laneEntry, laneIndex) => {
          if (laneEntry.sha === null) return
          if (laneEntry.stash) {
            dashed(
              stashHex,
              () => {
                ctx.moveTo(x(laneIndex), top)
                ctx.lineTo(x(laneIndex), bottom)
              },
              stashDash,
            )
          } else {
            line(laneIndex, top, laneIndex, bottom, laneEntry.color, laneEntry.tip)
          }
        })
      }
      // If the main working directory's dashed line passes through this row on its way to HEAD, keep it unbroken.
      if (wip && head && plan.wipDisplayRow >= 0 && displayIndex > plan.wipDisplayRow && displayIndex < headDisplayRow) {
        dashed(BRANCH_PALETTE[wip.color], () => {
          ctx.moveTo(x(wip.lane), top)
          ctx.lineTo(x(wip.lane), bottom)
        })
      }
      // Earlier worktrees stacked above the same commit pass straight down through this row.
      for (const prev of entry.passThrough) {
        dashed(BRANCH_PALETTE[prev.color], () => {
          ctx.moveTo(x(prev.lane), top)
          ctx.lineTo(x(prev.lane), bottom)
        })
      }
      // This worktree's own dashed line runs down to its base commit below.
      if (entry.baseCommit >= 0) {
        dashed(BRANCH_PALETTE[entry.worktree.color], () => {
          ctx.moveTo(nodeX, centre)
          ctx.lineTo(nodeX, bottom)
        })
      }
      drawWipNode(ctx, nodeX, centre, entry.worktree.color, lineWidth, compact)
      continue
    }

    if (entry.kind === 'commit') {
      const commit = entry.commitIndex
      const row = layout.rows[commit]
      const color = nodeColor(layout, commit)
      band(x(row.lane), top, row.stash ? stashHex : BRANCH_PALETTE[color], BAND_ALPHA)
      if (wip && head && displayIndex > plan.wipDisplayRow && displayIndex < headDisplayRow) {
        // Passing the commits above HEAD, in a lane none of them use.
        dashed(BRANCH_PALETTE[wip.color], () => {
          ctx.moveTo(x(wip.lane), top)
          ctx.lineTo(x(wip.lane), bottom)
        })
      } else if (wip && head && displayIndex === headDisplayRow) {
        // Ending at HEAD's node, bending into its lane when the line ran down another.
        const fromX = x(wip.lane)
        const toX = x(row.lane)
        dashed(BRANCH_PALETTE[wip.color], () => {
          ctx.moveTo(fromX, top)
          if (fromX === toX) ctx.lineTo(toX, centre)
          // The same S-bend as the lines that end at a node from another lane.
          else ctx.bezierCurveTo(fromX, top + half / 2, toX, top + half / 2, toX, centre)
        })
      } else if (wip && !head && commit === 0) {
        dashed(BRANCH_PALETTE[wip.color], () => {
          ctx.moveTo(x(wip.lane), top)
          ctx.lineTo(x(wip.lane), centre)
        })
      }
      // Dashed connectors from worktree WIP rows sitting directly above this commit.
      for (const wt of entry.incomingWorktrees) {
        connectDashedElbow(x(wt.lane), x(row.lane), top, centre, BRANCH_PALETTE[wt.color])
      }
      // Lines coming down from above: they pass the row by, or end at its node.
      layout.boundaries[commit].forEach((laneEntry, indexAbove) => {
        if (laneEntry.sha === null) return
        if (laneEntry.stash) {
          if (laneEntry.sha === row.sha) connectDashedElbow(x(indexAbove), x(row.lane), top, centre, stashHex, stashDash)
          else {
            dashed(
              stashHex,
              () => {
                ctx.moveTo(x(indexAbove), top)
                ctx.lineTo(x(indexAbove), bottom)
              },
              stashDash,
            )
          }
        } else if (laneEntry.sha === row.sha) {
          line(indexAbove, top, row.lane, centre, laneEntry.color, laneEntry.tip)
        } else {
          line(indexAbove, top, indexAbove, bottom, laneEntry.color, laneEntry.tip)
        }
      })
      for (const edge of row.outgoing) {
        if (edge.stash) {
          const fromX = x(edge.from)
          const toX = x(edge.to)
          dashed(
            stashHex,
            () => {
              ctx.moveTo(fromX, centre)
              if (fromX === toX) ctx.lineTo(toX, bottom)
              else {
                const middle = (centre + bottom) / 2
                ctx.bezierCurveTo(fromX, middle, toX, middle, toX, bottom)
              }
            },
            stashDash,
          )
        } else {
          line(edge.from, centre, edge.to, bottom, edge.color, edge.tip)
        }
      }
      if (row.stash) drawStashNode(ctx, x(row.lane), centre, stashHex, lineWidth, compact)
      else if (compact || row.outgoing.length > 1) drawDotNode(ctx, x(row.lane), centre, color)
      else drawAvatarNode(ctx, x(row.lane), centre, color, face(commit), initialsFont)
    }
  }
}

/**
 * The lane for the working-directory row, whose dashed line runs down to the commit at `headRow` (HEAD).
 * It is HEAD's own lane when nothing above HEAD is in the way, as when HEAD is the newest commit; otherwise
 * the lowest lane that no node or line uses in the rows above HEAD, so the line passes those commits by.
 * With HEAD not loaded (`headRow` -1) it is the first lane.
 */
export function wipLane(layout: GraphLayout, headRow: number): number {
  const head = layout.rows[headRow]
  if (!head) return 0
  const busy = new Set<number>()
  const span = (from: number, to: number) => {
    for (let lane = Math.min(from, to); lane <= Math.max(from, to); lane++) busy.add(lane)
  }
  for (let index = 0; index < headRow; index++) {
    const row = layout.rows[index]
    busy.add(row.lane)
    layout.boundaries[index].forEach((lane, at) => {
      if (lane.sha !== null) span(at, lane.sha === row.sha ? row.lane : at)
    })
    for (const edge of row.outgoing) span(edge.from, edge.to)
  }
  if (!busy.has(head.lane)) return head.lane
  let lane = 0
  while (busy.has(lane)) lane++
  return lane
}

/** A node's colour: that of the line to its first parent, or of the lane a root leaves empty. */
export function nodeColor(layout: GraphLayout, index: number): number {
  const row = layout.rows[index]
  return row.outgoing[0]?.color ?? layout.boundaries[index + 1][row.lane].color
}

/** Clear a circle, so that no line touches what is drawn in it, whatever is behind. */
function clear(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  ctx.globalCompositeOperation = 'destination-out'
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  ctx.fill()
  ctx.globalCompositeOperation = 'source-over'
}

function drawDotNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: number): void {
  clear(ctx, x, y, MERGE_RADIUS + CLEARANCE)
  ctx.fillStyle = BRANCH_PALETTE[color]
  ctx.beginPath()
  ctx.arc(x, y, MERGE_RADIUS, 0, 2 * Math.PI)
  ctx.fill()
}

function drawAvatarNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: number, face: NodeFace, font: string): void {
  clear(ctx, x, y, AVATAR_RADIUS + CLEARANCE)
  const inner = AVATAR_RADIUS - RING_WIDTH / 2
  const image = face.avatarUrl ? avatarImage(face.avatarUrl) : null
  ctx.fillStyle = BRANCH_PALETTE[color]
  ctx.beginPath()
  ctx.arc(x, y, inner, 0, 2 * Math.PI)
  ctx.fill()
  if (image) {
    ctx.save()
    ctx.clip()
    ctx.drawImage(image, x - inner, y - inner, inner * 2, inner * 2)
    ctx.restore()
  } else {
    ctx.fillStyle = 'rgba(0, 0, 0, 0.72)'
    ctx.font = font
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(face.initials, x, y + 0.5)
  }
  ctx.strokeStyle = BRANCH_PALETTE[color]
  ctx.lineWidth = RING_WIDTH
  ctx.beginPath()
  ctx.arc(x, y, inner, 0, 2 * Math.PI)
  ctx.stroke()
}

/** The working directory: an empty, dashed circle, as it has no commit yet. */
function drawWipNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: number, lineWidth: number, compact = false): void {
  const radius = compact ? COMPACT_NODE_RADIUS : AVATAR_RADIUS
  clear(ctx, x, y, radius + CLEARANCE)
  ctx.strokeStyle = BRANCH_PALETTE[color]
  ctx.lineWidth = lineWidth
  ctx.setLineDash(compact ? COMPACT_WIP_DASH : WIP_DASH)
  ctx.beginPath()
  ctx.arc(x, y, radius - lineWidth / 2, 0, 2 * Math.PI)
  ctx.stroke()
  ctx.setLineDash([])
}

/** A stash entry: a dotted square frame with an inbox tray icon inside. */
function drawStashNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, lineWidth: number, compact = false): void {
  const halfBox = compact ? 6 : 9
  const clearHalf = halfBox + CLEARANCE
  ctx.globalCompositeOperation = 'destination-out'
  ctx.fillRect(x - clearHalf, y - clearHalf, clearHalf * 2, clearHalf * 2)
  ctx.globalCompositeOperation = 'source-over'

  const boxLineWidth = compact ? Math.min(lineWidth, 1.5) : lineWidth
  const inset = boxLineWidth / 2
  const size = (halfBox - inset) * 2
  ctx.strokeStyle = color
  ctx.lineWidth = boxLineWidth
  ctx.setLineDash(compact ? COMPACT_STASH_DASH : STASH_DASH)
  ctx.strokeRect(x - halfBox + inset, y - halfBox + inset, size, size)
  ctx.setLineDash([])

  const iconSize = compact ? 8 : 13
  const s = iconSize / 24
  ctx.save()
  ctx.translate(x - iconSize / 2, y - iconSize / 2)
  ctx.scale(s, s)
  ctx.strokeStyle = color
  ctx.lineWidth = (compact ? 1.15 : 1.5) / s
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.beginPath()
  ctx.moveTo(6.2, 5)
  ctx.lineTo(17.8, 5)
  ctx.lineTo(21, 12)
  ctx.lineTo(21, 18.5)
  ctx.lineTo(3, 18.5)
  ctx.lineTo(3, 12)
  ctx.closePath()
  ctx.stroke()

  ctx.beginPath()
  ctx.moveTo(3, 12.5)
  ctx.lineTo(8.5, 12.5)
  ctx.lineTo(10, 15)
  ctx.lineTo(14, 15)
  ctx.lineTo(15.5, 12.5)
  ctx.lineTo(21, 12.5)
  ctx.stroke()
  ctx.restore()
}

/** Snap a length to whole device pixels, so lines stay crisp on scaled displays. */
function crisp(length: number, ratio: number): number {
  return Math.max(1, Math.round(length * ratio)) / ratio
}

/** `x` moved so that a `width`-wide line centred on it starts on a device pixel. */
function aligned(x: number, width: number, ratio: number): number {
  return (Math.round((x - width / 2) * ratio) + (width * ratio) / 2) / ratio
}
