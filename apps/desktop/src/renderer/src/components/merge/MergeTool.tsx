/**
 * Resolves the conflicts of one file: the ours and theirs sides next to each
 * other above the editable output, scrolled together, each conflict settled
 * with a click or by hand.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react'
import { parseConflicts } from '@opengit/core'
import { Check, ChevronDown, ChevronUp, GitMerge, Redo2, Save, Sparkles, TriangleAlert, Undo2 } from 'lucide-react'
import { languageForPath } from '@renderer/components/diff/highlight'
import { Button, IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { BinaryMerge } from './BinaryMerge'
import { SidePane, type CodePaneHandle } from './CodePane'
import { initialState, mergeReducer } from './mergeState'
import type { MergeToolProps } from './mergeTypes'
import { useHighlight } from './outputHighlight'
import { countStray, markLines } from './lineMarks'
import { OutputEditor, type OutputEditorHandle } from './OutputEditor'
import { anchorsFor, mapLine } from './scrollSync'
import { locateSections } from './sideRanges'
import './MergeTool.css'

const NO_LINES: string[] = []
/** The editor works in line feeds; the file's own ending goes back on save. */
const toEditor = (content: string) => content.replace(/\r\n?/g, '\n')
const toLines = (content: string | null) => (content === null ? null : toEditor(content).split('\n'))

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function MergeTool({ path, stages, labels, images, onCancel, cancelLabel = 'Abort', onSave, onTakeSide, suggestion = null, onSuggest, suggesting = false, className }: MergeToolProps) {
  const source = useMemo(() => toEditor(stages.result), [stages.result])
  const [state, dispatch] = useReducer(mergeReducer, source, initialState)
  const opened = useRef(source)
  // A different file, or one that changed on disk, starts over.
  useEffect(() => {
    if (opened.current === source) return
    opened.current = source
    dispatch({ type: 'reset', text: source })
  }, [source])

  // A proposal from outside takes the place of what is in the result, for the user to read, edit and save.
  const proposed = useRef<number | null>(null)
  useEffect(() => {
    if (!suggestion || proposed.current === suggestion.nonce) return
    proposed.current = suggestion.nonce
    dispatch({ type: 'reset', text: suggestion.text })
  }, [suggestion])

  const snapshot = state.history[state.index]!
  const text = snapshot.text
  const lines = useMemo(() => text.split('\n'), [text])
  const language = useMemo(() => languageForPath(path), [path])
  const eol = useMemo(() => parseConflicts(stages.result).eol, [stages.result])
  const total = snapshot.resolved.length
  const resolved = snapshot.resolved.filter(Boolean).length
  const currentBlock = state.blockSlots.indexOf(state.current)
  // Each line's tint, and the markers outside complete blocks that would be saved as ordinary text.
  const { marks, stray } = useMemo(
    () => ({ marks: markLines(lines, state.blocks), stray: countStray(lines, state.blocks) }),
    [lines, state.blocks],
  )

  const oursLines = useMemo(() => toLines(stages.ours), [stages.ours])
  const theirsLines = useMemo(() => toLines(stages.theirs), [stages.theirs])
  const oursTokens = useHighlight(language, oursLines ?? NO_LINES)
  const theirsTokens = useHighlight(language, theirsLines ?? NO_LINES)
  const oursRanges = useMemo(
    () => (oursLines ? locateSections(oursLines, lines, state.blocks, (block) => block.ours) : []),
    [oursLines, lines, state.blocks],
  )
  const theirsRanges = useMemo(
    () => (theirsLines ? locateSections(theirsLines, lines, state.blocks, (block) => block.theirs) : []),
    [theirsLines, lines, state.blocks],
  )
  const oursActive = (currentBlock >= 0 ? oursRanges[currentBlock] : null) ?? null
  const theirsActive = (currentBlock >= 0 ? theirsRanges[currentBlock] : null) ?? null
  // Clicking a side's line adds it below the conflict being looked at.
  const pick = currentBlock < 0 ? null : (line: string) => dispatch({ type: 'insert', block: currentBlock, line })

  // Show the conflict being looked at in all three panes; straight away on opening.
  const [trip, setTrip] = useState(0)
  const output = useRef<OutputEditorHandle>(null)
  const oursPane = useRef<CodePaneHandle>(null)
  const theirsPane = useRef<CodePaneHandle>(null)
  // Only the output is scrolled there; the sides follow it.
  useEffect(() => {
    const behavior = trip === 0 ? 'auto' : 'smooth'
    if (currentBlock >= 0) output.current?.scrollToLine(state.blocks[currentBlock]!.start, behavior)
  }, [trip])

  // Scrolling any pane scrolls the other two to the matching lines.
  const oursAnchors = useMemo(
    () => (oursLines ? anchorsFor(state.blocks, oursRanges, lines.length, oursLines.length) : null),
    [state.blocks, oursRanges, lines.length, oursLines],
  )
  const theirsAnchors = useMemo(
    () => (theirsLines ? anchorsFor(state.blocks, theirsRanges, lines.length, theirsLines.length) : null),
    [state.blocks, theirsRanges, lines.length, theirsLines],
  )
  const syncFrom = (source: 'output' | 'ours' | 'theirs', line: number) => {
    const at =
      source === 'output'
        ? line
        : mapLine((source === 'ours' ? oursAnchors : theirsAnchors) ?? [], line, 1)
    if (source !== 'output') output.current?.setScrollLine(at)
    if (source !== 'ours' && oursAnchors) oursPane.current?.setScrollLine(mapLine(oursAnchors, at, 0))
    if (source !== 'theirs' && theirsAnchors) theirsPane.current?.setScrollLine(mapLine(theirsAnchors, at, 0))
  }

  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const canSave = state.blocks.length === 0 && stray === 0 && !saving
  const save = async () => {
    setSaving(true)
    setSaveError(null)
    try {
      await onSave(eol === '\n' ? text : text.replace(/\n/g, eol))
    } catch (cause) {
      setSaveError(failure(cause))
    } finally {
      setSaving(false)
    }
  }

  // A programmatic edit clears the native undo stack, so undo and redo run on the history instead.
  const undo = useCallback(() => dispatch({ type: 'undo' }), [dispatch])
  const redo = useCallback(() => dispatch({ type: 'redo' }), [dispatch])
  const onHistory = useCallback((direction: 'undo' | 'redo') => dispatch({ type: direction }), [dispatch])
  // The shortcut is kept from the rest of the app, whose undo would act on the repository.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return
    const key = event.key.toLowerCase()
    const undoKey = (event.metaKey || event.ctrlKey) && key === 'z'
    const redoKey = (undoKey && event.shiftKey) || (event.ctrlKey && !event.metaKey && key === 'y')
    if (!undoKey && !redoKey) return
    event.preventDefault()
    event.stopPropagation()
    if (undoKey && !event.shiftKey) undo()
    else redo()
  }

  const go = (action: { type: 'step'; delta: 1 | -1 } | { type: 'show'; slot: number }) => {
    dispatch(action)
    setTrip((n) => n + 1)
  }

  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const directory = slash >= 0 ? path.slice(0, slash + 1) : ''
  const name = slash >= 0 ? path.slice(slash + 1) : path
  const binary = stages.binary

  return (
    <div className={cx('og-merge', className)} data-testid="merge-tool" onKeyDown={onKeyDown}>
      <header className="og-merge__header">
        <div className="og-merge__title-row">
          <GitMerge className="og-merge__icon" aria-hidden />
          <span className="og-merge__path" data-tip={path}>
            {directory && <span className="og-merge__directory">{directory}</span>}
            <span className="og-merge__name">{name}</span>
          </span>
          <div className="og-merge__sides">
            <span>
              Current: <span className="og-merge__side-name">
                <i className="og-merge__dot og-merge__dot--ours" />
                <span className="og-merge__side-branch">{labels.ours}</span>
              </span>
            </span>
            <span>
              Incoming: <span className="og-merge__side-name">
                <i className="og-merge__dot og-merge__dot--theirs" />
                <span className="og-merge__side-branch">{labels.theirs}</span>
              </span>
            </span>
          </div>
        </div>
        {!binary && (
          <div className="og-merge__nav">
            <span
              className={cx('og-merge__counter', total > 0 && resolved === total && 'og-merge__counter--done')}
              data-testid="merge-counter"
              aria-live="polite"
            >
              {total === 0 ? 'No conflicts' : `${resolved} of ${total} conflicts resolved`}
            </span>
            {stray > 0 && (
              <span className="og-merge__warning" role="status">
                <TriangleAlert aria-hidden />A conflict marker is left over from an incomplete block. Remove it by
                hand to save.
              </span>
            )}
            <div className="og-merge__nav-end">
              <div className="og-merge__nav-controls">
                <IconButton icon={ChevronUp} label="Previous conflict" disabled={state.current < 0} onClick={() => go({ type: 'step', delta: -1 })} />
                <IconButton icon={ChevronDown} label="Next conflict" disabled={state.current < 0} onClick={() => go({ type: 'step', delta: 1 })} />
                <div className="og-merge__chips">
                  {snapshot.resolved.map((done, slot) => (
                    <button
                      key={slot}
                      type="button"
                      className={cx('og-merge-chip', slot === state.current && 'og-merge-chip--current', done && 'og-merge-chip--resolved')}
                      data-testid="merge-chip"
                      data-conflict={slot}
                      aria-current={slot === state.current ? 'true' : undefined}
                      disabled={done}
                      onClick={() => go({ type: 'show', slot })}
                    >
                      {done ? <Check aria-hidden /> : slot + 1}
                    </button>
                  ))}
                </div>
              </div>
              <div className="og-merge__history">
                <IconButton icon={Undo2} label="Undo" disabled={state.index === 0} onClick={undo} />
                <IconButton icon={Redo2} label="Redo" disabled={state.index === state.history.length - 1} onClick={redo} />
              </div>
            </div>
          </div>
        )}
      </header>

      {binary ? (
        <BinaryMerge
          path={path}
          labels={labels}
          hasBase={images ? images.base !== null : stages.base !== null}
          images={images}
          onTakeSide={onTakeSide}
        />
      ) : (
        <div className="og-merge__panes">
          <SidePane
            side="ours"
            label={labels.ours}
            paneRef={oursPane}
            lines={oursLines}
            tokens={oursTokens}
            active={oursActive}
            onPick={pick}
            onScrollLine={(line) => syncFrom('ours', line)}
          />
          <SidePane
            side="theirs"
            label={labels.theirs}
            paneRef={theirsPane}
            lines={theirsLines}
            tokens={theirsTokens}
            active={theirsActive}
            onPick={pick}
            onScrollLine={(line) => syncFrom('theirs', line)}
          />
          <section className="og-merge-pane og-merge-pane--output">
            <h2 className="og-merge-pane__header">
              Output <span className="og-merge-pane__hint">Editable</span>
            </h2>
            <OutputEditor
              ref={output}
              text={text}
              lines={lines}
              blocks={state.blocks}
              blockSlots={state.blockSlots}
              current={state.current}
              marks={marks}
              caret={state.caret}
              language={language}
              onChange={(next, caret) => dispatch({ type: 'edit', text: next, caret, now: Date.now() })}
              onResolve={(block, choice) => dispatch({ type: 'resolve', block, choice })}
              onHistory={onHistory}
              onScrollLine={(line) => syncFrom('output', line)}
            />
          </section>
        </div>
      )}

      <footer className="og-merge__footer">
        <div className="og-merge__footer-note">
          {saveError && (
            <p className="og-error-text" role="alert">
              {saveError}
            </p>
          )}
        </div>
        {onSuggest && (
          <Button variant="ghost" icon={Sparkles} data-testid="merge-suggest" disabled={saving || suggesting} onClick={onSuggest}>
            {suggesting && <Spinner />}
            Suggest a resolution
          </Button>
        )}
        <Button variant="ghost" className="og-merge__abort" disabled={saving} onClick={onCancel}>
          {cancelLabel}
        </Button>
        {!binary && (
          <Button
            variant="primary"
            icon={Save}
            data-testid="merge-save"
            disabled={!canSave}
            data-tip={canSave ? undefined : 'Resolve every conflict first'}
            onClick={() => void save()}
          >
            {saving && <Spinner />}
            Save &amp; stage
          </Button>
        )}
      </footer>
    </div>
  )
}
