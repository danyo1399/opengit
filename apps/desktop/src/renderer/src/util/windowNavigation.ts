/**
 * Window-role detection, cross-window navigation routing, and overlay-first
 * close coordination shared across the primary and Bots renderer shells.
 */
import type { OpenBotsWindowOptions, PrimaryWindowNavigationTarget, WindowRole } from '@shared/botsWindow'
import { api } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { useUi } from '@renderer/state/uiStore'

export const BOTS_CLOSE_OVERLAY_EVENT = 'opengit:bots-close-overlay'

/** Determine whether the current renderer page is the dedicated Bots window or the primary window. */
export function currentWindowRole(): WindowRole {
  if (typeof window === 'undefined') return 'primary'
  try {
    return new URLSearchParams(window.location.search).get('window') === 'bots' ? 'bots' : 'primary'
  } catch {
    return 'primary'
  }
}

export function isBotsWindow(): boolean {
  return currentWindowRole() === 'bots'
}

/** Open or focus the singleton Bots window for the active profile. */
export function openBotsWindow(options?: OpenBotsWindowOptions): Promise<void> {
  return api.app.openBotsWindow(options)
}

/** Route a primary-window navigation action locally (in primary) or via IPC (in Bots). */
export function navigateToPrimary(target: PrimaryWindowNavigationTarget): void {
  if (isBotsWindow()) {
    void api.app.navigatePrimaryWindow(target)
    return
  }
  applyPrimaryWindowNavigation(target)
}

/** Execute a primary-window navigation target inside the primary renderer's `useApp` store. */
export function applyPrimaryWindowNavigation(target: PrimaryWindowNavigationTarget): void {
  const app = useApp.getState()
  switch (target.kind) {
    case 'preferences':
      app.showPreferences(target.section, target.repoPath, target.subTab)
      break
    case 'bots-dashboard':
      app.showBotsDashboard()
      break
    case 'activity':
      if (target.repoPath !== undefined) app.setActivityRepoPath(target.repoPath)
      app.showActivity()
      break
    case 'jobs':
      app.showJobs()
      break
    case 'workflows':
      app.showWorkflows()
      break
    case 'cli-sessions':
      app.showCliSessions(target.agentId)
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
    case 'notifications':
      app.showNotifications(target.notificationId)
      break
  }
}

export function navigateToPreferences(section?: string, repoPath?: string, subTab?: string | null): void {
  navigateToPrimary({ kind: 'preferences', section, repoPath, subTab })
}

export function navigateToBotsDashboard(): void {
  navigateToPrimary({ kind: 'bots-dashboard' })
}

export function navigateToActivity(repoPath?: string | null): void {
  navigateToPrimary({ kind: 'activity', repoPath })
}

export function navigateToJobs(): void {
  navigateToPrimary({ kind: 'jobs' })
}

export function navigateToWorkflows(): void {
  navigateToPrimary({ kind: 'workflows' })
}

export function navigateToCliSessions(agentId?: string): void {
  navigateToPrimary({ kind: 'cli-sessions', agentId })
}

/**
 * Overlay-first close helper for Cmd/Ctrl+W in the Bots window:
 * 1. Close an active dropdown/context menu.
 * 2. Close an active modal dialog.
 * 3. Close an active lightbox, drawer, pins popover, or search bar via `BOTS_CLOSE_OVERLAY_EVENT`.
 * Returns true if an overlay was closed; false when the window itself should close.
 */
export function tryCloseBotsOverlay(): boolean {
  const ui = useUi.getState()
  if (ui.menu) {
    ui.closeMenu()
    return true
  }
  if (ui.dialog) {
    ui.closeDialog(null)
    return true
  }
  if (typeof window !== 'undefined') {
    const ev = new CustomEvent(BOTS_CLOSE_OVERLAY_EVENT, { cancelable: true })
    window.dispatchEvent(ev)
    if (ev.defaultPrevented) return true
  }
  return false
}
