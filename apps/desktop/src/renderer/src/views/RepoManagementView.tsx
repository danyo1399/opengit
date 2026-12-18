import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CloudDownload,
  EllipsisVertical,
  ExternalLink,
  EyeOff,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Layers,
  List,
  Paintbrush,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Square,
  Star,
  X,
} from 'lucide-react'
import type { RecentRepo, Workspace } from '@shared/types'
import { formatRepoTabLabel, resolveRepoDisplayName } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { MarkdownView } from '@renderer/components/code/MarkdownView'
import { cloneRepository, copyText, initRepository, openInEditor, openInTerminal, openRepository, repoAliasMenuItems, revealInFolder } from '@renderer/state/actions/repository'
import { createWorkspaceDialog, deleteWorkspaceWithConfirm, editWorkspaceDialog, removeRepoFromWorkspace } from '@renderer/state/actions/workspaces'
import { useApp } from '@renderer/state/appStore'
import { openContextMenu, openDropdown, toast, type MenuItem } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Spinner } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { countLabel } from '@renderer/util/format'
import { joinPath, pathKey, samePath } from '@renderer/util/paths'
import {
  DRAWER_DEFAULT_WIDTH,
  DRAWER_MAX_WIDTH,
  DRAWER_MIN_WIDTH,
  README_CANDIDATES,
  SECTION_COLORS,
  buildAllRepositories,
  clampDrawerWidth,
  loadRepoMgmtPrefs,
  matchesRepoFilter,
  parseRemoteMeta,
  saveRepoMgmtPrefs,
  summarizeWip,
  type RepoEntry,
  type RepoInspection,
  type RepoMgmtPrefs,
} from '@renderer/util/repoManagement'
import '../styles/repo-management.css'

interface SectionDef {
  id: string
  title: string
  selectable: boolean
  repos: RepoEntry[]
  workspace?: Workspace
}

type SectionBusy = 'fetch' | 'pull'

const DRAWER_KEYBOARD_STEP = 24
const DRAWER_KEYBOARD_STEP_LARGE = 64

/** Run async work over `items` with a bounded concurrency limit. */
async function runPool<T>(items: readonly T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      await worker(items[index])
    }
  })
  await Promise.all(runners)
}

/** Inspect a repository's branch, ahead/behind, remotes, and optional working-tree WIP summary. */
async function inspectRepoEntry(repoPath: string, includeWip: boolean): Promise<RepoInspection> {
  try {
    const [branches, remotes, status] = await Promise.all([
      api.git.branches(repoPath),
      api.git.remotes(repoPath),
      includeWip ? api.git.status(repoPath).catch(() => null) : Promise.resolve(null),
    ])
    const current = branches.find((item) => item.isCurrent) ?? null
    const meta = parseRemoteMeta(remotes)
    const headSha = current ? '' : await api.git.revParse(repoPath, 'HEAD').catch(() => null)
    return {
      branch: current ? current.name : headSha ? headSha.slice(0, 7) : 'HEAD',
      detached: !current,
      ahead: current?.ahead ?? 0,
      behind: current?.behind ?? 0,
      upstream: current?.upstream,
      hasRemotes: remotes.length > 0,
      ...meta,
      wip: includeWip ? summarizeWip(status) : null,
      wipLoaded: includeWip,
    }
  } catch (error) {
    return {
      branch: '',
      detached: false,
      ahead: 0,
      behind: 0,
      hasRemotes: false,
      owner: '',
      fullName: '',
      webUrl: null,
      forgeName: null,
      wip: null,
      wipLoaded: includeWip,
      error: errorMessage(error),
    }
  }
}

/** Repository Management view: grouped repositories, bulk fetch/pull/editor actions, and README details drawer. */
export function RepoManagementView() {
  const tabs = useApp((state) => state.tabs)
  const favorites = useApp((state) => state.favorites)
  const recentRepos = useApp((state) => state.recentRepos)
  const workspaces = useApp((state) => state.workspaces)
  const settings = useApp((state) => state.settings)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const repoAliases = settings.repoAliases
  const { openRepo, closeTab, closeAllRepoTabs, openWorkspace, toggleFavorite, refreshRecents, showPreferences } = useApp.getState()

  const [prefs, setPrefs] = useState<RepoMgmtPrefs>(() => loadRepoMgmtPrefs())
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Record<string, Set<string>>>({})
  const [inspections, setInspections] = useState<Record<string, RepoInspection>>({})
  const [busySections, setBusySections] = useState<Record<string, SectionBusy | undefined>>({})
  const [detailPath, setDetailPath] = useState<string | null>(null)
  const [readmeState, setReadmeState] = useState<{ status: 'idle' | 'loading' | 'ready' | 'missing'; filename: string; content: string }>({
    status: 'idle',
    filename: '',
    content: '',
  })
  const [dragDrawerWidth, setDragDrawerWidth] = useState<number | null>(null)
  const [isResizingDrawer, setIsResizingDrawer] = useState(false)

  const containerRef = useRef<HTMLDivElement>(null)
  const drawerRef = useRef<HTMLElement>(null)
  const resizeDragRef = useRef<{ startX: number; startWidth: number; latestWidth: number | null } | null>(null)
  const inspectSeqRef = useRef(0)
  const lastFocusedAtRef = useRef(0)
  const inspectionsRef = useRef(inspections)
  inspectionsRef.current = inspections
  const showWipRef = useRef(prefs.showWipSummary)
  showWipRef.current = prefs.showWipSummary

  const updatePrefs = useCallback((updater: (prev: RepoMgmtPrefs) => RepoMgmtPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev)
      saveRepoMgmtPrefs(next)
      return next
    })
  }, [])

  const openEntries = useMemo<RepoEntry[]>(
    () =>
      tabs
        .filter((tab): tab is Extract<(typeof tabs)[number], { kind: 'repo' }> => tab.kind === 'repo')
        .map((tab) => {
          const displayBase = resolveRepoDisplayName(repoAliases, {
            repoPath: tab.repoPath,
            commonDir: tab.commonDir,
            commonDirs: repoCommonDirs,
            fallbackName: tab.name,
          })
          return {
            path: tab.repoPath,
            name: formatRepoTabLabel(displayBase, tab.worktree),
            rawName: tab.name,
            commonDir: tab.commonDir,
            tabId: tab.id,
            worktree: tab.worktree,
          }
        }),
    [tabs, repoAliases, repoCommonDirs],
  )

  const favoriteEntries = useMemo<RepoEntry[]>(
    () =>
      favorites.map((repo) => ({
        path: repo.path,
        name: resolveRepoDisplayName(repoAliases, { repoPath: repo.path, commonDirs: repoCommonDirs, fallbackName: repo.name }),
        rawName: repo.name,
      })),
    [favorites, repoAliases, repoCommonDirs],
  )

  const recentEntries = useMemo<RepoEntry[]>(
    () =>
      recentRepos.map((repo) => ({
        path: repo.path,
        name: resolveRepoDisplayName(repoAliases, { repoPath: repo.path, commonDirs: repoCommonDirs, fallbackName: repo.name }),
        rawName: repo.name,
      })),
    [recentRepos, repoAliases, repoCommonDirs],
  )

  const allEntries = useMemo<RepoEntry[]>(() => {
    const base = buildAllRepositories({
      open: openEntries,
      favorites,
      recents: recentRepos,
      workspaces,
    })
    return base
      .map((entry) => {
        if (entry.tabId) return entry
        const rawName = entry.rawName ?? entry.name
        return {
          ...entry,
          rawName,
          name: resolveRepoDisplayName(repoAliases, {
            repoPath: entry.path,
            commonDir: entry.commonDir,
            commonDirs: repoCommonDirs,
            fallbackName: rawName,
          }),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.path.localeCompare(b.path))
  }, [openEntries, favorites, recentRepos, workspaces, repoAliases, repoCommonDirs])

  const sections = useMemo<SectionDef[]>(() => {
    const workspaceSections: SectionDef[] = workspaces.map((workspace) => ({
      id: `workspace:${workspace.id}`,
      title: workspace.name,
      selectable: true,
      workspace,
      repos: workspace.repoPaths.map((repoPath) => {
        const known = allEntries.find((item) => samePath(item.path, repoPath))
        if (known) return known
        const rawName = repoPath.split(/[\\/]/).filter(Boolean).at(-1) ?? repoPath
        return {
          path: repoPath,
          rawName,
          name: resolveRepoDisplayName(repoAliases, { repoPath, commonDirs: repoCommonDirs, fallbackName: rawName }),
        }
      }),
    }))

    return [
      { id: 'open', title: 'Open repositories', selectable: true, repos: openEntries },
      { id: 'favorites', title: 'Favorites', selectable: true, repos: favoriteEntries },
      ...workspaceSections,
      { id: 'recent', title: 'Recent repositories', selectable: true, repos: recentEntries },
      { id: 'all', title: 'All repositories', selectable: false, repos: allEntries },
    ]
  }, [openEntries, favoriteEntries, recentEntries, allEntries, workspaces, repoAliases, repoCommonDirs])

  const hiddenSet = useMemo(() => new Set(prefs.hiddenSections), [prefs.hiddenSections])
  const collapsedSet = useMemo(() => new Set(prefs.collapsedSections), [prefs.collapsedSections])

  const visibleSections = useMemo(
    () => sections.filter((section) => !hiddenSet.has(section.id)),
    [sections, hiddenSet],
  )

  const hiddenSectionDefs = useMemo(
    () => sections.filter((section) => hiddenSet.has(section.id)),
    [sections, hiddenSet],
  )

  const inspectPaths = useCallback(async (paths: readonly string[], includeWip: boolean, force = false) => {
    const unique = new Map<string, string>()
    for (const item of paths) {
      const key = pathKey(item)
      if (!unique.has(key)) unique.set(key, item)
    }
    const targets = [...unique.entries()].filter(([key]) => {
      if (force) return true
      const existing = inspectionsRef.current[key]
      if (!existing) return true
      return includeWip && !existing.wipLoaded
    })
    if (targets.length === 0) return

    const seq = ++inspectSeqRef.current
    const updates: Record<string, RepoInspection> = {}
    await runPool(targets, 6, async ([key, repoPath]) => {
      updates[key] = await inspectRepoEntry(repoPath, includeWip)
    })
    if (seq !== inspectSeqRef.current) return
    setInspections((prev) => ({ ...prev, ...updates }))
  }, [])

  // Inspect all known repositories when list changes or WIP summary is toggled on.
  useEffect(() => {
    void inspectPaths(
      allEntries.map((item) => item.path),
      prefs.showWipSummary,
      false,
    )
  }, [allEntries, prefs.showWipSummary, inspectPaths])

  // Refresh repository status quietly when the window regains focus.
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now()
      if (now - lastFocusedAtRef.current < 10_000) return
      lastFocusedAtRef.current = now
      void inspectPaths(
        allEntries.map((item) => item.path),
        showWipRef.current,
        true,
      )
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [allEntries, inspectPaths])

  // Refresh open repository stores whose path matches after a fetch/pull.
  const refreshOpenStore = useCallback(async (repoPath: string) => {
    const stores = useApp.getState().repoStores
    const match = Object.entries(stores).find(([openPath]) => samePath(openPath, repoPath))?.[1]
    if (match) await match.getState().refresh('refs')
  }, [])

  // Load README for the repository details drawer.
  useEffect(() => {
    if (!detailPath) {
      resizeDragRef.current = null
      setIsResizingDrawer(false)
      setDragDrawerWidth(null)
      setReadmeState({ status: 'idle', filename: '', content: '' })
      return
    }
    let cancelled = false
    setReadmeState({ status: 'loading', filename: '', content: '' })
    void (async () => {
      for (const candidate of README_CANDIDATES) {
        const file = await api.app.readTextFile(joinPath(detailPath, candidate)).catch(() => null)
        if (cancelled) return
        if (file && !file.binary) {
          setReadmeState({ status: 'ready', filename: candidate, content: file.content })
          return
        }
      }
      if (!cancelled) setReadmeState({ status: 'missing', filename: '', content: '' })
    })()
    return () => {
      cancelled = true
    }
  }, [detailPath])

  // Close drawer with Escape.
  useEffect(() => {
    if (!detailPath) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDetailPath(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detailPath])

  const detailRepo = useMemo(() => {
    if (!detailPath) return null
    const known = allEntries.find((entry) => samePath(entry.path, detailPath))
    if (known) return known
    const rawName = detailPath.split(/[\\/]/).filter(Boolean).at(-1) ?? detailPath
    return {
      path: detailPath,
      rawName,
      name: resolveRepoDisplayName(repoAliases, { repoPath: detailPath, commonDirs: repoCommonDirs, fallbackName: rawName }),
    }
  }, [detailPath, allEntries, repoAliases, repoCommonDirs])
  const detailInspection = detailRepo ? inspections[pathKey(detailRepo.path)] : undefined
  const detailIsFavorite = detailRepo ? favorites.some((item) => samePath(item.path, detailRepo.path)) : false
  const effectiveDrawerWidth = dragDrawerWidth ?? prefs.drawerWidth

  const handleDrawerResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startWidth = drawerRef.current?.getBoundingClientRect().width ?? prefs.drawerWidth ?? DRAWER_DEFAULT_WIDTH
    resizeDragRef.current = { startX: event.clientX, startWidth, latestWidth: null }
    setIsResizingDrawer(true)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleDrawerResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current
    if (!drag) return
    const next = clampDrawerWidth(drag.startWidth + (drag.startX - event.clientX), containerRef.current?.clientWidth)
    drag.latestWidth = next
    setDragDrawerWidth(next)
  }

  const stopDrawerResize = () => {
    const drag = resizeDragRef.current
    if (!drag) return
    const width = drag.latestWidth
    resizeDragRef.current = null
    setIsResizingDrawer(false)
    setDragDrawerWidth(null)
    if (width !== null) {
      updatePrefs((prev) => ({ ...prev, drawerWidth: width }))
    }
  }

  const resetDrawerWidth = () => {
    updatePrefs((prev) => ({ ...prev, drawerWidth: null }))
  }

  const handleDrawerResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const step = event.shiftKey ? DRAWER_KEYBOARD_STEP_LARGE : DRAWER_KEYBOARD_STEP
      const delta = event.key === 'ArrowLeft' ? step : -step
      const current = drawerRef.current?.getBoundingClientRect().width ?? prefs.drawerWidth ?? DRAWER_DEFAULT_WIDTH
      const next = clampDrawerWidth(current + delta, containerRef.current?.clientWidth)
      updatePrefs((prev) => ({ ...prev, drawerWidth: next }))
    } else if (event.key === 'Enter' || event.key === 'Home') {
      event.preventDefault()
      resetDrawerWidth()
    }
  }

  const toggleSectionCollapsed = (sectionId: string) => {
    updatePrefs((prev) => {
      const next = prev.collapsedSections.includes(sectionId)
        ? prev.collapsedSections.filter((id) => id !== sectionId)
        : [...prev.collapsedSections, sectionId]
      return { ...prev, collapsedSections: next }
    })
  }

  const collapseAll = () => {
    updatePrefs((prev) => ({ ...prev, collapsedSections: visibleSections.map((section) => section.id) }))
  }

  const expandAll = () => {
    updatePrefs((prev) => ({ ...prev, collapsedSections: [] }))
  }

  const hideSection = (sectionId: string) => {
    updatePrefs((prev) => ({
      ...prev,
      hiddenSections: prev.hiddenSections.includes(sectionId) ? prev.hiddenSections : [...prev.hiddenSections, sectionId],
    }))
  }

  const showSection = (sectionId: string) => {
    updatePrefs((prev) => ({
      ...prev,
      hiddenSections: prev.hiddenSections.filter((id) => id !== sectionId),
    }))
  }

  const setSectionColor = (sectionId: string, color: string) => {
    updatePrefs((prev) => {
      const nextColors = { ...prev.sectionColors }
      if (color) nextColors[sectionId] = color
      else delete nextColors[sectionId]
      return { ...prev, sectionColors: nextColors }
    })
  }

  const toggleRepoSelected = (sectionId: string, repoPath: string) => {
    const key = pathKey(repoPath)
    setSelected((prev) => {
      const current = new Set(prev[sectionId] ?? [])
      if (current.has(key)) current.delete(key)
      else current.add(key)
      return { ...prev, [sectionId]: current }
    })
  }

  const selectAllInSection = (section: SectionDef, entries: readonly RepoEntry[]) => {
    setSelected((prev) => ({
      ...prev,
      [section.id]: new Set(entries.map((entry) => pathKey(entry.path))),
    }))
  }

  const unselectAllInSection = (sectionId: string) => {
    setSelected((prev) => ({ ...prev, [sectionId]: new Set() }))
  }

  const fetchRepos = async (sectionId: string, targets: readonly RepoEntry[]) => {
    if (targets.length === 0 || busySections[sectionId]) return
    setBusySections((prev) => ({ ...prev, [sectionId]: 'fetch' }))
    let fetched = 0
    let skipped = 0
    let failed = 0
    try {
      await runPool(targets, 4, async (entry) => {
        try {
          const cached = inspectionsRef.current[pathKey(entry.path)]
          const hasRemotes = cached ? cached.hasRemotes : (await api.git.remotes(entry.path)).length > 0
          if (!hasRemotes) {
            skipped++
            return
          }
          await api.git.fetch(entry.path, { prune: settings.pruneOnFetch })
          await refreshOpenStore(entry.path)
          fetched++
        } catch {
          failed++
        }
      })
      await inspectPaths(
        targets.map((entry) => entry.path),
        showWipRef.current,
        true,
      )
      if (failed > 0) {
        toast('warning', `Fetched ${fetched} of ${targets.length} repositories`, `${failed} failed${skipped > 0 ? `, ${skipped} skipped (no remotes)` : ''}.`)
      } else if (fetched === 0 && skipped > 0) {
        toast('info', 'No remotes configured', `Skipped ${countLabel(skipped, 'repository', 'repositories')} without remotes.`)
      } else {
        toast('success', `Fetched ${countLabel(fetched, 'repository', 'repositories')}`, skipped > 0 ? `${skipped} skipped (no remotes).` : undefined)
      }
    } finally {
      setBusySections((prev) => ({ ...prev, [sectionId]: undefined }))
    }
  }

  const pullRepos = async (sectionId: string, targets: readonly RepoEntry[], options: { rebase?: boolean; ffOnly?: boolean } = {}) => {
    if (targets.length === 0 || busySections[sectionId]) return
    setBusySections((prev) => ({ ...prev, [sectionId]: 'pull' }))
    let pulled = 0
    let upToDate = 0
    let conflicts = 0
    let skipped = 0
    let failed = 0
    const useRebase = options.ffOnly ? false : (options.rebase ?? settings.defaultPull === 'rebase')

    try {
      await runPool(targets, 4, async (entry) => {
        try {
          const [branches, remotes, status] = await Promise.all([
            api.git.branches(entry.path),
            api.git.remotes(entry.path),
            api.git.status(entry.path).catch(() => null),
          ])
          const current = branches.find((item) => item.isCurrent && item.isLocal)
          if (remotes.length === 0 || !current?.upstream) {
            skipped++
            return
          }
          const slash = current.upstream.indexOf('/')
          if (slash <= 0) {
            skipped++
            return
          }
          const remote = current.upstream.slice(0, slash)
          const branch = current.upstream.slice(slash + 1)
          const dirty = status ? !status.clean : false
          const outcome = await api.git.pull(entry.path, {
            remote,
            branch,
            rebase: useRebase,
            ffOnly: options.ffOnly,
            autostash: dirty,
          })
          await refreshOpenStore(entry.path)
          if (outcome.status === 'conflicts' || outcome.stashConflicts) conflicts++
          else if (outcome.detail === 'already-up-to-date') upToDate++
          else pulled++
        } catch {
          failed++
        }
      })
      await inspectPaths(
        targets.map((entry) => entry.path),
        showWipRef.current,
        true,
      )
      if (failed > 0 || conflicts > 0) {
        const parts = [
          pulled > 0 ? `${pulled} pulled` : '',
          upToDate > 0 ? `${upToDate} up to date` : '',
          conflicts > 0 ? `${conflicts} with conflicts` : '',
          skipped > 0 ? `${skipped} skipped` : '',
          failed > 0 ? `${failed} failed` : '',
        ].filter(Boolean)
        toast('warning', 'Pull finished with issues', parts.join(', '))
      } else if (pulled > 0) {
        const parts = [upToDate > 0 ? `${upToDate} already up to date` : '', skipped > 0 ? `${skipped} skipped` : ''].filter(Boolean)
        toast('success', `Pulled ${countLabel(pulled, 'repository', 'repositories')}`, parts.length > 0 ? parts.join(', ') : undefined)
      } else if (upToDate > 0) {
        toast('info', 'All repositories up to date', skipped > 0 ? `${skipped} skipped (no upstream or detached).` : undefined)
      } else {
        toast('info', 'No repositories pulled', skipped > 0 ? `${skipped} skipped (detached HEAD, no remote, or no upstream).` : undefined)
      }
    } finally {
      setBusySections((prev) => ({ ...prev, [sectionId]: undefined }))
    }
  }

  const openReposInEditor = (targets: readonly RepoEntry[]) => {
    for (const entry of targets) {
      openInEditor(entry.path)
    }
  }

  const removeAllRecent = () => {
    if (recentRepos.length === 0) return
    void Promise.all(recentRepos.map((repo) => api.app.removeRecentRepo(repo.path))).then(() => refreshRecents())
  }

  const repoMenuItems = (entry: RepoEntry, section?: SectionDef): MenuItem[] => {
    const isFav = favorites.some((item) => samePath(item.path, entry.path))
    const info = inspections[pathKey(entry.path)]
    const rawName = entry.rawName ?? entry.name
    const repoArg: RecentRepo = { path: entry.path, name: rawName, lastOpened: Date.now() }
    const items: MenuItem[] = [
      { label: 'Open repository', onSelect: () => void openRepo(entry.path) },
      { label: 'Open in external editor', onSelect: () => openInEditor(entry.path) },
      { label: 'Open in terminal', onSelect: () => openInTerminal(entry.path) },
      { label: 'Reveal in file manager', onSelect: () => revealInFolder(entry.path) },
      { label: 'Copy path', onSelect: () => void copyText(entry.path, 'Path') },
      ...(info?.webUrl ? [{ label: `Open in ${info.forgeName ?? 'browser'}`, onSelect: () => void api.app.openExternal(info.webUrl!) }] : []),
      { type: 'separator' },
      ...repoAliasMenuItems({ repoPath: entry.path, commonDir: entry.commonDir, fallbackName: rawName }),
      { type: 'separator' },
      { label: isFav ? 'Remove from favorites' : 'Add to favorites', onSelect: () => void toggleFavorite(repoArg) },
    ]
    if (section?.id === 'open' && entry.tabId) {
      items.push({ label: 'Close tab', onSelect: () => closeTab(entry.tabId!) })
    } else if (section?.id === 'recent') {
      items.push({
        label: 'Remove from recent repositories',
        onSelect: () => void api.app.removeRecentRepo(entry.path).then(() => refreshRecents()),
      })
    } else if (section?.workspace) {
      const workspace = section.workspace
      items.push({
        label: `Remove from "${workspace.name}"`,
        onSelect: () => void removeRepoFromWorkspace(workspace, entry.path),
      })
    }
    return items
  }

  const sectionMenuItems = (section: SectionDef, filteredRepos: readonly RepoEntry[]): MenuItem[] => {
    const activeColor = prefs.sectionColors[section.id] ?? ''
    const items: MenuItem[] = [
      { label: 'Hide', icon: <EyeOff />, onSelect: () => hideSection(section.id) },
    ]
    if (section.selectable) {
      items.push(
        { label: 'Select All', icon: <CheckSquare />, onSelect: () => selectAllInSection(section, filteredRepos) },
        { label: 'Unselect All', icon: <Square />, onSelect: () => unselectAllInSection(section.id) },
      )
    }
    items.push({
      label: 'Change color',
      icon: <Paintbrush />,
      submenu: SECTION_COLORS.map((option) => ({
        label: option.label,
        checked: activeColor === option.value,
        onSelect: () => setSectionColor(section.id, option.value),
      })),
    })
    if (section.workspace) {
      const workspace = section.workspace
      items.push(
        { type: 'separator' },
        { label: 'Edit workspace…', onSelect: () => void editWorkspaceDialog(workspace) },
        { label: 'Remove workspace', danger: true, onSelect: () => void deleteWorkspaceWithConfirm(workspace) },
      )
    }
    return items
  }

  return (
    <div ref={containerRef} className={cx('og-repomgmt', isResizingDrawer && 'og-repomgmt--resizing')} data-testid="repo-management">
      <div className="og-repomgmt__main">
        <header className="og-repomgmt__header">
          <div className="og-repomgmt__top">
            <h1>Repository Management</h1>
            <div className="og-repomgmt__actions">
              <button type="button" className="og-repomgmt__btn og-repomgmt__btn--accent" onClick={() => void openRepository()}>
                <FolderOpen className="og-btn__icon" aria-hidden />
                <span>Browse</span>
              </button>
              <button type="button" className="og-repomgmt__btn og-repomgmt__btn--accent" onClick={() => void cloneRepository()}>
                <CloudDownload className="og-btn__icon" aria-hidden />
                <span>Clone</span>
              </button>
              <button type="button" className="og-repomgmt__btn og-repomgmt__btn--accent" onClick={() => void initRepository()}>
                <Plus className="og-btn__icon" aria-hidden />
                <span>Init</span>
              </button>
              <button type="button" className="og-repomgmt__btn og-repomgmt__btn--neutral" onClick={() => void createWorkspaceDialog()}>
                <Layers className="og-btn__icon" aria-hidden />
                <span>New Workspace</span>
              </button>
              <button type="button" className="og-repomgmt__btn og-repomgmt__btn--neutral" onClick={() => showPreferences('github')}>
                <Plug className="og-btn__icon" aria-hidden />
                <span>Integrations</span>
              </button>
            </div>
          </div>

          <div className="og-repomgmt__controls">
            <div className="og-repomgmt__collapse-btns">
              <button type="button" className="og-repomgmt__control-btn" onClick={collapseAll}>
                <ChevronsDownUp className="og-btn__icon" aria-hidden />
                <span>Collapse</span>
              </button>
              <button type="button" className="og-repomgmt__control-btn" onClick={expandAll}>
                <ChevronsUpDown className="og-btn__icon" aria-hidden />
                <span>Expand</span>
              </button>
            </div>

            <div className="og-repomgmt__search">
              <Search className="og-repomgmt__search-icon" aria-hidden />
              <input
                type="text"
                className="og-repomgmt__search-input"
                aria-label="Search repositories"
                placeholder="Search repositories"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query && (
                <button type="button" className="og-repomgmt__search-clear" aria-label="Clear search" onClick={() => setQuery('')}>
                  <X className="og-btn__icon" aria-hidden />
                </button>
              )}
            </div>

            {hiddenSectionDefs.length > 0 && (
              <button
                type="button"
                className="og-repomgmt__hidden-btn"
                data-testid="repo-mgmt-hidden-sections"
                onClick={(event) =>
                  openDropdown(event.currentTarget, [
                    { type: 'label', label: 'Hidden sections' },
                    ...hiddenSectionDefs.map((section) => ({
                      label: `Show ${section.title}`,
                      onSelect: () => showSection(section.id),
                    })),
                    { type: 'separator' },
                    {
                      label: 'Show all sections',
                      onSelect: () => updatePrefs((prev) => ({ ...prev, hiddenSections: [] })),
                    },
                  ])
                }
              >
                Hidden ({hiddenSectionDefs.length})
              </button>
            )}

            <label
              className="og-check og-repomgmt__wip-toggle"
              data-tip="Display WIP summary for all repos. Note: large repos may take longer to load this data."
            >
              <input
                type="checkbox"
                className="og-check__input"
                checked={prefs.showWipSummary}
                onChange={(event) => {
                  const checked = event.target.checked
                  updatePrefs((prev) => ({ ...prev, showWipSummary: checked }))
                }}
              />
              <span>WIP summary</span>
            </label>
          </div>
        </header>

        <div className="og-repomgmt__scroll">
          {visibleSections.map((section) => {
            const collapsed = collapsedSet.has(section.id)
            const filteredRepos = section.repos.filter((entry) => matchesRepoFilter(entry, inspections[pathKey(entry.path)], query))
            const selectedSet = selected[section.id]
            const selectedRepos = section.selectable && selectedSet ? filteredRepos.filter((entry) => selectedSet.has(pathKey(entry.path))) : []
            const targetRepos = selectedRepos.length > 0 ? selectedRepos : filteredRepos
            const busy = busySections[section.id]
            const accentColor = prefs.sectionColors[section.id]
            const sectionStyle = accentColor ? ({ '--section-color': accentColor } as CSSProperties) : undefined
            const targetLabel = selectedRepos.length > 0 ? `${selectedRepos.length} selected` : 'all'

            return (
              <section
                key={section.id}
                className={cx('og-repomgmt__section', accentColor && 'og-repomgmt__section--colored')}
                style={sectionStyle}
                data-testid={`repo-section-${section.id}`}
              >
                <div className="og-repomgmt__section-head">
                  <button
                    type="button"
                    className="og-repomgmt__section-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => toggleSectionCollapsed(section.id)}
                  >
                    {collapsed ? (
                      <ChevronRight className="og-repomgmt__chevron" aria-hidden />
                    ) : (
                      <ChevronDown className="og-repomgmt__chevron" aria-hidden />
                    )}
                    <span className="og-repomgmt__section-title">{section.title}</span>
                    <span className="og-repomgmt__section-count">{filteredRepos.length}</span>
                  </button>

                  <div className="og-repomgmt__section-actions">
                    {section.id === 'open' && section.repos.length > 0 && (
                      <button type="button" className="og-repomgmt__head-text-btn" onClick={() => closeAllRepoTabs()}>
                        <X className="og-repomgmt__head-text-icon" aria-hidden />
                        <span>Close all tabs</span>
                      </button>
                    )}
                    {section.id === 'recent' && section.repos.length > 0 && (
                      <button type="button" className="og-repomgmt__head-text-btn" onClick={removeAllRecent}>
                        <X className="og-repomgmt__head-text-icon" aria-hidden />
                        <span>Remove all</span>
                      </button>
                    )}
                    {section.workspace && section.repos.length > 0 && (
                      <button type="button" className="og-repomgmt__head-text-btn" onClick={() => void openWorkspace(section.workspace!)}>
                        <FolderOpen className="og-repomgmt__head-text-icon" aria-hidden />
                        <span>Open all</span>
                      </button>
                    )}

                    {section.selectable && (
                      <>
                        <IconButton
                          icon={RefreshCw}
                          size="sm"
                          label={`Fetch ${targetLabel} repositories in ${section.title}`}
                          tip={selectedRepos.length > 0 ? `Fetch ${selectedRepos.length} selected repositories` : 'Fetch all repositories'}
                          busy={busy === 'fetch'}
                          disabled={targetRepos.length === 0 || Boolean(busy)}
                          onClick={() => void fetchRepos(section.id, targetRepos)}
                        />
                        <span className="og-repomgmt__split">
                          <IconButton
                            icon={ArrowDownToLine}
                            size="sm"
                            label={`Pull ${targetLabel} repositories in ${section.title}`}
                            tip={selectedRepos.length > 0 ? `Pull ${selectedRepos.length} selected repositories` : 'Pull all repositories'}
                            busy={busy === 'pull'}
                            disabled={targetRepos.length === 0 || Boolean(busy)}
                            onClick={() => void pullRepos(section.id, targetRepos)}
                          />
                          <button
                            type="button"
                            className="og-repomgmt__split-caret"
                            aria-label={`Pull options for ${section.title}`}
                            data-tip="Pull options"
                            disabled={targetRepos.length === 0 || Boolean(busy)}
                            onClick={(event) =>
                              openDropdown(event.currentTarget, [
                                {
                                  label: `Pull ${targetLabel} (fast-forward only)`,
                                  onSelect: () => void pullRepos(section.id, targetRepos, { ffOnly: true }),
                                },
                                {
                                  label: `Pull ${targetLabel} (merge)`,
                                  onSelect: () => void pullRepos(section.id, targetRepos, { rebase: false }),
                                },
                                {
                                  label: `Pull ${targetLabel} (rebase)`,
                                  onSelect: () => void pullRepos(section.id, targetRepos, { rebase: true }),
                                },
                              ])
                            }
                          >
                            <ChevronDown aria-hidden />
                          </button>
                        </span>
                        <IconButton
                          icon={ExternalLink}
                          size="sm"
                          label={`Open ${targetLabel} repositories in external editor`}
                          tip={selectedRepos.length > 0 ? `Open ${selectedRepos.length} selected in external editor` : 'Open in external editor'}
                          disabled={targetRepos.length === 0}
                          onClick={() => openReposInEditor(targetRepos)}
                        />
                      </>
                    )}

                    <IconButton
                      icon={EllipsisVertical}
                      size="sm"
                      label={`Section options for ${section.title}`}
                      tip="Section options"
                      onClick={(event) => openDropdown(event.currentTarget, sectionMenuItems(section, filteredRepos))}
                    />
                  </div>
                </div>

                {!collapsed && (
                  <div className="og-repomgmt__section-body">
                    {filteredRepos.length === 0 ? (
                      <div className="og-repomgmt__empty">No matches</div>
                    ) : (
                      <ul className="og-repomgmt__list">
                        {filteredRepos.map((entry) => {
                          const key = pathKey(entry.path)
                          const info = inspections[key]
                          const isSelected = Boolean(selectedSet?.has(key))
                          const isDetailOpen = detailPath !== null && samePath(detailPath, entry.path)
                          const branchName = info ? info.branch : ''
                          const wip = prefs.showWipSummary ? info?.wip : null
                          const wipParts = wip
                            ? [
                                wip.added > 0 ? `+ ${wip.added}` : '',
                                wip.modified > 0 ? `~ ${wip.modified}` : '',
                                wip.deleted > 0 ? `- ${wip.deleted}` : '',
                                wip.conflicted > 0 ? `! ${wip.conflicted}` : '',
                              ].filter(Boolean)
                            : []

                          return (
                            <li
                              key={`${section.id}:${entry.path}`}
                              className={cx('og-repomgmt__row', isDetailOpen && 'og-repomgmt__row--active')}
                              data-testid="repo-mgmt-row"
                              data-repo={entry.path}
                              onClick={() => void openRepo(entry.path)}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                openContextMenu(event, repoMenuItems(entry, section))
                              }}
                            >
                              <div className="og-repomgmt__cell-check" onClick={(event) => event.stopPropagation()}>
                                {section.selectable && (
                                  <input
                                    type="checkbox"
                                    className="og-check__input"
                                    aria-label={`Select ${entry.name}`}
                                    checked={isSelected}
                                    onChange={() => toggleRepoSelected(section.id, entry.path)}
                                  />
                                )}
                              </div>

                              <span className="og-repomgmt__cell-name og-truncate" data-tip={entry.path}>
                                {entry.name}
                              </span>

                              <span className="og-repomgmt__cell-owner og-truncate">
                                {info?.owner ?? ''}
                              </span>

                              <div className="og-repomgmt__cell-status">
                                {info?.error ? (
                                  <span className="og-repomgmt__err" data-tip={info.error}>
                                    Unavailable
                                  </span>
                                ) : (
                                  <>
                                    {branchName && (
                                      <span className="og-repomgmt__branch" data-tip={info?.detached ? 'Detached HEAD' : branchName}>
                                        <GitBranch className="og-repomgmt__branch-icon" aria-hidden />
                                        <span className="og-truncate">{branchName}</span>
                                      </span>
                                    )}
                                    {(info?.behind ?? 0) > 0 && (
                                      <span className="og-repomgmt__pill og-repomgmt__pill--behind" data-tip={`${info!.behind} behind upstream`}>
                                        <ArrowDown className="og-repomgmt__pill-icon" aria-hidden />
                                        <span>{info!.behind}</span>
                                      </span>
                                    )}
                                    {(info?.ahead ?? 0) > 0 && (
                                      <span className="og-repomgmt__pill og-repomgmt__pill--ahead" data-tip={`${info!.ahead} ahead of upstream`}>
                                        <ArrowUp className="og-repomgmt__pill-icon" aria-hidden />
                                        <span>{info!.ahead}</span>
                                      </span>
                                    )}
                                    {wip && wip.total > 0 && (
                                      <span
                                        className={cx(
                                          'og-repomgmt__pill',
                                          wip.conflicted > 0 ? 'og-repomgmt__pill--conflict' : 'og-repomgmt__pill--wip',
                                        )}
                                        data-testid="repo-wip-badge"
                                        data-tip={countLabel(wip.total, 'uncommitted change')}
                                      >
                                        {wipParts.join('  ')}
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>

                              <div className="og-repomgmt__row-actions" onClick={(event) => event.stopPropagation()}>
                                <IconButton
                                  icon={ExternalLink}
                                  size="sm"
                                  label={`Open ${entry.name} in external editor`}
                                  tip="Open in external editor"
                                  onClick={() => openInEditor(entry.path)}
                                />
                                <IconButton
                                  icon={List}
                                  size="sm"
                                  active={isDetailOpen}
                                  label={`Open repository details for ${entry.name}`}
                                  tip="Open repository details"
                                  onClick={() => setDetailPath((current) => (current && samePath(current, entry.path) ? null : entry.path))}
                                />
                                {section.id === 'open' && entry.tabId ? (
                                  <IconButton
                                    icon={X}
                                    size="sm"
                                    label={`Close tab for ${entry.name}`}
                                    tip="Close tab"
                                    onClick={() => closeTab(entry.tabId!)}
                                  />
                                ) : section.id === 'favorites' ? (
                                  <IconButton
                                    icon={X}
                                    size="sm"
                                    label={`Remove ${entry.name} from favorites`}
                                    tip="Remove from favorites"
                                    onClick={() => void toggleFavorite({ path: entry.path, name: entry.rawName ?? entry.name, lastOpened: Date.now() })}
                                  />
                                ) : section.id === 'recent' ? (
                                  <IconButton
                                    icon={X}
                                    size="sm"
                                    label={`Remove ${entry.name} from recent repositories`}
                                    tip="Remove from recent repositories"
                                    onClick={() => void api.app.removeRecentRepo(entry.path).then(() => refreshRecents())}
                                  />
                                ) : section.workspace ? (
                                  <IconButton
                                    icon={X}
                                    size="sm"
                                    label={`Remove ${entry.name} from ${section.workspace.name}`}
                                    tip="Remove from workspace"
                                    onClick={() => void removeRepoFromWorkspace(section.workspace!, entry.path)}
                                  />
                                ) : (
                                  <IconButton
                                    icon={EllipsisVertical}
                                    size="sm"
                                    label={`More actions for ${entry.name}`}
                                    tip="More actions"
                                    onClick={(event) => openDropdown(event.currentTarget, repoMenuItems(entry, section))}
                                  />
                                )}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      </div>

      {detailRepo && (
        <>
          <div
            className={cx('og-repomgmt__resizer', isResizingDrawer && 'og-repomgmt__resizer--dragging')}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize repository details panel"
            aria-valuemin={DRAWER_MIN_WIDTH}
            aria-valuemax={DRAWER_MAX_WIDTH}
            aria-valuenow={effectiveDrawerWidth ?? undefined}
            title="Drag to resize (double-click to reset)"
            data-testid="repo-details-resizer"
            tabIndex={0}
            onPointerDown={handleDrawerResizeStart}
            onPointerMove={handleDrawerResizeMove}
            onPointerUp={stopDrawerResize}
            onPointerCancel={stopDrawerResize}
            onDoubleClick={resetDrawerWidth}
            onKeyDown={handleDrawerResizeKeyDown}
          />
          <aside
            ref={drawerRef}
            className="og-repomgmt__drawer"
            style={effectiveDrawerWidth !== null ? { width: effectiveDrawerWidth } : undefined}
            data-testid="repo-details-drawer"
            aria-label="Repository details"
          >
          <div className="og-repomgmt__drawer-head">
            <div className="og-repomgmt__drawer-titles">
              <h2 className="og-truncate" data-tip={detailInspection?.fullName ? undefined : detailRepo.path}>
                {detailInspection?.fullName || detailRepo.name}
              </h2>
              <div className="og-repomgmt__drawer-path selectable mono og-truncate" title={detailRepo.path}>
                {detailRepo.path}
              </div>
            </div>
            <IconButton icon={X} size="sm" label="Close repository details" onClick={() => setDetailPath(null)} />
          </div>

          <div className="og-repomgmt__drawer-actions">
            <Button variant="outline" size="sm" icon={FolderOpen} onClick={() => void openRepo(detailRepo.path)}>
              Open repository
            </Button>
            {detailInspection?.webUrl && (
              <Button
                variant="outline"
                size="sm"
                icon={ExternalLink}
                onClick={() => void api.app.openExternal(detailInspection.webUrl!)}
              >
                {`Open in ${detailInspection.forgeName ?? 'browser'}`}
              </Button>
            )}
            <IconButton
              icon={Star}
              size="sm"
              className={cx('og-repomgmt__drawer-star', detailIsFavorite && 'og-repomgmt__drawer-star--on')}
              aria-pressed={detailIsFavorite}
              label={detailIsFavorite ? 'Remove from favorites' : 'Add to favorites'}
              onClick={() => void toggleFavorite({ path: detailRepo.path, name: detailRepo.rawName ?? detailRepo.name, lastOpened: Date.now() })}
            />
          </div>

          <div className="og-repomgmt__drawer-body">
            {readmeState.status === 'loading' && (
              <div className="og-repomgmt__drawer-empty">
                <Spinner />
                <span>Loading README…</span>
              </div>
            )}
            {readmeState.status === 'missing' && (
              <div className="og-repomgmt__drawer-empty">
                <FolderGit2 className="og-repomgmt__drawer-empty-icon" aria-hidden />
                <span>No README found in this repository.</span>
              </div>
            )}
            {readmeState.status === 'ready' && (
              <MarkdownView
                source={readmeState.content}
                path={readmeState.filename}
                repoPath={detailRepo.path}
                copyCodeBlocks
                onOpenFile={(filePath) => {
                  void openRepo(detailRepo.path).then((tab) => {
                    if (!tab || tab.kind !== 'repo') return
                    const store = useApp.getState().repoStores[tab.repoPath]
                    store?.getState().openView({ kind: 'file', path: filePath })
                  })
                }}
              />
            )}
          </div>
        </aside>
        </>
      )}
    </div>
  )
}
