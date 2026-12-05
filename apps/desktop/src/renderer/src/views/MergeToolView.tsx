import { useEffect, useRef, useState } from 'react'
import type { FileChange, MergeStages } from '@opengit/core'
import { Circle, CircleCheck, Sparkles } from 'lucide-react'
import { isAiConfigured } from '@shared/settings'
import type { AiConflictProposal, AiHunkProposal } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { MergeTool } from '@renderer/components/merge/MergeTool'
import { sameStages } from '@renderer/components/merge/mergeState'
import { abortOperation } from '@renderer/state/actions/operations'
import { useApp } from '@renderer/state/appStore'
import { currentBranch } from '@renderer/state/actions'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { EmptyState, Spinner } from '@renderer/ui/Misc'
import { Button } from '@renderer/ui/Button'
import { ViewFrame } from './RepoView'
import { shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

const NO_FILES: FileChange[] = []

/** Resolve the conflicts of a merge, rebase, cherry-pick or revert, one file at a time. */
export function MergeToolView({ path }: { path?: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const status = useRepo((state) => state.status)
  const operation = useRepo((state) => state.operation)
  const branches = useRepo((state) => state.branches)
  const conflicted = status?.files.filter((file) => file.conflicted) ?? NO_FILES
  const conflictedPaths = conflicted.map((file) => file.path).join('\n')

  // Files stay listed after they are resolved, so the user sees the progress.
  const [listed, setListed] = useState<readonly string[]>(path ? [path] : [])
  const [selected, setSelected] = useState<string | null>(path ?? null)
  const [stages, setStages] = useState<MergeStages | null>(null)
  const [error, setError] = useState('')
  // A resolution proposed by the configured AI model, where one is configured: in the result for the user to read, edit and save.
  const aiConfigured = useApp((state) => isAiConfigured(state.settings.ai))
  const wordDiff = useApp((state) => state.settings.wordDiff)
  const [suggestion, setSuggestion] = useState<{ text: string; nonce: number } | null>(null)
  const [proposals, setProposals] = useState<Record<string, AiConflictProposal>>({})
  const [suggesting, setSuggesting] = useState(false)
  const [suggestingAll, setSuggestingAll] = useState(false)
  const [askingHunk, setAskingHunk] = useState<number | null>(null)

  useEffect(() => {
    setListed((current) => {
      const missing = conflictedPaths.split('\n').filter((item) => item && !current.includes(item))
      return missing.length > 0 ? [...current, ...missing] : current
    })
  }, [conflictedPaths])

  const current = selected ?? listed.find((item) => conflicted.some((file) => file.path === item)) ?? listed[0] ?? null
  const isConflicted = current ? conflicted.some((file) => file.path === current) : false
  const targetKey = current && isConflicted ? `${repoPath}\0${current}` : null
  const loadedKey = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const sameFile = loadedKey.current !== null && loadedKey.current === targetKey
    if (!sameFile) {
      loadedKey.current = targetKey
      setStages(null)
      setError('')
      // What was proposed for another file is not proposed for this one.
      setSuggestion(null)
    }
    if (!current || !isConflicted) return
    api.git.mergeStages(repoPath, current).then(
      (result) => {
        if (cancelled) return
        setError('')
        setStages((prev) => (sameFile && sameStages(prev, result) ? prev : result))
      },
      (cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, current, isConflicted, status, targetKey])

  // "Theirs" is named after the branch or commit being merged in; with no operation in progress
  // the other side is the saved change that conflicted as it was applied again.
  const theirs = (() => {
    if (!operation) return 'stashed changes'
    const head = operation.type === 'rebase' ? (operation.stoppedSha ?? operation.onto) : operation.heads[0]
    const branch = branches.find((item) => item.sha === head && !item.isCurrent)?.name
    return branch ?? shortSha(head)
  })()

  const advance = () => {
    const stillConflicted = store.getState().status?.files.filter((file) => file.conflicted) ?? []
    const next = stillConflicted.find((file) => file.path !== current)
    if (next) {
      setSelected(next.path)
      return
    }
    // That was the last one: leave the merge tool and tell the user how to finish.
    store.getState().closeView()
    if (operation && operation.type !== 'merge') toast('success', 'All conflicts resolved', `Continue the ${operation.type} when you are ready.`)
    else toast('success', 'All conflicts resolved', 'Review the staged files, then commit.')
  }

  const clearProposalFor = (filePath: string) => {
    setProposals((prev) => {
      if (!prev[filePath]) return prev
      const next = { ...prev }
      delete next[filePath]
      return next
    })
  }

  const save = async (content: string) => {
    if (!current) return
    await api.git.resolveConflict(repoPath, current, content)
    clearProposalFor(current)
    await store.getState().refresh('worktree')
    advance()
  }

  const takeSide = async (side: 'ours' | 'theirs' | 'base') => {
    if (!current) return
    await api.git.takeConflictSide(repoPath, current, side)
    clearProposalFor(current)
    await store.getState().refresh('worktree')
    advance()
  }

  const suggest = async () => {
    if (!current) return
    setSuggesting(true)
    try {
      const proposal = await api.ai.analyzeConflict(repoPath, current)
      if (proposal.hunks.length > 0) {
        setProposals((prev) => ({ ...prev, [current]: proposal }))
      } else {
        clearProposalFor(current)
        setSuggestion({ text: proposal.resolvedText, nonce: Date.now() })
      }
    } catch (cause) {
      toast('error', 'Could not suggest a resolution', errorMessage(cause))
    } finally {
      setSuggesting(false)
    }
  }

  const askAiHunk = async (slot: number) => {
    if (!current) return
    setAskingHunk(slot)
    try {
      const proposal = await api.ai.analyzeConflict(repoPath, current, { conflictIndex: slot })
      if (proposal.hunks.length > 0) {
        setProposals((prev) => {
          const existing = prev[current]
          const merged = new Map<number, AiHunkProposal>((existing?.hunks ?? []).map((h) => [h.index, h]))
          for (const h of proposal.hunks) merged.set(h.index, h)
          return {
            ...prev,
            [current]: {
              hunks: [...merged.values()].sort((a, b) => a.index - b.index),
              resolvedText: proposal.resolvedText,
              summary: proposal.summary ?? existing?.summary,
            },
          }
        })
      } else {
        clearProposalFor(current)
        setSuggestion({ text: proposal.resolvedText, nonce: Date.now() })
      }
    } catch (cause) {
      toast('error', 'Could not suggest a resolution', errorMessage(cause))
    } finally {
      setAskingHunk(null)
    }
  }

  const suggestAll = async () => {
    const targets = conflicted.map((file) => file.path)
    if (targets.length === 0) return
    setSuggestingAll(true)
    let readyCount = 0
    try {
      for (const filePath of targets) {
        try {
          const proposal = await api.ai.analyzeConflict(repoPath, filePath)
          if (proposal.hunks.length > 0) {
            setProposals((prev) => ({ ...prev, [filePath]: proposal }))
            readyCount++
          } else if (filePath === current) {
            setSuggestion({ text: proposal.resolvedText, nonce: Date.now() })
            readyCount++
          }
        } catch {
          // Skip files that fail (e.g. binary) and continue analyzing the rest.
        }
      }
      if (readyCount > 0) {
        toast('info', 'AI suggestions ready', `Generated suggestions for ${readyCount} ${readyCount === 1 ? 'file' : 'files'}.`)
      }
    } finally {
      setSuggestingAll(false)
    }
  }

  const dismissProposal = (filePath: string, conflictIndex?: number) => {
    if (conflictIndex === undefined) {
      clearProposalFor(filePath)
      return
    }
    setProposals((prev) => {
      const existing = prev[filePath]
      if (!existing) return prev
      const remaining = existing.hunks.filter((h) => h.index !== conflictIndex)
      if (remaining.length === 0) {
        const next = { ...prev }
        delete next[filePath]
        return next
      }
      return { ...prev, [filePath]: { ...existing, hunks: remaining } }
    })
  }

  const resolvedCount = listed.filter((item) => !conflicted.some((file) => file.path === item)).length
  const idle = !operation && conflicted.length === 0
  const pendingSave = async (content: string) => {
    try {
      await save(content)
    } catch (cause) {
      throw new Error(errorMessage(cause))
    }
  }

  let body
  if (idle) {
    body = <EmptyState title="Nothing to resolve">No merge, rebase, cherry-pick or revert is in progress.</EmptyState>
  } else if (!current) {
    body = <EmptyState title="No conflicted files" />
  } else if (!isConflicted) {
    body = <EmptyState title={`${current} is resolved`} icon={CircleCheck}>Pick another file on the left, or go back.</EmptyState>
  } else if (error) {
    body = <EmptyState title="The file could not be loaded">{error}</EmptyState>
  } else if (!stages) {
    body = <Spinner />
  } else {
    // Aborting ends the operation, and the graph takes over again. With nothing in progress,
    // as after saved changes conflicted, leaving is only going back.
    const leave = async () => {
      if (!operation) {
        store.getState().closeView()
        return
      }
      await abortOperation(store)
      if (!store.getState().operation) store.getState().closeView()
    }
    body = (
      <MergeTool
        key={current}
        wordDiff={wordDiff}
        suggestion={suggestion}
        aiProposal={proposals[current] ?? null}
        onApplyAiHunk={(hunk) => dismissProposal(current, hunk.index)}
        onApplyAllAi={() => clearProposalFor(current)}
        onDismissAi={(slot) => dismissProposal(current, slot)}
        onAskAiHunk={aiConfigured ? (slot) => void askAiHunk(slot) : undefined}
        askingHunk={askingHunk}
        onSuggest={aiConfigured ? () => void suggest() : undefined}
        suggesting={suggesting}
        path={current}
        stages={stages}
        labels={{ ours: currentBranch(store) ?? 'ours', theirs }}
        onCancel={leave}
        cancelLabel={operation ? 'Abort' : 'Back'}
        onSave={pendingSave}
        onTakeSide={(side) => takeSide(side)}
      />
    )
  }

  return (
    <ViewFrame
      className="og-mergeview"
      title={
        <span className="mono og-truncate" data-testid="merge-title">
          {current ? `Resolve conflicts in ${current}` : 'Resolve conflicts'}
        </span>
      }
      onBack={() => store.getState().closeView()}
      aside={
        listed.length > 0 ? (
          <div className="og-mergeview__files" data-testid="conflict-list">
            <div className="og-difflist__header og-mergeview__files-head">
              <span>
                {resolvedCount} of {listed.length} resolved
              </span>
              {aiConfigured && conflicted.length > 1 && (
                <Button
                  size="sm"
                  icon={Sparkles}
                  data-testid="merge-suggest-all"
                  disabled={suggestingAll || suggesting}
                  onClick={() => void suggestAll()}
                >
                  {suggestingAll ? 'Suggesting…' : 'Suggest all'}
                </Button>
              )}
            </div>
            {listed.map((item) => {
              const done = !conflicted.some((file) => file.path === item)
              const hasProposal = Boolean(proposals[item]?.hunks.length)
              return (
                <button
                  type="button"
                  key={item}
                  className={cx('og-row', item === current && 'og-row--active')}
                  onClick={() => setSelected(item)}
                >
                  {done ? <CircleCheck className="og-status-icon og-status-icon--added" aria-label="Resolved" /> : <Circle className="og-status-icon og-status-icon--conflicted" aria-label="Conflicted" />}
                  <span className="og-truncate">{item}</span>
                  {hasProposal && !done && <Sparkles className="og-mergeview__ai-badge" aria-label="AI suggestion ready" />}
                </button>
              )
            })}
          </div>
        ) : undefined
      }
    >
      {body}
    </ViewFrame>
  )
}
