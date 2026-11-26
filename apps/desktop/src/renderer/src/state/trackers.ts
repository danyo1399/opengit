/**
 * The services that track work apart from where a repository is hosted, Jira
 * and Trello: what each is called, what it lists, and what its section asks of
 * it. Each has a section of its own in the left panel, wherever it can be
 * asked.
 */
import type { StoreApi } from 'zustand'
import { workItemQuery } from '@shared/jira'
import type { Issue } from '@shared/types'
import { api } from '@renderer/api/client'
import { createCardDialog, createWorkItemDialog } from '@renderer/state/actions/github'
import { trackerSource, type IssueSource } from '@renderer/state/forge'
import type { RepoState } from '@renderer/state/repoStore'

export type TrackerKind = 'jira' | 'trello'

export interface Tracker {
  /** How a view remembers which one an issue was opened from. */
  kind: TrackerKind
  /** What it is called. */
  name: string
  /** What it lists, in the plural, and one of them. */
  items: string
  one: string
  /** What its filter takes. */
  filter: string
  /** Said where none of the user's own is listed. */
  none: string
  /** Where the rest are for a filter, from what was listed; null where that is not known. */
  more(filter: string, items: readonly Issue[]): string | null
  /** Whether it can be asked, and if so what its issues are asked through. */
  sourceOf: () => Promise<IssueSource | null>
  list(filter: string): Promise<Issue[]>
  create(store: StoreApi<RepoState>): Promise<void>
}

/** The site a Jira work item is on, from its own address; none where it has none. */
const siteOf = (url: string | undefined): string => {
  try {
    return url ? new URL(url).origin : ''
  } catch {
    return ''
  }
}

export const JIRA: Tracker = {
  kind: 'jira',
  name: 'Jira',
  items: 'work items',
  one: 'work item',
  filter: 'JQL, e.g. project = TEAM AND status = "In Progress", or words of the summary',
  none: 'No work items are assigned to you.',
  // The site is known from the first item's own address; with none listed, there is no page to go to.
  more: (filter, items) => {
    const site = siteOf(items[0]?.url)
    return site && filter.trim() ? `${site}/issues/?jql=${encodeURIComponent(workItemQuery(filter))}` : null
  },
  sourceOf: () => trackerSource('jira'),
  // The filter is a query in JQL: words are looked for in the summaries.
  list: (filter) => api.jira.listWorkItems(workItemQuery(filter)),
  create: (store) => createWorkItemDialog(store),
}

export const TRELLO: Tracker = {
  kind: 'trello',
  name: 'Trello',
  items: 'cards',
  one: 'card',
  filter: 'Search: words of a card, as Trello’s search takes them',
  none: 'No open cards are assigned to you.',
  more: (filter) => (filter.trim() ? `https://trello.com/search?q=${encodeURIComponent(filter.trim())}` : null),
  sourceOf: () => trackerSource('trello'),
  list: (filter) => api.trello.listCards(filter),
  create: (store) => createCardDialog(store),
}

export const TRACKERS: readonly Tracker[] = [JIRA, TRELLO]
