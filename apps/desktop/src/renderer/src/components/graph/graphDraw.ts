import { BRANCH_PALETTE, type GraphLayout } from '@opengit/core'

/** Height of one commit row. Hosts use it to turn row indexes into pixel positions. */
export const GRAPH_ROW_HEIGHT = 30

/** Horizontal space one lane takes: an avatar, its ring and the line on either side fit in it. */
const LANE_WIDTH = 24
/** Room between the edge of the graph and the first lane. */
const LANE_INSET = 6
const LINE_WIDTH = 2
/** Commits are drawn as their author's avatar, in a ring of the branch's colour. */
const AVATAR_RADIUS = 10
/** Merge commits are drawn as a small dot instead, which sets them apart. */
const MERGE_RADIUS = 5
/** Space cleared around a node, so that no line touches it. */
const CLEARANCE = 2
const RING_WIDTH = 2
/** The working-directory row is joined to the newest commit with a dashed line. */
const WIP_DASH = [3, 3]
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

/** What to draw: the layout, plus where the viewport is in it. Sizes are in CSS pixels. */
export interface GraphScene {
  layout: GraphLayout
  /**
   * Lane and colour of the working-directory row, when it is shown above the commits, and the index of the
   * commit it is on (HEAD; -1 when not loaded, 0 when omitted). Its dashed line runs down to that commit.
   */
  wip: { lane: number; color: number; headRow?: number } | null
  /** Lanes and colours of the linked worktrees' WIP rows, drawn above the working directory's. */
  worktrees?: readonly { lane: number; color: number }[]
  /** The face of the node of the commit at an index. */
  face: (index: number) => NodeFace
  /** Where the lanes start: they sit right of the branch and tag column. */
  originX: number
  /** Where the messages start; each row's band ends just before. */
  messageX: number
  width: number
  height: number
  scrollTop: number
}

/** Width of the lanes area, where the lines run, between the ref labels and the messages. */
export function laneAreaWidth(laneCount: number): number {
  return LANE_INSET + laneCount * LANE_WIDTH
}

/** The x of a lane's centre, from the left of the lanes area. */
export function laneCenter(lane: number): number {
  return LANE_INSET + LANE_WIDTH / 2 + lane * LANE_WIDTH
}

/** Radius of a commit's node: a dot for merges, an avatar for the rest. */
export function nodeRadius(parents: number): number {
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

/**
 * Draw the rows visible in the viewport. Every row keeps its lines inside its
 * own band of the canvas, so drawing is proportional to the rows on screen.
 */
export function drawGraph(ctx: CanvasRenderingContext2D, scene: GraphScene): void {
  const { layout, wip, face, originX, messageX, width, height, scrollTop } = scene
  const ratio = window.devicePixelRatio || 1
  const lineWidth = crisp(LINE_WIDTH, ratio)
  const x = (lane: number) => aligned(originX + laneCenter(lane), lineWidth, ratio)
  const half = GRAPH_ROW_HEIGHT / 2
  initialsFont ??= `700 9px ${getComputedStyle(document.documentElement).getPropertyValue('--font-ui') || 'sans-serif'}`

  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, width, height)
  ctx.lineCap = 'butt'
  ctx.lineWidth = lineWidth

  const line = (fromLane: number, fromY: number, toLane: number, toY: number, color: number) => {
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
    ctx.strokeStyle = BRANCH_PALETTE[color]
    ctx.stroke()
  }

  /** The tinted band from a node to the messages, and the bar that ends it. */
  const band = (nodeX: number, top: number, color: number, alpha: number) => {
    const barX = messageX - BAR_GAP - BAR_WIDTH
    if (barX <= nodeX) return
    ctx.fillStyle = BRANCH_PALETTE[color]
    ctx.globalAlpha = alpha
    ctx.fillRect(nodeX, top + BAND_INSET, barX - nodeX, GRAPH_ROW_HEIGHT - BAND_INSET * 2)
    ctx.globalAlpha = 1
    ctx.fillRect(barX, top + BAND_INSET, BAR_WIDTH, GRAPH_ROW_HEIGHT - BAND_INSET * 2)
  }

  /** The working directory's dashed line, in its colour. */
  const dashed = (draw: () => void) => {
    ctx.lineWidth = lineWidth
    ctx.beginPath()
    ctx.setLineDash(WIP_DASH)
    ctx.strokeStyle = BRANCH_PALETTE[wip!.color]
    draw()
    ctx.stroke()
    ctx.setLineDash([])
  }
  // The commit the working directory is on. When it is not loaded the line just trails off below the row,
  // rather than ending in a commit the working directory is not on top of.
  const headRow = wip ? (wip.headRow ?? 0) : -1
  const head = layout.rows[headRow]

  // The linked worktrees' rows come first, then the working directory's, then the commits.
  const above = scene.worktrees?.length ?? 0
  const offset = above + (wip ? 1 : 0)
  const first = Math.max(0, Math.floor(scrollTop / GRAPH_ROW_HEIGHT))
  const last = Math.min(layout.rows.length + offset, Math.ceil((scrollTop + height) / GRAPH_ROW_HEIGHT))
  // A worktree's row is a dashed node alone: the commit it is on may be far down the history.
  scene.worktrees?.forEach((worktree, index) => {
    if (index < first || index >= last) return
    const top = index * GRAPH_ROW_HEIGHT - scrollTop
    band(x(worktree.lane), top, worktree.color, BAND_ALPHA / 2)
    drawWipNode(ctx, x(worktree.lane), top + half, worktree.color, lineWidth)
  })
  // The working-directory row, under the worktrees' rows; the commit rows draw the rest of its line.
  if (wip && first <= above && above < last) {
    const top = above * GRAPH_ROW_HEIGHT - scrollTop
    const centre = top + half
    const fromX = x(wip.lane)
    band(fromX, top, wip.color, BAND_ALPHA / 2)
    if (layout.rows.length > 0) dashed(() => {
      ctx.moveTo(fromX, centre)
      ctx.lineTo(fromX, top + GRAPH_ROW_HEIGHT)
    })
    drawWipNode(ctx, fromX, centre, wip.color, lineWidth)
  }

  for (let index = Math.max(first, offset); index < last; index++) {
    const commit = index - offset
    const row = layout.rows[commit]
    const top = index * GRAPH_ROW_HEIGHT - scrollTop
    const centre = top + half
    const bottom = top + GRAPH_ROW_HEIGHT
    const color = nodeColor(layout, commit)
    band(x(row.lane), top, color, BAND_ALPHA)
    if (wip && head && commit < headRow) {
      // Passing the commits above HEAD, in a lane none of them use.
      dashed(() => {
        ctx.moveTo(x(wip.lane), top)
        ctx.lineTo(x(wip.lane), bottom)
      })
    } else if (wip && commit === headRow) {
      // Ending at HEAD's node, bending into its lane when the line ran down another.
      const fromX = x(wip.lane)
      const toX = x(row.lane)
      dashed(() => {
        ctx.moveTo(fromX, top)
        if (fromX === toX) ctx.lineTo(toX, centre)
        // The same S-bend as the lines that end at a node from another lane.
        else ctx.bezierCurveTo(fromX, top + half / 2, toX, top + half / 2, toX, centre)
      })
    } else if (wip && !head && commit === 0) {
      dashed(() => {
        ctx.moveTo(x(wip.lane), top)
        ctx.lineTo(x(wip.lane), centre)
      })
    }
    // Lines coming down from above: they pass the row by, or end at its node.
    layout.boundaries[commit].forEach((lane, indexAbove) => {
      if (lane.sha === null) return
      if (lane.sha === row.sha) line(indexAbove, top, row.lane, centre, lane.color)
      else line(indexAbove, top, indexAbove, bottom, lane.color)
    })
    for (const edge of row.outgoing) line(edge.from, centre, edge.to, bottom, edge.color)
    if (row.outgoing.length > 1) drawMergeNode(ctx, x(row.lane), centre, color)
    else drawAvatarNode(ctx, x(row.lane), centre, color, face(commit), initialsFont)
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

function drawMergeNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: number): void {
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
function drawWipNode(ctx: CanvasRenderingContext2D, x: number, y: number, color: number, lineWidth: number): void {
  clear(ctx, x, y, AVATAR_RADIUS + CLEARANCE)
  ctx.strokeStyle = BRANCH_PALETTE[color]
  ctx.lineWidth = lineWidth
  ctx.setLineDash(WIP_DASH)
  ctx.beginPath()
  ctx.arc(x, y, AVATAR_RADIUS - lineWidth / 2, 0, 2 * Math.PI)
  ctx.stroke()
  ctx.setLineDash([])
}

/** Snap a length to whole device pixels, so lines stay crisp on scaled displays. */
function crisp(length: number, ratio: number): number {
  return Math.max(1, Math.round(length * ratio)) / ratio
}

/** `x` moved so that a `width`-wide line centred on it starts on a device pixel. */
function aligned(x: number, width: number, ratio: number): number {
  return (Math.round((x - width / 2) * ratio) + (width * ratio) / 2) / ratio
}
