/** Explain the changes on a branch using the configured AI endpoint, shown in a dialog. */
import { useEffect, useState } from 'react'
import type { Branch } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api, errorMessage } from '@renderer/api/client'
import type { RepoState } from '@renderer/state/repoStore'
import { copyText } from '@renderer/state/actions/repository'
import { Button } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { prompt } from '@renderer/ui/prompt'

/** Choose a sensible base branch to compare `branch` against, when one exists. */
function defaultBaseFor(state: RepoState, branch: Branch): string | undefined {
  const names = new Set(state.branches.map((item) => item.name))
  for (const candidate of ['main', 'master', 'develop']) {
    if (candidate !== branch.name && names.has(candidate)) return candidate
  }
  const current = state.branches.find((item) => item.isLocal && item.isCurrent)?.name
  if (current && current !== branch.name) return current
  return undefined
}

function BranchExplanationBody({ repoPath, branchName, base }: { repoPath: string; branchName: string; base?: string }) {
  const [state, setState] = useState<{ status: 'loading' | 'ready' | 'error'; text: string }>({ status: 'loading', text: '' })

  useEffect(() => {
    let cancelled = false
    setState({ status: 'loading', text: '' })
    api.ai.explainBranch(repoPath, branchName, base).then(
      (text) => {
        if (!cancelled) setState({ status: 'ready', text })
      },
      (cause: unknown) => {
        if (!cancelled) setState({ status: 'error', text: errorMessage(cause) })
      },
    )
    return () => {
      cancelled = true
    }
  }, [repoPath, branchName, base])

  return (
    <div className="og-explain og-explain--dialog" data-testid="branch-explanation">
      {state.status === 'loading' ? (
        <span className="og-muted og-explain__loading">
          <Spinner /> Explaining changes on {branchName}…
        </span>
      ) : state.status === 'error' ? (
        <span className="og-danger">{state.text}</span>
      ) : (
        <>
          <div className="selectable og-explain__text">{state.text}</div>
          <div className="og-explain__actions">
            <Button size="sm" onClick={() => void copyText(state.text, 'Branch explanation')}>
              Copy explanation
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

/** Open a dialog explaining the changes on `branch` via the configured AI provider. */
export async function explainBranchChanges(store: StoreApi<RepoState>, branch: Branch): Promise<void> {
  const state = store.getState()
  const base = defaultBaseFor(state, branch)
  await prompt<'close'>({
    title: `Explain branch changes: ${branch.name}`,
    description: base ? `Comparing ${branch.name} against ${base}.` : `Recent changes on ${branch.name}.`,
    width: 'lg',
    body: <BranchExplanationBody repoPath={state.path} branchName={branch.name} base={base} />,
    choices: [{ value: 'close', label: 'Close', primary: true }],
  })
}
