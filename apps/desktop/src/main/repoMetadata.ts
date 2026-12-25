/**
 * Shared main-process repository metadata resolver used by bot read tools
 * (`list_repositories`, `get_repository_info`, `git_status`, `git_list_branches`)
 * so effective default branch resolution, aliases, pinned refs/worktrees,
 * membership flags, repo-level settings, Gitflow config, and sanitized remotes
 * come from a single source of truth.
 */
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { Branch, GitflowConfig, Ref, Remote } from '@opengit/core'
import type { AppApi, GitApi } from '../shared/api'
import { describeDefaultBranch } from '../shared/defaultBranch'
import {
  sanitizeRemote,
  type EffectiveDefaultBranchInfo,
  type RepoOpenGitSettings,
  type RepositoryMetadata,
} from '../shared/repoMetadata'
import {
  EMPTY_REPO_PINS,
  findPinnedRefsForRepo,
  findPinnedWorktreesForRepo,
  normalizeRepoPinKey,
  pinnedRefShortLabel,
  type RepoPinsStoreData,
} from '../shared/repoPins'
import {
  DEFAULT_CONFLICT_PREVENTION_REPO,
  findLiveServerRoots,
  findRepoAlias,
  normalizeConflictRepoKey,
} from '../shared/settings'
import type { AppSettings, ConflictPreventionRepoSettings, RepoInfo } from '../shared/types'
import type { RepoManager } from './repos'

export interface RepoMetadataResolverDeps {
  repos: Pick<RepoManager, 'inspect' | 'resolve' | 'watchedPaths'>
  git: Pick<GitApi, 'branches'> &
    Partial<Pick<GitApi, 'refs' | 'remotes' | 'gitflowConfig' | 'defaultBranchOverride'>>
  app: Pick<AppApi, 'getOpenTabs' | 'getRecentRepos' | 'getFavorites' | 'getWorkspaces' | 'getSettings'> &
    Partial<Pick<AppApi, 'getRepoPins'>>
}

export interface KnownRepositoryBase {
  path: string
  name: string
  open: boolean
  watched: boolean
  active: boolean
  favorite: boolean
  recent: boolean
  lastOpened: number
  workspaces: string[]
  workspaceMeta: { id: string; name: string }[]
  exists: boolean
}

export interface KnownRepositoriesSnapshot {
  entries: KnownRepositoryBase[]
  byKey: Map<string, KnownRepositoryBase>
  settings: AppSettings | null
  repoPins: RepoPinsStoreData
}

export interface DefaultBranchResolutionDetails extends EffectiveDefaultBranchInfo {
  branches: Branch[]
  refs: Ref[]
  remotes: Remote[]
  gitflow: GitflowConfig | null
}

/** Normalize a filesystem path for map keying across platforms. */
export function normalizeFsPathKey(target: string): string {
  const resolved = path.resolve(target)
  const stripped = resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function tryRealpathKey(target: string): string | null {
  try {
    return normalizeFsPathKey(realpathSync(target))
  } catch {
    return null
  }
}

function findConflictPrevention(
  settings: AppSettings | null,
  lookup: { repoPath: string; commonDir?: string | null },
): ConflictPreventionRepoSettings {
  const map = settings?.conflictPrevention
  if (map) {
    const candidates: string[] = []
    if (lookup.commonDir) candidates.push(lookup.commonDir)
    const normalizedPath = normalizeConflictRepoKey(lookup.repoPath)
    if (normalizedPath) {
      candidates.push(normalizedPath === '/' ? '/.git' : `${normalizedPath}/.git`, normalizedPath)
    }
    const seen = new Set<string>()
    for (const candidate of candidates) {
      const key = normalizeConflictRepoKey(candidate)
      if (!key || seen.has(key)) continue
      seen.add(key)
      const stored = map[key]
      if (stored) {
        return { enabled: stored.enabled, baseBranches: [...stored.baseBranches] }
      }
    }
  }
  return {
    enabled: DEFAULT_CONFLICT_PREVENTION_REPO.enabled,
    baseBranches: [...DEFAULT_CONFLICT_PREVENTION_REPO.baseBranches],
  }
}

function resolveRepoOpenGitSettings(
  settings: AppSettings | null,
  lookup: { repoPath: string; commonDir?: string | null },
): RepoOpenGitSettings {
  const conflictPrevention = findConflictPrevention(settings, lookup)
  const liveServerRoots = findLiveServerRoots(settings?.liveServerRoots, lookup)?.roots ?? []
  return { conflictPrevention, liveServerRoots }
}

/**
 * Resolve the effective default branch for `repoPath` using OpenGit's canonical
 * `describeDefaultBranch` resolver (`opengit.defaultBranch` override -> Gitflow
 * develop -> remote HEAD -> Gitflow main -> main/master -> current branch).
 *
 * Never falls back to raw `git symbolic-ref` or hard-coded branch names.
 * Gracefully handles missing, unreadable, unborn, and detached-HEAD repositories.
 */
export async function resolveEffectiveDefaultBranch(
  deps: Pick<RepoMetadataResolverDeps, 'git'>,
  repoPath: string,
  prefetched: Partial<{
    branches: Branch[]
    refs: Ref[]
    remotes: Remote[]
    gitflow: GitflowConfig | null
    defaultBranchOverride: string | null
  }> = {},
): Promise<DefaultBranchResolutionDetails> {
  const [branches, refs, remotes, gitflow, defaultBranchOverride] = await Promise.all([
    prefetched.branches !== undefined
      ? Promise.resolve(prefetched.branches)
      : deps.git.branches(repoPath).catch(() => [] as Branch[]),
    prefetched.refs !== undefined
      ? Promise.resolve(prefetched.refs)
      : deps.git.refs
        ? deps.git.refs(repoPath).catch(() => [] as Ref[])
        : Promise.resolve([] as Ref[]),
    prefetched.remotes !== undefined
      ? Promise.resolve(prefetched.remotes)
      : deps.git.remotes
        ? deps.git.remotes(repoPath).catch(() => [] as Remote[])
        : Promise.resolve([] as Remote[]),
    prefetched.gitflow !== undefined
      ? Promise.resolve(prefetched.gitflow)
      : deps.git.gitflowConfig
        ? deps.git.gitflowConfig(repoPath).catch(() => null)
        : Promise.resolve(null),
    prefetched.defaultBranchOverride !== undefined
      ? Promise.resolve(prefetched.defaultBranchOverride)
      : deps.git.defaultBranchOverride
        ? deps.git.defaultBranchOverride(repoPath).catch(() => null)
        : Promise.resolve(null),
  ])

  const resolution = describeDefaultBranch({
    branches,
    refs,
    remotes,
    gitflow,
    defaultBranchOverride,
  })

  return {
    defaultBranch: resolution.branch ?? null,
    defaultBranchSource: resolution.source,
    defaultBranchOverride: resolution.override,
    defaultBranchOverrideStale: resolution.overrideStale,
    branches,
    refs,
    remotes,
    gitflow,
  }
}

/** Read ordered pinned full ref names for `repoPath` from the profile-scoped main pin store. */
export async function resolvePinnedRefsForRepo(
  deps: Pick<RepoMetadataResolverDeps, 'repos' | 'app'>,
  repoPath: string,
  options: { commonDir?: string | null; repoPins?: RepoPinsStoreData } = {},
): Promise<string[]> {
  const repoPins =
    options.repoPins ?? (deps.app.getRepoPins ? await deps.app.getRepoPins().catch(() => EMPTY_REPO_PINS) : EMPTY_REPO_PINS)
  let commonDir = options.commonDir ?? null
  if (!commonDir && existsSync(repoPath)) {
    const info = await deps.repos.inspect(repoPath).catch(() => null)
    commonDir = info?.commonDir ?? null
  }
  return findPinnedRefsForRepo(repoPins, { repoPath, commonDir })
}

/** Aggregate known repositories, settings, and profile pin metadata from the active profile. */
export async function collectKnownRepositories(
  deps: Pick<RepoMetadataResolverDeps, 'repos' | 'app'>,
): Promise<KnownRepositoriesSnapshot> {
  const [openTabs, recents, favorites, workspaces, settings, repoPins] = await Promise.all([
    deps.app.getOpenTabs().catch(() => null),
    deps.app.getRecentRepos().catch(() => []),
    deps.app.getFavorites().catch(() => []),
    deps.app.getWorkspaces().catch(() => []),
    deps.app.getSettings().catch(() => null),
    deps.app.getRepoPins ? deps.app.getRepoPins().catch(() => EMPTY_REPO_PINS) : Promise.resolve(EMPTY_REPO_PINS),
  ])
  const watched = deps.repos.watchedPaths()
  const activeRepoPath = openTabs?.activeTab?.kind === 'repo' ? openTabs.activeTab.repoPath : null
  const activeKey = activeRepoPath ? normalizeFsPathKey(activeRepoPath) : null

  const byKey = new Map<string, KnownRepositoryBase>()
  const byRealKey = new Map<string, KnownRepositoryBase>()
  const ensureEntry = (rawPath: string, fallbackName?: string): KnownRepositoryBase => {
    const key = normalizeFsPathKey(rawPath)
    let entry = byKey.get(key)
    const exists = entry ? entry.exists : existsSync(rawPath)
    const realKey = !entry && exists ? tryRealpathKey(rawPath) : null
    if (!entry && realKey) {
      entry = byRealKey.get(realKey)
    }
    if (!entry) {
      entry = {
        path: rawPath,
        name: fallbackName || path.basename(rawPath) || rawPath,
        open: false,
        watched: false,
        active: activeKey === key || (realKey !== null && activeRepoPath !== null && tryRealpathKey(activeRepoPath) === realKey),
        favorite: false,
        recent: false,
        lastOpened: 0,
        workspaces: [],
        workspaceMeta: [],
        exists,
      }
      byKey.set(key, entry)
      if (realKey) byRealKey.set(realKey, entry)
    } else {
      if (!byKey.has(key)) byKey.set(key, entry)
      if (activeKey === key) entry.active = true
    }
    return entry
  }

  for (const repoPath of watched) {
    if (!repoPath) continue
    const entry = ensureEntry(repoPath)
    entry.watched = true
    entry.open = true
  }
  for (const repoPath of openTabs?.repoPaths ?? []) {
    if (!repoPath) continue
    const entry = ensureEntry(repoPath)
    entry.open = true
  }
  for (const recent of recents) {
    if (!recent?.path) continue
    const entry = ensureEntry(recent.path, recent.name)
    entry.recent = true
    if (recent.name && !entry.name) entry.name = recent.name
    if (recent.lastOpened > entry.lastOpened) entry.lastOpened = recent.lastOpened
  }
  for (const fav of favorites) {
    if (!fav?.path) continue
    const entry = ensureEntry(fav.path, fav.name)
    entry.favorite = true
  }
  for (const ws of workspaces) {
    for (const repoPath of ws.repoPaths ?? []) {
      if (!repoPath) continue
      const entry = ensureEntry(repoPath)
      if (ws.name && !entry.workspaces.includes(ws.name)) entry.workspaces.push(ws.name)
      if (!entry.workspaceMeta.some((item) => item.id === ws.id && item.name === ws.name)) {
        entry.workspaceMeta.push({ id: ws.id, name: ws.name })
      }
    }
  }

  const uniqueEntries: KnownRepositoryBase[] = []
  const seenEntries = new Set<KnownRepositoryBase>()
  for (const entry of byKey.values()) {
    if (seenEntries.has(entry)) continue
    seenEntries.add(entry)
    uniqueEntries.push(entry)
  }

  return {
    entries: uniqueEntries,
    byKey,
    settings,
    repoPins,
  }
}

/**
 * Compose full `RepositoryMetadata` for a single repository entry, reusing
 * an already-inspected `RepoInfo` when available so `repos.inspect` is never
 * invoked redundantly.
 */
export async function buildRepositoryMetadata(
  deps: Pick<RepoMetadataResolverDeps, 'git'>,
  base: KnownRepositoryBase,
  context: {
    info?: RepoInfo | null
    settings: AppSettings | null
    repoPins: RepoPinsStoreData
    resolveGitMetadata?: boolean
  },
): Promise<RepositoryMetadata> {
  const info = context.info ?? null
  const lookup = { repoPath: info?.path ?? base.path, commonDir: info?.commonDir ?? null }
  const alias = findRepoAlias(context.settings?.repoAliases, lookup)?.alias
  const pinnedRefs = findPinnedRefsForRepo(context.repoPins, lookup)
  const pinnedBranches = pinnedRefs.map(pinnedRefShortLabel)
  const pinnedWorktrees = findPinnedWorktreesForRepo(context.repoPins, lookup)
  const repoSettings = resolveRepoOpenGitSettings(context.settings, lookup)

  let defaultBranch: string | null = null
  let defaultBranchSource: EffectiveDefaultBranchInfo['defaultBranchSource'] = 'none'
  let defaultBranchOverride: string | null = null
  let defaultBranchOverrideStale = false
  let gitflow: GitflowConfig | null = null
  let remotes: RepositoryMetadata['remotes'] = []

  if (base.exists && info && context.resolveGitMetadata !== false) {
    const resolved = await resolveEffectiveDefaultBranch(deps, info.path)
    defaultBranch = resolved.defaultBranch
    defaultBranchSource = resolved.defaultBranchSource
    defaultBranchOverride = resolved.defaultBranchOverride
    defaultBranchOverrideStale = resolved.defaultBranchOverrideStale
    gitflow = resolved.gitflow
    remotes = resolved.remotes.map(sanitizeRemote)
  }

  return {
    path: base.path,
    canonicalRoot: info?.path ?? null,
    name: info?.name || base.name,
    ...(alias ? { alias } : {}),
    webUrl: info ? (info.webUrl ?? null) : null,
    ...(info?.commonDir ? { commonDir: info.commonDir } : {}),
    isBare: info?.isBare ?? false,
    isLinkedWorktree: info?.isLinkedWorktree ?? false,
    ...(info?.mainWorktreePath ? { mainWorktreePath: info.mainWorktreePath } : {}),
    isShallow: info?.isShallow ?? false,
    usesLfs: info?.usesLfs ?? false,
    exists: base.exists,
    defaultBranch,
    defaultBranchSource,
    defaultBranchOverride,
    defaultBranchOverrideStale,
    pinnedRefs,
    pinnedBranches,
    pinnedWorktrees,
    open: base.open,
    watched: base.watched,
    active: base.active,
    favorite: base.favorite,
    recent: base.recent,
    lastOpened: base.lastOpened,
    workspaces: [...base.workspaces],
    settings: repoSettings,
    gitflow,
    remotes,
  }
}

export type ResolveRepositoryInfoResult =
  | { ok: true; metadata: RepositoryMetadata }
  | { ok: false; error: string }

/**
 * Resolve complete OpenGit + Git metadata for `repoPath` (repository root,
 * subdirectory, linked worktree, or known missing-on-disk repository).
 */
export async function resolveRepositoryInfo(
  deps: RepoMetadataResolverDeps,
  repoPath: string,
): Promise<ResolveRepositoryInfoResult> {
  const snapshot = await collectKnownRepositories(deps)
  const rawKey = normalizeFsPathKey(repoPath)
  const pathExists = existsSync(repoPath)
  const info = pathExists ? await deps.repos.inspect(repoPath).catch(() => null) : null

  const matchByPath = (candidate: string | null | undefined): KnownRepositoryBase | undefined => {
    if (!candidate) return undefined
    const direct = snapshot.byKey.get(normalizeFsPathKey(candidate))
    if (direct) return direct
    const real = tryRealpathKey(candidate)
    if (real) {
      for (const entry of snapshot.entries) {
        if (tryRealpathKey(entry.path) === real) return entry
      }
    }
    return undefined
  }

  if (info) {
    const exactMatch = matchByPath(info.path) ?? matchByPath(repoPath)
    const mainMatch =
      info.mainWorktreePath && !exactMatch
        ? matchByPath(info.mainWorktreePath)
        : info.mainWorktreePath
          ? matchByPath(info.mainWorktreePath)
          : undefined

    // If this is a linked worktree and its main worktree (or another known entry with the same commonDir)
    // carries favorite/recent/workspace membership, merge repo-level membership while keeping checkout-level
    // open/watched/active flags accurate.
    const sameCommonMatches: KnownRepositoryBase[] = []
    if (mainMatch && mainMatch !== exactMatch) sameCommonMatches.push(mainMatch)
    const targetCommonKey = normalizeRepoPinKey(info.commonDir)
    if (!exactMatch && sameCommonMatches.length === 0) {
      for (const entry of snapshot.entries) {
        if (!entry.exists) continue
        const entryInfo = await deps.repos.inspect(entry.path).catch(() => null)
        if (entryInfo && normalizeRepoPinKey(entryInfo.commonDir) === targetCommonKey) {
          sameCommonMatches.push(entry)
        }
      }
    }

    const workspaces: string[] = []
    const workspaceMeta: { id: string; name: string }[] = []
    const addWorkspaces = (source: KnownRepositoryBase | undefined) => {
      if (!source) return
      for (const ws of source.workspaces) {
        if (!workspaces.includes(ws)) workspaces.push(ws)
      }
      for (const meta of source.workspaceMeta) {
        if (!workspaceMeta.some((item) => item.id === meta.id && item.name === meta.name)) {
          workspaceMeta.push(meta)
        }
      }
    }
    addWorkspaces(exactMatch)
    for (const peer of sameCommonMatches) addWorkspaces(peer)

    const allMembershipSources = [exactMatch, ...sameCommonMatches].filter(
      (item): item is KnownRepositoryBase => Boolean(item),
    )

    const base: KnownRepositoryBase = {
      path: exactMatch?.path ?? info.path,
      name: info.name,
      open: exactMatch?.open ?? false,
      watched: exactMatch?.watched ?? false,
      active: exactMatch?.active ?? false,
      favorite: allMembershipSources.some((item) => item.favorite),
      recent: allMembershipSources.some((item) => item.recent),
      lastOpened: allMembershipSources.reduce((max, item) => Math.max(max, item.lastOpened), 0),
      workspaces,
      workspaceMeta,
      exists: true,
    }

    const metadata = await buildRepositoryMetadata(deps, base, {
      info,
      settings: snapshot.settings,
      repoPins: snapshot.repoPins,
      resolveGitMetadata: true,
    })
    return { ok: true, metadata }
  }

  // Not an existing git repository on disk: check if it is a known missing repository.
  const knownMissing = snapshot.byKey.get(rawKey)
  if (knownMissing) {
    const base: KnownRepositoryBase = {
      ...knownMissing,
      exists: false,
    }
    const metadata = await buildRepositoryMetadata(deps, base, {
      info: null,
      settings: snapshot.settings,
      repoPins: snapshot.repoPins,
      resolveGitMetadata: false,
    })
    return { ok: true, metadata }
  }

  return {
    ok: false,
    error: pathExists
      ? `Not a Git repository: ${repoPath}`
      : `Repository not found or not a Git repository: ${repoPath}`,
  }
}
