/**
 * Gitflow: starting a feature, a release or a hotfix, and finishing one. What
 * each does is the engine's; this asks what is needed and tells how it went.
 */
import type { FinishGitflowOptions, GitflowKind } from '@opengit/core'
import { gitflowKindOf } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { reportError, runTracked } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { prompt } from '@renderer/ui/prompt'
import { refNameError } from '@renderer/util/refs'
import { checkout } from './branch'

/** Ask for a name, make the branch of its kind where that kind starts, and check it out. */
export async function startGitflow(store: StoreApi<RepoState>, kind: GitflowKind): Promise<void> {
  const config = store.getState().gitflow
  if (!config) return
  const base = kind === 'hotfix' ? config.main : config.develop
  const name = await prompt<string>({
    title: `Start a ${kind}`,
    description: `The branch "${config[kind]}<name>" is made from the tip of ${base}, and checked out.`,
    fields: [
      {
        name: 'name',
        type: 'text',
        label: 'Name',
        autoFocus: true,
        mono: true,
        validate: (value) => (value.trim() ? refNameError(`${config[kind]}${value.trim()}`) : 'Enter a name.'),
      },
    ],
    submitLabel: `Start ${kind}`,
    onSubmit: (values) => String(values.name).trim(),
  })
  if (!name) return
  try {
    const branch = await api.git.startGitflowBranch(store.getState().path, kind, name)
    await store.getState().refresh('refs')
    await checkout(store, branch)
  } catch (cause) {
    reportError(cause, `Start ${kind}`)
  }
}

/**
 * Finish a Gitflow branch: ask how, then bring its work where it belongs. When
 * that stops on a conflict, the merge is left to be resolved and concluded,
 * and finishing again completes the rest.
 */
export async function finishGitflow(store: StoreApi<RepoState>, branch: string): Promise<void> {
  const state = store.getState()
  const config = state.gitflow
  if (!config) return
  const kind = gitflowKindOf(config, branch)
  if (!kind) return
  // Whether the branch is deleted afterwards is remembered for each kind apart.
  const deleteKey = `opengit.gitflow.delete:${kind}`
  const remembered = localStorage.getItem(deleteKey)
  const targets = kind === 'feature' ? [config.develop] : [config.main, config.develop]
  const tag = `${config.versionTag}${branch.slice(config[kind].length)}`
  const options = await prompt<FinishGitflowOptions>({
    title: `Finish ${branch}`,
    description:
      kind === 'feature'
        ? `Its work is merged into ${config.develop}. Should the merge conflict, resolve it and finish again to complete the rest.`
        : `Its work is merged into ${targets.join(' and ')}, and ${config.main} is tagged as ${tag}. Should a merge conflict, resolve it and finish again to complete the rest.`,
    fields: [
      ...(kind === 'feature'
        ? [{ name: 'rebase', type: 'checkbox' as const, label: `Replay on ${config.develop} first, so it lands as a straight line`, value: false }]
        : [{ name: 'tagMessage', type: 'text' as const, label: 'Tag message', value: tag }]),
      { name: 'delete', type: 'checkbox' as const, label: `Delete ${branch} afterwards`, value: remembered === null ? true : remembered === 'yes' },
    ],
    submitLabel: 'Finish',
    onSubmit: (values) => ({
      rebase: kind === 'feature' && Boolean(values.rebase),
      delete: Boolean(values.delete),
      ...(values.tagMessage ? { tagMessage: String(values.tagMessage) } : {}),
    }),
  })
  if (!options) return
  localStorage.setItem(deleteKey, options.delete ? 'yes' : 'no')

  const result = await runTracked(store, {
    title: `Finish ${branch}`,
    mode: 'merge',
    describe: () => `Move the branches back to where they were before ${branch} was finished.`,
    run: () => api.git.finishGitflowBranch(state.path, branch, options),
  })
  if (!result.ok) return
  const outcome = result.result
  if (outcome.status === 'conflicts') {
    // The merge is left as git left it: the conflicted files are in the commit panel, as any merge's are.
    toast(
      'warning',
      `Finishing ${branch} stopped on conflicts`,
      `Resolve ${countLabel(outcome.conflicted.length, 'file')}, conclude the merge, then finish ${branch} again to complete the rest.`,
    )
    return
  }
  toast('success', `Finished ${branch}`, outcome.done.join('. ').concat('.'))
}
