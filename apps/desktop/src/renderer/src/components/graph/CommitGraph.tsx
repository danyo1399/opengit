import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react'
import { Bell, GitBranch, Minus, Pencil, Plus, TriangleAlert } from 'lucide-react'
import type { Commit, Sha } from '@opengit/core'
import { cx } from '@renderer/util/cx'
import { EmptyState } from '@renderer/ui/Misc'
import { fullDateTime } from '@renderer/util/format'
import { GRAPH_ROW_HEIGHT, drawGraph, initialsOf, laneAreaWidth, laneCenter, nodeColor, nodeRadius, onAvatarLoad, type GraphScene } from './graphDraw'
import { RefCell } from './graphRefLabel'
import type { CommitGraphProps, DragSource, DragTarget, RefBadge, SelectionEvent, WipRow, WorktreeWipRow } from './graphTypes'
import './CommitGraph.css'

export { GRAPH_ROW_HEIGHT } from './graphDraw'

/** Rows kept rendered above and below the viewport, so fast scrolling never shows a gap. */
const OVERSCAN = 6
/** `onLoadMore` fires this many rows before the end of the loaded history. */
const LOAD_MORE_ROWS = 3
/** A press becomes a drag once the pointer has moved this far. */
const DRAG_THRESHOLD = 6
/** Dragging this close to the top or bottom edge scrolls the list. */
const AUTOSCROLL_EDGE = 40
const AUTOSCROLL_SPEED = 14
const DATE_WIDTH = 130
const EDGE_PADDING = 12
/** Size of the area over a node that shows who wrote the commit. */
const NODE_HIT = 22
/** Room left of the labels, and between them and the edge of their column. */
const REFS_PADDING = 8
/** The branch and tag column: its width is the user's, within these bounds, and kept between sessions. */
const REFS_DEFAULT = 200
const REFS_MIN = 80
const REFS_MAX = 480
const REFS_WIDTH_KEY = 'opengit.graph-refs-width'
/** The graph column is never narrower than its heading. */
const GRAPH_MIN = 56
/** Room between the lanes and the commit messages, where each row's coloured bar sits. */
const MESSAGE_GAP = 16

const NO_BADGES: readonly RefBadge[] = []
const NO_WORKTREES: readonly WorktreeWipRow[] = []
const BRANCH_LABEL = '[data-ref-kind="local"], [data-ref-kind="remote"]'
const TAG_LABEL = '[data-ref-kind="tag"]'

/** On macOS a Ctrl-click opens the context menu, like a right click. */
const MAC = /mac/i.test(navigator.platform)

/** What is under the pointer: the commit row, and the branch or tag label when there is one. */
interface Hit {
  sha: Sha | null
  wip: boolean
  branch: string | null
  tag: string | null
}

function hit(target: EventTarget | null): Hit {
  const element = target instanceof Element ? target : null
  const row = element?.closest<HTMLElement>('[data-sha], [data-wip]') ?? null
  const sha = row?.dataset.sha ?? null
  return {
    sha,
    wip: row?.hasAttribute('data-wip') ?? false,
    branch: sha ? (element?.closest<HTMLElement>(BRANCH_LABEL)?.dataset.refName ?? null) : null,
    tag: sha ? (element?.closest<HTMLElement>(TAG_LABEL)?.dataset.refName ?? null) : null,
  }
}

function sameDrag(source: DragSource, target: DragTarget): boolean {
  if (source.kind === 'commit') return target.kind === 'commit' && target.sha === source.sha
  return target.kind === 'branch' && target.name === source.name && target.sha === source.sha
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

/** Run `change` whenever the pixel ratio changes, as it does when the window moves to another display. */
function watchResolution(change: () => void): () => void {
  const query = () => window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
  let current = query()
  const listener = () => {
    current.removeEventListener('change', listener)
    change()
    current = query()
    current.addEventListener('change', listener)
  }
  current.addEventListener('change', listener)
  return () => current.removeEventListener('change', listener)
}

function readRefsWidth(): number {
  try {
    const saved = Number(localStorage.getItem(REFS_WIDTH_KEY))
    return saved > 0 ? clamp(saved, REFS_MIN, REFS_MAX) : REFS_DEFAULT
  } catch {
    return REFS_DEFAULT
  }
}

function saveRefsWidth(width: number): void {
  try {
    localStorage.setItem(REFS_WIDTH_KEY, String(width))
  } catch {
    // Not kept: the next session starts from the default.
  }
}

/** What a drag carries, shown on the label that follows the pointer. */
interface Ghost {
  /** A dragged branch keeps the look of its label; a dragged commit shows its summary. */
  branch: boolean
  text: string
  color: number
}

interface Press {
  pointerId: number
  x: number
  y: number
  /** Where the press began. */
  origin: Hit
  /** What a drag would carry, or null where a drag cannot start. */
  source: DragSource | null
}

interface ActiveDrag extends Ghost {
  pointerId: number
  source: DragSource
  x: number
  y: number
  target: DragTarget | null
}

/** The row a drag is over; `branch` names the label under the pointer, when there is one. */
interface Drop {
  sha: Sha
  branch: string | null
}

/** The latest data, for the code that runs between renders. */
interface Scene {
  layout: GraphScene['layout']
  wip: GraphScene['wip']
  worktrees: GraphScene['worktrees']
  count: number
  /** Index of the first commit row: after the worktrees' WIP rows and the working directory's. */
  rowOffset: number
  /** Where the lanes start. */
  originX: number
  messageX: number
  face: GraphScene['face']
}

export function CommitGraph({
  commits,
  layout,
  refsBySha,
  wip,
  selected,
  avatars,
  showDate,
  formatDate,
  onSelect,
  onSelectWip,
  worktrees = NO_WORKTREES,
  onSelectWorktree,
  onContext,
  onContextBranch,
  onContextTag,
  onDrop,
  onLoadMore,
  emptyState,
  className,
}: CommitGraphProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const ghostRef = useRef<HTMLSpanElement>(null)
  const sceneRef = useRef<Scene | null>(null)
  const frameRef = useRef(0)
  const autoscrollRef = useRef(0)
  const pressRef = useRef<Press | null>(null)
  const dragRef = useRef<ActiveDrag | null>(null)
  /** `onLoadMore` fires once per scroll gesture: it re-arms when new commits arrive. */
  const loadMoreRef = useRef({ armed: true, count: -1 })
  const [view, setView] = useState({ start: 0, end: 0 })
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const [drop, setDrop] = useState<Drop | null>(null)
  const [refsWidth, setRefsWidth] = useState(readRefsWidth)
  const baseId = useId()

  const count = commits.length
  const rowOffset = worktrees.length + (wip ? 1 : 0)
  const worktreeLanes = useMemo(() => worktrees.map((worktree) => ({ lane: worktree.lane, color: worktree.color })), [worktrees])
  const primary = selected.length > 0 ? selected[0] : undefined
  const indexOf = useMemo(() => new Map(commits.map((commit, index) => [commit.sha, index] as const)), [commits])
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const lanesWidth = laneAreaWidth(Math.max(layout.laneCount, wip ? wip.lane + 1 : 0, ...worktrees.map((worktree) => worktree.lane + 1)))

  // Columns are the same on every row: branches and tags, then the graph, then the
  // messages, which all start at one x.
  const graphX = refsWidth
  const labelRoom = refsWidth - REFS_PADDING * 2
  /** Length of the line from a row's labels to its node, measured from where the labels start. */
  const lineTo = (lane: number, radius: number) => graphX + laneCenter(lane) - radius - 2 - REFS_PADDING
  const messageX = graphX + Math.max(lanesWidth, GRAPH_MIN) + MESSAGE_GAP
  const dateRight = EDGE_PADDING
  const vars = {
    '--og-commit-graph-refs-x': `${REFS_PADDING}px`,
    '--og-commit-graph-refs-width': `${refsWidth}px`,
    '--og-commit-graph-graph-x': `${graphX}px`,
    '--og-commit-graph-message-x': `${messageX}px`,
    '--og-commit-graph-message-right': `${dateRight + (showDate ? DATE_WIDTH : 0)}px`,
    '--og-commit-graph-date-right': `${dateRight}px`,
  } as CSSProperties

  // The canvas is sized and drawn outside React, so catch up after every render.
  useLayoutEffect(() => {
    sceneRef.current = {
      layout,
      wip,
      worktrees: worktreeLanes,
      count,
      rowOffset,
      originX: graphX,
      messageX,
      face: (index) => {
        const author = commits[index]?.author
        return { avatarUrl: (author && avatars?.get(author.email.toLowerCase())) || undefined, initials: initialsOf(author?.name ?? '') }
      },
    }
    fitCanvas()
  })

  // Put the floating label under the pointer as soon as it appears.
  useLayoutEffect(() => {
    if (ghost) positionGhost()
  }, [ghost])

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const observer = new ResizeObserver(fitCanvas)
    observer.observe(element)
    const unwatch = watchResolution(fitCanvas)
    // Avatars arrive after the graph is first drawn.
    const unlisten = onAvatarLoad(requestDraw)
    return () => {
      observer.disconnect()
      unwatch()
      unlisten()
    }
  }, [])

  // Forget the pending frames too: under StrictMode the effects run again on the same refs.
  useEffect(
    () => () => {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = 0
      cancelAnimationFrame(autoscrollRef.current)
      autoscrollRef.current = 0
    },
    [],
  )

  /** Keep the viewport-sized canvas pinned to the top of the viewport, whatever has changed. */
  function fitCanvas() {
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    // The canvas lives at the top of the scrolled content; move it back as the content scrolls.
    canvas.style.transform = `translateY(${element.scrollTop}px)`
    syncRows()
    requestDraw()
  }

  /** Match the canvas to the viewport at the current pixel ratio, so lines stay crisp on any display. */
  function sizeCanvas() {
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    const { clientWidth, clientHeight } = element
    const ratio = window.devicePixelRatio || 1
    const pixels = Math.round(clientWidth * ratio)
    const lines = Math.round(clientHeight * ratio)
    if (canvas.width === pixels && canvas.height === lines) return
    canvas.width = pixels
    canvas.height = lines
    canvas.style.width = `${clientWidth}px`
    canvas.style.height = `${clientHeight}px`
  }

  function syncRows() {
    const element = scrollRef.current
    const scene = sceneRef.current
    if (!element || !scene) return
    const { scrollTop, clientHeight } = element
    const start = clamp(Math.floor(scrollTop / GRAPH_ROW_HEIGHT) - scene.rowOffset - OVERSCAN, 0, scene.count)
    const end = clamp(Math.ceil((scrollTop + clientHeight) / GRAPH_ROW_HEIGHT) - scene.rowOffset + OVERSCAN, 0, scene.count)
    setView((current) => (current.start === start && current.end === end ? current : { start, end }))
  }

  function requestDraw() {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      const element = scrollRef.current
      const canvas = canvasRef.current
      const scene = sceneRef.current
      if (!element || !canvas || !scene) return
      // Checked here, not only on resize: the pixel ratio changes when the window moves to another display.
      sizeCanvas()
      const context = canvas.getContext('2d')
      if (context) {
        drawGraph(context, {
          ...scene,
          width: element.clientWidth,
          height: element.clientHeight,
          scrollTop: element.scrollTop,
        })
      }
    })
  }

  function handleScroll() {
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    canvas.style.transform = `translateY(${element.scrollTop}px)`
    syncRows()
    requestDraw()
    // Fire when the end of the history comes close, once; scrolling away re-arms it.
    if (onLoadMore) {
      const state = loadMoreRef.current
      if (state.count !== count) {
        state.count = count
        state.armed = true
      }
      const zone = LOAD_MORE_ROWS * GRAPH_ROW_HEIGHT
      const remaining = element.scrollHeight - element.scrollTop - element.clientHeight
      if (remaining <= zone) {
        if (state.armed) {
          state.armed = false
          onLoadMore()
        }
      } else if (remaining > zone * 2) {
        state.armed = true
      }
    }
  }

  /** Report a selection. The first sha is the primary one. */
  function report(shas: readonly Sha[], event: SelectionEvent) {
    // Only pointer events carry coordinates, which tells a click from the arrow keys.
    onSelect(shas, shas[0], { ...event, source: 'clientX' in event ? 'pointer' : 'keyboard' })
  }

  /** Every row from the primary selection to `index`, primary first. */
  function rangeTo(index: number): Sha[] {
    if (primary === undefined) return [commits[index].sha]
    const anchor = indexOf.get(primary)
    if (anchor === undefined) return [commits[index].sha]
    const [from, to] = anchor < index ? [anchor, index] : [index, anchor]
    return [primary, ...commits.slice(from, to + 1).map((commit) => commit.sha).filter((sha) => sha !== primary)]
  }

  /** Plain click: select the row. Cmd/Ctrl: toggle it. Shift: the range from the primary row. */
  function clickRow(index: number, event: SelectionEvent) {
    const sha = commits[index].sha
    if (event.shiftKey) {
      report(rangeTo(index), event)
    } else if (event.metaKey || event.ctrlKey) {
      const others = selected.filter((other) => other !== sha)
      report(others.length === selected.length ? [sha, ...selected] : others, event)
    } else {
      report([sha], event)
    }
  }

  /**
   * The graph's keys: ↑/K and ↓/J move a row; with Shift they follow the branch, to
   * the first parent or back to the child that has this commit as its first parent; ⌘↑ and ⌘↓
   * (Ctrl elsewhere), or Home and End, go to the first and last rows.
   */
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (count === 0 || event.altKey) return
    const mod = MAC ? event.metaKey : event.ctrlKey
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
    const up = key === 'ArrowUp' || (key === 'k' && !mod)
    const down = key === 'ArrowDown' || (key === 'j' && !mod)
    const home = key === 'Home' || (mod && key === 'ArrowUp')
    const end = key === 'End' || (mod && key === 'ArrowDown')
    if (!up && !down && !home && !end) return
    // Other Ctrl and ⌘ combinations are the app's shortcuts.
    if ((event.metaKey || event.ctrlKey) && !home && !end) return
    event.preventDefault()
    const at = primary === undefined ? undefined : indexOf.get(primary)
    let target = 0
    if (home) target = 0
    else if (end) target = count - 1
    else if (at === undefined) target = 0
    else if (event.shiftKey) target = (down ? firstParentRow(at) : firstChildRow(at)) ?? at
    else target = down ? Math.min(count - 1, at + 1) : Math.max(0, at - 1)
    report([commits[target].sha], event)
    reveal(target)
  }

  /** The row of a commit's first parent, if it is loaded. */
  function firstParentRow(index: number): number | undefined {
    const parent = commits[index].parents[0]
    return parent === undefined ? undefined : indexOf.get(parent)
  }

  /** The nearest row above that has this commit as its first parent: the next commit along the branch. */
  function firstChildRow(index: number): number | undefined {
    const sha = commits[index].sha
    for (let row = index - 1; row >= 0; row--) if (commits[row].parents[0] === sha) return row
    return undefined
  }

  // A commit selected from elsewhere (a tag, a link, a blame, the fuzzy finder) is scrolled to, and
  // so is the selection when the graph comes back after a view over it is closed. Only a change of
  // the primary selection does this: more history loading in must not pull the list back.
  const revealedRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (primary === undefined || primary === revealedRef.current) return
    const index = indexOf.get(primary)
    if (index === undefined) return
    revealedRef.current = primary
    reveal(index)
  })

  /** Scroll just enough to bring a commit's row into view. */
  function reveal(index: number) {
    const element = scrollRef.current
    if (!element) return
    const top = (index + rowOffset) * GRAPH_ROW_HEIGHT
    // The first commit brings the WIP row above it along.
    const least = index === 0 ? 0 : top
    if (least < element.scrollTop) element.scrollTop = least
    else if (top + GRAPH_ROW_HEIGHT > element.scrollTop + element.clientHeight) {
      element.scrollTop = top + GRAPH_ROW_HEIGHT - element.clientHeight
    }
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault()
    const pressed = hit(event.target)
    // Branch and tag labels have their own menus; empty space, and the WIP row, count as no commit.
    if (pressed.sha && pressed.branch !== null && onContextBranch) onContextBranch(pressed.branch, pressed.sha, event)
    else if (pressed.sha && pressed.tag !== null && onContextTag) onContextTag(pressed.tag, pressed.sha, event)
    else onContext(pressed.sha, event)
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    pressRef.current = null
    // Only the primary pointer and its primary button start things.
    if (event.button !== 0 || !event.isPrimary || (MAC && event.ctrlKey && event.pointerType === 'mouse')) return
    const origin = hit(event.target)
    const source: DragSource | null =
      origin.sha && origin.branch !== null
        ? { kind: 'branch', name: origin.branch, sha: origin.sha }
        : origin.sha
          ? { kind: 'commit', sha: origin.sha }
          : null
    pressRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, origin, source }
    event.currentTarget.focus({ preventScroll: true })
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const active = dragRef.current
    if (active) {
      if (active.pointerId !== event.pointerId) return
      active.x = event.clientX
      active.y = event.clientY
      positionGhost()
      trackDropTarget()
      return
    }
    const press = pressRef.current
    if (!press || press.pointerId !== event.pointerId) return
    if ((event.buttons & 1) === 0) {
      pressRef.current = null
      return
    }
    const dx = event.clientX - press.x
    const dy = event.clientY - press.y
    // A press that travels is no longer a click. It starts a drag when it has something to carry.
    if (dx * dx + dy * dy <= DRAG_THRESHOLD * DRAG_THRESHOLD) return
    pressRef.current = null
    if (press.source) startDrag(event, press.source)
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const press = pressRef.current
    if (press?.pointerId === event.pointerId) {
      pressRef.current = null
      if (event.button !== 0) return
      // A click has to end on the row it began on.
      const index = press.origin.sha ? indexOf.get(press.origin.sha) : undefined
      const released = hit(event.target)
      if (press.origin.wip ? released.wip : index !== undefined && released.sha === press.origin.sha) {
        if (index === undefined) onSelectWip?.()
        else clickRow(index, event)
      }
      return
    }
    if (event.button === 0) finishDrag(true)
  }

  function startDrag(event: ReactPointerEvent<HTMLDivElement>, source: DragSource) {
    event.currentTarget.setPointerCapture(event.pointerId)
    const badge =
      source.kind === 'branch' ? refsBySha.get(source.sha)?.find((candidate) => candidate.name === source.name) : undefined
    const summary = commits[indexOf.get(source.sha) ?? 0]?.summary
    const label: Ghost = badge
      ? { branch: true, text: badge.name, color: badge.color }
      : { branch: false, text: summary || source.sha, color: 0 }
    dragRef.current = { ...label, pointerId: event.pointerId, source, x: event.clientX, y: event.clientY, target: null }
    setGhost(label)
    autoscrollRef.current = requestAnimationFrame(autoscroll)
  }

  /** End a drag: over a target when `commit` is set, as a cancellation otherwise. */
  function finishDrag(commit: boolean) {
    const active = dragRef.current
    if (!active) return
    dragRef.current = null
    cancelAnimationFrame(autoscrollRef.current)
    const element = scrollRef.current
    if (commit && element?.hasPointerCapture(active.pointerId)) element.releasePointerCapture(active.pointerId)
    setGhost(null)
    setDrop(null)
    if (commit && active.target) onDrop(active.source, active.target)
  }

  function positionGhost() {
    const active = dragRef.current
    const label = ghostRef.current
    if (active && label) label.style.transform = `translate(${active.x + 14}px, ${active.y + 18}px)`
  }

  /** Work out what the drag is over. Something dropped on itself does nothing, so it is no target. */
  function trackDropTarget() {
    const active = dragRef.current
    if (!active) return
    const under = hit(document.elementFromPoint(active.x, active.y))
    const target: DragTarget | null =
      under.sha && under.branch !== null
        ? { kind: 'branch', name: under.branch, sha: under.sha }
        : under.sha
          ? { kind: 'commit', sha: under.sha }
          : null
    active.target = target && !sameDrag(active.source, target) ? target : null
    const next: Drop | null = active.target
      ? { sha: active.target.sha, branch: active.target.kind === 'branch' ? active.target.name : null }
      : null
    setDrop((current) => (current?.sha === next?.sha && current?.branch === next?.branch ? current : next))
  }

  /** Runs every frame while dragging: scrolls when the pointer is near an edge. */
  function autoscroll() {
    const active = dragRef.current
    const element = scrollRef.current
    if (!active || !element) return
    const bounds = element.getBoundingClientRect()
    if (active.y >= bounds.top && active.y <= bounds.bottom) {
      // The closer to the edge, the faster.
      const fromTop = active.y - bounds.top
      const fromBottom = bounds.bottom - active.y
      let step = 0
      if (fromTop < AUTOSCROLL_EDGE) step = (-AUTOSCROLL_SPEED * (AUTOSCROLL_EDGE - fromTop)) / AUTOSCROLL_EDGE
      else if (fromBottom < AUTOSCROLL_EDGE) step = (AUTOSCROLL_SPEED * (AUTOSCROLL_EDGE - fromBottom)) / AUTOSCROLL_EDGE
      if (step !== 0) {
        const before = element.scrollTop
        element.scrollTop = before + step
        // Rows moved under a pointer that stayed still: look again.
        if (element.scrollTop !== before) trackDropTarget()
      }
    }
    autoscrollRef.current = requestAnimationFrame(autoscroll)
  }

  /** Drag the edge of the branch and tag column to resize it. */
  function handleResizeStart(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    const startX = event.clientX
    const startWidth = refsWidth
    let width = startWidth
    const move = (moved: PointerEvent) => {
      width = clamp(Math.round(startWidth + moved.clientX - startX), REFS_MIN, REFS_MAX)
      setRefsWidth(width)
    }
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      saveRefsWidth(width)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  function resetRefsWidth() {
    setRefsWidth(REFS_DEFAULT)
    saveRefsWidth(REFS_DEFAULT)
  }

  const empty = count === 0 && !wip && worktrees.length === 0
  // Only a rendered row can be the active one for assistive technology.
  const primaryIndex = primary === undefined ? undefined : indexOf.get(primary)
  const activeId =
    primary !== undefined && primaryIndex !== undefined && primaryIndex >= view.start && primaryIndex < view.end
      ? `${baseId}-${primary}`
      : undefined

  return (
    <div className={cx('og-commit-graph', ghost && 'og-commit-graph--dragging', className)} style={vars}>
      <div className="og-commit-graph__header" data-testid="commit-graph-header">
        <span className="og-commit-graph__heading og-commit-graph__heading--refs">Branch / Tag</span>
        <div
          className="og-commit-graph__resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the branch and tag column"
          aria-valuenow={refsWidth}
          aria-valuemin={REFS_MIN}
          aria-valuemax={REFS_MAX}
          data-testid="graph-refs-resize"
          onPointerDown={handleResizeStart}
          onDoubleClick={resetRefsWidth}
        />
        <span className="og-commit-graph__heading og-commit-graph__heading--graph">Graph</span>
        <span className="og-commit-graph__heading og-commit-graph__heading--message">Commit message</span>
        {showDate && <span className="og-commit-graph__heading og-commit-graph__heading--date">Date</span>}
      </div>
      <div
        ref={scrollRef}
        className="og-commit-graph__scroller"
        data-testid="commit-graph"
        tabIndex={0}
        role="listbox"
        aria-multiselectable="true"
        aria-activedescendant={activeId}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        onContextMenu={handleContextMenu}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          pressRef.current = null
          finishDrag(false)
        }}
        onLostPointerCapture={() => finishDrag(false)}
      >
        <div className="og-commit-graph__content" style={{ height: (count + rowOffset) * GRAPH_ROW_HEIGHT }}>
          <canvas ref={canvasRef} className="og-commit-graph__canvas" />
          {worktrees.map((worktree, index) => (
            <div
              key={worktree.path}
              className="og-graph-row og-graph-row--wip og-graph-row--worktree"
              data-testid="graph-worktree-wip"
              data-worktree={worktree.path}
              role="option"
              aria-selected={false}
              style={{ top: index * GRAPH_ROW_HEIGHT }}
              title={worktree.path}
              onClick={() => onSelectWorktree?.(worktree.path)}
            >
              <RefCell
                badges={[{ name: worktree.label, color: worktree.color, kind: 'local' }]}
                available={labelRoom}
                width={lineTo(worktree.lane, nodeRadius(1))}
                color={worktree.color}
              />
              <span className="og-graph-row__message og-graph-row__message--wip">
                {worktree.waiting && <Bell className="og-graph-row__bell" aria-label="Waiting for you" data-testid="worktree-waiting" />}
                <span className="og-graph-row__wip-box">// WIP</span>
                {worktree.changed > 0 && <span className="og-graph-row__worktree-changed">{worktree.changed} changed</span>}
                {worktree.status && <span className="og-graph-row__worktree-status og-truncate">{worktree.status}</span>}
              </span>
            </div>
          ))}
          {wip && (
            <div
              className={cx('og-graph-row og-graph-row--wip', wip.selected && 'og-graph-row--primary')}
              data-testid="graph-wip"
              data-wip=""
              role="option"
              aria-selected={Boolean(wip.selected)}
              style={{ top: worktrees.length * GRAPH_ROW_HEIGHT }}
            >
              <RefCell
                badges={[{ name: wip.label, color: wip.color, kind: 'local', current: true }]}
                available={labelRoom}
                width={lineTo(wip.lane, nodeRadius(1))}
                color={wip.color}
              />
              <span className="og-graph-row__message og-graph-row__message--wip">
                <span className="og-graph-row__wip-box">// WIP</span>
                {wip.changes && <WipChanges {...wip.changes} />}
              </span>
            </div>
          )}
          {commits.slice(view.start, view.end).map((commit, offset) => {
            const index = view.start + offset
            const state = commit.sha === primary ? 'primary' : selectedSet.has(commit.sha) ? 'selected' : 'none'
            return (
              <GraphRow
                key={commit.sha}
                id={`${baseId}-${commit.sha}`}
                top={(index + rowOffset) * GRAPH_ROW_HEIGHT}
                commit={commit}
                badges={refsBySha.get(commit.sha) ?? NO_BADGES}
                labelRoom={labelRoom}
                lineWidth={lineTo(layout.rows[index]?.lane ?? 0, nodeRadius(commit.parents.length))}
                lineColor={layout.rows[index] ? nodeColor(layout, index) : 0}
                nodeX={graphX + laneCenter(layout.rows[index]?.lane ?? 0)}
                avatarUrl={avatars?.get(commit.author.email.toLowerCase()) ?? undefined}
                state={state}
                drop={drop?.sha === commit.sha}
                dropBranch={drop?.sha === commit.sha ? drop.branch : null}
                showDate={showDate}
                formatDate={formatDate}
              />
            )
          })}
        </div>
        {empty && (
          <div className="og-commit-graph__empty">
            {emptyState ?? <EmptyState icon={GitBranch} title="No commits yet" />}
          </div>
        )}
        {ghost &&
          (ghost.branch ? (
            <span
              ref={ghostRef}
              className="og-graph-ref og-graph-ref--local og-graph-ref--floating"
              style={{ '--og-ref-color': `var(--branch-${ghost.color})` } as CSSProperties}
              aria-hidden
            >
              <span className="og-graph-ref__text">{ghost.text}</span>
            </span>
          ) : (
            <span ref={ghostRef} className="og-commit-graph__ghost" aria-hidden>
              {ghost.text}
            </span>
          ))}
      </div>
    </div>
  )
}

interface GraphRowProps {
  id: string
  top: number
  commit: Commit
  badges: readonly RefBadge[]
  /** Room for labels in the branch and tag column. */
  labelRoom: number
  /** Length of the line from the labels to the commit's node. */
  lineWidth: number
  /** Palette index of the commit's node. */
  lineColor: number
  /** Where the commit's node is, from the left of the row. */
  nodeX: number
  /** The author's avatar, where it is known. */
  avatarUrl?: string
  state: 'none' | 'selected' | 'primary'
  drop: boolean
  /** The branch label under a drag, when the drag is over this row. */
  dropBranch: string | null
  showDate: boolean
  formatDate: (commit: Commit) => string
}

/** Rows only render when their own data or state changes, not on every scroll. */
const GraphRow = memo(function GraphRow({
  id,
  top,
  commit,
  badges,
  labelRoom,
  lineWidth,
  lineColor,
  nodeX,
  avatarUrl,
  state,
  drop,
  dropBranch,
  showDate,
  formatDate,
}: GraphRowProps) {
  return (
    <div
      id={id}
      className={cx(
        'og-graph-row',
        state === 'selected' && 'og-graph-row--selected',
        state === 'primary' && 'og-graph-row--primary',
        drop && 'og-graph-row--drop',
      )}
      role="option"
      aria-selected={state !== 'none'}
      data-testid="graph-row"
      data-sha={commit.sha}
      style={{ top }}
    >
      {badges.length > 0 && (
        <RefCell badges={badges} available={labelRoom} width={lineWidth} color={lineColor} dropBranch={dropBranch} />
      )}
      {/* The node is drawn on the canvas; this is what the pointer finds over it, to say who wrote the commit. */}
      <span
        className="og-graph-row__node"
        data-testid="graph-node"
        data-tip={authorTip(commit)}
        data-tip-delay="150"
        data-avatar={avatarUrl}
        style={{ left: nodeX - NODE_HIT / 2 }}
      />
      <span className="og-graph-row__message">
        <span className="og-graph-row__summary">{commit.summary || '(no commit message)'}</span>
        {commit.body && <span className="og-graph-row__body">{inlineBody(commit.body)}</span>}
      </span>
      {showDate && <span className="og-graph-row__date">{formatDate(commit)}</span>}
    </div>
  )
})

/** Who wrote a commit and when, and who committed it when that is someone else. */
function authorTip(commit: Commit): string {
  const { author, committer } = commit
  const lines = [`${author.name} <${author.email}>`, `Authored ${fullDateTime(commit.authorDate)}`]
  if (committer.email !== author.email || committer.name !== author.name) {
    lines.push(`Committed by ${committer.name} <${committer.email}>, ${fullDateTime(commit.commitDate)}`)
  }
  return lines.join('\n')
}

/** A message's body on one line, after its summary: its lines joined with bars. */
function inlineBody(body: string): string {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' | ')
}

/** The working tree's changed files on its row, by kind. */
function WipChanges({ modified, added, deleted, conflicted }: NonNullable<WipRow['changes']>) {
  const counts = [
    { kind: 'conflicted', count: conflicted, icon: TriangleAlert, label: 'conflicted' },
    { kind: 'modified', count: modified, icon: Pencil, label: 'modified' },
    { kind: 'added', count: added, icon: Plus, label: 'added' },
    { kind: 'deleted', count: deleted, icon: Minus, label: 'deleted' },
  ].filter((entry) => entry.count > 0)
  return (
    <span className="og-graph-row__changes" data-testid="wip-changes">
      {counts.map(({ kind, count, icon: Icon, label }) => (
        <span key={kind} className={`og-graph-row__change og-graph-row__change--${kind}`} aria-label={`${count} ${label}`}>
          <Icon className="og-graph-row__change-icon" aria-hidden />
          {count}
        </span>
      ))}
    </span>
  )
}
