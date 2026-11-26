/**
 * An editor for one text file: a transparent text layer over the same coloured
 * lines the file view shows. Typing moves the text under the caret; the colouring
 * follows. Only chunks whose text changed are coloured again, so that a keystroke
 * in a long file costs no more than in a short one.
 */
import { memo, useEffect, useMemo, useReducer, useRef, type KeyboardEvent } from 'react'
import { highlightLines, subscribeHighlighting, type SyntaxToken } from '@renderer/components/diff/highlight'
import { cx } from '@renderer/util/cx'
import { renderTokens } from './CodeView'
import './CodeEditor.css'

const CHUNK = 100

const Line = memo(function Line({ text, tokens }: { text: string; tokens: readonly SyntaxToken[] }) {
  return (
    <div className="og-editor__line">
      {/* An empty line still needs its height. */}
      {text === '' ? '\u200b' : renderTokens(text, tokens)}
    </div>
  )
})

/** The indentation a new line gets: a tab where the file uses tabs, two spaces otherwise. */
const indentUnit = (lines: readonly string[]) => (lines.some((line) => /^\t/.test(line)) ? '\t' : '  ')

export function CodeEditor({
  value,
  onChange,
  language,
  readOnly,
  autoFocus,
  className,
}: {
  value: string
  onChange: (value: string) => void
  language: string | null
  readOnly?: boolean
  autoFocus?: boolean
  className?: string
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  // Counts theme changes, which recolour every line.
  const [theme, recolour] = useReducer((count: number) => count + 1, 0)
  useEffect(() => subscribeHighlighting(recolour), [])

  const lines = useMemo(() => value.split('\n'), [value])
  const gutterWidth = `${String(lines.length).length + 1}ch`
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

  // Enter starts the new line as indented as the one above it; Tab inserts one level of indentation
  // and stays in the text, rather than moving the focus out of the editor. Both go through the
  // browser's own text insertion, so they can be undone with the rest of the typing.
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly || event.nativeEvent.isComposing) return
    const unit = indentUnit(lines)
    const element = event.currentTarget
    const before = element.value.slice(0, element.selectionStart)
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      const indentation = (lines.slice(0, before.split('\n').length - 1).at(-1) ?? '').match(/^\s*/)?.[0] ?? ''
      document.execCommand('insertText', false, `\n${indentation}`)
    } else if (event.key === 'Tab') {
      event.preventDefault()
      if (event.shiftKey) {
        // Shift+Tab takes one level off the start of the line.
        const lineStart = before.lastIndexOf('\n') + 1
        const head = element.value.slice(lineStart)
        const removed = head.startsWith(unit) ? unit : head.startsWith(' ') || head.startsWith('\t') ? head[0] : ''
        if (removed) {
          element.setSelectionRange(lineStart, lineStart + removed.length)
          document.execCommand('delete')
          element.setSelectionRange(element.selectionStart, element.selectionStart)
        }
      } else document.execCommand('insertText', false, unit)
    }
  }

  useEffect(() => {
    if (autoFocus) input.current?.focus()
  }, [autoFocus])

  return (
    <div className={cx('og-editor', className)} data-testid="code-editor">
      <div className="og-editor__stack">
        <div className="og-editor__gutter" style={{ width: gutterWidth }} aria-hidden>
          {lines.map((_, line) => (
            <div key={line}>{line + 1}</div>
          ))}
        </div>
        <div className="og-editor__page">
          <div className="og-editor__code" aria-hidden>
            {lines.map((text, line) => (
              <Line key={line} text={text} tokens={tokensFor(line)} />
            ))}
          </div>
          <textarea
            ref={input}
            className="og-editor__input"
            aria-label="File content"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
          />
        </div>
      </div>
    </div>
  )
}
