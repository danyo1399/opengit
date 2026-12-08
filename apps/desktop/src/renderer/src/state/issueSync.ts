/**
 * Cross-view synchronization bus for issues and tracker items: keeps open lists
 * aligned with detail views and creations without extra boilerplate.
 */
import type { Issue } from '@shared/types'

export function issueScopeKey(repoPath: string, tracker?: 'jira' | 'trello'): string {
  return tracker ? `tracker:${tracker}` : `repo:${repoPath}`
}

const changedListeners = new Set<(scope: string) => void>()
const observedListeners = new Set<(scope: string, issue: Issue) => void>()

export function issuesChanged(scope: string): void {
  for (const listener of changedListeners) listener(scope)
}

export function onIssuesChanged(listener: (scope: string) => void): () => void {
  changedListeners.add(listener)
  return () => {
    changedListeners.delete(listener)
  }
}

export function issueObserved(scope: string, issue: Issue): void {
  for (const listener of observedListeners) listener(scope, issue)
}

export function onIssueObserved(listener: (scope: string, issue: Issue) => void): () => void {
  observedListeners.add(listener)
  return () => {
    observedListeners.delete(listener)
  }
}
