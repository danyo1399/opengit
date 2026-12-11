/** Open and configure the two-way branch commit comparison view. */
import type { Branch } from '@opengit/core'
import { GitCompareArrows } from 'lucide-react'
import type { StoreApi } from 'zustand'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { prompt } from '@renderer/ui/prompt'
import { currentBranch } from './branch'

export interface BranchSelectOption {
  value: string
  label: string
}

/** Branch options for comparison pickers: local branches (with current annotated) followed by remote branches. */
export function branchCompareOptions(branches: readonly Branch[], current: string | null): BranchSelectOption[] {
  const local = branches
    .filter((branch) => branch.isLocal)
    .map((branch) => ({
      value: branch.name,
      label: branch.name === current ? `${branch.name} (current)` : branch.name,
    }))
  const remote = branches
    .filter((branch) => branch.isRemote)
    .map((branch) => ({
      value: branch.name,
      label: branch.name,
    }))
  return [...local, ...remote]
}

/** Choose a sensible default second branch to pair with `selectedBranch`. */
export function pickDefaultOtherBranch(store: StoreApi<RepoState>, selectedBranch: string): string | null {
  const state = store.getState()
  const current = currentBranch(store)
  if (current && current !== selectedBranch) return current

  const baseRef = state.branchBase && state.branchBase.branch === selectedBranch ? state.branchBase.ref : null
  if (baseRef && baseRef !== selectedBranch && state.branches.some((branch) => branch.name === baseRef)) {
    return baseRef
  }

  for (const candidate of ['main', 'master']) {
    if (candidate !== selectedBranch && state.branches.some((branch) => branch.isLocal && branch.name === candidate)) {
      return candidate
    }
  }

  const otherLocal = state.branches.find((branch) => branch.isLocal && branch.name !== selectedBranch)
  if (otherLocal) return otherLocal.name

  const otherRemote = state.branches.find((branch) => branch.isRemote && branch.name !== selectedBranch)
  return otherRemote ? otherRemote.name : null
}

/** Open the two-way Compare view for `base` and `compare`. */
export function openBranchCompare(store: StoreApi<RepoState>, base: string, compare: string): void {
  store.getState().openView({ kind: 'compare', base, compare })
}

/** Prompt the user to pick two branches and open the Compare view for them. */
export async function promptCompareBranches(store: StoreApi<RepoState>, initialBranch?: string): Promise<void> {
  const state = store.getState()
  const current = currentBranch(store)
  const options = branchCompareOptions(state.branches, current)
  if (options.length < 2) {
    toast('info', 'Need at least two branches to compare')
    return
  }

  const anchor = initialBranch && options.some((option) => option.value === initialBranch) ? initialBranch : (current ?? options[0].value)
  const other = pickDefaultOtherBranch(store, anchor) ?? options.find((option) => option.value !== anchor)?.value ?? anchor
  const initialIsBase = !initialBranch || (current !== null && anchor === current)
  const defaultBase = initialIsBase ? anchor : other
  const defaultCompare = initialIsBase ? other : anchor

  const chosen = await prompt<{ base: string; compare: string }>({
    eyebrow: 'Compare branches',
    title: 'Choose branches to compare',
    icon: GitCompareArrows,
    description: 'Inspect commits unique to each branch, detect rebased or cherry-picked equivalents, and view the combined diff.',
    fields: [
      {
        name: 'base',
        type: 'select',
        label: 'Base branch',
        value: defaultBase,
        options,
        filterable: true,
        filterPlaceholder: 'Filter branches…',
      },
      {
        name: 'compare',
        type: 'select',
        label: 'Compare branch',
        value: defaultCompare,
        options,
        filterable: true,
        filterPlaceholder: 'Filter branches…',
      },
    ],
    validate: (values) => (values.base === values.compare ? 'Choose two different branches' : undefined),
    submitLabel: 'Compare',
    onSubmit: (values) => ({ base: String(values.base), compare: String(values.compare) }),
  })

  if (!chosen) return
  openBranchCompare(store, chosen.base, chosen.compare)
}
