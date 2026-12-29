import { useEffect, useMemo, useRef, useState } from 'react'
import { BRANCH_PALETTE, colorIndexFor, compileCommitSearch, layoutGraph, type Commit, type Sha } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { ArrowDown, ArrowUp, GitBranch, GitCommitHorizontal, Regex, Search, X } from 'lucide-react'
import { remoteHeadBranch } from '@shared/defaultBranch'
import { CommitGraph, graphHeaderMenuItems } from '@renderer/components/graph/CommitGraph'
import { collectGraphSearchMatches, formatSearchMatchCounter, stepGraphSearchMatch } from '@renderer/components/graph/graphSearch'
import { wipLane } from '@renderer/components/graph/graphDraw'
import type { DragSource, DragTarget, RefBadge, WorktreeWipRow } from '@renderer/components/graph/graphTypes'
import { useWorktreeWip } from '@renderer/state/worktreeWip'
import { useApp } from '@renderer/state/appStore'
import { useBranchColors } from '@renderer/state/branchColors'
import { createBranch, handleDrop, pull, push, shouldShowWipRow, switchToBranch } from '@renderer/state/actions'
import { showAllRefs, toggleAutoMode } from '@renderer/state/actions/refVisibility'
import { activeBranchForAuto, covers, resolveAutoRefs } from '@renderer/state/refVisibility'
import { fetch } from '@renderer/state/actions/remote'
import { hideCommitGraph } from '@renderer/state/actions/graphPane'
import { localBranchMenu, openCommitMenu, remoteBranchMenu, stashMenu, tagMenu } from '@renderer/state/actions/menus'
import { worktreeMenu } from '@renderer/state/actions/fileMenus'
import { cx } from '@renderer/util/cx'
import { samePath } from '@renderer/util/paths'
import { platform } from '@renderer/util/platform'
import { isWorktreeTerminal, rebasingBranch, useRepo, useRepoStore, type RepoState } from '@renderer/state/repoStore'
import { useUi, type MenuItem } from '@renderer/state/uiStore'
import { useAuthorAvatars, useRepoPullRequests } from '@renderer/state/graphGitHub'
import { openProposal } from '@renderer/state/actions/github'
import { EmptyState, shortcutLabel } from '@renderer/ui/Misc'
import { IconButton } from '@renderer/ui/Button'
import { fullDateTime, relativeTime } from '@renderer/util/format'

/** The current time, updated once a minute, so relative dates stay honest. */
export function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

const BADGE_ORDER = { local: 0, head: 1, remote: 2, tag: 3, stash: 4 }

/** Commands for the repository, offered when the empty part of the graph is right-clicked. */
function graphBackgroundMenu(store: StoreApi<RepoState>): MenuItem[] {
  return [
    { label: 'Fetch', onSelect: () => void fetch(store) },
    { label: 'Pull', onSelect: () => void pull(store) },
    { label: 'Push', onSelect: () => void push(store) },
    { type: 'separator' },
    { label: 'Create branch…', onSelect: () => void createBranch(store) },
    { label: 'Search file contents…', onSelect: () => store.getState().openView({ kind: 'search', text: '', regex: false, caseSensitive: false, wholeWord: false }) },
    ...(store.getState().refVisibility.auto || store.getState().refVisibility.hidden.length > 0 || store.getState().refVisibility.solo.length > 0
      ? [{ label: 'Show all refs in the graph', onSelect: () => showAllRefs(store) }]
      : []),
    { type: 'separator' },
    { label: 'Hide commit graph', shortcut: shortcutLabel('Mod+Alt+G', platform()), onSelect: () => hideCommitGraph(store) },
    { label: 'Commit graph preferences…', onSelect: () => useApp.getState().showPreferences('graph') },
  ]
}

/** Column options offered when right-clicking the commit graph's header bar. */
function graphHeaderMenu(resetRefsWidth: () => void): MenuItem[] {
  return graphHeaderMenuItems(useApp.getState().settings.graph, {
    onChange: (patch) => void useApp.getState().updateSettings({ graph: patch }),
    resetRefsWidth,
    onPreferences: () => useApp.getState().showPreferences('graph'),
  })
}

/** The commit graph with its search box. */
export function GraphView() {
  const store = useRepoStore()
  const graphSettings = useApp((state) => state.settings.graph)
  const commits = useRepo((state) => state.commits)
  const graphResults = useRepo((state) => state.graphResults)
  const graphSearching = useRepo((state) => state.graphSearching)
  const graphFilter = useRepo((state) => state.graphFilter)
  const graphFilterRegex = useRepo((state) => state.graphFilterRegex)
  const graphFilterError = useRepo((state) => state.graphFilterError)
  const commitsExhausted = useRepo((state) => state.commitsExhausted)
  const loadingCommits = useRepo((state) => state.loadingCommits)
  const selected = useRepo((state) => state.selected)
  const revealRequest = useRepo((state) => state.revealRequest)
  const branches = useRepo((state) => state.branches)
  const tags = useRepo((state) => state.tags)
  const stashes = useRepo((state) => state.stashes)
  const worktrees = useRepo((state) => state.worktrees)
  const status = useRepo((state) => state.status)
  const operation = useRepo((state) => state.operation)
  const refs = useRepo((state) => state.refs)
  const rebasing = useRepo(rebasingBranch)
  const setGraphFilter = useRepo((state) => state.setGraphFilter)
  const setGraphFilterRegex = useRepo((state) => state.setGraphFilterRegex)
  const visibility = useRepo((state) => state.refVisibility)
  const branchBase = useRepo((state) => state.branchBase)
  const pinnedRefs = useRepo((state) => state.pinnedRefs)
  const path = useRepo((state) => state.path)
  // Which branches have an open or recently merged pull request, asked for again as the current commit changes.
  const { byBranch: pullRequests } = useRepoPullRequests()
  const colorOf = useBranchColors()
  const graphSearchRequest = useUi((state) => state.graphSearchRequest)
  const clearGraphSearchRequest = useUi((state) => state.clearGraphSearchRequest)
  const terminalIsMaximized = useRepo(
    (state) =>
      state.terminalOpen &&
      state.terminalMaximized &&
      state.terminals.some((tab) => isWorktreeTerminal(tab, state.path, state.worktrees)),
  )
  const searchBox = useRef<HTMLInputElement | null>(null)
  const now = useNow()

  const colorByLane = graphSettings.colorByLane

  // Branch heads whose colour should carry down when colouring by branch name, and which mark
  // follower heads when colouring by lane.
  const preferred = useMemo(() => {
    const colors: Record<string, number> = {}
    for (const branch of branches) {
      if (!branch.isLocal && !graphSettings.showRemoteBranches) continue
      // A remote branch takes the colour of the branch of the same name.
      const name = branch.isLocal ? branch.name : branch.shortName
      colors[branch.sha] ??= colorOf({ name, shortName: branch.shortName, isRemote: false })
    }
    if (status?.head.type === 'detached') {
      colors[status.head.sha] ??= 0
    }
    return colors
  }, [branches, colorOf, graphSettings.showRemoteBranches, status])

  const headSha = status && status.head.type !== 'unborn' ? status.head.sha : null
  const headName = status && (status.head.type === 'branch' || status.head.type === 'unborn') ? status.head.name : ''
  const showWip = shouldShowWipRow(status, operation)
  const wipHead = showWip && headSha ? headSha : undefined

  const stashBySha = useMemo(() => new Map(stashes.map((stash) => [stash.sha, stash])), [stashes])

  // A stash entry is drawn as a single node on its base commit; the internal commits that hold
  // its saved index and untracked files are hidden.
  const { shown, topology, hiddenShas } = useMemo(() => {
    const hidden = new Set<Sha>()
    for (const commit of commits) {
      if (stashBySha.has(commit.sha)) {
        if (!graphSettings.showStashes) hidden.add(commit.sha)
        for (const parent of commit.parents.slice(1)) hidden.add(parent)
      }
    }
    const visible = commits.filter((commit) => !hidden.has(commit.sha))
    return {
      shown: visible,
      topology: visible.map((commit) =>
        stashBySha.has(commit.sha) ? { sha: commit.sha, parents: commit.parents.slice(0, 1), stash: true } : commit,
      ),
      hiddenShas: hidden,
    }
  }, [commits, stashBySha, graphSettings.showStashes])

  const pinnedTips = useMemo(() => {
    if (pinnedRefs.length === 0) return []
    const refSha = new Map<string, Sha>()
    for (const branch of branches) {
      refSha.set(branch.isLocal ? `refs/heads/${branch.name}` : `refs/remotes/${branch.name}`, branch.sha)
    }
    return pinnedRefs.map((name) => refSha.get(name)).filter((sha): sha is Sha => sha !== undefined)
  }, [pinnedRefs, branches])

  const layout = useMemo(() => layoutGraph(topology, preferred, pinnedTips, { colorByLane, wipHead }), [topology, preferred, pinnedTips, colorByLane, wipHead])
  const rowBySha = useMemo(() => new Map(layout.rows.map((row) => [row.sha, row])), [layout])

  const autoRefs = useMemo(() => {
    if (!visibility.auto) return null
    const activeBranch = activeBranchForAuto(status?.head ?? null, rebasing)
    const baseRef = branchBase && branchBase.branch === activeBranch ? branchBase.ref : null
    return resolveAutoRefs({ head: status?.head ?? null, rebasing, branches, refs, baseRef, pinnedRefs })
  }, [visibility.auto, status, rebasing, branches, refs, branchBase, pinnedRefs])

  const refsBySha = useMemo(() => {
    const map = new Map<Sha, RefBadge[]>()
    const add = (sha: Sha, badge: RefBadge) => map.set(sha, [...(map.get(sha) ?? []), badge])
    const head = status?.head
    // A ref the graph leaves out has no label either; in Auto mode only the active, upstream and base refs have labels, and while something is soloed only what is soloed has.
    const autoSet = autoRefs ? new Set(autoRefs.refNames) : null
    const soloing = visibility.solo.length > 0
    const shown = (name: string) => (autoSet ? autoSet.has(name) : soloing ? covers(visibility.solo, name) : !covers(visibility.hidden, name))
    const pinnedSet = new Set(pinnedRefs)
    const laneColorFor = (sha: Sha, fallback: number): number => {
      if (!colorByLane) return fallback
      const row = rowBySha.get(sha)
      return row ? row.lane % BRANCH_PALETTE.length : fallback
    }
    const tipFor = (sha: Sha): boolean | undefined => {
      if (!colorByLane) return undefined
      const row = rowBySha.get(sha)
      return row ? row.tip : undefined
    }
    // Local branches checked out in a linked worktree carry its icon on their label.
    const worktreeByBranch = new Map(worktrees.filter((worktree) => !worktree.isMain && worktree.branch).map((worktree) => [worktree.branch!, worktree.name]))
    // A local branch and a remote copy of it at the same commit share one label.
    const localLabels = new Map<string, RefBadge>()
    for (const branch of branches) {
      const opened = pullRequests.get(branch.isLocal ? branch.name : branch.shortName)
      const pullRequest = opened
        ? {
            number: opened.number,
            title: opened.title,
            state: opened.state,
            draft: opened.draft,
            checks: opened.checks,
            reviewDecision: opened.reviewDecision,
            mergeable: opened.mergeable,
            isReviewer: opened.isReviewer,
          }
        : undefined
      if (branch.isLocal && shown(`refs/heads/${branch.name}`)) {
        const badge: RefBadge = {
          name: branch.name,
          color: laneColorFor(branch.sha, colorOf(branch)),
          kind: 'local',
          tip: tipFor(branch.sha),
          current: branch.isCurrent || branch.name === rebasing,
          pinned: pinnedSet.has(`refs/heads/${branch.name}`),
          worktree: worktreeByBranch.get(branch.name),
          pullRequest,
        }
        // Off its upstream, the label says by how much, so that it and the upstream's own label read as one branch.
        if (branch.upstream && (branch.ahead > 0 || branch.behind > 0)) badge.tracking = { upstream: branch.upstream, ahead: branch.ahead, behind: branch.behind }
        localLabels.set(`${branch.sha} ${branch.name}`, badge)
        add(branch.sha, badge)
      }
    }
    if (graphSettings.showRemoteBranches) {
      for (const branch of branches) {
        if (branch.isLocal || !shown(`refs/remotes/${branch.name}`)) continue
        const remotePinned = pinnedSet.has(`refs/remotes/${branch.name}`)
        const local = localLabels.get(`${branch.sha} ${branch.shortName}`)
        if (local) {
          local.remotes = [...(local.remotes ?? []), branch.name]
          if (remotePinned) local.pinned = true
          continue
        }
        const opened = pullRequests.get(branch.shortName)
        const pullRequest = opened
          ? {
              number: opened.number,
              title: opened.title,
              state: opened.state,
              draft: opened.draft,
              checks: opened.checks,
              reviewDecision: opened.reviewDecision,
              mergeable: opened.mergeable,
              isReviewer: opened.isReviewer,
            }
          : undefined
        add(branch.sha, { name: branch.name, color: laneColorFor(branch.sha, colorOf(branch)), kind: 'remote', tip: tipFor(branch.sha), pinned: remotePinned, pullRequest })
      }
    }
    if (graphSettings.showTags) for (const tag of tags) if (shown(`refs/tags/${tag.name}`)) add(tag.sha, { name: tag.name, color: laneColorFor(tag.sha, colorIndexFor(tag.name)), kind: 'tag', tip: tipFor(tag.sha) })
    if (head?.type === 'detached') add(head.sha, { name: 'HEAD', color: laneColorFor(head.sha, 0), kind: 'head', tip: tipFor(head.sha) })
    // A remote's HEAD points at its default branch. It is a ref rather than a branch, so it comes from the ref list,
    // and takes the lane colour or the colour of the branch it points at.
    if (graphSettings.showHeadRefs && graphSettings.showRemoteBranches && !autoSet && !soloing) {
      for (const ref of refs) {
        const target = remoteHeadBranch(ref, branches)
        if (!target && (ref.type !== 'remote' || ref.remoteBranch !== 'HEAD')) continue
        add(ref.sha, { name: ref.shortName, color: laneColorFor(ref.sha, colorOf({ name: ref.shortName, shortName: target?.shortName ?? 'HEAD', isRemote: true })), kind: 'head', tip: tipFor(ref.sha) })
      }
    }
    // The checked-out branch leads, followed by pinned branches, so they are never folded into "+N".
    for (const [sha, badges] of map) {
      map.set(
        sha,
        [...badges].sort(
          (a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current)) || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || BADGE_ORDER[a.kind] - BADGE_ORDER[b.kind],
        ),
      )
    }
    return map
  }, [branches, tags, worktrees, status, graphSettings, colorOf, refs, rebasing, visibility, autoRefs, pinnedRefs, pullRequests, rowBySha, colorByLane])

  // Uncommitted changes get their own row at the top, joined by a dashed line to the current branch's tip.
  const wipSelected = useRepo((state) => state.panelOpen && state.inspected === null)
  const wip = useMemo(() => {
    if (!status || !showWip) return null
    const headRow = headSha ? layout.rows.findIndex((row) => row.sha === headSha) : -1
    const current = branches.find((branch) => branch.isLocal && (branch.isCurrent || branch.name === rebasing))
    const changes = { modified: 0, added: 0, deleted: 0, conflicted: 0 }
    for (const file of status.files) {
      if (file.conflicted) changes.conflicted++
      else if (file.kind === 'added' || file.kind === 'untracked' || file.kind === 'copied') changes.added++
      else if (file.kind === 'deleted') changes.deleted++
      else changes.modified++
    }
    return {
      label: (rebasing ?? headName) || 'DETACHED',
      color: colorByLane && headRow >= 0 ? layout.rows[headRow].lane % BRANCH_PALETTE.length : (current ? colorOf(current) : 0),
      // Its dashed line runs down to HEAD, past any newer commits of other branches.
      lane: wipLane(layout, headRow),
      headRow,
      selected: wipSelected,
      changes: status.clean ? undefined : changes,
      note: status.clean && operation?.type === 'merge' ? 'Merge ready to commit' : undefined,
    }
  }, [status, showWip, operation?.type, headSha, headName, layout, branches, colorOf, colorByLane, rebasing, wipSelected])

  // Other checkouts with uncommitted changes, placed directly above their base commit.
  const showWorktreeWip = useApp((state) => state.settings.agents?.showWorktreeWip ?? true)
  const worktreeWip = useWorktreeWip(path, showWorktreeWip, `${headSha}:${status?.files.length ?? 0}`)
  const worktreeRows = useMemo<WorktreeWipRow[]>(
    () =>
      worktreeWip.map(({ checkout, session }) => {
        const label = checkout.branch ?? checkout.name
        const baseRow = checkout.sha ? layout.rows.findIndex((item) => item.sha === checkout.sha) : -1
        return {
          path: checkout.path,
          label,
          color: colorByLane && baseRow >= 0 ? layout.rows[baseRow].lane % BRANCH_PALETTE.length : colorOf({ name: label, shortName: label, isRemote: false }),
          baseRow,
          changed: checkout.changed,
          changes: checkout.changed > 0 ? checkout.changes : undefined,
          status: session?.status,
          waiting: session?.waiting,
        }
      }),
    [worktreeWip, layout, colorOf, colorByLane],
  )

  const trimmedFilter = graphFilter.trim()
  const searchActive = trimmedFilter !== ''
  const searchKey = searchActive ? `${graphFilterRegex ? 're:' : ''}${trimmedFilter}` : ''
  const compiledSearch = useMemo(() => compileCommitSearch(trimmedFilter, { regex: graphFilterRegex }), [trimmedFilter, graphFilterRegex])
  const matchShas = useMemo(
    () => collectGraphSearchMatches({ shown, compiled: compiledSearch, remoteResults: graphResults, commitsExhausted, hiddenShas }),
    [shown, compiledSearch, graphResults, commitsExhausted, hiddenShas],
  )
  const matchSet = useMemo(() => (searchActive ? new Set(matchShas) : undefined), [searchActive, matchShas])
  const shownIndexOf = useMemo(() => new Map(shown.map((commit, index) => [commit.sha, index] as const)), [shown])
  const primarySha = selected[0]
  const activeMatchIndex = primarySha ? matchShas.indexOf(primarySha) : -1

  // Automatically focus the first matching commit when a new search expression produces matches,
  // without resetting selection when background results expand the same active query.
  const lastAutoFocusedKeyRef = useRef(searchActive && primarySha && matchShas.includes(primarySha) ? searchKey : '')
  useEffect(() => {
    if (!searchActive) {
      lastAutoFocusedKeyRef.current = ''
      return
    }
    if (lastAutoFocusedKeyRef.current === searchKey || matchShas.length === 0) return
    lastAutoFocusedKeyRef.current = searchKey
    store.getState().focusCommit(matchShas[0])
  }, [searchActive, searchKey, matchShas, store])

  const stepMatch = (delta: 1 | -1): void => {
    const nextSha = stepGraphSearchMatch({ matchShas, primarySha, shownIndexOf, delta })
    if (nextSha) store.getState().focusCommit(nextSha)
  }

  useEffect(() => {
    if (!graphSearchRequest) return
    if (graphSearchRequest.repoPath && !samePath(graphSearchRequest.repoPath, path)) return
    if (terminalIsMaximized) return
    const input = searchBox.current
    if (!input) return
    input.focus()
    input.select()
    clearGraphSearchRequest(graphSearchRequest.id)
  }, [graphSearchRequest, path, terminalIsMaximized, clearGraphSearchRequest])

  // The graph draws each commit as its author's avatar unless the graph is hidden or compact mode is active.
  const avatars = useAuthorAvatars(path, shown, graphSettings.showGraph && !graphSettings.compactGraph)

  /** Open a pull request: read in the app on GitHub, on the service's page elsewhere. */
  const openPullRequest = (number: number): void => {
    const pullRequest = [...pullRequests.values()].find((item) => item.number === number)
    if (pullRequest) openProposal(store, pullRequest)
  }

  const formatDate = (commit: Commit) => {
    const date = graphSettings.useAuthorDate ? commit.authorDate : commit.commitDate
    return graphSettings.relativeDates ? relativeTime(date, now) : fullDateTime(date)
  }

  return (
    <div className="og-graph">
      <div className="og-graph__bar">
        <div className="og-graph__search-wrap">
          <Search className="og-graph__search-icon" aria-hidden />
          <input
            ref={searchBox}
            className={cx('og-input og-graph__search', graphFilterError && 'og-input--invalid')}
            placeholder={graphFilterRegex ? 'Regex search commits…' : 'Search commits…'}
            aria-label="Search commits"
            aria-invalid={Boolean(graphFilterError) || undefined}
            value={graphFilter}
            onChange={(event) => void setGraphFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape' && graphFilter !== '') {
                event.preventDefault()
                event.stopPropagation()
                void setGraphFilter('')
              } else if (event.key === 'Enter' && searchActive) {
                event.preventDefault()
                stepMatch(event.shiftKey ? -1 : 1)
              } else if (event.key === 'ArrowDown' && searchActive && matchShas.length > 0) {
                event.preventDefault()
                stepMatch(1)
              } else if (event.key === 'ArrowUp' && searchActive && matchShas.length > 0) {
                event.preventDefault()
                stepMatch(-1)
              }
            }}
          />
          <div className="og-graph__search-actions">
            <button
              type="button"
              className={cx('og-wip__filter-toggle', graphFilterRegex && 'og-wip__filter-toggle--active')}
              data-testid="graph-search-regex"
              aria-label="Use regular expression"
              aria-pressed={graphFilterRegex}
              data-tip="Use regular expression (glob like feat*, *@domain.com and /regex/i also work)"
              onClick={() => void setGraphFilterRegex(!graphFilterRegex)}
            >
              <Regex aria-hidden />
            </button>
          </div>
        </div>
        {graphFilter !== '' && (
          <div className="og-graph__search-nav" data-testid="graph-search-nav">
            {searchActive && !graphFilterError && (
              <>
                <span
                  className={cx('og-graph__search-count', matchShas.length === 0 && !graphSearching && 'og-graph__search-count--empty')}
                  data-testid="search-summary"
                  aria-live="polite"
                >
                  {formatSearchMatchCounter({ activeIndex: activeMatchIndex, total: matchShas.length, searching: graphSearching })}
                </span>
                <IconButton
                  icon={ArrowUp}
                  label="Previous match"
                  tip="Previous match (Shift+Enter or ↑)"
                  size="sm"
                  disabled={matchShas.length === 0}
                  onClick={() => stepMatch(-1)}
                  data-testid="graph-search-prev"
                />
                <IconButton
                  icon={ArrowDown}
                  label="Next match"
                  tip="Next match (Enter or ↓)"
                  size="sm"
                  disabled={matchShas.length === 0}
                  onClick={() => stepMatch(1)}
                  data-testid="graph-search-next"
                />
              </>
            )}
            <IconButton
              icon={X}
              label="Clear search"
              tip="Clear search (Esc)"
              size="sm"
              onClick={() => void setGraphFilter('')}
              data-testid="graph-search-clear"
            />
          </div>
        )}
        <button
          type="button"
          className={cx('og-chip', 'og-graph__auto', visibility.auto && 'og-chip--active')}
          aria-pressed={visibility.auto}
          data-testid="graph-auto-toggle"
          data-tip={
            visibility.auto
              ? `Auto: ${autoRefs?.labels.join(', ') || 'HEAD'} · Click to show all branches`
              : 'Auto mode · Focus graph on current branch, upstream, base, and pinned branches'
          }
          onClick={() => toggleAutoMode(store)}
        >
          <GitBranch className="og-chip__icon" aria-hidden />
          Auto
        </button>
        {!visibility.auto && (visibility.solo.length > 0 || visibility.hidden.length > 0) && (
          <button type="button" className="og-chip" data-testid="graph-ref-filter" onClick={() => showAllRefs(store)}>
            {visibility.solo.length > 0 ? 'Solo mode' : 'Some refs hidden'} · Show all
          </button>
        )}
        {graphFilterError && (
          <span className="og-graph__results og-graph__results--error" role="status" data-testid="graph-search-error">
            Invalid regular expression: {graphFilterError}
          </span>
        )}
        {loadingCommits && <span className="og-graph__results">Loading…</span>}
        {!commitsExhausted && !loadingCommits && <span className="og-graph__results og-faint">Scroll for more</span>}
      </div>
      <div
        className="og-graph__canvas"
        onClick={(event) => {
          // The icon of a branch's pull request opens it.
          const icon = (event.target as HTMLElement).closest<HTMLElement>('[data-pull-request]')
          if (icon) openPullRequest(Number(icon.dataset.pullRequest))
        }}
      >
        <CommitGraph
          commits={shown}
          layout={layout}
          refsBySha={refsBySha}
          stashesBySha={stashBySha}
          wip={wip}
          worktrees={worktreeRows}
          // Clicking "Open Worktree" opens that worktree on its pending changes.
          onSelectWorktree={(worktreePath) => {
            const item = worktreeWip.find((entry) => entry.checkout.path === worktreePath)
            void useApp
              .getState()
              .openRepo(worktreePath)
              .then((tab) => {
                if (tab && tab.kind === 'repo' && (item?.checkout.changed ?? 0) > 0) {
                  useApp.getState().repoStores[tab.repoPath]?.getState().inspect(null)
                }
              })
          }}
          selected={selected}
          revealRequest={revealRequest}
          avatars={avatars}
          showRefs={graphSettings.showRefs}
          showGraph={graphSettings.showGraph}
          showMessage={graphSettings.showMessage}
          showAuthor={graphSettings.showAuthor}
          showDate={graphSettings.showDate}
          showSha={graphSettings.showSha}
          compact={graphSettings.compactGraph}
          formatDate={formatDate}
          onSelect={(shas, primary, event) => {
            const state = store.getState()
            const plainClick = event.source === 'pointer' && !event.shiftKey && !event.metaKey && !event.ctrlKey
            // A plain click on the commit the panel already shows is a toggle: it closes the panel.
            if (plainClick && state.panelOpen && state.inspected === primary && state.selected.length === 1) {
              state.closePanel()
              return
            }
            state.select(shas, primary)
            // A plain click shows the commit in the right panel, and the arrow keys then move it
            // along. Clicking with a modifier changes the selection, and once that holds several
            // commits the panel shows the changes across them.
            if (plainClick || shas.length > 1) state.inspect(primary)
          }}
          // The WIP row opens the working tree's changes and the commit box, and closes them again.
          onSelectWip={() => {
            const state = store.getState()
            if (state.panelOpen && state.inspected === null) state.closePanel()
            else state.inspect(null)
          }}
          onContextHeader={(event, { resetRefsWidth }) =>
            useUi.getState().openMenu({ items: graphHeaderMenu(resetRefsWidth), x: event.clientX, y: event.clientY })
          }
          onContext={(sha, event) => {
            if (sha) {
              const stash = store.getState().stashes.find((item) => item.sha === sha)
              if (stash) {
                useUi.getState().openMenu({ items: stashMenu(store, stash), x: event.clientX, y: event.clientY })
                return
              }
              void openCommitMenu(store, sha, event, selected.includes(sha) ? selected : [sha])
              return
            }
            // Empty space: the commands that apply to the repository as a whole.
            useUi.getState().openMenu({ items: graphBackgroundMenu(store), x: event.clientX, y: event.clientY })
          }}
          onContextBranch={(name, _sha, event) => {
            const branch = store.getState().branches.find((item) => item.name === name)
            if (!branch) return
            const opened = pullRequests.get(branch.isLocal ? branch.name : branch.shortName)
            const items: MenuItem[] = opened ? [{ label: `Open pull request #${opened.number}`, onSelect: () => openPullRequest(opened.number) }, { type: 'separator' }] : []
            // A remote-tracking branch such as origin/feature gets the remote branch's menu, not a local one's.
            const menu = branch.isRemote ? remoteBranchMenu(store, branch) : localBranchMenu(store, branch)
            void menu.then((branchItems) => useUi.getState().openMenu({ items: [...items, ...branchItems], x: event.clientX, y: event.clientY }))
          }}
          onDoubleClickBranch={(name) => void switchToBranch(store, name)}
          onContextTag={(name, _sha, event) => {
            const tag = store.getState().tags.find((item) => item.name === name)
            if (!tag) return
            void tagMenu(store, tag).then((items) => useUi.getState().openMenu({ items, x: event.clientX, y: event.clientY }))
          }}
          onContextWorktree={(worktreePath, event) => {
            const worktree = store.getState().worktrees.find((item) => samePath(item.path, worktreePath))
            if (!worktree) return
            const pullRequest = worktree.branch ? pullRequests.get(worktree.branch) : undefined
            useUi.getState().openMenu({ items: worktreeMenu(store, worktree, pullRequest), x: event.clientX, y: event.clientY })
          }}
          onDrop={(source: DragSource, target: DragTarget) => void handleDrop(store, source, target)}
          onLoadMore={() => void store.getState().loadMoreCommits()}
          searchMatches={matchSet}
          emptyState={
            <EmptyState icon={GitCommitHorizontal} title="No commits yet">
              Stage files and make the first commit to start the history.
            </EmptyState>
          }
        />
      </div>
    </div>
  )
}
