import { useEffect, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { buildHunkPatch, regroupHunks, type FileDiff, type LineSelection } from '@opengit/core'
import { Columns2, Ellipsis, ExternalLink, FileText, FoldVertical, History, Pilcrow, Rows3, SquarePen, Users, WrapText } from 'lucide-react'
import { api, errorMessage } from '@renderer/api/client'
import { DiffFileList } from '@renderer/components/diff/DiffFileList'
import { DiffView } from '@renderer/components/diff/DiffView'
import type { HunkActions } from '@renderer/components/diff/diffTypes'
import { useApp } from '@renderer/state/appStore'
import { applyPatch } from '@renderer/state/actions'
import { fileMenu } from '@renderer/state/actions/fileMenus'
import { useRepo, useRepoStore, type CenterView, type DiffTarget } from '@renderer/state/repoStore'
import { openMenuAt } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { ViewFrame } from './RepoView'
import { shortSha } from '@renderer/util/format'
import { cx } from '@renderer/util/cx'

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
      return `${shortSha(target.sha)} compared with the working directory`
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
  extras,
  onOpen,
  onEdit,
  editing,
  diffControls = true,
}: {
  path?: string
  rev?: string
  extras?: ReactNode
  onOpen: (view: CenterView) => void
  /** Start editing the working tree's file in place; without it, a view of the file is opened for editing. */
  onEdit?: () => void
  /** The file is being edited already, or cannot be. */
  editing?: boolean
  /** Whether these are choices about a diff. A whole file has no layout, word diff or whitespace to ignore. */
  diffControls?: boolean
}) {
  const store = useRepoStore()
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const more = (event: ReactMouseEvent<HTMLElement>) => {
    if (!path) return
    const rect = event.currentTarget.getBoundingClientRect()
    const file = store.getState().status?.files.find((item) => item.path === path)
    if (file) openMenuAt(rect.left, rect.bottom + 2, fileMenu(store, file, 'unstaged'))
  }
  return (
    <>
      {extras}
      {diffControls && (
        <>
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

type HunkVerb = 'Stage' | 'Discard'

/** A diff of the working tree, a commit, a range of commits or a stash. */
export function DiffPage({ target, path, title }: { target: DiffTarget; path?: string; title?: string }) {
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
  const [chosenVerb, setChosenVerb] = useState<HunkVerb>('Stage')

  // Another diff asked for: nothing of the one before is shown while it is read.
  useEffect(() => {
    setFiles(null)
  }, [repoPath, target, path, ignoreWhitespace, contextLines, wholeFile])

  // Read again whenever the working tree changes too. What is shown stays until the new reading is
  // in, so that a change elsewhere in the repository does not take the diff away and bring it back
  // scrolled to its top with nothing picked.
  useEffect(() => {
    let cancelled = false
    setError('')
    const filter = { ...(path ? { path } : {}), ignoreWhitespace, contextLines: wholeFile ? WHOLE_FILE_CONTEXT : contextLines }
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
          return stash ? api.git.diffBetween(repoPath, stash.baseSha, stash.sha, filter) : Promise.resolve([])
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
  }, [repoPath, target, path, stashes, status, ignoreWhitespace, contextLines, wholeFile])

  const workingTree = target.kind === 'unstaged' || target.kind === 'staged' || target.kind === 'worktree'
  // The commit whose files are shown, so that viewing, blaming or editing a file starts from it.
  const rev = target.kind === 'commit' ? target.sha : target.kind === 'range' ? target.to : undefined
  const verb: HunkActions['verb'] = target.kind === 'staged' ? 'Unstage' : chosenVerb
  // With one file and none chosen, that one is shown: the list to choose from is only there for more.
  const file = files?.find((item) => item.path === selectedPath) ?? (files?.length === 1 && !path ? files[0] : null)
  // A file shown whole is staged and discarded by the hunks the hunk view would show, which the view numbers too.
  const hunksOf = (shown: FileDiff): FileDiff => (wholeFile ? { ...shown, hunks: regroupHunks(shown.hunks, contextLines) } : shown)

  const apply = (patchFile: FileDiff, hunks: number[], lines: LineSelection[] = []) => {
    // Staging applies the patch to the file as it was; unstaging and discarding apply it in reverse to the
    // file as it is with every change, so the changes left alone must be in it as they are now.
    const patch = buildHunkPatch(hunksOf(patchFile), hunks, lines, { mirror: verb !== 'Stage' })
    // Nothing selected: an empty patch is not an error, it is a no-op.
    if (!patch.trim()) return Promise.resolve()
    if (verb === 'Unstage') return applyPatch(store, patch, { title: 'Unstage', cached: true, reverse: true })
    if (verb === 'Discard') return applyPatch(store, patch, { title: 'Discard', reverse: true })
    return applyPatch(store, patch, { title: 'Stage', cached: true })
  }

  const untracked = file ? (status?.files.find((item) => item.path === file.path)?.untracked ?? false) : false
  // A truncated diff can end in a partial hunk, so it must not be staged or discarded from.
  // Untracked files can only be staged: discarding would mean deleting them.
  // A type change is a deletion and a creation in git's eyes: it is staged or discarded whole, never in parts.
  const actionable = workingTree && file !== null && !file.truncated && file.status !== 'typechange'
  // A line selection names its hunk too, as `buildHunkPatch` requires.
  const hunkActions: HunkActions | undefined =
    actionable && file
      ? {
          verb: untracked ? 'Stage' : verb,
          onHunk: (hunkIndex) => void apply(file, [hunkIndex]),
          onLines: (selection) => void apply(file, [selection.hunk], [selection]),
        }
      : undefined

  const chooseVerb =
    workingTree && target.kind !== 'staged' && !untracked ? (
      <SegmentedControl
        label="Hunk actions"
        value={chosenVerb}
        onChange={setChosenVerb}
        options={[
          { value: 'Stage', label: 'Stage', tip: 'Staging a hunk adds it to the index' },
          { value: 'Discard', label: 'Discard', tip: 'Discarding a hunk reverts it in the working tree' },
        ]}
      />
    ) : undefined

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
        file={file}
        layout={diffLayout === 'split' ? 'split' : 'inline'}
        wordDiff={wordDiff}
        wholeFileContext={wholeFile ? contextLines : undefined}
        wrap={diffWordWrap}
        hunkActions={hunkActions}
        loadImage={(blob) => api.git.imageDataUrl(repoPath, blob)}
      />
    )
  }

  return (
    <ViewFrame
      className="og-diffpage"
      title={
        <span className="mono og-truncate" data-testid="diff-title">
          {title ?? describeTarget(target)}
          {file && path ? ` — ${file.path}` : ''}
        </span>
      }
      onBack={() => store.getState().closeView()}
      actions={<DiffToolbar path={file?.path} rev={rev} extras={chooseVerb} onOpen={(view) => store.getState().openView(view)} />}
      aside={files && files.length > 1 ? <DiffFileList files={files} selected={selectedPath} onSelect={setSelectedPath} /> : undefined}
    >
      {main}
    </ViewFrame>
  )
}
