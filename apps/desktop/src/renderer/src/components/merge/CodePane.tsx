/** The read-only, virtualised code panes that show each side of the merge. */
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type Ref, type RefObject, type UIEvent } from 'react'
import { FileQuestion } from 'lucide-react'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import type { PickedLine } from './mergeState'
import type { WordSpan } from './mergeWordDiff'
import type { TokenLines } from './outputHighlight'
import { scrollEcho, type ScrollLineHandle } from './scrollSync'
import type { LineRange } from './sideRanges'
import { TokenRow, type LineCheckState } from './TokenRow'
import { useLineHeight } from './useLineHeight'

export interface CodePaneHandle extends ScrollLineHandle {
  /** Scroll so that `line` sits under a few lines of context. */
  scrollToLine(line: number, behavior: ScrollBehavior): void
}

interface CodePaneProps {
  ref?: Ref<CodePaneHandle>
  side: 'ours' | 'theirs' | 'base'
  lines: string[]
  tokens: TokenLines
  wordSpans?: ReadonlyMap<number, readonly WordSpan[]>
  /** Lines of the conflict being looked at. */
  active: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  /** Adds a line to the output; absent while picking would do nothing. */
  onPick: ((line: string) => void) | null
  /** The (fractional) line at the top, each time the pane is scrolled other than by `setScrollLine`. */
  onScrollLine?: (line: number) => void
  /** Accessible name. */
  label: string
  testId?: string
}

const OVERSCAN = 12
const CONTEXT_LINES = 3

export function CodePane({ ref, side, lines, tokens, wordSpans, active, activePicks, onTogglePick, onPick, onScrollLine, label, testId }: CodePaneProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const [echo] = useState(scrollEcho)
  const lineHeight = useLineHeight(scroller)
  const [range, setRange] = useState({ first: 0, last: OVERSCAN * 2 })
  const [viewport, setViewport] = useState(0)

  const pickOrderByIndex = useMemo(() => {
    const map = new Map<number, number>()
    if (!activePicks || (side !== 'ours' && side !== 'theirs')) return map
    activePicks.forEach((item, pos) => {
      if (item.side === side) map.set(item.index, pos + 1)
    })
    return map
  }, [activePicks, side])

  const updateRange = () => {
    const el = scroller.current
    if (!el) return
    const first = Math.max(0, Math.floor(el.scrollTop / lineHeight) - OVERSCAN)
    const last = Math.min(lines.length, Math.ceil((el.scrollTop + el.clientHeight) / lineHeight) + OVERSCAN)
    setRange((prev) => (prev.first === first && prev.last === last ? prev : { first, last }))
    setViewport(el.clientHeight)
  }
  useLayoutEffect(updateRange, [lines.length, lineHeight])
  // A taller pane draws more rows.
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(() => updateRange())
    observer.observe(el)
    return () => observer.disconnect()
  }, [lines.length, lineHeight])

  const onScroll = () => {
    updateRange()
    const el = scroller.current
    if (el && echo.isOwn(el)) onScrollLine?.(el.scrollTop / lineHeight)
  }

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line, behavior) {
        scroller.current?.scrollTo({ top: Math.max(0, (line - CONTEXT_LINES) * lineHeight), behavior })
      },
      setScrollLine(line) {
        if (scroller.current) echo.follow(scroller.current, line * lineHeight)
      },
    }),
    [lineHeight],
  )

  // The body stands in for the whole file; only the rows near the viewport are drawn.
  const rows = []
  for (let i = range.first; i < Math.min(range.last, lines.length); i++) {
    const inConflict = active !== null && i >= active.start && i < active.end
    const lineText = lines[i]!
    let check: LineCheckState | undefined
    if (inConflict && onTogglePick && (side === 'ours' || side === 'theirs')) {
      const offset = i - active.start
      const order = pickOrderByIndex.get(offset)
      check = {
        checked: order !== undefined,
        order,
        side,
        onToggle: () => onTogglePick(offset, lineText),
      }
    }
    rows.push(
      <TokenRow
        key={i}
        index={i}
        line={lineText}
        tokens={tokens[i]}
        wordSpans={wordSpans?.get(i)}
        check={check}
        number={i + 1}
        className={cx(onPick && 'og-merge-row--pickable', inConflict && 'og-merge-row--active', check?.checked && 'og-merge-row--picked')}
      />,
    )
  }

  // One handler for every row, so the rows themselves stay memoised.
  const onPickLine = (event: UIEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('[data-testid="merge-line-check"]')) return
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-line]')
    if (onPick && row && event.currentTarget.contains(row)) onPick(lines[Number(row.dataset.line)]!)
  }

  return (
    <div
      ref={scroller}
      className="og-merge-pane__code"
      data-testid={testId}
      tabIndex={0}
      role="region"
      aria-label={label}
      onScroll={onScroll}
      onClick={onPick ? onPickLine : undefined}
    >
      {/* Room to scroll the last line to the top, so the side keeps in step with a longer output. */}
      <div
        className="og-merge-pane__body"
        style={{ height: lines.length * lineHeight + Math.max(0, viewport - lineHeight), paddingTop: range.first * lineHeight }}
      >
        {rows}
      </div>
    </div>
  )
}

interface SidePaneProps {
  side: 'ours' | 'theirs' | 'base'
  label: string
  paneRef: RefObject<CodePaneHandle | null>
  onScrollLine?: (line: number) => void
  /** The side's whole file, or null when that side deleted it. */
  lines: string[] | null
  tokens: TokenLines
  wordSpans?: ReadonlyMap<number, readonly WordSpan[]>
  active: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  onPick: ((line: string) => void) | null
  headerAction?: ReactNode
}

/** One side of the merge, with a title bar naming the branch it comes from. */
export function SidePane({ side, label, paneRef, lines, tokens, wordSpans, active, activePicks, onTogglePick, onPick, onScrollLine, headerAction }: SidePaneProps) {
  const title = side === 'ours' ? 'Ours' : side === 'theirs' ? 'Theirs' : 'Base'
  const dot = <i className={cx('og-merge__dot', `og-merge__dot--${side}`)} />
  let content: ReactElement
  if (lines) {
    content = (
      <CodePane
        ref={paneRef}
        side={side}
        lines={lines}
        tokens={tokens}
        wordSpans={wordSpans}
        active={active}
        activePicks={activePicks}
        onTogglePick={onTogglePick}
        onPick={onPick}
        onScrollLine={onScrollLine}
        label={`${title}: ${label}`}
        testId={`merge-${side}-pane`}
      />
    )
  } else {
    content = (
      <EmptyState
        icon={FileQuestion}
        title={side === 'ours' ? 'Deleted on our side' : side === 'theirs' ? 'Deleted on their side' : 'No common ancestor'}
        className="og-merge-pane__empty"
      />
    )
  }
  return (
    <section className={cx('og-merge-pane', `og-merge-pane--${side}`)}>
      <h2 className="og-merge-pane__header">
        {dot}
        {title}
        <span className="og-merge-pane__label">{label}</span>
        {onPick && !headerAction && <span className="og-merge-pane__hint">Click a line to add it</span>}
        {headerAction && <span className="og-merge-pane__tools">{headerAction}</span>}
      </h2>
      {content}
    </section>
  )
}
