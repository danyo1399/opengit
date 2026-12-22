import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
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
  ExternalLink,
  EyeOff,
  Folder,
  FolderOpen,
  FolderTree,
  House,
  List,
  Package,
  Pin,
  Plus,
  RefreshCw,
  Regex,
  Search,
  Star,
  Tag,
  Trash2,
  X,
} from 'lucide-react'
import { gitflowKindOf, type Branch, type GitflowKind, type Remote, type Stash } from '@opengit/core'
import { useBranchColors } from '@renderer/state/branchColors'
import { checkout, createBranch, openBranchCleanup, push, startGitflow, stashApply, stashDrop, stashSave, viewStash } from '@renderer/state/actions'
import { addRemote, fetch, openRemoteInBrowser, pull, remoteWebUrl } from '@renderer/state/actions/remote'
import { openCreateIssueView, openProposal, publishToGitHub } from '@renderer/state/actions/github'
import { addWorktree } from '@renderer/state/actions/worktrees'
import { unpinRef } from '@renderer/state/actions/pinnedRefs'
import { isPinned } from '@renderer/state/pinnedRefs'
import { hideRef, setKindHidden, showRef, soloRef, unsoloRef } from '@renderer/state/actions/refVisibility'
import { branchFolderRef, covers, stashRef } from '@renderer/state/refVisibility'
import { localBranchMenu, remoteBranchMenu, remoteMenu, stashMenu, tagMenu, tidy, viewCommit } from '@renderer/state/actions/menus'
import { addSubmoduleDialog, submoduleMenu, worktreeMenu } from '@renderer/state/actions/fileMenus'
import { rebasingBranch, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openContextMenu, useUi, type MenuItem } from '@renderer/state/uiStore'
import { IconButton } from '@renderer/ui/Button'
import { PullRequestPill } from '@renderer/ui/PullRequestPill'
import { SegmentedControl } from '@renderer/ui/Misc'
import { AgentsPanel, useAgentSessions, type AgentSession } from './AgentsPanel'
import { aheadBehind, countLabel, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { compileFilterExpression, type CompiledFilter } from '@renderer/util/fileFilter'
import { joinPath, pathKey, samePath } from '@renderer/util/paths'
import { remoteUrlTooltip } from '@renderer/util/refs'
import {
  allFolderPaths,
  buildBranchTree,
  FOLDER_COLLAPSE_THRESHOLD,
  folderStorageKey,
  loadBranchFolders,
  saveBranchFolders,
  type BranchFolderNode,
  type BranchLeafNode,
  type BranchTreeNode,
} from '@renderer/util/branchTree'
import {
  computeSectionHeights,
  loadExpandedRemotes,
  MIN_ACTIONS_SECTION_HEIGHT,
  MIN_FILTER_SECTION_HEIGHT,
  MIN_ISSUES_SECTION_HEIGHT,
  MIN_OPEN_BODY_HEIGHT,
  orderSections,
  reorderSectionOrder,
  saveExpandedRemotes,
  toggleHiddenSection,
  visibleSections,
  type SidebarSectionInput,
} from '@renderer/util/sidebarLayout'
import { useApp } from '@renderer/state/appStore'
import { useCheckouts } from '@renderer/state/worktreeWip'
import type { ChangeCounts, PullRequest } from '@shared/types'
import { githubSlug } from '@shared/github'
import { ActionsSection } from './ActionsSection'
import { IssuesSection } from './IssuesSection'
import { TrackerSection } from './TrackerSection'
import { hasIssues, useForge, useJira, useTrello, type Proposals } from '@renderer/state/forge'
import { useRepoPullRequests } from '@renderer/state/graphGitHub'
import { TRACKERS, type TrackerKind } from '@renderer/state/trackers'
import { PullRequestsSection } from './PullRequestsSection'

import '../styles/panels.css'

interface SectionProps {
  id: string
  title: string
  count?: number
  action?: ReactNode
  open: boolean
  bodyHeight?: number
  dragging?: boolean
  dropIndicator?: 'before' | 'after' | null
  onToggle: () => void
  onMaximize?: () => void
  onHeaderMouseDown?: (event: ReactMouseEvent) => void
  /** Opens a menu for the group as a whole, as a right-click on its header. */
  onContextMenu?: (event: ReactMouseEvent) => void
  onBodyNode?: (id: string, element: HTMLDivElement | null) => void
  onMeasureNode?: (id: string, element: HTMLDivElement | null) => void
  children: ReactNode
}

/** A collapsible, independently scrollable group in the left panel. */
export function Section({
  id,
  title,
  count,
  action,
  open,
  bodyHeight,
  dragging,
  dropIndicator,
  onToggle,
  onMaximize,
  onHeaderMouseDown,
  onContextMenu,
  onBodyNode,
  onMeasureNode,
  children,
}: SectionProps) {
  const bodyRef = useCallback((el: HTMLDivElement | null) => onBodyNode?.(id, el), [id, onBodyNode])
  const measureRef = useCallback((el: HTMLDivElement | null) => onMeasureNode?.(id, el), [id, onMeasureNode])
  return (
    <section
      className={cx(
        'og-side__section',
        open && 'og-side__section--open',
        dragging && 'og-side__section--dragging',
        dropIndicator === 'before' && 'og-side__section--drop-before',
        dropIndicator === 'after' && 'og-side__section--drop-after',
      )}
      data-section={title.toLowerCase()}
      data-section-id={id}
    >
      <header className="og-side__header" onContextMenu={onContextMenu} onMouseDown={onHeaderMouseDown}>
        {/* The toggle is a button in its own right, so the action button is not nested inside it. */}
        <button
          type="button"
          className="og-side__toggle"
          aria-expanded={open}
          onClick={onToggle}
          onDoubleClick={onMaximize}
        >
          <ChevronRight className={cx('og-side__chevron', open && 'og-side__chevron--open')} aria-hidden />
          <span className="og-side__title">{title}</span>
          {count !== undefined && count > 0 && <span className="og-side__count">{count}</span>}
        </button>
        {action && <span className="og-side__header-action">{action}</span>}
      </header>
      {open && (
        <div
          className="og-side__items"
          ref={bodyRef}
          style={bodyHeight !== undefined ? { height: bodyHeight, flex: '0 0 auto' } : undefined}
        >
          <div className="og-side__items-inner" data-section-body={id} ref={measureRef}>
            {children}
          </div>
        </div>
      )}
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

/** Pin mark shown beside a branch pinned to the left edge of the graph; clicking unpins it. */
function PinMark({ name }: { name: string }) {
  const store = useRepoStore()
  const pinned = useRepo((state) => isPinned(state.pinnedRefs, name))
  if (!pinned) return null
  return (
    <IconButton
      icon={Pin}
      label="Unpin from Left"
      size="sm"
      className="og-row-action og-ref-mark og-ref-mark--pinned"
      data-pinned="true"
      onClick={(event) => {
        event.stopPropagation()
        unpinRef(store, name)
      }}
    />
  )
}

function LocalBranchRow({
  branch,
  color,
  label,
  indent,
  pullRequest,
  forge,
}: {
  branch: Branch
  color: number
  label?: string
  indent?: number
  pullRequest?: PullRequest
  forge?: Proposals | null
}) {
  const store = useRepoStore()
  // A stopped rebase detaches HEAD, but its branch is still shown as the one checked out.
  const rebasing = useRepo(rebasingBranch)
  const highlighted = branch.isCurrent || branch.name === rebasing
  const isDefaultOverride = useRepo((state) => state.defaultBranchOverride === branch.shortName)
  const tracking = branch.ahead > 0 || branch.behind > 0 ? aheadBehind(branch.ahead, branch.behind) : ''
  const baseHint = [
    isDefaultOverride ? 'default branch override' : '',
    branch.upstream ? `tracks ${branch.upstream}` : 'no upstream',
    branch.ahead > 0 ? `${branch.ahead} ahead` : '',
    branch.behind > 0 ? `${branch.behind} behind` : '',
  ]
    .filter(Boolean)
    .join(', ')
  const display = label ?? branch.name
  const hint = display !== branch.name ? `${branch.name} · ${baseHint}` : baseHint
  const reveal = () => {
    if (branch.sha) viewCommit(store, branch.sha)
    else store.getState().closeView()
  }
  return (
    <div
      className={cx('og-row og-ref', highlighted && 'og-ref--current')}
      data-branch={branch.name}
      data-default-override={isDefaultOverride ? 'true' : undefined}
      role="button"
      tabIndex={0}
      data-tip={hint}
      style={indent !== undefined ? { paddingLeft: indent } : undefined}
      onClick={reveal}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest('button')) return
        void checkout(store, branch.name)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') reveal()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        const prefix: MenuItem[] = pullRequest
          ? [{ label: `Open ${forge?.words.one ?? 'pull request'} #${pullRequest.number}`, onSelect: () => openProposal(store, pullRequest, forge) }, { type: 'separator' }]
          : []
        void localBranchMenu(store, branch).then((items) => openContextMenu(event, [...prefix, ...items]))
      }}
    >
      <span className="og-ref__dot" style={{ background: `var(--branch-${color})` }} />
      <span className="og-row__label og-truncate">{display}</span>
      {isDefaultOverride && (
        <span
          className="og-ref__default"
          data-testid="default-branch-indicator"
          data-tip="Default branch override"
          aria-label="Default branch override"
        >
          <Star aria-hidden />
        </span>
      )}
      {tracking && <span className="og-ref__ab">{tracking}</span>}
      {pullRequest && (
        <PullRequestPill
          pullRequest={pullRequest}
          variant="compact"
          testId={`branch-pr-${pullRequest.number}`}
          onClick={() => openProposal(store, pullRequest, forge)}
        />
      )}
      <PinMark name={`refs/heads/${branch.name}`} />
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

function RemoteBranchRow({
  branch,
  color,
  label,
  indent,
  pullRequest,
  forge,
}: {
  branch: Branch
  color: number
  label?: string
  indent?: number
  pullRequest?: PullRequest
  forge?: Proposals | null
}) {
  const store = useRepoStore()
  const isDefaultOverride = useRepo((state) => state.defaultBranchOverride === branch.shortName)
  const reveal = () => {
    if (branch.sha) viewCommit(store, branch.sha)
  }
  const tip = isDefaultOverride
    ? `${branch.name} → ${shortSha(branch.sha)} · Default branch override · Double-click to checkout`
    : `${branch.name} → ${shortSha(branch.sha)} · Double-click to checkout`
  return (
    <div
      className="og-row og-ref og-ref--remote"
      data-branch={branch.name}
      data-default-override={isDefaultOverride ? 'true' : undefined}
      role="button"
      tabIndex={0}
      data-tip={tip}
      style={{ paddingLeft: indent ?? 28 }}
      onClick={reveal}
      onDoubleClick={(event) => {
        if ((event.target as Element).closest('button')) return
        void checkout(store, branch.name, { createLocal: true })
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') reveal()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        const prefix: MenuItem[] = pullRequest
          ? [{ label: `Open ${forge?.words.one ?? 'pull request'} #${pullRequest.number}`, onSelect: () => openProposal(store, pullRequest, forge) }, { type: 'separator' }]
          : []
        void remoteBranchMenu(store, branch).then((items) => openContextMenu(event, [...prefix, ...items]))
      }}
    >
      <span className="og-ref__dot" style={{ background: `var(--branch-${color})` }} />
      <span className="og-row__label og-truncate">{label ?? branch.shortName}</span>
      {isDefaultOverride && (
        <span
          className="og-ref__default"
          data-testid="default-branch-indicator"
          data-tip="Default branch override"
          aria-label="Default branch override"
        >
          <Star aria-hidden />
        </span>
      )}
      {pullRequest && (
        <PullRequestPill pullRequest={pullRequest} variant="compact" onClick={() => openProposal(store, pullRequest, forge)} />
      )}
      <PinMark name={`refs/remotes/${branch.name}`} />
      <VisibilityMark name={`refs/remotes/${branch.name}`} />
    </div>
  )
}

function BranchFolderRow({
  node,
  scope,
  remoteName,
  depth,
  baseIndent,
  open,
  onToggle,
  onExpandAll,
  onCollapseAll,
}: {
  node: BranchFolderNode
  scope: 'local' | 'remote'
  remoteName?: string
  depth: number
  baseIndent: number
  open: boolean
  onToggle: () => void
  onExpandAll: () => void
  onCollapseAll: () => void
}) {
  const store = useRepoStore()
  const folderRef = branchFolderRef(scope === 'local' ? 'heads' : 'remotes', node.path, remoteName)
  const Icon = open ? FolderOpen : Folder
  return (
    <div
      className="og-row og-branch-folder"
      data-branch-folder={node.path}
      data-folder-scope={scope}
      role="button"
      tabIndex={0}
      aria-expanded={open}
      style={{ paddingLeft: baseIndent + depth * 14 }}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onToggle()
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        const visibility = store.getState().refVisibility
        const soloed = covers(visibility.solo, folderRef)
        const hidden = covers(visibility.hidden, folderRef)
        openContextMenu(event, [
          hidden
            ? { label: 'Show folder in graph', onSelect: () => showRef(store, folderRef) }
            : { label: 'Hide folder in graph', onSelect: () => hideRef(store, folderRef) },
          { label: soloed ? 'Un-solo folder' : 'Solo folder', onSelect: () => (soloed ? unsoloRef : soloRef)(store, folderRef) },
          { type: 'separator' },
          { label: 'Expand all folders', onSelect: onExpandAll },
          { label: 'Collapse all folders', onSelect: onCollapseAll },
        ])
      }}
    >
      <ChevronRight className={cx('og-side__chevron', open && 'og-side__chevron--open')} aria-hidden />
      <Icon className="og-branch-folder__icon" aria-hidden />
      <span className="og-row__label og-truncate">{node.name}</span>
      <span className="og-side__count">{node.count}</span>
      <VisibilityMark name={folderRef} />
    </div>
  )
}

function BranchTree({
  nodes,
  scope,
  remoteName,
  totalCount,
  filtering,
  folderState,
  onToggleFolder,
  onSetAllFolders,
  renderLeaf,
  depth = 0,
  baseIndent = scope === 'local' ? 8 : 24,
}: {
  nodes: readonly BranchTreeNode[]
  scope: 'local' | 'remote'
  remoteName?: string
  totalCount: number
  filtering: boolean
  folderState: Record<string, boolean>
  onToggleFolder: (key: string, open: boolean) => void
  onSetAllFolders: (open: boolean) => void
  renderLeaf: (node: BranchLeafNode, depth: number) => ReactNode
  depth?: number
  baseIndent?: number
}) {
  const collapseByDefault = totalCount > FOLDER_COLLAPSE_THRESHOLD
  return (
    <>
      {nodes.map((node) => {
        if (node.kind === 'branch') return renderLeaf(node, depth)
        const key = folderStorageKey(scope, node.path, remoteName)
        const open = filtering || (folderState[key] ?? (node.hasCurrent || !collapseByDefault))
        return (
          <Fragment key={key}>
            <BranchFolderRow
              node={node}
              scope={scope}
              remoteName={remoteName}
              depth={depth}
              baseIndent={baseIndent}
              open={open}
              onToggle={() => onToggleFolder(key, open)}
              onExpandAll={() => onSetAllFolders(true)}
              onCollapseAll={() => onSetAllFolders(false)}
            />
            {open && (
              <BranchTree
                nodes={node.children}
                scope={scope}
                remoteName={remoteName}
                totalCount={totalCount}
                filtering={filtering}
                folderState={folderState}
                onToggleFolder={onToggleFolder}
                onSetAllFolders={onSetAllFolders}
                renderLeaf={renderLeaf}
                depth={depth + 1}
                baseIndent={baseIndent}
              />
            )}
          </Fragment>
        )
      })}
    </>
  )
}

function RemoteGroup({
  remote,
  expanded,
  onToggle,
  folderState,
  onToggleFolder,
  onSetRemoteFolders,
  pullRequests,
  forge,
  compiledFilter,
}: {
  remote: Remote
  expanded: boolean
  onToggle: () => void
  folderState: Record<string, boolean>
  onToggleFolder: (key: string, open: boolean) => void
  onSetRemoteFolders: (remoteName: string, paths: readonly string[], open: boolean) => void
  pullRequests: ReadonlyMap<string, PullRequest>
  forge?: Proposals | null
  compiledFilter: CompiledFilter
}) {
  const store = useRepoStore()
  const branches = useRepo((state) => state.branches)
  const colorOf = useBranchColors()
  const filtering = compiledFilter.active
  const rows = useMemo(
    () =>
      branches.filter(
        (branch) =>
          branch.isRemote &&
          branch.remote === remote.name &&
          (!compiledFilter.active || compiledFilter.matches(branch.name, branch.shortName)),
      ),
    [branches, remote.name, compiledFilter],
  )
  const tree = useMemo(() => buildBranchTree(rows, { pathOf: (branch) => branch.shortName }), [rows])
  const folderPaths = useMemo(() => allFolderPaths(tree), [tree])
  const isExpanded = expanded || (filtering && rows.length > 0)
  const webUrl = remoteWebUrl(remote)
  const remoteTip = remoteUrlTooltip(remote)

  return (
    <div className="og-remote">
      <div
        className="og-row og-remote__header"
        data-remote={remote.name}
        data-tip={remoteTip}
        data-tip-side={remoteTip ? 'right' : undefined}
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onToggle()
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          const baseMenu = remoteMenu(store, remote)
          const folderItems: MenuItem[] =
            folderPaths.length > 0
              ? [
                  { type: 'separator' },
                  { label: 'Expand all folders', onSelect: () => onSetRemoteFolders(remote.name, folderPaths, true) },
                  { label: 'Collapse all folders', onSelect: () => onSetRemoteFolders(remote.name, folderPaths, false) },
                ]
              : []
          openContextMenu(event, [...baseMenu, ...folderItems])
        }}
      >
        <ChevronRight className={cx('og-side__chevron', isExpanded && 'og-side__chevron--open')} aria-hidden />
        <Cloud className="og-remote__icon" aria-hidden />
        <span className="og-row__label og-truncate">
          {remote.name}
          {remote.isDefault && <span className="og-side__count">default</span>}
        </span>
        {rows.length > 0 && <span className="og-side__count">{rows.length}</span>}
        <VisibilityMark name={`refs/remotes/${remote.name}`} />
        {webUrl && (
          <IconButton
            icon={ExternalLink}
            label={`Open ${remote.name} in browser`}
            size="sm"
            className="og-row-action"
            onClick={(event) => {
              event.stopPropagation()
              void openRemoteInBrowser(remote)
            }}
          />
        )}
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
      {isExpanded &&
        (rows.length === 0 ? (
          <div className="og-side__note og-side__note--indent">{filtering ? 'No matching branches.' : 'No branches. Fetch to see them.'}</div>
        ) : (
          <BranchTree
            nodes={tree}
            scope="remote"
            remoteName={remote.name}
            totalCount={rows.length}
            filtering={filtering}
            folderState={folderState}
            onToggleFolder={onToggleFolder}
            onSetAllFolders={(open) => onSetRemoteFolders(remote.name, folderPaths, open)}
            renderLeaf={(node, depth) => (
              <RemoteBranchRow
                key={node.branch.name}
                branch={node.branch}
                color={colorOf(node.branch)}
                label={node.name}
                indent={depth === 0 ? 28 : 24 + depth * 14}
                pullRequest={pullRequests.get(node.branch.shortName)}
                forge={forge}
              />
            )}
          />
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
function AgentMarker({ sessions }: { sessions?: readonly AgentSession[] }) {
  const running = (sessions ?? []).filter(({ tab }) => tab.exitCode === null)
  if (running.length === 0) return null
  // The tip names the agent's session or task.
  const tip = running.map(({ tab }) => tab.agent?.sessionName || tab.agent?.task).filter(Boolean).join('\n')
  return (
    <span className="og-agent-badge" data-testid="agent-running" data-tip={tip ? `Agent running: ${tip}` : 'Agent running'}>
      <Bot className="og-btn__icon" aria-hidden />
      agent
    </span>
  )
}

/** Human-readable tooltip for a worktree's uncommitted changes dot. */
function dirtyTip(changed: number, changes?: ChangeCounts): string {
  if (!changes) return countLabel(changed, 'uncommitted change')
  const parts = [
    changes.conflicted > 0 ? `${changes.conflicted} conflicted` : '',
    changes.modified > 0 ? `${changes.modified} modified` : '',
    changes.added > 0 ? `${changes.added} added` : '',
    changes.deleted > 0 ? `${changes.deleted} deleted` : '',
  ].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : countLabel(changed, 'uncommitted change')
}

interface SectionDescriptor {
  id: string
  title: string
  count?: number
  defaultCollapsed?: boolean
  minHeight?: number
  action?: ReactNode
  contextItems?: MenuItem[]
  render: () => ReactNode
}

/** The refs, pull requests, issues and the rest. `onCollapse` folds it down to a strip of icons. */
export function LeftPanel({ onCollapse }: { onCollapse?: () => void } = {}) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const repoKey = pathKey(info?.commonDir ?? repoPath)
  const legacyPaths = useMemo(
    () => (info?.commonDir ? [repoPath, info.mainWorktreePath] : [repoPath]),
    [info?.commonDir, info?.mainWorktreePath, repoPath],
  )
  const branches = useRepo((state) => state.branches)
  const remotes = useRepo((state) => state.remotes)
  const stashes = useRepo((state) => state.stashes)
  const tags = useRepo((state) => state.tags)
  const submodules = useRepo((state) => state.submodules)
  const worktrees = useRepo((state) => state.worktrees)
  const filter = useRepo((state) => state.leftFilter)
  const colorOf = useBranchColors()
  const [expandedRemotes, setExpandedRemotes] = useState<Record<string, boolean>>(() => loadExpandedRemotes(repoKey))
  // The Gitflow section's actions, shown while asked for.
  const [gitflowActions, setGitflowActions] = useState(false)
  const gitflow = useRepo((state) => state.gitflow)

  const leftPanel = useApp((state) => state.settings.leftPanel)
  const updateSettings = useApp((state) => state.updateSettings)
  const sectionOpen = leftPanel.sectionOpen
  const [draftSectionHeights, setDraftSectionHeights] = useState<Record<string, number> | null>(null)
  const sectionHeights = draftSectionHeights ?? leftPanel.sectionHeights

  const [folderState, setFolderState] = useState<Record<string, boolean>>(() => loadBranchFolders(repoKey, legacyPaths))
  const [maximized, setMaximized] = useState<{ id: string; restore: Record<string, boolean> } | null>(null)
  const [draggingSplitter, setDraggingSplitter] = useState<string | null>(null)
  const [refreshCounts, setRefreshCounts] = useState<Record<string, number>>({})
  const refreshSection = (id: string, defaultCollapsed = false) => {
    setRefreshCounts((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }))
    const currentOpen = useApp.getState().settings.leftPanel.sectionOpen
    const currentlyOpen = currentOpen[id] ?? !defaultCollapsed
    if (!currentlyOpen) {
      if (maximized !== null && maximized.id !== id) setMaximized(null)
      void updateSettings({ leftPanel: { sectionOpen: { ...currentOpen, [id]: true } } })
    }
  }

  const mountedRepo = useRef(repoKey)
  useEffect(() => {
    if (mountedRepo.current === repoKey) return
    mountedRepo.current = repoKey
    setExpandedRemotes(loadExpandedRemotes(repoKey))
    setFolderState(loadBranchFolders(repoKey, legacyPaths))
    setDraftSectionHeights(null)
    setMaximized(null)
  }, [repoKey, legacyPaths])

  // The left panel shows the refs, or the checkouts with their agents. The choice is kept across tabs and restarts.
  const agentSessions = useAgentSessions()
  const agentWaiting = Object.values(agentSessions).some((list) =>
    list.some(({ tab }) => tab.exitCode === null && tab.agent?.status?.activity === 'waiting'),
  )
  const panelView = useUi((state) => state.leftPanelView)
  const setPanelView = useUi((state) => state.setLeftPanelView)

  const filterInputRef = useRef<HTMLInputElement>(null)
  const leftFilterRequests = useUi((state) => state.leftFilterRequests)
  const seenFilterRequests = useRef(leftFilterRequests)
  useEffect(() => {
    if (leftFilterRequests === seenFilterRequests.current) return
    seenFilterRequests.current = leftFilterRequests
    if (panelView !== 'list') setPanelView('list')
    requestAnimationFrame(() => {
      filterInputRef.current?.focus()
      filterInputRef.current?.select()
    })
  })

  const setLeftFilter = useRepo((state) => state.setLeftFilter)
  const openRepo = useApp((state) => state.openRepo)

  const kindItems = (kind: 'heads' | 'remotes' | 'tags' | 'stash', what: string): MenuItem[] => [
    { label: `Hide all ${what}`, onSelect: () => setKindHidden(store, kind, true) },
    { label: `Show all ${what}`, onSelect: () => setKindHidden(store, kind, false) },
  ]

  const updateFolders = useCallback(
    (updater: (current: Record<string, boolean>) => Record<string, boolean>) => {
      setFolderState((current) => {
        const next = updater(current)
        saveBranchFolders(repoKey, next)
        return next
      })
    },
    [repoKey],
  )

  const toggleFolder = useCallback(
    (key: string, currentOpen: boolean) => {
      updateFolders((current) => ({ ...current, [key]: !currentOpen }))
    },
    [updateFolders],
  )

  const setScopeFolders = useCallback(
    (scope: 'local' | 'remote', paths: readonly string[], open: boolean, remoteName?: string) => {
      if (paths.length === 0) return
      updateFolders((current) => {
        const next = { ...current }
        for (const folderPath of paths) next[folderStorageKey(scope, folderPath, remoteName)] = open
        return next
      })
    },
    [updateFolders],
  )

  const [regexMode, setRegexMode] = useState(false)
  const compiledFilter = useMemo(() => compileFilterExpression(filter, { regex: regexMode }), [filter, regexMode])
  const filtering = compiledFilter.active
  const matches = useCallback((...names: readonly (string | undefined)[]) => !compiledFilter.active || compiledFilter.matches(...names), [compiledFilter])
  // With Gitflow initialised, the branches of its kinds are listed in its section, not among the local ones.
  const gitflowBranches = useMemo(
    () => branches.filter((branch) => branch.isLocal && gitflow !== null && gitflowKindOf(gitflow, branch.name) !== null),
    [branches, gitflow],
  )
  // A repository without commits is on its first branch already. It exists by name only until
  // then, so git lists no ref for it.
  const unborn = useRepo((state) => (state.status?.head.type === 'unborn' ? state.status.head.name : null))
  const local = useMemo(() => {
    const gitflowSet = new Set(gitflowBranches)
    const list = branches.filter((branch) => branch.isLocal && matches(branch.name) && !gitflowSet.has(branch))
    if (unborn && matches(unborn)) {
      list.push({ name: unborn, shortName: unborn, sha: '', isLocal: true, isRemote: false, isCurrent: true, ahead: 0, behind: 0, gone: false })
    }
    return list
  }, [branches, gitflowBranches, matches, unborn])
  const rebasing = useRepo(rebasingBranch)
  // The checked-out branch is listed first.
  const checkedOut = useCallback((branch: Branch) => branch.isCurrent || branch.name === rebasing, [rebasing])
  const localTree = useMemo(
    () => buildBranchTree(local, { pathOf: (branch) => branch.name, isCurrent: checkedOut }),
    [local, checkedOut],
  )
  const localFolderPaths = useMemo(() => allFolderPaths(localTree), [localTree])

  const remoteFolderEntries = useMemo(() => {
    const entries: { remote: string; paths: string[] }[] = []
    for (const remote of remotes) {
      const remoteBranches = branches.filter((branch) => branch.isRemote && branch.remote === remote.name)
      const paths = allFolderPaths(buildBranchTree(remoteBranches, { pathOf: (branch) => branch.shortName }))
      if (paths.length > 0) entries.push({ remote: remote.name, paths })
    }
    return entries
  }, [remotes, branches])

  const setAllRemoteFolders = useCallback(
    (open: boolean) => {
      if (remoteFolderEntries.length === 0) return
      updateFolders((current) => {
        const next = { ...current }
        for (const entry of remoteFolderEntries) {
          for (const folderPath of entry.paths) next[folderStorageKey('remote', folderPath, entry.remote)] = open
        }
        return next
      })
    },
    [remoteFolderEntries, updateFolders],
  )

  const visibleTags = tags.filter((tag) => matches(tag.name))
  const visibleStashes = stashes.filter((stash) => matches(stash.message))
  const linkedWorktrees = worktrees.filter((worktree) => !worktree.isMain)
  const visibleWorktrees =
    linkedWorktrees.length === 0
      ? []
      : worktrees.filter((worktree) => !worktree.isBare && matches(worktree.name, worktree.branch ?? undefined))
  const headSha = useRepo((state) => (state.status && state.status.head.type !== 'unborn' ? state.status.head.sha : ''))
  const statusFileCount = useRepo((state) => state.status?.files.length ?? 0)
  const checkouts = useCheckouts(repoPath, linkedWorktrees.length > 0, `${headSha}:${statusFileCount}`)
  // Workflow runs are GitHub's: the section is for repositories that have a GitHub remote.
  // Depends as well on which Enterprise hosts are known, hence read here so that the panel is drawn again once they are.
  useApp((state) => state.githubHosts)
  const onGitHub = remotes.some((remote) => remote.fetchUrl !== undefined && githubSlug(remote.fetchUrl) !== null)
  // Issues are listed for GitLab too; and a repository there calls its proposed changes merge requests.
  const forge = useForge(repoPath)
  const { open: openPullRequests, byBranch: pullRequests } = useRepoPullRequests()
  // Jira and Trello are tied to no host: each is listed where it can be asked.
  const askable = new Map<TrackerKind, boolean>([
    ['jira', Boolean(useJira())],
    ['trello', Boolean(useTrello())],
  ])

  const descriptors: SectionDescriptor[] = [
    {
      id: 'local',
      title: 'Local',
      count: local.length,
      action: (
        <>
          <IconButton
            icon={Trash2}
            label="Clean up merged branches"
            size="sm"
            data-testid="cleanup-merged-branches-btn"
            onClick={() => openBranchCleanup(store)}
          />
          <IconButton icon={Plus} label="Create branch" size="sm" onClick={() => void createBranch(store)} />
        </>
      ),
      contextItems: [
        ...kindItems('heads', 'branches'),
        ...(localFolderPaths.length > 0
          ? [
              { type: 'separator' as const },
              { label: 'Expand all folders', onSelect: () => setScopeFolders('local', localFolderPaths, true) },
              { label: 'Collapse all folders', onSelect: () => setScopeFolders('local', localFolderPaths, false) },
            ]
          : []),
        { type: 'separator' as const },
        { label: 'Clean up merged branches…', icon: <Trash2 />, onSelect: () => openBranchCleanup(store) },
      ],
      render: () => (
        <>
          {local.length === 0 && <div className="og-side__note">No branches yet. Make the first commit to create one.</div>}
          <BranchTree
            nodes={localTree}
            scope="local"
            totalCount={local.length}
            filtering={filtering}
            folderState={folderState}
            onToggleFolder={toggleFolder}
            onSetAllFolders={(open) => setScopeFolders('local', localFolderPaths, open)}
            renderLeaf={(node, depth) => (
              <LocalBranchRow
                key={node.branch.name}
                branch={node.branch}
                color={colorOf(node.branch)}
                label={node.name}
                indent={depth === 0 ? undefined : 8 + depth * 14}
                pullRequest={pullRequests.get(node.branch.name)}
                forge={forge}
              />
            )}
          />
        </>
      ),
    },
    ...(gitflow
      ? [
          {
            id: 'gitflow',
            title: 'Gitflow',
            count: gitflowBranches.length,
            action: (
              <IconButton
                icon={Plus}
                label="Gitflow actions"
                size="sm"
                data-testid="gitflow-actions"
                onClick={() => setGitflowActions((open) => !open)}
              />
            ),
            render: () => (
              <>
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
                        <LocalBranchRow key={branch.name} branch={branch} color={colorOf(branch)} pullRequest={pullRequests.get(branch.name)} forge={forge} />
                      ))}
                    </div>
                  )
                })}
              </>
            ),
          },
        ]
      : []),
    {
      id: 'remote',
      title: 'Remote',
      count: remotes.length,
      action: <IconButton icon={Plus} label="Add remote" size="sm" onClick={() => void addRemote(store)} />,
      contextItems: [
        ...kindItems('remotes', 'remotes'),
        ...(remoteFolderEntries.length > 0
          ? [
              { type: 'separator' as const },
              { label: 'Expand all folders', onSelect: () => setAllRemoteFolders(true) },
              { label: 'Collapse all folders', onSelect: () => setAllRemoteFolders(false) },
            ]
          : []),
        { type: 'separator' as const },
        { label: 'Clean up merged branches…', icon: <Trash2 />, onSelect: () => openBranchCleanup(store) },
      ],
      render: () => (
        <>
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
              expanded={expandedRemotes[remote.name] ?? remote.isDefault}
              onToggle={() =>
                setExpandedRemotes((current) => {
                  const next = { ...current, [remote.name]: !(current[remote.name] ?? remote.isDefault) }
                  saveExpandedRemotes(repoKey, next)
                  return next
                })
              }
              folderState={folderState}
              onToggleFolder={toggleFolder}
              onSetRemoteFolders={(remoteName, paths, open) => setScopeFolders('remote', paths, open, remoteName)}
              pullRequests={pullRequests}
              forge={forge}
              compiledFilter={compiledFilter}
            />
          ))}
        </>
      ),
    },
    {
      id: 'pull-requests',
      title: forge?.words.plural ?? 'Pull requests',
      count: openPullRequests.size,
      defaultCollapsed: true,
      minHeight: MIN_FILTER_SECTION_HEIGHT,
      action: forge ? <IconButton icon={RefreshCw} label={forge.words.refresh} size="sm" onClick={() => refreshSection('pull-requests', true)} /> : undefined,
      render: () => <PullRequestsSection refreshKey={refreshCounts['pull-requests'] ?? 0} />,
    },
    ...(hasIssues(forge)
      ? [
          {
            id: 'issues',
            title: 'Issues',
            defaultCollapsed: true,
            minHeight: MIN_ISSUES_SECTION_HEIGHT,
            action: (
              <>
                <IconButton icon={RefreshCw} label="Refresh issues" size="sm" onClick={() => refreshSection('issues', true)} />
                <IconButton
                  icon={Plus}
                  label="Create issue"
                  size="sm"
                  className="og-side__create-issue"
                  data-testid="create-issue-button"
                  onClick={() => openCreateIssueView(store)}
                />
              </>
            ),
            render: () => <IssuesSection refreshKey={refreshCounts.issues ?? 0} />,
          },
        ]
      : []),
    ...TRACKERS.filter((tracker) => askable.get(tracker.kind)).map((tracker) => {
      const id = `tracker:${tracker.kind}`
      return {
        id,
        title: tracker.name,
        defaultCollapsed: true,
        minHeight: MIN_FILTER_SECTION_HEIGHT,
        action: <IconButton icon={RefreshCw} label={`Refresh ${tracker.items}`} size="sm" onClick={() => refreshSection(id, true)} />,
        render: () => <TrackerSection tracker={tracker} refreshKey={refreshCounts[id] ?? 0} />,
      }
    }),
    ...(onGitHub
      ? [
          {
            id: 'actions',
            title: 'Actions',
            defaultCollapsed: true,
            minHeight: MIN_ACTIONS_SECTION_HEIGHT,
            action: <IconButton icon={RefreshCw} label="Refresh workflow runs" size="sm" onClick={() => refreshSection('actions', true)} />,
            render: () => <ActionsSection refreshKey={refreshCounts.actions ?? 0} />,
          },
        ]
      : []),
    {
      id: 'stash',
      title: 'Stash',
      count: stashes.length,
      defaultCollapsed: !(filtering && visibleStashes.length > 0),
      action: <IconButton icon={Archive} label="Stash changes" size="sm" onClick={() => void stashSave(store)} />,
      contextItems: kindItems('stash', 'stashes'),
      render: () => (
        <>
          {visibleStashes.length === 0 && <div className="og-side__note">No stashes.</div>}
          {visibleStashes.map((stash) => (
            <StashRow key={stash.index} stash={stash} />
          ))}
        </>
      ),
    },
    {
      id: 'tags',
      title: 'Tags',
      count: tags.length,
      defaultCollapsed: !(filtering && visibleTags.length > 0),
      contextItems: kindItems('tags', 'tags'),
      render: () => (
        <>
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
        </>
      ),
    },
    {
      id: 'submodules',
      title: 'Submodules',
      count: submodules.length,
      defaultCollapsed: true,
      action: <IconButton icon={Plus} label="Add submodule" size="sm" onClick={() => void addSubmoduleDialog(store)} />,
      render: () => (
        <>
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
        </>
      ),
    },
    {
      id: 'worktrees',
      title: 'Worktrees',
      count: linkedWorktrees.length > 0 ? worktrees.filter((worktree) => !worktree.isBare).length : 0,
      defaultCollapsed: !(filtering && visibleWorktrees.length > 0),
      action: <IconButton icon={Plus} label="Add worktree" size="sm" onClick={() => void addWorktree(store)} />,
      render: () => (
        <>
          {linkedWorktrees.length === 0 && <div className="og-side__note">No other worktrees. Add one to work on a second branch at the same time.</div>}
          {visibleWorktrees.map((worktree) => {
            const current = samePath(worktree.path, repoPath)
            const summary = checkouts.find((item) => samePath(item.path, worktree.path))
            const dirty = current ? statusFileCount : (summary?.changed ?? 0)
            const tracking = summary && (summary.ahead > 0 || summary.behind > 0) ? aheadBehind(summary.ahead, summary.behind) : ''
            const pullRequest = worktree.branch ? pullRequests.get(worktree.branch) : undefined
            return (
              <div
                key={worktree.path}
                className={cx('og-row og-ref', current && 'og-ref--current')}
                data-worktree={worktree.path}
                role="button"
                tabIndex={0}
                data-tip={dirty > 0 ? `${worktree.path}\n${dirtyTip(dirty, summary?.changes)}` : worktree.path}
                onClick={() => {
                  if (!current) void openRepo(worktree.path)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !current) void openRepo(worktree.path)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openContextMenu(event, worktreeMenu(store, worktree, pullRequest))
                }}
              >
                {worktree.isMain ? <House className="og-ref__icon" aria-hidden /> : <FolderTree className="og-ref__icon" aria-hidden />}
                <span className="og-row__label og-truncate">{worktree.name}</span>
                {worktree.branch && worktree.branch !== worktree.name && <span className="og-faint">{worktree.branch}</span>}
                {tracking && <span className="og-ref__ab">{tracking}</span>}
                {pullRequest && (
                  <PullRequestPill
                    pullRequest={pullRequest}
                    variant="compact"
                    testId={`worktree-row-pr-${pullRequest.number}`}
                    onClick={() => openProposal(store, pullRequest, forge)}
                  />
                )}
                <AgentMarker sessions={agentSessions[pathKey(worktree.path)]} />
                {dirty > 0 && (
                  <span
                    className="og-worktree-dirty"
                    data-testid="worktree-dirty"
                    aria-label={countLabel(dirty, 'uncommitted change')}
                    data-tip={dirtyTip(dirty, summary?.changes)}
                  />
                )}
              </div>
            )
          })}
        </>
      ),
    },
  ]

  // Sticky split-pane layout measurement & allocation.
  const sectionsRef = useRef<HTMLDivElement>(null)
  const observerRef = useRef<ResizeObserver | null>(null)
  const innerNodesRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const bodyNodesRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const [containerHeight, setContainerHeight] = useState(0)
  const [contentHeights, setContentHeights] = useState<Record<string, number>>({})
  const [sectionDrag, setSectionDrag] = useState<{ id: string; targetId: string | null; position: 'before' | 'after' } | null>(null)
  const suppressNextToggleRef = useRef(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])

  const allOrderedDescriptors = orderSections(descriptors, leftPanel.sectionOrder)
  const visibleDescriptors = visibleSections(allOrderedDescriptors, leftPanel.hiddenSections)
  const visibleIdSet = new Set(visibleDescriptors.map((descriptor) => descriptor.id))
  const visibleIds = visibleDescriptors.map((descriptor) => descriptor.id)
  const allOrderedIds = allOrderedDescriptors.map((descriptor) => descriptor.id)

  useEffect(() => {
    if (panelView !== 'list') {
      observerRef.current?.disconnect()
      observerRef.current = null
      return
    }
    const ro = new ResizeObserver((entries) => {
      let nextContainer: number | null = null
      const updates: Record<string, number> = {}
      let hasUpdates = false
      for (const entry of entries) {
        const target = entry.target as HTMLElement
        if (target === sectionsRef.current) {
          nextContainer = Math.max(0, Math.floor(target.clientHeight) - 6)
        } else {
          const id = target.dataset.sectionBody
          if (id) {
            updates[id] = Math.ceil(target.offsetHeight)
            hasUpdates = true
          }
        }
      }
      if (nextContainer !== null) {
        setContainerHeight((prev) => (prev === nextContainer ? prev : nextContainer!))
      }
      if (hasUpdates) {
        setContentHeights((prev) => {
          let changed = false
          const next = { ...prev }
          for (const [id, h] of Object.entries(updates)) {
            if (next[id] !== h) {
              next[id] = h
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
    })
    observerRef.current = ro
    if (sectionsRef.current) ro.observe(sectionsRef.current)
    for (const el of innerNodesRef.current.values()) ro.observe(el)
    return () => {
      ro.disconnect()
      if (observerRef.current === ro) observerRef.current = null
    }
  }, [panelView])

  const onBodyNode = useCallback((id: string, element: HTMLDivElement | null) => {
    if (element) bodyNodesRef.current.set(id, element)
    else bodyNodesRef.current.delete(id)
  }, [])

  const onMeasureNode = useCallback((id: string, element: HTMLDivElement | null) => {
    const previous = innerNodesRef.current.get(id)
    if (previous === element) return
    if (previous) observerRef.current?.unobserve(previous)
    if (element) {
      innerNodesRef.current.set(id, element)
      observerRef.current?.observe(element)
    } else {
      innerNodesRef.current.delete(id)
    }
  }, [])

  const isSectionOpen = (descriptor: SectionDescriptor): boolean => sectionOpen[descriptor.id] ?? !descriptor.defaultCollapsed

  const toggleSection = (descriptor: SectionDescriptor) => {
    if (maximized !== null && maximized.id !== descriptor.id) setMaximized(null)
    const currentOpen = useApp.getState().settings.leftPanel.sectionOpen
    const currentlyOpen = currentOpen[descriptor.id] ?? !descriptor.defaultCollapsed
    void updateSettings({ leftPanel: { sectionOpen: { ...currentOpen, [descriptor.id]: !currentlyOpen } } })
  }

  const maximizeSection = (id: string) => {
    if (maximized?.id === id) {
      void updateSettings({ leftPanel: { sectionOpen: maximized.restore } })
      setMaximized(null)
      return
    }
    const restore = maximized ? maximized.restore : { ...useApp.getState().settings.leftPanel.sectionOpen }
    const next: Record<string, boolean> = { ...restore }
    for (const descriptor of visibleDescriptors) next[descriptor.id] = descriptor.id === id
    void updateSettings({ leftPanel: { sectionOpen: next } })
    setMaximized({ id, restore })
  }

  const sectionInputs: SidebarSectionInput[] = visibleDescriptors.map((descriptor) => ({
    id: descriptor.id,
    open: isSectionOpen(descriptor),
    contentHeight: contentHeights[descriptor.id] ?? 0,
    minHeight: descriptor.minHeight,
    preferredHeight: sectionHeights[descriptor.id],
  }))

  const layout = useMemo(
    () => computeSectionHeights(sectionInputs, containerHeight),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      containerHeight,
      contentHeights,
      sectionOpen,
      sectionHeights,
      visibleDescriptors.map((d) => `${d.id}:${Boolean(d.defaultCollapsed)}:${d.minHeight ?? ''}`).join('|'),
    ],
  )

  const openDescriptors = visibleDescriptors.filter((descriptor) => isSectionOpen(descriptor))
  const nextOpenAfter = new Map<string, SectionDescriptor>()
  for (let i = 0; i < openDescriptors.length - 1; i++) {
    nextOpenAfter.set(openDescriptors[i].id, openDescriptors[i + 1])
  }

  const startSectionResize = (prevId: string, nextId: string, event: ReactMouseEvent) => {
    event.preventDefault()
    const prevEl = bodyNodesRef.current.get(prevId)
    const nextEl = bodyNodesRef.current.get(nextId)
    if (!prevEl || !nextEl) return
    const startY = event.clientY
    const startPrev = Math.round(prevEl.getBoundingClientRect().height)
    const startNext = Math.round(nextEl.getBoundingClientRect().height)
    const total = startPrev + startNext
    const minHeightOf = (id: string): number =>
      visibleDescriptors.find((descriptor) => descriptor.id === id)?.minHeight ?? MIN_OPEN_BODY_HEIGHT
    const prevMin = Math.min(contentHeights[prevId] ?? startPrev, minHeightOf(prevId))
    const nextMin = Math.min(contentHeights[nextId] ?? startNext, minHeightOf(nextId))
    const prevMax = Math.max(prevMin, total - nextMin)
    const splitterKey = `${prevId}-${nextId}`
    let latest = useApp.getState().settings.leftPanel.sectionHeights
    let changed = false
    setDraggingSplitter(splitterKey)
    document.body.classList.add('og-resizing-row')

    const onMove = (moved: MouseEvent) => {
      const delta = moved.clientY - startY
      const newPrev = Math.round(Math.min(prevMax, Math.max(prevMin, startPrev + delta)))
      const newNext = total - newPrev
      changed = true
      latest = { ...latest, [prevId]: newPrev, [nextId]: newNext }
      setDraftSectionHeights(latest)
    }

    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.classList.remove('og-resizing-row')
      setDraggingSplitter(null)
      if (changed) void updateSettings({ leftPanel: { sectionHeights: latest } })
      setDraftSectionHeights(null)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  const resetSectionHeights = () => {
    setDraftSectionHeights(null)
    void updateSettings({ leftPanel: { sectionHeights: {} } })
  }

  const toggleSectionVisible = (id: string) => {
    const currentHidden = useApp.getState().settings.leftPanel.hiddenSections
    const nextHidden = toggleHiddenSection(currentHidden, id, visibleIds)
    if (
      nextHidden.length === currentHidden.length &&
      nextHidden.every((item, index) => item === currentHidden[index])
    ) {
      return
    }
    if (maximized?.id === id) {
      void updateSettings({ leftPanel: { hiddenSections: nextHidden, sectionOpen: maximized.restore } })
      setMaximized(null)
    } else {
      if (maximized !== null) setMaximized(null)
      void updateSettings({ leftPanel: { hiddenSections: nextHidden } })
    }
  }

  const hasCustomLayout =
    leftPanel.hiddenSections.length > 0 ||
    leftPanel.sectionOrder.length > 0 ||
    Object.keys(leftPanel.sectionOpen).length > 0 ||
    Object.keys(leftPanel.sectionHeights).length > 0

  const resetLeftPanelLayout = () => {
    setDraftSectionHeights(null)
    void updateSettings({ leftPanel: { hiddenSections: [], sectionOrder: [], sectionOpen: {}, sectionHeights: {} } })
    setMaximized(null)
  }

  const sectionVisibilityMenu: MenuItem[] = [
    ...allOrderedDescriptors.map((item) => {
      const shown = visibleIdSet.has(item.id)
      return {
        label: item.title,
        checked: shown,
        disabled: shown && visibleDescriptors.length <= 1,
        onSelect: () => toggleSectionVisible(item.id),
      }
    }),
    { type: 'separator' },
    {
      label: 'Reset side panel layout',
      disabled: !hasCustomLayout,
      onSelect: resetLeftPanelLayout,
    },
  ]

  const startSectionDrag = (fromId: string, event: ReactMouseEvent) => {
    if (event.button !== 0 || visibleDescriptors.length <= 1) return
    if ((event.target as Element).closest('.og-side__header-action')) return
    dragCleanupRef.current?.()
    const startX = event.clientX
    const startY = event.clientY
    let active = false
    let latestTarget: { targetId: string; position: 'before' | 'after' } | null = null

    const onMove = (moved: MouseEvent) => {
      if (!active) {
        if (Math.hypot(moved.clientX - startX, moved.clientY - startY) < 6) return
        active = true
        document.body.classList.add('og-dragging-section')
      }
      const container = sectionsRef.current
      const elements = container ? Array.from(container.querySelectorAll<HTMLElement>('[data-section-id]')) : []
      const items = elements
        .map((el) => ({ id: el.dataset.sectionId ?? '', rect: el.getBoundingClientRect() }))
        .filter((item) => item.id !== '')
      let candidate: { targetId: string; position: 'before' | 'after' } | null = null
      if (items.length > 0) {
        if (moved.clientY <= items[0].rect.top) {
          candidate = { targetId: items[0].id, position: 'before' }
        } else if (moved.clientY >= items[items.length - 1].rect.bottom) {
          candidate = { targetId: items[items.length - 1].id, position: 'after' }
        } else {
          let matched = items.find((item) => moved.clientY >= item.rect.top && moved.clientY <= item.rect.bottom)
          if (!matched) {
            let bestDist = Infinity
            for (const item of items) {
              const mid = item.rect.top + item.rect.height / 2
              const dist = Math.abs(moved.clientY - mid)
              if (dist < bestDist) {
                bestDist = dist
                matched = item
              }
            }
          }
          if (matched) {
            const mid = matched.rect.top + matched.rect.height / 2
            candidate = { targetId: matched.id, position: moved.clientY < mid ? 'before' : 'after' }
          }
        }
      }
      if (
        candidate &&
        reorderSectionOrder(
          useApp.getState().settings.leftPanel.sectionOrder,
          allOrderedIds,
          visibleIds,
          fromId,
          candidate.targetId,
          candidate.position,
        ) !== null
      ) {
        latestTarget = candidate
      } else {
        latestTarget = null
      }
      setSectionDrag({ id: fromId, targetId: latestTarget?.targetId ?? null, position: latestTarget?.position ?? 'before' })
    }

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKeyDown, true)
      document.body.classList.remove('og-dragging-section')
      setSectionDrag(null)
      dragCleanupRef.current = null
    }

    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        keyEvent.stopPropagation()
        cleanup()
      }
    }

    const onUp = () => {
      cleanup()
      if (active) {
        suppressNextToggleRef.current = true
        setTimeout(() => {
          suppressNextToggleRef.current = false
        }, 0)
        if (latestTarget) {
          const nextOrder = reorderSectionOrder(
            useApp.getState().settings.leftPanel.sectionOrder,
            allOrderedIds,
            visibleIds,
            fromId,
            latestTarget.targetId,
            latestTarget.position,
          )
          if (nextOrder) void updateSettings({ leftPanel: { sectionOrder: nextOrder } })
        }
      }
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('keydown', onKeyDown, true)
  }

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
        <div className={cx('og-side__search', 'og-side__search--regex', filter && 'og-side__search--clearable')}>
          <Search className="og-side__search-icon" aria-hidden />
          <input
            ref={filterInputRef}
            className={cx('og-input', compiledFilter.error && 'og-input--invalid')}
            placeholder={regexMode ? 'Regex filter…' : 'Filter branches, tags…'}
            aria-label="Filter branches and tags"
            aria-invalid={Boolean(compiledFilter.error) || undefined}
            data-testid="left-filter"
            value={filter}
            onChange={(event) => setLeftFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && filter !== '') {
                event.stopPropagation()
                setLeftFilter('')
              }
            }}
          />
          <div className="og-side__search-actions">
            {filter && <IconButton icon={X} label="Clear filter" size="sm" onClick={() => setLeftFilter('')} />}
            <button
              type="button"
              className={cx('og-wip__filter-toggle', regexMode && 'og-wip__filter-toggle--active')}
              data-testid="left-filter-regex"
              aria-label="Use regular expression"
              aria-pressed={regexMode}
              data-tip="Use regular expression (glob like feat/* and /regex/i also work)"
              onClick={() => setRegexMode((value) => !value)}
            >
              <Regex aria-hidden />
            </button>
          </div>
          {compiledFilter.error && (
            <div className="og-side__search-error" role="status" data-testid="left-filter-error">
              Invalid regular expression: {compiledFilter.error}
            </div>
          )}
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
        <div
          ref={sectionsRef}
          className={cx('og-side__sections', layout.overflow && 'og-side__sections--overflow')}
          onContextMenu={(event) => {
            if ((event.target as Element).closest('.og-side__section')) return
            event.preventDefault()
            openContextMenu(event, tidy(sectionVisibilityMenu))
          }}
        >
          {visibleDescriptors.map((descriptor) => {
            const open = isSectionOpen(descriptor)
            const nextOpen = open ? nextOpenAfter.get(descriptor.id) : undefined
            const splitterKey = nextOpen ? `${descriptor.id}-${nextOpen.id}` : null
            const headerMenu = tidy([
              ...(descriptor.contextItems ?? []),
              ...(descriptor.contextItems && descriptor.contextItems.length > 0 ? [{ type: 'separator' as const }] : []),
              {
                label: maximized?.id === descriptor.id ? 'Restore sections' : 'Maximize section',
                onSelect: () => maximizeSection(descriptor.id),
              },
              { type: 'separator' as const },
              ...sectionVisibilityMenu,
            ])
            return (
              <Fragment key={descriptor.id}>
                <Section
                  id={descriptor.id}
                  title={descriptor.title}
                  count={descriptor.count}
                  action={descriptor.action}
                  open={open}
                  bodyHeight={layout.heights[descriptor.id]}
                  dragging={sectionDrag?.id === descriptor.id}
                  dropIndicator={sectionDrag?.targetId === descriptor.id ? sectionDrag.position : null}
                  onToggle={() => {
                    if (suppressNextToggleRef.current) {
                      suppressNextToggleRef.current = false
                      return
                    }
                    toggleSection(descriptor)
                  }}
                  onMaximize={() => maximizeSection(descriptor.id)}
                  onHeaderMouseDown={(event) => startSectionDrag(descriptor.id, event)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    openContextMenu(event, headerMenu)
                  }}
                  onBodyNode={onBodyNode}
                  onMeasureNode={onMeasureNode}
                >
                  {descriptor.render()}
                </Section>
                {nextOpen && splitterKey && (
                  <div
                    className={cx('og-side__splitter', draggingSplitter === splitterKey && 'og-side__splitter--dragging')}
                    role="separator"
                    aria-orientation="horizontal"
                    aria-label={`Resize ${descriptor.title} and ${nextOpen.title}`}
                    data-testid={`section-splitter-${splitterKey}`}
                    onMouseDown={(event) => startSectionResize(descriptor.id, nextOpen.id, event)}
                    onDoubleClick={resetSectionHeights}
                  />
                )}
              </Fragment>
            )
          })}
        </div>
      )}
    </div>
  )
}
