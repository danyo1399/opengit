import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { useStore, type StoreApi } from 'zustand'
import {
  Archive,
  ArrowDownToLine,
  ArrowUpToLine,
  Bot,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudDownload,
  Crosshair,
  EyeOff,
  FolderTree,
  List,
  Package,
  Plus,
  Search,
  Tag,
  Trash2,
} from 'lucide-react'
import { gitflowKindOf, type Branch, type GitflowKind, type Remote, type Stash } from '@opengit/core'
import { useBranchColors } from '@renderer/state/branchColors'
import { checkout, createBranch, push, startGitflow, stashApply, stashDrop, stashSave, viewStash } from '@renderer/state/actions'
import { addRemote, fetch, pull } from '@renderer/state/actions/remote'
import { publishToGitHub } from '@renderer/state/actions/github'
import { addWorktree } from '@renderer/state/actions/worktrees'
import { hideRef, setKindHidden, showRef, soloRef, unsoloRef } from '@renderer/state/actions/refVisibility'
import { covers, stashRef } from '@renderer/state/refVisibility'
import { localBranchMenu, remoteBranchMenu, remoteMenu, stashMenu, tagMenu, viewCommit } from '@renderer/state/actions/menus'
import { addSubmoduleDialog, submoduleMenu, worktreeMenu } from '@renderer/state/actions/fileMenus'
import { rebasingBranch, useRepo, useRepoStore, type RepoState } from '@renderer/state/repoStore'
import { openContextMenu } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { SegmentedControl } from '@renderer/ui/Misc'
import { AgentsPanel, useAgentWaiting } from './AgentsPanel'
import { aheadBehind, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { joinPath } from '@renderer/util/paths'
import { useApp } from '@renderer/state/appStore'
import { githubSlug } from '@shared/github'
import { ActionsSection } from './ActionsSection'
import { IssuesSection } from './IssuesSection'
import { TrackerSection } from './TrackerSection'
import { hasIssues, useForge, useJira, useTrello } from '@renderer/state/forge'
import { TRACKERS, type TrackerKind } from '@renderer/state/trackers'
import { PullRequestsSection } from './PullRequestsSection'

const PANEL_VIEW_KEY = 'opengit.left-panel'
import '../styles/panels.css'

interface SectionProps {
  title: string
  count?: number
  action?: ReactNode
  collapsed?: boolean
  /** Opens a menu for the group as a whole, as a right-click on its header. */
  onContextMenu?: (event: ReactMouseEvent) => void
  children: ReactNode
}

/** A collapsible group in a side panel. */
export function Section({ title, count, action, collapsed = false, onContextMenu, children }: SectionProps) {
  // Follows the `collapsed` suggestion until the user toggles the group, after which their choice stands.
  const [toggled, setOpen] = useState<boolean | null>(null)
  const open = toggled ?? !collapsed
  return (
    <section className="og-side__section" data-section={title.toLowerCase()}>
      <header className="og-side__header" onContextMenu={onContextMenu}>
        {/* The toggle is a button in its own right, so the action button is not nested inside it. */}
        <button type="button" className="og-side__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight className={cx('og-side__chevron', open && 'og-side__chevron--open')} aria-hidden />
          <span className="og-side__title">{title}</span>
          {count !== undefined && count > 0 && <span className="og-side__count">{count}</span>}
        </button>
        {action && <span className="og-side__header-action">{action}</span>}
      </header>
      {open && <div className="og-side__items">{children}</div>}
    </section>
  )
}

/**
 * The mark beside a ref of what the graph does with it; a click changes that. A hidden ref keeps a
 * grey mark and a soloed one an orange mark; while something is soloed, the others have a faint mark
 * that solos them.
 */
function VisibilityMark({ name }: { name: string }) {
  const store = useRepoStore()
  const visibility = useRepo((state) => state.refVisibility)
  const soloing = visibility.solo.length > 0
  const soloed = covers(visibility.solo, name)
  const hidden = covers(visibility.hidden, name)
  return (
    <IconButton
      icon={soloing || soloed ? Crosshair : EyeOff}
      label={soloing ? (soloed ? 'Un-solo' : 'Solo') : hidden ? 'Show in graph' : 'Hide'}
      size="sm"
      className={cx('og-row-action', 'og-ref-mark', soloed ? 'og-ref-mark--solo' : soloing ? 'og-ref-mark--other' : hidden && 'og-ref-mark--hidden')}
      data-visibility={soloed ? 'solo' : soloing ? 'other' : hidden ? 'hidden' : 'shown'}
      onClick={(event) => {
        event.stopPropagation()
        if (soloing) (soloed ? unsoloRef : soloRef)(store, name)
        else if (hidden) showRef(store, name)
        else hideRef(store, name)
      }}
    />
  )
}

function LocalBranchRow({ branch, color }: { branch: Branch; color: number }) {
  const store = useRepoStore()
  // A stopped rebase detaches HEAD, but its branch is still shown as the one checked out.
  const highlighted = branch.isCurrent || branch.name === useRepo(rebasingBranch)
  const tracking = branch.ahead > 0 || branch.behind > 0 ? aheadBehind(branch.ahead, branch.behind) : ''
  const hint = [branch.upstream ? `tracks ${branch.upstream}` : 'no upstream', branch.ahead > 0 ? `${branch.ahead} ahead` : '', branch.behind > 0 ? `${branch.behind} behind` : '']
    .filter(Boolean)
    .join(', ')
  return (
    <div
      className={cx('og-row og-ref', highlighted && 'og-ref--current')}
      data-branch={branch.name}
      role="button"
      tabIndex={0}
      data-tip={hint}
      onClick={() => void checkout(store, branch.name)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') void checkout(store, branch.name)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        void localBranchMenu(store, branch).then((items) => openContextMenu(event, items))
      }}
    >
      <span className="og-ref__dot" style={{ background: `var(--branch-${color})` }} />
      <span className="og-row__label og-truncate">{branch.name}</span>
      {tracking && <span className="og-ref__ab">{tracking}</span>}
      <VisibilityMark name={`refs/heads/${branch.name}`} />
      {branch.isCurrent && branch.behind > 0 && (
        <IconButton
          icon={ArrowDownToLine}
          label="Pull"
          size="sm"
          className="og-row-action"
          onClick={(event) => {
            event.stopPropagation()
            void pull(store)
          }}
        />
      )}
      {branch.isCurrent && branch.ahead > 0 && (
        <IconButton
          icon={ArrowUpToLine}
          label="Push"
          size="sm"
          className="og-row-action"
          onClick={(event) => {
            event.stopPropagation()
            void push(store)
          }}
        />
      )}
    </div>
  )
}

function RemoteBranchRow({ branch, color }: { branch: Branch; color: number }) {
  const store = useRepoStore()
  return (
    <div
      className="og-row og-ref og-ref--remote"
      data-branch={branch.name}
      role="button"
      tabIndex={0}
      data-tip={`Checkout ${branch.shortName} at ${shortSha(branch.sha)}`}
      onClick={() => void checkout(store, branch.name, { createLocal: true })}
      onKeyDown={(event) => {
        if (event.key === 'Enter') void checkout(store, branch.name, { createLocal: true })
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        void remoteBranchMenu(store, branch).then((items) => openContextMenu(event, items))
      }}
    >
      <span className="og-ref__dot" style={{ background: `var(--branch-${color})` }} />
      <span className="og-row__label og-truncate">{branch.shortName}</span>
      <VisibilityMark name={`refs/remotes/${branch.name}`} />
    </div>
  )
}

function RemoteGroup({ remote, expanded, onToggle }: { remote: Remote; expanded: boolean; onToggle: () => void }) {
  const store = useRepoStore()
  const branches = useRepo((state) => state.branches)
  const filter = useRepo((state) => state.leftFilter)
  const colorOf = useBranchColors()
  const query = filter.trim().toLowerCase()
  const rows = branches.filter(
    (branch) =>
      branch.isRemote &&
      branch.remote === remote.name &&
      (!query || branch.shortName.toLowerCase().includes(query)),
  )

  return (
    <div className="og-remote">
      <div
        className="og-row og-remote__header"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onToggle()
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          openContextMenu(event, remoteMenu(store, remote))
        }}
      >
        <ChevronRight className={cx('og-side__chevron', expanded && 'og-side__chevron--open')} aria-hidden />
        <Cloud className="og-remote__icon" aria-hidden />
        <span className="og-row__label og-truncate">
          {remote.name}
          {remote.isDefault && <span className="og-side__count">default</span>}
        </span>
        <VisibilityMark name={`refs/remotes/${remote.name}`} />
        <IconButton
          icon={CloudDownload}
          label={`Fetch ${remote.name}`}
          size="sm"
          className="og-row-action"
          onClick={(event) => {
            event.stopPropagation()
            void fetch(store, { remote: remote.name })
          }}
        />
      </div>
      {expanded &&
        (rows.length === 0 ? (
          <div className="og-side__note og-side__note--indent">No branches. Fetch to see them.</div>
        ) : (
          rows.map((branch) => <RemoteBranchRow key={branch.name} branch={branch} color={colorOf(branch)} />)
        ))}
    </div>
  )
}

function StashRow({ stash }: { stash: Stash }) {
  const store = useRepoStore()
  return (
    <div
      className="og-row og-ref"
      data-stash={stash.index}
      role="button"
      tabIndex={0}
      // The branch is unknown for some entries, e.g. ones made in a detached HEAD.
      data-tip={`${stash.message}\n${stash.branch ? `${stash.branch} · ` : ''}stash@{${stash.index}}`}
      onClick={() => viewStash(store, stash.index)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') viewStash(store, stash.index)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        openContextMenu(event, stashMenu(store, stash))
      }}
    >
      <Archive className="og-ref__icon" aria-hidden />
      <span className="og-ref__stash">{`stash@{${stash.index}}`}</span>
      <span className="og-row__label og-truncate">{stash.message}</span>
      <VisibilityMark name={stashRef(stash)} />
      <IconButton
        icon={ArrowDownToLine}
        label="Pop stash"
        size="sm"
        className="og-row-action"
        onClick={(event) => {
          event.stopPropagation()
          void stashApply(store, stash.index, { pop: true })
        }}
      />
      <IconButton
        icon={Trash2}
        label="Drop stash"
        size="sm"
        className="og-row-action"
        onClick={(event) => {
          event.stopPropagation()
          void stashDrop(store, stash.index)
        }}
      />
    </div>
  )
}

/** Marks a checkout in which a coding agent is running, so that the worktree list shows where every agent is. */
function AgentMarker({ path }: { path: string }) {
  const store = useApp((state) => state.repoStores[path])
  return store ? <RunningAgent store={store} /> : null
}

function RunningAgent({ store }: { store: StoreApi<RepoState> }) {
  const running = useStore(store, (state) => state.terminals.some((tab) => tab.agent && tab.exitCode === null))
  // The tip names the agent and its task.
  const tip = useStore(
    store,
    (state) => state.terminals.filter((tab) => tab.agent && tab.exitCode === null).map((tab) => tab.agent?.task).join('\n'),
  )
  return running ? <span className="og-agent-badge" data-testid="agent-running" data-tip={`Agent running: ${tip}`}><Bot className="og-btn__icon" aria-hidden />agent</span> : null
}

/** Branches, remotes, pull requests, stashes, tags, submodules and worktrees of the open repository. */
/** The refs, pull requests, issues and the rest. `onCollapse` folds it down to a strip of icons. */
export function LeftPanel({ onCollapse }: { onCollapse?: () => void } = {}) {
  const store = useRepoStore()
  const branches = useRepo((state) => state.branches)
  const remotes = useRepo((state) => state.remotes)
  const stashes = useRepo((state) => state.stashes)
  const tags = useRepo((state) => state.tags)
  const submodules = useRepo((state) => state.submodules)
  const worktrees = useRepo((state) => state.worktrees)
  const filter = useRepo((state) => state.leftFilter)
  const colorOf = useBranchColors()
  const [expandedRemotes, setExpandedRemotes] = useState<Record<string, boolean>>({})
  // The Gitflow section's actions, shown while asked for.
  const [gitflowActions, setGitflowActions] = useState(false)
  const gitflow = useRepo((state) => state.gitflow)
  // The left panel shows the refs, or the checkouts with their agents. The choice is kept across tabs and restarts.
  const agentWaiting = useAgentWaiting()
  const [panelView, chooseView] = useState<'list' | 'agents'>(() => (localStorage.getItem(PANEL_VIEW_KEY) === 'agents' ? 'agents' : 'list'))
  const setPanelView = (view: 'list' | 'agents') => {
    localStorage.setItem(PANEL_VIEW_KEY, view)
    chooseView(view)
  }
  const setLeftFilter = useRepo((state) => state.setLeftFilter)
  const openRepo = useApp((state) => state.openRepo)
  // A section header's menu hides or shows the whole kind of ref at once.
  const sectionMenu =
    (kind: 'heads' | 'remotes' | 'tags' | 'stash', what: string): ((event: ReactMouseEvent) => void) =>
    (event) => {
      event.preventDefault()
      openContextMenu(event, [
        { label: `Hide all ${what}`, onSelect: () => setKindHidden(store, kind, true) },
        { label: `Show all ${what}`, onSelect: () => setKindHidden(store, kind, false) },
      ])
    }
  const repoPath = useRepo((state) => state.path)

  const query = filter.trim().toLowerCase()
  const matches = (name: string) => query === '' || name.toLowerCase().includes(query)
  // With Gitflow initialised, the branches of its kinds are listed in its section, not among the local ones.
  const gitflowBranches = branches.filter((branch) => branch.isLocal && gitflow !== null && gitflowKindOf(gitflow, branch.name) !== null)
  const local = branches.filter((branch) => branch.isLocal && matches(branch.name) && !gitflowBranches.includes(branch))
  // A repository without commits is on its first branch already. It exists by name only until
  // then, so git lists no ref for it.
  const unborn = useRepo((state) => (state.status?.head.type === 'unborn' ? state.status.head.name : null))
  if (unborn && matches(unborn)) local.push({ name: unborn, shortName: unborn, sha: '', isLocal: true, isRemote: false, isCurrent: true, ahead: 0, behind: 0, gone: false })
  const rebasing = useRepo(rebasingBranch)
  // The checked-out branch is listed first.
  const checkedOut = (branch: Branch) => branch.isCurrent || branch.name === rebasing
  const current = local.find(checkedOut)
  const orderedLocal = current ? [current, ...local.filter((branch) => branch !== current)] : local
  const visibleTags = tags.filter((tag) => matches(tag.name))
  const visibleStashes = stashes.filter((stash) => matches(stash.message))
  const linkedWorktrees = worktrees.filter((worktree) => !worktree.isMain)
  const filtering = query !== ''
  // Workflow runs are GitHub's: the section is for repositories that have a GitHub remote.
  // Depends as well on which Enterprise hosts are known, hence read here so that the panel is drawn again once they are.
  useApp((state) => state.githubHosts)
  const onGitHub = remotes.some((remote) => remote.fetchUrl !== undefined && githubSlug(remote.fetchUrl) !== null)
  // Issues are listed for GitLab too; and a repository there calls its proposed changes merge requests.
  const forge = useForge(repoPath)
  // Jira and Trello are tied to no host: each is listed where it can be asked.
  const askable = new Map<TrackerKind, boolean>([
    ['jira', Boolean(useJira())],
    ['trello', Boolean(useTrello())],
  ])

  return (
    <div
      className="og-side og-side--left"
      onMouseDown={(event) => {
        // Clicking the empty area returns to the commit graph.
        if (event.target === event.currentTarget) store.getState().closeView()
      }}
    >
      {/* The Agents view has a search of its own, behind its header's button. */}
      {panelView === 'list' && (
        <div className="og-side__search">
          <Search className="og-side__search-icon" aria-hidden />
          <input
            className="og-input"
            placeholder="Filter branches, tags…"
            aria-label="Filter branches and tags"
            value={filter}
            onChange={(event) => setLeftFilter(event.target.value)}
          />
        </div>
      )}
      <div className="og-side__switch">
        {onCollapse && (
          <IconButton icon={ChevronLeft} label="Collapse the left panel" size="sm" className="og-side__collapse" onClick={onCollapse} data-testid="collapse-left" />
        )}
        <SegmentedControl
          label="Left panel"
          className="og-side__tabs"
          value={panelView}
          onChange={(value) => setPanelView(value)}
          options={[
            { value: 'list', label: 'List', icon: List },
            { value: 'agents', label: 'Agents', icon: Bot, dot: agentWaiting, tip: agentWaiting ? 'An agent is waiting for you' : undefined },
          ]}
        />
      </div>
      {panelView === 'agents' ? (
        <AgentsPanel />
      ) : (
      <div className="og-side__scroll">
        <Section
          title="Local"
          count={local.length}
          onContextMenu={sectionMenu('heads', 'branches')}
          action={<IconButton icon={Plus} label="Create branch" size="sm" onClick={() => void createBranch(store)} />}
        >
          {orderedLocal.length === 0 && <div className="og-side__note">No branches yet. Make the first commit to create one.</div>}
          {orderedLocal.map((branch) => (
            <LocalBranchRow key={branch.name} branch={branch} color={colorOf(branch)} />
          ))}
        </Section>

        {gitflow && (
          <Section
            title="Gitflow"
            count={gitflowBranches.length}
            action={
              <IconButton
                icon={Plus}
                label="Gitflow actions"
                size="sm"
                data-testid="gitflow-actions"
                onClick={() => setGitflowActions((open) => !open)}
              />
            }
          >
            {gitflowActions && (
              <div className="og-gitflow__start" data-testid="gitflow-start">
                <span className="og-faint">Start</span>
                {(['feature', 'release', 'hotfix'] as const).map((kind: GitflowKind) => (
                  <button key={kind} type="button" className="og-link" onClick={() => void startGitflow(store, kind)} data-testid={`gitflow-start-${kind}`}>
                    {kind}
                  </button>
                ))}
              </div>
            )}
            {gitflowBranches.length === 0 && (
              <div className="og-side__note">No branches of Gitflow's kinds. Start one, or name a branch with one of the prefixes.</div>
            )}
            {(['feature', 'release', 'hotfix'] as const).map((kind: GitflowKind) => {
              const ofKind = gitflowBranches.filter((branch) => gitflowKindOf(gitflow, branch.name) === kind)
              return ofKind.length === 0 ? null : (
                <div key={kind} className="og-gitflow__group" data-testid={`gitflow-${kind}s`}>
                  <div className="og-side__note">{kind}s</div>
                  {ofKind.map((branch) => (
                    <LocalBranchRow key={branch.name} branch={branch} color={colorOf(branch)} />
                  ))}
                </div>
              )
            })}
          </Section>
        )}

        <Section
          title="Remote"
          count={remotes.length}
          onContextMenu={sectionMenu('remotes', 'remotes')}
          action={<IconButton icon={Plus} label="Add remote" size="sm" onClick={() => void addRemote(store)} />}
        >
          {remotes.length === 0 && (
            <div className="og-side__note">
              {/* One run of text, so that the link flows within the sentence. */}
              <span>
                No remotes. Add one to pull and push, or{' '}
                <button type="button" className="og-link" data-testid="publish-to-github" onClick={() => void publishToGitHub(store)}>
                  publish to GitHub
                </button>
                .
              </span>
            </div>
          )}
          {remotes.map((remote) => (
            <RemoteGroup
              key={remote.name}
              remote={remote}
              expanded={expandedRemotes[remote.name] ?? (remote.isDefault || filtering)}
              onToggle={() => setExpandedRemotes((state) => ({ ...state, [remote.name]: !(state[remote.name] ?? remote.isDefault) }))}
            />
          ))}
        </Section>

        <Section title={forge?.words.plural ?? 'Pull requests'}>
          <PullRequestsSection />
        </Section>

        {hasIssues(forge) && (
          <Section title="Issues">
            <IssuesSection />
          </Section>
        )}

        {TRACKERS.filter((tracker) => askable.get(tracker.kind)).map((tracker) => (
          <Section key={tracker.kind} title={tracker.name}>
            <TrackerSection tracker={tracker} />
          </Section>
        ))}

        {onGitHub && (
          <Section title="Actions">
            <ActionsSection />
          </Section>
        )}

        <Section
          title="Stash"
          count={stashes.length}
          collapsed={stashes.length === 0 && !filtering}
          onContextMenu={sectionMenu('stash', 'stashes')}
          action={<IconButton icon={Archive} label="Stash changes" size="sm" onClick={() => void stashSave(store)} />}
        >
          {visibleStashes.length === 0 && <div className="og-side__note">No stashes.</div>}
          {visibleStashes.map((stash) => (
            <StashRow key={stash.index} stash={stash} />
          ))}
        </Section>

        <Section title="Tags" count={tags.length} collapsed={tags.length === 0 && !filtering} onContextMenu={sectionMenu('tags', 'tags')}>
          {visibleTags.length === 0 && <div className="og-side__note">No tags.</div>}
          {visibleTags.map((tag) => (
            <div
              key={tag.name}
              className="og-row og-ref"
              data-tag={tag.name}
              role="button"
              tabIndex={0}
              data-tip={`${tag.name} → ${shortSha(tag.sha)}`}
              onClick={() => viewCommit(store, tag.sha)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') viewCommit(store, tag.sha)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                void tagMenu(store, tag).then((items) => openContextMenu(event, items))
              }}
            >
              <Tag className="og-ref__icon" aria-hidden />
              <span className="og-row__label og-truncate">{tag.name}</span>
              <VisibilityMark name={`refs/tags/${tag.name}`} />
            </div>
          ))}
        </Section>

        <Section
          title="Submodules"
          count={submodules.length}
          collapsed={submodules.length === 0 && !filtering}
          action={<IconButton icon={Plus} label="Add submodule" size="sm" onClick={() => void addSubmoduleDialog(store)} />}
        >
          {submodules.length === 0 && <div className="og-side__note">No submodules. Add one to include another repository at a fixed commit.</div>}
            {submodules.map((submodule) => (
              <div
                key={submodule.path}
                className="og-row og-ref"
                data-submodule={submodule.path}
                role="button"
                tabIndex={0}
                data-tip={[submodule.url, [submodule.sha && shortSha(submodule.sha), !submodule.initialized && 'not initialized'].filter(Boolean).join(' · ')]
                  .filter(Boolean)
                  .join('\n')}
                onClick={() => void openRepo(joinPath(repoPath, submodule.path))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void openRepo(joinPath(repoPath, submodule.path))
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openContextMenu(event, submoduleMenu(store, submodule))
                }}
              >
                <Package className="og-ref__icon" aria-hidden />
                <span className="og-row__label og-truncate">{submodule.path}</span>
                {!submodule.initialized && <span className="og-badge">not initialized</span>}
              </div>
            ))}
        </Section>

        <Section
          title="Worktrees"
          count={linkedWorktrees.length}
          collapsed={linkedWorktrees.length === 0 && !filtering}
          action={<IconButton icon={Plus} label="Add worktree" size="sm" onClick={() => void addWorktree(store)} />}
        >
          {linkedWorktrees.length === 0 && <div className="og-side__note">No other worktrees. Add one to work on a second branch at the same time.</div>}
          {linkedWorktrees.map((worktree) => (
            <div
              key={worktree.path}
              className="og-row og-ref"
              data-worktree={worktree.path}
              role="button"
              tabIndex={0}
              data-tip={worktree.path}
              onClick={() => void openRepo(worktree.path)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void openRepo(worktree.path)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                openContextMenu(event, worktreeMenu(store, worktree))
              }}
            >
              <FolderTree className="og-ref__icon" aria-hidden />
              <span className="og-row__label og-truncate">{worktree.name}</span>
              {worktree.branch && <span className="og-faint">{worktree.branch}</span>}
              <AgentMarker path={worktree.path} />
            </div>
          ))}
        </Section>
      </div>
      )}
    </div>
  )
}
