/** Tags: creating, fast-forwarding, deleting and pushing. */
import type { Sha, Tag } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { api } from '@renderer/api/client'
import { runOperation, runTracked } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { shortSha } from '@renderer/util/format'
import { prompt } from '@renderer/ui/prompt'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { defaultRemote } from './remote'

/**
 * Create a tag, optionally at a specific commit and optionally pushed. `annotated` asks for an
 * annotated tag, whose message is required; false for a lightweight one, with no message; left
 * out, the tag is annotated when a message is given.
 */
export async function createTag(store: StoreApi<RepoState>, options: { sha?: string; name?: string; annotated?: boolean } = {}): Promise<void> {
  const state = store.getState()
  const names = state.tags.map((tag) => tag.name)
  const remote = defaultRemote(store)
  const { annotated } = options
  // Whether tags are signed by default is the repository's setting; where it cannot be read, they are not.
  // A lightweight tag is never signed: there is no tag object to sign.
  const signing = annotated === false ? null : await api.git.signingConfig(state.path).catch(() => null)
  await prompt({
    title: annotated ? 'Create an annotated tag' : 'Create a tag',
    description: options.sha ? `The tag points at ${shortSha(options.sha)}.` : 'The tag points at the current commit.',
    fields: [
      { name: 'name', type: 'text', label: 'Tag name', value: options.name ?? '', autoFocus: true, placeholder: 'v1.0.0', validate: (value) => refNameError(value) ?? refNameTaken(value, names) },
      ...(annotated === false
        ? []
        : [
            {
              name: 'message',
              type: 'textarea' as const,
              label: 'Message',
              hint: annotated ? 'An annotated tag records who tagged it, when, and why.' : 'A message makes this an annotated tag, which records who tagged it and when.',
              rows: 3,
            },
          ]),
      ...(signing
        ? [
            {
              name: 'sign',
              type: 'checkbox' as const,
              label: 'Sign the tag',
              hint: signing.key ? `With the ${signing.format === 'ssh' ? 'SSH key' : 'GPG key'} the repository is set to sign with.` : 'Set a signing key in the preferences first.',
              value: signing.signTags && Boolean(signing.key),
            },
          ]
        : []),
      ...(remote ? [{ name: 'push', type: 'checkbox' as const, label: `Also push the tag to ${remote}`, value: false }] : []),
    ],
    submitLabel: 'Create tag',
    validate: (values) => {
      const message = String(values.message ?? '').trim()
      if (annotated && !message) return 'An annotated tag needs a message.'
      return values.sign && !message ? 'A signed tag needs a message.' : undefined
    },
    onSubmit: async (values) => {
      const name = String(values.name)
      const push = remote && Boolean(values.push)
      await runTracked(store, {
        title: `Create tag ${name}`,
        mode: 'refs',
        describe: () => `Delete the local tag "${name}".`,
        run: async () => {
          const tag = await api.git.createTag(state.path, { name, sha: options.sha, message: String(values.message ?? '').trim() || undefined, sign: Boolean(values.sign) })
          if (push) await api.git.pushTags(state.path, [tag.name], { remote })
        },
      })
    },
  })
}

export async function deleteTag(store: StoreApi<RepoState>, tag: Tag): Promise<void> {
  const remote = defaultRemote(store)
  const choice = await prompt<boolean>({
    title: `Delete tag "${tag.name}"?`,
    description: 'Tags that were pushed exist on the server too.',
    fields: remote ? [{ name: 'remote', type: 'checkbox' as const, label: `Also delete it on ${remote}`, value: false }] : [],
    danger: true,
    submitLabel: 'Delete tag',
    onSubmit: (values) => Boolean(values.remote),
  })
  if (choice === null) return
  const targetRemote = choice && remote ? remote : undefined
  await runTracked(store, {
    title: `Delete tag ${tag.name}`,
    mode: 'refs',
    describe: () => `Recreate the local tag "${tag.name}" at ${shortSha(tag.sha)}.`,
    run: () => api.git.deleteTag(store.getState().path, tag.name, targetRemote ? { remote: targetRemote } : undefined),
    // Undo only restores the local tag, so redo deletes locally without pushing a second remote delete.
    ...(targetRemote
      ? {
          redo: async () => {
            await api.git.deleteTag(store.getState().path, tag.name)
            await store.getState().refresh('refs')
          },
        }
      : {}),
  })
}

/** Push tags to a remote. */
export async function pushTags(store: StoreApi<RepoState>, names: readonly string[]): Promise<void> {
  const remote = defaultRemote(store)
  if (!remote) return
  await runOperation(store, 'Push tags', () => api.git.pushTags(store.getState().path, [...names], { remote }))
}

/**
 * Fast-forward `tag` to `to` when `tag` is an ancestor of `to`.
 * Preserves whether the tag is annotated (and its message) and records an undo entry.
 */
export async function fastForwardTag(store: StoreApi<RepoState>, tag: Tag, to: Sha, targetLabel?: string): Promise<boolean> {
  const path = store.getState().path
  const canMove = await api.git.canFastForward(path, tag.sha, to).catch(() => false)
  if (!canMove) {
    toast('warning', `${tag.name} could not be fast-forwarded`, 'The tag has diverged from the target commit.')
    return false
  }
  const result = await runTracked(store, {
    title: `Fast-forward ${tag.name}`,
    mode: 'refs',
    describe: () => `Move tag "${tag.name}" back to ${shortSha(tag.sha)}.`,
    run: async () => {
      await api.git.createTag(store.getState().path, {
        name: tag.name,
        sha: to,
        ...(tag.annotated ? { message: tag.message ?? '' } : {}),
        force: true,
      })
    },
  })
  if (result.ok) {
    toast('success', `Fast-forwarded ${tag.name}`, `Moved to ${targetLabel ?? shortSha(to)}.`)
  }
  return result.ok
}

/**
 * Turn a lightweight tag into an annotated one at the same commit, by recreating it with a message.
 * A copy already pushed stays lightweight on the server until it is replaced there too.
 */
export async function annotateTag(store: StoreApi<RepoState>, tag: Tag): Promise<void> {
  const message = await prompt<string>({
    title: `Annotate tag "${tag.name}"`,
    description: `The tag stays at ${shortSha(tag.sha)} and gains a message, who tagged it, and when. A copy already pushed keeps the old tag until it is replaced on the server.`,
    fields: [{ name: 'message', type: 'textarea', label: 'Message', rows: 3, autoFocus: true, validate: (value) => (String(value ?? '').trim() ? undefined : 'An annotated tag needs a message.') }],
    submitLabel: 'Annotate tag',
    onSubmit: (values) => String(values.message).trim(),
  })
  if (message === null) return
  await runTracked(store, {
    title: `Annotate tag ${tag.name}`,
    mode: 'refs',
    describe: () => `Point "${tag.name}" back at ${shortSha(tag.sha)} as a lightweight tag.`,
    run: async () => {
      await api.git.createTag(store.getState().path, { name: tag.name, sha: tag.sha, message, force: true })
    },
  })
}
