/**
 * Working-tree file explorer panel on the right side of a repository view.
 * Shows files and folders (including git-ignored files and lazily expanded
 * ignored directories) for the active worktree/branch, supports filtering,
 * tree/path view, file creation, rename, move, copy/paste, drag-and-drop,
 * deletion, and adding/handing off files to AI chat.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import type { FileChange } from '@opengit/core'
import {
  ArrowDownAZ,
  ArrowUpRight,
  ArrowUpZA,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardPaste,
  Copy,
  Ellipsis,
  Eye,
  EyeOff,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  List,
  ListTree,
  MessageSquarePlus,
  RefreshCw,
  Regex,
  Scissors,
  Search,
  SquarePen,
  Trash2,
  TriangleAlert,
  Unlink2,
  X,
} from 'lucide-react'
import type { WorktreeEntry } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { StatusIcon } from '@renderer/panels/FileChangeRow'
import {
  addTerminal,
  copyText,
  deleteEntry,
  duplicateEntry,
  moveEntry,
  newFile,
  newFolder,
  pasteEntry,
  renameEntry,
} from '@renderer/state/actions'
import { addFileToChat, addFolderToChat, startAgentChatInFolder } from '@renderer/state/actions/chatContext'
import { openPathInDefaultApp, openWithLiveServer } from '@renderer/state/actions/liveServer'
import { tidy } from '@renderer/state/actions/menus'
import { useApp } from '@renderer/state/appStore'
import { useBranchColors } from '@renderer/state/branchColors'
import { rebasingBranch, useRepo, useRepoStore } from '@renderer/state/repoStore'
import { openMenuAt, toast, useUi, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { FileTypeIcon } from '@renderer/ui/FileTypeIcon'
import { EmptyState, SegmentedControl, Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import {
  buildWorktreeTree,
  explorerEntryTooltip,
  filterWorktreeEntries,
  rebasePath,
  symlinkTooltip,
  type ExplorerTreeFolder,
  type ExplorerTreeNode,
} from '@renderer/util/explorerTree'
import { compileFilterExpression } from '@renderer/util/fileFilter'
import { comparePaths } from '@renderer/util/fileTree'
import { baseName, countLabel, dirName } from '@renderer/util/format'
import { joinPath, samePath } from '@renderer/util/paths'
import { platform } from '@renderer/util/platform'
import { shortcutLabel } from '@renderer/ui/Misc'
import { isHtmlPath } from '@renderer/components/code/htmlUtils'
import { isRasterImagePath } from '@renderer/components/code/imageUtils'
import { useDatabase } from '@renderer/state/databaseStore'
import { isSqliteFilePath } from '@shared/sqlUtils'
import './FileExplorerPanel.css'

const VIEW_KEY = 'og.explorer.view'
const SHOW_IGNORED_KEY = 'og.explorer.showIgnored'

function readExplorerView(): 'tree' | 'path' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'path' ? 'path' : 'tree'
  } catch {
    return 'tree'
  }
}

function saveExplorerView(mode: 'tree' | 'path'): void {
  try {
    localStorage.setItem(VIEW_KEY, mode)
  } catch {
    // Preference persistence is optional.
  }
}

function readShowIgnored(): boolean {
  try {
    return localStorage.getItem(SHOW_IGNORED_KEY) !== 'false'
  } catch {
    return true
  }
}

function saveShowIgnored(show: boolean): void {
  try {
    localStorage.setItem(SHOW_IGNORED_KEY, show ? 'true' : 'false')
  } catch {
    // Preference persistence is optional.
  }
}

function statusCodeOf(file: FileChange): string {
  if (file.conflicted) return 'U'
  if (file.worktreeStatus && file.worktreeStatus !== ' ') return file.worktreeStatus
  if (file.indexStatus && file.indexStatus !== ' ') return file.indexStatus
  return ' '
}

export function FileExplorerPanel({ onClose }: { onClose: () => void }) {
  const store = useRepoStore()
  const repoPath = useRepo((state) => state.path)
  const info = useRepo((state) => state.info)
  const status = useRepo((state) => state.status)
  const branches = useRepo((state) => state.branches)
  const drafts = useRepo((state) => state.drafts)
  const view = useRepo((state) => state.view)
  const worktreeChangeSeq = useRepo((state) => state.worktreeChangeSeq)
  const colorOf = useBranchColors()

  const [rootEntries, setRootEntries] = useState<WorktreeEntry[]>([])
  const [lazyChildrenByDir, setLazyChildrenByDir] = useState<Readonly<Record<string, WorktreeEntry[]>>>({})
  const [loadingLazyDirs, setLoadingLazyDirs] = useState<ReadonlySet<string>>(new Set())
  const [openedLazy, setOpenedLazy] = useState<ReadonlySet<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('')
  const [regexMode, setRegexMode] = useState(false)
  const [viewMode, setViewMode] = useState<'tree' | 'path'>(readExplorerView)
  const [showIgnored, setShowIgnored] = useState<boolean>(readShowIgnored)
  const [descending, setDescending] = useState(false)
  const [openDirs, setOpenDirs] = useState<ReadonlySet<string>>(new Set())
  const [selected, setSelected] = useState<{ path: string; kind: 'file' | 'dir'; symlink?: boolean } | null>(null)
  const clipboard = useUi((state) => state.explorerClipboard)
  const setClipboard = useUi((state) => state.setExplorerClipboard)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const draggedRef = useRef<{ path: string; kind: 'file' | 'dir' } | null>(null)
  const loadSeqRef = useRef(0)
  const openedLazyRef = useRef<ReadonlySet<string>>(new Set())
  const prevRepoPathRef = useRef(repoPath)

  const updateOpenedLazy = useCallback((updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => {
    const next = updater(openedLazyRef.current)
    openedLazyRef.current = next
    setOpenedLazy(next)
  }, [])

  // Open every non-lazy ancestor folder of `path` so the entry is visible in tree view.
  const expandAncestors = useCallback((path: string) => {
    setOpenDirs((current) => {
      const next = new Set(current)
      let changed = false
      let slash = path.lastIndexOf('/')
      while (slash > 0) {
        const ancestor = path.slice(0, slash)
        if (!next.has(ancestor)) {
          next.add(ancestor)
          changed = true
        }
        slash = ancestor.lastIndexOf('/')
      }
      return changed ? next : current
    })
  }, [])

  const rebaseOpenDirs = useCallback((fromPath: string, toPath: string) => {
    if (fromPath === toPath) return
    setOpenDirs((current) => {
      let changed = false
      const next = new Set<string>()
      for (const dir of current) {
        const rebased = rebasePath(dir, fromPath, toPath)
        if (rebased) {
          changed = true
          next.add(rebased)
        } else {
          next.add(dir)
        }
      }
      return changed ? next : current
    })
  }, [])

  const loadEntries = useCallback(async () => {
    const token = ++loadSeqRef.current
    try {
      const nextRoot = await api.app.listWorktreeEntries(repoPath)
      if (token !== loadSeqRef.current) return

      const liveLazyDirs = new Map<string, boolean>(
        nextRoot.filter((entry) => entry.kind === 'dir' && entry.lazy).map((entry) => [entry.path, Boolean(entry.ignored)]),
      )
      const nextLazyChildren: Record<string, WorktreeEntry[]> = {}

      const byDepth = new Map<number, string[]>()
      for (const dir of openedLazyRef.current) {
        const depth = dir.split('/').length
        const list = byDepth.get(depth)
        if (list) list.push(dir)
        else byDepth.set(depth, [dir])
      }
      const depths = Array.from(byDepth.keys()).sort((a, b) => a - b)
      for (const depth of depths) {
        const dirs = (byDepth.get(depth) ?? []).filter((dir) => liveLazyDirs.has(dir))
        if (dirs.length === 0) continue
        const fetched = await Promise.all(
          dirs.map(async (dir) => [dir, await api.app.listWorktreeDirectory(repoPath, dir, { ignored: liveLazyDirs.get(dir) })] as const),
        )
        if (token !== loadSeqRef.current) return
        for (const [dir, children] of fetched) {
          nextLazyChildren[dir] = children
          for (const child of children) {
            if (child.kind === 'dir' && child.lazy) liveLazyDirs.set(child.path, Boolean(child.ignored))
          }
        }
      }

      setRootEntries(nextRoot)
      setLazyChildrenByDir(nextLazyChildren)
      setLoadingLazyDirs(new Set())
      updateOpenedLazy((current) => {
        const pruned = new Set<string>()
        for (const dir of current) {
          if (liveLazyDirs.has(dir)) pruned.add(dir)
        }
        return pruned
      })
      setError('')
    } catch (cause) {
      if (token !== loadSeqRef.current) return
      setError(errorMessage(cause))
    } finally {
      if (token === loadSeqRef.current) setLoading(false)
    }
  }, [repoPath, updateOpenedLazy])

  useEffect(() => {
    if (prevRepoPathRef.current !== repoPath) {
      prevRepoPathRef.current = repoPath
      setRootEntries([])
      setLazyChildrenByDir({})
      setLoadingLazyDirs(new Set())
      updateOpenedLazy(() => new Set())
      setOpenDirs(new Set())
      setSelected(null)
    }
    setLoading(true)
    void loadEntries()
  }, [repoPath, loadEntries, worktreeChangeSeq, updateOpenedLazy])

  // Sync selection highlight (and reveal the file in tree view) when a file is opened in FileView.
  const openFilePath = view?.kind === 'file' && !view.rev ? view.path : null
  useEffect(() => {
    if (openFilePath) {
      setSelected((current) =>
        current?.path === openFilePath && current.kind === 'file' ? current : { path: openFilePath, kind: 'file' },
      )
      expandAncestors(openFilePath)
    }
  }, [openFilePath, expandAncestors])

  const rebasing = useRepo(rebasingBranch)
  const branch = branches.find((item) => item.isLocal && (item.isCurrent || item.name === rebasing))
  const detached = status?.head.type === 'detached' && !rebasing
  const headName = status && (status.head.type === 'branch' || status.head.type === 'unborn') ? status.head.name : ''
  const branchLabel = branch?.name ?? headName
  const worktreeName = baseName(repoPath)
  const repoLabel = info?.isLinkedWorktree ? `${info.name} · ${worktreeName}` : (info?.name ?? worktreeName)
  const clipboardFromOtherRepo = Boolean(clipboard && !samePath(clipboard.repoPath, repoPath))

  const copyToClipboard = (mode: 'copy' | 'cut', entryPath: string, kind: 'file' | 'dir') => {
    setClipboard({ mode, repoPath, repoName: repoLabel, path: entryPath, kind })
  }

  const statusByPath = useMemo(() => {
    const map = new Map<string, FileChange>()
    for (const file of status?.files ?? []) map.set(file.path, file)
    return map
  }, [status])

  const allEntries = useMemo(() => {
    const merged = [...rootEntries]
    const seen = new Set(rootEntries.map((entry) => entry.path))
    for (const children of Object.values(lazyChildrenByDir)) {
      for (const child of children) {
        if (!seen.has(child.path)) {
          seen.add(child.path)
          merged.push(child)
        }
      }
    }
    return merged
  }, [rootEntries, lazyChildrenByDir])

  const visibleEntries = useMemo(
    () => (showIgnored ? allEntries : allEntries.filter((entry) => !entry.ignored)),
    [allEntries, showIgnored],
  )

  const compiledFilter = useMemo(() => compileFilterExpression(filter, { regex: regexMode }), [filter, regexMode])
  const filteredEntries = useMemo(() => filterWorktreeEntries(visibleEntries, compiledFilter), [visibleEntries, compiledFilter])
  const filtering = compiledFilter.active
  const totalFiles = useMemo(() => visibleEntries.filter((entry) => entry.kind === 'file').length, [visibleEntries])
  const shownFiles = useMemo(() => filteredEntries.filter((entry) => entry.kind === 'file'), [filteredEntries])
  const treeNodes = useMemo(
    () => (viewMode === 'tree' ? buildWorktreeTree(filteredEntries, descending) : []),
    [filteredEntries, viewMode, descending],
  )
  const sortedFiles = useMemo(
    () => (viewMode === 'path' ? [...shownFiles].sort((a, b) => comparePaths(a.path, b.path, descending)) : []),
    [shownFiles, viewMode, descending],
  )

  const targetFolderOfSelection = selected ? (selected.kind === 'dir' ? selected.path : dirName(selected.path)) : ''

  const toggleFolder = (node: ExplorerTreeFolder) => {
    if (node.lazy) {
      if (openedLazyRef.current.has(node.path)) {
        updateOpenedLazy((current) => {
          const next = new Set(current)
          next.delete(node.path)
          return next
        })
        return
      }
      updateOpenedLazy((current) => {
        const next = new Set(current)
        next.add(node.path)
        return next
      })
      if (!Object.hasOwn(lazyChildrenByDir, node.path) && !loadingLazyDirs.has(node.path)) {
        const seq = loadSeqRef.current
        setLoadingLazyDirs((current) => {
          const next = new Set(current)
          next.add(node.path)
          return next
        })
        void api.app
          .listWorktreeDirectory(repoPath, node.path, { ignored: Boolean(node.ignored) })
          .then((children) => {
            if (seq !== loadSeqRef.current) return
            setLazyChildrenByDir((current) => ({ ...current, [node.path]: children }))
          })
          .catch((cause) => {
            if (seq !== loadSeqRef.current) return
            updateOpenedLazy((current) => {
              const next = new Set(current)
              next.delete(node.path)
              return next
            })
            toast('error', errorMessage(cause))
          })
          .finally(() => {
            if (seq !== loadSeqRef.current) return
            setLoadingLazyDirs((current) => {
              if (!current.has(node.path)) return current
              const next = new Set(current)
              next.delete(node.path)
              return next
            })
          })
      }
      return
    }
    setOpenDirs((current) => {
      const next = new Set(current)
      if (next.has(node.path)) next.delete(node.path)
      else next.add(node.path)
      return next
    })
  }

  const collapseAll = () => {
    setOpenDirs(new Set())
    updateOpenedLazy(() => new Set())
  }

  const expandAll = () => {
    setOpenDirs(new Set(allEntries.filter((entry) => entry.kind === 'dir' && !entry.lazy).map((entry) => entry.path)))
  }

  const toggleShowIgnored = () => {
    setShowIgnored((current) => {
      const next = !current
      saveShowIgnored(next)
      return next
    })
  }

  const setView = (mode: 'tree' | 'path') => {
    setViewMode(mode)
    saveExplorerView(mode)
  }

  const handleNewFolder = async (parentFolder?: string) => {
    const createdPath = await newFolder(store, parentFolder)
    if (createdPath) {
      setSelected({ path: createdPath, kind: 'dir' })
      expandAncestors(createdPath)
    }
  }

  const handlePaste = async (targetFolder: string) => {
    if (!clipboard) return
    const result = await pasteEntry(store, clipboard, targetFolder)
    if (result) {
      if (result.clearClipboard) setClipboard(null)
      setSelected({ path: result.pastedPath, kind: clipboard.kind })
      expandAncestors(result.pastedPath)
    }
  }

  const handleRename = async (entryPath: string, kind: 'file' | 'dir') => {
    const nextPath = await renameEntry(store, entryPath, kind)
    if (nextPath) {
      if (kind === 'dir' && nextPath !== entryPath) rebaseOpenDirs(entryPath, nextPath)
      setSelected({ path: nextPath, kind })
      expandAncestors(nextPath)
    }
  }

  const handleMove = async (entryPath: string, kind: 'file' | 'dir', destinationFolder?: string) => {
    const nextPath = await moveEntry(store, entryPath, kind, destinationFolder)
    if (nextPath) {
      if (kind === 'dir' && nextPath !== entryPath) rebaseOpenDirs(entryPath, nextPath)
      setSelected({ path: nextPath, kind })
      expandAncestors(nextPath)
    }
  }

  const handleDelete = async (entryPath: string, kind: 'file' | 'dir', symlink = false) => {
    const deleted = await deleteEntry(store, entryPath, kind, symlink)
    if (deleted && selected?.path === entryPath) setSelected(null)
  }

  const openExplorerFile = (
    filePath: string,
    options: { brokenSymlink?: boolean; symlinkTarget?: string; editing?: boolean } = {},
  ) => {
    if (options.brokenSymlink) {
      toast(
        'error',
        'Broken symbolic link',
        options.symlinkTarget
          ? `"${filePath}" points to "${options.symlinkTarget}", which cannot be found.`
          : `"${filePath}" points to a missing target.`,
      )
      return
    }
    store.getState().openView(
      options.editing && !isRasterImagePath(filePath)
        ? { kind: 'file', path: filePath, editing: true }
        : { kind: 'file', path: filePath },
    )
  }

  const p = platform()

  const buildFileMenu = (
    filePath: string,
    options: { ignored?: boolean; symlink?: boolean; brokenSymlink?: boolean } = {},
  ): MenuItem[] => {
    const ignored = Boolean(options.ignored)
    const symlink = Boolean(options.symlink)
    const brokenSymlink = Boolean(options.brokenSymlink)
    const absolute = joinPath(repoPath, filePath)
    const parent = dirName(filePath)
    return tidy([
      ...(!brokenSymlink
        ? [
            { label: 'Open file', onSelect: () => store.getState().openView({ kind: 'file', path: filePath }) },
            { label: 'Edit file', icon: <SquarePen />, onSelect: () => store.getState().openView({ kind: 'file', path: filePath, editing: true }) },
            { type: 'separator' as const },
            { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addFileToChat(store, { path: filePath }) },
            { type: 'separator' as const },
          ]
        : []),
      { label: 'Rename…', shortcut: 'F2', onSelect: () => void handleRename(filePath, 'file') },
      { label: 'Move to…', onSelect: () => void handleMove(filePath, 'file') },
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: shortcutLabel('Mod+C', p),
        onSelect: () => copyToClipboard('copy', filePath, 'file'),
      },
      {
        label: 'Cut',
        icon: <Scissors />,
        shortcut: shortcutLabel('Mod+X', p),
        onSelect: () => copyToClipboard('cut', filePath, 'file'),
      },
      ...(clipboard
        ? [
            {
              label: `Paste "${baseName(clipboard.path)}" here`,
              icon: <ClipboardPaste />,
              shortcut: shortcutLabel('Mod+V', p),
              onSelect: () => void handlePaste(parent),
            },
          ]
        : []),
      { label: 'Duplicate', onSelect: () => void duplicateEntry(store, filePath) },
      { type: 'separator' },
      ...(!ignored
        ? [
            { label: 'File history', onSelect: () => store.getState().openView({ kind: 'history', path: filePath }) },
            { label: 'Blame', onSelect: () => store.getState().openView({ kind: 'blame', path: filePath }) },
          ]
        : []),
      ...(!brokenSymlink
        ? [
            { label: 'Open in editor', onSelect: () => void api.app.openInEditor(repoPath, filePath, useApp.getState().settings.editor).catch(() => undefined) },
            { label: 'Open in default app', onSelect: () => void openPathInDefaultApp(absolute) },
            ...(isHtmlPath(filePath)
              ? [{ label: 'Open with Live Server', onSelect: () => void openWithLiveServer(repoPath, filePath) }]
              : []),
            ...(isSqliteFilePath(filePath)
              ? [
                  {
                    label: 'Open in Database',
                    onSelect: () => {
                      useApp.getState().showDatabase()
                      void useDatabase.getState().openSqliteFile(absolute)
                    },
                  },
                ]
              : []),
          ]
        : []),
      { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
      { label: 'Copy path', onSelect: () => void copyText(filePath, 'Path') },
      { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
      { type: 'separator' },
      { label: symlink ? 'Delete link…' : 'Delete file…', icon: <Trash2 />, danger: true, onSelect: () => void handleDelete(filePath, 'file', symlink) },
    ])
  }

  const buildFolderMenu = (folderPath: string, options: { ignored?: boolean; symlink?: boolean } = {}): MenuItem[] => {
    const ignored = Boolean(options.ignored)
    const symlink = Boolean(options.symlink)
    const absolute = joinPath(repoPath, folderPath)
    return tidy([
      { label: 'New file…', icon: <FilePlus />, onSelect: () => void newFile(store, folderPath) },
      { label: 'New folder…', icon: <FolderPlus />, onSelect: () => void handleNewFolder(folderPath) },
      ...(clipboard
        ? [
            {
              label: `Paste "${baseName(clipboard.path)}" into folder`,
              icon: <ClipboardPaste />,
              shortcut: shortcutLabel('Mod+V', p),
              onSelect: () => void handlePaste(folderPath),
            },
          ]
        : []),
      { type: 'separator' },
      {
        label: 'Start a new agent chat here',
        icon: <Bot />,
        onSelect: () => void startAgentChatInFolder(store, folderPath),
      },
      ...(!ignored
        ? [
            { label: 'Add to chat', icon: <MessageSquarePlus />, onSelect: () => addFolderToChat(store, folderPath) },
          ]
        : []),
      { type: 'separator' },
      { label: 'Rename…', shortcut: 'F2', onSelect: () => void handleRename(folderPath, 'dir') },
      { label: 'Move to…', onSelect: () => void handleMove(folderPath, 'dir') },
      {
        label: 'Copy',
        icon: <Copy />,
        shortcut: shortcutLabel('Mod+C', p),
        onSelect: () => copyToClipboard('copy', folderPath, 'dir'),
      },
      {
        label: 'Cut',
        icon: <Scissors />,
        shortcut: shortcutLabel('Mod+X', p),
        onSelect: () => copyToClipboard('cut', folderPath, 'dir'),
      },
      { type: 'separator' },
      { label: 'Open in terminal', onSelect: () => void addTerminal(store, undefined, absolute) },
      { label: 'Open in editor', onSelect: () => void api.app.openInEditor(repoPath, folderPath, useApp.getState().settings.editor).catch(() => undefined) },
      { label: 'Open folder', onSelect: () => void openPathInDefaultApp(absolute) },
      { label: 'Open with Live Server', onSelect: () => void openWithLiveServer(repoPath, { root: folderPath }) },
      { label: 'Reveal in file manager', onSelect: () => void api.app.showItemInFolder(absolute) },
      { label: 'Copy path', onSelect: () => void copyText(folderPath, 'Path') },
      { label: 'Copy absolute path', onSelect: () => void copyText(absolute, 'Path') },
      { type: 'separator' },
      { label: symlink ? 'Delete link…' : 'Delete folder…', icon: <Trash2 />, danger: true, onSelect: () => void handleDelete(folderPath, 'dir', symlink) },
    ])
  }

  const buildRootMenu = (): MenuItem[] =>
    tidy([
      { label: 'New file…', icon: <FilePlus />, onSelect: () => void newFile(store) },
      { label: 'New folder…', icon: <FolderPlus />, onSelect: () => void handleNewFolder() },
      ...(clipboard
        ? [
            { type: 'separator' as const },
            {
              label: `Paste "${baseName(clipboard.path)}" at root`,
              icon: <ClipboardPaste />,
              shortcut: shortcutLabel('Mod+V', p),
              onSelect: () => void handlePaste(''),
            },
          ]
        : []),
    ])

  const openItemMenu = (items: MenuItem[], event: ReactMouseEvent<HTMLElement>, fromButton = false) => {
    event.preventDefault()
    event.stopPropagation()
    if (fromButton) {
      const rect = event.currentTarget.getBoundingClientRect()
      openMenuAt(rect.left, rect.bottom + 2, items)
    } else {
      openMenuAt(event.clientX, event.clientY, items)
    }
  }

  const startDrag = (entryPath: string, kind: 'file' | 'dir') => (event: DragEvent) => {
    draggedRef.current = { path: entryPath, kind }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('application/x-opengit-explorer', JSON.stringify({ path: entryPath, kind }))
    event.dataTransfer.setData('text/plain', entryPath)
  }

  const readDragged = (event: DragEvent): { path: string; kind: 'file' | 'dir' } | null => {
    const raw = event.dataTransfer.getData('application/x-opengit-explorer')
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { path?: unknown; kind?: unknown }
        if (typeof parsed.path === 'string' && (parsed.kind === 'file' || parsed.kind === 'dir')) {
          return { path: parsed.path, kind: parsed.kind }
        }
      } catch {
        // Fall through to ref.
      }
    }
    return draggedRef.current
  }

  const onDragOverFolder = (folderPath: string) => (event: DragEvent) => {
    if (!readDragged(event)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    if (dropTarget !== folderPath) setDropTarget(folderPath)
  }

  const onDropIntoFolder = (folderPath: string) => (event: DragEvent) => {
    const item = readDragged(event)
    draggedRef.current = null
    setDropTarget(null)
    if (!item) return
    event.preventDefault()
    event.stopPropagation()
    void handleMove(item.path, item.kind, folderPath)
  }

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select')) return
    const mod = p === 'darwin' ? event.metaKey : event.ctrlKey
    if (mod && event.key.toLowerCase() === 'c' && selected) {
      event.preventDefault()
      copyToClipboard('copy', selected.path, selected.kind)
      toast('info', `Copied "${baseName(selected.path)}"`)
      return
    }
    if (mod && event.key.toLowerCase() === 'x' && selected) {
      event.preventDefault()
      copyToClipboard('cut', selected.path, selected.kind)
      toast('info', `Cut "${baseName(selected.path)}"`)
      return
    }
    if (mod && event.key.toLowerCase() === 'v' && clipboard) {
      event.preventDefault()
      void handlePaste(targetFolderOfSelection)
      return
    }
    if (event.key === 'F2' && selected) {
      event.preventDefault()
      void handleRename(selected.path, selected.kind)
      return
    }
    if ((event.key === 'Delete' || (mod && event.key === 'Backspace')) && selected) {
      event.preventDefault()
      const isSymlink = selected.symlink ?? Boolean(allEntries.find((entry) => entry.path === selected.path)?.symlink)
      void handleDelete(selected.path, selected.kind, isSymlink)
    }
  }

  const stop = (fn: () => void) => (event: ReactMouseEvent) => {
    event.stopPropagation()
    fn()
  }

  const renderFileRow = (
    filePath: string,
    options?: { depth?: number; ignored?: boolean; symlink?: boolean; brokenSymlink?: boolean; symlinkTarget?: string },
  ) => {
    const depth = options?.depth
    const ignored = Boolean(options?.ignored)
    const symlink = Boolean(options?.symlink)
    const brokenSymlink = Boolean(options?.brokenSymlink)
    const symlinkTarget = options?.symlinkTarget
    const change = statusByPath.get(filePath)
    const unsaved = Boolean(drafts[filePath])
    const isActive = openFilePath === filePath || selected?.path === filePath
    const isCut = clipboard?.mode === 'cut' && samePath(clipboard.repoPath, repoPath) && clipboard.path === filePath
    const folder = depth === undefined ? dirName(filePath) : ''
    return (
      <div
        key={`file:${filePath}`}
        className={cx(
          'og-row og-file og-explorer__row',
          isActive && 'og-row--active',
          isCut && 'og-explorer__row--cut',
          ignored && 'og-explorer__row--ignored',
          symlink && 'og-explorer__row--symlink',
          brokenSymlink && 'og-explorer__row--broken-symlink',
        )}
        style={depth === undefined ? undefined : { paddingLeft: 22 + depth * 14 }}
        role="button"
        tabIndex={0}
        draggable
        aria-current={isActive || undefined}
        data-explorer-file={filePath}
        data-kind="file"
        data-ignored={ignored ? 'true' : undefined}
        data-symlink={symlink ? 'true' : undefined}
        data-symlink-broken={brokenSymlink ? 'true' : undefined}
        data-tip={explorerEntryTooltip(filePath, { symlink, brokenSymlink, symlinkTarget })}
        data-tip-side="left"
        onDragStart={startDrag(filePath, 'file')}
        onDragEnd={() => {
          draggedRef.current = null
          setDropTarget(null)
        }}
        onClick={() => {
          setSelected({ path: filePath, kind: 'file', symlink })
          openExplorerFile(filePath, { brokenSymlink, symlinkTarget })
        }}
        onDoubleClick={() => {
          setSelected({ path: filePath, kind: 'file', symlink })
          openExplorerFile(filePath, { brokenSymlink, symlinkTarget, editing: true })
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            setSelected({ path: filePath, kind: 'file', symlink })
            openExplorerFile(filePath, { brokenSymlink, symlinkTarget })
          }
        }}
        onContextMenu={(event) => {
          setSelected({ path: filePath, kind: 'file', symlink })
          openItemMenu(buildFileMenu(filePath, { ignored, symlink, brokenSymlink }), event)
        }}
      >
        {symlink ? (
          <span className="og-explorer__icon-wrap">
            <FileTypeIcon path={filePath} />
            <span
              className={cx('og-explorer__symlink-badge', brokenSymlink && 'og-explorer__symlink-badge--broken')}
              aria-label={brokenSymlink ? 'Broken symbolic link' : 'Symbolic link'}
            >
              <ArrowUpRight aria-hidden />
            </span>
          </span>
        ) : (
          <FileTypeIcon path={filePath} />
        )}
        <span className="og-file__text">
          <span className="og-file__name">
            {baseName(filePath)}
            {unsaved && <span className="og-unsaved-dot" data-tip="Unsaved changes" data-testid="file-unsaved" />}
          </span>
          {folder && <span className="og-file__dir">{folder}</span>}
        </span>
        {change && <StatusIcon code={statusCodeOf(change)} className="og-explorer__status-icon" />}
        {brokenSymlink && (
          <span
            className="og-explorer__broken-icon"
            aria-label="Broken symbolic link"
            data-tip={symlinkTooltip(true, symlinkTarget)}
          >
            <Unlink2 aria-hidden />
          </span>
        )}
        {ignored && (
          <span className="og-explorer__ignored-icon" aria-label="Ignored by Git" data-tip="Ignored by Git">
            <EyeOff aria-hidden />
          </span>
        )}
        <span className="og-row-actions og-row-action">
          {!brokenSymlink && !isRasterImagePath(filePath) && (
            <IconButton
              icon={SquarePen}
              label="Edit file"
              size="sm"
              onClick={stop(() => {
                setSelected({ path: filePath, kind: 'file', symlink })
                store.getState().openView({ kind: 'file', path: filePath, editing: true })
              })}
            />
          )}
          {!brokenSymlink && (
            <IconButton
              icon={MessageSquarePlus}
              label="Add to chat"
              size="sm"
              onClick={stop(() => addFileToChat(store, { path: filePath }))}
            />
          )}
          <IconButton
            icon={Ellipsis}
            label="More file actions"
            size="sm"
            onClick={(event) => {
              setSelected({ path: filePath, kind: 'file', symlink })
              openItemMenu(buildFileMenu(filePath, { ignored, symlink, brokenSymlink }), event, true)
            }}
          />
        </span>
      </div>
    )
  }

  const renderNode = (node: ExplorerTreeNode, depth: number): ReactNode => {
    if (node.kind === 'file') {
      return renderFileRow(node.path, {
        depth,
        ignored: node.ignored,
        symlink: node.symlink,
        brokenSymlink: node.brokenSymlink,
        symlinkTarget: node.symlinkTarget,
      })
    }
    const isLazy = Boolean(node.lazy)
    const isLoadedLazy = isLazy && Object.hasOwn(lazyChildrenByDir, node.path)
    const isLoadingLazy = isLazy && loadingLazyDirs.has(node.path)
    const open = isLazy
      ? isLoadingLazy || (isLoadedLazy && (openedLazy.has(node.path) || (filtering && node.children.length > 0)))
      : filtering || openDirs.has(node.path)
    const Icon = open ? FolderOpen : Folder
    const isActive = selected?.kind === 'dir' && selected.path === node.path
    const isCut = clipboard?.mode === 'cut' && samePath(clipboard.repoPath, repoPath) && clipboard.path === node.path
    const isDrop = dropTarget === node.path
    const ignored = Boolean(node.ignored)
    const symlink = Boolean(node.symlink)
    return (
      <div key={`folder:${node.path}`} role="group" aria-label={node.path}>
        <div
          className={cx(
            'og-row og-file og-file--folder og-explorer__row',
            isActive && 'og-row--active',
            isCut && 'og-explorer__row--cut',
            isDrop && 'og-explorer__row--drop-target',
            ignored && 'og-explorer__row--ignored',
            symlink && 'og-explorer__row--symlink',
          )}
          style={{ paddingLeft: 6 + depth * 14 }}
          role="button"
          tabIndex={0}
          draggable
          aria-expanded={open}
          data-explorer-folder={node.path}
          data-kind="dir"
          data-ignored={ignored ? 'true' : undefined}
          data-symlink={symlink ? 'true' : undefined}
          data-tip={explorerEntryTooltip(node.path, { symlink, symlinkTarget: node.symlinkTarget })}
          data-tip-side="left"
          onDragStart={startDrag(node.path, 'dir')}
          onDragEnd={() => {
            draggedRef.current = null
            setDropTarget(null)
          }}
          onDragOver={onDragOverFolder(node.path)}
          onDragLeave={() => {
            if (dropTarget === node.path) setDropTarget(null)
          }}
          onDrop={onDropIntoFolder(node.path)}
          onClick={() => {
            setSelected({ path: node.path, kind: 'dir', symlink })
            toggleFolder(node)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              setSelected({ path: node.path, kind: 'dir', symlink })
              toggleFolder(node)
            }
          }}
          onContextMenu={(event) => {
            setSelected({ path: node.path, kind: 'dir', symlink })
            openItemMenu(buildFolderMenu(node.path, { ignored, symlink }), event)
          }}
        >
          {isLoadingLazy ? (
            <Spinner className="og-file__caret" />
          ) : open ? (
            <ChevronDown className="og-file__caret" aria-hidden />
          ) : (
            <ChevronRight className="og-file__caret" aria-hidden />
          )}
          {symlink ? (
            <span className="og-explorer__icon-wrap">
              <Icon className="og-status-icon" aria-hidden />
              <span className="og-explorer__symlink-badge" aria-label="Symbolic link">
                <ArrowUpRight aria-hidden />
              </span>
            </span>
          ) : (
            <Icon className="og-status-icon" aria-hidden />
          )}
          <span className="og-file__text">
            <span className="og-file__name">{node.name}</span>
          </span>
          {ignored && (
            <span className="og-explorer__ignored-icon" aria-label="Ignored by Git" data-tip="Ignored by Git">
              <EyeOff aria-hidden />
            </span>
          )}
          <span className="og-row-actions og-row-action">
            <IconButton
              icon={FilePlus}
              label="New file in folder"
              size="sm"
              onClick={stop(() => void newFile(store, node.path))}
            />
            {!ignored && (
              <IconButton
                icon={MessageSquarePlus}
                label="Add to chat"
                size="sm"
                onClick={stop(() => addFolderToChat(store, node.path))}
              />
            )}
            <IconButton
              icon={Ellipsis}
              label="More folder actions"
              size="sm"
              onClick={(event) => {
                setSelected({ path: node.path, kind: 'dir', symlink })
                openItemMenu(buildFolderMenu(node.path, { ignored, symlink }), event, true)
              }}
            />
          </span>
        </div>
        {open &&
          (isLoadingLazy ? (
            <div className="og-explorer__loading-row" style={{ paddingLeft: 22 + (depth + 1) * 14 }}>
              Loading…
            </div>
          ) : (
            node.children.map((child) => renderNode(child, depth + 1))
          ))}
      </div>
    )
  }

  return (
    <aside
      className="og-side og-side--right og-explorer"
      aria-label="File explorer"
      data-testid="file-explorer-panel"
      onKeyDown={onPanelKeyDown}
    >
      <header className="og-explorer__header">
        <div className="og-explorer__title-group">
          <span className="og-explorer__title">Files</span>
          {detached ? (
            <span className="og-commit__detached" data-tip="HEAD is not on a branch">
              <TriangleAlert className="og-btn__icon" aria-hidden />
              Detached
            </span>
          ) : branchLabel ? (
            <span
              className="og-commit__branch-name og-explorer__branch"
              style={{ '--branch-color': `var(--branch-${branch ? colorOf(branch) : 0})` } as CSSProperties}
              data-tip={info?.isLinkedWorktree ? `Worktree ${worktreeName} · ${branchLabel}` : branchLabel}
              data-testid="explorer-branch"
            >
              {branchLabel}
            </span>
          ) : null}
        </div>
        <div className="og-explorer__header-actions">
          <IconButton
            icon={FilePlus}
            label="New file"
            tip={targetFolderOfSelection ? `New file in ${targetFolderOfSelection}/` : 'New file'}
            size="sm"
            onClick={() => void newFile(store, targetFolderOfSelection || undefined)}
            data-testid="explorer-new-file"
          />
          <IconButton
            icon={FolderPlus}
            label="New folder"
            tip={targetFolderOfSelection ? `New folder in ${targetFolderOfSelection}/` : 'New folder'}
            size="sm"
            onClick={() => void handleNewFolder(targetFolderOfSelection || undefined)}
            data-testid="explorer-new-folder"
          />
          {viewMode === 'tree' && (
            <>
              <IconButton
                icon={ChevronsUpDown}
                label="Expand all folders"
                size="sm"
                onClick={expandAll}
                data-testid="explorer-expand-all"
              />
              <IconButton
                icon={ChevronsDownUp}
                label="Collapse all folders"
                size="sm"
                onClick={collapseAll}
                data-testid="explorer-collapse-all"
              />
            </>
          )}
          <IconButton
            icon={RefreshCw}
            label="Refresh files"
            size="sm"
            onClick={() => void loadEntries()}
            data-testid="explorer-refresh"
          />
          <IconButton
            icon={X}
            label="Close file explorer"
            size="sm"
            onClick={onClose}
            data-testid="close-explorer"
          />
        </div>
      </header>

      <div className="og-wip__toolbar">
        <IconButton
          icon={descending ? ArrowUpZA : ArrowDownAZ}
          label={descending ? 'Sort files A to Z' : 'Sort files Z to A'}
          size="sm"
          onClick={() => setDescending((value) => !value)}
          data-testid="explorer-sort"
        />
        <IconButton
          icon={showIgnored ? Eye : EyeOff}
          label={showIgnored ? 'Hide ignored files' : 'Show ignored files'}
          size="sm"
          aria-pressed={showIgnored}
          onClick={toggleShowIgnored}
          data-testid="explorer-toggle-ignored"
        />
        <SegmentedControl
          label="Show files"
          className="og-wip__view"
          value={viewMode}
          onChange={setView}
          options={[
            { value: 'tree', label: 'Tree', icon: ListTree, tip: 'Group files under their folders' },
            { value: 'path', label: 'Path', icon: List, tip: 'List files by their full path' },
          ]}
        />
        <div className={cx('og-wip__filter', filter && 'og-wip__filter--clearable')}>
          <Search className="og-wip__filter-icon" aria-hidden />
          <input
            className={cx('og-input', compiledFilter.error && 'og-input--invalid')}
            placeholder={regexMode ? 'Regex filter…' : 'Filter files…'}
            aria-label="Filter files"
            aria-invalid={Boolean(compiledFilter.error) || undefined}
            data-testid="explorer-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && filter !== '') {
                event.stopPropagation()
                setFilter('')
              }
            }}
          />
          <div className="og-wip__filter-actions">
            {filter && (
              <IconButton
                icon={X}
                label="Clear file filter"
                size="sm"
                data-testid="explorer-filter-clear"
                onClick={() => setFilter('')}
              />
            )}
            <button
              type="button"
              className={cx('og-wip__filter-toggle', regexMode && 'og-wip__filter-toggle--active')}
              data-testid="explorer-filter-regex"
              aria-label="Use regular expression"
              aria-pressed={regexMode}
              data-tip="Use regular expression (glob like *.ts and /regex/i also work)"
              onClick={() => setRegexMode((value) => !value)}
            >
              <Regex aria-hidden />
            </button>
          </div>
        </div>
      </div>

      <div className="og-explorer__meta" data-testid="explorer-meta">
        <span>{info?.isLinkedWorktree ? `${worktreeName} · ` : ''}{filtering ? `${shownFiles.length} of ${countLabel(totalFiles, 'file')}` : countLabel(totalFiles, 'file')}</span>
        {selected && <span className="og-truncate og-explorer__selected" title={selected.path}>{selected.path}</span>}
      </div>

      {clipboard && (
        <div className="og-explorer__clipboard" data-testid="explorer-clipboard">
          <span
            className="og-truncate"
            data-tip={clipboardFromOtherRepo ? `${clipboard.repoName}: ${clipboard.path}` : clipboard.path}
          >
            {clipboard.mode === 'cut' ? 'Cut: ' : 'Copied: '}
            <strong className="mono">{baseName(clipboard.path)}</strong>
            {clipboardFromOtherRepo && (
              <span className="og-explorer__clipboard-source" data-testid="explorer-clipboard-source">
                {' '}from {clipboard.repoName}
              </span>
            )}
          </span>
          <div className="og-explorer__clipboard-actions">
            <Button
              size="sm"
              icon={ClipboardPaste}
              onClick={() => void handlePaste(targetFolderOfSelection)}
              data-testid="explorer-paste"
              data-tip={`Paste into ${targetFolderOfSelection || 'repository root'}`}
            >
              Paste{targetFolderOfSelection ? ` in ${baseName(targetFolderOfSelection)}` : ''}
            </Button>
            <IconButton
              icon={X}
              label="Clear clipboard"
              size="sm"
              onClick={() => setClipboard(null)}
            />
          </div>
        </div>
      )}

      <div
        className={cx('og-explorer__body', dropTarget === '' && 'og-explorer__body--drop-target')}
        data-testid="explorer-entries"
        tabIndex={-1}
        onClick={(event) => {
          if (event.target === event.currentTarget) setSelected(null)
        }}
        onDragOver={onDragOverFolder('')}
        onDragLeave={(event) => {
          if (event.currentTarget === event.target && dropTarget === '') setDropTarget(null)
        }}
        onDrop={onDropIntoFolder('')}
        onContextMenu={(event) => {
          if (!(event.target instanceof Element && event.target.closest('.og-explorer__row'))) {
            openItemMenu(buildRootMenu(), event)
          }
        }}
      >
        {error ? (
          <EmptyState title="Could not read files">{error}</EmptyState>
        ) : loading && rootEntries.length === 0 ? (
          <EmptyState title="Loading files…" />
        ) : rootEntries.length === 0 ? (
          <EmptyState title="No files in worktree">Create a file or folder to get started.</EmptyState>
        ) : !showIgnored && visibleEntries.length === 0 ? (
          <div className="og-side__note" role="status">
            All files in this worktree are git-ignored.
          </div>
        ) : compiledFilter.error ? (
          <div className="og-side__note og-side__note--danger" role="status" data-testid="explorer-filter-error">
            Invalid regular expression: {compiledFilter.error}
          </div>
        ) : filtering && filteredEntries.length === 0 ? (
          <div className="og-side__note" role="status">
            No files match “{filter.trim()}”.
          </div>
        ) : viewMode === 'tree' ? (
          treeNodes.map((node) => renderNode(node, 0))
        ) : (
          sortedFiles.map((entry) =>
            renderFileRow(entry.path, {
              ignored: entry.ignored,
              symlink: entry.symlink,
              brokenSymlink: entry.brokenSymlink,
              symlinkTarget: entry.symlinkTarget,
            }),
          )
        )}
      </div>
    </aside>
  )
}
