/**
 * The activity log: what the app did, and what it had git do, as it happened.
 * Kept in memory for as long as the app runs; the oldest first, and no more
 * than a screenful of screensful.
 */
import type { ActivityEntry, ActivityScope } from '../shared/activity'
import { broadcast } from './rpc'

/** How many lines are kept of each log. */
const MAX = 1000

const application: ActivityEntry[] = []
const repositories = new Map<string, ActivityEntry[]>()
let nextId = 1
let extended = false

/** Whether every git call is logged, or only the operations on a repository. */
export function setExtendedActivityLog(value: boolean): void {
  extended = value
}

export const isExtendedActivityLog = (): boolean => extended

function push(entry: Omit<ActivityEntry, 'id'>): ActivityEntry {
  const line = { ...entry, id: nextId++ }
  const log = entry.scope === 'application' ? application : repositories.get(entry.repoPath ?? '') ?? []
  log.push(line)
  if (log.length > MAX) log.splice(0, log.length - MAX)
  if (entry.scope === 'repository') repositories.set(entry.repoPath ?? '', log)
  broadcast('activity:entry', { entry: line })
  return line
}

/** The lines kept of one log, the oldest first. */
export function activityLog(scope: ActivityScope, repoPath?: string): ActivityEntry[] {
  return scope === 'application' ? [...application] : [...(repositories.get(repoPath ?? '') ?? [])]
}

export function clearActivity(scope: ActivityScope, repoPath?: string): void {
  if (scope === 'application') application.splice(0)
  else repositories.delete(repoPath ?? '')
}

export { push as recordActivity }
