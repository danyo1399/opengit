/**
 * Merged-branch cleanup utility: pick a target branch, scan local and remote branches whose
 * commits are all included in that target (by direct ancestry, per-commit patch ID, or squash
 * combined patch ID), review them in a sortable/filterable table, and delete selected ones.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MergedBranchCandidate, MergedBranchesResult } from '@opengit/core'
import { ArrowDown, ArrowUp, Cloud, GitBranch, GitCompareArrows, RefreshCw, Search, Trash2 } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { deleteMergedBranches, openBranchCleanup } from '@renderer/state/actions/branchCleanup'
import { branchCompareOptions, openBranchCompare } from '@renderer/state/actions/compare'
import { fetch } from '@renderer/state/actions/remote'
import { useRepo, useRepoStore } from '@renderer/state/repoStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { FilterableSelect } from '@renderer/ui/Field'
import { EmptyState, SegmentedControl, Spinner } from '@renderer/ui/Misc'
import {
  branchFullRef,
  defaultTargetQuickPicks,
  filterMergedBranches,
  isBranchBulkSelectable,
  isBranchDeletable,
  markDirtyWorktreeCandidates,
  matchKindDescription,
  matchKindLabel,
  refsDeletedAfterEpoch,
  removeMergedBranchCandidates,
  sortMergedBranches,
  summarizeSelection,
  type CleanupScope,
  type CleanupSort,
  type CleanupSortColumn,
} from '@renderer/util/branchCleanup'
import { cx } from '@renderer/util/cx'
import { countLabel, fullDateTime, relativeTime, shortSha } from '@renderer/util/format'
import { useNow } from './GraphView'
import { ViewFrame } from './RepoView'

function SortHeader({
  column,
  label,
  sort,
  onToggle,
}: {
  column: CleanupSortColumn
  label: string
  sort: CleanupSort
  onToggle: (column: CleanupSortColumn) => void
}) {
  const active = sort.column === column
  return (
    <button
      type="button"
      className={cx('og-cleanup__sort', active && 'og-cleanup__sort--active')}
      onClick={() => onToggle(column)}
    >
      <span>{label}</span>
      {active && (sort.direction === 'asc' ? <ArrowUp className="og-cleanup__sort-icon" aria-hidden /> : <ArrowDown className="og-cleanup__sort-icon" aria-hidden />)}
    </button>
  )
}

function disabledCheckboxReason(item: MergedBranchCandidate, includeWorktrees: boolean): string | undefined {
  if (item.isCurrent) return 'Currently checked out — switch branches before deleting'
  if (item.worktreePath) {
    const label = item.worktreeName ?? item.worktreePath
    if (item.worktreeIsMain) {
      return `Checked out in the main worktree "${label}" — switch branches there before deleting`
    }
    if (item.worktreeLocked) {
      return `Checked out in locked worktree "${label}" — unlock the worktree before deleting`
    }
    if (!includeWorktrees) {
      return `Checked out in worktree "${label}" — enable "Include branches in worktrees" to remove both`
    }
  }
  return undefined
}

export function BranchCleanupView({ target }: { target?: string }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const branches = useRepo((state) => state.branches)
  const remotes = useRepo((state) => state.remotes)
  const status = useRepo((state) => state.status)
  const defaultBranchOverride = useRepo((state) => state.defaultBranchOverride)
  const now = useNow()

  const selectedTarget = target ?? ''
  const [result, setResult] = useState<MergedBranchesResult | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState('')
  const [scanSeq, setScanSeq] = useState(0)

  const [scope, setScope] = useState<CleanupScope>('all')
  const [query, setQuery] = useState('')
  const [includeWorktrees, setIncludeWorktrees] = useState(false)
  const [sort, setSort] = useState<CleanupSort>({ column: 'location', direction: 'asc' })
  const [selectedRefs, setSelectedRefs] = useState<Set<string>>(() => new Set())
  const [deleting, setDeleting] = useState(false)

  const selectAllRef = useRef<HTMLInputElement>(null)
  const includeWorktreesRef = useRef(includeWorktrees)
  includeWorktreesRef.current = includeWorktrees
  const mutationEpochRef = useRef(0)
  const deletedAtEpochRef = useRef<Map<string, number>>(new Map())
  const deletingRef = useRef(false)
  const pendingRescanRef = useRef(false)
  const prevBranchRefsRef = useRef<{ repoPath: string; refs: Set<string> } | null>(null)
  const contextKey = `${repoPath}\0${selectedTarget}`
  const contextKeyRef = useRef(contextKey)
  contextKeyRef.current = contextKey

  const current = status?.head && (status.head.type === 'branch' || status.head.type === 'unborn') ? status.head.name : null
  const branchOptions = useMemo(() => {
    const options = branchCompareOptions(branches, current)
    if (selectedTarget && !options.some((option) => option.value === selectedTarget)) {
      options.unshift({ value: selectedTarget, label: selectedTarget })
    }
    return options
  }, [branches, current, selectedTarget])

  const quickPicks = useMemo(
    () => defaultTargetQuickPicks(branches, current, defaultBranchOverride, remotes),
    [branches, current, defaultBranchOverride, remotes],
  )

  // Keep a branch fingerprint so external ref changes automatically trigger a fresh scan when a target is active.
  const branchesKey = useMemo(() => branches.map((b) => `${b.name}:${b.sha}`).join('\n'), [branches])

  useEffect(() => {
    setIncludeWorktrees(false)
  }, [repoPath])

  useEffect(() => {
    setSelectedRefs(new Set())
    deletedAtEpochRef.current.clear()
    pendingRescanRef.current = false
  }, [repoPath, selectedTarget])

  // Optimistically prune branches deleted externally (or via other UI actions) before the full rescan finishes.
  useEffect(() => {
    const currentRefs = new Set(branches.map(branchFullRef))
    const prev = prevBranchRefsRef.current
    prevBranchRefsRef.current = { repoPath, refs: currentRefs }
    if (!prev || prev.repoPath !== repoPath) return

    for (const ref of currentRefs) {
      if (!prev.refs.has(ref)) {
        deletedAtEpochRef.current.delete(ref)
      }
    }

    const removed = new Set<string>()
    for (const ref of prev.refs) {
      if (!currentRefs.has(ref)) removed.add(ref)
    }
    if (removed.size === 0) return

    const epoch = ++mutationEpochRef.current
    for (const ref of removed) {
      deletedAtEpochRef.current.set(ref, epoch)
    }

    setResult((current) => (current ? removeMergedBranchCandidates(current, removed) : current))
    setSelectedRefs((prevSelected) => {
      if (prevSelected.size === 0) return prevSelected
      let changed = false
      const next = new Set<string>()
      for (const ref of prevSelected) {
        if (removed.has(ref)) {
          changed = true
        } else {
          next.add(ref)
        }
      }
      return changed ? next : prevSelected
    })
  }, [repoPath, branches])

  useEffect(() => {
    if (!selectedTarget) {
      setResult(null)
      setScanning(false)
      setScanError('')
      return
    }

    if (deletingRef.current) {
      pendingRescanRef.current = true
      setScanning(false)
      return
    }

    let cancelled = false
    const scanStartEpoch = mutationEpochRef.current
    setScanning(true)
    setScanError('')

    api.git
      .findMergedBranches(repoPath, selectedTarget)
      .then((res) => {
        if (cancelled) return
        const deletedDuringScan = refsDeletedAfterEpoch(deletedAtEpochRef.current, scanStartEpoch)
        for (const [ref, epoch] of deletedAtEpochRef.current) {
          if (epoch <= scanStartEpoch) {
            deletedAtEpochRef.current.delete(ref)
          }
        }
        const nextResult = removeMergedBranchCandidates(res, deletedDuringScan)
        setResult(nextResult)
        setScanning(false)
        setSelectedRefs((prev) => {
          if (prev.size === 0) return prev
          const opts = { includeWorktrees: includeWorktreesRef.current }
          const valid = new Set(nextResult.branches.filter((b) => isBranchDeletable(b, opts)).map((b) => b.fullRef))
          const next = new Set<string>()
          for (const ref of prev) {
            if (valid.has(ref)) next.add(ref)
          }
          return next.size === prev.size ? prev : next
        })
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setResult(null)
        setScanning(false)
        setScanError(errorMessage(cause))
      })

    return () => {
      cancelled = true
    }
  }, [repoPath, selectedTarget, branchesKey, defaultBranchOverride, scanSeq])

  const allBranches = result?.branches ?? []
  const localCount = useMemo(() => allBranches.filter((b) => b.isLocal).length, [allBranches])
  const remoteCount = useMemo(() => allBranches.filter((b) => b.isRemote).length, [allBranches])

  const deletabilityOptions = useMemo(() => ({ includeWorktrees }), [includeWorktrees])

  const visibleRows = useMemo(() => {
    const filtered = filterMergedBranches(allBranches, { scope, query })
    return sortMergedBranches(filtered, sort)
  }, [allBranches, scope, query, sort])

  const bulkSelectableVisible = useMemo(
    () => visibleRows.filter((item) => isBranchBulkSelectable(item, deletabilityOptions)),
    [visibleRows, deletabilityOptions],
  )
  const allVisibleBulkSelected =
    bulkSelectableVisible.length > 0 && bulkSelectableVisible.every((item) => selectedRefs.has(item.fullRef))
  const someVisibleBulkSelected =
    bulkSelectableVisible.some((item) => selectedRefs.has(item.fullRef)) && !allVisibleBulkSelected

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someVisibleBulkSelected
    }
  }, [someVisibleBulkSelected])

  const selection = useMemo(() => summarizeSelection(allBranches, selectedRefs), [allBranches, selectedRefs])
  const hasLockedRows = useMemo(
    () => allBranches.some((b) => !isBranchDeletable(b, deletabilityOptions)),
    [allBranches, deletabilityOptions],
  )
  const hasRemovableWorktreeRows = useMemo(
    () => allBranches.some((b) => Boolean(b.worktreePath && !b.worktreeIsMain && !b.worktreeLocked)),
    [allBranches],
  )

  const handleToggleIncludeWorktrees = (checked: boolean) => {
    setIncludeWorktrees(checked)
    if (!checked) {
      setSelectedRefs((prev) => {
        if (prev.size === 0) return prev
        const valid = new Set(
          allBranches.filter((b) => isBranchDeletable(b, { includeWorktrees: false })).map((b) => b.fullRef),
        )
        const next = new Set<string>()
        for (const ref of prev) {
          if (valid.has(ref)) next.add(ref)
        }
        return next.size === prev.size ? prev : next
      })
    }
  }

  const toggleSort = (column: CleanupSortColumn) => {
    setSort((prev) =>
      prev.column === column
        ? { column, direction: prev.direction === 'asc' ? 'desc' : 'asc' }
        : { column, direction: column === 'date' ? 'desc' : 'asc' },
    )
  }

  const toggleRow = (item: MergedBranchCandidate) => {
    if (!isBranchDeletable(item, deletabilityOptions) || deleting) return
    setSelectedRefs((prev) => {
      const next = new Set(prev)
      if (next.has(item.fullRef)) next.delete(item.fullRef)
      else next.add(item.fullRef)
      return next
    })
  }

  const toggleSelectAll = () => {
    if (deleting || bulkSelectableVisible.length === 0) return
    setSelectedRefs((prev) => {
      const next = new Set(prev)
      if (allVisibleBulkSelected) {
        for (const item of bulkSelectableVisible) next.delete(item.fullRef)
      } else {
        for (const item of bulkSelectableVisible) next.add(item.fullRef)
      }
      return next
    })
  }

  const handleFetchAndRescan = async () => {
    if (scanning || deleting) return
    await fetch(store, { prune: true })
    setScanSeq((n) => n + 1)
  }

  const handleDelete = async () => {
    if (selection.total === 0 || deleting) return
    const deleteContextKey = contextKeyRef.current
    let anyDeleted = false
    let hasOutcome = false
    deletingRef.current = true
    setDeleting(true)
    try {
      const outcome = await deleteMergedBranches(store, selection.items, {
        includeWorktrees,
        onBranchDeleted: (item) => {
          anyDeleted = true
          if (contextKeyRef.current !== deleteContextKey) return
          const epoch = ++mutationEpochRef.current
          deletedAtEpochRef.current.set(item.fullRef, epoch)
          const removed = new Set([item.fullRef])
          setResult((prev) => (prev ? removeMergedBranchCandidates(prev, removed) : prev))
          setSelectedRefs((prev) => {
            if (!prev.has(item.fullRef)) return prev
            const next = new Set(prev)
            next.delete(item.fullRef)
            return next
          })
        },
      })
      if (outcome && outcome.skippedDirty.length > 0 && contextKeyRef.current === deleteContextKey) {
        const dirtyRefs = new Set(outcome.skippedDirty.map((item) => item.fullRef))
        setResult((prev) => (prev ? markDirtyWorktreeCandidates(prev, dirtyRefs) : prev))
      }
      hasOutcome = outcome !== null
    } finally {
      deletingRef.current = false
      setDeleting(false)
      if ((anyDeleted || pendingRescanRef.current || hasOutcome) && contextKeyRef.current === deleteContextKey) {
        pendingRescanRef.current = false
        setScanSeq((n) => n + 1)
      }
    }
  }

  return (
    <ViewFrame
      className="og-cleanup"
      title={
        <div className="og-cleanup__header-title" data-testid="branch-cleanup-view">
          <Trash2 className="og-cleanup__header-icon" aria-hidden />
          <span>Clean up merged branches</span>
          <FilterableSelect
            aria-label="Target branch"
            data-testid="cleanup-target-select"
            className="og-cleanup__target-select"
            value={selectedTarget}
            placeholder="Choose target branch…"
            options={branchOptions}
            filterPlaceholder="Filter target branch…"
            disabled={deleting}
            onChange={(nextTarget) => openBranchCleanup(store, nextTarget)}
          />
        </div>
      }
      onBack={() => store.getState().closeView()}
      actions={
        <>
          {remotes.length > 0 && (
            <Button
              size="sm"
              disabled={scanning || deleting}
              data-testid="cleanup-fetch"
              data-tip="Fetch all remotes and prune deleted remote-tracking branches"
              onClick={() => void handleFetchAndRescan()}
            >
              Fetch &amp; prune
            </Button>
          )}
          <Button
            size="sm"
            disabled={!selectedTarget || scanning || deleting}
            data-testid="cleanup-rescan"
            onClick={() => setScanSeq((n) => n + 1)}
          >
            <RefreshCw className="og-btn__icon" aria-hidden />
            Rescan
          </Button>
        </>
      }
    >
      {!selectedTarget ? (
        <div className="og-cleanup__landing" data-testid="cleanup-choose-target">
          <div className="og-cleanup__landing-card">
            <div className="og-cleanup__landing-icon" aria-hidden>
              <Trash2 />
            </div>
            <h2 className="og-cleanup__landing-title">Choose a target branch</h2>
            <p className="og-cleanup__landing-desc">
              List every local and remote branch whose commits are already included in the target branch — whether merged directly, rebased or cherry-picked (matching patch ID), or squash-merged. Nothing is deleted until you select branches and confirm.
            </p>
            <FilterableSelect
              aria-label="Choose target branch"
              data-testid="cleanup-initial-target-select"
              className="og-cleanup__landing-select"
              value=""
              placeholder="Choose a target branch…"
              options={branchOptions}
              filterPlaceholder="Filter branches…"
              onChange={(nextTarget) => openBranchCleanup(store, nextTarget)}
            />
            {quickPicks.length > 0 && (
              <div className="og-cleanup__quick-picks">
                <span className="og-cleanup__quick-label">Quick pick:</span>
                {quickPicks.map((name) => (
                  <Button
                    key={name}
                    size="sm"
                    variant="outline"
                    data-testid="cleanup-quick-pick"
                    data-branch={name}
                    onClick={() => openBranchCleanup(store, name)}
                  >
                    {name}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="og-cleanup__content">
          <div className="og-cleanup__toolbar" data-testid="cleanup-toolbar">
            <SegmentedControl
              label="Branch location scope"
              value={scope}
              onChange={setScope}
              options={[
                { value: 'all', label: `All (${allBranches.length})` },
                { value: 'local', label: `Local (${localCount})` },
                { value: 'remote', label: `Remote (${remoteCount})` },
              ]}
            />
            <div className="og-cleanup__search-wrap">
              <Search className="og-cleanup__search-icon" aria-hidden />
              <input
                type="search"
                className="og-input og-cleanup__search"
                aria-label="Filter merged branches"
                placeholder="Filter branches…"
                data-testid="cleanup-filter"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <label
              className="og-check og-cleanup__worktree-toggle"
              data-tip="Allow selecting merged branches checked out in other linked worktrees. Deleting them also removes their worktree directories from disk (clean worktrees only)."
            >
              <input
                type="checkbox"
                className="og-check__input"
                data-testid="cleanup-include-worktrees"
                checked={includeWorktrees}
                disabled={deleting}
                onChange={(event) => handleToggleIncludeWorktrees(event.target.checked)}
              />
              <span>Include branches in worktrees</span>
            </label>
            <div className="og-cleanup__toolbar-actions">
              {selection.total > 0 && (
                <span className="og-cleanup__selection-info" data-testid="cleanup-selection-count">
                  {countLabel(selection.total, 'selected')}
                  {selection.worktrees > 0 && ` (${countLabel(selection.worktrees, 'worktree')})`}
                  <button
                    type="button"
                    className="og-link"
                    disabled={deleting}
                    onClick={() => setSelectedRefs(new Set())}
                  >
                    Clear
                  </button>
                </span>
              )}
              <Button
                variant="danger"
                size="sm"
                disabled={selection.total === 0 || deleting}
                data-testid="cleanup-delete-btn"
                onClick={() => void handleDelete()}
              >
                <Trash2 className="og-btn__icon" aria-hidden />
                {deleting
                  ? 'Deleting…'
                  : selection.total > 0
                    ? `Delete ${countLabel(selection.total, 'branch', 'branches')}…`
                    : 'Delete selected'}
              </Button>
            </div>
          </div>

          <div className="og-cleanup__table-wrap">
            {scanning && !result ? (
              <div className="og-loading" data-testid="cleanup-loading">
                <Spinner />
                <span>Scanning branches against {selectedTarget}…</span>
              </div>
            ) : scanError ? (
              <EmptyState title="Could not scan branches">{scanError}</EmptyState>
            ) : result && result.branches.length === 0 ? (
              <EmptyState title="No merged branches found">
                All other local and remote branches have commits not yet included in {selectedTarget}.
              </EmptyState>
            ) : visibleRows.length === 0 ? (
              <EmptyState title="No branches match the current filter" />
            ) : (
              <table className="og-cleanup__table" data-testid="cleanup-table">
                <thead>
                  <tr>
                    <th className="og-cleanup__col-check">
                      <input
                        ref={selectAllRef}
                        type="checkbox"
                        className="og-check__input"
                        aria-label="Select all deletable branches"
                        data-testid="cleanup-select-all"
                        checked={allVisibleBulkSelected}
                        disabled={bulkSelectableVisible.length === 0 || deleting}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th className="og-cleanup__col-branch">
                      <SortHeader column="name" label="Branch" sort={sort} onToggle={toggleSort} />
                    </th>
                    <th className="og-cleanup__col-location">
                      <SortHeader column="location" label="Location" sort={sort} onToggle={toggleSort} />
                    </th>
                    <th className="og-cleanup__col-match">
                      <SortHeader column="match" label="Match" sort={sort} onToggle={toggleSort} />
                    </th>
                    <th className="og-cleanup__col-commit">Last commit</th>
                    <th className="og-cleanup__col-date">
                      <SortHeader column="date" label="Updated" sort={sort} onToggle={toggleSort} />
                    </th>
                    <th className="og-cleanup__col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((item) => {
                    const deletable = isBranchDeletable(item, deletabilityOptions)
                    const checked = selectedRefs.has(item.fullRef)
                    const disabledReason = disabledCheckboxReason(item, includeWorktrees)
                    const worktreeLabel = item.worktreeName ?? item.worktreePath
                    return (
                      <tr
                        key={item.fullRef}
                        className={cx(
                          'og-cleanup__row',
                          checked && 'og-cleanup__row--selected',
                          !deletable && 'og-cleanup__row--locked',
                        )}
                        data-testid="cleanup-row"
                        data-branch={item.name}
                        data-kind={item.isRemote ? 'remote' : 'local'}
                        data-match={item.matchKind}
                        data-deletable={deletable ? 'true' : 'false'}
                        data-worktree={item.worktreePath ? 'true' : undefined}
                        data-worktree-dirty={item.worktreeDirty ? 'true' : undefined}
                        onClick={(event) => {
                          if ((event.target as Element).closest('input, button')) return
                          toggleRow(item)
                        }}
                      >
                        <td className="og-cleanup__col-check">
                          <input
                            type="checkbox"
                            className="og-check__input"
                            aria-label={`Select ${item.name}`}
                            data-testid="cleanup-row-checkbox"
                            checked={checked}
                            disabled={!deletable || deleting}
                            title={disabledReason}
                            onChange={() => toggleRow(item)}
                          />
                        </td>
                        <td className="og-cleanup__col-branch">
                          <div className="og-cleanup__branch-cell">
                            <span className="og-cleanup__branch-icon" aria-hidden>
                              {item.isRemote ? <Cloud /> : <GitBranch />}
                            </span>
                            <span className="og-cleanup__branch-name og-truncate" title={item.name}>
                              {item.name}
                            </span>
                            {item.isCurrent && (
                              <span
                                className="og-badge og-badge--accent"
                                data-tip="Currently checked out — switch branches before deleting"
                              >
                                Current
                              </span>
                            )}
                            {item.worktreePath && (
                              <span
                                className="og-badge og-badge--warning"
                                data-tip={
                                  item.worktreeIsMain
                                    ? `Checked out in the main worktree "${worktreeLabel}" — cannot remove the main worktree`
                                    : includeWorktrees && !item.worktreeLocked
                                      ? `Checked out in worktree "${worktreeLabel}" (${item.worktreePath}) — deleting will also remove this worktree`
                                      : `Checked out in worktree "${worktreeLabel}" (${item.worktreePath})`
                                }
                              >
                                {item.worktreeIsMain ? 'Main worktree' : 'In worktree'}
                              </span>
                            )}
                            {item.worktreeLocked && (
                              <span
                                className="og-badge og-badge--danger"
                                data-tip={`Worktree "${worktreeLabel}" is locked and cannot be removed without forcing`}
                              >
                                Locked
                              </span>
                            )}
                            {item.worktreeDirty && (
                              <span
                                className="og-badge og-badge--danger"
                                data-testid="cleanup-dirty-badge"
                                data-tip={`Worktree "${worktreeLabel}" has uncommitted or untracked changes and will be skipped during cleanup`}
                              >
                                Dirty worktree
                              </span>
                            )}
                            {item.isTargetCounterpart && (
                              <span
                                className="og-badge"
                                data-tip={
                                  item.isRemote
                                    ? `Upstream counterpart of ${selectedTarget} — excluded from Select All for safety`
                                    : `Local counterpart tracking ${selectedTarget} — excluded from Select All for safety`
                                }
                              >
                                {item.isRemote ? 'Target upstream' : 'Target local'}
                              </span>
                            )}
                            {item.isDefaultBranch && !item.isTargetCounterpart && (
                              <span
                                className="og-badge"
                                data-tip={
                                  defaultBranchOverride && item.shortName === defaultBranchOverride
                                    ? 'Repository default branch (override) — excluded from Select All for safety'
                                    : 'Repository default branch — excluded from Select All for safety'
                                }
                              >
                                Default
                              </span>
                            )}
                            {item.gone && (
                              <span className="og-badge og-badge--danger" data-tip="Remote tracking branch no longer exists">
                                Gone
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="og-cleanup__col-location">
                          <span className="og-cleanup__location">{item.isRemote ? `Remote (${item.remote ?? ''})` : 'Local'}</span>
                        </td>
                        <td className="og-cleanup__col-match">
                          <span
                            className={cx('og-badge', `og-cleanup__match--${item.matchKind}`)}
                            data-tip={matchKindDescription(item, result?.target ?? selectedTarget)}
                          >
                            {matchKindLabel(item.matchKind)}
                          </span>
                        </td>
                        <td className="og-cleanup__col-commit">
                          <div className="og-cleanup__commit-cell">
                            <span className="og-cleanup__sha mono">{shortSha(item.sha)}</span>
                            <span className="og-cleanup__summary og-truncate" title={item.summary}>
                              {item.summary}
                            </span>
                            {item.authorName && <span className="og-cleanup__author og-truncate">{item.authorName}</span>}
                          </div>
                        </td>
                        <td className="og-cleanup__col-date">
                          <span className="og-cleanup__date" data-tip={item.commitDate ? fullDateTime(item.commitDate) : undefined}>
                            {item.commitDate ? relativeTime(item.commitDate, now) : '—'}
                          </span>
                        </td>
                        <td className="og-cleanup__col-actions">
                          <IconButton
                            icon={GitCompareArrows}
                            size="sm"
                            label={`Compare ${item.name} with ${result?.target ?? selectedTarget}`}
                            tip={`Compare with ${result?.target ?? selectedTarget}`}
                            data-testid="cleanup-compare-btn"
                            onClick={() => openBranchCompare(store, result?.target ?? selectedTarget, item.name)}
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>

          {result && (
            <footer className="og-cleanup__footer" data-testid="cleanup-footer">
              <span>
                {countLabel(result.branches.length, 'merged branch', 'merged branches')} ({localCount} local, {remoteCount} remote) out of {result.totalChecked} checked against {result.target} ({shortSha(result.targetSha)})
              </span>
              {hasLockedRows ? (
                <span className="og-faint">
                  {!includeWorktrees && hasRemovableWorktreeRows
                    ? 'Enable "Include branches in worktrees" to clean up branches checked out in linked worktrees.'
                    : 'Checked-out, main-worktree, and locked-worktree branches cannot be deleted directly.'}
                </span>
              ) : (
                includeWorktrees &&
                hasRemovableWorktreeRows && (
                  <span className="og-faint">
                    Removed worktree directories and registrations are not restored on Undo.
                  </span>
                )
              )}
            </footer>
          )}
        </div>
      )}
    </ViewFrame>
  )
}
