import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { Copy, MessageSquarePlus, Search, SquarePen } from 'lucide-react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { copyText } from '@renderer/state/actions/repository'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { writeClipboardText } from '@renderer/util/clipboard'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import {
  clampSelection,
  extractSelectedText,
  isPlatformModKey,
  isSelectionEmpty,
  lineSelectionAt,
  normalizeSelection,
  selectAllRange,
  selectionRangeForLine,
  wordSelectionAt,
  type TextPoint,
  type TextSelection,
} from './codeSelection'
import type { LineSearchMatch } from './editorSearch'
import './CodeView.css'

export const CODE_LINE_HEIGHT = 20
const CHUNK = 200
const OVERSCAN = 20
/** Horizontal padding (14px + 10px) and 1px right border of `.og-code__gutter` / `.og-editor__gutter`, plus 1px for subpixel rounding. */
const GUTTER_CHROME_PX = 26

export interface CodeViewHandle {
  focus(): void
  selectAll(): void
  clearSelection(): void
  getSelectedText(): string
}

/** Border-box width for a line-number gutter holding `lineCount` lines. */
export function lineNumberGutterWidth(lineCount: number): string {
  const digits = Math.max(2, String(Math.max(1, lineCount)).length)
  return `calc(${digits}ch + ${GUTTER_CHROME_PX}px)`
}

/** Turn a line's text into coloured spans. */
export function renderTokens(text: string, tokens: readonly SyntaxToken[]): ReactNode {
  if (tokens.length === 0) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const token of tokens) {
    if (token.offset > cursor) parts.push(text.slice(cursor, token.offset))
    const content = text.slice(token.offset, token.offset + token.length)
    parts.push(
      <span key={token.offset} style={{ color: token.color, ...(token.style ? { fontStyle: token.style.includes('italic') ? 'italic' : undefined, fontWeight: token.style.includes('bold') ? 600 : undefined } : {}) }}>
        {content}
      </span>,
    )
    cursor = token.offset + token.length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

/** Render syntax-coloured tokens overlaid with search match highlights and optional virtual selection. */
export function renderHighlightedTokens(
  text: string,
  tokens: readonly SyntaxToken[],
  matches?: readonly LineSearchMatch[],
  matchClass = 'og-code__match',
  activeClass = 'og-code__match--current',
  selection?: { start: number; end: number } | null,
): ReactNode {
  const hasMatches = Boolean(matches?.length)
  const hasSelection = Boolean(selection && selection.end > selection.start)
  if (!hasMatches && !hasSelection) return renderTokens(text, tokens)

  const cuts = new Set<number>([0, text.length])
  for (const token of tokens) {
    const start = Math.max(0, Math.min(token.offset, text.length))
    const end = Math.max(start, Math.min(token.offset + token.length, text.length))
    cuts.add(start)
    cuts.add(end)
  }
  if (matches) {
    for (const match of matches) {
      const start = Math.max(0, Math.min(match.start, text.length))
      const end = Math.max(start, Math.min(match.end, text.length))
      cuts.add(start)
      cuts.add(end)
    }
  }
  if (hasSelection && selection) {
    const start = Math.max(0, Math.min(selection.start, text.length))
    const end = Math.max(start, Math.min(selection.end, text.length))
    cuts.add(start)
    cuts.add(end)
  }

  const points = [...cuts].sort((a, b) => a - b)
  const parts: ReactNode[] = []
  let tokenIdx = 0
  let matchIdx = 0

  for (let p = 0; p < points.length - 1; p++) {
    const start = points[p]!
    const end = points[p + 1]!
    if (end <= start) continue

    while (tokenIdx < tokens.length && tokens[tokenIdx]!.offset + tokens[tokenIdx]!.length <= start) tokenIdx++
    while (matches && matchIdx < matches.length && matches[matchIdx]!.end <= start) matchIdx++

    const token = tokens[tokenIdx]
    const activeToken = token && token.offset <= start && token.offset + token.length >= end ? token : undefined
    const match = matches?.[matchIdx]
    const activeMatch = match && match.start <= start && match.end >= end ? match : undefined
    const inSelection = Boolean(hasSelection && selection && selection.start <= start && selection.end >= end)

    const slice = text.slice(start, end)
    let node: ReactNode = activeToken ? (
      <span
        key={`t-${p}`}
        style={{
          color: activeToken.color,
          ...(activeToken.style
            ? {
                fontStyle: activeToken.style.includes('italic') ? 'italic' : undefined,
                fontWeight: activeToken.style.includes('bold') ? 600 : undefined,
              }
            : {}),
        }}
      >
        {slice}
      </span>
    ) : (
      slice
    )

    if (activeMatch) {
      node = (
        <mark key={`m-${p}`} className={cx(matchClass, activeMatch.active && activeClass)}>
          {node}
        </mark>
      )
    }

    if (inSelection) {
      node = (
        <span key={`s-${p}`} className="og-code__selection">
          {node}
        </span>
      )
    }

    parts.push(node)
  }

  return parts
}

interface CodeViewProps {
  ref?: Ref<CodeViewHandle>
  /** The file, one entry per line. */
  lines: readonly string[]
  language: string | null
  /** Content at the start of a line: its number, blame information, … */
  gutter?: (line: number) => ReactNode
  /** Extra class for a line, e.g. to tint blame groups. */
  lineClass?: (line: number) => string | undefined
  /** Zero-based line to scroll to and highlight. */
  focusLine?: number
  /** Incremented to re-scroll to `focusLine` even when its line number did not change. */
  focusNonce?: number
  /** Search match highlights keyed by 0-based line index. */
  lineMatches?: ReadonlyMap<number, readonly LineSearchMatch[]>
  /** Width of the gutter when it holds more than a line number, e.g. blame information. */
  gutterWidth?: string
  wordWrap?: boolean
  onEdit?: () => void
  onOpenFind?: () => void
  onAddToChat?: (selection: {
    startLine: number
    endLine: number
    startColumn?: number
    endColumn?: number
    selectedText: string
  }) => void
  className?: string
}

const WRAP_FLOW_MAX_LINES = 20_000

/**
 * A fast, read-only view of a text file. Only the visible lines are rendered
 * and highlighted, so files with hundreds of thousands of lines stay smooth.
 * Selection is tracked by logical line/column so dragging past the virtualized
 * viewport never unselects off-screen lines.
 */
export function CodeView({
  ref,
  lines,
  language,
  gutter,
  lineClass,
  focusLine,
  focusNonce,
  lineMatches,
  gutterWidth,
  wordWrap,
  onEdit,
  onOpenFind,
  onAddToChat,
  className,
}: CodeViewProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const [range, setRange] = useState({ start: 0, end: 100 })
  const [ready, invalidate] = useReducer((value: number) => value + 1, 0)
  const [selection, setSelectionState] = useState<TextSelection | null>(null)
  const selectionRef = useRef<TextSelection | null>(null)
  const linesRef = useRef(lines)
  linesRef.current = lines
  const wrapFlow = Boolean(wordWrap && lines.length <= WRAP_FLOW_MAX_LINES)
  const wrapFlowRef = useRef(wrapFlow)
  wrapFlowRef.current = wrapFlow

  const draggingRef = useRef(false)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const autoScrollRafRef = useRef<number | null>(null)

  const updateSelection = useCallback((next: TextSelection | null) => {
    selectionRef.current = next
    setSelectionState(next)
  }, [])

  const getSelectedTextNow = useCallback(() => {
    const current = selectionRef.current
    if (!current || linesRef.current.length === 0) return ''
    return extractSelectedText(linesRef.current, current)
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        scrollerRef.current?.focus()
      },
      selectAll() {
        const next = selectAllRange(linesRef.current)
        if (next) updateSelection(next)
        scrollerRef.current?.focus({ preventScroll: true })
      },
      clearSelection() {
        updateSelection(null)
      },
      getSelectedText() {
        return getSelectedTextNow()
      },
    }),
    [getSelectedTextNow, updateSelection],
  )

  // Tokens are computed one chunk at a time and kept until the text, language or theme changes.
  const cache = useMemo(() => new Map<number, SyntaxToken[][]>(), [lines, language, ready])
  const tokensFor = (line: number): SyntaxToken[][] => {
    const start = Math.floor(line / CHUNK) * CHUNK
    let chunk = cache.get(start)
    if (!chunk) {
      chunk = highlightLines(lines.slice(start, start + CHUNK), language)
      cache.set(start, chunk)
    }
    return chunk
  }

  const pointFromClient = useCallback((clientX: number, clientY: number): TextPoint => {
    const container = scrollerRef.current
    const currentLines = linesRef.current
    if (!container || currentLines.length === 0) return { line: 0, column: 0 }

    const rect = container.getBoundingClientRect()
    let line: number
    if (wrapFlowRef.current) {
      const hit = container.ownerDocument
        .elementsFromPoint?.(clientX, clientY)
        .find((el) => el instanceof HTMLElement && el.closest('.og-code__line[data-line]') && container.contains(el))
      const hitRow = hit?.closest<HTMLElement>('.og-code__line[data-line]')
      if (hitRow && hitRow.dataset.line !== undefined) {
        line = Number(hitRow.dataset.line)
      } else {
        const rowEls = container.querySelectorAll<HTMLElement>('.og-code__line[data-line]')
        if (rowEls.length === 0) return { line: 0, column: 0 }
        const firstRect = rowEls[0]!.getBoundingClientRect()
        if (clientY < firstRect.top) return { line: 0, column: 0 }
        const lastEl = rowEls[rowEls.length - 1]!
        const lastRect = lastEl.getBoundingClientRect()
        if (clientY >= lastRect.bottom) {
          const last = currentLines.length - 1
          return { line: last, column: currentLines[last]!.length }
        }
        let lo = 0
        let hi = rowEls.length - 1
        let matched = 0
        while (lo <= hi) {
          const mid = (lo + hi) >> 1
          const r = rowEls[mid]!.getBoundingClientRect()
          if (clientY < r.top) {
            hi = mid - 1
          } else if (clientY >= r.bottom) {
            matched = mid
            lo = mid + 1
          } else {
            matched = mid
            break
          }
        }
        line = Number(rowEls[matched]!.dataset.line ?? matched)
      }
    } else {
      const rawLine = Math.floor((clientY - rect.top + container.scrollTop) / CODE_LINE_HEIGHT)
      if (rawLine < 0) return { line: 0, column: 0 }
      if (rawLine >= currentLines.length) {
        const last = currentLines.length - 1
        return { line: last, column: currentLines[last]!.length }
      }
      line = rawLine
    }

    const lineText = currentLines[line] ?? ''
    if (lineText.length === 0) return { line, column: 0 }

    const lineEl = container.querySelector<HTMLElement>(`.og-code__line[data-line="${line}"] .og-code__text`)
    if (lineEl) {
      const textRect = lineEl.getBoundingClientRect()
      const style = getComputedStyle(lineEl)
      const padLeft = parseFloat(style.paddingLeft) || 0
      const padRight = parseFloat(style.paddingRight) || 0
      if (!wrapFlowRef.current) {
        if (clientX <= textRect.left + padLeft) return { line, column: 0 }
        if (clientX >= textRect.right - padRight) return { line, column: lineText.length }
      }

      const probeX = wrapFlowRef.current
        ? Math.max(textRect.left + padLeft + 1, Math.min(textRect.right - padRight - 1, clientX))
        : clientX
      const probeY = wrapFlowRef.current
        ? Math.max(textRect.top + 1, Math.min(textRect.bottom - 1, clientY))
        : Math.max(textRect.top + 1, Math.min(textRect.bottom - 1, textRect.top + textRect.height / 2))
      let node: Node | null = null
      let offset = 0
      const doc = container.ownerDocument as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
      }
      if (typeof doc.caretPositionFromPoint === 'function') {
        const pos = doc.caretPositionFromPoint(probeX, probeY)
        if (pos) {
          node = pos.offsetNode
          offset = pos.offset
        }
      } else if (typeof doc.caretRangeFromPoint === 'function') {
        const caretRange = doc.caretRangeFromPoint(probeX, probeY)
        if (caretRange) {
          node = caretRange.startContainer
          offset = caretRange.startOffset
        }
      }
      if (node && lineEl.contains(node)) {
        const caretRange = doc.createRange()
        caretRange.setStart(lineEl, 0)
        caretRange.setEnd(node, offset)
        const column = caretRange.toString().replace(/\u200b/g, '').length
        return { line, column: Math.max(0, Math.min(lineText.length, column)) }
      }

      const fontSize = parseFloat(getComputedStyle(container).fontSize) || 12
      const charWidth = fontSize * 0.6
      const column = Math.round((clientX - (textRect.left + padLeft)) / charWidth)
      return { line, column: Math.max(0, Math.min(lineText.length, column)) }
    }

    const gutterEl = container.querySelector<HTMLElement>('.og-code__gutter')
    const textLeft = rect.left + (gutterEl?.getBoundingClientRect().width ?? 40) + 14 - container.scrollLeft
    const fontSize = parseFloat(getComputedStyle(container).fontSize) || 12
    const charWidth = fontSize * 0.6
    const column = Math.round((clientX - textLeft) / charWidth)
    return { line, column: Math.max(0, Math.min(lineText.length, column)) }
  }, [])

  const measure = useCallback(() => {
    if (wrapFlowRef.current) return
    const element = scrollerRef.current
    if (!element) return
    const currentLines = linesRef.current
    const start = Math.max(0, Math.floor(element.scrollTop / CODE_LINE_HEIGHT) - OVERSCAN)
    const end = Math.min(currentLines.length, Math.ceil((element.scrollTop + element.clientHeight) / CODE_LINE_HEIGHT) + OVERSCAN)
    setRange((current) => (current.start === start && current.end === end ? current : { start, end }))
  }, [])

  const onScroll = useCallback(() => {
    measure()
    if (draggingRef.current && lastPointerRef.current && selectionRef.current) {
      const nextFocus = pointFromClient(lastPointerRef.current.x, lastPointerRef.current.y)
      updateSelection({ anchor: selectionRef.current.anchor, focus: nextFocus })
    }
  }, [measure, pointFromClient, updateSelection])

  useEffect(() => {
    measure()
    const element = scrollerRef.current
    if (!element || wrapFlow) return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [lines, wrapFlow, measure])

  // Re-colour when the highlighter becomes ready or the theme changes.
  useEffect(() => subscribeHighlighting(invalidate), [])

  useEffect(() => {
    if (focusLine === undefined || !scrollerRef.current) return
    if (wrapFlow) {
      scrollerRef.current
        .querySelector<HTMLElement>(`.og-code__line[data-line="${focusLine}"]`)
        ?.scrollIntoView({ block: 'center' })
      return
    }
    scrollerRef.current.scrollTop = Math.max(0, (focusLine - 5) * CODE_LINE_HEIGHT)
    measure()
  }, [focusLine, focusNonce, lines, wrapFlow, measure])

  // Support native Edit -> Copy and Edit -> Select All when focus is inside CodeView.
  useEffect(() => {
    const onDocCopy = (event: ClipboardEvent) => {
      const el = scrollerRef.current
      if (!el) return
      const active = document.activeElement
      if (!active || !el.contains(active)) return
      const text = getSelectedTextNow()
      if (!text) return
      event.preventDefault()
      event.clipboardData?.setData('text/plain', text)
    }
    const onSelectAllEvent = (event: Event) => {
      const el = scrollerRef.current
      if (!el) return
      const active = document.activeElement
      if (!active || !el.contains(active)) return
      event.preventDefault()
      const next = selectAllRange(linesRef.current)
      if (next) updateSelection(next)
    }
    document.addEventListener('copy', onDocCopy)
    window.addEventListener('opengit:select-all', onSelectAllEvent)
    return () => {
      document.removeEventListener('copy', onDocCopy)
      window.removeEventListener('opengit:select-all', onSelectAllEvent)
    }
  }, [getSelectedTextNow, updateSelection])

  // Clean up drag timers on unmount.
  useEffect(() => {
    return () => {
      if (autoScrollRafRef.current !== null) cancelAnimationFrame(autoScrollRafRef.current)
      draggingRef.current = false
    }
  }, [])

  const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    if ((event.target as Element).closest('.og-code__gutter')) return
    const container = scrollerRef.current
    if (!container) return

    container.focus({ preventScroll: true })
    event.preventDefault()

    const point = pointFromClient(event.clientX, event.clientY)
    const currentLines = linesRef.current

    if (event.shiftKey && selectionRef.current) {
      updateSelection({ anchor: selectionRef.current.anchor, focus: point })
    } else if (event.detail >= 3) {
      updateSelection(lineSelectionAt(currentLines, point.line))
      return
    } else if (event.detail === 2) {
      updateSelection(wordSelectionAt(currentLines, point))
      return
    } else {
      updateSelection({ anchor: point, focus: point })
    }

    draggingRef.current = true
    lastPointerRef.current = { x: event.clientX, y: event.clientY }

    const stepAutoScroll = () => {
      if (!draggingRef.current || !lastPointerRef.current || !scrollerRef.current) {
        autoScrollRafRef.current = null
        return
      }
      const el = scrollerRef.current
      const rect = el.getBoundingClientRect()
      const { x, y } = lastPointerRef.current
      const edge = 8
      let dy = 0
      let dx = 0
      if (y < rect.top + edge) dy = -Math.max(4, Math.min(28, (rect.top + edge - y) * 0.45))
      else if (y > rect.bottom - edge) dy = Math.max(4, Math.min(28, (y - (rect.bottom - edge)) * 0.45))
      if (x < rect.left + edge) dx = -Math.max(4, Math.min(28, (rect.left + edge - x) * 0.45))
      else if (x > rect.right - edge) dx = Math.max(4, Math.min(28, (x - (rect.right - edge)) * 0.45))

      if (dy !== 0 || dx !== 0) {
        if (dy !== 0) el.scrollTop += dy
        if (dx !== 0) el.scrollLeft += dx
        const nextFocus = pointFromClient(x, y)
        if (selectionRef.current) {
          updateSelection({ anchor: selectionRef.current.anchor, focus: nextFocus })
        }
        autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll)
      } else {
        autoScrollRafRef.current = null
      }
    }

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!draggingRef.current) return
      lastPointerRef.current = { x: moveEvent.clientX, y: moveEvent.clientY }
      const nextFocus = pointFromClient(moveEvent.clientX, moveEvent.clientY)
      if (selectionRef.current) {
        updateSelection({ anchor: selectionRef.current.anchor, focus: nextFocus })
      }
      const el = scrollerRef.current
      if (el) {
        const rect = el.getBoundingClientRect()
        const outside =
          moveEvent.clientY < rect.top + 8 ||
          moveEvent.clientY > rect.bottom - 8 ||
          moveEvent.clientX < rect.left + 8 ||
          moveEvent.clientX > rect.right - 8
        if (outside && autoScrollRafRef.current === null) {
          autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll)
        }
      }
    }

    const onMouseUp = () => {
      draggingRef.current = false
      lastPointerRef.current = null
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current)
        autoScrollRafRef.current = null
      }
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }

    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    const os = platform()
    if (!isPlatformModKey(event, os)) return
    const lower = event.key.toLowerCase()
    if (lower === 'a') {
      event.preventDefault()
      event.stopPropagation()
      const next = selectAllRange(linesRef.current)
      if (next) updateSelection(next)
    } else if (lower === 'c') {
      const text = getSelectedTextNow()
      if (!text) return
      event.preventDefault()
      event.stopPropagation()
      void writeClipboardText(text)
    }
  }

  const onCopy = (event: ReactClipboardEvent<HTMLDivElement>) => {
    const text = getSelectedTextNow()
    if (!text) return
    event.preventDefault()
    event.clipboardData.setData('text/plain', text)
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const currentLines = linesRef.current
    const clamped = selectionRef.current ? clampSelection(selectionRef.current, currentLines) : null
    const hasSelection = Boolean(clamped && !isSelectionEmpty(clamped))
    const selectedText = hasSelection && clamped ? extractSelectedText(currentLines, clamped) : ''
    const clickedPoint = pointFromClient(event.clientX, event.clientY)
    const normalized = hasSelection && clamped ? normalizeSelection(clamped) : null
    const startLine = normalized ? normalized.start.line + 1 : clickedPoint.line + 1
    const endLine = normalized
      ? normalized.end.column === 0 && normalized.end.line > normalized.start.line
        ? normalized.end.line
        : normalized.end.line + 1
      : clickedPoint.line + 1
    let startColumn: number | undefined
    let endColumn: number | undefined
    if (normalized) {
      const lastLineLen = currentLines[endLine - 1]?.length ?? 0
      const endCol0 =
        normalized.end.column === 0 && normalized.end.line > normalized.start.line
          ? lastLineLen
          : normalized.end.column
      const startCol = normalized.start.column + 1
      const endCol = Math.min(endCol0, lastLineLen)
      const isPartial =
        endCol > 0 &&
        (startLine !== endLine || startCol <= endCol) &&
        (startCol > 1 || endCol < lastLineLen)
      if (isPartial) {
        startColumn = startCol
        endColumn = endCol
      }
    }
    const lineCount = endLine - startLine + 1
    const p = platform()

    const items: MenuItem[] = [
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: p === 'darwin' ? '⌘C' : 'Ctrl+C',
        disabled: !hasSelection,
        onSelect: () => {
          void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Selection')
          scrollerRef.current?.focus({ preventScroll: true })
        },
      },
      {
        label: 'Select all',
        shortcut: p === 'darwin' ? '⌘A' : 'Ctrl+A',
        disabled: currentLines.length === 0,
        onSelect: () => {
          const next = selectAllRange(currentLines)
          if (next) updateSelection(next)
          scrollerRef.current?.focus({ preventScroll: true })
        },
      },
      ...(onEdit
        ? [
            { type: 'separator' as const },
            {
              label: 'Edit file',
              icon: <SquarePen />,
              onSelect: onEdit,
            },
          ]
        : []),
      ...(onOpenFind
        ? [
            { type: 'separator' as const },
            {
              label: 'Find…',
              icon: <Search />,
              shortcut: p === 'darwin' ? '⌘F' : 'Ctrl+F',
              onSelect: onOpenFind,
            },
          ]
        : []),
      ...(onAddToChat ? [{ type: 'separator' as const }] : []),
      ...(onAddToChat
        ? [
            {
              label: 'Add to chat',
              icon: <MessageSquarePlus />,
              onSelect: () =>
                onAddToChat({
                  startLine,
                  endLine,
                  ...(startColumn !== undefined && endColumn !== undefined ? { startColumn, endColumn } : {}),
                  selectedText: selectedText || (currentLines[startLine - 1] ?? ''),
                }),
            },
          ]
        : []),
    ]
    useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY })
  }

  if (lines.length === 0) {
    return <div className={cx('og-code og-code--empty', className)}>Empty file</div>
  }

  const activeSelection = selection ? clampSelection(selection, lines) : null
  const width = gutterWidth ?? lineNumberGutterWidth(lines.length)
  const renderRangeStart = wrapFlow ? 0 : range.start
  const visible = wrapFlow ? lines : lines.slice(range.start, range.end)

  const rows = visible.map((text, index) => {
    const line = renderRangeStart + index
    const tokens = tokensFor(line)[line % CHUNK] ?? []
    const lineSel = selectionRangeForLine(line, text.length, activeSelection)
    return (
      <div key={line} data-line={line} className={cx('og-code__line', lineClass?.(line), line === focusLine && 'og-code__line--focus')}>
        <span className="og-code__gutter" style={{ width }}>
          {gutter ? gutter(line) : line + 1}
        </span>
        <span className="og-code__text">
          {text === '' ? (
            lineSel?.fullLine ? (
              <span className="og-code__selection og-code__selection--eol">{'\u200b'}</span>
            ) : (
              '\u200b'
            )
          ) : (
            <>
              {renderHighlightedTokens(text, tokens, lineMatches?.get(line), 'og-code__match', 'og-code__match--current', lineSel)}
              {lineSel?.fullLine && (
                <span className="og-code__selection og-code__selection--eol" aria-hidden>
                  {'\u200b'}
                </span>
              )}
            </>
          )}
        </span>
      </div>
    )
  })

  return (
    <div
      ref={scrollerRef}
      className={cx('og-code', wrapFlow && 'og-code--wrap', className)}
      onScroll={onScroll}
      onMouseDown={onMouseDown}
      onKeyDown={onKeyDown}
      onCopy={onCopy}
      onContextMenu={onContextMenu}
      tabIndex={0}
      role="region"
      aria-label="File content"
    >
      {wrapFlow ? (
        rows
      ) : (
        <div style={{ height: lines.length * CODE_LINE_HEIGHT, minWidth: 'max-content', position: 'relative', overflow: 'hidden' }}>
          <div style={{ transform: `translateY(${range.start * CODE_LINE_HEIGHT}px)` }}>{rows}</div>
        </div>
      )}
    </div>
  )
}

/** Split file content into lines, without a phantom line for the final newline. */
export function splitLines(content: string): string[] {
  const lines = content.split(/\r\n|\n|\r/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
