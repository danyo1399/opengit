import { useCallback, useEffect, useState } from 'react'
import type { StoreApi } from 'zustand'
import type { MenuAction } from '@shared/types'
import { api, useAppEvent } from '@renderer/api/client'
import { bootstrapApp, useApp, type AppState } from '@renderer/state/appStore'
import { useReposLifecycle } from '@renderer/state/repoLifecycle'
import {
  navigateToNotificationById,
  notifyAgentChatEvent,
  notifyBotEvent,
  notifyBotRoutineFailure,
  notifyDatabaseAlert,
  startNotificationEngagementTracking,
} from '@renderer/state/notificationsStore'
import { checkoutCoordinator } from '@renderer/state/checkoutStore'
import { useRunningChats } from '@renderer/state/runningAgentsStore'
import { useCliAgents } from '@renderer/state/cliAgentsStore'
import { useBots } from '@renderer/state/botStore'
import { usePrompts } from '@renderer/state/promptsStore'
import { useMcp } from '@renderer/state/mcpStore'
import { useSecrets } from '@renderer/state/secretsStore'
import { commitStaged, createBranch, followLink, newFile, openInDiffTool, stageAll, stagePaths, unstageAll, unstagePaths } from '@renderer/state/actions'
import { syncRepository } from '@renderer/state/actions/remote'
import { startAgentSession } from '@renderer/state/actions/agents'
import {
  addTerminal,
  adoptCliAgentSession,
  adoptedAgentStatusHeard,
  adoptedTerminalExited,
  agentStatusHeard,
  closeTerminal,
  terminalExited,
} from '@renderer/state/actions/terminal'
import { handleExternalWorktreeRemoved } from '@renderer/state/actions/worktrees'
import { cloneRepository, initRepository, openInTerminal, openRepository, terminalCommand } from '@renderer/state/actions/repository'
import { undoLast, redoLast } from '@renderer/state/actions/history'
import { handleUpdateState, triggerUpdateAction } from '@renderer/state/actions/updater'
import { trackPointer } from '@renderer/state/actions/drop'
import { activeWorktreeTerminal, worktreeTerminals, type RepoState } from '@renderer/state/repoStore'
import { requestGraphSearch, requestLeftFilter, requestLeftPanelToggle, useUi } from '@renderer/state/uiStore'
import { samePath } from '@renderer/util/paths'
import { TERMINAL_SHORTCUTS, ZOOM_SHORTCUTS, matchShortcut, type ShortcutId } from '@renderer/util/shortcuts'
import { stepZoom } from '@shared/settings'
import { TabBar } from '@renderer/shell/TabBar'
import { GitPrerequisiteBanner } from '@renderer/shell/GitPrerequisiteBanner'
import { StatusBar } from '@renderer/shell/StatusBar'
import { showAbout, showShortcuts } from '@renderer/shell/help'
import { UiHost } from '@renderer/ui/UiHost'
import { FuzzyFinder, openFuzzy } from '@renderer/views/FuzzyFinder'
import { LaunchpadView } from '@renderer/views/LaunchpadView'
import { RepoManagementView } from '@renderer/views/RepoManagementView'
import { DatabaseView } from '@renderer/views/DatabaseView'
import { ActivityView } from '@renderer/views/ActivityView'
import { useActivity } from '@renderer/state/activityStore'
import { BackgroundJobsView } from '@renderer/views/BackgroundJobsView'
import { BotsDashboardView } from '@renderer/views/BotsDashboardView'
import { CliSessionsView } from '@renderer/views/CliSessionsView'
import { useJobs } from '@renderer/state/jobsStore'
import { WorkflowsView } from '@renderer/views/WorkflowsView'
import { useWorkflows } from '@renderer/state/workflowsStore'
import { PreferencesView } from '@renderer/views/PreferencesView'
import { RepoView } from '@renderer/views/RepoView'
import { GalleryView } from '@renderer/views/dev/GalleryView'
import { WelcomeView } from '@renderer/views/WelcomeView'

const TYPING_TARGETS = 'input, textarea, select, [contenteditable="true"]'

/** The store of the repository on screen, if a repository tab is active. */
function activeRepoStore(app: AppState): StoreApi<RepoState> | undefined {
  const tab = app.tabs.find((item) => item.id === app.activeTabId)
  return tab?.kind === 'repo' ? app.repoStores[tab.repoPath] : undefined
}

/** True when a key was pressed while typing in a field, where shortcuts mostly stand back. */
function isTyping(event: KeyboardEvent): boolean {
  return event.target instanceof Element && event.target.closest(TYPING_TARGETS) !== null
}

/** True when the focus is in a text field right now. */
function isEditing(): boolean {
  const element = document.activeElement
  return element instanceof Element && element.closest(TYPING_TARGETS) !== null
}

/**
 * Carry out a menu command. Keyboard shortcuts call this too, since the menu
 * shows them without registering them: the interface resolves the keys itself.
 */
export function runShortcut(action: MenuAction, app: AppState = useApp.getState(), store: StoreApi<RepoState> | undefined = activeRepoStore(app), typing = false): void {
  switch (action) {
    case 'new-tab':
      app.goHome()
      break
    case 'open-repo':
      void openRepository()
      break
    case 'clone-repo':
      void cloneRepository()
      break
    case 'init-repo':
      void initRepository()
      break
    case 'close-tab':
      // A file or a diff open over the graph closes first, then the tab.
      if (store?.getState().view) store.getState().closeView()
      else if (app.activeTabId) app.closeTab(app.activeTabId)
      break
    case 'preferences':
      app.showPreferences()
      break
    case 'activity':
      app.showActivity()
      break
    case 'jobs':
      app.showJobs()
      break
    case 'bots-dashboard':
      app.showBotsDashboard()
      break
    case 'cli-sessions':
      app.showCliSessions()
      break
    case 'workflows':
      app.showWorkflows()
      break
    case 'launchpad':
      app.showLaunchpad()
      break
    case 'repo-management':
      app.showRepoManagement()
      break
    case 'database':
      app.showDatabase()
      break
    case 'toggle-theme':
      void app.updateSettings({ theme: app.settings.theme === 'dark' ? 'light' : 'dark' })
      break
    case 'shortcuts':
      showShortcuts()
      break
    case 'about':
      if (app.info) showAbout(app.info)
      break
    case 'check-updates':
      triggerUpdateAction()
      break
    case 'fuzzy':
      openFuzzy()
      break
    case 'terminal':
      if (store) terminalCommand(store)
      break
    case 'agent-session':
      if (store) void startAgentSession(store)
      break
    case 'new-file':
      if (store) void newFile(store)
      break
    case 'undo':
      // From the menu while typing in a field, undo edits the text; the keyboard never gets here
      // for that case, because Chromium handles Cmd+Z in a field by itself.
      if (typing) document.execCommand('undo')
      else if (store) void undoLast(store)
      break
    case 'redo':
      if (typing) document.execCommand('redo')
      else if (store) void redoLast(store)
      break
    case 'select-all': {
      const active = document.activeElement
      if (active instanceof Element && active.closest('.og-terminal')) break
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
        active.select()
        break
      }
      const ev = new CustomEvent('opengit:select-all', { cancelable: true })
      window.dispatchEvent(ev)
      if (!ev.defaultPrevented) document.execCommand('selectAll')
      break
    }
    case 'zoom-in':
    case 'zoom-out':
    case 'zoom-reset': {
      const current = app.settings.zoom
      const zoom = action === 'zoom-reset' ? 100 : stepZoom(current, action === 'zoom-in' ? 1 : -1)
      if (zoom !== current) void app.updateSettings({ zoom })
      break
    }
  }
}

/** Shortcuts that work while typing in a field: the ones a field has no use of its own for. */
const WHILE_TYPING: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'create-branch',
  'fetch-all',
  'stage-all',
  'unstage-all',
  'focus-commit-message',
  'command-palette',
  'search-commits',
  'focus-left-filter',
  'open-repo-palette',
  'file-history',
  'open-repo',
  'new-tab',
  'close-tab',
  'close-view',
  'next-tab',
  'previous-tab',
  'tab-n',
  'favorite-n',
  'toggle-left-panel',
  'toggle-details-panel',
  'toggle-explorer',
  'toggle-terminal',
  'new-terminal',
  'close-terminal',
  'next-terminal',
  'previous-terminal',
  'terminal-n',
  'tabs-list',
  'launchpad',
  'preferences',
  'shortcuts',
])

/** The tabs in the tab bar's order: Repo Management and Launchpad first, then the others as opened. */
function tabOrder(app: AppState): string[] {
  return [
    'repo-management',
    'launchpad',
    ...app.tabs.filter((tab) => tab.kind !== 'launchpad' && tab.kind !== 'repo-management').map((tab) => tab.id),
  ]
}

function activateTab(app: AppState, id: string): void {
  if (id === 'repo-management') app.showRepoManagement()
  else if (id === 'launchpad') app.showLaunchpad()
  else app.activateTab(id)
}

/** Show the terminal that is `offset` tabs away from the one on show, round the ends. */
function cycleTerminal(store: StoreApi<RepoState>, offset: number): void {
  const state = store.getState()
  const terminals = worktreeTerminals(state)
  if (terminals.length === 0) return
  const active = activeWorktreeTerminal(state)
  const index = terminals.findIndex((tab) => tab.id === active)
  const next = terminals[(Math.max(0, index) + offset + terminals.length) % terminals.length]
  store.setState({ activeTerminal: next.id, terminalOpen: true })
}

/** The file a diff over the graph shows, when it is one of the working tree's: what S and U stage and unstage. */
function currentFile(store: StoreApi<RepoState>): { path: string; staged: boolean; unstaged: boolean; untracked: boolean } | null {
  const { view, status } = store.getState()
  if (view?.kind !== 'diff' || !view.path || !['unstaged', 'staged', 'worktree'].includes(view.target.kind)) return null
  const file = status?.files.find((item) => item.path === view.path)
  return file ? { path: file.path, staged: file.staged, unstaged: file.unstaged, untracked: file.untracked } : null
}

/** Put the cursor in the commit message, opening the panel of the working tree's changes for it. */
function focusCommitMessage(store: StoreApi<RepoState>): void {
  const state = store.getState()
  state.closeView()
  state.inspect(null)
  // The panel renders on the next frame.
  requestAnimationFrame(() => document.querySelector<HTMLInputElement>('[data-testid="commit-summary"]')?.focus())
}

/**
 * Carry out a shortcut. True when it did something, so that the key goes no further. Some are
 * listed only to be shown: the commit graph moves its selection itself, the commit message
 * commits itself, and the application menu goes full screen. The zoom keys are taken before this.
 */
function runKey(id: ShortcutId, digit: number | undefined, app: AppState, store: StoreApi<RepoState> | undefined, typing: boolean): boolean {
  switch (id) {
    case 'command-palette':
      openFuzzy()
      return true
    case 'open-repo-palette':
      openFuzzy('repos')
      return true
    case 'tabs-list':
      openFuzzy('tabs')
      return true
    case 'new-tab':
    case 'open-repo':
    case 'close-tab':
    case 'launchpad':
    case 'preferences':
    case 'shortcuts':
    case 'undo':
    case 'redo':
      runShortcut(id, app, store, typing)
      return true
    case 'next-tab':
    case 'previous-tab': {
      const order = tabOrder(app)
      const index = order.indexOf(app.activeTabId ?? '')
      const next = order[(index + (id === 'next-tab' ? 1 : -1) + order.length) % order.length]
      activateTab(app, next)
      return true
    }
    case 'tab-n': {
      // The Launchpad is the first tab; the others follow their order in the tab bar.
      const target = digit === undefined ? undefined : tabOrder(app)[digit - 1]
      if (target) activateTab(app, target)
      return target !== undefined
    }
    case 'favorite-n':
      if (digit !== undefined) app.openFavorite(digit - 1)
      return true
    case 'toggle-left-panel':
      if (!store) return false
      requestLeftPanelToggle()
      return true
    case 'close-view': {
      // Escape closes what is open over the commit graph. On the graph itself, it closes the right
      // panel, unless it is leaving a text box. It goes on to the field either way.
      if (!store) return false
      const state = store.getState()
      if (state.view) state.closeView()
      else if (state.panelOpen && !typing) state.closePanel()
      return false
    }
    default:
      break
  }

  if (!store) return false
  const state = store.getState()
  switch (id) {
    case 'create-branch':
      void createBranch(store)
      return true
    case 'fetch-all':
      void syncRepository(store)
      return true
    case 'commit':
      void commitStaged(store)
      return true
    case 'stage-file':
    case 'unstage-file': {
      const file = currentFile(store)
      if (!file) return false
      if (id === 'stage-file' && (file.unstaged || file.untracked)) {
        void stagePaths(store, [file.path])
      } else if (id === 'unstage-file' && file.staged) {
        void unstagePaths(store, [file.path])
      }
      return true
    }
    case 'stage-all':
      void stageAll(store)
      return true
    case 'unstage-all':
      void unstageAll(store)
      return true
    case 'focus-commit-message':
      focusCommitMessage(store)
      return true
    case 'open-terminal':
      openInTerminal(state.path)
      return true
    case 'search-commits':
      requestGraphSearch()
      return true
    case 'focus-left-filter':
      requestLeftFilter()
      return true
    case 'file-history':
      openFuzzy('files')
      return true
    case 'external-diff':
      return openInDiffTool(store)
    case 'toggle-details-panel':
      if (state.panelOpen) state.closePanel()
      else state.inspect(state.selected[0] ?? null)
      return true
    case 'toggle-explorer':
      state.toggleExplorer()
      return true
    case 'toggle-terminal':
      terminalCommand(store)
      return true
    case 'new-terminal':
      void addTerminal(store)
      return true
    case 'close-terminal': {
      const active = activeWorktreeTerminal(state)
      if (!state.terminalOpen || !active) return false
      closeTerminal(store, active)
      return true
    }
    case 'next-terminal':
      cycleTerminal(store, 1)
      return true
    case 'previous-terminal':
      cycleTerminal(store, -1)
      return true
    case 'terminal-n': {
      const tab = digit === undefined ? undefined : worktreeTerminals(state)[digit - 1]
      if (!tab) return false
      store.setState({ activeTerminal: tab.id, terminalOpen: true })
      return true
    }
    default:
      return false
  }
}

function App() {
  const [bootError, setBootError] = useState('')
  const info = useApp((state) => state.info)
  const tabs = useApp((state) => state.tabs)
  const activeId = useApp((state) => state.activeTabId)
  const activeTab = tabs.find((tab) => tab.id === activeId) ?? null
  const activeRepoPath = activeTab?.kind === 'repo' ? activeTab.repoPath : null
  // Selected unconditionally: the number of hooks must not depend on which tab is open.
  const repoStore = useApp((state) => (activeRepoPath ? state.repoStores[activeRepoPath] : undefined))

  useEffect(() => {
    trackPointer()
    bootstrapApp()
      .then(() => {
        void useWorkflows.getState().hydrate()
      })
      .catch((error: unknown) => {
        const reason = String(error)
        setBootError(reason)
        void api.app.reportStartupFailure(reason).catch(() => undefined)
      })
  }, [])
  useEffect(() => startNotificationEngagementTracking(), [])
  useReposLifecycle()

  // React to what the main process reports.
  useAppEvent('repo:changed', ({ repoPath, reason, commonDir }) => {
    useApp.getState().repoChanged(repoPath, reason)
    checkoutCoordinator.notifyRepoChanged(repoPath, reason, commonDir)
  })
  useAppEvent('git:checkouts', ({ commonDir, checkouts }) => {
    checkoutCoordinator.receiveExternalUpdate(commonDir, checkouts)
  })
  useAppEvent('git:status', (gitStatus) => useApp.getState().setGitStatus(gitStatus))
  useAppEvent('op:busy', ({ repoPath, busy, label }) => useApp.getState().setBusy(repoPath, busy ? label : undefined))
  useAppEvent('git:progress', ({ repoPath, progress }) => useApp.getState().setProgress(repoPath, progress))
  useAppEvent('activity:entry', ({ entry }) => useActivity.getState().add(entry))
  useAppEvent('app:database-alert', (alert) => notifyDatabaseAlert(alert))
  useAppEvent('app:link', ({ link }) => void followLink(link))
  // Noted for every repository's terminals, whichever is on show and whether its tab is: the Agents view goes by it.
  const terminalsOf = (id: string): StoreApi<RepoState>[] =>
    Object.values(useApp.getState().repoStores).filter((store) => store.getState().terminals.some((tab) => tab.id === id))
  useAppEvent('terminal:exit', ({ id, exitCode }) => {
    const stores = terminalsOf(id)
    if (stores.length > 0) {
      for (const store of stores) terminalExited(store, id, exitCode)
    } else {
      adoptedTerminalExited(id, exitCode)
    }
  })
  useAppEvent('agent:status', ({ id, status, agent, sessionId, prompt, cliAgentId }) => {
    const stores = terminalsOf(id)
    if (stores.length > 0) {
      for (const store of stores) agentStatusHeard(store, id, status, agent, sessionId, prompt, cliAgentId)
    } else {
      adoptedAgentStatusHeard(id, status, agent, sessionId, cliAgentId)
    }
  })
  useAppEvent('cli_agent:launched', (launched) => {
    adoptCliAgentSession(launched)
  })
  useAppEvent('agent:savedSessions', ({ sessions }) => {
    useApp.getState().receiveSavedAgentSessions(sessions)
  })
  useAppEvent('worktree:removed', (event) => {
    void handleExternalWorktreeRemoved(event)
  })
  useAppEvent('events:batch', (batch) => useCliAgents.getState().receiveBatch(batch))
  useAppEvent('chat:event', ({ cwd, checkoutPath, sessionId, event }) => {
    const ownerPath = checkoutPath ?? cwd
    notifyAgentChatEvent(ownerPath, sessionId, event, cwd)
    useRunningChats.getState().observeEvent(ownerPath, sessionId, event, cwd)
    if ((event.type === 'tool_end' && !event.isError) || event.type === 'settled') {
      const targetStore = Object.values(useApp.getState().repoStores).find((s) => samePath(s.getState().path, ownerPath))
      if (targetStore) void targetStore.getState().refresh('worktree')
    }
  })
  useAppEvent('chat:sessions', ({ cwd, checkoutPath, sessions }) =>
    useRunningChats.getState().syncSessions(checkoutPath ?? cwd, sessions),
  )
  useAppEvent('bots:event', ({ botId, event }) => {
    useBots.getState().observeEvent(botId, event)
    notifyBotEvent(botId, event)
  })
  useAppEvent('bots:conversation-cleared', (payload) => useBots.getState().observeConversationCleared(payload))
  useAppEvent('bots:list', (payload) => useBots.getState().syncBots(payload))
  useAppEvent('bots:channel', (payload) => useBots.getState().observeChannelEvent(payload))
  useAppEvent('bots:attachments', (payload) => useBots.getState().syncBotAttachments(payload))
  useAppEvent('bots:knowledge', (payload) => useBots.getState().syncBotKnowledge(payload))
  useAppEvent('bots:skill-library', (payload) => useBots.getState().observeSkillLibraryChanged(payload))
  useAppEvent('bots:pins', (payload) => useBots.getState().syncBotPins(payload))
  useAppEvent('bots:routines', (payload) => useBots.getState().syncBotRoutines(payload))
  useAppEvent('bots:routine-failed', (payload) => notifyBotRoutineFailure(payload))
  useAppEvent('bots:tasks', (payload) => useBots.getState().syncBotTasks(payload))
  useAppEvent('prompts:changed', (library) => usePrompts.getState().receive(library))
  useAppEvent('secrets:changed', (state) => useSecrets.getState().receive(state))
  useAppEvent('mcp:changed', (state) => useMcp.getState().receive(state))
  useAppEvent('jobs:changed', (payload) => useJobs.getState().receive(payload))
  useAppEvent('workflows:changed', (payload) => useWorkflows.getState().receiveChanged(payload))
  useAppEvent('workflow:host-action', (event) => void useWorkflows.getState().handleHostAction(event))
  useEffect(() => () => useWorkflows.getState().clearWorkflowToasts(), [])
  useAppEvent('notification:clicked', ({ id }) => void navigateToNotificationById(id))
  useAppEvent('github:hosts', ({ hosts }) => useApp.getState().noteGitHubHosts(hosts.map((item) => item.host)))
  useAppEvent('jira:account', () => useApp.getState().noteJiraAccountChanged())
  useAppEvent('settings:changed', (settings) => {
    useApp.getState().receiveSettings(settings)
    void useBots.getState().hydrate()
  })
  useAppEvent('repo:pins', (payload) => useApp.getState().receiveRepoPins(payload))
  useAppEvent('update:state', handleUpdateState)
  useAppEvent('liveServer:changed', ({ servers }) => useApp.getState().receiveLiveServers(servers))
  useAppEvent('menu:action', ({ action }) => runShortcut(action, useApp.getState(), activeRepoStore(useApp.getState()), isEditing()))

  const onKey = useCallback((event: KeyboardEvent) => {
    // A key a field or an editor took for itself, e.g. Cmd+F searching in a file, is not a shortcut.
    if (event.isComposing || event.defaultPrevented) return
    const app = useApp.getState()
    const ui = useUi.getState()
    const platform = app.info?.platform
    if (!platform) return
    const match = matchShortcut(event, platform === 'darwin')
    if (!match) return
    if (ZOOM_SHORTCUTS.has(match.id)) {
      runShortcut(match.id as MenuAction, app)
      event.preventDefault()
      return
    }
    // Dialogs, menus, and escape layers (such as image preview lightboxes) handle their own keys.
    if (ui.dialog || ui.menu || document.querySelector('[data-escape-layer]')) return
    // The terminal has every key of its own: Escape, Ctrl+P and the rest mean something to the
    // shell. The ones it lets through work the terminal panel and the tabs.
    const inTerminal = event.target instanceof Element && event.target.closest('.og-terminal') !== null
    if (inTerminal ? !TERMINAL_SHORTCUTS.has(match.id) : isTyping(event) && !WHILE_TYPING.has(match.id)) return
    if (runKey(match.id, match.digit, app, activeRepoStore(app), isTyping(event))) event.preventDefault()
  }, [])

  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  let content
  if (bootError) {
    content = (
      <div className="og-empty" role="alert">
        <div className="og-empty__title">opengit could not start</div>
        <div className="selectable">{bootError}</div>
      </div>
    )
  } else if (!info) {
    content = null
  } else if (info.gallery) {
    content = <GalleryView gallery={info.gallery} />
  } else if (!activeTab) {
    content = <WelcomeView />
  } else if (activeTab.kind === 'launchpad') {
    content = <LaunchpadView />
  } else if (activeTab.kind === 'repo-management') {
    content = <RepoManagementView />
  } else if (activeTab.kind === 'database') {
    content = <DatabaseView />
  } else if (activeTab.kind === 'preferences') {
    content = <PreferencesView />
  } else if (activeTab.kind === 'activity') {
    content = <ActivityView />
  } else if (activeTab.kind === 'jobs') {
    content = <BackgroundJobsView />
  } else if (activeTab.kind === 'bots-dashboard') {
    content = <BotsDashboardView />
  } else if (activeTab.kind === 'cli-sessions') {
    content = <CliSessionsView />
  } else if (activeTab.kind === 'workflows') {
    content = <WorkflowsView />
  } else if (repoStore) {
    content = <RepoView key={activeTab.repoPath} store={repoStore} />
  }

  return (
    <div className="og-app">
      {info && !info.gallery && <TabBar />}
      {info && !info.gallery && info.gitStatus.status !== 'ok' && <GitPrerequisiteBanner />}
      <div className="og-app__body">{content}</div>
      {info && !info.gallery && <StatusBar />}
      {info && !info.gallery && <FuzzyFinder />}
      <UiHost />
    </div>
  )
}

export default App
