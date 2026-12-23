/**
 * An editor for one text file: a transparent text layer over the same coloured
 * lines the file view shows. Typing moves the text under the caret; the colouring
 * follows. Only chunks whose text changed are coloured again, so that a keystroke
 * in a long file costs no more than in a short one.
 */
import {
  memo,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from 'react'
import { AlignLeft, ClipboardPaste, Copy, MessageSquarePlus, Replace, Scissors, Search } from 'lucide-react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { copyText } from '@renderer/state/actions/repository'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { shortcutLabel } from '@renderer/ui/Misc'
import { readClipboardText, writeClipboardText } from '@renderer/util/clipboard'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import { isPlatformModKey } from './codeSelection'
import { positionAtOffset, type LineSearchMatch } from './editorSearch'
import { lineNumberGutterWidth, renderHighlightedTokens } from './CodeView'
import './CodeEditor.css'

const CHUNK = 100
const LINE_HEIGHT = 20

export interface CursorPosition {
  line: number
  column: number
  offset: number
}

export interface CodeEditorHandle {
  focus(): void
  selectAll(): void
  focusRange(start: number, end?: number): void
  revealPosition(line: number, column: number): void
  getSelection(): { start: number; end: number; text: string }
  replaceRange(start: number, end: number, replacement: string): void
  replaceAllText(nextText: string, options?: { preserveCursor?: boolean }): void
  undo(): void
  redo(): void
}

const Line = memo(function Line({
  text,
  tokens,
  matches,
}: {
  text: string
  tokens: readonly SyntaxToken[]
  matches?: readonly LineSearchMatch[]
}) {
  return (
    <div className="og-editor__line">
      {/* An empty line still needs its height. */}
      {text === '' ? '\u200b' : renderHighlightedTokens(text, tokens, matches, 'og-editor__match', 'og-editor__match--current')}
    </div>
  )
})

/** The indentation a new line gets: a tab where the file uses tabs, two spaces otherwise. */
const indentUnit = (lines: readonly string[]) => (lines.some((line) => /^\t/.test(line)) ? '\t' : '  ')

export function CodeEditor({
  ref,
  value,
  onChange,
  language,
  readOnly,
  autoFocus,
  wordWrap,
  lineMatches,
  onCursorChange,
  onOpenFind,
  onOpenReplace,
  onFormatDocument,
  onAddToChat,
  onKeyDown: onExternalKeyDown,
  className,
}: {
  ref?: Ref<CodeEditorHandle>
  value: string
  onChange: (value: string) => void
  language: string | null
  readOnly?: boolean
  autoFocus?: boolean
  wordWrap?: boolean
  lineMatches?: ReadonlyMap<number, readonly LineSearchMatch[]>
  onCursorChange?: (pos: CursorPosition) => void
  onOpenFind?: () => void
  onOpenReplace?: () => void
  onFormatDocument?: () => void
  onAddToChat?: (selection: {
    startLine: number
    endLine: number
    startColumn?: number
    endColumn?: number
    selectedText: string
  }) => void
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
  className?: string
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const gutterRef = useRef<HTMLDivElement>(null)
  const codeRef = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const wordWrapRef = useRef(Boolean(wordWrap))
  wordWrapRef.current = Boolean(wordWrap)
  const rightClickSelRef = useRef<{ start: number; end: number; time: number } | null>(null)
  // Counts theme changes, which recolour every line.
  const [theme, recolour] = useReducer((count: number) => count + 1, 0)
  useEffect(() => subscribeHighlighting(recolour), [])

  const lines = useMemo(() => value.split('\n'), [value])
  const linesRef = useRef(lines)
  linesRef.current = lines
  const valueRef = useRef(value)
  valueRef.current = value
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const cursorCbRef = useRef(onCursorChange)
  cursorCbRef.current = onCursorChange
  const lastCursorRef = useRef<CursorPosition | null>(null)

  const gutterWidth = lineNumberGutterWidth(lines.length)
  const chunks = useRef(new Map<number, { text: string; theme: number; tokens: SyntaxToken[][] }>())
  const tokensFor = (line: number): readonly SyntaxToken[] => {
    const start = Math.floor(line / CHUNK) * CHUNK
    const text = lines.slice(start, start + CHUNK).join('\n')
    let chunk = chunks.current.get(start)
    if (!chunk || chunk.text !== text || chunk.theme !== theme) {
      chunk = { text, theme, tokens: highlightLines(lines.slice(start, start + CHUNK), language) }
      chunks.current.set(start, chunk)
    }
    return chunk.tokens[line - start] ?? []
  }

  const reportCursor = (offset: number, currentLines: readonly string[] = linesRef.current) => {
    const cb = cursorCbRef.current
    if (!cb) return
    const next = positionAtOffset(currentLines, offset)
    const prev = lastCursorRef.current
    if (prev && prev.line === next.line && prev.column === next.column && prev.offset === next.offset) return
    lastCursorRef.current = next
    cb(next)
  }

  const reveal = (line: number, column: number) => {
    const container = scroller.current
    if (!container) return
    const lineEl = wordWrapRef.current ? (codeRef.current?.children[line] as HTMLElement | undefined) : undefined
    const y = lineEl ? lineEl.offsetTop : line * LINE_HEIGHT
    const lineH = lineEl ? lineEl.getBoundingClientRect().height || LINE_HEIGHT : LINE_HEIGHT
    let top = container.scrollTop
    if (y < container.scrollTop + LINE_HEIGHT || y + lineH + LINE_HEIGHT > container.scrollTop + container.clientHeight) {
      top = Math.max(0, y - container.clientHeight / 3)
    }
    let left = container.scrollLeft
    if (wordWrapRef.current || column === 0) {
      left = 0
    } else {
      const fontSize = parseFloat(getComputedStyle(container).fontSize) || 12
      const charWidth = fontSize * 0.6
      const x = column * charWidth + 48
      if (x < container.scrollLeft + 48 || x + 48 > container.scrollLeft + container.clientWidth) {
        left = Math.max(0, x - container.clientWidth / 3)
      }
    }
    container.scrollTo({ top, left })
  }

  const applyEditRange = (
    start: number,
    end: number,
    replacement: string,
    options?: { caret?: number; preserveScroll?: boolean },
  ) => {
    if (start === end && replacement === '') return
    const el = input.current
    const current = el ? el.value : valueRef.current
    const next = `${current.slice(0, start)}${replacement}${current.slice(end)}`
    const caret = options?.caret !== undefined ? Math.max(0, Math.min(options.caret, next.length)) : start + replacement.length
    const scrollTop = options?.preserveScroll ? (scroller.current?.scrollTop ?? 0) : null
    const scrollLeft = options?.preserveScroll ? (scroller.current?.scrollLeft ?? 0) : null
    if (el) {
      el.focus({ preventScroll: true })
      el.setSelectionRange(start, end)
      let applied = false
      try {
        applied = replacement === '' ? document.execCommand('delete') : document.execCommand('insertText', false, replacement)
      } catch {
        applied = false
      }
      if (!applied || el.value !== next) {
        onChangeRef.current(next)
      }
      requestAnimationFrame(() => {
        const target = input.current
        if (!target) return
        target.setSelectionRange(caret, caret)
        if (scrollTop !== null && scrollLeft !== null && scroller.current) {
          scroller.current.scrollTo({ top: scrollTop, left: scrollLeft })
        } else {
          const pos = positionAtOffset(target.value.split('\n'), caret)
          reveal(pos.line - 1, pos.column - 1)
        }
        reportCursor(caret, target.value.split('\n'))
      })
    } else {
      onChangeRef.current(next)
    }
  }

  const selectAll = () => {
    const el = input.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(0, el.value.length)
    reportCursor(0, el.value.split('\n'))
  }

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        input.current?.focus()
      },
      selectAll() {
        selectAll()
      },
      focusRange(start, end = start) {
        const el = input.current
        if (!el) return
        el.focus({ preventScroll: true })
        el.setSelectionRange(start, end)
        const pos = positionAtOffset(linesRef.current, start)
        reveal(pos.line - 1, pos.column - 1)
        reportCursor(start)
      },
      revealPosition(line, column) {
        reveal(line, column)
      },
      getSelection() {
        const el = input.current
        if (!el) return { start: 0, end: 0, text: '' }
        return {
          start: el.selectionStart,
          end: el.selectionEnd,
          text: el.value.slice(el.selectionStart, el.selectionEnd),
        }
      },
      replaceRange(start, end, replacement) {
        applyEditRange(start, end, replacement)
      },
      replaceAllText(nextText, options) {
        const el = input.current
        const current = el?.value ?? valueRef.current
        if (current === nextText) return
        applyEditRange(
          0,
          current.length,
          nextText,
          options?.preserveCursor ? { caret: el?.selectionStart ?? 0, preserveScroll: true } : undefined,
        )
      },
      undo() {
        input.current?.focus()
        document.execCommand('undo')
      },
      redo() {
        input.current?.focus()
        document.execCommand('redo')
      },
    }),
    [],
  )

  // Enter starts the new line as indented as the one above it; Tab inserts one level of indentation
  // and stays in the text, rather than moving the focus out of the editor. Both go through the
  // browser's own text insertion, so they can be undone with the rest of the typing.
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    onExternalKeyDown?.(event)
    if (event.defaultPrevented) return
    const element = event.currentTarget
    const os = platform()
    const selStart = element.selectionStart
    const selEnd = element.selectionEnd
    if (isPlatformModKey(event, os)) {
      const lower = event.key.toLowerCase()
      if (lower === 'a') {
        event.preventDefault()
        element.setSelectionRange(0, element.value.length)
        reportCursor(0, element.value.split('\n'))
        return
      }
      if (os === 'darwin') {
        if (lower === 'c') {
          if (selEnd > selStart) {
            event.preventDefault()
            void writeClipboardText(element.value.slice(selStart, selEnd))
          }
          return
        }
        if (lower === 'x') {
          if (!readOnly && selEnd > selStart) {
            event.preventDefault()
            void writeClipboardText(element.value.slice(selStart, selEnd))
            applyEditRange(selStart, selEnd, '')
          }
          return
        }
        if (lower === 'v') {
          if (!readOnly) {
            event.preventDefault()
            void readClipboardText().then((pasted) => {
              if (pasted) applyEditRange(selStart, selEnd, pasted)
            })
          }
          return
        }
      }
    }
    if (readOnly) return
    const unit = indentUnit(lines)
    const before = element.value.slice(0, selStart)
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault()
      const indentation = (lines.slice(0, before.split('\n').length - 1).at(-1) ?? '').match(/^\s*/)?.[0] ?? ''
      document.execCommand('insertText', false, `\n${indentation}`)
    } else if (event.key === 'Tab') {
      event.preventDefault()
      const selected = element.value.slice(selStart, selEnd)
      if (selStart !== selEnd && selected.includes('\n')) {
        // Multi-line selection: indent or outdent every touched line.
        const blockStart = element.value.lastIndexOf('\n', selStart - 1) + 1
        const nextNl = element.value.indexOf('\n', selEnd)
        const blockEnd = nextNl < 0 ? element.value.length : nextNl
        const block = element.value.slice(blockStart, blockEnd)
        const blockLines = block.split('\n')
        const updated = event.shiftKey
          ? blockLines.map((line) => (line.startsWith(unit) ? line.slice(unit.length) : line.startsWith(' ') || line.startsWith('\t') ? line.slice(1) : line))
          : blockLines.map((line) => `${unit}${line}`)
        const replacement = updated.join('\n')
        element.setSelectionRange(blockStart, blockEnd)
        document.execCommand('insertText', false, replacement)
        element.setSelectionRange(blockStart, blockStart + replacement.length)
      } else if (event.shiftKey) {
        // Shift+Tab takes one level off the start of the line.
        const lineStart = before.lastIndexOf('\n') + 1
        const head = element.value.slice(lineStart)
        const removed = head.startsWith(unit) ? unit : head.startsWith(' ') || head.startsWith('\t') ? head[0] : ''
        if (removed) {
          element.setSelectionRange(lineStart, lineStart + removed.length)
          document.execCommand('delete')
          element.setSelectionRange(element.selectionStart, element.selectionStart)
        }
      } else {
        document.execCommand('insertText', false, unit)
      }
    }
  }

  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => dragCleanupRef.current?.()
  }, [])

  const onMouseDown = (event: ReactMouseEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget
    if (event.button === 2) {
      if (el.selectionEnd > el.selectionStart) {
        rightClickSelRef.current = { start: el.selectionStart, end: el.selectionEnd, time: Date.now() }
        event.preventDefault()
      } else {
        rightClickSelRef.current = null
      }
      return
    }
    if (event.button !== 0) return
    rightClickSelRef.current = null

    dragCleanupRef.current?.()
    let lastPointer: { x: number; y: number } | null = null
    let rafId: number | null = null
    let active = true

    const stepAutoScroll = () => {
      if (!active || !lastPointer || !scroller.current) {
        rafId = null
        return
      }
      const container = scroller.current
      const rect = container.getBoundingClientRect()
      const { x, y } = lastPointer
      const edge = 8
      let dy = 0
      let dx = 0
      if (y < rect.top + edge) dy = -Math.max(4, Math.min(28, (rect.top + edge - y) * 0.45))
      else if (y > rect.bottom - edge) dy = Math.max(4, Math.min(28, (y - (rect.bottom - edge)) * 0.45))
      if (x < rect.left + edge) dx = -Math.max(4, Math.min(28, (rect.left + edge - x) * 0.45))
      else if (x > rect.right - edge) dx = Math.max(4, Math.min(28, (x - (rect.right - edge)) * 0.45))
      if (dy !== 0 || dx !== 0) {
        if (dy !== 0) container.scrollTop += dy
        if (dx !== 0) container.scrollLeft += dx
        rafId = requestAnimationFrame(stepAutoScroll)
      } else {
        rafId = null
      }
    }

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!active) return
      lastPointer = { x: moveEvent.clientX, y: moveEvent.clientY }
      const container = scroller.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      const outside =
        moveEvent.clientY < rect.top + 8 ||
        moveEvent.clientY > rect.bottom - 8 ||
        moveEvent.clientX < rect.left + 8 ||
        moveEvent.clientX > rect.right - 8
      if (outside && rafId === null) {
        rafId = requestAnimationFrame(stepAutoScroll)
      }
    }

    const cleanup = () => {
      if (!active) return
      active = false
      if (rafId !== null) cancelAnimationFrame(rafId)
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', cleanup)
      dragCleanupRef.current = null
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', cleanup)
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const el = input.current
    if (!el) return
    let selStart = el.selectionStart ?? 0
    let selEnd = el.selectionEnd ?? 0
    const preserved = rightClickSelRef.current
    rightClickSelRef.current = null
    if (selEnd <= selStart && preserved && Date.now() - preserved.time < 500) {
      selStart = Math.min(preserved.start, el.value.length)
      selEnd = Math.min(preserved.end, el.value.length)
      if (selEnd > selStart) el.setSelectionRange(selStart, selEnd)
    }
    const hasSelection = selEnd > selStart
    const selectedText = hasSelection ? el.value.slice(selStart, selEnd) : ''
    const startPos = positionAtOffset(lines, selStart)
    const endPos = hasSelection ? positionAtOffset(lines, Math.max(selStart, selEnd - 1)) : startPos
    const startLine = startPos.line
    const endLine = endPos.line
    const lineCount = endLine - startLine + 1
    let startColumn: number | undefined
    let endColumn: number | undefined
    if (hasSelection) {
      const lastLineLen = lines[endLine - 1]?.length ?? 0
      const clampedEndCol = Math.min(endPos.column, lastLineLen)
      const isPartial =
        clampedEndCol > 0 &&
        (startLine !== endLine || startPos.column <= clampedEndCol) &&
        (startPos.column > 1 || clampedEndCol < lastLineLen)
      if (isPartial) {
        startColumn = startPos.column
        endColumn = clampedEndCol
      }
    }
    const p = platform()

    const items: MenuItem[] = [
      ...(!readOnly
        ? [
            {
              label: 'Cut',
              icon: <Scissors />,
              disabled: !hasSelection,
              shortcut: p === 'darwin' ? '⌘X' : 'Ctrl+X',
              onSelect: () => {
                void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Selection')
                applyEditRange(selStart, selEnd, '')
              },
            },
          ]
        : []),
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: p === 'darwin' ? '⌘C' : 'Ctrl+C',
        disabled: !hasSelection,
        onSelect: () => {
          void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Selection')
          const target = input.current
          if (!target) return
          target.focus({ preventScroll: true })
          target.setSelectionRange(selStart, selEnd)
        },
      },
      ...(!readOnly
        ? [
            {
              label: 'Paste',
              icon: <ClipboardPaste />,
              shortcut: p === 'darwin' ? '⌘V' : 'Ctrl+V',
              onSelect: () => {
                void readClipboardText().then((pasted) => {
                  if (pasted) applyEditRange(selStart, selEnd, pasted)
                })
              },
            },
          ]
        : []),
      {
        label: 'Select all',
        shortcut: p === 'darwin' ? '⌘A' : 'Ctrl+A',
        onSelect: selectAll,
      },
      ...(onOpenFind || onOpenReplace ? [{ type: 'separator' as const }] : []),
      ...(onOpenFind
        ? [
            {
              label: 'Find…',
              icon: <Search />,
              shortcut: p === 'darwin' ? '⌘F' : 'Ctrl+F',
              onSelect: onOpenFind,
            },
          ]
        : []),
      ...(onOpenReplace && !readOnly
        ? [
            {
              label: 'Find and Replace…',
              icon: <Replace />,
              shortcut: p === 'darwin' ? '⌥⌘F' : 'Ctrl+H',
              onSelect: onOpenReplace,
            },
          ]
        : []),
      ...(onFormatDocument && !readOnly
        ? [
            { type: 'separator' as const },
            {
              label: 'Format Document',
              icon: <AlignLeft />,
              shortcut: shortcutLabel('Alt+Shift+F', p),
              onSelect: onFormatDocument,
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
                  selectedText: selectedText || (lines[startLine - 1] ?? ''),
                }),
            },
          ]
        : []),
    ]
    useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY })
  }

  useLayoutEffect(() => {
    const gutterEl = gutterRef.current
    const codeEl = codeRef.current
    if (!gutterEl || !codeEl) return

    const syncHeights = () => {
      const count = Math.min(gutterEl.children.length, codeEl.children.length)
      if (!wordWrap) {
        for (let i = 0; i < count; i++) {
          const g = gutterEl.children[i] as HTMLElement
          if (g.style.height) g.style.height = ''
        }
        return
      }
      for (let i = 0; i < count; i++) {
        const h = (codeEl.children[i] as HTMLElement).getBoundingClientRect().height
        const g = gutterEl.children[i] as HTMLElement
        g.style.height = h > 0 ? `${h}px` : ''
      }
    }

    syncHeights()
    if (!wordWrap) return
    const observer = new ResizeObserver(syncHeights)
    observer.observe(codeEl)
    return () => observer.disconnect()
  }, [wordWrap, lines])

  useEffect(() => {
    if (autoFocus) input.current?.focus()
  }, [autoFocus])

  return (
    <div ref={scroller} className={cx('og-editor', wordWrap && 'og-editor--wrap', className)} data-testid="code-editor" onContextMenu={onContextMenu}>
      <div className="og-editor__stack">
        <div ref={gutterRef} className="og-editor__gutter" style={{ width: gutterWidth }} aria-hidden>
          {lines.map((_, line) => (
            <div key={line}>{line + 1}</div>
          ))}
        </div>
        <div className="og-editor__page">
          <div ref={codeRef} className="og-editor__code" aria-hidden>
            {lines.map((text, line) => (
              <Line key={line} text={text} tokens={tokensFor(line)} matches={lineMatches?.get(line)} />
            ))}
          </div>
          <textarea
            ref={input}
            className="og-editor__input"
            aria-label="File content"
            value={value}
            onChange={(event) => {
              const el = event.currentTarget
              onChange(el.value)
              reportCursor(el.selectionStart, el.value.split('\n'))
            }}
            onSelect={(event) => reportCursor(event.currentTarget.selectionStart)}
            onClick={(event) => reportCursor(event.currentTarget.selectionStart)}
            onKeyUp={(event) => reportCursor(event.currentTarget.selectionStart)}
            onMouseDown={onMouseDown}
            onKeyDown={onKeyDown}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap={wordWrap ? 'soft' : 'off'}
          />
        </div>
      </div>
    </div>
  )
}
