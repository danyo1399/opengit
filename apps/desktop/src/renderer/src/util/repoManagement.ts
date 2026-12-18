/**
 * Pure helpers and preference persistence for the Repository Management view.
 */
import type { Remote, WorkingTreeStatus } from '@opengit/core'
import type { RecentRepo, Workspace } from '@shared/types'
import { azureRepo } from '@shared/azure'
import { bitbucketRepo, bitbucketSlug } from '@shared/bitbucket'
import { githubPage, githubSlug } from '@shared/github'
import { gitlabRepo } from '@shared/gitlab'
import { lastSegment, pathKey } from './paths'

export interface RepoEntry {
  path: string
  name: string
  tabId?: string
  worktree?: string
  commonDir?: string
  /** Underlying snapshot or folder name without alias/worktree formatting, so favoriting never persists an alias. */
  rawName?: string
}

export interface WipCounts {
  added: number
  modified: number
  deleted: number
  conflicted: number
  total: number
}

export interface RemoteMeta {
  owner: string
  fullName: string
  webUrl: string | null
  forgeName: string | null
}

export interface RepoInspection {
  branch: string
  detached: boolean
  ahead: number
  behind: number
  upstream?: string
  hasRemotes: boolean
  owner: string
  fullName: string
  webUrl: string | null
  forgeName: string | null
  wip: WipCounts | null
  wipLoaded: boolean
  error?: string
}

export interface RepoMgmtPrefs {
  showWipSummary: boolean
  collapsedSections: string[]
  hiddenSections: string[]
  sectionColors: Record<string, string>
  drawerWidth: number | null
}

export interface SectionColorOption {
  id: string
  label: string
  value: string
}

export const SECTION_COLORS: readonly SectionColorOption[] = [
  { id: 'default', label: 'Default', value: '' },
  { id: 'blue', label: 'Blue', value: '#4d88eb' },
  { id: 'green', label: 'Green', value: '#4db563' },
  { id: 'amber', label: 'Amber', value: '#e0a842' },
  { id: 'purple', label: 'Purple', value: '#a878d6' },
  { id: 'red', label: 'Red', value: '#e05d56' },
  { id: 'teal', label: 'Teal', value: '#43b8b0' },
  { id: 'pink', label: 'Pink', value: '#d97bb0' },
]

export const README_CANDIDATES: readonly string[] = [
  'README.md',
  'readme.md',
  'Readme.md',
  'README.MD',
  'README.markdown',
  'README.txt',
  'README',
]

export const DRAWER_DEFAULT_WIDTH = 540
export const DRAWER_MIN_WIDTH = 320
export const DRAWER_MAX_WIDTH = 1200
export const DRAWER_MIN_MAIN_WIDTH = 280

const PREFS_STORAGE_KEY = 'opengit.repo-management.prefs'

const DEFAULT_PREFS: RepoMgmtPrefs = {
  showWipSummary: true,
  collapsedSections: [],
  hiddenSections: [],
  sectionColors: {},
  drawerWidth: null,
}

/** Clamp the repository details drawer width within safe bounds and available container width. */
export function clampDrawerWidth(width: number, containerWidth?: number): number {
  const containerMax =
    typeof containerWidth === 'number' && Number.isFinite(containerWidth) && containerWidth > 0
      ? Math.max(DRAWER_MIN_WIDTH, containerWidth - DRAWER_MIN_MAIN_WIDTH)
      : DRAWER_MAX_WIDTH
  const max = Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, containerMax))
  const safe = Number.isFinite(width) ? Math.round(width) : DRAWER_DEFAULT_WIDTH
  return Math.min(max, Math.max(DRAWER_MIN_WIDTH, safe))
}

/** Extract owner, `owner/repo` full name, and web URL from a repository's remotes. */
export function parseRemoteMeta(remotes: readonly Remote[]): RemoteMeta {
  const remote = remotes.find((item) => item.isDefault) ?? remotes.find((item) => item.name === 'origin') ?? remotes[0]
  const url = remote?.fetchUrl ?? remote?.pushUrl
  if (!url) return { owner: '', fullName: '', webUrl: null, forgeName: null }

  const gh = githubSlug(url)
  if (gh) {
    const parts = gh.split('/')
    return {
      owner: parts.at(-2) ?? '',
      fullName: parts.slice(-2).join('/'),
      webUrl: githubPage(gh, '').replace(/\/$/, ''),
      forgeName: 'GitHub',
    }
  }

  const bb = bitbucketRepo(url)
  if (bb) {
    return {
      owner: bb.workspace,
      fullName: `${bb.workspace}/${bb.slug}`,
      webUrl: `https://${bitbucketSlug(bb)}`,
      forgeName: 'Bitbucket',
    }
  }

  const az = azureRepo(url)
  if (az) {
    let org = ''
    try {
      org = new URL(az.organization).pathname.split('/').filter(Boolean)[0] ?? ''
    } catch {
      org = ''
    }
    return {
      owner: org || az.project,
      fullName: `${az.project}/${az.repository}`,
      webUrl: `${az.organization}/${encodeURIComponent(az.project)}/_git/${encodeURIComponent(az.repository)}`,
      forgeName: 'Azure DevOps',
    }
  }

  const gl = gitlabRepo(url)
  if (gl) {
    try {
      const pathname = new URL(gl).pathname.replace(/^\/+/, '')
      const parts = pathname.split('/').filter(Boolean)
      return {
        owner: parts[0] ?? '',
        fullName: pathname,
        webUrl: gl,
        forgeName: 'GitLab',
      }
    } catch {
      return { owner: '', fullName: '', webUrl: gl, forgeName: 'GitLab' }
    }
  }

  const generic = /^(?:https?:\/\/|ssh:\/\/)?(?:[\w.-]+@)?[\w.-]+(?::\d+)?[:/]([^?#]+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (generic) {
    const parts = generic[1].split('/').filter(Boolean)
    if (parts.length >= 2) {
      return {
        owner: parts[0],
        fullName: parts.slice(-2).join('/'),
        webUrl: null,
        forgeName: null,
      }
    }
  }

  return { owner: '', fullName: '', webUrl: null, forgeName: null }
}

/** Count working-tree changes grouped into added, modified, deleted, and conflicted buckets. */
export function summarizeWip(status: WorkingTreeStatus | null): WipCounts | null {
  if (!status) return null
  let added = 0
  let modified = 0
  let deleted = 0
  let conflicted = 0
  for (const file of status.files) {
    switch (file.kind) {
      case 'conflicted':
        conflicted++
        break
      case 'added':
      case 'untracked':
        added++
        break
      case 'deleted':
        deleted++
        break
      case 'modified':
      case 'renamed':
      case 'copied':
      case 'typechange':
        modified++
        break
    }
  }
  return { added, modified, deleted, conflicted, total: added + modified + deleted + conflicted }
}

/** Build the deduplicated, alphabetically sorted union of all known repositories. */
export function buildAllRepositories(sources: {
  open: readonly RepoEntry[]
  favorites: readonly RecentRepo[]
  recents: readonly RecentRepo[]
  workspaces: readonly Workspace[]
}): RepoEntry[] {
  const byPath = new Map<string, RepoEntry>()
  const add = (entry: RepoEntry) => {
    const key = pathKey(entry.path)
    if (!byPath.has(key)) byPath.set(key, entry)
  }

  for (const entry of sources.open) add(entry)
  for (const repo of sources.favorites) add({ path: repo.path, name: repo.name })
  for (const repo of sources.recents) add({ path: repo.path, name: repo.name })
  for (const workspace of sources.workspaces) {
    for (const repoPath of workspace.repoPaths) {
      add({ path: repoPath, name: lastSegment(repoPath) || repoPath })
    }
  }

  return [...byPath.values()].sort(
    (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.path.localeCompare(b.path),
  )
}

/** Multi-word case-insensitive filter across repository name, path, owner, full name, and branch. */
export function matchesRepoFilter(entry: RepoEntry, info: RepoInspection | undefined, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = [entry.name, entry.path, info?.owner ?? '', info?.fullName ?? '', info?.branch ?? ''].join(' ').toLowerCase()
  return words.every((word) => haystack.includes(word))
}

/** Load persisted Repository Management preferences from localStorage safely. */
export function loadRepoMgmtPrefs(): RepoMgmtPrefs {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_PREFS }
    const raw = localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PREFS }
    const parsed = JSON.parse(raw) as Partial<RepoMgmtPrefs> | null
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_PREFS }
    return {
      showWipSummary: typeof parsed.showWipSummary === 'boolean' ? parsed.showWipSummary : DEFAULT_PREFS.showWipSummary,
      collapsedSections: Array.isArray(parsed.collapsedSections)
        ? parsed.collapsedSections.filter((item): item is string => typeof item === 'string')
        : [],
      hiddenSections: Array.isArray(parsed.hiddenSections)
        ? parsed.hiddenSections.filter((item): item is string => typeof item === 'string')
        : [],
      sectionColors:
        parsed.sectionColors && typeof parsed.sectionColors === 'object' && !Array.isArray(parsed.sectionColors)
          ? Object.fromEntries(
              Object.entries(parsed.sectionColors).filter(
                (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string',
              ),
            )
          : {},
      drawerWidth:
        typeof parsed.drawerWidth === 'number' && Number.isFinite(parsed.drawerWidth)
          ? clampDrawerWidth(parsed.drawerWidth)
          : null,
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

/** Persist Repository Management preferences to localStorage safely. */
export function saveRepoMgmtPrefs(prefs: RepoMgmtPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Persistence is a convenience only.
  }
}
