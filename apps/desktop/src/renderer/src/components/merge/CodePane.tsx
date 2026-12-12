/** The read-only, virtualised code panes that show each side of the merge. */
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type Ref, type RefObject } from 'react'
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
import { TokenRow, renderTokens, type LineCheckState } from './TokenRow'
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
  /** Aligned visual row index -> 0-based file line index, or -1 for phantom/deleted rows. */
  rowToLine?: Int32Array
  /** Aligned visual row index -> 0-based base line index deleted by this side, or -1. */
  deletedBaseRowToLine?: Int32Array
  /** Base file lines and tokens, used to display deleted base lines inline. */
  baseLines?: readonly string[] | null
  baseTokens?: TokenLines
  /** Lines of the conflict being looked at. */
  active: LineRange | null
  /** Base lines of the conflict being looked at, to highlight active deletions. */
  activeBase?: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  /** The (fractional) line at the top, each time the pane is scrolled other than by `setScrollLine`. */
  onScrollLine?: (line: number) => void
  /** Horizontal scroll offset in pixels, each time the pane is scrolled other than by `setScrollLeft`. */
  onScrollLeft?: (left: number) => void
  /** Optional word-diff highlights for a visual row. */
  getWordSpans?: (row: number) => readonly WordSpan[] | undefined
  /** Accessible name. */
  label: string
  testId?: string
  onAddToChat?: (selection: {
    pane: 'ours' | 'theirs' | 'base'
    startLine: number
    endLine: number
    startColumn?: number
    endColumn?: number
    selectedText: string
  }) => void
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
): { startLine: number; endLine: number; startColumn?: number; endColumn?: number; selectedText: string } | null {
  const pickedLines: number[] = []
  const textParts: string[] = []
  let first: { startOffset: number; endOffset: number; fullLength: number; partLength: number } | null = null
  let last: { startOffset: number; endOffset: number; fullLength: number; partLength: number } | null = null
  for (const rowEl of container.querySelectorAll<HTMLElement>('.og-merge-row[data-line]')) {
    const textEl = rowEl.querySelector('.og-merge-row__text')
    if (!textEl) continue
    const sub = clampedRowTextRange(textEl, range)
    if (!sub) continue
    const lineIdx = Number(rowEl.dataset.line)
    if (Number.isNaN(lineIdx) || lineIdx < 0) continue
    const part = sub.toString()
    pickedLines.push(lineIdx + 1)
    textParts.push(part)

    const fullLength = textEl.textContent?.length ?? 0
    const prefix = textEl.ownerDocument.createRange()
    prefix.setStart(textEl, 0)
    prefix.setEnd(sub.startContainer, sub.startOffset)
    const startOffset = prefix.toString().length
    const span = {
      startOffset,
      endOffset: startOffset + part.length,
      fullLength,
      partLength: part.length,
    }
    if (!first) first = span
    last = span
  }
  if (pickedLines.length === 0 || !first || !last) return null
  const isPartial =
    pickedLines.length === 1
      ? first.partLength > 0 && (first.startOffset > 0 || first.endOffset < first.fullLength)
      : last.endOffset > 0 && (first.startOffset > 0 || last.endOffset < last.fullLength)
  return {
    startLine: pickedLines[0]!,
    endLine: pickedLines[pickedLines.length - 1]!,
    ...(isPartial ? { startColumn: first.startOffset + 1, endColumn: last.endOffset } : {}),
    selectedText: textParts.join('\n'),
  }
}

export function CodePane({ ref, side, lines, tokens, rowToLine, deletedBaseRowToLine, baseLines, baseTokens, active, activeBase, activePicks, onTogglePick, onScrollLine, onScrollLeft, getWordSpans, label, testId, onAddToChat }: CodePaneProps) {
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
      const deletedBaseIdx = deletedBaseRowToLine ? deletedBaseRowToLine[i]! : -1
      if (deletedBaseIdx >= 0 && baseLines && deletedBaseIdx < baseLines.length) {
        const inConflict = activeBase !== null && activeBase !== undefined && deletedBaseIdx >= activeBase.start && deletedBaseIdx < activeBase.end
        const deletedText = baseLines[deletedBaseIdx]!
        rows.push(
          <div
            key={i}
            className={cx('og-merge-row', 'og-merge-row--deleted', inConflict && 'og-merge-row--deleted-active')}
            data-testid="merge-deleted-row"
            data-deleted-base-line={deletedBaseIdx}
            title="Deleted from base"
          >
            <span className="og-merge-row__number og-merge-row__number--deleted" aria-hidden="true">
              <span className="og-merge-row__del-sign">−</span>
            </span>
            <span className="og-merge-row__text og-merge-row__text--deleted">
              {renderTokens(deletedText, baseTokens?.[deletedBaseIdx])}
            </span>
          </div>,
        )
        continue
      }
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
        className={cx(inConflict && 'og-merge-row--active', check?.checked && 'og-merge-row--picked')}
      />,
    )
  }

  const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 2) return
    const container = scroller.current
    if (!container) return
    const domSel = window.getSelection()
    const domRange = domSel && !domSel.isCollapsed && domSel.rangeCount > 0 ? domSel.getRangeAt(0) : null
    const clickedTextEl = (event.target as Element).closest('.og-merge-row__text')
    if (domRange && domRange.intersectsNode(container) && (!clickedTextEl || clampedRowTextRange(clickedTextEl, domRange) !== null)) {
      // Preserve active text selection on macOS before contextmenu fires.
      event.preventDefault()
    }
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

    let targetSelection: {
      startLine: number
      endLine: number
      startColumn?: number
      endColumn?: number
      selectedText: string
    } | null = null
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
      onMouseDown={onMouseDown}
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
  deletedBaseRowToLine?: Int32Array
  baseLines?: readonly string[] | null
  baseTokens?: TokenLines
  active: LineRange | null
  activeBase?: LineRange | null
  activePicks?: readonly PickedLine[]
  onTogglePick?: (indexInConflict: number, line: string) => void
  headerAction?: ReactNode
  onAddToChat?: (selection: {
    pane: 'ours' | 'theirs' | 'base'
    startLine: number
    endLine: number
    startColumn?: number
    endColumn?: number
    selectedText: string
  }) => void
}

/** One side of the merge, with a title bar naming the branch it comes from. */
export function SidePane({ side, label, paneRef, lines, tokens, rowToLine, deletedBaseRowToLine, baseLines, baseTokens, active, activeBase, activePicks, onTogglePick, onScrollLine, onScrollLeft, getWordSpans, headerAction, onAddToChat }: SidePaneProps) {
  const title = side === 'ours' ? 'Ours' : side === 'theirs' ? 'Theirs' : 'Base'
  const dot = <i className={cx('og-merge__dot', `og-merge__dot--${side}`)} />
  const canPick = Boolean(lines && onTogglePick && active && active.end > active.start && (side === 'ours' || side === 'theirs'))
  const pickedCount = activePicks && (side === 'ours' || side === 'theirs') ? activePicks.filter((item) => item.side === side).length : 0
  let content: ReactElement
  if (lines) {
    content = (
      <CodePane
        ref={paneRef}
        side={side}
        lines={lines}
        tokens={tokens}
        rowToLine={rowToLine}
        deletedBaseRowToLine={deletedBaseRowToLine}
        baseLines={baseLines}
        baseTokens={baseTokens}
        active={active}
        activeBase={activeBase}
        activePicks={activePicks}
        onTogglePick={onTogglePick}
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
        {canPick && <span className="og-merge-pane__hint">Check lines to add</span>}
        {(pickedCount > 0 || headerAction) && (
          <span className="og-merge-pane__tools">
            {pickedCount > 0 && (
              <span
                className={cx('og-merge-pane__picked-badge', `og-merge-pane__picked-badge--${side}`)}
                data-testid={`merge-${side}-picked-count`}
              >
                {pickedCount} added
              </span>
            )}
            {headerAction}
          </span>
        )}
      </h2>
      {content}
    </section>
  )
}
