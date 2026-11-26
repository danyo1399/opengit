/**
 * The editable output: a transparent textarea laid over highlighted lines, so
 * it has syntax colours and a native caret and selection. Only lines near the
 * viewport are drawn, and each unresolved conflict has a tint and an action bar.
 */
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type Ref,
  type UIEvent,
} from 'react'
import type { ConflictBlock, ConflictChoice } from '@opengit/core'
import { cx } from '@renderer/util/cx'
import type { Caret } from './mergeState'
import { useOutputHighlight } from './outputHighlight'
import { scrollEcho, type ScrollLineHandle } from './scrollSync'
import { TokenRow } from './TokenRow'
import { useLineHeight } from './useLineHeight'

export interface OutputEditorHandle extends ScrollLineHandle {
  /** Scroll so that `line` sits under a couple of lines of context. */
  scrollToLine(line: number, behavior: ScrollBehavior): void
}

interface OutputEditorProps {
  ref?: Ref<OutputEditorHandle>
  text: string
  /** `text` split at line feeds. */
  lines: string[]
  blocks: readonly ConflictBlock[]
  /** Conflict each block belongs to. */
  blockSlots: readonly number[]
  current: number
  /** What each line is: plain, part of a conflict, or a leftover marker. */
  marks: Uint8Array
  caret: (Caret & { restore: boolean }) | null
  language: string | null
  onChange: (text: string, caret: Caret) => void
  onResolve: (block: number, choice: ConflictChoice) => void
  /** An undo or redo that arrived as a native editing command rather than a key. */
  onHistory: (direction: 'undo' | 'redo') => void
  /** The (fractional) line at the top, each time the editor is scrolled other than by `setScrollLine`. */
  onScrollLine?: (line: number) => void
}

const OVERSCAN = 12
const CONTEXT_LINES = 2

/** Each line's class, indexed by its mark; see `lineMarks`. */
const MARK_CLASS = [
  undefined,
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--conflict og-merge-row--side',
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--conflict og-merge-row--side',
  'og-merge-row--conflict og-merge-row--marker og-merge-row--sep',
  'og-merge-row--conflict og-merge-row--side',
  'og-merge-row--conflict og-merge-row--marker',
  'og-merge-row--stray',
]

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

export function OutputEditor({
  ref,
  text,
  lines,
  blocks,
  blockSlots,
  current,
  marks,
  caret,
  language,
  onChange,
  onResolve,
  onHistory,
  onScrollLine,
}: OutputEditorProps) {
  const textarea = useRef<HTMLTextAreaElement>(null)
  const codeLayer = useRef<HTMLDivElement>(null)
  const barsLayer = useRef<HTMLDivElement>(null)
  /** Scroll offsets just applied to a layer, to tell its own scroll events from outside ones. */
  const applied = useRef(new WeakMap<HTMLElement, { top: number; left: number }>())
  const history = useRef(onHistory)
  const lineHeight = useLineHeight(textarea)
  const [range, setRange] = useState({ first: 0, last: OVERSCAN * 2 })
  const [echo] = useState(scrollEcho)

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
  }, [lines])

  useImperativeHandle(
    ref,
    () => ({
      scrollToLine(line, behavior) {
        textarea.current?.scrollTo({ top: Math.max(0, (line - CONTEXT_LINES) * lineHeight), behavior })
      },
      setScrollLine(line) {
        if (textarea.current) echo.follow(textarea.current, line * lineHeight)
      },
    }),
    [lineHeight],
  )

  const onChangeValue = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget
    onChange(el.value, { start: el.selectionStart, end: el.selectionEnd })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Tab indents instead of leaving the editor; Shift+Tab still moves focus.
    if (event.key !== 'Tab' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
    event.preventDefault()
    document.execCommand('insertText', false, indent)
  }

  const rows = []
  const last = Math.min(range.last, lines.length)
  for (let i = range.first; i < last; i++) {
    rows.push(<TokenRow key={i} line={lines[i]!} tokens={tokens[i]} number={i + 1} className={MARK_CLASS[marks[i]!]} />)
  }
  // The layers stand in for the whole file, with a line to spare so the editor can always scroll as far as
  // they do; only the rows near the viewport are drawn, below the body's padding.
  const height = (lines.length + 1) * lineHeight

  return (
    <div className="og-merge-editor">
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
        onScroll={onScroll}
        onKeyDown={onKeyDown}
      />
      <div ref={barsLayer} className="og-merge-editor__bars" onScroll={onLayerScroll}>
        <div className="og-merge-editor__body" style={{ height }}>
          {blocks.map((block, i) => {
            const slot = blockSlots[i]!
            const act = (choice: ConflictChoice) => () => onResolve(i, choice)
            return (
              <div
                key={slot}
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
                  onClick={act('ours')}
                >
                  Take ours
                </button>
                <button
                  type="button"
                  className="og-merge-action og-merge-action--theirs"
                  data-testid="take-theirs"
                  data-conflict={slot}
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
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
