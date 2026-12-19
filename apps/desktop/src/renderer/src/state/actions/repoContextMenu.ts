import type { Branch, GitflowConfig, Head, InProgressOperation, Ref, Remote, Worktree } from '@opengit/core'
import type { StoreApi } from 'zustand'
import { describeDefaultBranch, type DefaultBranchSourceKind } from '@shared/defaultBranch'
import { normalizeRepoAliasKey } from '@shared/settings'
import type { RepoInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { openDropdown, openMenuAt, toast, type MenuItem } from '@renderer/state/uiStore'
import { confirm } from '@renderer/ui/confirm'
import { baseName } from '@renderer/util/format'
import { samePath } from '@renderer/util/paths'
import { checkout, currentBranch } from './branch'
import { defaultRemote, remoteWebUrl } from './remote'
import {
  copyText,
  openInEditor,
  openInTerminal,
  repoAliasMenuItems,
  revealInFolder,
  type RepoAliasTarget,
} from './repository'

export interface DefaultBranchSwitchSnapshot {
  repoPath: string
  /**
   * Path of the worktree/repository surface the menu is opened from (defaults to `repoPath`).
   * Distinguishes viewing a linked worktree from viewing the main worktree.
   */
  contextPath?: string
  info?: Pick<RepoInfo, 'path' | 'isBare' | 'isLinkedWorktree' | 'mainWorktreePath'> | null
  branches: readonly Branch[]
  refs: readonly Ref[]
  remotes: readonly Remote[]
  worktrees?: readonly Worktree[]
  gitflow: GitflowConfig | null
  defaultBranchOverride?: string | null
  /** Head of `repoPath`. */
  head?: Head | null
  /** In-progress operation on the main worktree (stopped merge/rebase/cherry-pick/revert). */
  operation?: InProgressOperation | null
}

export interface DefaultBranchSwitchInfo {
  /** Ref to pass to `checkout(store, ref, { createLocal: true })` (e.g. `'main'` or `'origin/main'`). */
  ref: string
  /** Short branch name displayed in the menu label (e.g. `'main'`). */
  branchName: string
  /** Resolution source from `describeDefaultBranch`. */
  source: Exclude<DefaultBranchSourceKind, 'current' | 'none'>
  /** True when no local branch exists yet and checkout will create one from the remote ref. */
  createsLocal: boolean
  /** True when the main worktree is already checked out on `branchName`. */
  mainAlreadyOnDefault: boolean
  /** True when the menu is already on the main worktree AND the main worktree is already on `branchName`. */
  alreadyOnDefault: boolean
  /** True when `branchName` is checked out in a secondary (linked) worktree. */
  checkedOutInSecondaryWorktree: boolean
  /** Name of the secondary worktree holding `branchName`, when `checkedOutInSecondaryWorktree` is true. */
  secondaryWorktreeName: string | null
  /** True when checking out in the main worktree is blocked by a stopped merge/rebase/cherry-pick/revert operation. */
  operationInProgress: boolean
  /** Filesystem path of the main worktree that checkout will target. */
  mainWorktreePath: string
}

export interface RepositoryContextMenuActions {
  openRepo: (repoPath: string) => unknown
  openInTerminal: (repoPath: string) => void
  openInEditor: (repoPath: string) => void
  revealInFolder: (repoPath: string) => void
  copyPath: (repoPath: string) => unknown
  openInBrowser: (url: string) => unknown
  switchToDefaultBranch: (info: DefaultBranchSwitchInfo) => unknown
  repoAliasMenuItems: (target: RepoAliasTarget) => MenuItem[]
}

export interface RepositoryContextMenuInput {
  target: RepoAliasTarget
  /** Include "Open repository" at the top (true for repo lists; false for active toolbar header and open tabs). */
  includeOpen?: boolean
  /** Hosting web URL derived from the default remote, or null/undefined to hide "Open in browser". */
  webUrl?: string | null
  /** Resolved default-branch switch state, or null/undefined when no default branch resolves. */
  defaultBranch?: DefaultBranchSwitchInfo | null
  /** Optional surface-specific items appended after a separator. */
  extraItems?: MenuItem[]
  /** Override action handlers (primarily for unit tests). */
  actions?: Partial<RepositoryContextMenuActions>
}

export interface OpenRepositoryMenuOptions {
  store?: StoreApi<RepoState>
  includeOpen?: boolean
  extraItems?: MenuItem[]
}

const INSPECT_CACHE_TTL_MS = 30_000
const inspectCache = new Map<string, { info: RepoInfo | null; fetchedAt: number }>()
const inFlightInspect = new Map<string, Promise<RepoInfo | null>>()
let menuRequestSeq = 0

/** Collapse consecutive separators and strip leading/trailing separators. */
function tidyMenu(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = []
  for (const item of items) {
    if (item.type === 'separator') {
      if (out.length === 0 || out[out.length - 1]?.type === 'separator') continue
    }
    out.push(item)
  }
  while (out.length > 0 && out[out.length - 1]?.type === 'separator') out.pop()
  return out
}

/** Seed the renderer-side repository inspection cache (e.g. after `openRepo` inspects a repository). */
export function seedRepoInspectCache(repoPath: string, info: RepoInfo | null): void {
  const now = Date.now()
  inspectCache.set(normalizeRepoAliasKey(repoPath), { info, fetchedAt: now })
  if (info && !samePath(info.path, repoPath)) {
    inspectCache.set(normalizeRepoAliasKey(info.path), { info, fetchedAt: now })
  }
}

/** Clear cached repository inspections (for one path, or all paths when omitted). */
export function clearRepoInspectCache(repoPath?: string): void {
  if (repoPath === undefined) {
    inspectCache.clear()
    inFlightInspect.clear()
    return
  }
  const key = normalizeRepoAliasKey(repoPath)
  inspectCache.delete(key)
  inFlightInspect.delete(key)
}

/** Inspect an unopened repository via `api.repo.inspect`, reusing a short-lived cache. */
export async function getCachedRepoInspect(repoPath: string): Promise<RepoInfo | null> {
  const key = normalizeRepoAliasKey(repoPath)
  const cached = inspectCache.get(key)
  if (cached && Date.now() - cached.fetchedAt < INSPECT_CACHE_TTL_MS) {
    return cached.info
  }
  const existing = inFlightInspect.get(key)
  if (existing) return existing

  const request = api.repo
    .inspect(repoPath)
    .catch(() => null)
    .then((info) => {
      seedRepoInspectCache(repoPath, info)
      if (info) {
        const app = useApp.getState()
        app.recordRepoCommonDir(repoPath, info.commonDir)
        if (info.mainWorktreePath) app.recordRepoCommonDir(info.mainWorktreePath, info.commonDir)
      }
      return info
    })
    .finally(() => {
      inFlightInspect.delete(key)
    })

  inFlightInspect.set(key, request)
  return request
}

/** Derive the hosting web URL for the default remote of an open repository store. */
export function repoWebUrlFromStore(store: StoreApi<RepoState>): string | null {
  const remoteName = defaultRemote(store)
  if (!remoteName) return null
  const remote = store.getState().remotes.find((item) => item.name === remoteName)
  return remote ? remoteWebUrl(remote) : null
}

/** Derive the hosting web URL from a remote list using the same default-remote rule as `defaultRemote()`. */
export function defaultRemoteWebUrl(remotes: readonly Remote[]): string | null {
  const remote = remotes.find((item) => item.isDefault) ?? remotes[0]
  return remote ? remoteWebUrl(remote) : null
}

/** Open a derived repository web URL in the system default browser. */
export async function openRepositoryInBrowser(url: string): Promise<boolean> {
  try {
    await api.app.openExternal(url)
    return true
  } catch (error) {
    toast('error', 'Could not open in browser', errorMessage(error))
    return false
  }
}

/**
 * Resolve what "Switch to <default branch>" should display and whether it is enabled,
 * always targeting the repository's main worktree.
 */
export function resolveDefaultBranchSwitch(snapshot: DefaultBranchSwitchSnapshot): DefaultBranchSwitchInfo | null {
  const mainWt = snapshot.worktrees?.find((worktree) => worktree.isMain)
  if (mainWt?.isBare) return null
  if (!mainWt && snapshot.info?.isBare) return null

  const mainWorktreePath = mainWt?.path ?? snapshot.info?.mainWorktreePath ?? snapshot.info?.path ?? snapshot.repoPath
  const resolution = describeDefaultBranch({
    branches: snapshot.branches,
    refs: snapshot.refs,
    remotes: snapshot.remotes,
    gitflow: snapshot.gitflow,
    defaultBranchOverride: snapshot.defaultBranchOverride ?? null,
  })
  if (!resolution.branch || resolution.source === 'none' || resolution.source === 'current') {
    return null
  }

  const localMatch = snapshot.branches.find((branch) => branch.isLocal && branch.name === resolution.branch)
  const remoteMatch = localMatch ? undefined : snapshot.branches.find((branch) => branch.isRemote && branch.name === resolution.branch)
  const branchName = localMatch?.name ?? remoteMatch?.shortName ?? resolution.branch
  const createsLocal = !localMatch && Boolean(remoteMatch)

  const isMainSnapshot = samePath(snapshot.repoPath, mainWorktreePath)
  const isMainContext = samePath(snapshot.contextPath ?? snapshot.repoPath, mainWorktreePath)
  const snapshotCurrentBranch =
    snapshot.head !== undefined
      ? snapshot.head && (snapshot.head.type === 'branch' || snapshot.head.type === 'unborn')
        ? snapshot.head.name
        : null
      : (snapshot.branches.find((branch) => branch.isLocal && branch.isCurrent)?.name ?? null)

  const mainCurrentBranch = isMainSnapshot
    ? snapshot.head !== undefined
      ? snapshotCurrentBranch
      : (snapshotCurrentBranch ?? mainWt?.branch ?? null)
    : (mainWt?.branch ?? null)

  const mainAlreadyOnDefault = !createsLocal && mainCurrentBranch === branchName
  const alreadyOnDefault = isMainContext && mainAlreadyOnDefault

  const secondaryWorktree = !createsLocal
    ? snapshot.worktrees?.find(
        (worktree) => !worktree.isMain && !worktree.isBare && !samePath(worktree.path, mainWorktreePath) && worktree.branch === branchName,
      )
    : undefined
  const checkedOutInSecondaryWorktree =
    Boolean(secondaryWorktree) || (!createsLocal && !isMainSnapshot && snapshotCurrentBranch === branchName)
  const secondaryWorktreeName = secondaryWorktree?.name ?? (checkedOutInSecondaryWorktree ? baseName(snapshot.repoPath) : null)

  const operationInProgress = !mainAlreadyOnDefault && Boolean(snapshot.operation)

  return {
    ref: resolution.branch,
    branchName,
    source: resolution.source,
    createsLocal,
    mainAlreadyOnDefault,
    alreadyOnDefault,
    checkedOutInSecondaryWorktree,
    secondaryWorktreeName,
    operationInProgress,
    mainWorktreePath,
  }
}

/**
 * Check out the repository's default branch in its main worktree.
 * Opens/focuses the main worktree tab if it is not already active, creates the local branch from
 * the remote ref automatically for explicit sources, and prompts only when creating a local branch
 * from a weak `fallback` resolution.
 */
export async function switchToDefaultBranch(info: DefaultBranchSwitchInfo): Promise<boolean> {
  if (info.alreadyOnDefault || info.checkedOutInSecondaryWorktree || info.operationInProgress) return false

  if (info.createsLocal && info.source === 'fallback') {
    const confirmed = await confirm({
      title: `Create and switch to "${info.branchName}"?`,
      description: `No explicit default branch is configured for this repository. Create a local "${info.branchName}" branch from "${info.ref}" in the main worktree and check it out?`,
      confirmLabel: `Switch to ${info.branchName}`,
    })
    if (!confirmed) return false
  }

  const app = useApp.getState()
  const activeTab = app.tabs.find((tab) => tab.id === app.activeTabId)
  const alreadyActiveMain = activeTab?.kind === 'repo' && samePath(activeTab.repoPath, info.mainWorktreePath)

  let mainStore: StoreApi<RepoState> | undefined = alreadyActiveMain ? app.repoStores[activeTab.repoPath] : undefined
  if (!mainStore) {
    const tab = await useApp.getState().openRepo(info.mainWorktreePath)
    if (!tab || tab.kind !== 'repo') return false
    mainStore = useApp.getState().repoStores[tab.repoPath]
    if (!mainStore) return false
  }

  if (!mainStore.getState().loaded) {
    await mainStore.getState().init()
  } else if (!alreadyActiveMain) {
    await mainStore.getState().refresh('refs')
  }

  const state = mainStore.getState()
  if (state.info?.isBare) return false

  const latest = resolveDefaultBranchSwitch({
    repoPath: state.path,
    info: state.info,
    branches: state.branches,
    refs: state.refs,
    remotes: state.remotes,
    worktrees: state.worktrees,
    gitflow: state.gitflow,
    defaultBranchOverride: state.defaultBranchOverride,
    head: state.status?.head ?? null,
    operation: state.operation,
  })
  const targetRef = latest?.ref ?? info.ref
  const targetName = latest?.branchName ?? info.branchName
  const targetCreatesLocal = latest ? latest.createsLocal : info.createsLocal
  if (!targetCreatesLocal && currentBranch(mainStore) === targetName) return true

  if (latest?.checkedOutInSecondaryWorktree) {
    toast(
      'warning',
      'Cannot switch branch',
      latest.secondaryWorktreeName
        ? `"${targetName}" is checked out in worktree "${latest.secondaryWorktreeName}".`
        : `"${targetName}" is checked out in another worktree.`,
    )
    return false
  }
  if (state.operation) {
    toast('warning', 'Cannot switch branch', 'Finish or abort the in-progress operation in the main worktree first.')
    return false
  }

  return checkout(mainStore, targetRef, { createLocal: true })
}

const DEFAULT_ACTIONS: RepositoryContextMenuActions = {
  openRepo: (repoPath) => useApp.getState().openRepo(repoPath),
  openInTerminal: (repoPath) => openInTerminal(repoPath),
  openInEditor: (repoPath) => openInEditor(repoPath),
  revealInFolder: (repoPath) => revealInFolder(repoPath),
  copyPath: (repoPath) => copyText(repoPath, 'Path'),
  openInBrowser: (url) => openRepositoryInBrowser(url),
  switchToDefaultBranch: (info) => switchToDefaultBranch(info),
  repoAliasMenuItems: (target) => repoAliasMenuItems(target),
}

/** Build the shared repository context menu in the canonical order across all surfaces. */
export function buildRepositoryContextMenu(input: RepositoryContextMenuInput): MenuItem[] {
  const actions: RepositoryContextMenuActions = { ...DEFAULT_ACTIONS, ...input.actions }
  const includeOpen = input.includeOpen !== false
  const { target, webUrl, defaultBranch, extraItems } = input

  const primaryItems: MenuItem[] = [
    ...(includeOpen ? [{ label: 'Open repository', onSelect: () => void actions.openRepo(target.repoPath) }] : []),
    { label: 'Open in terminal', onSelect: () => actions.openInTerminal(target.repoPath) },
    { label: 'Open in editor', onSelect: () => actions.openInEditor(target.repoPath) },
    { label: 'Reveal in file manager', onSelect: () => actions.revealInFolder(target.repoPath) },
    { label: 'Copy path', onSelect: () => void actions.copyPath(target.repoPath) },
    ...(webUrl ? [{ label: 'Open in browser', onSelect: () => void actions.openInBrowser(webUrl) }] : []),
  ]

  const defaultBranchItems: MenuItem[] = defaultBranch
    ? [
        { type: 'separator' },
        {
          label: `Switch to ${defaultBranch.branchName}`,
          disabled: defaultBranch.alreadyOnDefault || defaultBranch.checkedOutInSecondaryWorktree || defaultBranch.operationInProgress,
          tip: defaultBranch.checkedOutInSecondaryWorktree
            ? defaultBranch.secondaryWorktreeName
              ? `${defaultBranch.branchName} is checked out in worktree "${defaultBranch.secondaryWorktreeName}"`
              : `${defaultBranch.branchName} is checked out in another worktree`
            : defaultBranch.operationInProgress
              ? 'Finish or abort the in-progress operation before switching branches'
              : defaultBranch.alreadyOnDefault
                ? `Main worktree is already on ${defaultBranch.branchName}`
                : undefined,
          onSelect: () => void actions.switchToDefaultBranch(defaultBranch),
        },
      ]
    : []

  const aliasItems = actions.repoAliasMenuItems(target)

  return tidyMenu([
    ...primaryItems,
    ...defaultBranchItems,
    { type: 'separator' },
    ...aliasItems,
    ...(extraItems && extraItems.length > 0 ? [{ type: 'separator' as const }, ...extraItems] : []),
  ])
}

function findLoadedStore(repoPath: string, commonDir?: string | null): StoreApi<RepoState> | undefined {
  const { repoStores, repoCommonDirs } = useApp.getState()
  for (const [storePath, store] of Object.entries(repoStores)) {
    if (samePath(storePath, repoPath) && store.getState().loaded) return store
  }
  const normalizedCommon = commonDir ? normalizeRepoAliasKey(commonDir) : repoCommonDirs[normalizeRepoAliasKey(repoPath)]
  if (!normalizedCommon) return undefined
  for (const store of Object.values(repoStores)) {
    const state = store.getState()
    if (state.loaded && state.info?.commonDir && normalizeRepoAliasKey(state.info.commonDir) === normalizedCommon) {
      return store
    }
  }
  return undefined
}

function findLoadedMainStore(mainWorktreePath: string): StoreApi<RepoState> | undefined {
  const { repoStores } = useApp.getState()
  for (const [storePath, store] of Object.entries(repoStores)) {
    if (samePath(storePath, mainWorktreePath) && store.getState().loaded) return store
  }
  return undefined
}

function snapshotFromOpenStore(
  store: StoreApi<RepoState>,
  options: { mainOperation?: InProgressOperation | null; contextPath?: string } = {},
): DefaultBranchSwitchSnapshot {
  const state = store.getState()
  const mainWt = state.worktrees.find((worktree) => worktree.isMain)
  const mainPath = mainWt?.path ?? state.info?.mainWorktreePath ?? state.info?.path ?? state.path
  const isMainStore = samePath(state.path, mainPath)
  const mainOperation =
    options.mainOperation !== undefined
      ? options.mainOperation
      : isMainStore
        ? state.operation
        : (findLoadedMainStore(mainPath)?.getState().operation ?? null)
  return {
    repoPath: state.path,
    contextPath: options.contextPath ?? state.path,
    info: state.info,
    branches: state.branches,
    refs: state.refs,
    remotes: state.remotes,
    worktrees: state.worktrees,
    gitflow: state.gitflow,
    defaultBranchOverride: state.defaultBranchOverride,
    head: state.status?.head ?? null,
    operation: mainOperation,
  }
}

/** Build the repository context menu synchronously from an open, loaded repository store. */
export function repositoryMenuItemsForStore(
  store: StoreApi<RepoState>,
  target: RepoAliasTarget,
  options: Omit<OpenRepositoryMenuOptions, 'store'> & { mainOperation?: InProgressOperation | null; contextPath?: string } = {},
): MenuItem[] {
  const state = store.getState()
  const webUrl = repoWebUrlFromStore(store)
  const defaultBranch = resolveDefaultBranchSwitch(
    snapshotFromOpenStore(store, { mainOperation: options.mainOperation, contextPath: options.contextPath }),
  )
  return buildRepositoryContextMenu({
    target: { ...target, commonDir: target.commonDir ?? state.info?.commonDir },
    includeOpen: options.includeOpen,
    webUrl,
    defaultBranch,
    extraItems: options.extraItems,
  })
}

async function resolveMenuItems(target: RepoAliasTarget, options: OpenRepositoryMenuOptions): Promise<MenuItem[]> {
  const openStore =
    options.store && options.store.getState().loaded
      ? options.store
      : findLoadedStore(target.repoPath, target.commonDir)
  const contextPath = options.store ? options.store.getState().path : target.repoPath

  if (openStore) {
    const state = openStore.getState()
    const mainWt = state.worktrees.find((worktree) => worktree.isMain)
    const mainPath = mainWt?.path ?? state.info?.mainWorktreePath ?? state.info?.path ?? state.path
    const needsMainOperation = !samePath(state.path, mainPath) && !findLoadedMainStore(mainPath) && !mainWt?.isBare
    const mainOperation = needsMainOperation ? await api.git.operation(mainPath).catch(() => null) : undefined
    return repositoryMenuItemsForStore(openStore, target, {
      includeOpen: options.includeOpen,
      extraItems: options.extraItems,
      mainOperation,
      contextPath,
    })
  }

  const info = await getCachedRepoInspect(target.repoPath)
  if (!info) {
    return buildRepositoryContextMenu({
      target,
      includeOpen: options.includeOpen,
      webUrl: null,
      defaultBranch: null,
      extraItems: options.extraItems,
    })
  }

  let defaultBranch: DefaultBranchSwitchInfo | null = null
  let webUrl: string | null = info.webUrl ?? null
  if (!info.isBare) {
    const mainPath = info.mainWorktreePath ?? info.path
    const [branches, refs, remotes, worktrees, gitflow, defaultBranchOverride, operation] = await Promise.all([
      api.git.branches(mainPath).catch(() => []),
      api.git.refs(mainPath).catch(() => []),
      api.git.remotes(mainPath).catch(() => []),
      api.git.worktrees(mainPath).catch(() => []),
      api.git.gitflowConfig(mainPath).catch(() => null),
      api.git.defaultBranchOverride(mainPath).catch(() => null),
      api.git.operation(mainPath).catch(() => null),
    ])
    if (info.webUrl === undefined) {
      webUrl = defaultRemoteWebUrl(remotes)
    }
    defaultBranch = resolveDefaultBranchSwitch({
      repoPath: mainPath,
      contextPath,
      info,
      branches,
      refs,
      remotes,
      worktrees,
      gitflow,
      defaultBranchOverride,
      operation,
    })
  }

  return buildRepositoryContextMenu({
    target: { ...target, commonDir: target.commonDir ?? info.commonDir },
    includeOpen: options.includeOpen,
    webUrl,
    defaultBranch,
    extraItems: options.extraItems,
  })
}

function tryBuildSync(target: RepoAliasTarget, options: OpenRepositoryMenuOptions): MenuItem[] | null {
  const openStore =
    options.store && options.store.getState().loaded
      ? options.store
      : findLoadedStore(target.repoPath, target.commonDir)
  if (!openStore) return null
  const state = openStore.getState()
  const mainWt = state.worktrees.find((worktree) => worktree.isMain)
  const mainPath = mainWt?.path ?? state.info?.mainWorktreePath ?? state.info?.path ?? state.path
  if (!samePath(state.path, mainPath) && !findLoadedMainStore(mainPath) && !mainWt?.isBare) {
    return null
  }
  const contextPath = options.store ? options.store.getState().path : target.repoPath
  return repositoryMenuItemsForStore(openStore, target, {
    includeOpen: options.includeOpen,
    extraItems: options.extraItems,
    contextPath,
  })
}

/** Open the shared repository context menu at the pointer, synchronously when loaded in memory. */
export async function openRepositoryContextMenu(
  event: { clientX: number; clientY: number; target?: EventTarget | null; preventDefault(): void },
  target: RepoAliasTarget,
  options: OpenRepositoryMenuOptions = {},
): Promise<void> {
  event.preventDefault()
  const x = event.clientX
  const y = event.clientY
  const origin = typeof Node !== 'undefined' && event.target instanceof Node ? event.target : null
  const seq = ++menuRequestSeq

  const syncItems = tryBuildSync(target, options)
  if (syncItems) {
    openMenuAt(x, y, syncItems, origin)
    return
  }

  const items = await resolveMenuItems(target, options)
  if (seq !== menuRequestSeq) return
  openMenuAt(x, y, items, origin)
}

/** Open the shared repository menu anchored below an element (toolbar picker, row options button). */
export async function openRepositoryDropdown(
  anchor: HTMLElement,
  target: RepoAliasTarget,
  options: OpenRepositoryMenuOptions = {},
): Promise<void> {
  const seq = ++menuRequestSeq

  const syncItems = tryBuildSync(target, options)
  if (syncItems) {
    openDropdown(anchor, syncItems)
    return
  }

  const items = await resolveMenuItems(target, options)
  if (seq !== menuRequestSeq) return
  openDropdown(anchor, items)
}
