import { Binary, FileDiff as FileDiffIcon, ImageOff, Minus, Plus, RotateCcw, type LucideIcon } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode, WheelEvent as ReactWheelEvent } from 'react'
import type { DiffLine, FileDiff, LineSelection } from '@opengit/core'
import { Button } from '@renderer/ui/Button'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { sameDiff } from '@renderer/util/diff'
import type { DiffLayout, DiffViewProps, HunkActions } from './diffTypes'
import { highlightHunk, lookupHighlight } from './diffHighlight'
import { isHighlightingReady, languageForPath, subscribeHighlighting, type SyntaxToken } from './highlight'
import {
  buildModel,
  columnWidth,
  formatRange,
  NO_RANGE,
  placeRows,
  visibleRange,
  wordMarks,
  wrapColumns,
  segments,
  type DiffModel,
  type HunkModel,
  type ItemRange,
  type Mark,
  type RowModel,
  type Side,
} from './diffModel'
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
const NO_LINES: readonly number[] = []
const VERB_ICONS: Record<HunkActions['verb'], LucideIcon> = { Stage: Plus, Unstage: Minus, Discard: RotateCcw }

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

interface BarProps {
  hunk: HunkModel
  picked: readonly number[]
  actions: HunkActions | undefined
  onHunk: (hunkIndex: number) => void
  onLines: (selection: LineSelection) => void
}

const HunkBar = memo(function HunkBar({ hunk, picked, actions, onHunk, onLines }: BarProps) {
  const icon = actions ? VERB_ICONS[actions.verb] : undefined
  const count = picked.length
  return (
    <div className={cx('og-diff__hunk', count > 0 && 'og-diff__hunk--picked')}>
      <span className="og-diff__hunk-text">
        <span>
          @@ -{formatRange(hunk.hunk.oldStart, hunk.hunk.oldLines)} +{formatRange(hunk.hunk.newStart, hunk.hunk.newLines)} @@
        </span>
        {hunk.hunk.section && <span className="og-diff__hunk-section">{hunk.hunk.section}</span>}
      </span>
      {actions && (
        <span className="og-diff__hunk-actions">
          {count > 0 && actions.onLines && (
            <Button
              size="sm"
              variant="outline"
              icon={icon}
              className={cx('og-diff__hunk-btn', actions.verb === 'Discard' && 'og-diff__hunk-btn--danger')}
              data-testid="hunk-lines-action"
              aria-label={`${actions.verb} ${count} ${count === 1 ? 'line' : 'lines'} in hunk ${hunk.source + 1}`}
              onClick={() => onLines({ hunk: hunk.source, lines: [...picked] })}
            >
              {actions.verb} {count} {count === 1 ? 'line' : 'lines'}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            icon={icon}
            className={cx('og-diff__hunk-btn', actions.verb === 'Discard' && 'og-diff__hunk-btn--danger')}
            data-testid="hunk-action"
            aria-label={`${actions.verb} hunk ${hunk.source + 1}`}
            onClick={() => onHunk(hunk.source)}
          >
            {actions.verb} hunk
          </Button>
        </span>
      )}
    </div>
  )
})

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
}

function cellClass(kind: 'num' | 'code', type: DiffLine['type'] | null, picked: boolean, selectable: boolean, extra?: string): string {
  return cx(
    `og-diff__${kind}`,
    type && `og-diff__cell--${type}`,
    picked && 'og-diff__cell--picked',
    selectable && type !== null && type !== 'context' && 'og-diff__cell--selectable',
    extra,
  )
}

function Gutter({ value, type, side, picked, start, selectable, vacant }: GutterProps) {
  return (
    <span
      aria-hidden="true"
      data-side={side}
      className={cellClass('num', type, picked, selectable, cx(start && 'og-diff__cell--start', vacant && 'og-diff__cell--empty'))}
    >
      {value}
    </span>
  )
}

interface CodeProps {
  line: DiffLine
  side: Side
  tokens: readonly SyntaxToken[] | undefined
  marks: readonly Mark[] | undefined
  picked: boolean
  selectable: boolean
}

const Code = memo(function Code({ line, side, tokens, marks, picked, selectable }: CodeProps) {
  const parts = useMemo(() => segments(line.text, tokens, marks), [line.text, tokens, marks])
  return (
    <span className={cellClass('code', line.type, picked, selectable)} data-line-type={line.type} data-side={side}>
      {parts.map((part, index) =>
        part.color === undefined && part.style === undefined && part.mark === undefined ? (
          part.text
        ) : (
          <span
            key={index}
            className={cx(part.mark && `og-diff__word--${part.mark}`, part.style && `og-diff__token--${part.style}`)}
            style={part.color === undefined ? undefined : { color: part.color }}
          >
            {part.text}
          </span>
        ),
      )}
      {line.noNewline && <span className="og-diff__eof">No newline at end of file</span>}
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
  oldPicked: boolean
  newPicked: boolean
  selectable: boolean
  onPress: (hunk: number, row: number, side: Side | null, shiftKey: boolean) => void
  onEnter: (hunk: number, row: number, side: Side | null, buttons: number) => void
}

const DiffRow = memo(function DiffRow({
  hunk,
  index,
  row,
  layout,
  wordDiff,
  oldTokens,
  newTokens,
  oldPicked,
  newPicked,
  selectable,
  onPress,
  onEnter,
}: RowProps) {
  const lines = hunk.hunk.lines
  const old = row.old >= 0 ? lines[row.old] : null
  const next = row.new >= 0 ? lines[row.new] : null
  const marks = useMemo(
    () => (wordDiff && row.compare ? wordMarks(hunk, row.compare) : null),
    [wordDiff, row, hunk],
  )

  return (
    <div
      className="og-diff__row"
      onMouseDown={(event) => {
        if (event.button !== 0) return
        // Picking lines must not start a text selection.
        if (selectable) event.preventDefault()
        onPress(hunk.index, index, sideOf(event), event.shiftKey)
      }}
      onMouseEnter={(event) => onEnter(hunk.index, index, sideOf(event), event.buttons)}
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
          />
          {old ? (
            <Code line={old} side="old" tokens={oldTokens} marks={marks?.old} picked={oldPicked} selectable={selectable} />
          ) : (
            <span className="og-diff__code og-diff__cell--empty" data-side="old" />
          )}
          <Gutter
            value={next?.newLineNumber ?? null}
            type={next?.type ?? null}
            side="new"
            picked={newPicked}
            start
            selectable={selectable}
            vacant={!next}
          />
          {next ? (
            <Code line={next} side="new" tokens={newTokens} marks={marks?.new} picked={newPicked} selectable={selectable} />
          ) : (
            <span className="og-diff__code og-diff__cell--empty" data-side="new" />
          )}
        </>
      ) : (
        <>
          {/* Inline, a row is one line: the old number, the new number and the text. */}
          <Gutter
            value={old?.oldLineNumber ?? null}
            type={old?.type ?? null}
            side="old"
            picked={oldPicked}
            start
            selectable={selectable}
            vacant={false}
          />
          <Gutter
            value={next?.newLineNumber ?? null}
            type={next?.type ?? null}
            side="new"
            picked={newPicked}
            start={false}
            selectable={selectable}
            vacant={false}
          />
          {old && <Code line={old} side="old" tokens={oldTokens} marks={marks?.old} picked={oldPicked} selectable={selectable} />}
          {!old && next && <Code line={next} side="new" tokens={newTokens} marks={marks?.new} picked={newPicked} selectable={selectable} />}
        </>
      )}
    </div>
  )
})

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export function DiffView({
  file,
  layout,
  wordDiff,
  wholeFileContext,
  wrap = false,
  oldLabel,
  newLabel,
  hunkActions,
  loadImage,
  className,
}: DiffViewProps) {
  // A file shown whole has bars over its hunks only to carry the hunk actions.
  const bars = hunkActions !== undefined
  const base = useMemo(
    () => buildModel(file, layout, { wholeFileContext, wholeFileBars: bars }),
    [file, layout, wholeFileContext, bars],
  )
  const [width, setWidth] = useState(0)
  const [charWidth, setCharWidth] = useState(0)
  const columns = wrap && width > 0 && charWidth > 0 ? wrapColumns(width, charWidth, base.columns.digits, layout) : null
  const model = useMemo(
    () => (columns ? placeRows(base, layout, columns) : base),
    // The columns are compared by value, so the model is laid out again only when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [base, layout, columns?.old, columns?.new],
  )
  const language = useMemo(() => languageForPath(file.path), [file.path])
  const [range, setRange] = useState<ItemRange>(NO_RANGE)
  const [selection, setSelection] = useState<Selection>(NO_SELECTION)
  const [selectionFile, setSelectionFile] = useState(file)
  const [, setHighlightTick] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const shownPath = useRef(file.path)
  const anchor = useRef<Spot | null>(null)
  const drag = useRef<Drag | null>(null)
  const latest = useRef(selection)
  const selectable = hunkActions?.onLines !== undefined
  // Unwrapped side by side, each side scrolls sideways on its own, so a long line on one does not push the other out of view.
  const sides = layout === 'split' && !wrap
  const oldBar = useRef<HTMLDivElement>(null)
  const newBar = useRef<HTMLDivElement>(null)

  // A selection belongs to the diff it was made on. One that reads the same once refreshed keeps it: the
  // repository being looked over again, for a fetch or a file changing elsewhere, must not take a pick away.
  if (selectionFile !== file) {
    const stands = sameDiff(selectionFile, file)
    setSelectionFile(file)
    if (!stands) setSelection(NO_SELECTION)
  }

  useLayoutEffect(() => {
    latest.current = selection
  }, [selection])

  const measure = useCallback(
    (element: HTMLElement) => {
      setRange((previous) => {
        const next = visibleRange(model, element.scrollTop, element.clientHeight)
        return previous.first === next.first && previous.last === next.last ? previous : next
      })
    },
    [model],
  )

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
      setWidth(element.clientWidth)
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(element)
    return () => observer.disconnect()
  }, [file.path, measure])

  // Wrapped rows are as tall as the lines they wrap into, which depends on the width of a character.
  useLayoutEffect(() => {
    if (wrap && rootRef.current) setCharWidth(characterWidth(rootRef.current))
  }, [wrap])

  useEffect(() => subscribeHighlighting(() => setHighlightTick((tick) => tick + 1)), [])

  /** Moves the text of a side to where its scrollbar is. */
  const syncScroll = useCallback(() => {
    const root = rootRef.current
    if (!root) return
    root.style.setProperty('--og-diff-x-old', `${oldBar.current?.scrollLeft ?? 0}px`)
    root.style.setProperty('--og-diff-x-new', `${newBar.current?.scrollLeft ?? 0}px`)
  }, [])

  // Another file starts at the left edge.
  useLayoutEffect(() => {
    for (const bar of [oldBar.current, newBar.current]) if (bar) bar.scrollLeft = 0
    syncScroll()
  }, [file.path, syncScroll])

  // Narrower lines leave a scrollbar less room, and it may have moved back.
  useLayoutEffect(syncScroll, [model, sides, syncScroll])

  /** Sideways scrolling over a side, from a trackpad or a wheel turned with Shift, moves that side only. */
  const wheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (!sides) return
      const delta = event.deltaX !== 0 ? event.deltaX : event.shiftKey ? event.deltaY : 0
      if (delta === 0 || Math.abs(event.deltaX) < Math.abs(event.deltaY) && !event.shiftKey) return
      const bar = sideOf(event) === 'old' ? oldBar.current : sideOf(event) === 'new' ? newBar.current : null
      if (bar) bar.scrollLeft += delta
    },
    [sides],
  )

  // Nothing picked in one diff carries over to the next.
  useEffect(() => {
    anchor.current = null
    drag.current = null
  }, [file])

  useEffect(() => {
    const end = () => {
      drag.current = null
    }
    window.addEventListener('mouseup', end)
    return () => window.removeEventListener('mouseup', end)
  }, [])

  /** Hunks on screen and the ones next to them, which get highlighted before they are scrolled into view. */
  const nearby = useMemo(() => {
    const wanted = new Set<HunkModel>()
    model.hunks.forEach((hunk, index) => {
      if (hunk.item > range.last || hunk.rowsAt + hunk.rows.length < range.first) return
      for (const neighbour of [model.hunks[index - 1], hunk, model.hunks[index + 1]]) {
        if (neighbour) wanted.add(neighbour)
      }
    })
    return [...wanted]
  }, [model, range])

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
  const runLines = useCallback((picked: LineSelection) => void hunkActions?.onLines?.(picked), [hunkActions])

  const press = useCallback(
    (hunk: number, row: number, side: Side | null, shiftKey: boolean) => {
      if (!selectable) return
      const from = anchor.current
      if (shiftKey && from) {
        // Shift extends the range from the line picked last, without unpicking anything.
        setSelection((previous) => withLines(previous, linesBetween(model, from, spotAt(model.hunks[hunk], row, side)), true))
        return
      }
      const under = lineUnder(model.hunks[hunk], row, side)
      if (!under) return
      const spot: Spot = { hunk, row, side: under.side }
      const add = !latest.current.get(hunk)?.has(under.line)
      anchor.current = spot
      drag.current = { spot, add, base: latest.current }
      setSelection(toggleLine(latest.current, hunk, under.line, add))
    },
    [model, selectable],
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
      setSelection(
        withLines(current.base, linesBetween(model, current.spot, spotAt(model.hunks[hunk], row, side)), current.add),
      )
    },
    [model],
  )

  const hasOld = file.status !== 'added' && Boolean(file.oldSha)
  const hasNew = file.status !== 'deleted' && Boolean(file.newSha)

  if (file.isImage && loadImage && (hasOld || hasNew)) {
    return <ImageDiff file={file} loadImage={loadImage} oldLabel={oldLabel} newLabel={newLabel} hasOld={hasOld} hasNew={hasNew} className={className} />
  }

  if (file.binary || file.isImage || file.hunks.length === 0) {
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

  const { tops, height } = model
  const last = tops.length - 1
  const first = Math.min(range.first, last)
  const end = Math.min(range.last, last)
  const items: ReactNode[] = []
  for (const hunk of model.hunks) {
    if (hunk.item > end || hunk.rowsAt + hunk.rows.length <= first) continue
    if (hunk.bar && hunk.item >= first) {
      items.push(
        <HunkBar
          key={`bar-${hunk.index}`}
          hunk={hunk}
          picked={pickedIn(selection, hunk.index)}
          actions={hunkActions}
          onHunk={runHunk}
          onLines={runLines}
        />,
      )
    }
    const highlight = language === null ? null : lookupHighlight(hunk.paint, language)
    const chosen = selection.get(hunk.index)
    const from = Math.max(first, hunk.rowsAt) - hunk.rowsAt
    const to = Math.min(end + 1, hunk.rowsAt + hunk.rows.length) - hunk.rowsAt
    for (let index = from; index < to; index++) {
      const row = hunk.rows[index]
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
          oldPicked={Boolean(chosen?.has(row.old))}
          newPicked={Boolean(chosen?.has(row.new))}
          selectable={selectable}
          onPress={press}
          onEnter={enter}
        />,
      )
    }
  }

  return (
    <div
      ref={rootRef}
      className={cx(
        'og-diff',
        layout === 'inline' && 'og-diff--inline',
        wrap && 'og-diff--wrap',
        sides && 'og-diff--sides',
        selectable && 'og-diff--selectable',
        className,
      )}
      data-testid="diff-view"
      onScroll={(event) => measure(event.currentTarget)}
      onWheel={wheel}
    >
      <div
        className="og-diff__content"
        style={
          {
            '--og-diff-num': `calc(${model.columns.digits}ch + 18px)`,
            '--og-diff-old': columnWidth(model.columns.old),
            '--og-diff-new': columnWidth(model.columns.new),
          } as CSSProperties
        }
      >
        {/* Spacers above and below take the room of the rows that are not rendered. */}
        <div className="og-diff__spacer" style={{ height: first <= end ? tops[first] : 0 }} />
        {items}
        <div className="og-diff__spacer" style={{ height: height - (first <= end && end + 1 < tops.length ? tops[end + 1] : 0) }} />
      </div>
      {sides && (
        // A scrollbar under each side, as wide as that side's longest line.
        <div className="og-diff__hscroll" style={{ '--og-diff-num': `calc(${model.columns.digits}ch + 18px)` } as CSSProperties}>
          <span />
          <div ref={oldBar} className="og-diff__hscroll-bar" data-testid="diff-scroll-old" onScroll={syncScroll}>
            <div style={{ width: columnWidth(model.columns.old) }} />
          </div>
          <span />
          <div ref={newBar} className="og-diff__hscroll-bar" data-testid="diff-scroll-new" onScroll={syncScroll}>
            <div style={{ width: columnWidth(model.columns.new) }} />
          </div>
        </div>
      )}
      {file.truncated && (
        <div className="og-diff__notice" role="status">
          The file is too large to show every change; the diff was cut off.
        </div>
      )}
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
