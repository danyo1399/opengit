import {
  ArrowDownFromLine,
  ArrowUpFromLine,
  Binary,
  Copy,
  FileDiff as FileDiffIcon,
  ImageOff,
  MessageSquarePlus,
  Minus,
  Plus,
  RotateCcw,
  Search,
  UnfoldVertical,
} from 'lucide-react'
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  ClipboardEvent as ReactClipboardEvent,
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  WheelEvent as ReactWheelEvent,
} from 'react'
import type { DiffLine, FileDiff, LineSelection } from '@opengit/core'
import { copyText } from '@renderer/state/actions/repository'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { sameDiff } from '@renderer/util/diff'
import { platform } from '@renderer/util/platform'
import {
  buildDiffChatSelection,
  cellIntersectsRange,
  extractDomSelectedText,
  extractDomSelection,
  extractDomSelectionDetails,
  extractDomTouchedLines,
  hoveredLineAt,
  resolveContextTarget,
  resolveRowChatTarget,
  sameSelection,
  selectedLinesText,
  selectionToLineSelections,
  type HoveredLine,
} from './diffActions'
import type { DiffLayout, DiffViewProps, HunkActions } from './diffTypes'
import { highlightHunk, lookupHighlight } from './diffHighlight'
import { isHighlightingReady, languageForPath, subscribeHighlighting, type SyntaxToken } from './highlight'
import {
  applyGapExpansion,
  buildModel,
  changeBlocks,
  changeMarkers,
  coalesceMarkers,
  columnWidth,
  computeGaps,
  EXPAND_STEP,
  formatRange,
  itemForNewLine,
  lineColumns,
  markerBand,
  nearestChangeAt,
  NO_RANGE,
  placeRows,
  scrollTopForChange,
  segments,
  spacerHeights,
  stepChangeIndex,
  visibleRange,
  wordMarks,
  wrapColumns,
  type ChangeBlock,
  type ChangeMarker,
  type DiffModel,
  type GapBar,
  type GapExpansion,
  type HunkModel,
  type ItemRange,
  type Mark,
  type RowModel,
  type Segment,
  type Side,
} from './diffModel'
import { DiffFindBar } from './DiffFindBar'
import {
  diffCellMatchKey,
  diffMatchesByCell,
  findDiffMatches,
  INITIAL_DIFF_FIND_STATE,
  nearestDiffMatchIndex,
  scrollTopForMatch,
  searchMarkerSpans,
  stepDiffMatchIndex,
  type DiffFindState,
  type DiffSearchMatch,
  type DiffSearchResult,
  type SearchMarkerSpan,
  type SearchSpan,
} from './diffSearch'
import './DiffView.css'

/** Picked lines by hunk; the numbers are indices into `hunk.lines`. */
type Selection = Map<number, Set<number>>

/** A changed line of a hunk. */
type LineRef = readonly [number, number]

/** Where the pointer is: a row, and the side of it when both sides hold a line. */
interface Spot {
  hunk: number
  row: number
  side: Side | 'both'
}

/** A selection in the making: the line the button went down on and what was picked before. */
interface Drag {
  spot: Spot
  add: boolean
  base: Selection
}

const NO_SELECTION: Selection = new Map()
const NO_EXPANSIONS: ReadonlyMap<number, GapExpansion> = new Map()
const NO_LINES: readonly number[] = []
const EMPTY_FIND_RESULT: DiffSearchResult = { matches: [], truncated: false }

function remapSelection(prevHunks: readonly HunkModel[], nextHunks: readonly HunkModel[], selection: Selection): Selection {
  if (selection.size === 0) return selection
  const bySource = new Map<number, number>()
  for (const hunk of nextHunks) {
    if (hunk.source >= 0) bySource.set(hunk.source, hunk.index)
  }
  const next = new Map<number, Set<number>>()
  for (const [oldIndex, lines] of selection) {
    const source = prevHunks[oldIndex]?.source ?? -1
    if (source < 0) continue
    const nextIndex = bySource.get(source)
    if (nextIndex !== undefined && lines.size > 0) next.set(nextIndex, lines)
  }
  return next
}

function buildActionMenuItems(
  hunkActions: HunkActions,
  lineSelections: LineSelection[],
  lineCount: number,
  hunkSource: number,
): MenuItem[] {
  const items: MenuItem[] = []
  const isStage = hunkActions.mode === 'stage'
  if (lineCount > 0 && hunkActions.onLines) {
    const multi = lineCount > 1
    if (isStage) {
      if (hunkActions.onDiscardLines) {
        items.push({
          label: multi ? `Discard selected lines (${lineCount})` : 'Discard this line',
          icon: <RotateCcw />,
          danger: true,
          onSelect: () => void hunkActions.onDiscardLines!(lineSelections),
        })
      }
      items.push({
        label: multi ? `Stage selected lines (${lineCount})` : 'Stage this line',
        icon: <Plus />,
        onSelect: () => void hunkActions.onLines!(lineSelections),
      })
    } else {
      items.push({
        label: multi ? `Unstage selected lines (${lineCount})` : 'Unstage this line',
        icon: <Minus />,
        onSelect: () => void hunkActions.onLines!(lineSelections),
      })
    }
  }
  if (hunkSource >= 0) {
    if (items.length > 0) items.push({ type: 'separator' })
    if (isStage) {
      if (hunkActions.onDiscardHunk) {
        items.push({
          label: 'Discard hunk',
          icon: <RotateCcw />,
          danger: true,
          onSelect: () => void hunkActions.onDiscardHunk!(hunkSource),
        })
      }
      items.push({
        label: 'Stage hunk',
        icon: <Plus />,
        onSelect: () => void hunkActions.onHunk(hunkSource),
      })
    } else {
      items.push({
        label: 'Unstage hunk',
        icon: <Minus />,
        onSelect: () => void hunkActions.onHunk(hunkSource),
      })
    }
  }
  return items
}

function sameHovered(a: HoveredLine | null, b: HoveredLine | null): boolean {
  return a === b || (a !== null && b !== null && a.hunk === b.hunk && a.line === b.line && a.side === b.side)
}

// ---------------------------------------------------------------------------
// Selections
// ---------------------------------------------------------------------------

function toggleLine(selection: Selection, hunk: number, line: number, picked: boolean): Selection {
  const lines = new Set(selection.get(hunk))
  if (picked) lines.add(line)
  else lines.delete(line)
  const next = new Map(selection)
  if (lines.size > 0) next.set(hunk, lines)
  else next.delete(hunk)
  return next
}

/** `selection` with every line of `lines` added, or removed. */
function withLines(selection: Selection, lines: readonly LineRef[], picked: boolean): Selection {
  const next = new Map([...selection].map(([hunk, set]) => [hunk, new Set(set)] as const))
  for (const [hunk, line] of lines) {
    if (picked) {
      const set = next.get(hunk) ?? new Set<number>()
      set.add(line)
      next.set(hunk, set)
    } else next.get(hunk)?.delete(line)
  }
  for (const [hunk, set] of next) {
    if (set.size === 0) next.delete(hunk)
  }
  return next
}

/** Every changed line between two spots of the view, in display order. */
function linesBetween(model: DiffModel, from: Spot, to: Spot): LineRef[] {
  const [start, end] = from.hunk > to.hunk || (from.hunk === to.hunk && from.row > to.row) ? [to, from] : [from, to]
  const lines: LineRef[] = []
  for (let h = start.hunk; h <= end.hunk; h++) {
    const hunk = model.hunks[h]
    const first = h === start.hunk ? start.row : 0
    const last = h === end.hunk ? end.row : hunk.rows.length - 1
    for (let row = first; row <= last; row++) {
      // At an end of the range only the side under the pointer counts; the rows in between count on both sides.
      const atStart = row === first && h === start.hunk
      const atEnd = row === last && h === end.hunk
      pushLine(lines, hunk, row, 'old', !(atStart && start.side === 'new') && !(atEnd && end.side === 'new'))
      pushLine(lines, hunk, row, 'new', !(atStart && start.side === 'old') && !(atEnd && end.side === 'old'))
    }
  }
  return lines
}

function pushLine(lines: LineRef[], hunk: HunkModel, row: number, side: Side, wanted: boolean): void {
  const index = side === 'old' ? hunk.rows[row].old : hunk.rows[row].new
  const type = side === 'old' ? 'delete' : 'insert'
  if (wanted && index >= 0 && hunk.hunk.lines[index].type === type) lines.push([hunk.index, index])
}

function isChange(hunk: HunkModel, index: number, type: DiffLine['type']): boolean {
  return index >= 0 && hunk.hunk.lines[index].type === type
}

/** The changed line under the pointer: the one on its side of the row, or else the row's other line. */
function lineUnder(hunk: HunkModel, row: number, side: Side | null): { line: number; side: Side } | null {
  const model = hunk.rows[row]
  if (isChange(hunk, model.old, 'delete') && side !== 'new') return { line: model.old, side: 'old' }
  if (isChange(hunk, model.new, 'insert') && side !== 'old') return { line: model.new, side: 'new' }
  if (isChange(hunk, model.old, 'delete')) return { line: model.old, side: 'old' }
  if (isChange(hunk, model.new, 'insert')) return { line: model.new, side: 'new' }
  return null
}

/** The spot under the pointer. A row without a changed line on that side counts as a whole. */
function spotAt(hunk: HunkModel, row: number, side: Side | null): Spot {
  const under = lineUnder(hunk, row, side)
  return { hunk: hunk.index, row, side: under && side === under.side ? side : 'both' }
}

/** The side of the row the event happened on, read from the cell under the pointer. */
function sideOf(event: ReactMouseEvent): Side | null {
  const side = (event.target as Element).closest('[data-side]')?.getAttribute('data-side')
  return side === 'old' || side === 'new' ? side : null
}

const pickedIn = (selection: Selection, hunk: number): readonly number[] => {
  const lines = selection.get(hunk)
  return lines ? [...lines].sort((a, b) => a - b) : NO_LINES
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

type ImageState = { status: 'loading' } | { status: 'missing' } | { status: 'ready'; url: string; width: number; height: number }

const LOADING: ImageState = { status: 'loading' }
const MISSING: ImageState = { status: 'missing' }

/** Loads an image and reads its size. Nothing loads when `blob` is missing. */
function useImage(blob: string | undefined, loadImage: DiffViewProps['loadImage']): ImageState {
  const [state, setState] = useState<ImageState>(blob && loadImage ? LOADING : MISSING)
  // The loader is read through a ref, so a host that passes a new function each render does not reload the image.
  const loader = useRef(loadImage)
  useLayoutEffect(() => {
    loader.current = loadImage
  }, [loadImage])

  useEffect(() => {
    let current = true
    if (!blob || !loader.current) {
      setState(MISSING)
      return
    }
    setState(LOADING)
    loader
      .current(blob)
      .then((url) => (url ? imageSize(url) : null))
      .then(
        (image) => {
          if (current) setState(image ?? MISSING)
        },
        () => {
          if (current) setState(MISSING)
        },
      )
    return () => {
      current = false
    }
  }, [blob])

  return state
}

function imageSize(url: string): Promise<Extract<ImageState, { status: 'ready' }>> {
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve({ status: 'ready', url, width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => resolve({ status: 'ready', url, width: 0, height: 0 })
    image.src = url
  })
}

function ImagePane({ label, state }: { label: string; state: ImageState }) {
  return (
    <figure className="og-diff__pane">
      <figcaption className="og-diff__pane-caption">
        <strong>{label}</strong>
        {state.status === 'ready' && state.width > 0 && (
          <span>
            {state.width} × {state.height}
          </span>
        )}
      </figcaption>
      <div className="og-diff__pane-body">
        {state.status === 'loading' && <Spinner />}
        {state.status === 'ready' && <img src={state.url} alt={label} draggable={false} />}
        {state.status === 'missing' && <EmptyState icon={ImageOff} title="No preview" />}
      </div>
    </figure>
  )
}

// ---------------------------------------------------------------------------
// Hunk bars and lines
// ---------------------------------------------------------------------------

interface ExpandButtonsProps {
  gap: GapBar
  onExpand: (gapIndex: number, direction: 'up' | 'down' | 'all') => void
}

function ExpandButtons({ gap, onExpand }: ExpandButtonsProps) {
  const { remaining, canDown, canUp, standalone } = gap
  const count = Math.min(EXPAND_STEP, remaining)
  const noun = count === 1 ? 'line' : 'lines'

  if (canDown && canUp) {
    if (remaining <= EXPAND_STEP) {
      const label = `Show ${remaining} hidden ${remaining === 1 ? 'line' : 'lines'}`
      return (
        <span className="og-diff__expand-group">
          <button
            type="button"
            className="og-diff__expand-btn"
            data-testid="diff-expand-all"
            data-gap={gap.gap}
            aria-label={label}
            data-tip={label}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onExpand(gap.gap, 'all')}
          >
            <UnfoldVertical size={13} aria-hidden="true" />
            {standalone && <span>{label}</span>}
          </button>
        </span>
      )
    }
    return (
      <span className="og-diff__expand-group">
        <button
          type="button"
          className="og-diff__expand-btn"
          data-testid="diff-expand-down"
          data-gap={gap.gap}
          aria-label={`Show ${EXPAND_STEP} lines below previous hunk`}
          data-tip={`Show ${EXPAND_STEP} lines below previous hunk`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onExpand(gap.gap, 'down')}
        >
          <ArrowDownFromLine size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="og-diff__expand-btn"
          data-testid="diff-expand-up"
          data-gap={gap.gap}
          aria-label={`Show ${EXPAND_STEP} lines above next hunk`}
          data-tip={`Show ${EXPAND_STEP} lines above next hunk`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onExpand(gap.gap, 'up')}
        >
          <ArrowUpFromLine size={13} aria-hidden="true" />
        </button>
        {standalone && <span className="og-diff__gap-label">{remaining} hidden lines</span>}
      </span>
    )
  }

  if (canUp) {
    const label = remaining <= EXPAND_STEP ? `Show ${count} ${noun} above` : `Show ${count} more lines above`
    return (
      <span className="og-diff__expand-group">
        <button
          type="button"
          className="og-diff__expand-btn"
          data-testid="diff-expand-up"
          data-gap={gap.gap}
          aria-label={label}
          data-tip={label}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onExpand(gap.gap, remaining <= EXPAND_STEP ? 'all' : 'up')}
        >
          <ArrowUpFromLine size={13} aria-hidden="true" />
          {standalone && <span>{label}</span>}
        </button>
        {standalone && remaining > EXPAND_STEP && <span className="og-diff__gap-label">{remaining} hidden lines</span>}
      </span>
    )
  }

  const label = remaining <= EXPAND_STEP ? `Show ${count} ${noun} below` : `Show ${count} more lines below`
  return (
    <span className="og-diff__expand-group">
      <button
        type="button"
        className="og-diff__expand-btn"
        data-testid="diff-expand-down"
        data-gap={gap.gap}
        aria-label={label}
        data-tip={label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onExpand(gap.gap, remaining <= EXPAND_STEP ? 'all' : 'down')}
      >
        <ArrowDownFromLine size={13} aria-hidden="true" />
        {standalone && <span>{label}</span>}
      </button>
      {standalone && remaining > EXPAND_STEP && <span className="og-diff__gap-label">{remaining} hidden lines</span>}
    </span>
  )
}

const GapBarRow = memo(function GapBarRow({
  gap,
  onExpand,
}: {
  gap: GapBar
  onExpand: (gapIndex: number, direction: 'up' | 'down' | 'all') => void
}) {
  return (
    <div className="og-diff__hunk og-diff__gap" data-testid="diff-gap-bar" data-gap={gap.gap}>
      <span className="og-diff__hunk-left">
        <ExpandButtons gap={gap} onExpand={onExpand} />
      </span>
    </div>
  )
})

interface BarProps {
  hunk: HunkModel
  picked: readonly number[]
  actions: HunkActions | undefined
  onHunk: (hunkIndex: number) => void
  onDiscardHunk: (hunkIndex: number) => void
  onLines: (selections: LineSelection[]) => void
  onDiscardLines: (selections: LineSelection[]) => void
  onExpand?: (gapIndex: number, direction: 'up' | 'down' | 'all') => void
}

const HunkBar = memo(function HunkBar({
  hunk,
  picked,
  actions,
  onHunk,
  onDiscardHunk,
  onLines,
  onDiscardLines,
  onExpand,
}: BarProps) {
  const count = picked.length
  const lineNoun = count === 1 ? 'line' : 'lines'
  const isStage = actions?.mode === 'stage'
  return (
    <div className={cx('og-diff__hunk', count > 0 && 'og-diff__hunk--picked')}>
      <span className="og-diff__hunk-left">
        {hunk.gap && onExpand && <ExpandButtons gap={hunk.gap} onExpand={onExpand} />}
        <span className="og-diff__hunk-text">
          <span>
            @@ -{formatRange(hunk.hunk.oldStart, hunk.hunk.oldLines)} +{formatRange(hunk.hunk.newStart, hunk.hunk.newLines)} @@
          </span>
          {hunk.hunk.section && <span className="og-diff__hunk-section">{hunk.hunk.section}</span>}
        </span>
      </span>
      {actions && (
        <span className="og-diff__hunk-actions">
          {count > 0 && actions.onLines && (
            <>
              {isStage && actions.onDiscardLines && (
                <Button
                  size="sm"
                  variant="outline"
                  icon={RotateCcw}
                  className="og-diff__hunk-btn og-diff__hunk-btn--discard"
                  data-testid="hunk-lines-discard"
                  aria-label={`Discard ${count} ${lineNoun} in hunk ${hunk.source + 1}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onDiscardLines([{ hunk: hunk.source, lines: [...picked] }])}
                >
                  Discard {count} {lineNoun}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                icon={isStage ? Plus : Minus}
                className={cx('og-diff__hunk-btn', isStage ? 'og-diff__hunk-btn--stage' : 'og-diff__hunk-btn--unstage')}
                data-testid="hunk-lines-action"
                aria-label={`${isStage ? 'Stage' : 'Unstage'} ${count} ${lineNoun} in hunk ${hunk.source + 1}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onLines([{ hunk: hunk.source, lines: [...picked] }])}
              >
                {isStage ? 'Stage' : 'Unstage'} {count} {lineNoun}
              </Button>
            </>
          )}
          {isStage && actions.onDiscardHunk && (
            <Button
              size="sm"
              variant="outline"
              icon={RotateCcw}
              className="og-diff__hunk-btn og-diff__hunk-btn--discard"
              data-testid="hunk-discard"
              aria-label={`Discard hunk ${hunk.source + 1}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onDiscardHunk(hunk.source)}
            >
              Discard hunk
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            icon={isStage ? Plus : Minus}
            className={cx('og-diff__hunk-btn', isStage ? 'og-diff__hunk-btn--stage' : 'og-diff__hunk-btn--unstage')}
            data-testid="hunk-action"
            aria-label={`${isStage ? 'Stage' : 'Unstage'} hunk ${hunk.source + 1}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onHunk(hunk.source)}
          >
            {isStage ? 'Stage hunk' : 'Unstage hunk'}
          </Button>
        </span>
      )}
    </div>
  )
})

type ActiveEdge = 'only' | 'first' | 'middle' | 'last' | undefined

function activeClasses(active: ActiveEdge): string | undefined {
  if (!active) return undefined
  return cx(
    'og-diff__cell--active',
    (active === 'only' || active === 'first') && 'og-diff__cell--active-top',
    (active === 'only' || active === 'last') && 'og-diff__cell--active-bottom',
  )
}

interface QuickAction {
  mode: 'stage' | 'unstage'
  onTrigger: () => void
}

interface GutterProps {
  value: number | null
  type: DiffLine['type'] | null
  /** The side of the row the gutter belongs to, which a click on it picks. */
  side: Side
  picked: boolean
  /** The first cell of a picked line, which carries the accent bar. */
  start: boolean
  selectable: boolean
  /** The side of the row has no line at all. */
  vacant: boolean
  active?: ActiveEdge
  hovered?: boolean
  context?: boolean
  quickAction?: QuickAction
}

function cellClass(
  kind: 'num' | 'code',
  type: DiffLine['type'] | null,
  picked: boolean,
  selectable: boolean,
  extra?: string,
): string {
  return cx(
    `og-diff__${kind}`,
    type && `og-diff__cell--${type}`,
    picked && 'og-diff__cell--picked',
    selectable && type !== null && type !== 'context' && 'og-diff__cell--selectable',
    extra,
  )
}

function Gutter({ value, type, side, picked, start, selectable, vacant, active, hovered, context, quickAction }: GutterProps) {
  const classes = cellClass(
    'num',
    type,
    picked,
    selectable,
    cx(
      start && 'og-diff__cell--start',
      vacant && 'og-diff__cell--empty',
      hovered && 'og-diff__cell--hovered',
      context && 'og-diff__cell--context-target',
      activeClasses(active),
    ),
  )
  if (!quickAction) {
    return (
      <span aria-hidden="true" data-side={side} className={classes}>
        {value}
      </span>
    )
  }
  const label = quickAction.mode === 'stage' ? 'Stage this line' : 'Unstage this line'
  return (
    <span data-side={side} className={classes}>
      {value !== null && <span aria-hidden="true">{value}</span>}
      <button
        type="button"
        className={cx('og-diff__quick', `og-diff__quick--${quickAction.mode}`)}
        data-testid="diff-line-quick-action"
        aria-label={label}
        data-tip={label}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          quickAction.onTrigger()
        }}
      >
        {quickAction.mode === 'stage' ? (
          <Plus size={12} strokeWidth={2.5} aria-hidden="true" />
        ) : (
          <Minus size={12} strokeWidth={2.5} aria-hidden="true" />
        )}
      </button>
    </span>
  )
}

interface CodeProps {
  line: DiffLine
  side: Side
  hunkIndex: number
  lineIndex: number
  tokens: readonly SyntaxToken[] | undefined
  marks: readonly Mark[] | undefined
  searchMarks: readonly SearchSpan[] | undefined
  picked: boolean
  selectable: boolean
  active?: ActiveEdge
  hovered?: boolean
  context?: boolean
}

function renderSegmentNode(part: Segment, key: number, omitWordMark = false): ReactNode {
  const markClass = !omitWordMark && part.mark ? `og-diff__word--${part.mark}` : undefined
  const styleClass = part.style ? `og-diff__token--${part.style}` : undefined
  if (part.color === undefined && styleClass === undefined && markClass === undefined) {
    return part.text
  }
  return (
    <span key={key} className={cx(markClass, styleClass)} style={part.color === undefined ? undefined : { color: part.color }}>
      {part.text}
    </span>
  )
}

function renderCodeParts(parts: readonly Segment[]): ReactNode {
  const nodes: ReactNode[] = []
  let i = 0
  while (i < parts.length) {
    const part = parts[i]!
    if (part.searchId === undefined) {
      nodes.push(renderSegmentNode(part, i))
      i++
      continue
    }
    const id = part.searchId
    const isCurrent = part.search === 'current'
    const inner: ReactNode[] = []
    let j = i
    while (j < parts.length && parts[j]!.searchId === id) {
      inner.push(renderSegmentNode(parts[j]!, j, true))
      j++
    }
    nodes.push(
      <mark
        key={`m-${i}`}
        className={cx('og-diff__match', isCurrent && 'og-diff__match--current')}
        data-testid={isCurrent ? 'diff-search-match-current' : 'diff-search-match'}
      >
        {inner}
      </mark>,
    )
    i = j
  }
  return nodes
}

const Code = memo(function Code({
  line,
  side,
  hunkIndex,
  lineIndex,
  tokens,
  marks,
  searchMarks,
  picked,
  selectable,
  active,
  hovered,
  context,
}: CodeProps) {
  const parts = useMemo(() => segments(line.text, tokens, marks, searchMarks), [line.text, tokens, marks, searchMarks])
  return (
    <span
      className={cellClass(
        'code',
        line.type,
        picked,
        selectable,
        cx(hovered && 'og-diff__cell--hovered', context && 'og-diff__cell--context-target', activeClasses(active)),
      )}
      data-line-type={line.type}
      data-side={side}
      data-hunk={hunkIndex}
      data-line={lineIndex}
    >
      <span className="og-diff__code-inner">
        {renderCodeParts(parts)}
        {line.noNewline && <span className="og-diff__eof">No newline at end of file</span>}
      </span>
    </span>
  )
})

interface RowProps {
  hunk: HunkModel
  /** Index of the row inside its hunk. */
  index: number
  row: RowModel
  layout: DiffLayout
  wordDiff: boolean
  oldTokens: readonly SyntaxToken[] | undefined
  newTokens: readonly SyntaxToken[] | undefined
  oldSearchMarks?: readonly SearchSpan[]
  newSearchMarks?: readonly SearchSpan[]
  oldPicked: boolean
  newPicked: boolean
  oldHovered: boolean
  newHovered: boolean
  oldContext: boolean
  newContext: boolean
  quickMode: 'stage' | 'unstage' | undefined
  selectable: boolean
  active?: ActiveEdge
  onPress: (hunk: number, row: number, side: Side | null, shiftKey: boolean) => void
  onCodeMouseDown: (side: Side | null) => void
  onEnter: (hunk: number, row: number, side: Side | null, buttons: number) => void
  onHover: (hunk: number, row: number, side: Side | null) => void
  onQuickLine: (hunkSource: number, lineIndex: number) => void
  onRowContextMenu: (event: ReactMouseEvent, hunk: HunkModel, row: number, side: Side | null) => void
}

const DiffRow = memo(function DiffRow({
  hunk,
  index,
  row,
  layout,
  wordDiff,
  oldTokens,
  newTokens,
  oldSearchMarks,
  newSearchMarks,
  oldPicked,
  newPicked,
  oldHovered,
  newHovered,
  oldContext,
  newContext,
  quickMode,
  selectable,
  active,
  onPress,
  onCodeMouseDown,
  onEnter,
  onHover,
  onQuickLine,
  onRowContextMenu,
}: RowProps) {
  const lines = hunk.hunk.lines
  const old = row.old >= 0 ? lines[row.old] : null
  const next = row.new >= 0 ? lines[row.new] : null
  const marks = useMemo(
    () => (wordDiff && row.compare ? wordMarks(hunk, row.compare) : null),
    [wordDiff, row, hunk],
  )
  const emptyActive = activeClasses(active)
  const inlineDelete = layout === 'inline' && old?.type === 'delete' && !next
  const inlineInsert = layout === 'inline' && !old && next?.type === 'insert'
  const inlineHovered = inlineDelete ? oldHovered : inlineInsert ? newHovered : false
  const inlineContext = inlineDelete ? oldContext : inlineInsert ? newContext : false

  return (
    <div
      className="og-diff__row"
      data-active-change={active ? 'true' : undefined}
      onMouseDown={(event) => {
        if (event.button !== 0) return
        const side = sideOf(event)
        if ((event.target as Element).closest('.og-diff__num') !== null) {
          // Picking whole lines from the gutter must not start a text selection.
          if (selectable) event.preventDefault()
          onPress(hunk.index, index, side, event.shiftKey)
        } else {
          onCodeMouseDown(side)
        }
      }}
      onMouseEnter={(event) => onEnter(hunk.index, index, sideOf(event), event.buttons)}
      onMouseOver={selectable ? (event) => onHover(hunk.index, index, sideOf(event)) : undefined}
      onContextMenu={(event) => onRowContextMenu(event, hunk, index, sideOf(event))}
    >
      {layout === 'split' ? (
        <>
          <Gutter
            value={old?.oldLineNumber ?? null}
            type={old?.type ?? null}
            side="old"
            picked={oldPicked}
            start
            selectable={selectable}
            vacant={!old}
            active={active}
            hovered={oldHovered}
            context={oldContext}
            quickAction={
              oldHovered && quickMode && old?.type === 'delete'
                ? { mode: quickMode, onTrigger: () => onQuickLine(hunk.source, row.old) }
                : undefined
            }
          />
          {old ? (
            <Code
              line={old}
              side="old"
              hunkIndex={hunk.index}
              lineIndex={row.old}
              tokens={oldTokens}
              marks={marks?.old}
              searchMarks={oldSearchMarks}
              picked={oldPicked}
              selectable={selectable}
              active={active}
              hovered={oldHovered}
              context={oldContext}
            />
          ) : (
            <span className={cx('og-diff__code og-diff__cell--empty', emptyActive)} data-side="old" />
          )}
          <Gutter
            value={next?.newLineNumber ?? null}
            type={next?.type ?? null}
            side="new"
            picked={newPicked}
            start
            selectable={selectable}
            vacant={!next}
            active={active}
            hovered={newHovered}
            context={newContext}
            quickAction={
              newHovered && quickMode && next?.type === 'insert'
                ? { mode: quickMode, onTrigger: () => onQuickLine(hunk.source, row.new) }
                : undefined
            }
          />
          {next ? (
            <Code
              line={next}
              side="new"
              hunkIndex={hunk.index}
              lineIndex={row.new}
              tokens={newTokens}
              marks={marks?.new}
              searchMarks={newSearchMarks}
              picked={newPicked}
              selectable={selectable}
              active={active}
              hovered={newHovered}
              context={newContext}
            />
          ) : (
            <span className={cx('og-diff__code og-diff__cell--empty', emptyActive)} data-side="new" />
          )}
        </>
      ) : (
        <>
          {/* Inline, a row is one line: the old number, the new number and the text. */}
          <Gutter
            value={old?.oldLineNumber ?? null}
            type={old?.type ?? null}
            side="old"
            picked={oldPicked || newPicked}
            start
            selectable={selectable}
            vacant={false}
            active={active}
            hovered={inlineHovered}
            context={inlineContext}
            quickAction={
              inlineInsert && newHovered && quickMode
                ? { mode: quickMode, onTrigger: () => onQuickLine(hunk.source, row.new) }
                : undefined
            }
          />
          <Gutter
            value={next?.newLineNumber ?? null}
            type={next?.type ?? null}
            side="new"
            picked={oldPicked || newPicked}
            start={false}
            selectable={selectable}
            vacant={false}
            active={active}
            hovered={inlineHovered}
            context={inlineContext}
            quickAction={
              inlineDelete && oldHovered && quickMode
                ? { mode: quickMode, onTrigger: () => onQuickLine(hunk.source, row.old) }
                : undefined
            }
          />
          {old && (
            <Code
              line={old}
              side="old"
              hunkIndex={hunk.index}
              lineIndex={row.old}
              tokens={oldTokens}
              marks={marks?.old}
              searchMarks={oldSearchMarks}
              picked={oldPicked}
              selectable={selectable}
              active={active}
              hovered={inlineHovered}
              context={inlineContext}
            />
          )}
          {!old && next && (
            <Code
              line={next}
              side="new"
              hunkIndex={hunk.index}
              lineIndex={row.new}
              tokens={newTokens}
              marks={marks?.new}
              searchMarks={newSearchMarks}
              picked={newPicked}
              selectable={selectable}
              active={active}
              hovered={inlineHovered}
              context={inlineContext}
            />
          )}
        </>
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// Scrollbar overview markers
// ---------------------------------------------------------------------------

interface MarkersProps {
  markers: readonly ChangeMarker[]
  changes: readonly ChangeBlock[]
  searchSpans?: readonly SearchMarkerSpan[]
  activeSearchSpan?: SearchMarkerSpan | null
  totalHeight: number
  viewportHeight: number
  activeBlock: ChangeBlock | null
  onSelectChange: (index: number) => void
  onScrollTo: (docY: number) => void
}

const DiffMarkers = memo(function DiffMarkers({
  markers,
  changes,
  searchSpans,
  activeSearchSpan,
  totalHeight,
  viewportHeight,
  activeBlock,
  onSelectChange,
  onScrollTo,
}: MarkersProps) {
  const railRef = useRef<HTMLDivElement>(null)
  const [trackHeight, setTrackHeight] = useState(0)

  useLayoutEffect(() => {
    const element = railRef.current
    if (!element) return
    const sync = () => setTrackHeight(element.clientHeight)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // When `.og-diff` has a horizontal scrollbar, its vertical track is shorter than the full rail by the scrollbar height.
  const effectiveTrackHeight = viewportHeight > 0 ? Math.min(trackHeight, viewportHeight) : trackHeight

  const rendered = useMemo(
    () => coalesceMarkers(markers, totalHeight, effectiveTrackHeight),
    [markers, totalHeight, effectiveTrackHeight],
  )
  const searchBands = useMemo(() => {
    if (!searchSpans?.length || totalHeight <= 0 || effectiveTrackHeight <= 0) return []
    const bands: { top: number; height: number }[] = []
    for (const span of searchSpans) {
      const band = markerBand(span.top, span.bottom, totalHeight, effectiveTrackHeight)
      if (!band) continue
      const prev = bands[bands.length - 1]
      if (prev && band.top <= prev.top + prev.height) {
        prev.height = Math.max(prev.height, band.top + band.height - prev.top)
      } else {
        bands.push(band)
      }
    }
    return bands
  }, [searchSpans, totalHeight, effectiveTrackHeight])
  const activeSearchBand = activeSearchSpan
    ? markerBand(activeSearchSpan.top, activeSearchSpan.bottom, totalHeight, effectiveTrackHeight)
    : null
  const activeBand = activeBlock ? markerBand(activeBlock.top, activeBlock.bottom, totalHeight, effectiveTrackHeight) : null

  const onMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const rail = railRef.current
      if (!rail) return
      event.preventDefault()
      const rect = rail.getBoundingClientRect()
      const usableHeight = viewportHeight > 0 ? Math.min(rect.height, viewportHeight) : rect.height
      if (usableHeight <= 0) return
      const startClientY = event.clientY
      const startY = Math.max(0, Math.min(usableHeight, startClientY - rect.top))
      const scaleHeight = Math.max(totalHeight, usableHeight)
      const hit = nearestChangeAt(changes, startY, totalHeight, usableHeight)
      if (hit >= 0) onSelectChange(hit)
      else onScrollTo((startY / usableHeight) * scaleHeight)

      let dragging = false
      const move = (moveEvent: MouseEvent) => {
        if (!dragging && Math.abs(moveEvent.clientY - startClientY) <= 3) return
        dragging = true
        const currentRect = rail.getBoundingClientRect()
        const usable = viewportHeight > 0 ? Math.min(currentRect.height, viewportHeight) : currentRect.height
        if (usable <= 0) return
        const y = Math.max(0, Math.min(usable, moveEvent.clientY - currentRect.top))
        onScrollTo((y / usable) * Math.max(totalHeight, usable))
      }
      const up = () => {
        window.removeEventListener('mousemove', move)
        window.removeEventListener('mouseup', up)
      }
      window.addEventListener('mousemove', move)
      window.addEventListener('mouseup', up)
    },
    [changes, totalHeight, viewportHeight, onSelectChange, onScrollTo],
  )

  return (
    <div ref={railRef} className="og-diff__markers" data-testid="diff-markers" aria-hidden="true" onMouseDown={onMouseDown}>
      {rendered.map((marker, index) => (
        <span
          key={index}
          className={`og-diff__marker og-diff__marker--${marker.kind}`}
          data-marker-type={marker.kind}
          style={{ top: marker.top, height: marker.height }}
        />
      ))}
      {searchBands.map((band, index) => (
        <span
          key={`s-${index}`}
          className="og-diff__marker og-diff__marker--search"
          data-testid="diff-marker-search"
          style={{ top: band.top, height: band.height }}
        />
      ))}
      {activeSearchBand && (
        <span
          className="og-diff__marker og-diff__marker--search-current"
          data-testid="diff-marker-search-current"
          style={{ top: activeSearchBand.top, height: activeSearchBand.height }}
        />
      )}
      {activeBand && (
        <span
          className="og-diff__marker-active"
          data-testid="diff-marker-active"
          style={{ top: activeBand.top, height: activeBand.height }}
        />
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export function DiffView({
  ref,
  file,
  layout,
  wordDiff,
  wholeFileContext,
  contextLines,
  wrap = false,
  oldLabel,
  newLabel,
  hunkActions,
  loadImage,
  onChangeCount,
  onAddToChat,
  findShortcuts = false,
  findState,
  onFindStateChange,
  targetLine,
  className,
}: DiffViewProps) {
  const [expansions, setExpansions] = useState<ReadonlyMap<number, GapExpansion>>(NO_EXPANSIONS)
  // A file shown whole has bars over its hunks only to carry the hunk actions.
  const bars = hunkActions !== undefined
  const base = useMemo(
    () => buildModel(file, layout, { wholeFileContext, wholeFileBars: bars, contextLines, expansions }),
    [file, layout, wholeFileContext, bars, contextLines, expansions],
  )
  const [width, setWidth] = useState(0)
  const [charWidth, setCharWidth] = useState(0)
  const selectable = hunkActions?.onLines !== undefined
  const gutterPadding = selectable && layout === 'split' ? 36 : 18
  const columns = wrap && width > 0 && charWidth > 0 ? wrapColumns(width, charWidth, base.columns.digits, layout, gutterPadding) : null
  const model = useMemo(
    () => (columns ? placeRows(base, layout, columns) : base),
    // The columns are compared by value, so the model is laid out again only when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base, layout, columns?.old, columns?.new],
  )
  const changes = useMemo(() => changeBlocks(model), [model])
  const markers = useMemo(() => changeMarkers(model), [model])
  const language = useMemo(() => languageForPath(file.path), [file.path])
  const [range, setRange] = useState<ItemRange>(NO_RANGE)
  const [gutterSelection, setGutterSelection] = useState<Selection>(NO_SELECTION)
  const [textSelection, setTextSelection] = useState<Selection>(NO_SELECTION)
  const [selectionFile, setSelectionFile] = useState(file)
  const [activeChange, setActiveChange] = useState<number | null>(null)
  const [hovered, setHovered] = useState<HoveredLine | null>(null)
  const [contextTarget, setContextTarget] = useState<HoveredLine | null>(null)
  const [scrollMetrics, setScrollMetrics] = useState<{ model: DiffModel; scrollHeight: number; viewportHeight: number }>({
    model,
    scrollHeight: 0,
    viewportHeight: 0,
  })
  const [, setHighlightTick] = useState(0)
  const [localFindState, setLocalFindState] = useState<DiffFindState>(INITIAL_DIFF_FIND_STATE)
  const activeFind = findState ?? localFindState
  const activeFindRef = useRef(activeFind)
  activeFindRef.current = activeFind
  const updateFind = useCallback(
    (patch: Partial<DiffFindState> | ((prev: DiffFindState) => DiffFindState)) => {
      const prev = activeFindRef.current
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch }
      activeFindRef.current = next
      if (onFindStateChange) onFindStateChange(next)
      else setLocalFindState(next)
    },
    [onFindStateChange],
  )
  const { open: findOpen, query: findQuery, caseSensitive: findCase, wholeWord: findWord, mode: findMode } = activeFind
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
  const hostRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const shownPath = useRef(file.path)
  const scrolledTargetRef = useRef<string | null>(null)
  const prevFileRef = useRef(file)
  const anchor = useRef<Spot | null>(null)
  const drag = useRef<Drag | null>(null)
  const draggingText = useRef(false)
  const selectSideRef = useRef<Side | null>(null)
  const latestGutter = useRef(gutterSelection)
  const activeChangeRef = useRef<number | null>(null)
  const navScrollTop = useRef<number | null>(null)
  const quickMode = selectable ? hunkActions.mode : undefined
  // Unwrapped side by side, both sides stay aligned and scroll sideways in lockstep.
  const sides = layout === 'split' && !wrap
  const oldBar = useRef<HTMLDivElement>(null)
  const newBar = useRef<HTMLDivElement>(null)
  const scrollXRef = useRef(0)
  const echoOldRef = useRef<number | null>(null)
  const echoNewRef = useRef<number | null>(null)

  const hasOld = file.status !== 'added' && Boolean(file.oldSha)
  const hasNew = file.status !== 'deleted' && Boolean(file.newSha)
  const isImageDiff = file.isImage && Boolean(loadImage) && (hasOld || hasNew)
  const isTextDiff = !isImageDiff && !file.binary && !file.isImage && file.hunks.length > 0

  // A selection belongs to the diff it was made on. One that reads the same once refreshed keeps it: the
  // repository being looked over again, for a fetch or a file changing elsewhere, must not take a pick away.
  if (selectionFile !== file) {
    const stands = sameDiff(selectionFile, file)
    setSelectionFile(file)
    if (!stands) {
      setGutterSelection(NO_SELECTION)
      setTextSelection(NO_SELECTION)
      setExpansions(NO_EXPANSIONS)
    }
  }

  const [selectionModel, setSelectionModel] = useState(base)
  if (selectionModel !== base) {
    setSelectionModel(base)
    if (selectionFile === file && gutterSelection.size > 0) {
      const remapped = remapSelection(selectionModel.hunks, base.hunks, gutterSelection)
      if (!sameSelection(gutterSelection, remapped)) setGutterSelection(remapped)
    }
  }

  useLayoutEffect(() => {
    latestGutter.current = gutterSelection
  }, [gutterSelection])

  // Switching files or layouts clears any active change focus, hover or context highlight.
  useEffect(() => {
    anchor.current = null
    drag.current = null
    activeChangeRef.current = null
    navScrollTop.current = null
    setActiveChange(null)
    setHovered(null)
    setContextTarget(null)
  }, [base])

  useEffect(() => {
    onChangeCount?.(isTextDiff ? changes.length : 0)
  }, [isTextDiff, changes.length, onChangeCount])

  useEffect(() => {
    if (!isTextDiff && findOpen) updateFind({ open: false })
  }, [isTextDiff, findOpen, updateFind])

  const findResult = useMemo(
    () =>
      findOpen && isTextDiff
        ? findDiffMatches(model, layout, findQuery, { caseSensitive: findCase, wholeWord: findWord, mode: findMode })
        : EMPTY_FIND_RESULT,
    [findOpen, isTextDiff, model, layout, findQuery, findCase, findWord, findMode],
  )
  const matches = findResult.matches
  const clampedActiveIndex =
    matches.length === 0 ? -1 : activeMatchIndex >= 0 && activeMatchIndex < matches.length ? activeMatchIndex : 0
  const cellMatches = useMemo(
    () => (findOpen && isTextDiff && matches.length > 0 ? diffMatchesByCell(matches, clampedActiveIndex) : null),
    [findOpen, isTextDiff, matches, clampedActiveIndex],
  )
  const searchSpans = useMemo(
    () => (findOpen && isTextDiff && matches.length > 0 ? searchMarkerSpans(matches, model) : undefined),
    [findOpen, isTextDiff, matches, model],
  )
  const activeSearchSpan = useMemo(() => {
    if (!findOpen || !isTextDiff || clampedActiveIndex < 0) return null
    const match = matches[clampedActiveIndex]
    if (!match) return null
    const top = model.tops[match.item]
    if (top === undefined) return null
    const bottom = match.item + 1 < model.tops.length ? model.tops[match.item + 1]! : model.height
    return { top, bottom }
  }, [findOpen, isTextDiff, clampedActiveIndex, matches, model])

  const measure = useCallback(
    (element: HTMLElement) => {
      setRange((previous) => {
        const next = visibleRange(model, element.scrollTop, element.clientHeight)
        return previous.first === next.first && previous.last === next.last ? previous : next
      })
    },
    [model],
  )

  const syncMetrics = useCallback(
    (element: HTMLElement) => {
      const scrollHeight = element.scrollHeight
      const viewportHeight = element.clientHeight
      setScrollMetrics((previous) =>
        previous.model === model &&
        previous.scrollHeight === scrollHeight &&
        previous.viewportHeight === viewportHeight
          ? previous
          : { model, scrollHeight, viewportHeight },
      )
    },
    [model],
  )

  const jumpToChange = useCallback(
    (index: number) => {
      const element = rootRef.current
      const target = changes[index]
      if (!element || !target) return
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
      element.scrollTop = scrollTopForChange(target, element.clientHeight, maxScroll)
      navScrollTop.current = element.scrollTop
      activeChangeRef.current = index
      setActiveChange(index)
      measure(element)
    },
    [changes, measure],
  )

  const stepChange = useCallback(
    (direction: 'previous' | 'next') => {
      const element = rootRef.current
      if (!element || changes.length === 0) return
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
      const next = stepChangeIndex(changes, activeChangeRef.current, direction, element.scrollTop, element.clientHeight, maxScroll)
      if (next >= 0) jumpToChange(next)
    },
    [changes, jumpToChange],
  )

  const scrollToPosition = useCallback(
    (docY: number) => {
      const element = rootRef.current
      if (!element) return
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
      element.scrollTop = Math.max(0, Math.min(docY - element.clientHeight / 2, maxScroll))
      navScrollTop.current = null
      activeChangeRef.current = null
      setActiveChange(null)
      measure(element)
    },
    [measure],
  )

  const handleScroll = useCallback(
    (element: HTMLElement) => {
      measure(element)
      if (navScrollTop.current !== null && Math.abs(element.scrollTop - navScrollTop.current) > 2) {
        navScrollTop.current = null
        activeChangeRef.current = null
        setActiveChange(null)
      }
    },
    [measure],
  )

  const setBarScroll = (bar: HTMLDivElement | null, echoRef: { current: number | null }, value: number) => {
    if (!bar) return
    const before = bar.scrollLeft
    bar.scrollLeft = value
    // Reading back captures the clamped scrollLeft so the async scroll event is recognized as an echo.
    if (bar.scrollLeft !== before) echoRef.current = bar.scrollLeft
  }

  /** Applies a shared horizontal scroll offset to the split view and mirrors it to any non-source scrollbar. */
  const applyHorizontalScroll = useCallback((x: number, source?: Side) => {
    const next = Math.max(0, x)
    scrollXRef.current = next
    rootRef.current?.style.setProperty('--og-diff-x', `${next}px`)
    if (source !== 'old') setBarScroll(oldBar.current, echoOldRef, next)
    if (source !== 'new') setBarScroll(newBar.current, echoNewRef, next)
  }, [])

  const revealMatch = useCallback(
    (match: DiffSearchMatch) => {
      const element = rootRef.current
      if (!element) return
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
      const nextTop = scrollTopForMatch(model, match.item, element.clientHeight, maxScroll, element.scrollTop)
      if (Math.abs(nextTop - element.scrollTop) > 1) {
        element.scrollTop = nextTop
        measure(element)
      }
      if (!wrap) {
        const charW = characterWidth(element)
        if (charW > 0) {
          const hunk = model.hunks[match.hunkIndex]
          const lineText = hunk?.hunk.lines[match.lineIndex]?.text ?? ''
          const startCols = lineColumns(lineText.slice(0, match.start))
          const endCols = lineColumns(lineText.slice(0, match.end))
          const padding = 14
          const xStart = padding + startCols * charW
          const xEnd = padding + endCols * charW + 14
          if (sides) {
            const bar = (match.side === 'new' ? newBar.current : oldBar.current) ?? oldBar.current ?? newBar.current
            if (bar && bar.clientWidth > 0) {
              const maxX = Math.max(0, bar.scrollWidth - bar.clientWidth)
              const curX = scrollXRef.current
              if (xStart < curX + 16) applyHorizontalScroll(Math.max(0, xStart - 32))
              else if (xEnd > curX + bar.clientWidth - 16) applyHorizontalScroll(Math.min(maxX, xEnd - bar.clientWidth + 32))
            }
          } else {
            const gutterW = 2 * (model.columns.digits * charW + 18)
            const viewWidth = Math.max(0, element.clientWidth - gutterW)
            if (viewWidth > 0) {
              const maxX = Math.max(0, element.scrollWidth - element.clientWidth)
              const curX = element.scrollLeft
              if (xStart < curX + 16) element.scrollLeft = Math.max(0, xStart - 32)
              else if (xEnd > curX + viewWidth - 16) element.scrollLeft = Math.min(maxX, xEnd - viewWidth + 32)
            }
          }
        }
      }
    },
    [model, wrap, sides, measure, applyHorizontalScroll],
  )

  const latestModelRef = useRef(model)
  latestModelRef.current = model
  const latestMatchesRef = useRef(matches)
  latestMatchesRef.current = matches
  const revealMatchRef = useRef(revealMatch)
  revealMatchRef.current = revealMatch
  const findOpenRef = useRef(findOpen)
  findOpenRef.current = findOpen

  useEffect(() => {
    if (!findOpen || !isTextDiff) {
      setActiveMatchIndex(-1)
      return
    }
    const currentMatches = latestMatchesRef.current
    if (currentMatches.length === 0) {
      setActiveMatchIndex(-1)
      return
    }
    const scrollTop = rootRef.current?.scrollTop ?? 0
    const next = nearestDiffMatchIndex(currentMatches, latestModelRef.current, scrollTop)
    setActiveMatchIndex(next)
    const hit = currentMatches[next]
    if (hit) revealMatchRef.current(hit)
  }, [findOpen, isTextDiff, findQuery, findCase, findWord, findMode, file.path])

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (matches.length === 0) return
      const next = stepDiffMatchIndex(matches.length, clampedActiveIndex, delta)
      if (next < 0) return
      setActiveMatchIndex(next)
      const hit = matches[next]
      if (hit) revealMatch(hit)
    },
    [matches, clampedActiveIndex, revealMatch],
  )

  const openFind = useCallback(() => {
    if (!isTextDiff) return
    const content = contentRef.current
    const domSel = window.getSelection()
    let selectedQuery: string | undefined
    if (content && domSel && !domSel.isCollapsed && domSel.rangeCount > 0 && domSel.getRangeAt(0).intersectsNode(content)) {
      const selected = extractDomSelectedText(content, domSel.getRangeAt(0), layout === 'split' ? selectSideRef.current : null)
      if (selected && !selected.includes('\n')) selectedQuery = selected
    }
    updateFind(selectedQuery !== undefined ? { open: true, query: selectedQuery } : { open: true })
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [isTextDiff, layout, updateFind])

  const closeFind = useCallback(() => {
    updateFind({ open: false })
    rootRef.current?.focus({ preventScroll: true })
  }, [updateFind])

  const toggleFind = useCallback(() => {
    if (findOpenRef.current) closeFind()
    else openFind()
  }, [closeFind, openFind])

  useImperativeHandle(ref, () => ({ stepChange, openFind, closeFind, toggleFind }), [stepChange, openFind, closeFind, toggleFind])

  useEffect(() => {
    if (!findShortcuts || !isTextDiff) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (
        useUi.getState().dialog ||
        useUi.getState().menu ||
        document.querySelector('[data-escape-layer]') ||
        document.querySelector('.og-fuzzy-overlay')
      ) {
        return
      }
      if (event.target instanceof Element && event.target.closest('.og-terminal')) return

      const activeEl = document.activeElement
      const inOutsideField =
        activeEl instanceof Element &&
        activeEl.closest('input, textarea, select, [contenteditable="true"]') !== null &&
        !hostRef.current?.contains(activeEl)

      const isMac = platform() === 'darwin'
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      const lower = event.key.toLowerCase()

      if (mod && !event.altKey && !event.shiftKey && lower === 'f') {
        event.preventDefault()
        event.stopImmediatePropagation()
        openFind()
        return
      }

      if (inOutsideField) return

      if (event.key === 'Escape' && findOpenRef.current) {
        event.preventDefault()
        event.stopImmediatePropagation()
        closeFind()
        return
      }

      if (
        findOpenRef.current &&
        latestMatchesRef.current.length > 0 &&
        (event.key === 'F3' || (isMac && event.metaKey && !event.ctrlKey && !event.altKey && lower === 'g'))
      ) {
        event.preventDefault()
        event.stopImmediatePropagation()
        stepMatch(event.shiftKey ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [findShortcuts, isTextDiff, openFind, closeFind, stepMatch])

  /** Syncs the shared horizontal scroll when either split scrollbar is scrolled by the user or script. */
  const handleBarScroll = useCallback(
    (side: Side) => {
      const bar = side === 'old' ? oldBar.current : newBar.current
      const echoRef = side === 'old' ? echoOldRef : echoNewRef
      if (!bar) return
      if (echoRef.current !== null && Math.abs(bar.scrollLeft - echoRef.current) < 1) {
        echoRef.current = null
        return
      }
      echoRef.current = null
      applyHorizontalScroll(bar.scrollLeft, side)
    },
    [applyHorizontalScroll],
  )

  /** Clamps the shared horizontal scroll offset to the current scrollable range (or resets when leaving split mode). */
  const clampHorizontalScroll = useCallback(() => {
    const bars = [oldBar.current, newBar.current].filter((bar): bar is HTMLDivElement => bar !== null)
    if (!sides || bars.length === 0) {
      scrollXRef.current = 0
      echoOldRef.current = null
      echoNewRef.current = null
      rootRef.current?.style.setProperty('--og-diff-x', '0px')
      return
    }
    const maxScroll = Math.max(...bars.map((bar) => Math.max(0, bar.scrollWidth - bar.clientWidth)))
    applyHorizontalScroll(Math.max(0, Math.min(scrollXRef.current, maxScroll)))
  }, [sides, applyHorizontalScroll])

  useLayoutEffect(() => {
    const element = rootRef.current
    if (!element) return
    // Another file opens at its first hunk.
    if (shownPath.current !== file.path) {
      shownPath.current = file.path
      element.scrollTop = 0
    }
    const sync = () => {
      measure(element)
      syncMetrics(element)
      setWidth(element.clientWidth)
      clampHorizontalScroll()
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [file.path, sides, file.truncated, wrap, measure, syncMetrics, clampHorizontalScroll])

  // Wrapped rows are as tall as the lines they wrap into, which depends on the width of a character.
  useLayoutEffect(() => {
    if (wrap && rootRef.current) setCharWidth(characterWidth(rootRef.current))
  }, [wrap])

  useEffect(() => subscribeHighlighting(() => setHighlightTick((tick) => tick + 1)), [])

  // Another file starts at the left edge.
  useLayoutEffect(() => {
    echoOldRef.current = null
    echoNewRef.current = null
    applyHorizontalScroll(0)
  }, [file.path, applyHorizontalScroll])

  // Narrower lines leave a scrollbar less room, and it may have moved back.
  useLayoutEffect(clampHorizontalScroll, [model, sides, clampHorizontalScroll])

  // Scroll to an explicitly requested new-file line (e.g. from TODO scan navigation).
  useLayoutEffect(() => {
    if (!targetLine || targetLine <= 0) {
      scrolledTargetRef.current = null
      return
    }
    const key = `${file.path}:${targetLine}`
    if (scrolledTargetRef.current === key) return
    const element = rootRef.current
    if (!element) return
    const item = itemForNewLine(model, targetLine)
    if (item < 0) return
    const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight)
    const nextTop = scrollTopForMatch(model, item, element.clientHeight, maxScroll, element.scrollTop)
    element.scrollTop = nextTop
    measure(element)
    scrolledTargetRef.current = key
  }, [file.path, targetLine, model, measure])

  /** Sideways scrolling anywhere in the split diff moves both sides together. */
  const wheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (!sides) return
      if ((event.target as Element).closest('.og-diff__hscroll-bar') !== null) return
      const rawDelta = event.deltaX !== 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0
      if (rawDelta === 0 || (Math.abs(event.deltaX) < Math.abs(event.deltaY) && !event.shiftKey)) return
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (rootRef.current?.clientWidth ?? 400) : 1
      const delta = rawDelta * scale
      const bar = (sideOf(event) === 'old' ? oldBar.current : newBar.current) ?? oldBar.current ?? newBar.current
      if (!bar) return
      const maxScroll = Math.max(0, bar.scrollWidth - bar.clientWidth)
      if (maxScroll <= 0) return
      applyHorizontalScroll(Math.max(0, Math.min(scrollXRef.current + delta, maxScroll)))
    },
    [sides, applyHorizontalScroll],
  )

  // Nothing picked in one diff carries over to the next.
  useEffect(() => {
    anchor.current = null
    drag.current = null
    draggingText.current = false
    if (prevFileRef.current !== file && !sameDiff(prevFileRef.current, file)) {
      selectSideRef.current = null
      if (rootRef.current) delete rootRef.current.dataset.selectSide
      const domSel = window.getSelection()
      if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0 && contentRef.current && domSel.getRangeAt(0).intersectsNode(contentRef.current)) {
        domSel.removeAllRanges()
      }
    }
    prevFileRef.current = file
  }, [file])

  useEffect(() => {
    selectSideRef.current = null
    if (rootRef.current) delete rootRef.current.dataset.selectSide
  }, [layout])

  useEffect(() => {
    const end = () => {
      drag.current = null
      if (draggingText.current) {
        draggingText.current = false
        const content = contentRef.current
        const sel = window.getSelection()
        if (!content || !sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.getRangeAt(0).intersectsNode(content)) {
          selectSideRef.current = null
          if (rootRef.current) delete rootRef.current.dataset.selectSide
        }
      }
    }
    window.addEventListener('mouseup', end)
    return () => window.removeEventListener('mouseup', end)
  }, [])

  // Keep HunkBar's touched-line count in sync with the active character-level selection.
  useEffect(() => {
    const syncTextSelection = () => {
      const content = contentRef.current
      const sel = window.getSelection()
      if (!content || !sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.getRangeAt(0).intersectsNode(content)) {
        if (!draggingText.current) {
          selectSideRef.current = null
          if (rootRef.current) delete rootRef.current.dataset.selectSide
        }
        setTextSelection((previous) => (previous.size === 0 ? previous : NO_SELECTION))
        return
      }
      if (!selectable) return
      const next = extractDomSelection(content, sel.getRangeAt(0), layout === 'split' ? selectSideRef.current : null)
      setTextSelection((previous) => (sameSelection(previous, next) ? previous : next))
    }
    document.addEventListener('selectionchange', syncTextSelection)
    return () => document.removeEventListener('selectionchange', syncTextSelection)
  }, [layout, selectable])

  /** Hunks on screen and the ones next to them, which get highlighted before they are scrolled into view. */
  const nearby = useMemo(() => {
    const wanted = new Set<HunkModel>()
    model.hunks.forEach((hunk, index) => {
      if (hunk.rows.length === 0) return
      if (hunk.item > range.last || hunk.rowsAt + hunk.rows.length < range.first) return
      for (const neighbour of [model.hunks[index - 1], hunk, model.hunks[index + 1]]) {
        if (neighbour && neighbour.rows.length > 0) wanted.add(neighbour)
      }
    })
    return [...wanted]
  }, [model, range])

  const gaps = useMemo(
    () =>
      wholeFileContext === undefined && contextLines && !file.truncated && file.hunks.length > 0
        ? computeGaps(file.hunks, contextLines.lines.length)
        : [],
    [wholeFileContext, contextLines, file.truncated, file.hunks],
  )
  const onExpand = useCallback(
    (gapIndex: number, direction: 'up' | 'down' | 'all') => {
      const gap = gaps[gapIndex]
      if (!gap) return
      setExpansions((previous) => applyGapExpansion(previous, gap, direction))
    },
    [gaps],
  )

  // Lines are painted as plain text first; their colours follow hunk by hunk once the browser is idle.
  useEffect(() => {
    if (language === null || !isHighlightingReady()) return
    const pending = nearby.find((hunk) => !lookupHighlight(hunk.paint, language))
    if (!pending) return
    const id = window.requestIdleCallback(
      () => {
        highlightHunk(pending.paint, language)
        setHighlightTick((tick) => tick + 1)
      },
      { timeout: 250 },
    )
    return () => window.cancelIdleCallback(id)
  })

  // Bars name the hunk by its index among the file's hunks, which is what the actions take.
  const runHunk = useCallback((hunkIndex: number) => void hunkActions?.onHunk(hunkIndex), [hunkActions])
  const runDiscardHunk = useCallback((hunkIndex: number) => void hunkActions?.onDiscardHunk?.(hunkIndex), [hunkActions])
  const runLines = useCallback((picked: LineSelection[]) => void hunkActions?.onLines?.(picked), [hunkActions])
  const runDiscardLines = useCallback((picked: LineSelection[]) => void hunkActions?.onDiscardLines?.(picked), [hunkActions])
  const runQuickLine = useCallback(
    (hunkSource: number, lineIndex: number) => {
      if (hunkSource < 0) return
      void hunkActions?.onLines?.([{ hunk: hunkSource, lines: [lineIndex] }])
    },
    [hunkActions],
  )

  const clearDomSelection = useCallback(() => {
    const domSel = window.getSelection()
    if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0 && contentRef.current && domSel.getRangeAt(0).intersectsNode(contentRef.current)) {
      domSel.removeAllRanges()
    }
    selectSideRef.current = null
    if (rootRef.current) delete rootRef.current.dataset.selectSide
    setTextSelection((previous) => (previous.size === 0 ? previous : NO_SELECTION))
  }, [])

  const onCodeMouseDown = useCallback(
    (side: Side | null) => {
      anchor.current = null
      if (latestGutter.current.size > 0) setGutterSelection(NO_SELECTION)
      draggingText.current = true
      if (layout === 'split' && (side === 'old' || side === 'new')) {
        selectSideRef.current = side
        if (rootRef.current) rootRef.current.dataset.selectSide = side
      } else {
        selectSideRef.current = null
        if (rootRef.current) delete rootRef.current.dataset.selectSide
      }
    },
    [layout],
  )

  const press = useCallback(
    (hunk: number, row: number, side: Side | null, shiftKey: boolean) => {
      if (!selectable) return
      clearDomSelection()
      const from = anchor.current
      if (shiftKey && from) {
        // Shift extends the range from the line picked last, without unpicking anything.
        setGutterSelection((previous) => withLines(previous, linesBetween(model, from, spotAt(model.hunks[hunk], row, side)), true))
        return
      }
      const under = lineUnder(model.hunks[hunk], row, side)
      if (!under) {
        anchor.current = null
        if (latestGutter.current.size > 0) setGutterSelection(NO_SELECTION)
        return
      }
      const spot: Spot = { hunk, row, side: under.side }
      const add = !latestGutter.current.get(hunk)?.has(under.line)
      anchor.current = spot
      drag.current = { spot, add, base: latestGutter.current }
      setGutterSelection(toggleLine(latestGutter.current, hunk, under.line, add))
    },
    [model, selectable, clearDomSelection],
  )

  const enter = useCallback(
    (hunk: number, row: number, side: Side | null, buttons: number) => {
      const current = drag.current
      if (!current) return
      // The button went up outside of the window: nothing is being dragged any more.
      if ((buttons & 1) === 0) {
        drag.current = null
        return
      }
      setGutterSelection(
        withLines(current.base, linesBetween(model, current.spot, spotAt(model.hunks[hunk], row, side)), current.add),
      )
    },
    [model],
  )

  const hover = useCallback(
    (hunk: number, row: number, side: Side | null) => {
      if (!selectable) return
      const next = hoveredLineAt(model.hunks[hunk], row, side, layout)
      setHovered((previous) => (sameHovered(previous, next) ? previous : next))
    },
    [model, layout, selectable],
  )

  const clearHover = useCallback(() => {
    setHovered(null)
  }, [])

  const handleCopy = useCallback(
    (event: ReactClipboardEvent<HTMLDivElement>) => {
      const content = contentRef.current
      const sel = window.getSelection()
      if (!content || !sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.getRangeAt(0).intersectsNode(content)) return
      const text = extractDomSelectedText(content, sel.getRangeAt(0), layout === 'split' ? selectSideRef.current : null)
      if (!text) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', text)
    },
    [layout],
  )

  const openRowContextMenu = useCallback(
    (event: ReactMouseEvent, hunk: HunkModel, row: number, side: Side | null) => {
      event.preventDefault()
      const content = contentRef.current
      const domSel = window.getSelection()
      const clickedCode = (event.target as Element).closest('.og-diff__code')
      const domRange = domSel && !domSel.isCollapsed && domSel.rangeCount > 0 ? domSel.getRangeAt(0) : null
      const inDomSelection = Boolean(
        domRange && content && domRange.intersectsNode(content) && clickedCode && cellIntersectsRange(clickedCode, domRange),
      )

      if (inDomSelection && domRange && content) {
        const clickedSide = (clickedCode?.getAttribute('data-side') as Side | null) ?? null
        const sideFilter = layout === 'split' ? (selectSideRef.current ?? clickedSide) : null
        const selectionDetails = extractDomSelectionDetails(content, domRange, sideFilter)
        const selectedText = selectionDetails.text
        const touched = hunkActions ? selectionToLineSelections(model, extractDomSelection(content, domRange, sideFilter)) : []
        const lineCount = touched.reduce((sum, item) => sum + item.lines.length, 0)
        const items = hunkActions ? buildActionMenuItems(hunkActions, touched, lineCount, hunk.source) : []
        if (items.length > 0) items.push({ type: 'separator' })
        items.push({
          label: 'Copy',
          icon: <Copy />,
          shortcut: platform() === 'darwin' ? '⌘C' : 'Ctrl+C',
          disabled: selectedText.length === 0,
          onSelect: () => void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Selection'),
        })
        items.push({ type: 'separator' })
        items.push({
          label: 'Find…',
          icon: <Search />,
          shortcut: platform() === 'darwin' ? '⌘F' : 'Ctrl+F',
          onSelect: openFind,
        })
        if (onAddToChat) {
          const touchedAll = extractDomTouchedLines(content, domRange, sideFilter)
          const columns = { startColumn: selectionDetails.startColumn, endColumn: selectionDetails.endColumn }
          const chatSelection =
            buildDiffChatSelection(model, touchedAll, selectedText, sideFilter, columns) ??
            (() => {
              const fallback = resolveRowChatTarget(hunk, row, side, layout)
              return buildDiffChatSelection(model, fallback.touched, selectedText || fallback.selectedText, fallback.sideFilter)
            })()
          if (chatSelection) {
            items.push({
              label: 'Add to chat',
              icon: <MessageSquarePlus />,
              onSelect: () => onAddToChat(chatSelection),
            })
          }
        }
        useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY })
        return
      }

      const target = resolveContextTarget(model, latestGutter.current, hunk, row, side, layout)
      const items = hunkActions
        ? buildActionMenuItems(hunkActions, target.lineSelections, target.lineCount, target.hunkSource)
        : []
      const hasDomSelection = Boolean(domRange && content && domRange.intersectsNode(content))
      const domSideFilter = layout === 'split' ? selectSideRef.current : null
      const domDetails =
        hasDomSelection && domRange && content ? extractDomSelectionDetails(content, domRange, domSideFilter) : null
      const fallbackCopy = domDetails ? domDetails.text : target.copyText
      if (items.length > 0) items.push({ type: 'separator' })
      items.push({
        label: 'Copy',
        icon: <Copy />,
        shortcut: platform() === 'darwin' ? '⌘C' : 'Ctrl+C',
        disabled: fallbackCopy.length === 0,
        onSelect: () => void copyText(fallbackCopy, target.lineCount > 1 ? `${target.lineCount} lines` : 'Line'),
      })
      items.push({ type: 'separator' })
      items.push({
        label: 'Find…',
        icon: <Search />,
        shortcut: platform() === 'darwin' ? '⌘F' : 'Ctrl+F',
        onSelect: openFind,
      })
      if (onAddToChat) {
        let chatSelection = null
        if (target.kind === 'selection') {
          chatSelection = buildDiffChatSelection(model, latestGutter.current, target.copyText, null)
        } else if (!clickedCode && hasDomSelection && domRange && content && domDetails) {
          const touchedAll = extractDomTouchedLines(content, domRange, domSideFilter)
          chatSelection = buildDiffChatSelection(model, touchedAll, fallbackCopy, domSideFilter, {
            startColumn: domDetails.startColumn,
            endColumn: domDetails.endColumn,
          })
        }
        if (!chatSelection) {
          const rowTarget = resolveRowChatTarget(hunk, row, side, layout)
          chatSelection = buildDiffChatSelection(model, rowTarget.touched, rowTarget.selectedText, rowTarget.sideFilter)
        }
        if (chatSelection) {
          items.push({
            label: 'Add to chat',
            icon: <MessageSquarePlus />,
            onSelect: () => onAddToChat(chatSelection),
          })
        }
      }

      setContextTarget(hunkActions ? target.highlightLine : null)
      useUi.getState().openMenu({
        items,
        x: event.clientX,
        y: event.clientY,
        onClose: () => setContextTarget(null),
      })
    },
    [hunkActions, model, layout, onAddToChat, openFind],
  )

  useEffect(() => {
    if (!selectable || gutterSelection.size === 0) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.shiftKey) return
      const mod = platform() === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (!mod || event.key.toLowerCase() !== 'c') return
      const active = document.activeElement
      if (active instanceof Element && active.closest('input, textarea, select, [contenteditable="true"]')) return
      if (window.getSelection()?.toString()) return
      const text = selectedLinesText(model, latestGutter.current)
      if (!text) return
      event.preventDefault()
      const count = [...latestGutter.current.values()].reduce((sum, set) => sum + set.size, 0)
      void copyText(text, count > 1 ? `${count} lines` : 'Line')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectable, gutterSelection.size, model])

  if (isImageDiff && loadImage) {
    return <ImageDiff file={file} loadImage={loadImage} oldLabel={oldLabel} newLabel={newLabel} hasOld={hasOld} hasNew={hasNew} className={className} />
  }

  if (!isTextDiff) {
    return (
      <div className={cx('og-diff', className)} data-testid="diff-view">
        <div className="og-diff__state">
          {file.binary || file.isImage ? (
            <EmptyState icon={Binary} title="Binary file not shown">
              <p>The changes to this file cannot be displayed as text.</p>
              <p className="og-diff__state-name">{file.path}</p>
            </EmptyState>
          ) : (
            <EmptyState icon={FileDiffIcon} title="No line changes">
              <p>{unchangedReason(file)}</p>
            </EmptyState>
          )}
        </div>
      </div>
    )
  }

  const barSelection = gutterSelection.size > 0 ? gutterSelection : textSelection
  const { tops, height } = model
  const activeBlock = activeChange !== null ? (changes[activeChange] ?? null) : null
  const last = tops.length - 1
  const first = Math.max(0, Math.min(range.first, last))
  const end = Math.min(range.last, last)
  const spacers = spacerHeights(model, range)
  const markerTotalHeight =
    scrollMetrics.model === model && scrollMetrics.scrollHeight > 0 ? Math.max(height, scrollMetrics.scrollHeight) : height
  const items: ReactNode[] = []
  for (const hunk of model.hunks) {
    if (hunk.item > end || hunk.rowsAt + hunk.rows.length <= first) continue
    if (hunk.bar && hunk.item >= first) {
      if (hunk.gap?.standalone) {
        items.push(<GapBarRow key={`gap-${hunk.gap.gap}`} gap={hunk.gap} onExpand={onExpand} />)
      } else {
        items.push(
          <HunkBar
            key={`bar-${hunk.index}`}
            hunk={hunk}
            picked={pickedIn(barSelection, hunk.index)}
            actions={hunkActions}
            onHunk={runHunk}
            onDiscardHunk={runDiscardHunk}
            onLines={runLines}
            onDiscardLines={runDiscardLines}
            onExpand={onExpand}
          />,
        )
      }
    }
    const highlight = language === null ? null : lookupHighlight(hunk.paint, language)
    const chosen = gutterSelection.get(hunk.index)
    const hoveredInHunk = hovered && hovered.hunk === hunk.index ? hovered : null
    const contextInHunk = contextTarget && contextTarget.hunk === hunk.index ? contextTarget : null
    const from = Math.max(first, hunk.rowsAt) - hunk.rowsAt
    const to = Math.min(end + 1, hunk.rowsAt + hunk.rows.length) - hunk.rowsAt
    for (let index = from; index < to; index++) {
      const row = hunk.rows[index]
      const item = hunk.rowsAt + index
      let active: ActiveEdge
      if (activeBlock && item >= activeBlock.firstItem && item <= activeBlock.lastItem) {
        active =
          activeBlock.firstItem === activeBlock.lastItem
            ? 'only'
            : item === activeBlock.firstItem
              ? 'first'
              : item === activeBlock.lastItem
                ? 'last'
                : 'middle'
      }
      items.push(
        <DiffRow
          key={`${hunk.index}:${index}`}
          hunk={hunk}
          index={index}
          row={row}
          layout={layout}
          wordDiff={wordDiff}
          oldTokens={highlight && row.oldPos >= 0 ? highlight.old[hunk.oldBase + row.oldPos] : undefined}
          newTokens={highlight && row.newPos >= 0 ? highlight.new[hunk.newBase + row.newPos] : undefined}
          oldSearchMarks={row.old >= 0 ? cellMatches?.get(diffCellMatchKey(hunk.index, 'old', row.old)) : undefined}
          newSearchMarks={row.new >= 0 ? cellMatches?.get(diffCellMatchKey(hunk.index, 'new', row.new)) : undefined}
          oldPicked={Boolean(chosen?.has(row.old))}
          newPicked={Boolean(chosen?.has(row.new))}
          oldHovered={Boolean(hoveredInHunk && hoveredInHunk.side === 'old' && hoveredInHunk.line === row.old)}
          newHovered={Boolean(hoveredInHunk && hoveredInHunk.side === 'new' && hoveredInHunk.line === row.new)}
          oldContext={Boolean(contextInHunk && contextInHunk.side === 'old' && contextInHunk.line === row.old)}
          newContext={Boolean(contextInHunk && contextInHunk.side === 'new' && contextInHunk.line === row.new)}
          quickMode={quickMode}
          selectable={selectable}
          active={active}
          onPress={press}
          onCodeMouseDown={onCodeMouseDown}
          onEnter={enter}
          onHover={hover}
          onQuickLine={runQuickLine}
          onRowContextMenu={openRowContextMenu}
        />,
      )
    }
  }

  return (
    <div ref={hostRef} className={cx('og-diff-host', className)}>
      {findOpen && (
        <DiffFindBar
          inputRef={findInputRef}
          query={findQuery}
          onQueryChange={(query) => updateFind({ query })}
          caseSensitive={findCase}
          onToggleCase={() => updateFind((prev) => ({ ...prev, caseSensitive: !prev.caseSensitive }))}
          wholeWord={findWord}
          onToggleWord={() => updateFind((prev) => ({ ...prev, wholeWord: !prev.wholeWord }))}
          mode={findMode}
          onToggleGlob={() => updateFind((prev) => ({ ...prev, mode: prev.mode === 'glob' ? 'plain' : 'glob' }))}
          onToggleRegex={() => updateFind((prev) => ({ ...prev, mode: prev.mode === 'regex' ? 'plain' : 'regex' }))}
          error={findResult.error}
          matchCount={matches.length}
          truncated={findResult.truncated}
          activeIndex={clampedActiveIndex}
          onStep={stepMatch}
          onClose={closeFind}
        />
      )}
      <div className="og-diff-wrap">
        <div
          ref={rootRef}
          tabIndex={-1}
          className={cx(
            'og-diff',
            layout === 'inline' && 'og-diff--inline',
            wrap && 'og-diff--wrap',
            sides && 'og-diff--sides',
            selectable && 'og-diff--selectable',
          )}
          data-testid="diff-view"
          onScroll={(event) => handleScroll(event.currentTarget)}
          onWheel={wheel}
          onCopy={handleCopy}
        >
          <div
            ref={contentRef}
            className="og-diff__content"
            onMouseDown={(event) => {
              if (event.button !== 2) return
              const content = contentRef.current
              const domSel = window.getSelection()
              const domRange = domSel && !domSel.isCollapsed && domSel.rangeCount > 0 ? domSel.getRangeAt(0) : null
              const clickedCode = (event.target as Element).closest('.og-diff__code')
              if (content && domRange && domRange.intersectsNode(content) && clickedCode && cellIntersectsRange(clickedCode, domRange)) {
                // Preserve the active character-level selection on macOS before contextmenu fires.
                event.preventDefault()
              }
            }}
            onMouseLeave={selectable ? clearHover : undefined}
            style={
              {
                '--og-diff-num': `calc(${model.columns.digits}ch + ${gutterPadding}px)`,
                '--og-diff-old': columnWidth(model.columns.old),
                '--og-diff-new': columnWidth(model.columns.new),
              } as CSSProperties
            }
          >
            {/* Spacers above and below take the room of the rows that are not rendered. */}
            <div className="og-diff__spacer" style={{ height: spacers.top }} />
            {items}
            <div className="og-diff__spacer" style={{ height: spacers.bottom }} />
          </div>
          {sides && (
            // Synchronised scrollbars under both sides, sized to the wider side so their range and thumb match.
            <div className="og-diff__hscroll" style={{ '--og-diff-num': `calc(${model.columns.digits}ch + ${gutterPadding}px)` } as CSSProperties}>
              <span />
              <div ref={oldBar} className="og-diff__hscroll-bar" data-testid="diff-scroll-old" onScroll={() => handleBarScroll('old')}>
                <div style={{ width: columnWidth(Math.max(model.columns.old, model.columns.new)) }} />
              </div>
              <span />
              <div ref={newBar} className="og-diff__hscroll-bar" data-testid="diff-scroll-new" onScroll={() => handleBarScroll('new')}>
                <div style={{ width: columnWidth(Math.max(model.columns.old, model.columns.new)) }} />
              </div>
            </div>
          )}
          {file.truncated && (
            <div className="og-diff__notice" role="status">
              The file is too large to show every change; the diff was cut off.
            </div>
          )}
        </div>
        <DiffMarkers
          markers={markers}
          changes={changes}
          searchSpans={searchSpans}
          activeSearchSpan={activeSearchSpan}
          totalHeight={markerTotalHeight}
          viewportHeight={scrollMetrics.viewportHeight}
          activeBlock={activeBlock}
          onSelectChange={jumpToChange}
          onScrollTo={scrollToPosition}
        />
      </div>
    </div>
  )
}

const charWidths = new Map<string, number>()

/** Width of a character in the monospaced font of `element`, in px. */
function characterWidth(element: HTMLElement): number {
  const font = getComputedStyle(element).font
  let width = charWidths.get(font)
  if (width === undefined) {
    const context = document.createElement('canvas').getContext('2d')
    if (!context) return 0
    context.font = font
    width = context.measureText('0').width
    charWidths.set(font, width)
  }
  return width
}

function unchangedReason(file: FileDiff): string {
  if (file.status === 'renamed' || file.status === 'copied') return 'The file was moved without changes to its content.'
  if (file.oldMode !== undefined && file.newMode !== undefined && file.oldMode !== file.newMode) {
    return 'Only the permissions of the file changed.'
  }
  return 'The content of its lines is the same on both sides.'
}

interface ImageDiffProps {
  file: FileDiff
  loadImage: NonNullable<DiffViewProps['loadImage']>
  oldLabel: string | undefined
  newLabel: string | undefined
  hasOld: boolean
  hasNew: boolean
  className: string | undefined
}

function ImageDiff({ file, loadImage, oldLabel, newLabel, hasOld, hasNew, className }: ImageDiffProps) {
  const old = useImage(hasOld ? file.oldSha : undefined, loadImage)
  const next = useImage(hasNew ? file.newSha : undefined, loadImage)
  return (
    <div className={cx('og-diff', className)} data-testid="diff-view">
      <div className="og-diff__images">
        {hasOld && <ImagePane label={hasNew ? (oldLabel ?? 'Before') : 'Deleted'} state={old} />}
        {hasNew && <ImagePane label={hasOld ? (newLabel ?? 'After') : 'Added'} state={next} />}
      </div>
    </div>
  )
}
