import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { create } from 'zustand'
import type { LucideIcon } from 'lucide-react'
import {
  Archive,
  ArrowDownToLine,
  Bot,
  BotMessageSquare,
  ArrowUpToLine,
  CloudDownload,
  Database,
  Download,
  ExternalLink,
  FilePen,
  FilePlus,
  FileText,
  Folder,
  FolderGit2,
  FolderTree,
  History,
  PanelTop,
  GitBranch,
  GitBranchPlus,
  GitCommitHorizontal,
  GitCompareArrows,
  GitGraph,
  Keyboard,
  ListTodo,
  Moon,
  Radio,
  Redo2,
  Rocket,
  Search,
  Settings,
  SquareTerminal,
  Sun,
  Tag,
  Trash2,
  Undo2,
} from 'lucide-react'
import type { Commit } from '@opengit/core'
import { findLiveServerRoots, formatRepoTabLabel, resolveRepoDisplayName } from '@shared/settings'
import { CUSTOM_TERMINAL, customTerminalLabel } from '@shared/terminals'
import type { EditorInfo, LiveServerInfo, TerminalInfo } from '@shared/types'
import { api } from '@renderer/api/client'
import { isHtmlPath } from '@renderer/components/code/htmlUtils'
import { useApp } from '@renderer/state/appStore'
import { getRepoVisibility, hideCommitGraph, requestCommitGraphSearch, showCommitGraph } from '@renderer/state/actions/graphPane'
import { useUi } from '@renderer/state/uiStore'
import { openBotsWindow } from '@renderer/util/windowNavigation'
import {
  checkout,
  commitStaged,
  createBranch,
  diffToolRequest,
  editAnyFile,
  newFile,
  openBranchCleanup,
  openInDiffTool,
  openInEditor,
  openInTerminal,
  openRepository,
  promptCompareBranches,
  pull,
  push,
  stashSave,
  startAgentSession,
  terminalCommand,
  viewStash,
} from '@renderer/state/actions'
import { cloneRepository, initRepository } from '@renderer/state/actions/repository'
import {
  formatLiveServerRoot,
  liveServersForRepo,
  openWithLiveServer,
  startLiveServer,
  stopLiveServer,
} from '@renderer/state/actions/liveServer'
import { createWorkspaceDialog } from '@renderer/state/actions/workspaces'
import { fetch, openRemoteInBrowser, remoteWebUrl } from '@renderer/state/actions/remote'
import { undoLast, redoLast } from '@renderer/state/actions/history'
import { triggerUpdateAction } from '@renderer/state/actions/updater'
import type { RepoState } from '@renderer/state/repoStore'
import type { StoreApi } from 'zustand'
import { Kbd } from '@renderer/ui/Misc'
import { showShortcuts } from '@renderer/shell/help'
import { baseName, dirName, shortSha } from '@renderer/util/format'
import { fuzzyMatch, fuzzyScore } from '@renderer/util/fuzzy'
import { cx } from '@renderer/util/cx'
import './FuzzyFinder.css'

/**
 * What the finder lists: everything, as the command palette; or only the repositories to open,
 * the files of the repository to see the history of, or the open tabs.
 */
export type FuzzyMode = 'all' | 'repos' | 'files' | 'tabs'

interface FuzzyState {
  open: boolean
  mode: FuzzyMode
  toggle: (mode: FuzzyMode) => void
  close: () => void
}

const useFuzzy = create<FuzzyState>()((set) => ({
  open: false,
  mode: 'all',
  // The same shortcut again closes it; another one shows its own list instead.
  toggle: (mode) => set((state) => (state.open && state.mode === mode ? { open: false } : { open: true, mode })),
  close: () => set({ open: false }),
}))

/** Show or hide the fuzzy finder, with everything in it or only one kind of thing. */
export function openFuzzy(mode: FuzzyMode = 'all'): void {
  useFuzzy.getState().toggle(mode)
}

const PLACEHOLDERS: Record<Exclude<FuzzyMode, 'all'>, string> = {
  repos: 'Open a repository…',
  files: 'Find a file to view its history or blame…',
  tabs: 'Switch to an open tab…',
}

/** Something the fuzzy finder can jump to or run. */
interface Candidate {
  key: string
  group: string
  label: string
  keywords?: string
  hint?: string
  tip?: string
  icon: LucideIcon
  run: () => void | Promise<unknown>
}

const JETBRAINS_IDS = new Set(['idea', 'webstorm', 'pycharm', 'goland', 'rustrover', 'rider', 'clion', 'phpstorm', 'rubymine'])

function highlight(text: string, matches: number[] | null): ReactNode {
  if (!matches) return text
  const parts: ReactNode[] = []
  let cursor = 0
  for (const index of matches) {
    if (index > cursor) parts.push(text.slice(cursor, index))
    parts.push(
      <mark key={index} className="og-fuzzy__match">
        {text[index]}
      </mark>,
    )
    cursor = index + 1
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

function commands(
  store: StoreApi<RepoState> | null,
  editors: EditorInfo[],
  terminals: TerminalInfo[],
  updateReadyVersion: string | null,
  liveServers: Readonly<Record<string, LiveServerInfo>>,
): Candidate[] {
  const app = useApp.getState()
  const head = store?.getState().status?.head
  const branchHint = head?.type === 'branch' ? head.name : head?.type === 'detached' ? head.sha.slice(0, 7) : undefined
  const editorCommands: Candidate[] = store
    ? editors
        .filter((editor) => editor.available && editor.id !== '')
        .map((editor) => ({
          key: `open-in:${editor.id}`,
          group: 'Commands',
          label: `Open in ${editor.name}`,
          keywords: [
            'ide editor',
            editor.id === 'vscode' || editor.id === 'vscode-insiders' ? 'visual studio code' : '',
            JETBRAINS_IDS.has(editor.id) ? 'jetbrains' : '',
          ]
            .filter(Boolean)
            .join(' '),
          hint: branchHint,
          icon: ExternalLink,
          run: () => openInEditor(store.getState().path, editor.id),
        }))
    : []
  const customTerminalConfigured = Boolean(app.settings.customTerminal.command.trim())
  const terminalCommands: Candidate[] = store
    ? [
        ...terminals
          .filter((terminal) => terminal.available && terminal.id !== '')
          .map((terminal) => ({
            key: `open-terminal:${terminal.id}`,
            group: 'Commands',
            label: `Open in ${terminal.name}`,
            keywords: 'terminal shell external',
            hint: branchHint,
            icon: ExternalLink,
            run: () => openInTerminal(store.getState().path, terminal.id),
          })),
        ...(customTerminalConfigured
          ? [
              {
                key: `open-terminal:${CUSTOM_TERMINAL}`,
                group: 'Commands',
                label: `Open in ${customTerminalLabel(app.settings.customTerminal)}`,
                keywords: 'terminal shell external custom',
                hint: branchHint,
                icon: ExternalLink,
                run: () => openInTerminal(store.getState().path, CUSTOM_TERMINAL),
              },
            ]
          : []),
      ]
    : []
  const activeRepoLiveServers = store ? liveServersForRepo(liveServers, store.getState().path) : []
  const rootLiveServer = activeRepoLiveServers.find((server) => server.root === '')
  const knownLiveServerRoots = store
    ? (
        findLiveServerRoots(app.settings.liveServerRoots, {
          repoPath: store.getState().path,
          commonDir: store.getState().info?.commonDir,
          commonDirs: app.repoCommonDirs,
        })?.roots ?? []
      ).filter((root) => root !== '' && !activeRepoLiveServers.some((server) => server.root === root))
    : []
  const activeView = store?.getState().view
  const activeHtmlFile = activeView?.kind === 'file' && !activeView.rev && isHtmlPath(activeView.path) ? activeView.path : undefined
  const remoteBrowserCommands: Candidate[] = store
    ? store
        .getState()
        .remotes.flatMap((remote) => {
          const webUrl = remoteWebUrl(remote)
          if (!webUrl) return []
          return [
            {
              key: `open-remote:${remote.name}`,
              group: 'Commands',
              label: `Open ${remote.name} in browser`,
              keywords: `remote repository web github gitlab bitbucket azure ${webUrl}`,
              hint: webUrl.replace(/^https?:\/\//i, ''),
              icon: ExternalLink,
              run: () => void openRemoteInBrowser(remote),
            },
          ]
        })
    : []
  const graphExposed = store ? getRepoVisibility(store).graphExposed : false
  const repoCommands: Candidate[] = store
    ? [
        { key: 'fetch', group: 'Commands', label: 'Fetch', icon: CloudDownload, run: () => void fetch(store) },
        { key: 'pull', group: 'Commands', label: 'Pull', icon: ArrowDownToLine, run: () => void pull(store) },
        { key: 'push', group: 'Commands', label: 'Push', icon: ArrowUpToLine, run: () => void push(store) },
        { key: 'branch', group: 'Commands', label: 'Create a branch…', icon: GitBranchPlus, run: () => void createBranch(store) },
        { key: 'stash', group: 'Commands', label: 'Save to stash…', icon: Archive, run: () => void stashSave(store) },
        { key: 'commit', group: 'Commands', label: 'Commit staged changes', icon: GitCommitHorizontal, run: () => void commitStaged(store) },
        { key: 'edit-file', group: 'Commands', label: 'Edit a file…', icon: FilePen, run: () => void editAnyFile(store) },
        { key: 'new-file', group: 'Commands', label: 'New file…', icon: FilePlus, run: () => void newFile(store) },
        {
          key: 'toggle-graph',
          group: 'Commands',
          label: graphExposed ? 'Hide Commit Graph' : 'Show Commit Graph',
          keywords: 'commit graph pane toggle hide show layout',
          icon: GitGraph,
          run: () => {
            if (graphExposed) hideCommitGraph(store)
            else showCommitGraph(store)
          },
        },
        { key: 'terminal', group: 'Commands', label: 'Toggle terminal', icon: SquareTerminal, run: () => terminalCommand(store) },
        { key: 'agent', group: 'Commands', label: 'New agent session…', icon: Bot, run: () => void startAgentSession(store) },
        { key: 'agent-chat', group: 'Commands', label: 'Open agent chat', icon: Bot, run: () => store.getState().toggleChat() },
        {
          key: 'live-server:start',
          group: 'Commands',
          label: 'Live Server: Start (Go Live)',
          keywords: 'go live html preview server',
          hint: rootLiveServer ? `Port: ${rootLiveServer.port}` : undefined,
          icon: Radio,
          run: () => void startLiveServer(store.getState().path, { root: '', openInBrowser: true, filePath: activeHtmlFile }),
        },
        ...knownLiveServerRoots.map((root) => ({
          key: `live-server:start:${root}`,
          group: 'Commands' as const,
          label: `Live Server: Start (${formatLiveServerRoot(root)})`,
          keywords: `go live html preview server ${root}`,
          icon: Radio,
          run: () => void startLiveServer(store.getState().path, { root, openInBrowser: true, filePath: activeHtmlFile }),
        })),
        ...(activeRepoLiveServers.length === 1
          ? [
              {
                key: 'live-server:stop',
                group: 'Commands' as const,
                label: 'Live Server: Stop',
                keywords: `live server stop port ${activeRepoLiveServers[0].root}`,
                hint: activeRepoLiveServers[0].root
                  ? `${formatLiveServerRoot(activeRepoLiveServers[0].root)} · :${activeRepoLiveServers[0].port}`
                  : `Port: ${activeRepoLiveServers[0].port}`,
                icon: Radio,
                run: () => void stopLiveServer(store.getState().path, activeRepoLiveServers[0].root),
              },
            ]
          : activeRepoLiveServers.length > 1
            ? [
                ...activeRepoLiveServers.map((server) => ({
                  key: `live-server:stop:${server.root}`,
                  group: 'Commands' as const,
                  label: `Live Server: Stop (${formatLiveServerRoot(server.root)})`,
                  keywords: `live server stop port ${server.root}`,
                  hint: `Port: ${server.port}`,
                  icon: Radio,
                  run: () => void stopLiveServer(store.getState().path, server.root),
                })),
                {
                  key: 'live-server:stop-all',
                  group: 'Commands' as const,
                  label: 'Live Server: Stop All',
                  keywords: 'live server stop all ports',
                  hint: `${activeRepoLiveServers.length} running`,
                  icon: Radio,
                  run: () => void stopLiveServer(store.getState().path),
                },
              ]
            : []),
        ...(activeRepoLiveServers.length <= 1
          ? [
              {
                key: 'live-server:open',
                group: 'Commands' as const,
                label: 'Live Server: Open in Browser',
                keywords: 'live server open browser html preview',
                hint: activeRepoLiveServers[0] ? `Port: ${activeRepoLiveServers[0].port}` : undefined,
                icon: ExternalLink,
                run: () =>
                  void openWithLiveServer(
                    store.getState().path,
                    activeRepoLiveServers[0]
                      ? { root: activeRepoLiveServers[0].root, filePath: activeHtmlFile }
                      : activeHtmlFile,
                  ),
              },
            ]
          : activeRepoLiveServers.map((server) => ({
              key: `live-server:open:${server.root}`,
              group: 'Commands' as const,
              label: `Live Server: Open in Browser (${formatLiveServerRoot(server.root)})`,
              keywords: `live server open browser html preview ${server.root}`,
              hint: `Port: ${server.port}`,
              icon: ExternalLink,
              run: () => void openWithLiveServer(store.getState().path, { root: server.root, filePath: activeHtmlFile }),
            }))),
        ...editorCommands,
        { key: 'external-terminal', group: 'Commands', label: 'Open in an external terminal', icon: ExternalLink, run: () => openInTerminal(store.getState().path) },
        ...terminalCommands,
        ...remoteBrowserCommands,
        ...(diffToolRequest(store.getState().view, store.getState().status, '')
          ? [{ key: 'external-diff', group: 'Commands', label: 'Open file in external diff / merge tool', icon: ExternalLink, run: () => void openInDiffTool(store) }]
          : []),
        { key: 'history-search', group: 'Commands', label: 'Search the commit history', icon: Search, run: () => void requestCommitGraphSearch(store) },
        {
          key: 'compare-branches',
          group: 'Commands',
          label: 'Compare branches…',
          keywords: 'diff cherry rebased branches',
          icon: GitCompareArrows,
          run: () => void promptCompareBranches(store),
        },
        {
          key: 'cleanup-merged-branches',
          group: 'Commands',
          label: 'Clean up merged branches…',
          keywords: 'delete prune stale merged rebased patch branches cleanup',
          icon: Trash2,
          run: () => openBranchCleanup(store),
        },
        {
          key: 'scan-todos',
          group: 'Commands',
          label: 'Scan changes for TODOs',
          keywords: 'todo check comments changed lines diff working tree scan',
          icon: ListTodo,
          run: () => store.getState().openView({ kind: 'todoScan' }),
        },
        {
          key: 'code-search',
          group: 'Commands',
          label: 'Search file contents…',
          icon: FileText,
          run: () => store.getState().openView({ kind: 'search', text: '', regex: false, caseSensitive: false, wholeWord: false }),
        },
        { key: 'undo', group: 'Commands', label: `Undo: ${store.getState().undoStack.at(-1)?.label ?? 'nothing'}`, icon: Undo2, run: () => void undoLast(store) },
        { key: 'redo', group: 'Commands', label: `Redo: ${store.getState().redoStack.at(-1)?.label ?? 'nothing'}`, icon: Redo2, run: () => void redoLast(store) },
      ]
    : []
  return [
    { key: 'open', group: 'Commands', label: 'Open a repository…', icon: FolderGit2, run: () => void openRepository() },
    { key: 'clone', group: 'Commands', label: 'Clone a repository…', icon: Download, run: () => void cloneRepository() },
    { key: 'init', group: 'Commands', label: 'Create a repository…', icon: FolderGit2, run: () => void initRepository() },
    { key: 'workspace', group: 'Commands', label: 'Create a workspace…', icon: FolderGit2, run: () => void createWorkspaceDialog() },
    { key: 'launchpad', group: 'Commands', label: 'Open the Launchpad', icon: Rocket, run: () => app.showLaunchpad() },
    { key: 'open-bots', group: 'Commands', label: 'Open Bots', keywords: 'bots assistants chat window', icon: BotMessageSquare, run: () => void openBotsWindow() },
    { key: 'repo-management', group: 'Commands', label: 'Open Repository Management', keywords: 'repos workspaces favorites', icon: Folder, run: () => app.showRepoManagement() },
    { key: 'database', group: 'Commands', label: 'Open Database Tool', keywords: 'sql sqlite query table maintenance datagrip', icon: Database, run: () => app.showDatabase() },
    { key: 'preferences', group: 'Commands', label: 'Open Preferences', icon: Settings, run: () => app.showPreferences() },
    {
      key: 'theme',
      group: 'Commands',
      label: app.settings.theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme',
      icon: app.settings.theme === 'dark' ? Sun : Moon,
      run: () => void app.updateSettings({ theme: app.settings.theme === 'dark' ? 'light' : 'dark' }),
    },
    { key: 'shortcuts', group: 'Commands', label: 'Keyboard shortcuts', icon: Keyboard, run: showShortcuts },
    {
      key: 'check-updates',
      group: 'Commands',
      label:
        updateReadyVersion !== null
          ? updateReadyVersion
            ? `Restart to update to opengit ${updateReadyVersion}`
            : 'Restart to update'
          : 'Check for updates',
      keywords: 'update upgrade version release',
      icon: Download,
      run: () => triggerUpdateAction(),
    },
    ...repoCommands,
  ]
}

function repoCandidates(store: StoreApi<RepoState>): Candidate[] {
  const state = store.getState()
  const branches: Candidate[] = state.branches.map((branch) => ({
    key: `branch:${branch.name}`,
    group: branch.isLocal ? 'Branches' : 'Remote branches',
    label: branch.name,
    hint: branch.isCurrent ? 'current' : undefined,
    icon: GitBranch,
    run: () => void checkout(store, branch.name, { createLocal: branch.isRemote }),
  }))
  const tags: Candidate[] = state.tags.map((tag) => ({
    key: `tag:${tag.name}`,
    group: 'Tags',
    label: tag.name,
    hint: shortSha(tag.sha),
    icon: Tag,
    run: () => void checkout(store, tag.name),
  }))
  const stashes: Candidate[] = state.stashes.map((stash) => ({
    key: `stash:${stash.index}`,
    group: 'Stashes',
    label: stash.message,
    hint: `stash@{${stash.index}} on ${stash.branch}`,
    icon: Archive,
    run: () => viewStash(store, stash.index),
  }))
  const files: Candidate[] = (state.status?.files ?? []).map((file) => ({
    key: `file:${file.path}`,
    group: 'Changed files',
    label: baseName(file.path),
    hint: dirName(file.path),
    icon: FileText,
    run: () => {
      const targetKind = file.staged && !file.unstaged ? 'staged' : 'unstaged'
      state.openView({
        kind: 'diff',
        target: { kind: targetKind },
        path: file.path,
        oldPath: targetKind === 'staged' ? file.originalPath : undefined,
      })
    },
  }))
  return [...branches, ...tags, ...stashes, ...files]
}

/** Favorite and recent repositories, to open in a tab. */
function repoListCandidates(
  repoAliases: Readonly<Record<string, string>>,
  repoCommonDirs: Readonly<Record<string, string>>,
): Candidate[] {
  const app = useApp.getState()
  const seen = new Set<string>()
  const repos = [...app.favorites, ...app.recentRepos].filter((repo) => !seen.has(repo.path) && Boolean(seen.add(repo.path)))
  return [
    ...repos.map((repo) => {
      const displayName = resolveRepoDisplayName(repoAliases, {
        repoPath: repo.path,
        commonDirs: repoCommonDirs,
        fallbackName: repo.name,
      })
      return {
        key: `repo:${repo.path}`,
        group: app.favorites.some((item) => item.path === repo.path) ? 'Favorites' : 'Recent repositories',
        label: displayName,
        keywords: displayName !== repo.name ? `${repo.name} ${repo.path}` : repo.path,
        hint: repo.path,
        tip: repo.path,
        icon: FolderGit2,
        run: () => app.openRepo(repo.path),
      }
    }),
    { key: 'open', group: 'Commands', label: 'Browse for a repository…', icon: FolderGit2, run: () => void openRepository() },
  ]
}

/** Every file of the repository: its history, or its blame. */
function fileCandidates(store: StoreApi<RepoState>, paths: string[]): Candidate[] {
  return paths.flatMap((path) => [
    {
      key: `history:${path}`,
      group: 'File history',
      label: path,
      icon: History,
      run: () => store.getState().openView({ kind: 'history', path }),
    },
    {
      key: `blame:${path}`,
      group: 'Blame',
      label: path,
      icon: FileText,
      run: () => store.getState().openView({ kind: 'blame', path }),
    },
  ])
}

/** The open tabs, in the tab bar's order. */
function tabCandidates(
  repoAliases: Readonly<Record<string, string>>,
  repoCommonDirs: Readonly<Record<string, string>>,
): Candidate[] {
  const app = useApp.getState()
  return app.tabs.map((tab) => {
    if (tab.kind === 'repo') {
      const displayName = resolveRepoDisplayName(repoAliases, {
        repoPath: tab.repoPath,
        commonDir: tab.commonDir,
        commonDirs: repoCommonDirs,
        fallbackName: tab.name,
      })
      const label = formatRepoTabLabel(displayName, tab.worktree)
      return {
        key: `tab:${tab.id}`,
        group: 'Open tabs',
        label,
        keywords: displayName !== tab.name ? `${tab.name} ${tab.repoPath}` : tab.repoPath,
        hint: tab.repoPath,
        tip: tab.repoPath,
        icon: tab.worktree ? FolderTree : FolderGit2,
        run: () => app.activateTab(tab.id),
      }
    }
    return {
      key: `tab:${tab.id}`,
      group: 'Open tabs',
      label:
        tab.kind === 'launchpad'
          ? 'Launchpad'
          : tab.kind === 'repo-management'
            ? 'Repo Management'
            : tab.kind === 'database'
              ? 'Database'
              : tab.kind === 'preferences'
                ? 'Preferences'
                : 'Activity',
      icon: PanelTop,
      run: () => app.activateTab(tab.id),
    }
  })
}

function commitCandidates(store: StoreApi<RepoState>, commits: Commit[]): Candidate[] {
  return commits.map((commit) => ({
    key: `commit:${commit.sha}`,
    group: 'Commits',
    label: commit.summary,
    hint: `${shortSha(commit.sha)} · ${commit.author.name}${commit.author.email ? ` <${commit.author.email}>` : ''}`,
    keywords: [commit.sha, commit.author.name, commit.author.email, commit.committer.name, commit.committer.email, commit.body].filter(Boolean).join(' '),
    icon: GitCommitHorizontal,
    run: () => {
      store.getState().showCommit(commit.sha)
    },
  }))
}

/** A keyboard-driven palette for everything in the app. */
export function FuzzyFinder() {
  const open = useFuzzy((state) => state.open)
  const mode = useFuzzy((state) => state.mode)
  const close = useFuzzy((state) => state.close)
  const activeTab = useApp((state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null)
  // Selected unconditionally: the number of hooks must not depend on which tab is open.
  const activeRepoPath = activeTab?.kind === 'repo' ? activeTab.repoPath : null
  const repoStore = useApp((state) => (activeRepoPath ? state.repoStores[activeRepoPath] : undefined))
  const updateReadyVersion = useApp((state) =>
    state.settings.previewFeatures.oneClickUpdates && state.updateState.status === 'downloaded'
      ? (state.updateState.version ?? '')
      : null,
  )
  const liveServers = useApp((state) => state.liveServers)
  const liveServerRoots = useApp((state) => state.settings.liveServerRoots)
  const repoAliases = useApp((state) => state.settings.repoAliases)
  const repoCommonDirs = useApp((state) => state.repoCommonDirs)
  const graphHidden = useUi((state) => state.graphHidden)
  const [query, setQuery] = useState('')
  const [commits, setCommits] = useState<Commit[]>([])
  const [files, setFiles] = useState<string[]>([])
  const [editors, setEditors] = useState<EditorInfo[]>([])
  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement | null>(null)
  const list = useRef<HTMLDivElement | null>(null)

  const store = repoStore ?? null

  useEffect(() => {
    let current = true
    void api.app
      .listEditors()
      .then((found) => current && setEditors(found))
      .catch(() => undefined)
    void api.app
      .listTerminals()
      .then((found) => current && setTerminals(found))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [])

  useEffect(() => {
    if (!open || mode !== 'all' || !store) return
    let current = true
    void api.app
      .listEditors()
      .then((found) => current && setEditors(found))
      .catch(() => undefined)
    void api.app
      .listTerminals()
      .then((found) => current && setTerminals(found))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [open, mode, store])

  const base = useMemo(() => {
    if (mode === 'repos') return repoListCandidates(repoAliases, repoCommonDirs)
    if (mode === 'tabs') return tabCandidates(repoAliases, repoCommonDirs)
    if (mode === 'files') return store ? fileCandidates(store, files) : []
    return [...commands(store, editors, terminals, updateReadyVersion, liveServers), ...(store ? repoCandidates(store) : [])]
  }, [store, open, mode, files, editors, terminals, updateReadyVersion, liveServers, liveServerRoots, repoAliases, repoCommonDirs, graphHidden])

  // The files of the repository are read each time their list is asked for.
  useEffect(() => {
    setFiles([])
    if (!open || mode !== 'files' || !store) return
    let current = true
    void api.git
      .listFiles(store.getState().path)
      .then((found) => current && setFiles(found))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [open, mode, store])

  // Commit search goes to git; wait for the user to stop typing.
  useEffect(() => {
    setCommits([])
    if (!store || mode !== 'all' || query.trim().length < 2) return
    let current = true
    const timer = setTimeout(() => {
      void api.git
        .searchCommits(store.getState().path, { query: query.trim(), limit: 12 })
        .then((found) => current && setCommits(found))
        .catch(() => undefined)
    }, 180)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, store, mode])

  const candidates = useMemo(() => (store ? [...base, ...commitCandidates(store, commits)] : base), [base, commits, store])

  const results = useMemo(() => {
    const trimmed = query.trim()
    const scored = candidates
      .map((candidate) => {
        if (!trimmed) return { candidate, matches: [] as number[], score: 0 }
        const matches = fuzzyMatch(trimmed, candidate.label)
        if (matches) return { candidate, matches, score: fuzzyScore(candidate.label, matches) }
        if (candidate.keywords) {
          const combined = `${candidate.label} ${candidate.keywords}`
          const keywordMatches = fuzzyMatch(trimmed, combined)
          if (keywordMatches) return { candidate, matches: [] as number[], score: fuzzyScore(combined, keywordMatches) - 20 }
        }
        if (candidate.group === 'Commits') {
          return { candidate, matches: [] as number[], score: -50 }
        }
        return null
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => b.score - a.score)
    return scored
  }, [candidates, query])

  useEffect(() => setActive(0), [query, open, mode])

  useEffect(() => {
    if (!open) return
    setQuery('')
    // Let the input mount before focusing it.
    const timer = setTimeout(() => input.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [open, mode])

  // Keep the highlighted result in view.
  useEffect(() => {
    if (!open) return
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  if (!open) return null

  const run = (candidate: Candidate) => {
    close()
    void candidate.run()
  }

  const groups = new Set(results.map((result) => result.candidate.group))
  const limited = [...groups].flatMap((group) =>
    results.filter((result) => result.candidate.group === group).slice(0, mode === 'all' ? (query.trim() ? 15 : 7) : 50),
  )

  return (
    <div
      className="og-fuzzy-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div className="og-fuzzy" role="dialog" aria-label="Fuzzy finder">
        <div className="og-fuzzy__input-wrap">
          <input
            ref={input}
            className="og-input og-input--mono og-fuzzy__input"
            placeholder={mode !== 'all' ? PLACEHOLDERS[mode] : store ? 'Branch, tag, commit, file or command…' : 'Type a command…'}
            aria-label="Search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                if (limited.length === 0) return
                setActive((current) => (current + (event.key === 'ArrowDown' ? 1 : -1) + limited.length) % limited.length)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                const chosen = limited[active]
                if (chosen) run(chosen.candidate)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                close()
              }
            }}
          />
          <span className="og-fuzzy__hint">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            <Kbd>↵</Kbd>
            <Kbd>esc</Kbd>
          </span>
        </div>
        <div className="og-fuzzy__list" ref={list} role="listbox">
          {limited.length === 0 && <div className="og-empty">No matches for "{query.trim()}".</div>}
          {limited.map((result, index) => {
            const Icon = result.candidate.icon
            const showHeader = index === 0 || limited[index - 1].candidate.group !== result.candidate.group
            return (
              <div key={result.candidate.key}>
                {showHeader && <div className="og-fuzzy__group">{result.candidate.group}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  data-active={index === active}
                  data-tip={result.candidate.tip}
                  className={cx('og-fuzzy__item', index === active && 'og-fuzzy__item--active')}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => run(result.candidate)}
                >
                  <Icon className="og-fuzzy__icon" aria-hidden />
                  <span className="og-fuzzy__label">
                    {highlight(result.candidate.label, result.matches)}
                  </span>
                  {result.candidate.hint && <span className="og-fuzzy__detail">{result.candidate.hint}</span>}
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
