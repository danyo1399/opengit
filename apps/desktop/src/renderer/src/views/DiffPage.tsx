import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { buildHunkPatch, regroupHunks, type FileDiff, type LineSelection } from '@opengit/core'
import { ArrowDown, ArrowUp, Columns2, Ellipsis, ExternalLink, FileText, FoldVertical, History, Pilcrow, RotateCcw, Rows3, Search, SquarePen, Users, WrapText } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { DiffFileList, DiffStatusIcon } from '@renderer/components/diff/DiffFileList'
import { DiffView } from '@renderer/components/diff/DiffView'
import { INITIAL_DIFF_FIND_STATE, type DiffFindState } from '@renderer/components/diff/diffSearch'
import type { DiffViewHandle, HunkActions } from '@renderer/components/diff/diffTypes'
import { useBlobContextLines } from '@renderer/components/diff/useBlobContextLines'
import { useApp } from '@renderer/state/appStore'
import { applyPatch, discardPaths, stagePaths, unstagePaths } from '@renderer/state/actions'
import { addDiffSelectionToChat } from '@renderer/state/actions/chatContext'
import { commitFileMenu, commitFolderMenu, toolbarFileMenu } from '@renderer/state/actions/fileMenus'
import { useRepo, useRepoStore, type CenterView, type DiffTarget } from '@renderer/state/repoStore'
import { openContextMenu, openMenuAt } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl, shortcutLabel } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'
import { baseName, dirName, shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'
import { resolveDiffHeaderPath } from '@renderer/util/diff'
import { joinPath } from '@renderer/util/paths'

/** Name shown above a diff. */
export function describeTarget(target: DiffTarget): string {
  switch (target.kind) {
    case 'unstaged':
      return 'Unstaged changes'
    case 'staged':
      return 'Staged changes'
    case 'worktree':
      return 'All uncommitted changes'
    case 'commit':
      return `Changes in ${shortSha(target.sha)}`
    case 'range':
      return target.title
    case 'againstWorktree':
      return `${target.label ?? shortSha(target.sha)} compared with the working directory`
    case 'stash':
      return `Changes in stash@{${target.index}}`
  }
}

/** Lines of context asked of git for a diff of the whole file: more than any file it diffs has. */
export const WHOLE_FILE_CONTEXT = 1_000_000

/** Controls shared by the diff views: layout, word diff, and ways to open or inspect the file. */
export function DiffToolbar({
  path,
  rev,
  side,
  extras,
  onOpen,
  onEdit,
  editing,
  diffControls = true,
  onPreviousChange,
  onNextChange,
  canNavigateChanges = false,
  onToggleFind,
  findOpen = false,
  canFind = false,
}: {
  path?: string
  rev?: string
  side?: 'staged' | 'unstaged'
  extras?: ReactNode
  onOpen: (view: CenterView) => void
  /** Start editing the working tree's file in place; without it, a view of the file is opened for editing. */
  onEdit?: () => void
  /** The file is being edited already, or cannot be. */
  editing?: boolean
  /** Whether these are choices about a diff. A whole file has no layout, word diff or whitespace to ignore. */
  diffControls?: boolean
  /** Jump to the previous change in the diff. */
  onPreviousChange?: () => void
  /** Jump to the next change in the diff. */
  onNextChange?: () => void
  /** Whether the diff currently has changes to step through. */
  canNavigateChanges?: boolean
  /** Toggle the in-diff find bar. */
  onToggleFind?: () => void
  /** Whether the in-diff find bar is currently open. */
  findOpen?: boolean
  /** Whether the current diff supports text search. */
  canFind?: boolean
}) {
  const store = useRepoStore()
  const platform = useApp((state) => state.info?.platform)
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const more = (event: ReactMouseEvent<HTMLElement>) => {
    if (!path) return
    const rect = event.currentTarget.getBoundingClientRect()
    openMenuAt(rect.left, rect.bottom + 2, toolbarFileMenu(store, path, side))
  }
  return (
    <>
      {extras}
      {diffControls && (
        <>
          {onPreviousChange && onNextChange && (
            <span className="og-diff-nav">
              <IconButton
                icon={ArrowUp}
                label="Previous change"
                tip="Previous change"
                disabled={!canNavigateChanges}
                data-testid="diff-prev-change"
                onClick={onPreviousChange}
              />
              <IconButton
                icon={ArrowDown}
                label="Next change"
                tip="Next change"
                disabled={!canNavigateChanges}
                data-testid="diff-next-change"
                onClick={onNextChange}
              />
            </span>
          )}
          <SegmentedControl
            label="Diff layout"
            value={settings.diffLayout}
            onChange={(value) => void updateSettings({ diffLayout: value })}
            options={[
              { value: 'hunk', icon: FoldVertical, tip: 'Hunk view: only the changes and the lines around them' },
              { value: 'inline', icon: Rows3, tip: 'Inline view: the whole file, with the changes in place' },
              { value: 'split', icon: Columns2, tip: 'Split view: the whole file, before and after side by side' },
            ]}
          />
          <IconButton
            icon={Pilcrow}
            label="Ignore whitespace"
            tip="Ignore whitespace changes, leading and trailing included"
            active={settings.ignoreWhitespace}
            aria-pressed={settings.ignoreWhitespace}
            onClick={() => void updateSettings({ ignoreWhitespace: !settings.ignoreWhitespace })}
          />
          <IconButton
            icon={WrapText}
            label="Word wrap"
            tip="Wrap long lines instead of scrolling sideways"
            active={settings.diffWordWrap}
            aria-pressed={settings.diffWordWrap}
            onClick={() => void updateSettings({ diffWordWrap: !settings.diffWordWrap })}
          />
          <button
            type="button"
            className={cx('og-chip', settings.wordDiff && 'og-chip--active')}
            aria-pressed={settings.wordDiff}
            data-tip="Highlight the words that changed within a line"
            onClick={() => void updateSettings({ wordDiff: !settings.wordDiff })}
          >
            Word diff
          </button>
          {onToggleFind && (
            <IconButton
              icon={Search}
              label="Find in diff"
              tip={`Find in diff (${shortcutLabel('Mod+F', platform ?? 'linux')})`}
              active={findOpen}
              aria-pressed={findOpen}
              disabled={!canFind}
              data-testid="diff-find-toggle"
              onClick={onToggleFind}
            />
          )}
        </>
      )}
      {path && (
        <>
          <IconButton
            icon={FileText}
            label="View file"
            tip={rev ? 'View the whole file as it is in this commit' : 'View the whole file in the working tree'}
            onClick={() => onOpen({ kind: 'file', path, rev })}
          />
          <IconButton icon={Users} label="Blame" onClick={() => onOpen({ kind: 'blame', path, rev })} />
          <IconButton icon={History} label="File history" onClick={() => onOpen({ kind: 'history', path })} />
          {!editing && (
            <Button size="sm" icon={SquarePen} onClick={onEdit ?? (() => onOpen({ kind: 'file', path, editing: true }))} data-testid="edit-file">
              {/* Seen at another commit, it is the working tree's file that can be edited. */}
              {rev ? 'Edit in working directory' : 'Edit this file'}
            </Button>
          )}
          {!rev && (
            <IconButton
              icon={ExternalLink}
              label="Open in editor"
              tip="Open in the editor set in preferences"
              onClick={() => void api.app.openInEditor(store.getState().path, path, settings.editor)}
            />
          )}
          {!rev && <IconButton icon={Ellipsis} label="More file actions" onClick={more} />}
        </>
      )}
    </>
  )
}

function DiffPath({ path }: { path: string }) {
  const dir = dirName(path)
  const name = baseName(path)
  return (
    <>
      {dir && <span className="og-diffpage__dir">{dir}/</span>}
      {name}
    </>
  )
}

/** A diff of the working tree, a commit, a range of commits or a stash. */
export function DiffPage({ target, path, oldPath, title, line }: { target: DiffTarget; path?: string; oldPath?: string; title?: string; line?: number }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const status = useRepo((state) => state.status)
  const stashes = useRepo((state) => state.stashes)
  const { diffLayout, wordDiff, ignoreWhitespace, contextLines, diffWordWrap } = useApp((state) => state.settings)
  // Inline and split show the whole file; the hunk view only the changes and the lines around them.
  const wholeFile = diffLayout !== 'hunk'
  const [files, setFiles] = useState<FileDiff[] | null>(null)
  const [error, setError] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(path ?? null)
  const [changeCount, setChangeCount] = useState(0)
  const [findState, setFindState] = useState<DiffFindState>(INITIAL_DIFF_FIND_STATE)
  const diffRef = useRef<DiffViewHandle>(null)

  // Another diff asked for: nothing of the one before is shown while it is read.
  useEffect(() => {
    setFiles(null)
  }, [repoPath, target, path, oldPath, ignoreWhitespace, contextLines, wholeFile])

  // Read again whenever the working tree changes too. What is shown stays until the new reading is
  // in, so that a change elsewhere in the repository does not take the diff away and bring it back
  // scrolled to its top with nothing picked.
  useEffect(() => {
    let cancelled = false
    setError('')
    const pathFilter = path ? (oldPath && oldPath !== path ? { paths: [oldPath, path] } : { path }) : {}
    const filter = { ...pathFilter, ignoreWhitespace, contextLines: wholeFile ? WHOLE_FILE_CONTEXT : contextLines }
    const load = (): Promise<FileDiff[]> => {
      switch (target.kind) {
        case 'unstaged':
        case 'staged':
        case 'worktree':
          return api.git.diffWorkingTree(repoPath, target.kind, filter)
        case 'commit':
          return api.git.diffCommit(repoPath, target.sha, { ...filter, parent: target.parent })
        case 'range':
          return api.git.diffBetween(repoPath, target.from, target.to, filter)
        case 'againstWorktree':
          return api.git.diffAgainstWorkingTree(repoPath, target.sha, filter)
        case 'stash': {
          const stash = stashes.find((item) => item.index === target.index)
          if (!stash) return Promise.resolve([])
          if (!stash.untracked) return api.git.diffBetween(repoPath, stash.baseSha, stash.sha, filter)
          return Promise.all([
            api.git.diffBetween(repoPath, stash.baseSha, stash.sha, filter),
            api.git.diffCommit(repoPath, `${stash.sha}^3`, filter).catch(() => []),
          ]).then(([tracked, untracked]) => [...tracked, ...untracked])
        }
      }
    }
    // Git leaves untracked files out of every diff, so one is diffed against nothing instead.
    const includeUntracked = (result: FileDiff[]): Promise<FileDiff[]> =>
      result.length === 0 && path && status?.files.some((item) => item.path === path && item.untracked)
        ? api.git.diffUntracked(repoPath, path)
        : Promise.resolve(result)
    void load()
      .then(includeUntracked)
      .then((result) => {
        if (!cancelled) setFiles(result)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause))
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, target, path, oldPath, stashes, status, ignoreWhitespace, contextLines, wholeFile])

  const workingTree = target.kind === 'unstaged' || target.kind === 'staged' || target.kind === 'worktree'
  // The commit whose files are shown, so that viewing, blaming or editing a file starts from it.
  const rev = target.kind === 'commit' ? target.sha : target.kind === 'range' ? target.to : undefined
  const mode: HunkActions['mode'] = target.kind === 'staged' ? 'unstage' : 'stage'
  // With one file and none chosen, that one is shown: the list to choose from is only there for more.
  const file = files?.find((item) => item.path === selectedPath) ?? (files?.length === 1 && !path ? files[0] : null)
  const blobContext = useBlobContextLines(repoPath, file, !wholeFile)
  // A file shown whole is staged and discarded by the hunks the hunk view would show, which the view numbers too.
  const hunksOf = (shown: FileDiff): FileDiff => (wholeFile ? { ...shown, hunks: regroupHunks(shown.hunks, contextLines) } : shown)

  const apply = (patchFile: FileDiff, verb: 'Stage' | 'Unstage' | 'Discard', hunks: number[], lines: LineSelection[] = []) => {
    // Staging applies the patch to the file as it was; unstaging and discarding apply it in reverse to the
    // file as it is with every change, so the changes left alone must be in it as they are now.
    const patch = buildHunkPatch(hunksOf(patchFile), hunks, lines, { mirror: verb !== 'Stage' })
    // Nothing selected: an empty patch is not an error, it is a no-op.
    if (!patch.trim()) return Promise.resolve()
    if (verb === 'Unstage') return applyPatch(store, patch, { title: 'Unstage', cached: true, reverse: true })
    if (verb === 'Discard') return applyPatch(store, patch, { title: 'Discard', reverse: true })
    return applyPatch(store, patch, { title: 'Stage', cached: true })
  }

  const statusFile = file ? status?.files.find((item) => item.path === file.path) : undefined
  const untracked = statusFile?.untracked ?? false
  // A truncated diff can end in a partial hunk, so it must not be staged or discarded from.
  // Untracked files can only be staged: discarding would mean deleting them.
  // A type change is a deletion and a creation in git's eyes: it is staged or discarded whole, never in parts.
  const actionable = workingTree && file !== null && !file.truncated && file.status !== 'typechange'
  // A line selection names its hunk too, as `buildHunkPatch` requires.
  const hunkActions: HunkActions | undefined =
    actionable && file
      ? {
          mode,
          onHunk: (hunkIndex) => void apply(file, mode === 'unstage' ? 'Unstage' : 'Stage', [hunkIndex]),
          onLines: (selections) =>
            void apply(
              file,
              mode === 'unstage' ? 'Unstage' : 'Stage',
              selections.map((item) => item.hunk),
              selections,
            ),
          ...(mode === 'stage' && !untracked
            ? {
                onDiscardHunk: (hunkIndex) => void apply(file, 'Discard', [hunkIndex]),
                onDiscardLines: (selections) =>
                  void apply(
                    file,
                    'Discard',
                    selections.map((item) => item.hunk),
                    selections,
                  ),
              }
            : {}),
        }
      : undefined

  let fileActions: ReactNode
  if (workingTree && file && statusFile) {
    if (target.kind === 'staged' && statusFile.staged) {
      fileActions = (
        <Button
          size="sm"
          className="og-diffpage__file-btn og-diffpage__file-btn--unstage"
          data-testid="diff-unstage-file"
          onClick={() => void unstagePaths(store, [file.path])}
        >
          Unstage File
        </Button>
      )
    } else if ((target.kind === 'unstaged' || target.kind === 'worktree') && (statusFile.unstaged || statusFile.untracked)) {
      fileActions = (
        <span className="og-diffpage__file-actions">
          <IconButton
            icon={RotateCcw}
            label="Discard file changes"
            tip="Discard all changes in this file"
            data-testid="diff-discard-file"
            onClick={() => void discardPaths(store, [file.path])}
          />
          <Button
            size="sm"
            className="og-diffpage__file-btn og-diffpage__file-btn--stage"
            data-testid="diff-stage-file"
            onClick={() => void stagePaths(store, [file.path])}
          >
            Stage File
          </Button>
        </span>
      )
    }
  }

  const canNavigateChanges = Boolean(file && !file.binary && !file.isImage && changeCount > 0)
  const canFind = Boolean(file && !file.binary && !file.isImage && file.hunks.length > 0)

  let main: ReactNode
  if (error) {
    main = <EmptyState title="The diff could not be loaded">{error}</EmptyState>
  } else if (!files) {
    main = <EmptyState title="Loading…" />
  } else if (files.length === 0) {
    main = <EmptyState title="No changes" />
  } else if (!file) {
    main = <EmptyState title="Choose a file">Select a file from the list to see its changes.</EmptyState>
  } else {
    main = (
      <DiffView
        ref={diffRef}
        file={file}
        layout={diffLayout === 'split' ? 'split' : 'inline'}
        wordDiff={wordDiff}
        wholeFileContext={wholeFile ? contextLines : undefined}
        contextLines={wholeFile ? undefined : blobContext}
        wrap={diffWordWrap}
        hunkActions={hunkActions}
        loadImage={async (blob) => {
          const fromGit = await api.git.imageDataUrl(repoPath, blob)
          if (fromGit) return fromGit
          if (
            (target.kind === 'unstaged' || target.kind === 'worktree' || target.kind === 'againstWorktree') &&
            blob === file.newSha
          ) {
            return api.app.readImage(joinPath(repoPath, file.path))
          }
          return null
        }}
        onChangeCount={setChangeCount}
        onAddToChat={(selection) => addDiffSelectionToChat(store, { file, target, selection })}
        findShortcuts
        findState={findState}
        onFindStateChange={setFindState}
        targetLine={line}
      />
    )
  }

  const { displayPath, renamedFrom, tip: pathTip } = resolveDiffHeaderPath({ path, oldPath, file })
  const prefix = path ? (title ?? (workingTree ? undefined : describeTarget(target))) : (title ?? describeTarget(target))

  return (
    <ViewFrame
      className="og-diffpage"
      title={
        <span className="og-diffpage__title" data-testid="diff-title">
          {file && path && <DiffStatusIcon status={file.status} />}
          <span className="mono og-truncate" data-tip={pathTip} data-testid="diff-title-path">
            {prefix && (path ? <span className="og-faint">{prefix} — </span> : prefix)}
            {displayPath &&
              (renamedFrom ? (
                <>
                  <DiffPath path={renamedFrom} />
                  <span className="og-faint"> → </span>
                  <DiffPath path={displayPath} />
                </>
              ) : (
                <DiffPath path={displayPath} />
              ))}
          </span>
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={
        <DiffToolbar
          path={file?.path}
          rev={rev}
          side={target.kind === 'staged' ? 'staged' : 'unstaged'}
          extras={fileActions}
          onPreviousChange={() => diffRef.current?.stepChange('previous')}
          onNextChange={() => diffRef.current?.stepChange('next')}
          canNavigateChanges={canNavigateChanges}
          onToggleFind={() => diffRef.current?.toggleFind()}
          findOpen={findState.open && canFind}
          canFind={canFind}
          onOpen={(view) => store.getState().openView(view)}
        />
      }
      aside={
        !path && files && files.length > 1 ? (
          <DiffFileList
            files={files}
            selected={selectedPath}
            onSelect={setSelectedPath}
            onFileContextMenu={(entry, event) => openContextMenu(event, commitFileMenu(store, entry))}
            onFolderContextMenu={(folderPath, entries, event) => openContextMenu(event, commitFolderMenu(store, folderPath, entries))}
            tooltipSide="right"
          />
        ) : undefined
      }
    >
      {main}
    </ViewFrame>
  )
}
