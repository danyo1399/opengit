import type { OpenTabs, SavedActiveTab } from './types'

export interface TabLike {
  id: string
  kind:
    | 'repo'
    | 'launchpad'
    | 'repo-management'
    | 'database'
    | 'preferences'
    | 'activity'
    | 'jobs'
    | 'cli-sessions'
    | 'bots-dashboard'
    | 'workflows'
    | 'notifications'
  repoPath?: string
}

function sameTabPath(a: string, b: string): boolean {
  const clean = (file: string) => file.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
  return clean(a) === clean(b)
}

function parseActiveTab(value: unknown): SavedActiveTab | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as { kind?: unknown; repoPath?: unknown }
  if (candidate.kind === 'launchpad') return { kind: 'launchpad' }
  if (candidate.kind === 'repo-management') return { kind: 'repo-management' }
  if (candidate.kind === 'database') return { kind: 'database' }
  if (candidate.kind === 'repo' && typeof candidate.repoPath === 'string' && candidate.repoPath.length > 0) {
    return { kind: 'repo', repoPath: candidate.repoPath }
  }
  return null
}

/**
 * Read saved open tabs from disk or legacy storage.
 * Accepts both the current `{ repoPaths, activeTab }` shape and the earlier plain `string[]` array.
 */
export function parseOpenTabs(value: unknown): OpenTabs | null {
  if (Array.isArray(value)) {
    return {
      repoPaths: value.filter((item): item is string => typeof item === 'string'),
      activeTab: null,
    }
  }
  if (!value || typeof value !== 'object') return null
  const candidate = value as { repoPaths?: unknown; activeTab?: unknown }
  if (!Array.isArray(candidate.repoPaths)) return null
  return {
    repoPaths: candidate.repoPaths.filter((item): item is string => typeof item === 'string'),
    activeTab: parseActiveTab(candidate.activeTab),
  }
}

/**
 * Snapshot the open repository tabs and selected tab for persistence.
 * When a transient view (Preferences, Activity log, or Welcome) is active, the
 * previously remembered selection is kept so long as it is still open.
 */
export function snapshotOpenTabs(
  tabs: readonly TabLike[],
  activeTabId: string | null,
  previousActive: SavedActiveTab | null,
): OpenTabs {
  const repoPaths = tabs.flatMap((tab) => (tab.kind === 'repo' && tab.repoPath ? [tab.repoPath] : []))
  const current = activeTabId ? tabs.find((tab) => tab.id === activeTabId) : undefined

  if (current?.kind === 'repo' && current.repoPath) {
    return { repoPaths, activeTab: { kind: 'repo', repoPath: current.repoPath } }
  }
  if (current?.kind === 'launchpad') {
    return { repoPaths, activeTab: repoPaths.length > 0 ? { kind: 'launchpad' } : null }
  }
  if (current?.kind === 'repo-management') {
    return { repoPaths, activeTab: repoPaths.length > 0 ? { kind: 'repo-management' } : null }
  }
  if (current?.kind === 'database') {
    return { repoPaths, activeTab: repoPaths.length > 0 ? { kind: 'database' } : null }
  }
  if (repoPaths.length === 0) {
    return { repoPaths, activeTab: null }
  }
  if (previousActive?.kind === 'launchpad' || previousActive?.kind === 'repo-management') {
    return { repoPaths, activeTab: previousActive }
  }
  if (previousActive?.kind === 'database' && tabs.some((tab) => tab.kind === 'database')) {
    return { repoPaths, activeTab: previousActive }
  }
  if (previousActive?.kind === 'repo' && repoPaths.some((repoPath) => sameTabPath(repoPath, previousActive.repoPath))) {
    return { repoPaths, activeTab: previousActive }
  }
  return { repoPaths, activeTab: null }
}
