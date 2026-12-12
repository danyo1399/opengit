/**
 * The editable output: a transparent textarea laid over highlighted lines, so
 * it has syntax colours and a native caret and selection. Only lines near the
 * viewport are drawn, and each unresolved conflict has a tint and an action bar.
 */
import {
  Fragment,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
  type UIEvent,
} from 'react'
import type { ConflictBlock, ConflictChoice } from '@opengit/core'
import { Check, Copy, MessageSquarePlus, Sparkles } from 'lucide-react'
import { copyText } from '@renderer/state/actions/repository'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import type { ConflictDeletionInfo, SideDeletionInfo } from './conflictDeletions'
import { isBlockMarker } from './lineMarks'
import type { Caret, ResolutionOrigin } from './mergeState'
import { useOutputHighlight } from './outputHighlight'
import type { LineMatch } from './outputSearch'
import type { ResolvedRegion } from './resolvedRegions'
import { scrollEcho, type ScrollLineHandle } from './scrollSync'
import { TokenRow } from './TokenRow'
import { useLineHeight } from './useLineHeight'
import type { WordSpan } from './wordDiff'

export interface OutputEditorHandle extends ScrollLineHandle {
  /** Scroll so that `line` sits under a couple of lines of context. */
  scrollToLine(line: number, behavior: ScrollBehavior): void
  /** Scroll the editor so `(line, column)` is clearly visible without stealing focus. */
  revealPosition(line: number, column: number, behavior?: ScrollBehavior): void
  /** Focus the textarea, set selection `[start, end]`, and scroll it into view. */
  focusRange(start: number, end?: number, behavior?: ScrollBehavior): void
  /** Read the current textarea selection and text. */
  getSelection(): { start: number; end: number; text: string }
}

export interface CursorPosition {
  line: number
  column: number
  offset: number
}

interface OutputEditorProps {
  ref?: Ref<OutputEditorHandle>
  text: string
  /** `text` split at line feeds. */
  lines: string[]
  blocks: readonly ConflictBlock[]
  /** Deleted base-line summary per unresolved block (aligned with `blocks`). */
  blockDeletions?: readonly ConflictDeletionInfo[]
  /** Conflict each block belongs to. */
  blockSlots: readonly number[]
  current: number
  /** What each line is: plain, part of a conflict, or a leftover marker. */
  marks: Uint8Array
  resolvedRegions: readonly ResolvedRegion[]
  origins: readonly (ResolutionOrigin | null)[]
  caret: (Caret & { restore: boolean }) | null
  labels: { ours: string; theirs: string }
  language: string | null
  lineMatches?: ReadonlyMap<number, readonly LineMatch[]>
  wordSpans?: ReadonlyMap<number, readonly WordSpan[]>
  onChange: (text: string, caret: Caret) => void
  onResolve: (block: number, choice: ConflictChoice) => void
  onAskAiHunk?: (block: number, slot: number) => void
  askingHunk?: number | null
  onSelectConflict?: (slot: number) => void
  /** An undo or redo that arrived as a native editing command rather than a key. */
  onHistory: (direction: 'undo' | 'redo') => void
  /** The (fractional) line at the top, each time the editor is scrolled other than by `setScrollLine`. */
  onScrollLine?: (line: number) => void
  onCursorChange?: (pos: CursorPosition) => void
  onAddToChat?: (selection: {
    pane: 'output'
    startLine: number
    endLine: number
    startColumn?: number
    endColumn?: number
    selectedText: string
  }) => void
}

const OVERSCAN = 12
const CONTEXT_LINES = 2

/** Each line's class, indexed by its mark; see `lineMarks`. */
const MARK_CLASS = [
  undefined,
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--conflict og-merge-row--ours',
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--conflict og-merge-row--base',
  'og-merge-row--conflict og-merge-row--marker og-merge-row--sep',
  'og-merge-row--conflict og-merge-row--theirs',
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--stray',
  'og-merge-row--resolved',
  'og-merge-row--resolved og-merge-row--resolved-current',
]

function formatDeletedTooltip(lines: readonly string[]): string {
  const maxLines = 5
  const preview = lines.slice(0, maxLines).join('\n')
  const rest = lines.length > maxLines ? `\n… (+${lines.length - maxLines} more)` : ''
  return `Deleted from base:\n${preview}${rest}`
}

function renderSideDeletionBadge(
  side: 'ours' | 'theirs',
  slot: number,
  del: SideDeletionInfo | undefined,
  sideLineCount: number,
) {
  if (del && del.deletedLines.length > 0) {
    const count = del.deletedLines.length
    const text = del.empty ? `Deleted ${count} ${count === 1 ? 'line' : 'lines'}` : `−${count} deleted`
    return (
      <span
        className="og-merge-editor__deletion-badge"
        data-testid={`output-${side}-deleted`}
        data-conflict={slot}
        title={formatDeletedTooltip(del.deletedLines)}
      >
        {text}
      </span>
    )
  }
  if (sideLineCount === 0) {
    return (
      <span className="og-merge-editor__empty-badge" data-testid={`output-${side}-empty`} data-conflict={slot}>
        No lines
      </span>
    )
  }
  return null
}

function originLabel(origin: ResolutionOrigin | null): string | null {
  switch (origin) {
    case 'ours':
      return 'Ours'
    case 'theirs':
      return 'Theirs'
    case 'both':
      return 'Both'
    case 'both-reversed':
      return 'Reverse'
    case 'base':
      return 'Base'
    case 'picked':
      return 'Picked'
    case 'ai':
      return 'AI'
    case 'manual':
      return 'Edited'
    default:
      return null
  }
}

/** The indentation the file uses, for the Tab key. */
function detectIndent(lines: readonly string[]): string {
  for (const line of lines) {
    const run = /^[\t ]+/.exec(line)?.[0]
    if (!run) continue
    return run.includes('\t') ? '\t' : run.slice(0, Math.min(run.length, 4))
  }
  return '  '
}

/** The line holding a character offset. */
function lineAt(lines: readonly string[], offset: number): number {
  let line = 0
  let seen = 0
  while (line < lines.length - 1 && seen + lines[line]!.length < offset) {
    seen += lines[line]!.length + 1
    line++
  }
  return line
}

/** 1-based line and column for a character offset. */
function positionAt(lines: readonly string[], offset: number): CursorPosition {
  let line = 0
  let seen = 0
  while (line < lines.length - 1 && seen + lines[line]!.length < offset) {
    seen += lines[line]!.length + 1
    line++
  }
  return {
    line: line + 1,
    column: Math.max(0, offset - seen) + 1,
    offset,
  }
}

export function OutputEditor({
  ref,
  text,
  lines,
  blocks,
  blockDeletions,
  blockSlots,
  current,
  marks,
  resolvedRegions,
  origins,
  caret,
  labels,
  language,
  lineMatches,
  wordSpans,
  onChange,
  onResolve,
  onAskAiHunk,
  askingHunk,
  onSelectConflict,
  onHistory,
  onScrollLine,
  onCursorChange,
  onAddToChat,
}: OutputEditorProps) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const codeLayer = useRef<HTMLDivElement>(null)
  const barsLayer = useRef<HTMLDivElement>(null)
  /** Scroll offsets just applied to a layer, to tell its own scroll events from outside ones. */
  const applied = useRef(new WeakMap<HTMLElement, { top: number; left: number }>())
  const history = useRef(onHistory)
  const linesRef = useRef(lines)
  linesRef.current = lines
  const rightClickSelRef = useRef<{ start: number; end: number; time: number } | null>(null)
  const cursorCallback = useRef(onCursorChange)
  cursorCallback.current = onCursorChange
  const lastCursor = useRef<CursorPosition | null>(null)
  const lineHeight = useLineHeight(textarea)
  const [range, setRange] = useState({ first: 0, last: OVERSCAN * 2 })
  const [echo] = useState(scrollEcho)

  const reportCursor = (offset: number, currentLines: readonly string[] = linesRef.current) => {
    const cb = cursorCallback.current
    if (!cb) return
    const next = positionAt(currentLines, offset)
    const prev = lastCursor.current
    if (prev && prev.line === next.line && prev.column === next.column && prev.offset === next.offset) return
    lastCursor.current = next
    cb(next)
  }

  const tokens = useOutputHighlight(language, lines, caret?.start ?? text.length)
  const indent = useMemo(() => detectIndent(lines), [lines])

  const updateRange = () => {
    const el = textarea.current
    if (!el) return
    const first = Math.max(0, Math.floor(el.scrollTop / lineHeight) - OVERSCAN)
    const last = Math.min(lines.length, Math.ceil((el.scrollTop + el.clientHeight) / lineHeight) + OVERSCAN)
    setRange((prev) => (prev.first === first && prev.last === last ? prev : { first, last }))
  }

  /** The layers under and over the textarea scroll with it. */
  const follow = (el: HTMLTextAreaElement) => {
    for (const layer of [codeLayer.current, barsLayer.current]) {
      if (!layer) continue
      const left = layer === codeLayer.current ? el.scrollLeft : 0
      applied.current.set(layer, { top: el.scrollTop, left })
      layer.scrollTop = el.scrollTop
      layer.scrollLeft = left
    }
  }

  const onScroll = () => {
    const el = textarea.current
    if (!el) return
    follow(el)
    updateRange()
    if (echo.isOwn(el)) onScrollLine?.(el.scrollTop / lineHeight)
  }

  const onLayerScroll = (event: UIEvent<HTMLDivElement>) => {
    const layer = event.currentTarget
    const el = textarea.current
    const mine = applied.current.get(layer)
    if (!el || (mine && mine.top === layer.scrollTop && mine.left === layer.scrollLeft)) return
    // Something scrolled the layer itself, e.g. scrollIntoView: the editor follows.
    el.scrollTop = layer.scrollTop
    if (layer === codeLayer.current) el.scrollLeft = layer.scrollLeft
  }

  useLayoutEffect(() => {
    if (textarea.current) {
      follow(textarea.current)
      updateRange()
    }
  }, [lines.length, lineHeight])

  // A taller editor (e.g. when the top side panes collapse) draws more rows.
  useEffect(() => {
    const el = textarea.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      follow(el)
      updateRange()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [lines.length, lineHeight])

  useEffect(() => {
    history.current = onHistory
  })

  // The Edit menu's undo reaches the textarea as a command, not a key.
  useEffect(() => {
    const onBeforeInput = (event: InputEvent) => {
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return
      event.preventDefault()
      history.current(event.inputType === 'historyUndo' ? 'undo' : 'redo')
    }
    const el = textarea.current
    el?.addEventListener('beforeinput', onBeforeInput)
    return () => el?.removeEventListener('beforeinput', onBeforeInput)
  }, [])

  // Put the caret where a button-driven edit, an undo or a redo left off.
  useLayoutEffect(() => {
    const el = textarea.current
    if (!el || !caret?.restore) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(caret.start, caret.end)
    const top = lineAt(lines, caret.start) * lineHeight
    if (top < el.scrollTop) el.scrollTop = Math.max(0, top - lineHeight * CONTEXT_LINES)
    else if (top + lineHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = top + lineHeight - el.clientHeight + lineHeight * CONTEXT_LINES
    }
    follow(el)
    reportCursor(caret.start, lines)
  }, [lines])

  const reveal = (line: number, column: number, behavior: ScrollBehavior = 'auto') => {
    const el = textarea.current
    if (!el) return
    const y = line * lineHeight
    let top = el.scrollTop
    if (y < el.scrollTop + lineHeight || y + lineHeight * 2 > el.scrollTop + el.clientHeight) {
      top = Math.max(0, y - el.clientHeight / 3)
    }
    let left = el.scrollLeft
    if (column === 0) {
      left = 0
    } else {
      const fontSize = parseFloat(getComputedStyle(el).fontSize) || 12
      const charWidth = fontSize * 0.6
      const x = column * charWidth
      if (x < el.scrollLeft + 24 || x + 48 > el.scrollLeft + el.clientWidth) {
        left = Math.max(0, x - el.clientWidth / 3)
      }
    }
    el.scrollTo({ top, left, behavior })
  }

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line, behavior) {
        textarea.current?.scrollTo({ top: Math.max(0, (line - CONTEXT_LINES) * lineHeight), behavior })
      },
      setScrollLine(line) {
        if (textarea.current) echo.follow(textarea.current, line * lineHeight)
      },
      revealPosition(line, column, behavior = 'auto') {
        reveal(line, column, behavior)
      },
      focusRange(start, end = start, behavior = 'auto') {
        const el = textarea.current
        if (!el) return
        el.focus({ preventScroll: true })
        el.setSelectionRange(start, end)
        const pos = positionAt(linesRef.current, start)
        reveal(pos.line - 1, pos.column - 1, behavior)
        reportCursor(start)
      },
      getSelection() {
        const el = textarea.current
        if (!el) return { start: 0, end: 0, text: '' }
        return {
          start: el.selectionStart,
          end: el.selectionEnd,
          text: el.value.slice(el.selectionStart, el.selectionEnd),
        }
      },
    }),
    [lineHeight],
  )

  const onChangeValue = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget
    const nextLines = el.value.split('\n')
    onChange(el.value, { start: el.selectionStart, end: el.selectionEnd })
    reportCursor(el.selectionStart, nextLines)
  }

  const syncCursor = (event: { currentTarget: HTMLTextAreaElement }) => {
    reportCursor(event.currentTarget.selectionStart)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Tab indents instead of leaving the editor; Shift+Tab still moves focus.
    if (event.key !== 'Tab' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
    event.preventDefault()
    document.execCommand('insertText', false, indent)
  }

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
    if (event.button === 0) rightClickSelRef.current = null
  }

  const onContextMenu = (event: ReactMouseEvent<HTMLTextAreaElement>) => {
    event.preventDefault()
    const el = event.currentTarget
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
    let startLine: number
    let endLine: number
    let startColumn: number | undefined
    let endColumn: number | undefined
    let selectedText: string
    if (hasSelection) {
      selectedText = el.value.slice(selStart, selEnd)
      const startPos = positionAt(lines, selStart)
      const endPos = positionAt(lines, Math.max(selStart, selEnd - 1))
      startLine = startPos.line
      endLine = endPos.line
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
    } else {
      const rect = el.getBoundingClientRect()
      const clickedIdx = Math.max(0, Math.min(lines.length - 1, Math.floor((event.clientY - rect.top + el.scrollTop) / lineHeight)))
      startLine = clickedIdx + 1
      endLine = clickedIdx + 1
      selectedText = lines[clickedIdx] ?? ''
    }
    const lineCount = endLine - startLine + 1
    const items: MenuItem[] = [
      {
        label: 'Cut',
        disabled: !hasSelection,
        onSelect: () => {
          void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Selection')
          const currentEl = textarea.current
          const base = currentEl?.value ?? text
          onChange(base.slice(0, selStart) + base.slice(selEnd), { start: selStart, end: selStart })
          requestAnimationFrame(() => {
            const target = textarea.current
            if (!target) return
            target.focus()
            target.setSelectionRange(selStart, selStart)
          })
        },
      },
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: platform() === 'darwin' ? '⌘C' : 'Ctrl+C',
        disabled: selectedText.length === 0,
        onSelect: () => void copyText(selectedText, lineCount > 1 ? `${lineCount} lines` : 'Line'),
      },
      {
        label: 'Paste',
        onSelect: () => {
          void navigator.clipboard
            .readText()
            .then((pasted) => {
              if (!pasted) return
              const currentEl = textarea.current
              const base = currentEl?.value ?? text
              const caret = selStart + pasted.length
              onChange(base.slice(0, selStart) + pasted + base.slice(selEnd), { start: caret, end: caret })
              requestAnimationFrame(() => {
                const target = textarea.current
                if (!target) return
                target.focus()
                target.setSelectionRange(caret, caret)
              })
            })
            .catch(() => undefined)
        },
      },
    ]
    if (onAddToChat) {
      items.push(
        { type: 'separator' },
        {
          label: 'Add to chat',
          icon: <MessageSquarePlus />,
          onSelect: () =>
            onAddToChat({
              pane: 'output',
              startLine,
              endLine,
              ...(startColumn !== undefined && endColumn !== undefined ? { startColumn, endColumn } : {}),
              selectedText,
            }),
        },
      )
    }
    useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY })
  }

  const rows = []
  const last = Math.min(range.last, lines.length)
  for (let i = range.first; i < last; i++) {
    const mark = marks[i]!
    const hidden = isBlockMarker(mark)
    rows.push(
      <TokenRow
        key={i}
        line={hidden ? '' : lines[i]!}
        tokens={hidden ? undefined : tokens[i]}
        number={hidden ? undefined : i + 1}
        matches={hidden ? undefined : lineMatches?.get(i)}
        wordSpans={hidden ? undefined : wordSpans?.get(i)}
        className={MARK_CLASS[mark]}
      />,
    )
  }
  // The layers stand in for the whole file, with a line to spare so the editor can always scroll as far as
  // they do; only the rows near the viewport are drawn, below the body's padding.
  const height = (lines.length + 1) * lineHeight

  const totalLines = Math.max(1, lines.length)
  const hasRail = blocks.length > 0 || resolvedRegions.length > 0

  return (
    <div className={cx('og-merge-editor', hasRail && 'og-merge-editor--with-rail')}>
      <div ref={codeLayer} className="og-merge-editor__code" aria-hidden onScroll={onLayerScroll}>
        <div className="og-merge-editor__body" style={{ height, paddingTop: range.first * lineHeight }}>
          {rows}
        </div>
      </div>
      <textarea
        ref={textarea}
        className="og-merge-editor__input"
        data-testid="merge-output"
        value={text}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-label="Merge output"
        onChange={onChangeValue}
        onSelect={syncCursor}
        onClick={syncCursor}
        onKeyUp={syncCursor}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        onMouseDown={onMouseDown}
        onContextMenu={onContextMenu}
      />
      <div ref={barsLayer} className="og-merge-editor__bars" onScroll={onLayerScroll}>
        <div className="og-merge-editor__body" style={{ height }}>
          {blocks.map((block, i) => {
            const slot = blockSlots[i]!
            const act = (choice: ConflictChoice) => () => onResolve(i, choice)
            const baseLine = block.base !== null ? block.start + 1 + block.ours.length : null
            const sepLine = block.start + 1 + block.ours.length + (block.base !== null ? 1 + block.base.length : 0)
            const del = blockDeletions?.[i]
            const oursDel = del?.ours
            const theirsDel = del?.theirs
            const showTheirsDeletedPreview = Boolean(theirsDel?.empty && theirsDel.deletedLines.length > 0)
            return (
              <Fragment key={slot}>
                <div
                  role="group"
                  aria-label={`Conflict ${slot + 1}`}
                  className={cx('og-merge-editor__bar', slot === current && 'og-merge-editor__bar--current')}
                  style={{ top: block.start * lineHeight }}
                >
                  <span className="og-merge-editor__bar-number">{slot + 1}</span>
                  <button
                    type="button"
                    className="og-merge-action og-merge-action--ours"
                    data-testid="take-ours"
                    data-conflict={slot}
                    data-tip={oursDel?.empty && oursDel.deletedLines.length > 0 ? 'Apply deletion from Ours (removes this block)' : undefined}
                    onClick={act('ours')}
                  >
                    Take ours
                  </button>
                  <button
                    type="button"
                    className="og-merge-action og-merge-action--theirs"
                    data-testid="take-theirs"
                    data-conflict={slot}
                    data-tip={theirsDel?.empty && theirsDel.deletedLines.length > 0 ? 'Apply deletion from Theirs (removes this block)' : undefined}
                    onClick={act('theirs')}
                  >
                    Take theirs
                  </button>
                  <button
                    type="button"
                    className="og-merge-action"
                    data-testid="take-both"
                    data-conflict={slot}
                    data-tip="Ours, then theirs"
                    onClick={act('both')}
                  >
                    Take both
                  </button>
                  <button
                    type="button"
                    className="og-merge-action"
                    data-testid="take-reverse"
                    data-conflict={slot}
                    data-tip="Theirs, then ours"
                    onClick={act('both-reversed')}
                  >
                    Take reverse
                  </button>
                  {block.base && (
                    <button
                      type="button"
                      className="og-merge-action"
                      data-testid="take-base"
                      data-conflict={slot}
                      data-tip="The version both sides started from"
                      onClick={act('base')}
                    >
                      Take base
                    </button>
                  )}
                  {onAskAiHunk && (
                    <button
                      type="button"
                      className="og-merge-action og-merge-action--ai"
                      data-testid="take-ai"
                      data-conflict={slot}
                      disabled={askingHunk !== null && askingHunk !== undefined}
                      onClick={() => onAskAiHunk(i, slot)}
                    >
                      <Sparkles aria-hidden />
                      {askingHunk === slot ? 'Thinking…' : 'Ask AI'}
                    </button>
                  )}
                  <span className="og-merge-editor__bar-side" aria-hidden="true">
                    <i className="og-merge__dot og-merge__dot--ours" />
                    <span className="og-merge-editor__divider-label">Ours</span>
                    <span className="og-merge-editor__divider-branch">{labels.ours}</span>
                    {renderSideDeletionBadge('ours', slot, oursDel, block.ours.length)}
                  </span>
                </div>
                {baseLine !== null && (
                  <div
                    className="og-merge-editor__divider og-merge-editor__divider--base"
                    aria-hidden="true"
                    style={{ top: baseLine * lineHeight }}
                  >
                    <span className="og-merge-editor__divider-label">Base</span>
                    <span className="og-merge-editor__divider-rule" />
                  </div>
                )}
                <div
                  className="og-merge-editor__divider og-merge-editor__divider--theirs"
                  aria-hidden="true"
                  style={{ top: sepLine * lineHeight }}
                >
                  <i className="og-merge__dot og-merge__dot--theirs" />
                  <span className="og-merge-editor__divider-label">Theirs</span>
                  <span className="og-merge-editor__divider-branch">{labels.theirs}</span>
                  {renderSideDeletionBadge('theirs', slot, theirsDel, block.theirs.length)}
                  <span className="og-merge-editor__divider-rule" />
                </div>
                <div
                  className={cx(
                    'og-merge-editor__divider',
                    'og-merge-editor__divider--end',
                    showTheirsDeletedPreview && 'og-merge-editor__divider--deleted',
                  )}
                  data-testid={showTheirsDeletedPreview ? 'output-theirs-deleted-preview' : undefined}
                  data-conflict={showTheirsDeletedPreview ? slot : undefined}
                  title={showTheirsDeletedPreview ? formatDeletedTooltip(theirsDel!.deletedLines) : undefined}
                  aria-hidden="true"
                  style={{ top: block.end * lineHeight }}
                >
                  {showTheirsDeletedPreview ? (
                    <>
                      <span className="og-merge-editor__deleted-gutter">−</span>
                      <span className="og-merge-editor__deleted-text">{theirsDel!.deletedLines[0]}</span>
                      {theirsDel!.deletedLines.length > 1 && (
                        <span className="og-merge-editor__deleted-more">+{theirsDel!.deletedLines.length - 1} more</span>
                      )}
                    </>
                  ) : (
                    <span className="og-merge-editor__divider-rule" />
                  )}
                </div>
              </Fragment>
            )
          })}
          {resolvedRegions.map((region) => {
            const empty = region.start === region.end
            const sourceLabel = originLabel(origins[region.slot] ?? null)
            const detail = [sourceLabel, empty ? 'Removed' : null].filter(Boolean).join(' · ')
            return (
              <div
                key={`resolved-${region.slot}`}
                className={cx(
                  'og-merge-editor__resolved',
                  region.slot === current && 'og-merge-editor__resolved--current',
                  empty && 'og-merge-editor__resolved--empty',
                )}
                data-testid="resolved-region"
                data-conflict={region.slot}
                aria-hidden="true"
                style={{ top: region.start * lineHeight }}
              >
                <span className="og-merge-editor__resolved-badge">
                  <Check aria-hidden />
                  <span>Conflict {region.slot + 1}</span>
                  {detail && <span className="og-merge-editor__resolved-origin">{detail}</span>}
                </span>
              </div>
            )
          })}
        </div>
      </div>
      {hasRail && (
        <div className="og-merge-rail" data-testid="merge-overview-rail" aria-label="Conflict overview">
          {blocks.map((block, i) => {
            const slot = blockSlots[i]!
            const topPct = (block.start / totalLines) * 100
            const heightPct = Math.max(1.5, ((block.end - block.start + 1) / totalLines) * 100)
            return (
              <button
                key={`rail-open-${slot}`}
                type="button"
                className={cx('og-merge-rail__marker', 'og-merge-rail__marker--open', slot === current && 'og-merge-rail__marker--current')}
                style={{ top: `${topPct}%`, height: `${heightPct}%` }}
                aria-label={`Jump to unresolved conflict ${slot + 1}`}
                title={`Conflict ${slot + 1} (unresolved)`}
                onClick={() => onSelectConflict?.(slot)}
              />
            )
          })}
          {resolvedRegions.map((region) => {
            const topPct = (region.start / totalLines) * 100
            const span = Math.max(1, region.end - region.start)
            const heightPct = Math.max(1.2, (span / totalLines) * 100)
            return (
              <button
                key={`rail-done-${region.slot}`}
                type="button"
                className={cx('og-merge-rail__marker', 'og-merge-rail__marker--resolved', region.slot === current && 'og-merge-rail__marker--current')}
                style={{ top: `${topPct}%`, height: `${heightPct}%` }}
                aria-label={`Jump to resolved conflict ${region.slot + 1}`}
                title={`Conflict ${region.slot + 1} (resolved)`}
                onClick={() => onSelectConflict?.(region.slot)}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
