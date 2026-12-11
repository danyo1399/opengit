/** Fetching, pulling, pushing, and managing remotes. */
import type { Remote, Worktree } from '@opengit/core'
import type { GitApi } from '@shared/api'
import { createElement } from 'react'
import type { StoreApi } from 'zustand'
import { githubSlug } from '@shared/github'
import { repoPage } from '@shared/remotePages'
import { RepositoryPicker } from '@renderer/components/github/RepositoryPicker'
import { ApiError, api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { proposalsChanged } from '@renderer/state/graphGitHub'
import { recordRepoFetched } from '@renderer/state/repoLifecycle'
import { reportError, reportStashConflicts, runOperation, runTracked } from '@renderer/state/run'
import type { RepoState } from '@renderer/state/repoStore'
import { notifyDone, toast } from '@renderer/state/uiStore'
import { refreshCheckouts } from '@renderer/state/worktreeWip'
import { shortSha } from '@renderer/util/format'
import { log, plainError } from '@renderer/util/log'
import { samePath } from '@renderer/util/paths'
import { confirm } from '@renderer/ui/confirm'
import { prompt } from '@renderer/ui/prompt'
import { currentBranch } from './branch'
import { openWorktree } from './worktrees'

/** The remote to use when none is named: the default one, or the only one. */
export function defaultRemote(store: StoreApi<RepoState>): string | undefined {
  const remotes = store.getState().remotes
  return remotes.find((remote) => remote.isDefault)?.name ?? remotes[0]?.name
}

/** The repository web page URL for a remote, or null when the remote has none. */
export function remoteWebUrl(remote: Pick<Remote, 'fetchUrl' | 'pushUrl'>): string | null {
  return repoPage(remote.fetchUrl ?? '') ?? repoPage(remote.pushUrl ?? '')
}

/** Open a remote's repository page in the default web browser. */
export async function openRemoteInBrowser(remote: Pick<Remote, 'name' | 'fetchUrl' | 'pushUrl'>): Promise<boolean> {
  const url = remoteWebUrl(remote)
  if (!url) {
    toast('info', 'Cannot open in browser', `Remote "${remote.name}" has no web address.`)
    return false
  }
  try {
    await api.app.openExternal(url)
    return true
  } catch (error) {
    toast('error', 'Could not open in browser', errorMessage(error))
    return false
  }
}

type PushRequest = NonNullable<Parameters<GitApi['push']>[1]>

const AUTO_FETCH_TIMEOUT_MS = 120_000

/** Fetch from a remote, or from every remote. Undo restores the remote-tracking refs. */
export async function fetch(store: StoreApi<RepoState>, options: { remote?: string; prune?: boolean; automatic?: boolean } = {}): Promise<boolean> {
  const state = store.getState()
  if (options.automatic) {
    try {
      await api.git.fetch(state.path, {
        remote: options.remote,
        prune: options.prune ?? useApp.getState().settings.pruneOnFetch,
        automatic: true,
        timeoutMs: AUTO_FETCH_TIMEOUT_MS,
      })
      await store.getState().refresh('refs')
      await refreshRelated(store)
      return true
    } catch (error) {
      log.warn('auto-fetch', 'Automatic fetch failed', { repoPath: state.path, error: plainError(error) })
      return false
    }
  }

  const result = await runTracked(store, {
    title: options.remote ? `Fetch ${options.remote}` : 'Fetch',
    mode: 'refs',
    describe: () => 'Move the remote-tracking refs back to where they were.',
    run: () =>
      api.git.fetch(store.getState().path, {
        remote: options.remote,
        prune: options.prune ?? useApp.getState().settings.pruneOnFetch,
      }),
  })
  if (result.ok) {
    recordRepoFetched(store.getState().info?.commonDir ?? store.getState().path)
    const remotes = store.getState().remotes
    const message = options.remote
      ? `Fetched ${options.remote}`
      : remotes.length === 0
        ? 'Repository updated'
        : remotes.length === 1
          ? `Fetched ${remotes[0].name}`
          : 'Fetched all remotes'
    notifyDone(message, undefined, { system: true })
  }
  return result.ok
}

const inFlightSyncs = new Set<string>()

/** Refresh sibling open worktree stores, pull request caches, and checkout summaries for `store`. */
async function refreshRelated(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const commonDir = state.info?.commonDir
  const siblings = commonDir
    ? Object.values(useApp.getState().repoStores).filter((other) => {
        if (other === store) return false
        const otherCommon = other.getState().info?.commonDir
        return Boolean(otherCommon && samePath(otherCommon, commonDir))
      })
    : []
  proposalsChanged(state.path)
  refreshCheckouts(state.path)
  await Promise.all(siblings.map((other) => other.getState().refresh('refs')))
}

/** Fetch all remotes (when configured) and refresh the repository state. */
export async function syncRepository(store: StoreApi<RepoState>): Promise<boolean> {
  const path = store.getState().path
  if (inFlightSyncs.has(path)) return false
  inFlightSyncs.add(path)
  try {
    if (store.getState().remotes.length === 0) {
      await store.getState().refresh('refs')
      if (store.getState().remotes.length === 0) {
        await refreshRelated(store)
        toast('info', 'Repository updated', 'No remotes configured.')
        return true
      }
    }
    const ok = await fetch(store)
    if (!ok) await store.getState().refresh('refs')
    await refreshRelated(store)
    return ok
  } finally {
    inFlightSyncs.delete(path)
  }
}

/**
 * Pull into the current branch: the remote branch the caller named, or otherwise its upstream
 * (asking which branch to use when there is none).
 */
export async function pull(store: StoreApi<RepoState>, options: { rebase?: boolean; remoteBranch?: string } = {}): Promise<boolean> {
  const state = store.getState()
  const branch = currentBranch(store)
  if (!branch) {
    toast('error', 'Cannot pull', 'HEAD is detached. Check out a branch to pull into.')
    return false
  }
  if (state.remotes.length === 0) {
    toast('error', 'No remotes', 'Add a remote before pulling.')
    return false
  }

  const local = state.branches.find((item) => item.isLocal && item.name === branch)
  // A remote branch the caller named is pulled as it is; otherwise the branch's upstream is.
  const named = options.remoteBranch ? state.branches.find((item) => item.isRemote && item.name === options.remoteBranch) : undefined
  let upstream = named?.name ?? local?.upstream
  if (!upstream) {
    const remoteBranches = state.branches.filter((item) => item.isRemote)
    if (remoteBranches.length === 0) {
      toast('error', 'No remote branches', 'Fetch a remote before pulling.')
      return false
    }
    const defaultUpstream = remoteBranches.find((item) => item.shortName === branch)?.name ?? remoteBranches[0]?.name
    const choice = await prompt<{ upstream: string; remember: boolean }>({
      title: `Pull into "${branch}"`,
      description: 'This branch has no upstream. Choose the remote branch to pull from.',
      fields: [
        { name: 'upstream', type: 'select', label: 'Remote branch', value: defaultUpstream, options: remoteBranches.map((item) => ({ value: item.name, label: item.name })), filterable: true, filterPlaceholder: 'Filter branches…' },
        { name: 'remember', type: 'checkbox', label: 'Remember it as the upstream of this branch', value: true },
      ],
      submitLabel: 'Pull',
      onSubmit: (values) => ({ upstream: String(values.upstream), remember: Boolean(values.remember) }),
    })
    if (!choice) return false
    upstream = choice.upstream
    if (choice.remember) await api.git.setUpstream(state.path, branch, upstream)
  }

  const slash = upstream.indexOf('/')
  const remote = upstream.slice(0, slash)
  const remoteBranch = upstream.slice(slash + 1)
  const rebase = options.rebase ?? useApp.getState().settings.defaultPull === 'rebase'
  const dirty = state.status ? !state.status.clean : false

  const result = await runTracked(store, {
    title: `Pull ${upstream}`,
    mode: 'merge',
    describe: (snapshot) => `Move ${branch} back to ${shortSha(snapshot.head.type === 'unborn' ? '' : snapshot.head.sha)} and restore the remote-tracking refs.`,
    run: async () => {
      const outcome = await api.git.pull(state.path, { remote, branch: remoteBranch, rebase, autostash: dirty })
      if (reportStashConflicts(outcome, 'pull')) return outcome
      if (outcome.status === 'conflicts') {
        toast('warning', `The ${rebase ? 'rebase' : 'merge'} has conflicts`, 'Resolve the conflicted files, then continue.')
      }
      return outcome
    },
  })
  if (result.ok) {
    recordRepoFetched(store.getState().info?.commonDir ?? store.getState().path)
    if (!result.result.stashConflicts) {
      if (result.result.detail === 'already-up-to-date') toast('info', 'Already up to date', `${branch} already has everything on ${upstream}.`)
      else if (result.result.status === 'clean') notifyDone(`Pulled ${upstream}`, `${branch} is up to date with it.`, { system: true })
    }
  }
  return result.ok
}

/** Pull into a branch checked out in another worktree, opening that worktree if conflicts need resolving. */
export async function pullWorktreeBranch(store: StoreApi<RepoState>, branchName: string, worktree: Worktree): Promise<boolean> {
  const state = store.getState()
  if (state.remotes.length === 0) {
    toast('error', 'No remotes', 'Add a remote before pulling.')
    return false
  }
  const local = state.branches.find((item) => item.isLocal && item.name === branchName)
  let upstream = local?.upstream
  if (!upstream) {
    const remoteBranches = state.branches.filter((item) => item.isRemote)
    if (remoteBranches.length === 0) {
      toast('error', 'No remote branches', 'Fetch a remote before pulling.')
      return false
    }
    const defaultUpstream = remoteBranches.find((item) => item.shortName === branchName)?.name ?? remoteBranches[0]?.name
    const choice = await prompt<{ upstream: string; remember: boolean }>({
      title: `Pull into "${branchName}"`,
      description: 'This branch has no upstream. Choose the remote branch to pull from.',
      fields: [
        { name: 'upstream', type: 'select', label: 'Remote branch', value: defaultUpstream, options: remoteBranches.map((item) => ({ value: item.name, label: item.name })), filterable: true, filterPlaceholder: 'Filter branches…' },
        { name: 'remember', type: 'checkbox', label: 'Remember it as the upstream of this branch', value: true },
      ],
      submitLabel: 'Pull',
      onSubmit: (values) => ({ upstream: String(values.upstream), remember: Boolean(values.remember) }),
    })
    if (!choice) return false
    upstream = choice.upstream
    if (choice.remember) await api.git.setUpstream(worktree.path, branchName, upstream)
  }

  const slash = upstream.indexOf('/')
  const remote = upstream.slice(0, slash)
  const remoteBranch = upstream.slice(slash + 1)
  const rebase = useApp.getState().settings.defaultPull === 'rebase'
  const dirty = await api.git.status(worktree.path).then((status) => !status.clean).catch(() => false)

  let outcome: Awaited<ReturnType<typeof api.git.pull>> | null = null
  const ok = await runOperation(store, `Pull ${upstream}`, async () => {
    outcome = await api.git.pull(worktree.path, { remote, branch: remoteBranch, rebase, autostash: dirty })
  })
  const otherStore = Object.entries(useApp.getState().repoStores).find(([openPath]) => samePath(openPath, worktree.path))?.[1]
  if (otherStore && otherStore !== store) await otherStore.getState().refresh('refs')
  if (!ok || !outcome) return false

  const result: Awaited<ReturnType<typeof api.git.pull>> = outcome
  if (reportStashConflicts(result, 'pull')) {
    openWorktree(worktree)
    return true
  }
  if (result.status === 'conflicts') {
    toast('warning', `The ${rebase ? 'rebase' : 'merge'} has conflicts`, 'Resolve the conflicted files in the worktree, then continue.')
    openWorktree(worktree)
  } else if (result.detail === 'already-up-to-date') {
    toast('info', 'Already up to date', `${branchName} already has everything on ${upstream}.`)
  } else if (result.status === 'clean') {
    notifyDone(`Pulled ${upstream}`, `${branchName} is up to date with it.`, { system: true })
  }
  return true
}

/** Confirm before force pushing when the user preference asks for it. */
async function confirmForcePush(branch: string): Promise<boolean> {
  return (
    !useApp.getState().settings.confirmForcePush ||
    confirm({
      title: `Force push "${branch}"?`,
      description: 'The remote branch is made to match your local branch. Commits on the remote that you do not have are discarded for everyone working on it.',
      confirmLabel: 'Force push',
      danger: true,
    })
  )
}

/** Run a push request, offering a force push if the remote rejects it. */
async function executePush(store: StoreApi<RepoState>, branch: string, request: PushRequest, title: string): Promise<boolean> {
  const state = store.getState()
  const local = state.branches.find((item) => item.isLocal && item.name === branch)
  try {
    await api.git.push(state.path, request)
    await store.getState().refresh('refs')
    notifyDone(
      request.tags ? 'Pushed tags' : request.forceWithLease ? `Force pushed ${branch}` : `Pushed ${branch}`,
      pushedTo(store, branch, request.remote),
      { system: true },
    )
    return true
  } catch (error) {
    if (!(error instanceof ApiError && error.kind === 'PushRejectedError')) {
      reportError(error, title)
      return false
    }
  }

  // The remote moved on. Fetch, so the branch shows what it would overwrite and a force push's
  // safety check (which compares against the last fetched state) judges the real remote.
  const remote = request.remote ?? local?.upstreamRemote ?? local?.upstream?.split('/')[0] ?? defaultRemote(store)
  if (remote) await fetch(store, { remote, automatic: true })

  const confirmed =
    !useApp.getState().settings.confirmForcePush ||
    (await confirm({
      title: 'Push rejected',
      description: 'The remote branch has commits that this branch does not have. Force pushing makes the remote match your local branch, which discards those commits for everyone working on it.',
      confirmLabel: 'Force push',
      danger: true,
    }))
  if (!confirmed) return false
  const forced = await runOperation(store, 'Force push', () => api.git.push(state.path, { ...request, forceWithLease: true }))
  if (forced) notifyDone(`Force pushed ${branch}`, pushedTo(store, branch, request.remote), { system: true })
  return forced
}

/** Push the current branch. A rejected push offers a force push. */
export async function push(store: StoreApi<RepoState>, options: { forceWithLease?: boolean; tags?: boolean } = {}): Promise<boolean> {
  const state = store.getState()
  const branch = currentBranch(store)
  if (!branch) {
    toast('error', 'Cannot push', 'HEAD is detached. Check out a branch to push.')
    return false
  }
  if (state.remotes.length === 0) {
    toast('error', 'No remotes', 'Add a remote before pushing.')
    return false
  }

  let request: PushRequest = { ...options }
  const local = state.branches.find((item) => item.isLocal && item.name === branch)
  if (!local?.upstream) {
    const choice = await prompt<{ remote: string; setUpstream: boolean }>({
      title: `Push "${branch}"`,
      description: 'This branch has no upstream yet. Choose where to push it.',
      fields: [
        { name: 'remote', type: 'select', label: 'Remote', value: defaultRemote(store), options: state.remotes.map((remote) => ({ value: remote.name, label: remote.name })) },
        { name: 'setUpstream', type: 'checkbox', label: 'Set the upstream so "Pull" and "Push" work from now on', value: true },
      ],
      submitLabel: 'Push',
      onSubmit: (values) => ({ remote: String(values.remote), setUpstream: Boolean(values.setUpstream) }),
    })
    if (!choice) return false
    request = { ...request, remote: choice.remote, branch, setUpstream: choice.setUpstream }
  }

  return executePush(store, branch, request, options.forceWithLease ? 'Force push' : 'Push')
}

/** Confirm and force-push the current branch with `--force-with-lease`. */
export async function forcePush(store: StoreApi<RepoState>): Promise<boolean> {
  const state = store.getState()
  const branch = currentBranch(store)
  if (!branch) {
    toast('error', 'Cannot push', 'HEAD is detached. Check out a branch to push.')
    return false
  }
  if (state.remotes.length === 0) {
    toast('error', 'No remotes', 'Add a remote before pushing.')
    return false
  }
  if (!(await confirmForcePush(branch))) return false
  return push(store, { forceWithLease: true })
}

/** Where a push of `branch` went, for its notification: its upstream, or the remote it was pushed to. */
function pushedTo(store: StoreApi<RepoState>, branch: string, remote?: string): string | undefined {
  const upstream = store.getState().branches.find((item) => item.isLocal && item.name === branch)?.upstream
  return upstream ? `To ${upstream}.` : remote ? `To ${remote}.` : undefined
}

/** Push a local branch to a remote by name, e.g. from the branch's menu. A rejected push offers a force push. */
export async function pushBranch(store: StoreApi<RepoState>, branch: string, options: { forceWithLease?: boolean } = {}): Promise<boolean> {
  const state = store.getState()
  const local = state.branches.find((item) => item.isLocal && item.name === branch)
  const remote = local?.upstream ? undefined : defaultRemote(store)
  if (!local?.upstream && !remote) {
    toast('error', 'No remotes', 'Add a remote before pushing.')
    return false
  }
  const request: PushRequest = { ...options, ...(remote ? { remote, branch, setUpstream: true } : { branch }) }
  return executePush(store, branch, request, options.forceWithLease ? `Force push ${branch}` : `Push ${branch}`)
}

/** Confirm and force-push a local branch by name with `--force-with-lease`. */
export async function forcePushBranch(store: StoreApi<RepoState>, branch: string): Promise<boolean> {
  const state = store.getState()
  const local = state.branches.find((item) => item.isLocal && item.name === branch)
  const remote = local?.upstream ? undefined : defaultRemote(store)
  if (!local?.upstream && !remote) {
    toast('error', 'No remotes', 'Add a remote before pushing.')
    return false
  }
  if (!(await confirmForcePush(branch))) return false
  return pushBranch(store, branch, { forceWithLease: true })
}

/**
 * Add a remote and fetch it, so its branches show up. On GitHub it can be
 * picked from the forks of the repository, or from the user's own repositories;
 * a fork is named after its owner, as a remote of someone's fork usually is.
 */
export async function addRemote(store: StoreApi<RepoState>): Promise<void> {
  const path = store.getState().path
  const taken = store.getState().remotes.map((remote) => remote.name)
  const onGitHub = store.getState().remotes.some((remote) => githubSlug(remote.fetchUrl ?? '') !== null)
  let lastOwner = ''
  await prompt({
    title: 'Add a remote',
    width: 'lg',
    body: (form) =>
      createElement(RepositoryPicker, {
        url: String(form.values.url ?? ''),
        forksOf: onGitHub ? path : undefined,
        signInHint: 'Sign in to GitHub to choose from forks and your repositories, or enter a URL below.',
        onPick: (url, repo) => {
          form.setValue('url', url)
          const name = String(form.values.name ?? '').trim()
          // A name the user typed is kept; the one offered, or one already taken, becomes the owner's.
          if (!name || name === 'origin' || taken.includes(name) || name === lastOwner) form.setValue('name', repo.owner)
          lastOwner = repo.owner
        },
        onSubmit: form.submit,
      }),
    fields: [
      { name: 'name', type: 'text', label: 'Name', value: taken.includes('origin') ? '' : 'origin', autoFocus: !onGitHub, validate: (value) => (!value.trim() ? 'Enter a name.' : taken.includes(value.trim()) ? 'A remote with this name already exists.' : undefined) },
      {
        name: 'url',
        type: 'text',
        label: 'URL',
        mono: true,
        placeholder: 'https://github.com/user/repo.git or git@github.com:user/repo.git',
        validate: (value) => (!value.trim() ? 'Enter the remote URL.' : undefined),
      },
    ],
    submitLabel: 'Add remote',
    onSubmit: async (values) => {
      const name = String(values.name).trim()
      await runOperation(store, 'Add remote', async () => {
        await api.git.addRemote(path, name, String(values.url).trim())
        await api.git.fetch(path, { remote: name })
      })
    },
  })
}

export async function editRemote(store: StoreApi<RepoState>, remote: string): Promise<void> {
  const path = store.getState().path
  const current = store.getState().remotes.find((item) => item.name === remote)
  await prompt({
    title: `Edit remote "${remote}"`,
    fields: [
      { name: 'fetch', type: 'text', label: 'Fetch URL', value: current?.fetchUrl ?? '', selectOnFocus: true, validate: (value) => (!value.trim() ? 'Enter the fetch URL.' : undefined) },
      { name: 'push', type: 'text', label: 'Push URL', value: current?.pushUrl ?? '', hint: 'Leave empty to use the fetch URL for pushing.' },
    ],
    submitLabel: 'Save',
    onSubmit: async (values) => {
      const fetch = String(values.fetch).trim()
      const push = String(values.push).trim()
      await runOperation(store, 'Edit remote', async () => {
        if (fetch !== current?.fetchUrl) await api.git.setRemoteUrl(path, remote, fetch)
        if (push && push !== current?.pushUrl) await api.git.setRemoteUrl(path, remote, push, 'push')
      })
    },
  })
}

export async function removeRemote(store: StoreApi<RepoState>, remote: string): Promise<void> {
  const confirmed = await confirm({
    title: `Remove remote "${remote}"?`,
    description: 'Its remote-tracking branches disappear from this repository. Nothing changes on the server.',
    confirmLabel: 'Remove remote',
    danger: true,
  })
  if (!confirmed) return
  await runTracked(store, {
    title: `Remove remote ${remote}`,
    mode: 'refs',
    describe: () => 'Restore the remote-tracking refs.',
    run: () => api.git.removeRemote(store.getState().path, remote),
  })
}

/** Fetch a remote branch and integrate it into the current one; the user chooses between merging and rebasing. */
export async function pullBranch(store: StoreApi<RepoState>, remoteBranch: string): Promise<void> {
  const current = currentBranch(store)
  if (!current) {
    toast('error', 'Cannot pull', 'HEAD is detached. Check out a branch to pull into.')
    return
  }
  const choice = await prompt<'merge' | 'rebase'>({
    title: `Pull "${remoteBranch}" into "${current}"`,
    description: `"${remoteBranch}" is fetched from its remote, then integrated into "${current}".`,
    choices: [
      { value: 'merge', label: 'Pull (merge)', primary: true },
      { value: 'rebase', label: 'Pull (rebase)' },
    ],
  })
  if (!choice) return
  await pull(store, { rebase: choice === 'rebase', remoteBranch })
}
