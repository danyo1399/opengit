import type { MouseEvent } from 'react'
import { BarChart3, Bell, BotMessageSquare, Database, Folder, FolderTree, Layers, Menu, Plus, Rocket, Settings, SquareTerminal, Workflow, X } from 'lucide-react'
import { useApp, type Tab } from '@renderer/state/appStore'
import { useBots } from '@renderer/state/botStore'
import { DEFAULT_PROFILE, profileInitials, profileLabel } from '@shared/profiles'
import { formatRepoTabLabel, resolveRepoDisplayName } from '@shared/settings'
import { openContextMenu, openDropdown, type MenuItem } from '@renderer/state/uiStore'
import { shortcutLabel } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { platform } from '@renderer/util/platform'
import { openBotsWindow } from '@renderer/util/windowNavigation'
import { openRepositoryContextMenu } from '@renderer/state/actions/repoContextMenu'
import { cloneRepository, initRepository, openRepository } from '@renderer/state/actions/repository'
import { newProfile, openProfileWindow, switchProfile } from '@renderer/state/actions/profiles'
import { showAbout, showShortcuts } from './help'
import { NotificationBell } from './NotificationBell'
import { RunningAgentsIndicator } from './RunningAgentsIndicator'
import { UpdateButton } from './UpdateButton'
import { triggerUpdateAction } from '@renderer/state/actions/updater'
import { IconButton } from '@renderer/ui/Button'

type ClosableTab = Extract<Tab, { kind: 'repo' } | { kind: 'preferences' } | { kind: 'activity' } | { kind: 'jobs' } | { kind: 'cli-sessions' } | { kind: 'bots-dashboard' } | { kind: 'workflows' } | { kind: 'database' } | { kind: 'notifications' }>

/** The app's mark: a stylised branch. */
export function AppLogo({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" fill="var(--accent)" />
      <path d="M10 8v16M10 16c0-4 4-4 8-4 3 0 4-1.5 4-4" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
      <circle cx="10" cy="8" r="2.6" fill="#fff" />
      <circle cx="10" cy="24" r="2.6" fill="#fff" />
      <circle cx="22" cy="8" r="2.6" fill="#fff" />
    </svg>
  )
}

function RepoTab({ tab, active, busy }: { tab: ClosableTab; active: boolean; busy: boolean }) {
  const repoAliases = useApp((state) => state.settings.repoAliases)
  const { activateTab, closeTab } = useApp.getState()
  const label =
    tab.kind === 'repo'
      ? formatRepoTabLabel(
          resolveRepoDisplayName(repoAliases, { repoPath: tab.repoPath, commonDir: tab.commonDir, fallbackName: tab.name }),
          tab.worktree,
        )
      : tab.kind === 'preferences'
        ? 'Preferences'
        : tab.kind === 'database'
          ? 'Database'
          : tab.kind === 'jobs'
            ? 'Background jobs'
            : tab.kind === 'bots-dashboard'
              ? 'Bots Dashboard'
              : tab.kind === 'cli-sessions'
                ? 'CLI Sessions'
                : tab.kind === 'workflows'
                  ? 'Workflows'
                  : tab.kind === 'notifications'
                    ? 'Notifications'
                    : 'Activity log'

  const onContext = (event: MouseEvent) => {
    const closeItem: MenuItem = { label: 'Close', shortcut: shortcutLabel('Mod+W', platform()), onSelect: () => closeTab(tab.id) }
    if (tab.kind === 'repo') {
      void openRepositoryContextMenu(
        event,
        { repoPath: tab.repoPath, commonDir: tab.commonDir, fallbackName: tab.name },
        { includeOpen: false, extraItems: [closeItem] },
      )
      return
    }
    event.preventDefault()
    openContextMenu(event, [closeItem])
  }

  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      data-tab-id={tab.id}
      data-tip={tab.kind === 'repo' ? tab.repoPath : undefined}
      className={cx('og-tab', active && 'og-tab--active')}
      onClick={() => activateTab(tab.id)}
      onAuxClick={(event) => {
        // Middle click closes the tab.
        if (event.button === 1) closeTab(tab.id)
      }}
      onContextMenu={onContext}
    >
      {busy ? (
        <span className="og-spinner" />
      ) : tab.kind === 'repo' && tab.worktree ? (
        <FolderTree className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'database' ? (
        <Database className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'jobs' ? (
        <Layers className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'bots-dashboard' ? (
        <BarChart3 className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'cli-sessions' ? (
        <SquareTerminal className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'workflows' ? (
        <Workflow className="og-tab__icon" aria-hidden />
      ) : tab.kind === 'notifications' ? (
        <Bell className="og-tab__icon" aria-hidden />
      ) : (
        <span className="og-tab__dot" />
      )}
      <span className="og-tab__label">{label}</span>
      <span
        className="og-tab__close"
        role="button"
        aria-label={`Close ${label}`}
        onClick={(event) => {
          event.stopPropagation()
          closeTab(tab.id)
        }}
      >
        <X />
      </span>
    </button>
  )
}

/** The profile menu: switching restarts the app in another profile; one opened in a new window runs beside this one. */
function profileMenu(): MenuItem[] {
  const { current, profiles } = useApp.getState().profiles
  const others = profiles.filter((profile) => profile.id !== current)
  return [
    { type: 'label', label: 'Profile' },
    ...profiles.map((profile) => ({
      label: profileLabel(profile),
      checked: profile.id === current,
      onSelect: profile.id === current ? undefined : () => void switchProfile(profile),
    })),
    { type: 'separator' },
    ...(others.length > 0
      ? [{ label: 'Open in new window', submenu: others.map((profile) => ({ label: profile.name, onSelect: () => void openProfileWindow(profile) })) }]
      : []),
    { label: 'New profile…', onSelect: () => void newProfile() },
    { label: 'Manage profiles…', onSelect: () => useApp.getState().showPreferences('profiles') },
  ]
}

/** The profile the app runs in, by its initials, and the way to the others. */
export function ProfileButton() {
  const { current, profiles } = useApp((state) => state.profiles)
  const active = profiles.find((profile) => profile.id === current) ?? DEFAULT_PROFILE
  /** Read again first: a copy of the app in another profile may have made or changed one. */
  const open = async (button: HTMLElement): Promise<void> => {
    await useApp.getState().refreshProfiles()
    openDropdown(button, profileMenu())
  }
  return (
    <button
      type="button"
      className="og-icon-btn og-profile"
      aria-label={`Profile: ${active.name}`}
      aria-haspopup="menu"
      data-tip={`Profile: ${active.name}`}
      data-testid="profile-button"
      onClick={(event) => void open(event.currentTarget)}
    >
      <span className="og-profile__avatar">{profileInitials(active)}</span>
    </button>
  )
}

/** Application-level Bots window launcher button carrying busy/unread badge state. */
function BotsWindowButton() {
  const bots = useBots((state) => state.bots)
  const hasBusyBot = bots.some((bot) => bot.busy)
  const unreadBotsCount = bots.reduce(
    (total, bot) => total + (bot.parentBotId === null && bot.unread > 0 ? bot.unread : 0),
    0,
  )
  const badge = hasBusyBot ? 'busy' : unreadBotsCount > 0 ? 'unread' : undefined
  const tip = unreadBotsCount > 0 ? `Open Bots window (${unreadBotsCount} unread)` : 'Open Bots window'
  return (
    <button
      type="button"
      className="og-icon-btn og-tabs__bots-btn"
      aria-label={tip}
      data-tip={tip}
      data-testid="tab-bots"
      onClick={() => void openBotsWindow()}
    >
      <BotMessageSquare aria-hidden />
      {badge && (
        <span
          className={cx('og-tabs__bots-badge', badge === 'busy' && 'og-tabs__bots-badge--busy')}
          data-testid="tab-bots-badge"
          data-badge={badge}
          aria-hidden
        />
      )}
    </button>
  )
}

/** The row of tabs above the main area. */
export function TabBar() {
  const tabs = useApp((state) => state.tabs)
  const activeId = useApp((state) => state.activeTabId)
  const busy = useApp((state) => state.busy)
  const { goHome, showLaunchpad, showRepoManagement, showDatabase } = useApp.getState()

  const appMenu = (anchor: HTMLElement) => {
    const app = useApp.getState()
    const dark = app.settings.theme === 'dark'
    const items: MenuItem[] = [
      { label: 'New tab', shortcut: shortcutLabel('Mod+T', platform()), onSelect: goHome },
      { label: 'Open repository…', shortcut: shortcutLabel('Mod+O', platform()), onSelect: () => void openRepository() },
      { label: 'Clone repository…', onSelect: () => void cloneRepository() },
      { label: 'Create repository…', onSelect: () => void initRepository() },
      { type: 'separator' },
      { label: 'Repository Management', onSelect: showRepoManagement },
      { label: 'Launchpad', shortcut: shortcutLabel('Mod+Shift+L', platform()), onSelect: showLaunchpad },
      { label: 'Bots', onSelect: () => void openBotsWindow() },
      { label: 'Bots Dashboard', onSelect: () => app.showBotsDashboard() },
      { label: 'CLI Sessions', onSelect: () => app.showCliSessions() },
      { label: 'Database', onSelect: showDatabase },
      { label: 'Preferences…', shortcut: shortcutLabel('Mod+,', platform()), onSelect: () => app.showPreferences() },
      { type: 'separator' },
      {
        label: dark ? 'Switch to light theme' : 'Switch to dark theme',
        onSelect: () => void app.updateSettings({ theme: dark ? 'light' : 'dark' }),
      },
      { label: 'Keyboard shortcuts', onSelect: showShortcuts },
      {
        label:
          app.settings.previewFeatures.oneClickUpdates && app.updateState.status === 'downloaded'
            ? 'Restart to update…'
            : 'Check for updates…',
        onSelect: triggerUpdateAction,
      },
      ...(app.info ? [{ label: `About ${app.info.appName || 'opengit'}`, onSelect: () => showAbout(app.info!) }] : []),
    ]
    openDropdown(anchor, items)
  }

  return (
    <div className="og-tabs" role="tablist" aria-label="Open repositories">
      <button type="button" className="og-tabs__menu" aria-label="Application menu" data-tip="Menu" onClick={(event) => appMenu(event.currentTarget)}>
        <Menu className="og-btn__icon" aria-hidden />
      </button>
      <button
        type="button"
        role="tab"
        aria-label="Repo Management"
        aria-selected={activeId === 'repo-management'}
        data-testid="tab-repo-management"
        data-tip="Repo Management"
        className={cx('og-tab og-tab--fixed og-tab--icon-only', activeId === 'repo-management' && 'og-tab--active')}
        onClick={showRepoManagement}
      >
        <Folder className="og-tab__icon" aria-hidden />
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeId === 'launchpad'}
        className={cx('og-tab og-tab--fixed', activeId === 'launchpad' && 'og-tab--active')}
        onClick={showLaunchpad}
      >
        <Rocket className="og-tab__icon" aria-hidden />
        <span className="og-tab__label">Launchpad</span>
      </button>
      {tabs
        .filter((tab): tab is ClosableTab => tab.kind === 'repo' || tab.kind === 'preferences' || tab.kind === 'activity' || tab.kind === 'jobs' || tab.kind === 'cli-sessions' || tab.kind === 'bots-dashboard' || tab.kind === 'workflows' || tab.kind === 'database')
        .map((tab) => (
          <RepoTab key={tab.id} tab={tab} active={tab.id === activeId} busy={tab.kind === 'repo' && Boolean(busy[tab.repoPath])} />
        ))}
      <button
        type="button"
        className={cx('og-tabs__new', activeId === null && 'og-tabs__new--active')}
        aria-label="New tab"
        data-tip="New tab: open, clone or create a repository"
        onClick={goHome}
      >
        <Plus className="og-btn__icon" aria-hidden />
      </button>
      <span className="og-tabs__spacer" />
      <div className="og-tabs__actions">
        <UpdateButton />
        <RunningAgentsIndicator />
        <NotificationBell />
        <BotsWindowButton />
        <ProfileButton />
        <IconButton icon={Database} label="Database" tip="Database" active={activeId === 'database'} data-testid="tab-database" onClick={showDatabase} />
        <IconButton icon={Settings} label="Preferences" tip={`Preferences (${shortcutLabel('Mod+,', platform())})`} onClick={() => useApp.getState().showPreferences()} />
      </div>
    </div>
  )
}
