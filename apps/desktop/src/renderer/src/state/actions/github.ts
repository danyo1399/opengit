/**
 * Working with the proposed changes of a repository on the service it is hosted on, GitHub,
 * GitLab or Azure DevOps, and with its issues: check-out, creation, and a branch for an issue.
 */
import { createElement } from 'react'
import { gitflowKindOf, type Remote } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { defaultBranchName } from '@shared/defaultBranch'
import { branchForIssue, githubSlug } from '@shared/github'
import { isAiConfigured } from '@shared/settings'
import { PullRequestDraftLoader } from '@renderer/components/github/PullRequestDraftLoader'
import { forgeOf, type Proposals, isGitHub } from '@renderer/state/forge'
import { proposalsChanged } from '@renderer/state/graphGitHub'
import { issuesChanged, issueScopeKey } from '@renderer/state/issueSync'
import type { Issue, PullRequest } from '@shared/types'
import { api } from '@renderer/api/client'
import { headRef, restoreSnapshot, runOperation, runTracked, snapshotRefs } from '@renderer/state/run'
import { confirm } from '@renderer/ui/confirm'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { prompt } from '@renderer/ui/prompt'
import { checkout, createBranch, currentBranch } from './branch'
import { push, pushBranch } from './remote'
import { useApp } from '@renderer/state/appStore'
import { repositoryName } from '@renderer/util/paths'
import { openExternalUrl } from '@renderer/util/externalLinks'
import { listOf } from '@renderer/util/pullRequests'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { cloneUrlOf, savedCloneProtocol, type CloneProtocol } from '@renderer/util/repositories'
import type { GitHubOwner, GitHubRepository } from '@shared/types'

/** Open a page of the repository on GitHub in the browser. */
export function openOnGitHub(url: string): void {
  void openExternalUrl(url, 'Could not open on GitHub')
}

/** Open a pull request or merge request: in-app on GitHub, or in the browser on other forges. */
export function openProposal(store: StoreApi<RepoState>, pullRequest: Pick<PullRequest, 'number' | 'url'>, forge?: Proposals | null): void {
  if (forge !== undefined) {
    if (isGitHub(forge)) store.getState().openView({ kind: 'pullRequest', number: pullRequest.number })
    else openOnGitHub(pullRequest.url)
    return
  }
  void forgeOf(store.getState().path).then((resolved) => {
    if (isGitHub(resolved)) store.getState().openView({ kind: 'pullRequest', number: pullRequest.number })
    else openOnGitHub(pullRequest.url)
  })
}

/**
 * Check out the branch a pull request, or a merge request, comes from: as it
 * is on a remote when it is there; otherwise fetched from the ref the service
 * keeps for the change itself, as for one from a fork or one whose branch is
 * since deleted.
 */
export async function checkoutPullRequest(store: StoreApi<RepoState>, pullRequest: PullRequest, service?: Proposals | null): Promise<void> {
  const state = store.getState()
  const one = service?.words.one ?? 'pull request'
  const branchName = pullRequest.head.ref
  const local = state.branches.find((branch) => branch.isLocal && branch.name === branchName)
  const remote = state.branches.find((branch) => branch.isRemote && branch.shortName === branchName)
  if (local) {
    await checkout(store, local.name)
    return
  }
  if (remote) {
    await checkout(store, remote.name, { createLocal: true })
    return
  }
  const ref = service?.proposalRef?.(pullRequest)
  const remoteName = (state.remotes.find((remote) => remote.isDefault) ?? state.remotes[0])?.name
  if (ref && remoteName) {
    const result = await runTracked(store, {
      title: `Fetch ${one} #${pullRequest.number}`,
      mode: 'none',
      describe: () => '',
      run: () => api.git.fetch(state.path, { remote: remoteName, refspec: `refs/${ref}:refs/remotes/${remoteName}/${branchName}` }),
    })
    // A failure is reported by the tracked run; nothing more is said of it.
    if (!result.ok) return
    const fetched = store.getState().branches.find((branch) => branch.isRemote && branch.shortName === branchName)
    if (fetched) {
      await checkout(store, fetched.name, { createLocal: true })
      return
    }
  }
  toast('error', `Cannot check out the ${one}`, `No branch named "${branchName}" was found on the remotes.`)
}

/**
 * Show what a pull request changes: its head against where it leaves the base
 * branch, as on GitHub. Its head is fetched first where it is not here yet, as
 * for one from a fork.
 */
export async function showPullRequestChanges(store: StoreApi<RepoState>, pullRequest: PullRequest): Promise<void> {
  const state = store.getState()
  const remote = (state.remotes.find((item) => item.isDefault) ?? state.remotes[0])?.name
  if (!remote) {
    toast('error', 'Cannot show the changes', 'The repository has no remote to find the pull request on.')
    return
  }
  const base = `${remote}/${pullRequest.base.ref}`
  const head = pullRequest.head.sha
  const commonOf = () => api.git.mergeBase(state.path, base, head).catch(() => null)
  let from = await commonOf()
  if (!from) {
    const fetched = await runTracked(store, {
      title: `Fetch pull request #${pullRequest.number}`,
      mode: 'none',
      describe: () => '',
      run: () => api.git.fetch(state.path, { remote, refspec: `refs/pull/${pullRequest.number}/head` }),
    })
    if (!fetched.ok) return
    from = await commonOf()
  }
  if (!from) {
    toast('error', 'Cannot show the changes', `${base} and the pull request have no commit in common here. Fetch ${remote}, then try again.`)
    return
  }
  state.openView({ kind: 'diff', target: { kind: 'range', from, to: head, title: `#${pullRequest.number} ${pullRequest.title}` } })
}

/**
 * Choose the ordered list of base-branch candidates for creating a pull/merge request.
 * Explicit `into` always comes first; otherwise an explicit repository override wins
 * over Gitflow targets, remote HEAD, and automatic fallbacks.
 */
export function resolvePullRequestBaseBranch({
  state,
  head,
  remoteDefaultBranch,
  override,
  into,
}: {
  state: Pick<RepoState, 'branches' | 'refs' | 'remotes' | 'gitflow' | 'defaultBranchOverride'>
  head: string
  remoteDefaultBranch: string | null
  override: string | null
  into?: string
}): { defaultBranch: string; bases: string[] } {
  const normalizedOverride = override?.trim().replace(/^refs\/heads\//, '') || null
  const overrideExists = Boolean(
    normalizedOverride &&
      normalizedOverride !== head &&
      state.branches.some(
        (branch) =>
          (branch.isLocal && branch.name === normalizedOverride) ||
          (branch.isRemote && branch.shortName === normalizedOverride),
      ),
  )
  const resolvedOverride = overrideExists ? normalizedOverride : null

  const kind = state.gitflow ? gitflowKindOf(state.gitflow, head) : null
  const gitflowTarget = state.gitflow
    ? head === state.gitflow.develop || kind === 'hotfix' || kind === 'release'
      ? state.gitflow.main
      : state.gitflow.develop
    : null
  const fallbackBranch = defaultBranchName({ ...state, defaultBranchOverride: override }, { localOnly: true, exclude: head }) ?? 'main'
  const defaultBranch =
    [resolvedOverride, gitflowTarget, remoteDefaultBranch, state.gitflow?.main, fallbackBranch].find(
      (branch): branch is string => Boolean(branch && branch !== head),
    ) ?? 'main'
  const others = state.branches.filter((branch) => branch.isLocal && branch.name !== head).map((branch) => branch.name)
  const bases = [...new Set([into ?? defaultBranch, ...(into ? [defaultBranch] : []), ...others])].filter((base) => base !== head)
  return { defaultBranch, bases }
}

/**
 * Ask for a title and description, then open a pull request, or a merge
 * request where the repository is on GitLab: from the current branch into the
 * default one, unless `from` and `into` say otherwise, as when one branch is
 * dropped on another in the graph. On GitHub, reviewers, assignees and labels
 * can be given too, and the repository's template is where the description starts.
 */
export async function createPullRequestDialog(store: StoreApi<RepoState>, options: { from?: string; into?: string } = {}): Promise<void> {
  const state = store.getState()
  const head = options.from ?? state.branches.find((branch) => branch.isLocal && branch.isCurrent)?.name
  const remoteName = (state.remotes.find((remote) => remote.isDefault) ?? state.remotes[0])?.name ?? 'origin'
  const forge = await forgeOf(state.path)
  const github = isGitHub(forge)
  const [connection, defaultBranchRaw, override, template] = await Promise.all([
    forge ? forge.connection(state.path).catch(() => null) : Promise.resolve(null),
    api.git.defaultBranch(state.path, remoteName).catch(() => null),
    api.git.defaultBranchOverride(state.path).catch(() => state.defaultBranchOverride),
    github ? api.github.pullRequestTemplate(state.path).catch(() => '') : Promise.resolve(''),
  ])
  if (!head || !forge || !connection?.ready || !connection.slug) {
    toast('error', `${forge?.words.on ?? 'That service'} is not connected for this repository`, connection?.reason ?? 'Check out a local branch first.')
    return
  }
  const { defaultBranch, bases } = resolvePullRequestBaseBranch({
    state,
    head,
    remoteDefaultBranch: defaultBranchRaw,
    override,
    into: options.into,
  })
  const headSha = state.branches.find((branch) => branch.name === head || (branch.isRemote && branch.shortName === head))?.sha
  const suggestion = state.commits.find((commit) => commit.sha === headSha)?.summary ?? ''
  // The repository's template where it has one; else a description drafted against the base asynchronously while the dialog is open.
  const initialBase = bases[0] ?? defaultBranch
  const shouldDraft = !template && isAiConfigured(useApp.getState().settings.ai)

  await prompt({
    title: forge.words.createTitle,
    description: `From ${head} on ${connection.slug}.`,
    width: 'lg',
    body: shouldDraft
      ? (form) =>
          createElement(PullRequestDraftLoader, {
            repoPath: state.path,
            base: String(form.values.base || initialBase),
            head,
            proposalOne: forge.words.one,
            bodyValue: String(form.values.body ?? ''),
            setBody: (value: string) => form.setValue('body', value),
          })
      : undefined,
    fields: [
      // The base chosen from the start: a select shows its first option, but submits nothing until one is its value.
      { name: 'base', type: 'select', label: 'Base branch', value: bases[0], options: bases.map((base) => ({ value: base, label: base })), filterable: true, filterPlaceholder: 'Filter branches…' },
      { name: 'title', type: 'text', label: 'Title', value: suggestion, autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a title.' : undefined) },
      { name: 'body', type: 'textarea', label: 'Description', rows: template ? 10 : 6, value: template },
      ...(github
        ? ([
            { name: 'reviewers', type: 'text', label: 'Reviewers', placeholder: 'octocat, my-org/team', hint: 'GitHub logins or teams, separated by commas.' },
            { name: 'assignees', type: 'text', label: 'Assignees', placeholder: connection.login || 'octocat' },
            { name: 'labels', type: 'text', label: 'Labels', placeholder: 'bug, enhancement' },
          ] as const)
        : []),
      { name: 'draft', type: 'checkbox', label: 'Create as a draft', value: false },
    ],
    submitLabel: forge.words.create,
    onSubmit: async (values) => {
      const pullRequest = await forge.createProposal(state.path, {
        base: String(values.base),
        head,
        title: String(values.title).trim(),
        body: String(values.body),
        draft: Boolean(values.draft),
        ...(github ? { reviewers: listOf(String(values.reviewers ?? '')), assignees: listOf(String(values.assignees ?? '')), labels: listOf(String(values.labels ?? '')) } : {}),
      })
      proposalsChanged(state.path)
      toast('success', forge.words.created(pullRequest.number))
      if (github) store.getState().openView({ kind: 'pullRequest', number: pullRequest.number })
      else openOnGitHub(pullRequest.url)
    },
  })
}

/**
 * Push a local branch, then start a pull request of it: the current branch is pushed as Push
 * pushes it, asking where to when it has no upstream, and any other to its upstream or the
 * default remote. The pull request is from the branch as the remote names it.
 */
export async function pushAndCreatePullRequest(store: StoreApi<RepoState>, branch: string): Promise<void> {
  const pushed = currentBranch(store) === branch ? await push(store) : await pushBranch(store, branch)
  if (!pushed) return
  const state = store.getState()
  const upstream = state.branches.find((item) => item.isLocal && item.name === branch)?.upstream
  const from = state.branches.find((item) => item.isRemote && item.name === upstream)?.shortName ?? branch
  await createPullRequestDialog(store, { from })
}

/** Make a fork of the repository on GitHub, after saying what it comes to. */
export async function forkOnGitHub(store: StoreApi<RepoState>, remote: Remote): Promise<void> {
  const slug = githubSlug(remote.fetchUrl ?? '')
  if (!slug) return
  const confirmed = await confirm({
    title: `Fork ${slug} on GitHub?`,
    description: `A copy of the repository is made under your account on GitHub. Here, the fork becomes "origin", so that pushes go to it, and "${remote.name}" is renamed "upstream".`,
    confirmLabel: 'Fork',
  })
  if (!confirmed) return
  const result = await runTracked(store, {
    title: `Fork ${slug}`,
    // Not something to undo here: the fork stays on GitHub whatever is done to the remotes.
    mode: 'none',
    describe: () => '',
    run: () => api.github.forkRepository(store.getState().path),
  })
  if (result.ok) toast('success', `Forked as ${result.result.url}`, 'Pushes go to the fork now; "upstream" is the repository it came from.')
}

/** Open the center view to create a new issue for the repository. */
export function openCreateIssueView(store: StoreApi<RepoState>): void {
  store.getState().openView({ kind: 'createIssue' })
}

/**
 * Ask for a project, a type, a summary and a description, then make a work item of Jira
 * through its own command-line tool, and show it as it stands.
 */
export async function createWorkItemDialog(store: StoreApi<RepoState>): Promise<void> {
  await prompt({
    title: 'Create a work item',
    description: 'Create a new work item in Jira.',
    width: 'lg',
    fields: [
      { name: 'project', type: 'text', label: 'Project key', autoFocus: true, validate: (value) => (!value.trim() ? 'Enter the key of the project, as TEAM.' : undefined) },
      // Task is a type of every project; the others are of most.
      {
        name: 'type',
        type: 'select',
        label: 'Type',
        value: 'Task',
        options: ['Task', 'Bug', 'Story', 'Spike', 'Sub-task', 'Epic'].map((type) => ({ value: type, label: type })),
      },
      { name: 'title', type: 'text', label: 'Summary', validate: (value) => (!value.trim() ? 'Enter a summary.' : undefined) },
      { name: 'body', type: 'textarea', label: 'Description', rows: 6 },
    ],
    submitLabel: 'Create work item',
    onSubmit: async (values) => {
      const issue = await api.jira.createWorkItem({
        project: String(values.project).trim(),
        type: String(values.type),
        title: String(values.title).trim(),
        body: String(values.body),
      })
      issuesChanged(issueScopeKey('', 'jira'))
      toast('success', `Work item ${issue.key ?? ''} created`)
      store.getState().openView({ kind: 'issue', number: issue.number, key: issue.key, tracker: 'jira' })
    },
  })
}

/** Ask for a board, a name and a description, then make a card of Trello in that board's first list, and show it as it stands. */
export async function createCardDialog(store: StoreApi<RepoState>): Promise<void> {
  await prompt({
    title: 'Create a card',
    description: 'In Trello, in the first list of the board.',
    width: 'lg',
    fields: [
      { name: 'board', type: 'text', label: 'Board', autoFocus: true, validate: (value) => (!value.trim() ? 'Enter the name of the board, as Trello shows it.' : undefined) },
      { name: 'title', type: 'text', label: 'Name', validate: (value) => (!value.trim() ? 'Enter a name.' : undefined) },
      { name: 'body', type: 'textarea', label: 'Description', rows: 6 },
    ],
    submitLabel: 'Create card',
    onSubmit: async (values) => {
      const issue = await api.trello.createCard({ board: String(values.board).trim(), title: String(values.title).trim(), body: String(values.body) })
      issuesChanged(issueScopeKey('', 'trello'))
      toast('success', `Card ${issue.key ?? ''} created`)
      store.getState().openView({ kind: 'issue', number: issue.number, key: issue.id, tracker: 'trello' })
    },
  })
}

/** Make a branch for `issue`, its name offered from the issue's number and title. */
export function createBranchForIssue(store: StoreApi<RepoState>, issue: Issue): Promise<void> {
  return createBranch(store, { name: branchForIssue(issue), checkout: true })
}

/**
 * Create and check out the suggested branch for `issue` without prompting,
 * falling back to the interactive dialog if the generated name is invalid or taken.
 */
export async function createBranchForIssueDirect(store: StoreApi<RepoState>, issue: Issue): Promise<boolean> {
  const name = branchForIssue(issue)
  const state = store.getState()
  const localNames = state.branches.filter((branch) => branch.isLocal).map((branch) => branch.name)
  if (refNameError(name) || refNameTaken(name, localNames)) {
    await createBranchForIssue(store, issue)
    return false
  }
  const previous = state.status?.head
  const snapshot = await snapshotRefs(store)
  const create = async () => {
    await api.git.createBranch(state.path, name, { checkout: true })
    await store.getState().refresh('refs')
  }
  const ok = await runOperation(store, `Create branch ${name}`, create)
  if (ok) {
    store.getState().pushUndo({
      label: `Create branch ${name}`,
      description: previous ? `Check out ${headRef(previous)} again, then delete the branch.` : `Delete the branch "${name}".`,
      undo: async () => {
        if (previous) await api.git.checkout(state.path, { ref: headRef(previous), autostash: true })
        await restoreSnapshot(store, snapshot, 'refs')
      },
      redo: create,
    })
  }
  return ok
}

/**
 * Make a repository on GitHub for this one, under the signed-in user or one of
 * their organisations, add it as a remote, and push the current branch to it.
 */
export async function publishToGitHub(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const hosts = (await api.github.hosts().catch(() => [])).filter((host) => host.login)
  if (hosts.length === 0) {
    toast('error', 'Sign in to GitHub first', 'In Preferences › GitHub, or with "gh auth login" in a terminal.')
    useApp.getState().showPreferences('github')
    return
  }
  const owners: (GitHubOwner & { host: string })[] = (
    await Promise.all(
      hosts.map((host) =>
        api.github
          .listOwners(host.host)
          .then((listed) => listed.map((owner) => ({ ...owner, host: host.host })))
          .catch(() => [{ login: host.login ?? '', kind: 'user' as const, host: host.host }]),
      ),
    )
  ).flat()
  const ownerKey = (owner: { host: string; login: string }) => `${owner.host}/${owner.login}`
  const branch = state.branches.find((item) => item.isLocal && item.isCurrent)?.name
  const taken = state.remotes.map((remote) => remote.name)

  const created = await prompt<{ repo: GitHubRepository; remote: string; protocol: CloneProtocol; push: boolean }>({
    title: 'Publish to GitHub',
    description: 'Make a repository on GitHub for this one, and add it as a remote.',
    fields: [
      {
        name: 'owner',
        type: 'select',
        label: 'Owner',
        value: ownerKey(owners[0]),
        options: owners.map((owner) => ({ value: ownerKey(owner), label: hosts.length > 1 ? `${owner.login} · ${owner.host}` : owner.login })),
      },
      { name: 'name', type: 'text', label: 'Name', value: repositoryName(state.path), autoFocus: true, validate: (value) => (!value.trim() ? 'Enter a name.' : undefined) },
      { name: 'description', type: 'text', label: 'Description', placeholder: 'Optional' },
      {
        name: 'visibility',
        type: 'radio',
        label: 'Visibility',
        value: 'private',
        options: [
          { value: 'private', label: 'Private', description: 'Only you, and those you share it with, can see it.' },
          { value: 'public', label: 'Public', description: 'Anyone on the internet can see it.' },
        ],
      },
      {
        name: 'remote',
        type: 'text',
        label: 'Remote name',
        value: taken.includes('origin') ? 'github' : 'origin',
        validate: (value) => (!value.trim() ? 'Enter a name.' : taken.includes(value.trim()) ? 'A remote with this name already exists.' : undefined),
      },
      { name: 'protocol', type: 'select', label: 'Connect over', value: savedCloneProtocol(), options: [{ value: 'https', label: 'HTTPS' }, { value: 'ssh', label: 'SSH' }] },
      ...(branch ? [{ name: 'push', type: 'checkbox' as const, label: `Push ${branch} to it`, value: true }] : []),
    ],
    submitLabel: 'Publish',
    onSubmit: async (values) => {
      const owner = owners.find((item) => ownerKey(item) === values.owner) ?? owners[0]
      const repo = await api.github.createRepository({
        host: owner.host,
        owner: owner.login,
        name: String(values.name).trim(),
        description: String(values.description).trim(),
        private: values.visibility !== 'public',
      })
      return { repo, remote: String(values.remote).trim(), protocol: values.protocol === 'ssh' ? 'ssh' : 'https', push: Boolean(values.push) }
    },
  })
  if (!created) return
  const url = cloneUrlOf(created.repo, created.protocol)
  const ok = await runOperation(store, 'Publish to GitHub', async () => {
    await api.git.addRemote(state.path, created.remote, url)
    if (created.push && branch) await api.git.push(state.path, { remote: created.remote, branch, setUpstream: true })
  })
  if (ok) toast('success', `Published as ${created.repo.fullName}`, created.push && branch ? `${branch} is pushed to "${created.remote}".` : `Added as the remote "${created.remote}".`)
}
