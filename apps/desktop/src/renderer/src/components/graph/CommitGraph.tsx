import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react'
import { Bell, GitBranch, Minus, Pencil, Plus, TriangleAlert } from 'lucide-react'
import type { Commit, Sha } from '@opengit/core'
import { COMPACT_GRAPH_LAYOUT, DEFAULT_GRAPH_LAYOUT, visibleGraphColumnCount, type GraphColumnKey, type GraphLayoutPreset } from '@shared/settings'
import { cx } from '@renderer/util/cx'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { EmptyState } from '@renderer/ui/Misc'
import { fullDateTime, shortSha } from '@renderer/util/format'
import { CommitMessagePopover } from './CommitMessagePopover'
import { createMessageHoverController, type MessageHoverController, type PopoverAnchor } from './graphMessagePopover'
import { GRAPH_ROW_HEIGHT, drawGraph, initialsOf, laneAreaWidth, laneCenter, nodeColor, nodeRadius, onAvatarLoad, planGraphRows, type GraphRowPlan, type GraphScene } from './graphDraw'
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
const AUTHOR_WIDTH = 140
const DATE_WIDTH = 130
const SHA_WIDTH = 72
const COL_GAP = 12
const EDGE_PADDING = 12
/** Size of the area over a node that shows who wrote the commit. */
const NODE_HIT = 22
const COMPACT_NODE_HIT = 16
/** Room between the labels and the resize divider of their column. */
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
const MORE_REFS = '.og-graph-row__more'

/** On macOS a Ctrl-click opens the context menu, like a right click. */
const MAC = /mac/i.test(navigator.platform)

const GRAPH_COLUMN_MENU: readonly { key: GraphColumnKey; label: string }[] = [
  { key: 'showRefs', label: 'Branch / Tag' },
  { key: 'showGraph', label: 'Graph' },
  { key: 'showMessage', label: 'Commit message' },
  { key: 'showAuthor', label: 'Author' },
  { key: 'showDate', label: 'Date / Time' },
  { key: 'showSha', label: 'Sha' },
]

/** Build the column visibility & layout preset menu items for the commit graph header. */
export function graphHeaderMenuItems(
  layout: GraphLayoutPreset,
  actions: {
    onChange: (patch: Partial<GraphLayoutPreset>) => void
    resetRefsWidth: () => void
    onPreferences?: () => void
  },
): MenuItem[] {
  const visibleCount = visibleGraphColumnCount(layout)
  return [
    ...GRAPH_COLUMN_MENU.map(({ key, label }) => {
      const shown = layout[key]
      return {
        label,
        checked: shown,
        disabled: shown && visibleCount <= 1,
        onSelect: () => actions.onChange({ [key]: !shown }),
      }
    }),
    { type: 'separator' },
    {
      label: 'Compact graph column',
      checked: layout.compactGraph,
      onSelect: () => actions.onChange({ compactGraph: !layout.compactGraph }),
    },
    { type: 'separator' },
    {
      label: 'Reset columns to default layout',
      onSelect: () => {
        actions.resetRefsWidth()
        actions.onChange(DEFAULT_GRAPH_LAYOUT)
      },
    },
    {
      label: 'Reset columns to compact layout',
      onSelect: () => {
        actions.resetRefsWidth()
        actions.onChange(COMPACT_GRAPH_LAYOUT)
      },
    },
    ...(actions.onPreferences
      ? [{ type: 'separator' as const }, { label: 'Commit graph preferences…', onSelect: actions.onPreferences }]
      : []),
  ]
}

/** What is under the pointer: the commit row, worktree WIP row, and the branch or tag label when there is one. */
interface Hit {
  sha: Sha | null
  wip: boolean
  worktree: string | null
  stash: number | null
  branch: string | null
  branchKind: 'local' | 'remote' | null
  tag: string | null
  more: boolean
}

function hit(target: EventTarget | null): Hit {
  const element = target instanceof Element ? target : null
  const row = element?.closest<HTMLElement>('[data-sha], [data-wip], [data-worktree]') ?? null
  const sha = row?.dataset.sha ?? null
  const stashAttr = row?.dataset.graphStash
  const stash = stashAttr !== undefined && stashAttr !== '' ? Number(stashAttr) : null
  const branchEl = sha ? (element?.closest<HTMLElement>(BRANCH_LABEL) ?? null) : null
  const refKind = branchEl?.dataset.refKind
  return {
    sha,
    wip: row?.hasAttribute('data-wip') ?? false,
    worktree: row?.dataset.worktree ?? null,
    stash,
    branch: branchEl?.dataset.refName ?? null,
    branchKind: refKind === 'local' || refKind === 'remote' ? refKind : null,
    tag: sha ? (element?.closest<HTMLElement>(TAG_LABEL)?.dataset.refName ?? null) : null,
    more: Boolean(sha && element?.closest(MORE_REFS)),
  }
}

function commitMessageAt(target: EventTarget | null): { sha: Sha; element: HTMLElement } | null {
  const element = target instanceof Element ? target.closest<HTMLElement>('[data-commit-message]') : null
  const sha = element?.closest<HTMLElement>('[data-sha]')?.dataset.sha ?? null
  return element && sha ? { sha, element } : null
}

interface HoverTarget {
  sha: Sha
  element: HTMLElement
  pointerX: number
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
  plan: GraphRowPlan<WorktreeWipRow>
  /** Total number of visual rows (commits + current WIP + inline worktree WIP rows). */
  totalRows: number
  /** Where the lanes start. */
  originX: number
  messageX: number
  showGraph: boolean
  compact: boolean
  face: GraphScene['face']
}

export function CommitGraph({
  commits,
  layout,
  refsBySha,
  stashesBySha,
  wip,
  selected,
  revealRequest = 0,
  avatars,
  showRefs = true,
  showGraph = true,
  showMessage = true,
  showAuthor = false,
  showDate,
  showSha = false,
  compact = false,
  formatDate,
  onSelect,
  onSelectWip,
  worktrees = NO_WORKTREES,
  onSelectWorktree,
  onContextHeader,
  onContext,
  onContextBranch,
  onDoubleClickBranch,
  onContextTag,
  onContextWorktree,
  onDrop,
  onLoadMore,
  emptyState,
  scrollResetKey,
  searchMatches,
  className,
}: CommitGraphProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const ghostRef = useRef<HTMLSpanElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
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
  const [dragOverflowSha, setDragOverflowSha] = useState<Sha | null>(null)
  const [messagePopover, setMessagePopover] = useState<{ sha: Sha; anchor: PopoverAnchor; pointerX: number } | null>(null)
  const [selectedWorktree, setSelectedWorktree] = useState<string | null>(null)
  const [refsWidth, setRefsWidth] = useState(readRefsWidth)
  const baseId = useId()

  const count = commits.length
  const plan = useMemo(() => planGraphRows(layout, wip, worktrees), [layout, wip, worktrees])
  const totalRows = plan.rows.length
  const primary = selected.length > 0 ? selected[0] : undefined
  const searchActive = searchMatches !== undefined
  const indexOf = useMemo(() => new Map(commits.map((commit, index) => [commit.sha, index] as const)), [commits])
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const lanesWidth = laneAreaWidth(plan.laneCount, compact)
  const nodeHit = compact ? COMPACT_NODE_HIT : NODE_HIT
  const commitLookupRef = useRef({ commits, indexOf })
  commitLookupRef.current = { commits, indexOf }
  const hoverRef = useRef<MessageHoverController<HoverTarget> | null>(null)
  if (!hoverRef.current) {
    hoverRef.current = createMessageHoverController<HoverTarget>({
      onOpen: (target) => {
        const ui = useUi.getState()
        if (dragRef.current || pressRef.current || ui.menu || ui.dialog || !target.element.isConnected) return false
        const { commits: currentCommits, indexOf: currentIndexOf } = commitLookupRef.current
        const index = currentIndexOf.get(target.sha)
        const commit = index === undefined ? undefined : currentCommits[index]
        if (!commit || !(commit.message.trim() || commit.summary.trim())) return false
        const rect = target.element.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        setMessagePopover({
          sha: target.sha,
          anchor: { left: rect.left, top: rect.top, bottom: rect.bottom },
          pointerX: target.pointerX,
        })
        return true
      },
      onClose: () => setMessagePopover(null),
    })
  }

  // Columns are the same on every row: branches and tags, then the graph, then the
  // messages, followed by optional right-aligned author, date and SHA columns.
  const graphX = showRefs ? refsWidth : EDGE_PADDING - 8
  const labelRoom = refsWidth - EDGE_PADDING - REFS_PADDING
  /** Length of the line from a row's labels to its node, measured from where the labels start. */
  const lineTo = (lane: number, radius: number) => graphX + laneCenter(lane, compact) - radius - 2 - EDGE_PADDING
  const messageX = showGraph ? graphX + Math.max(lanesWidth, GRAPH_MIN) + MESSAGE_GAP : showRefs ? refsWidth + EDGE_PADDING : EDGE_PADDING
  let rightCursor = EDGE_PADDING
  const shaRight = rightCursor
  if (showSha) rightCursor += SHA_WIDTH + COL_GAP
  const dateRight = rightCursor
  if (showDate) rightCursor += DATE_WIDTH + COL_GAP
  const authorRight = rightCursor
  if (showAuthor) rightCursor += AUTHOR_WIDTH + COL_GAP
  const messageRight = rightCursor
  const vars = {
    '--og-commit-graph-refs-x': `${EDGE_PADDING}px`,
    '--og-commit-graph-refs-width': `${labelRoom}px`,
    '--og-commit-graph-graph-x': `${graphX}px`,
    '--og-commit-graph-message-x': `${messageX}px`,
    '--og-commit-graph-message-right': `${messageRight}px`,
    '--og-commit-graph-author-right': `${authorRight}px`,
    '--og-commit-graph-date-right': `${dateRight}px`,
    '--og-commit-graph-sha-right': `${shaRight}px`,
  } as CSSProperties

  // Changing the active filter/view (such as typing a commit search) returns to the top of the list.
  useLayoutEffect(() => {
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    canvas.style.transform = 'translateY(0px)'
    element.scrollTop = 0
  }, [scrollResetKey])

  // The canvas is sized and drawn outside React, so catch up after every render.
  useLayoutEffect(() => {
    sceneRef.current = {
      layout,
      wip,
      plan,
      totalRows,
      originX: graphX,
      messageX,
      showGraph,
      compact,
      face: (index) => {
        const author = commits[index]?.author
        return { avatarUrl: (author && avatars?.get(author.email.toLowerCase())) || undefined, initials: initialsOf(author?.name ?? '') }
      },
    }
    fitCanvas()
  })

  useEffect(() => {
    if (selected.length > 0 || wip?.selected) setSelectedWorktree(null)
  }, [selected, wip?.selected])

  useEffect(() => {
    if (selectedWorktree && !worktrees.some((worktree) => worktree.path === selectedWorktree)) {
      setSelectedWorktree(null)
    }
  }, [selectedWorktree, worktrees])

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
      hoverRef.current?.dispose()
    },
    [],
  )

  useEffect(() => {
    if (messagePopover && !indexOf.has(messagePopover.sha)) {
      hoverRef.current?.dismiss()
    }
  }, [messagePopover, indexOf])

  useEffect(() => {
    return useUi.subscribe((state) => {
      if (state.menu || state.dialog) hoverRef.current?.dismiss()
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hoverRef.current?.dismiss()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && popoverRef.current?.contains(event.target)) return
      hoverRef.current?.dismiss()
    }
    const onBlur = () => hoverRef.current?.dismiss()
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  /** Maximum valid scroll offset for the current row count. */
  function maxScrollTop(element: HTMLDivElement): number {
    const rows = sceneRef.current?.totalRows ?? 0
    return Math.max(0, rows * GRAPH_ROW_HEIGHT - element.clientHeight)
  }

  /** Keep the viewport-sized canvas pinned to the top of the viewport, whatever has changed. */
  function fitCanvas() {
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    // Clamp before setting scrollTop so the translated canvas never props scrollHeight open when rows shrink.
    const top = Math.min(element.scrollTop, maxScrollTop(element))
    canvas.style.transform = `translateY(${top}px)`
    if (element.scrollTop !== top) element.scrollTop = top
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
    const start = clamp(Math.floor(scrollTop / GRAPH_ROW_HEIGHT) - OVERSCAN, 0, scene.totalRows)
    const end = clamp(Math.ceil((scrollTop + clientHeight) / GRAPH_ROW_HEIGHT) + OVERSCAN, 0, scene.totalRows)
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
      if (!context) return
      if (!scene.showGraph) {
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        return
      }
      drawGraph(context, {
        ...scene,
        width: element.clientWidth,
        height: element.clientHeight,
        scrollTop: element.scrollTop,
      })
    })
  }

  function handleScroll() {
    hoverRef.current?.dismiss()
    const element = scrollRef.current
    const canvas = canvasRef.current
    if (!element || !canvas) return
    const top = Math.min(element.scrollTop, maxScrollTop(element))
    canvas.style.transform = `translateY(${top}px)`
    syncRows()
    requestDraw()
    if (dragRef.current) trackDropTarget()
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
    hoverRef.current?.dismiss()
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

  // A commit selected from elsewhere (a branch, a tag, a link, a blame, the fuzzy finder) is scrolled to, and
  // so is the selection when the graph comes back after a view over it is closed. Only a change of
  // the primary selection or an explicit reveal request does this: more history loading in must not pull the list back.
  const revealedRef = useRef<{ sha: Sha | undefined; request: number }>({ sha: undefined, request: 0 })
  useEffect(() => {
    const requested = revealRequest !== revealedRef.current.request
    if (primary === undefined || (!requested && primary === revealedRef.current.sha)) return
    const index = indexOf.get(primary)
    if (index === undefined) return
    const element = scrollRef.current
    if (!element || element.clientHeight === 0) return
    revealedRef.current = { sha: primary, request: revealRequest }
    reveal(index, requested ? 'center' : 'nearest')
  })

  /** Scroll to bring a commit's row into view, either minimally or centred in the viewport. */
  function reveal(index: number, align: 'nearest' | 'center' = 'nearest') {
    const element = scrollRef.current
    if (!element) return
    const displayIndex = plan.commitDisplayRow[index] ?? index
    const top = displayIndex * GRAPH_ROW_HEIGHT
    const maxScroll = Math.max(0, totalRows * GRAPH_ROW_HEIGHT - element.clientHeight)
    let nextTop = element.scrollTop
    if (align === 'center') {
      // The first commit brings any WIP row above it along.
      nextTop = index === 0 ? 0 : clamp(Math.round(top - (element.clientHeight - GRAPH_ROW_HEIGHT) / 2), 0, maxScroll)
    } else {
      // The first commit brings any WIP row above it along.
      const least = index === 0 ? 0 : top
      if (least < element.scrollTop) nextTop = least
      else if (top + GRAPH_ROW_HEIGHT > element.scrollTop + element.clientHeight) {
        nextTop = top + GRAPH_ROW_HEIGHT - element.clientHeight
      }
    }
    if (nextTop !== element.scrollTop) {
      element.scrollTop = nextTop
      fitCanvas()
    }
  }

  function handleHeaderContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    if (!onContextHeader) return
    hoverRef.current?.dismiss()
    event.preventDefault()
    onContextHeader(event, { resetRefsWidth })
  }

  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    hoverRef.current?.dismiss()
    event.preventDefault()
    const pressed = hit(event.target)
    // Branch, tag and worktree WIP rows have their own menus; empty space, and the WIP row, count as no commit.
    if (pressed.sha && pressed.branch !== null && onContextBranch) onContextBranch(pressed.branch, pressed.sha, event)
    else if (pressed.sha && pressed.tag !== null && onContextTag) onContextTag(pressed.tag, pressed.sha, event)
    else if (pressed.worktree !== null && onContextWorktree) onContextWorktree(pressed.worktree, event)
    else onContext(pressed.sha, event)
  }

  function handleDoubleClick(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.target instanceof Element && event.target.closest('[data-pull-request], button')) return
    hoverRef.current?.dismiss()
    const pressed = hit(event.target)
    if (pressed.sha && pressed.branch !== null && pressed.branchKind === 'local') {
      onDoubleClickBranch?.(pressed.branch, pressed.sha)
    } else if (pressed.worktree !== null) {
      onSelectWorktree?.(pressed.worktree)
    }
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    hoverRef.current?.dismiss()
    pressRef.current = null
    // Only the primary pointer and its primary button start things.
    if (event.button !== 0 || !event.isPrimary || (MAC && event.ctrlKey && event.pointerType === 'mouse')) return
    const origin = hit(event.target)
    const source: DragSource | null =
      origin.sha && origin.branch !== null
        ? { kind: 'branch', name: origin.branch, sha: origin.sha }
        : origin.sha && origin.stash === null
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
    if (press && press.pointerId === event.pointerId) {
      if ((event.buttons & 1) === 0) {
        pressRef.current = null
      } else {
        const dx = event.clientX - press.x
        const dy = event.clientY - press.y
        // A press that travels is no longer a click. It starts a drag when it has something to carry.
        if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) {
          pressRef.current = null
          if (press.source) startDrag(event, press.source)
        }
        return
      }
    }
    if (dragRef.current || pressRef.current || event.buttons !== 0 || event.pointerType === 'touch') {
      hoverRef.current?.dismiss()
      return
    }
    const target = commitMessageAt(event.target)
    hoverRef.current?.pointerMove(
      target?.sha ?? null,
      event.clientX,
      event.clientY,
      target ? { sha: target.sha, element: target.element, pointerX: event.clientX } : null,
    )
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
    hoverRef.current?.dismiss()
    const badge =
      source.kind === 'branch' ? refsBySha.get(source.sha)?.find((candidate) => candidate.name === source.name) : undefined
    const summary = commits[indexOf.get(source.sha) ?? 0]?.summary
    const label: Ghost = badge
      ? { branch: true, text: badge.name, color: badge.color }
      : { branch: false, text: summary || source.sha, color: 0 }
    dragRef.current = { ...label, pointerId: event.pointerId, source, x: event.clientX, y: event.clientY, target: null }
    // Read the initial hover target before setPointerCapture suppresses CSS :hover on descendants.
    trackDropTarget()
    event.currentTarget.setPointerCapture(event.pointerId)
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
    setDragOverflowSha(null)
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
    const nextOverflow = under.more ? under.sha : null
    setDragOverflowSha((current) => (current === nextOverflow ? current : nextOverflow))
    const target: DragTarget | null =
      under.sha && under.branch !== null
        ? { kind: 'branch', name: under.branch, sha: under.sha }
        : under.sha && under.stash === null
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

  const empty = totalRows === 0
  const popoverIndex = messagePopover ? indexOf.get(messagePopover.sha) : undefined
  const popoverCommit = popoverIndex === undefined ? undefined : commits[popoverIndex]
  const popoverStash = popoverCommit ? stashesBySha?.get(popoverCommit.sha) : undefined
  const popoverTarget =
    popoverCommit && popoverStash
      ? { ...popoverCommit, summary: popoverStash.message, message: popoverStash.message, body: '' }
      : popoverCommit
  // Only a rendered row can be the active one for assistive technology.
  const primaryIndex = primary === undefined ? undefined : indexOf.get(primary)
  const primaryDisplay = primaryIndex === undefined ? undefined : plan.commitDisplayRow[primaryIndex]
  const activeId =
    primary !== undefined && primaryDisplay !== undefined && primaryDisplay >= view.start && primaryDisplay < view.end
      ? `${baseId}-${primary}`
      : undefined

  return (
    <div
      className={cx('og-commit-graph', compact && 'og-commit-graph--compact', ghost && 'og-commit-graph--dragging', className)}
      data-compact={compact ? 'true' : undefined}
      style={vars}
    >
      <div className="og-commit-graph__header" data-testid="commit-graph-header" onContextMenu={handleHeaderContextMenu}>
        {showRefs && (
          <>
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
          </>
        )}
        {showGraph && <span className="og-commit-graph__heading og-commit-graph__heading--graph">Graph</span>}
        {showMessage && <span className="og-commit-graph__heading og-commit-graph__heading--message">Commit message</span>}
        {showAuthor && <span className="og-commit-graph__heading og-commit-graph__heading--author">Author</span>}
        {showDate && <span className="og-commit-graph__heading og-commit-graph__heading--date">Date</span>}
        {showSha && <span className="og-commit-graph__heading og-commit-graph__heading--sha">SHA</span>}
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
        onDoubleClick={handleDoubleClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={(event) => {
          hoverRef.current?.pointerLeaveTrigger(
            Boolean(event.relatedTarget instanceof Node && popoverRef.current?.contains(event.relatedTarget)),
          )
        }}
        onPointerCancel={() => {
          pressRef.current = null
          finishDrag(false)
        }}
        onLostPointerCapture={() => finishDrag(false)}
      >
        <div className="og-commit-graph__content" style={{ height: totalRows * GRAPH_ROW_HEIGHT }}>
          <canvas ref={canvasRef} className="og-commit-graph__canvas" />
          {plan.rows.slice(view.start, view.end).map((entry, offset) => {
            const displayIndex = view.start + offset
            const top = displayIndex * GRAPH_ROW_HEIGHT
            if (entry.kind === 'worktree') {
              const { worktree } = entry
              const active = selectedWorktree === worktree.path
              return (
                <div
                  key={`wt:${worktree.path}`}
                  className={cx(
                    'og-graph-row og-graph-row--wip og-graph-row--worktree',
                    active && 'og-graph-row--primary',
                    searchActive && 'og-graph-row--dimmed',
                  )}
                  data-testid="graph-worktree-wip"
                  data-worktree={worktree.path}
                  data-search-match={searchActive ? 'false' : undefined}
                  role="option"
                  aria-selected={active}
                  style={{ top }}
                  data-tip={worktree.path}
                  onClick={() => setSelectedWorktree((current) => (current === worktree.path ? null : worktree.path))}
                >
                  <span className="og-graph-row__message og-graph-row__message--wip">
                    {worktree.waiting && <Bell className="og-graph-row__bell" aria-label="Waiting for you" data-testid="worktree-waiting" />}
                    <span className="og-graph-row__wip-box">// WIP</span>
                    {worktree.changes ? (
                      <WipChanges {...worktree.changes} />
                    ) : (
                      worktree.changed > 0 && <span className="og-graph-row__worktree-changed">{worktree.changed} changed</span>
                    )}
                    <span className="og-graph-row__worktree-on">on {worktree.label}</span>
                    {worktree.status && <span className="og-graph-row__worktree-status og-truncate">· {worktree.status}</span>}
                    <button
                      type="button"
                      className="og-graph-row__open-worktree"
                      data-testid="open-worktree"
                      onPointerDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        onSelectWorktree?.(worktree.path)
                      }}
                    >
                      Open Worktree
                    </button>
                  </span>
                </div>
              )
            }
            if (entry.kind === 'wip' && wip) {
              return (
                <div
                  key="wip"
                  className={cx(
                    'og-graph-row og-graph-row--wip',
                    wip.selected && 'og-graph-row--primary',
                    searchActive && 'og-graph-row--dimmed',
                  )}
                  data-testid="graph-wip"
                  data-wip=""
                  data-search-match={searchActive ? 'false' : undefined}
                  role="option"
                  aria-selected={Boolean(wip.selected)}
                  style={{ top }}
                >
                  {showRefs && (
                    <RefCell
                      badges={[{ name: wip.label, color: wip.color, kind: 'local', current: true }]}
                      available={labelRoom}
                      width={showGraph ? lineTo(wip.lane, nodeRadius(1, compact)) : labelRoom}
                      color={wip.color}
                      showConnector={showGraph}
                    />
                  )}
                  <span className="og-graph-row__message og-graph-row__message--wip">
                    <span className="og-graph-row__wip-box">// WIP</span>
                    {wip.changes && <WipChanges {...wip.changes} />}
                    {wip.note && <span className="og-muted">{wip.note}</span>}
                  </span>
                </div>
              )
            }
            if (entry.kind !== 'commit') return null
            const index = entry.commitIndex
            const commit = commits[index]
            if (!commit) return null
            const state = commit.sha === primary ? 'primary' : selectedSet.has(commit.sha) ? 'selected' : 'none'
            const searchState = !searchActive ? 'none' : searchMatches.has(commit.sha) ? 'match' : 'dimmed'
            return (
              <GraphRow
                key={commit.sha}
                id={`${baseId}-${commit.sha}`}
                top={top}
                commit={commit}
                stash={stashesBySha?.get(commit.sha)}
                badges={refsBySha.get(commit.sha) ?? NO_BADGES}
                labelRoom={labelRoom}
                lane={layout.rows[index]?.lane ?? 0}
                lineWidth={lineTo(layout.rows[index]?.lane ?? 0, nodeRadius(commit.parents.length, compact))}
                lineColor={layout.rows[index] ? nodeColor(layout, index) : 0}
                nodeX={graphX + laneCenter(layout.rows[index]?.lane ?? 0, compact)}
                nodeHit={nodeHit}
                avatarUrl={avatars?.get(commit.author.email.toLowerCase()) ?? undefined}
                state={state}
                searchState={searchState}
                drop={drop?.sha === commit.sha}
                dropBranch={drop?.sha === commit.sha ? drop.branch : null}
                overflowOpen={dragOverflowSha === commit.sha}
                showRefs={showRefs}
                showGraph={showGraph}
                showMessage={showMessage}
                showAuthor={showAuthor}
                showDate={showDate}
                showSha={showSha}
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
              style={{
                '--og-ref-color': `var(--branch-${ghost.color})`,
                '--og-ref-color-dark': `var(--branch-${ghost.color}-dark)`,
              } as CSSProperties}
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
      {popoverTarget && messagePopover && (
        <CommitMessagePopover
          commit={popoverTarget}
          anchor={messagePopover.anchor}
          pointerX={messagePopover.pointerX}
          popoverRef={popoverRef}
          onPointerEnter={() => hoverRef.current?.pointerEnterPopover()}
          onPointerLeave={(event) => {
            const next = commitMessageAt(event.relatedTarget)
            hoverRef.current?.pointerLeavePopover(next?.sha === messagePopover.sha)
          }}
        />
      )}
    </div>
  )
}

interface GraphRowProps {
  id: string
  top: number
  commit: Commit
  stash?: { index: number; message: string }
  badges: readonly RefBadge[]
  /** Room for labels in the branch and tag column. */
  labelRoom: number
  /** Lane index of the commit's node. */
  lane: number
  /** Length of the line from the labels to the commit's node. */
  lineWidth: number
  /** Palette index of the commit's node. */
  lineColor: number
  /** Where the commit's node is, from the left of the row. */
  nodeX: number
  /** Diameter of the pointer hit target over the node. */
  nodeHit: number
  /** The author's avatar, where it is known. */
  avatarUrl?: string
  state: 'none' | 'selected' | 'primary'
  searchState: 'none' | 'match' | 'dimmed'
  drop: boolean
  /** The branch label under a drag, when the drag is over this row. */
  dropBranch: string | null
  /** Whether the "+N" overflow list is open while dragging over it. */
  overflowOpen: boolean
  showRefs: boolean
  showGraph: boolean
  showMessage: boolean
  showAuthor: boolean
  showDate: boolean
  showSha: boolean
  formatDate: (commit: Commit) => string
}

/** Rows only render when their own data or state changes, not on every scroll. */
const GraphRow = memo(function GraphRow({
  id,
  top,
  commit,
  stash,
  badges,
  labelRoom,
  lane,
  lineWidth,
  lineColor,
  nodeX,
  nodeHit,
  avatarUrl,
  state,
  searchState,
  drop,
  dropBranch,
  overflowOpen,
  showRefs,
  showGraph,
  showMessage,
  showAuthor,
  showDate,
  showSha,
  formatDate,
}: GraphRowProps) {
  return (
    <div
      id={id}
      className={cx(
        'og-graph-row',
        stash && 'og-graph-row--stash',
        state === 'selected' && 'og-graph-row--selected',
        state === 'primary' && 'og-graph-row--primary',
        searchState === 'match' && 'og-graph-row--search-match',
        searchState === 'dimmed' && 'og-graph-row--dimmed',
        drop && 'og-graph-row--drop',
      )}
      role="option"
      aria-selected={state !== 'none'}
      data-testid="graph-row"
      data-sha={commit.sha}
      data-search-match={searchState === 'none' ? undefined : searchState === 'match' ? 'true' : 'false'}
      data-graph-stash={stash?.index}
      data-lane={lane}
      style={{ top }}
    >
      {showRefs && badges.length > 0 && (
        <RefCell
          badges={badges}
          available={labelRoom}
          width={showGraph ? lineWidth : labelRoom}
          color={lineColor}
          showConnector={showGraph}
          dropBranch={dropBranch}
          overflowOpen={overflowOpen}
        />
      )}
      {/* The node is drawn on the canvas; this is what the pointer finds over it, to say who wrote the commit. */}
      {showGraph && (
        <span
          className={cx('og-graph-row__node', stash && 'og-graph-row__node--stash')}
          data-testid="graph-node"
          data-tip={stash ? 'Stash' : authorTip(commit)}
          data-tip-delay="150"
          data-avatar={stash ? undefined : avatarUrl}
          style={{ left: nodeX - nodeHit / 2 }}
        />
      )}
      {showMessage && (
        <span className="og-graph-row__message" data-commit-message="">
          {stash ? (
            <span className="og-graph-row__summary">{stash.message || commit.summary || '(no stash message)'}</span>
          ) : (
            <>
              <span className="og-graph-row__summary">{commit.summary || '(no commit message)'}</span>
              {commit.body && <span className="og-graph-row__body">{inlineBody(commit.body)}</span>}
            </>
          )}
        </span>
      )}
      {showAuthor && (
        <span className="og-graph-row__author" data-testid="graph-author" data-tip={authorTip(commit)} data-tip-delay="150">
          {commit.author.name}
        </span>
      )}
      {showDate && (
        <span className="og-graph-row__date" data-testid="graph-date">
          {formatDate(commit)}
        </span>
      )}
      {showSha && (
        <span className="og-graph-row__sha" data-testid="graph-sha" data-tip={commit.sha} data-tip-delay="150">
          {shortSha(commit.sha)}
        </span>
      )}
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
