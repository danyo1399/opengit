/** Merging, with a dialog that predicts conflicts before anything is merged. */
import type { MergeOptions, MergeOutcome } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { offerAutostash, reportStashConflicts, runTracked } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { countLabel } from '@renderer/util/format'
import { prompt } from '@renderer/ui/prompt'
import { currentBranch } from './branch'

/** Ask how to merge, warning about the conflicts git predicts. */
export async function mergeDialog(store: StoreApi<RepoState>, ref: string): Promise<void> {
  const branch = currentBranch(store) ?? 'HEAD'
  const preview = await api.git.previewMerge(store.getState().path, ref).catch(() => null)
  const conflicts = preview && !preview.clean ? preview.conflicted : []
  await prompt({
    title: `Merge "${ref}" into "${branch}"`,
    description: conflicts.length > 0 ? `Heads up: this merge conflicts in ${countLabel(conflicts.length, 'file')}.` : undefined,
    body: conflicts.length > 0 ? <ConflictList files={conflicts} /> : undefined,
    fields: [
      { name: 'message', type: 'text', label: 'Commit message', value: `Merge ${ref} into ${branch}` },
      {
        name: 'strategyOption',
        type: 'select',
        label: 'Conflict strategy',
        value: '',
        options: [
          { value: '', label: 'Manual (mark conflicts)' },
          { value: 'ours', label: 'Prefer current branch (-X ours)' },
          { value: 'theirs', label: 'Prefer incoming branch (-X theirs)' },
          { value: 'ignore-space-change', label: 'Ignore whitespace changes (-X ignore-space-change)' },
        ],
      },
      { name: 'noFf', type: 'checkbox', label: 'Create a merge commit even when a fast-forward is possible' },
      { name: 'noCommit', type: 'checkbox', label: 'Stop before committing, so the result can be reviewed' },
      { name: 'squash', type: 'checkbox', label: 'Squash the commits into a single staged change' },
    ],
    submitLabel: 'Merge',
    validate: (values) => (values.squash && values.noCommit ? 'Choose either squash or stop before committing, not both.' : undefined),
    onSubmit: async (values) => {
      await merge(store, {
        ref,
        message: String(values.message),
        strategyOption: values.strategyOption ? String(values.strategyOption) : undefined,
        noFf: Boolean(values.noFf),
        noCommit: Boolean(values.noCommit),
        squash: Boolean(values.squash),
      })
    },
  })
}

/** Merge `options.ref` into the current branch. */
export async function merge(store: StoreApi<RepoState>, options: MergeOptions): Promise<MergeOutcome | null> {
  const mergeNow = async (autostash: boolean): Promise<MergeOutcome> => {
    const outcome = await api.git.merge(store.getState().path, { ...options, autostash })
    reportOutcome(store, outcome, options.ref)
    return outcome
  }
  const result = await runTracked(store, {
    title: `Merge ${options.ref}`,
    mode: 'merge',
    describe: (snapshot) =>
      `Move ${currentBranch(store) ?? 'HEAD'} back to ${snapshot.head.type === 'unborn' ? 'its start' : snapshot.head.sha.slice(0, 7)} and discard the merge.`,
    run: () => mergeNow(false),
    // Git refuses to merge over uncommitted changes it would overwrite: offer to stash them first.
    recover: async (error) => ((await offerAutostash(error, `merge "${options.ref}"`)) ? () => mergeNow(true) : undefined),
  })
  return result.ok ? result.result : null
}

/** Tell the user how a merge went. */
function reportOutcome(store: StoreApi<RepoState>, outcome: MergeOutcome, ref: string): void {
  // The merge itself is over; what needs attention is the saved change, not the merge.
  if (reportStashConflicts(outcome, 'merge')) return
  if (outcome.status === 'conflicts') {
    toast('warning', 'Merge conflicts', `Resolve the ${countLabel(outcome.conflicted.length, 'file')}, then commit the merge.`)
  } else if (outcome.result === 'already-up-to-date') {
    toast('info', 'Already up to date', `"${ref}" is already part of "${currentBranch(store) ?? 'HEAD'}".`)
  } else if (outcome.result === 'no-merge-base') {
    toast('warning', 'Nothing to merge', `"${ref}" and "${currentBranch(store) ?? 'HEAD'}" share no history. Use "allow unrelated histories" in a terminal if this is intended.`)
  } else if (outcome.status === 'clean' && (outcome.result === 'merged' || outcome.result === 'fast-forwarded')) {
    toast('success', outcome.result === 'fast-forwarded' ? 'Fast-forwarded' : 'Merged', `"${ref}" is now part of "${currentBranch(store) ?? 'HEAD'}".`)
  }
}

function ConflictList({ files }: { files: string[] }) {
  return (
    <ul style={{ margin: 0, padding: '0 0 0 18px', color: 'var(--danger)', maxHeight: 140, overflow: 'auto' }}>
      {files.map((file) => (
        <li key={file} className="mono selectable">
          {file}
        </li>
      ))}
    </ul>
  )
}
