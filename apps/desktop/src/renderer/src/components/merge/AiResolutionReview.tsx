/**
 * Review panel for structured AI merge-conflict proposals: shows per-hunk
 * explanations, confidence ratings, and a diff preview against Ours or Theirs
 * before the user applies a single hunk or all hunks. Supports dragging the
 * bottom edge to resize, collapsing to a summary bar, and expanding over the
 * merge panes.
 */
import { useCallback, useMemo, useRef, useState, type CSSProperties } from 'react'
import { diffArrays } from 'diff'
import { wordChanges, type ConflictBlock } from '@opengit/core'
import type { AiConfidence, AiConflictProposal, AiHunkProposal } from '@shared/types'
import { Check, ChevronDown, ChevronRight, Maximize2, Minimize2, Sparkles, X } from 'lucide-react'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

export type AiReviewMode = 'docked' | 'expanded' | 'collapsed'

const HEIGHT_KEY = 'opengit.merge-ai-height'
const MIN_HEIGHT = 120
const KEYBOARD_STEP = 24

function readHeight(): number | null {
  try {
    const saved = JSON.parse(localStorage.getItem(HEIGHT_KEY) ?? 'null') as unknown
    return typeof saved === 'number' && Number.isFinite(saved) && saved >= MIN_HEIGHT ? saved : null
  } catch {
    return null
  }
}

const CONFIDENCE_LABEL: Record<AiConfidence, string> = {
  high: 'High confidence',
  medium: 'Medium confidence',
  low: 'Low confidence',
}

interface DiffPreviewRow {
  kind: 'context' | 'delete' | 'insert'
  text: string
  wordDiff?: readonly { text: string; added?: boolean; removed?: boolean }[]
}

function buildHunkDiff(before: readonly string[], after: readonly string[]): DiffPreviewRow[] {
  const parts = diffArrays(before as string[], after as string[])
  const rows: DiffPreviewRow[] = []

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (!part.added && !part.removed) {
      for (const line of part.value) rows.push({ kind: 'context', text: line })
      continue
    }
    if (part.removed && i + 1 < parts.length && parts[i + 1]!.added) {
      const next = parts[i + 1]!
      const paired = Math.min(part.value.length, next.value.length)
      for (let k = 0; k < part.value.length; k++) {
        const line = part.value[k]!
        if (k < paired && line.length <= 1000 && next.value[k]!.length <= 1000) {
          rows.push({ kind: 'delete', text: line, wordDiff: wordChanges(line, next.value[k]!).old })
        } else {
          rows.push({ kind: 'delete', text: line })
        }
      }
      for (let k = 0; k < next.value.length; k++) {
        const line = next.value[k]!
        if (k < paired && line.length <= 1000 && part.value[k]!.length <= 1000) {
          rows.push({ kind: 'insert', text: line, wordDiff: wordChanges(part.value[k]!, line).new })
        } else {
          rows.push({ kind: 'insert', text: line })
        }
      }
      i++
      continue
    }
    if (part.removed) {
      for (const line of part.value) rows.push({ kind: 'delete', text: line })
    } else if (part.added) {
      for (const line of part.value) rows.push({ kind: 'insert', text: line })
    }
  }

  return rows
}

function HunkDiffPreview({ block, proposed }: { block: ConflictBlock | undefined; proposed: readonly string[] }) {
  const [compareSide, setCompareSide] = useState<'ours' | 'theirs'>('ours')
  const baseline = compareSide === 'ours' ? (block?.ours ?? []) : (block?.theirs ?? [])
  const rows = useMemo(() => buildHunkDiff(baseline, proposed), [baseline, proposed])

  return (
    <div className="og-merge-ai__diff">
      {block && (
        <div className="og-merge-ai__diff-bar">
          <span>Preview diff vs</span>
          <button
            type="button"
            className={cx('og-merge-ai__side-btn', compareSide === 'ours' && 'og-merge-ai__side-btn--active')}
            onClick={() => setCompareSide('ours')}
          >
            Ours
          </button>
          <button
            type="button"
            className={cx('og-merge-ai__side-btn', compareSide === 'theirs' && 'og-merge-ai__side-btn--active')}
            onClick={() => setCompareSide('theirs')}
          >
            Theirs
          </button>
        </div>
      )}
      <div className="og-merge-ai__diff-lines">
        <div className="og-merge-ai__diff-body">
          {rows.length === 0 ? (
            <div className="og-merge-ai__diff-row og-merge-ai__diff-row--context">
              <span className="og-merge-ai__diff-sign"> </span>
              <span className="og-merge-ai__diff-text og-faint">(empty)</span>
            </div>
          ) : (
            rows.map((row, idx) => (
              <div key={idx} className={cx('og-merge-ai__diff-row', `og-merge-ai__diff-row--${row.kind}`)}>
                <span className="og-merge-ai__diff-sign">{row.kind === 'insert' ? '+' : row.kind === 'delete' ? '-' : ' '}</span>
                <span className="og-merge-ai__diff-text">
                  {row.wordDiff
                    ? row.wordDiff.map((token, t) =>
                        token.added || token.removed ? (
                          <span key={t} className={cx('og-merge-word', token.added ? 'og-merge-word--add' : 'og-merge-word--del')}>
                            {token.text}
                          </span>
                        ) : (
                          token.text
                        ),
                      )
                    : row.text}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

interface AiResolutionReviewProps {
  proposal: AiConflictProposal
  conflictsBySlot: ReadonlyMap<number, ConflictBlock>
  mode?: AiReviewMode
  onModeChange?: (mode: AiReviewMode) => void
  onFocusConflict: (slot: number) => void
  onApplyHunk: (hunk: AiHunkProposal) => void
  onApplyAll: () => void
  onDismiss: (slot?: number) => void
}

export function AiResolutionReview({
  proposal,
  conflictsBySlot,
  mode: controlledMode,
  onModeChange,
  onFocusConflict,
  onApplyHunk,
  onApplyAll,
  onDismiss,
}: AiResolutionReviewProps) {
  const [uncontrolledMode, setUncontrolledMode] = useState<AiReviewMode>('docked')
  const mode = controlledMode ?? uncontrolledMode
  const setMode = useCallback(
    (next: AiReviewMode) => {
      if (controlledMode === undefined) setUncontrolledMode(next)
      onModeChange?.(next)
    },
    [controlledMode, onModeChange],
  )

  const [height, setHeight] = useState<number | null>(readHeight)
  const [dragging, setDragging] = useState(false)
  const panelRef = useRef<HTMLElement>(null)
  const dragStart = useRef<{ y: number; height: number } | null>(null)

  const getMaxHeight = useCallback(() => {
    const parentHeight = panelRef.current?.parentElement?.clientHeight
    return parentHeight ? Math.max(MIN_HEIGHT, parentHeight - 100) : Math.round(window.innerHeight * 0.75)
  }, [])

  const applyHeight = useCallback(
    (rawHeight: number) => {
      const next = Math.round(Math.min(getMaxHeight(), Math.max(MIN_HEIGHT, rawHeight)))
      setHeight(next)
      try {
        localStorage.setItem(HEIGHT_KEY, JSON.stringify(next))
      } catch {
        // Ignore storage quota / availability failures.
      }
    },
    [getMaxHeight],
  )

  const resetHeight = useCallback(() => {
    setHeight(null)
    try {
      localStorage.removeItem(HEIGHT_KEY)
    } catch {
      // Ignore storage availability failures.
    }
  }, [])

  const stopDrag = useCallback(() => {
    dragStart.current = null
    setDragging(false)
  }, [])

  if (proposal.hunks.length === 0) return null

  const collapsed = mode === 'collapsed'
  const expanded = mode === 'expanded'

  return (
    <section
      ref={panelRef}
      className={cx(
        'og-merge-ai',
        expanded && 'og-merge-ai--expanded',
        collapsed && 'og-merge-ai--collapsed',
        mode === 'docked' && height !== null && 'og-merge-ai--sized',
        dragging && 'og-merge-ai--dragging',
      )}
      style={mode === 'docked' && height !== null ? ({ '--og-merge-ai-height': `${height}px` } as CSSProperties) : undefined}
      data-testid="ai-review-panel"
      aria-label="AI resolution suggestions"
    >
      <div className="og-merge-ai__header">
        <IconButton
          icon={collapsed ? ChevronRight : ChevronDown}
          label={collapsed ? 'Show AI suggestions' : 'Collapse AI suggestions'}
          size="sm"
          data-testid="ai-review-collapse"
          aria-expanded={!collapsed}
          onClick={() => setMode(collapsed ? 'docked' : 'collapsed')}
        />
        <Sparkles className="og-merge-ai__icon" aria-hidden />
        <strong className="og-merge-ai__title">
          AI suggestions ({proposal.hunks.length} {proposal.hunks.length === 1 ? 'conflict' : 'conflicts'})
        </strong>
        {proposal.summary && (
          <span className="og-merge-ai__summary og-truncate" title={proposal.summary}>
            {proposal.summary}
          </span>
        )}
        <div className="og-merge-ai__actions">
          <Button size="sm" variant="primary" icon={Check} data-testid="ai-apply-all" onClick={onApplyAll}>
            Apply all
          </Button>
          <Button size="sm" variant="ghost" data-testid="ai-dismiss" onClick={() => onDismiss()}>
            Dismiss
          </Button>
          <IconButton
            icon={expanded ? Minimize2 : Maximize2}
            label={expanded ? 'Restore AI suggestions size' : 'Expand AI suggestions'}
            size="sm"
            data-testid="ai-review-expand"
            aria-expanded={expanded}
            onClick={() => setMode(expanded ? 'docked' : 'expanded')}
          />
        </div>
      </div>
      {!collapsed && (
        <div className="og-merge-ai__list">
          {proposal.hunks.map((hunk) => {
            const block = conflictsBySlot.get(hunk.index)
            return (
              <div key={hunk.index} className="og-merge-ai__card" data-testid="ai-hunk-card" data-conflict={hunk.index}>
                <div className="og-merge-ai__card-head">
                  <button
                    type="button"
                    className="og-merge-ai__jump"
                    onClick={() => {
                      if (expanded) setMode('docked')
                      onFocusConflict(hunk.index)
                    }}
                    title={`Jump to conflict ${hunk.index + 1}`}
                  >
                    Conflict #{hunk.index + 1}
                  </button>
                  <span className={cx('og-merge-ai__confidence', `og-merge-ai__confidence--${hunk.confidence}`)} data-testid="ai-confidence">
                    {CONFIDENCE_LABEL[hunk.confidence]}
                  </span>
                  <div className="og-merge-ai__card-actions">
                    <Button size="sm" variant="primary" icon={Check} data-testid="ai-apply-hunk" onClick={() => onApplyHunk(hunk)}>
                      Apply
                    </Button>
                    <IconButton icon={X} label={`Dismiss conflict ${hunk.index + 1} suggestion`} size="sm" onClick={() => onDismiss(hunk.index)} />
                  </div>
                </div>
                {hunk.explanation && <p className="og-merge-ai__explanation">{hunk.explanation}</p>}
                <HunkDiffPreview block={block} proposed={hunk.lines} />
              </div>
            )
          })}
        </div>
      )}
      {mode === 'docked' && (
        <div
          className="og-merge-ai__resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize AI suggestions panel"
          title="Drag to resize (double-click to reset)"
          data-testid="ai-review-resizer"
          tabIndex={0}
          onPointerDown={(event) => {
            event.preventDefault()
            const currentHeight = panelRef.current?.getBoundingClientRect().height ?? MIN_HEIGHT
            dragStart.current = { y: event.clientY, height: currentHeight }
            setDragging(true)
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            if (!dragStart.current) return
            applyHeight(dragStart.current.height + (event.clientY - dragStart.current.y))
          }}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          onDoubleClick={resetHeight}
          onKeyDown={(event) => {
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault()
              const currentHeight = height ?? panelRef.current?.getBoundingClientRect().height ?? MIN_HEIGHT
              applyHeight(currentHeight + (event.key === 'ArrowDown' ? KEYBOARD_STEP : -KEYBOARD_STEP))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              resetHeight()
            }
          }}
        />
      )}
    </section>
  )
}
