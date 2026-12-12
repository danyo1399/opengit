/**
 * Dedicated resolution view for tree conflicts (modify/delete, delete/modify,
 * or both deleted) where there are no inline `<<<<<<<` markers to merge line by line.
 */
import { useMemo, useState } from 'react'
import { FileWarning, Trash2 } from 'lucide-react'
import { languageForPath } from '@renderer/components/diff/highlight'
import { Button } from '@renderer/ui/Button'
import { CodePane } from './CodePane'
import { buildMergeChatSelection } from './mergeChatContext'
import { useHighlight } from './outputHighlight'
import type { MergeToolProps } from './mergeTypes'

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function TreeConflictMerge({
  path,
  stages,
  labels,
  onTakeSide,
  onDeleteFile,
  onEditManually,
  onAddToChat,
}: {
  path: string
  stages: MergeToolProps['stages']
  labels: MergeToolProps['labels']
  onTakeSide?: MergeToolProps['onTakeSide']
  onDeleteFile?: MergeToolProps['onDeleteFile']
  onEditManually: () => void
  onAddToChat?: MergeToolProps['onAddToChat']
}) {
  const [busy, setBusy] = useState<'ours' | 'theirs' | 'base' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const oursDeleted = stages.ours === null
  const theirsDeleted = stages.theirs === null
  const previewSide = !oursDeleted ? 'ours' : !theirsDeleted ? 'theirs' : stages.base !== null ? 'base' : null
  const previewText =
    previewSide === 'ours' ? stages.ours : previewSide === 'theirs' ? stages.theirs : previewSide === 'base' ? stages.base : null
  const previewLines = useMemo(() => (previewText === null ? [] : previewText.replace(/\r\n?/g, '\n').split('\n')), [previewText])
  const language = useMemo(() => languageForPath(path), [path])
  const tokens = useHighlight(language, previewLines)

  const title =
    oursDeleted && theirsDeleted
      ? 'Both sides deleted this file'
      : oursDeleted
        ? `Deleted on ${labels.ours}, modified on ${labels.theirs}`
        : `Modified on ${labels.ours}, deleted on ${labels.theirs}`

  const runAction = async (kind: 'ours' | 'theirs' | 'base' | 'delete', fn: (() => Promise<void> | void) | undefined) => {
    if (!fn || busy) return
    setBusy(kind)
    setError(null)
    try {
      await fn()
    } catch (cause) {
      setError(failure(cause))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="og-merge-tree" data-testid="tree-conflict-merge">
      <div className="og-merge-tree__card">
        <FileWarning className="og-merge__binary-icon" aria-hidden />
        <h2 className="og-merge__binary-title">{title}</h2>
        <p className="og-merge__binary-text">
          <code>{path}</code> cannot be merged line by line because one side removed it. Choose whether to keep a surviving version or delete the file.
        </p>
        <div className="og-merge__binary-actions">
          {!oursDeleted && (
            <Button
              variant="primary"
              data-testid="tree-keep-ours"
              disabled={!onTakeSide || busy !== null}
              onClick={() => void runAction('ours', () => onTakeSide?.('ours'))}
            >
              Keep ours ({labels.ours})
            </Button>
          )}
          {!theirsDeleted && (
            <Button
              variant="primary"
              data-testid="tree-keep-theirs"
              disabled={!onTakeSide || busy !== null}
              onClick={() => void runAction('theirs', () => onTakeSide?.('theirs'))}
            >
              Keep theirs ({labels.theirs})
            </Button>
          )}
          {onDeleteFile && (
            <Button
              variant="danger"
              icon={Trash2}
              data-testid="tree-delete-file"
              disabled={busy !== null}
              onClick={() => void runAction('delete', onDeleteFile)}
            >
              Delete file
            </Button>
          )}
          {stages.base !== null && (
            <Button
              data-testid="tree-keep-base"
              disabled={!onTakeSide || busy !== null}
              onClick={() => void runAction('base', () => onTakeSide?.('base'))}
            >
              Keep base
            </Button>
          )}
          <Button variant="ghost" data-testid="tree-edit-manually" onClick={onEditManually}>
            Edit manually
          </Button>
        </div>
        {error && (
          <p className="og-error-text" role="alert">
            {error}
          </p>
        )}
      </div>

      {previewText !== null && previewSide !== null && (
        <div className="og-merge-tree__preview">
          <div className="og-merge-pane__header">
            <span className="og-merge-pane__title">
              Surviving content ({previewSide === 'ours' ? labels.ours : previewSide === 'theirs' ? labels.theirs : 'base'})
            </span>
          </div>
          <CodePane
            side={previewSide}
            lines={previewLines}
            tokens={tokens}
            active={null}
            label={`Preview of ${path}`}
            testId="tree-conflict-preview"
            onAddToChat={
              onAddToChat
                ? (selection) =>
                    onAddToChat(
                      buildMergeChatSelection({
                        pane: selection.pane,
                        label: previewSide === 'ours' ? labels.ours : previewSide === 'theirs' ? labels.theirs : 'common ancestor',
                        lines: previewLines,
                        startLine: selection.startLine,
                        endLine: selection.endLine,
                        ...(selection.startColumn !== undefined && selection.endColumn !== undefined
                          ? { startColumn: selection.startColumn, endColumn: selection.endColumn }
                          : {}),
                        selectedText: selection.selectedText,
                        labels,
                      }),
                    )
                : undefined
            }
          />
        </div>
      )}
    </div>
  )
}
