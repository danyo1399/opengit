/** The read-only, virtualised code panes that show each side of the merge. */
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type Ref, type RefObject, type UIEvent } from 'react'
import { Copy, FileQuestion, MessageSquarePlus } from 'lucide-react'
import { copyText } from '@renderer/state/actions/repository'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import type { PickedLine } from './mergeState'
import type { TokenLines } from './outputHighlight'
import { scrollEcho, type ScrollLineHandle } from './scrollSync'
import type { LineRange } from './sideRanges'
import { TokenRow, type LineCheckState } from './TokenRow'
import { useLineHeight } from './useLineHeight'
import type { WordSpan } from './wordDiff'

export interface CodePaneHandle extends ScrollLineHandle {
  /** Scroll so that `line` sits under a few lines of context. */
  scrollToLine(line: number, behavior: ScrollBehavior): void
  /** Scroll horizontally without reporting it back. */
  setScrollLeft(left: number): void
}

interface CodePaneProps {
  ref?: Ref<CodePaneHandle>
  side: 'ours' | 'theirs' | 'base'
  lines: string[]
  tokens: TokenLines
  /** Aligned visual row index -> 0-based file line index, or -1 for phantom rows. */
  rowToLine?: Int32Array
  /** Lines of the conflict being looked at. */
  active: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  /** Adds a line to the output; absent while picking would do nothing. */
  onPick: ((line: string) => void) | null
  /** The (fractional) line at the top, each time the pane is scrolled other than by `setScrollLine`. */
  onScrollLine?: (line: number) => void
  /** Horizontal scroll offset in pixels, each time the pane is scrolled other than by `setScrollLeft`. */
  onScrollLeft?: (left: number) => void
  /** Optional word-diff highlights for a visual row. */
  getWordSpans?: (row: number) => readonly WordSpan[] | undefined
  /** Accessible name. */
  label: string
  testId?: string
  onAddToChat?: (selection: { pane: 'ours' | 'theirs' | 'base'; startLine: number; endLine: number; selectedText: string }) => void
}

const OVERSCAN = 12
const CONTEXT_LINES = 3

function clampedRowTextRange(textEl: Element, range: Range): Range | null {
  if (range.collapsed || !range.intersectsNode(textEl)) return null
  const startsInside = textEl.contains(range.startContainer)
  const endsInside = textEl.contains(range.endContainer)
  const sub = textEl.ownerDocument.createRange()
  if (startsInside) sub.setStart(range.startContainer, range.startOffset)
  else sub.setStart(textEl, 0)
  if (endsInside) sub.setEnd(range.endContainer, range.endOffset)
  else sub.setEnd(textEl, textEl.childNodes.length)
  if (!startsInside && !endsInside) return sub
  if (startsInside && endsInside) return sub.collapsed ? null : sub
  if (startsInside) return !sub.collapsed || (textEl.textContent?.length ?? 0) === 0 ? sub : null
  return !sub.collapsed ? sub : null
}

function extractPaneSelection(
  container: Element,
  range: Range,
): { startLine: number; endLine: number; selectedText: string } | null {
  const pickedLines: number[] = []
  const textParts: string[] = []
  for (const rowEl of container.querySelectorAll<HTMLElement>('.og-merge-row[data-line]')) {
    const textEl = rowEl.querySelector('.og-merge-row__text')
    if (!textEl) continue
    const sub = clampedRowTextRange(textEl, range)
    if (!sub) continue
    const lineIdx = Number(rowEl.dataset.line)
    if (Number.isNaN(lineIdx) || lineIdx < 0) continue
    pickedLines.push(lineIdx + 1)
    textParts.push(sub.toString())
  }
  if (pickedLines.length === 0) return null
  return {
    startLine: pickedLines[0]!,
    endLine: pickedLines[pickedLines.length - 1]!,
    selectedText: textParts.join('\n'),
  }
}

export function CodePane({ ref, side, lines, tokens, rowToLine, active, activePicks, onTogglePick, onPick, onScrollLine, onScrollLeft, getWordSpans, label, testId, onAddToChat }: CodePaneProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const [echoY] = useState(() => scrollEcho('scrollTop'))
  const [echoX] = useState(() => scrollEcho('scrollLeft'))
  const lastScroll = useRef({ top: 0, left: 0 })
  const lineHeight = useLineHeight(scroller)
  const totalRows = rowToLine ? rowToLine.length : lines.length
  const [range, setRange] = useState({ first: 0, last: OVERSCAN * 2 })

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
    const last = Math.min(totalRows, Math.ceil((el.scrollTop + el.clientHeight) / lineHeight) + OVERSCAN)
    setRange((prev) => (prev.first === first && prev.last === last ? prev : { first, last }))
  }
  useLayoutEffect(updateRange, [totalRows, lineHeight])
  // A taller pane draws more rows.
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(() => updateRange())
    observer.observe(el)
    return () => observer.disconnect()
  }, [totalRows, lineHeight])

  const onScroll = () => {
    updateRange()
    const el = scroller.current
    if (!el) return
    const topChanged = Math.abs(el.scrollTop - lastScroll.current.top) >= 0.5
    const leftChanged = Math.abs(el.scrollLeft - lastScroll.current.left) >= 0.5
    lastScroll.current.top = el.scrollTop
    lastScroll.current.left = el.scrollLeft
    if (topChanged && echoY.isOwn(el)) onScrollLine?.(el.scrollTop / lineHeight)
    if (leftChanged && echoX.isOwn(el)) onScrollLeft?.(el.scrollLeft)
  }

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line, behavior) {
        scroller.current?.scrollTo({ top: Math.max(0, (line - CONTEXT_LINES) * lineHeight), behavior })
      },
      setScrollLine(line) {
        if (scroller.current) echoY.follow(scroller.current, line * lineHeight)
      },
      setScrollLeft(left) {
        if (scroller.current) echoX.follow(scroller.current, left)
      },
    }),
    [lineHeight],
  )

  // The body stands in for the whole aligned pane; only the rows near the viewport are drawn.
  const rows = []
  for (let i = range.first; i < Math.min(range.last, totalRows); i++) {
    const lineIndex = rowToLine ? rowToLine[i]! : i
    if (lineIndex < 0) {
      rows.push(
        <div key={i} className="og-merge-row og-merge-row--phantom" aria-hidden="true">
          <span className="og-merge-row__number" />
          <span className="og-merge-row__text" />
        </div>,
      )
      continue
    }
    const inConflict = active !== null && lineIndex >= active.start && lineIndex < active.end
    const lineText = lines[lineIndex]!
    let check: LineCheckState | undefined
    if (inConflict && onTogglePick && (side === 'ours' || side === 'theirs')) {
      const offset = lineIndex - active.start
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
        index={lineIndex}
        line={lineText}
        tokens={tokens[lineIndex]}
        wordSpans={getWordSpans?.(i)}
        check={check}
        number={lineIndex + 1}
        className={cx(onPick && 'og-merge-row--pickable', inConflict && 'og-merge-row--active', check?.checked && 'og-merge-row--picked')}
      />,
    )
  }

  // One handler for every row, so the rows themselves stay memoised.
  const onPickLine = (event: UIEvent<HTMLDivElement>) => {
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    if ((event.target as HTMLElement).closest('[data-testid="merge-line-check"]')) return
    const row = (event.target as HTMLElement).closest<HTMLElement>('[data-line]')
    if (onPick && row && event.currentTarget.contains(row)) onPick(lines[Number(row.dataset.line)]!)
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    const container = scroller.current
    if (!container) return
    const domSel = window.getSelection()
    const domRange = domSel && !domSel.isCollapsed && domSel.rangeCount > 0 ? domSel.getRangeAt(0) : null
    const clickedTextEl = (event.target as Element).closest('.og-merge-row__text')
    const hasPaneSelection = Boolean(domRange && domRange.intersectsNode(container))
    const inDomSelection = Boolean(
      hasPaneSelection && domRange && (!clickedTextEl || clampedRowTextRange(clickedTextEl, domRange) !== null),
    )

    let targetSelection: { startLine: number; endLine: number; selectedText: string } | null = null
    if (inDomSelection && domRange) {
      targetSelection = extractPaneSelection(container, domRange)
    }
    if (!targetSelection) {
      const row = (event.target as Element).closest<HTMLElement>('.og-merge-row[data-line]')
      if (row && container.contains(row)) {
        const lineIdx = Number(row.dataset.line)
        if (!Number.isNaN(lineIdx) && lineIdx >= 0 && lineIdx < lines.length) {
          targetSelection = { startLine: lineIdx + 1, endLine: lineIdx + 1, selectedText: lines[lineIdx] ?? '' }
        }
      }
    }
    if (!targetSelection) return

    event.preventDefault()
    const lineCount = targetSelection.endLine - targetSelection.startLine + 1
    const items: MenuItem[] = [
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: platform() === 'darwin' ? '⌘C' : 'Ctrl+C',
        disabled: targetSelection.selectedText.length === 0,
        onSelect: () => void copyText(targetSelection.selectedText, lineCount > 1 ? `${lineCount} lines` : 'Line'),
      },
    ]
    if (onAddToChat) {
      const picked = targetSelection
      items.push({
        label: 'Add to chat',
        icon: <MessageSquarePlus />,
        onSelect: () => onAddToChat({ pane: side, ...picked }),
      })
    }
    useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY })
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
      onContextMenu={onContextMenu}
    >
      <div
        className="og-merge-pane__body"
        style={{ height: totalRows * lineHeight, paddingTop: range.first * lineHeight }}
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
  onScrollLeft?: (left: number) => void
  getWordSpans?: (row: number) => readonly WordSpan[] | undefined
  /** The side's whole file, or null when that side deleted it. */
  lines: string[] | null
  tokens: TokenLines
  rowToLine?: Int32Array
  active: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  onPick: ((line: string) => void) | null
  headerAction?: ReactNode
  onAddToChat?: (selection: { pane: 'ours' | 'theirs' | 'base'; startLine: number; endLine: number; selectedText: string }) => void
}

/** One side of the merge, with a title bar naming the branch it comes from. */
export function SidePane({ side, label, paneRef, lines, tokens, rowToLine, active, activePicks, onTogglePick, onPick, onScrollLine, onScrollLeft, getWordSpans, headerAction, onAddToChat }: SidePaneProps) {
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
        rowToLine={rowToLine}
        active={active}
        activePicks={activePicks}
        onTogglePick={onTogglePick}
        onPick={onPick}
        onScrollLine={onScrollLine}
        onScrollLeft={onScrollLeft}
        getWordSpans={getWordSpans}
        label={`${title}: ${label}`}
        testId={`merge-${side}-pane`}
        onAddToChat={onAddToChat}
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
