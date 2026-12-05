/**
 * Review panel for structured AI merge-conflict proposals: shows per-hunk
 * explanations, confidence ratings, and a compact diff preview against Ours
 * or Theirs before the user applies a single hunk or all hunks.
 */
import { useMemo, useState } from 'react'
import { diffArrays } from 'diff'
import { wordChanges, type ConflictBlock } from '@opengit/core'
import type { AiConfidence, AiConflictProposal, AiHunkProposal } from '@shared/types'
import { Check, Sparkles, X } from 'lucide-react'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'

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
  )
}

interface AiResolutionReviewProps {
  proposal: AiConflictProposal
  conflictsBySlot: ReadonlyMap<number, ConflictBlock>
  onFocusConflict: (slot: number) => void
  onApplyHunk: (hunk: AiHunkProposal) => void
  onApplyAll: () => void
  onDismiss: (slot?: number) => void
}

export function AiResolutionReview({
  proposal,
  conflictsBySlot,
  onFocusConflict,
  onApplyHunk,
  onApplyAll,
  onDismiss,
}: AiResolutionReviewProps) {
  if (proposal.hunks.length === 0) return null

  return (
    <section className="og-merge-ai" data-testid="ai-review-panel" aria-label="AI resolution suggestions">
      <div className="og-merge-ai__header">
        <Sparkles className="og-merge-ai__icon" aria-hidden />
        <strong className="og-merge-ai__title">
          AI suggestions ({proposal.hunks.length} {proposal.hunks.length === 1 ? 'conflict' : 'conflicts'})
        </strong>
        {proposal.summary && <span className="og-merge-ai__summary og-truncate">{proposal.summary}</span>}
        <div className="og-merge-ai__actions">
          <Button size="sm" variant="primary" icon={Check} data-testid="ai-apply-all" onClick={onApplyAll}>
            Apply all
          </Button>
          <Button size="sm" variant="ghost" data-testid="ai-dismiss" onClick={() => onDismiss()}>
            Dismiss
          </Button>
        </div>
      </div>
      <div className="og-merge-ai__list">
        {proposal.hunks.map((hunk) => {
          const block = conflictsBySlot.get(hunk.index)
          return (
            <div key={hunk.index} className="og-merge-ai__card" data-testid="ai-hunk-card" data-conflict={hunk.index}>
              <div className="og-merge-ai__card-head">
                <button
                  type="button"
                  className="og-merge-ai__jump"
                  onClick={() => onFocusConflict(hunk.index)}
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
    </section>
  )
}
