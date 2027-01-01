/**
 * Per-repository UI state: everything the repository's screens show, plus the
 * basic actions for loading it. Git operations live in `state/actions/*` and
 * take this store as their first argument.
 */
import { createContext, useContext } from 'react'
import { createStore, useStore, type StoreApi } from 'zustand'
import { compileCommitSearch } from '@opengit/core'
import type {
  Branch,
  Commit,
  FileChange,
  GitflowConfig,
  Head,
  InProgressOperation,
  OverlapReport,
  RebaseStep,
  Ref,
  Remote,
  Sha,
  SmartAmendInfo,
  Stash,
  Submodule,
  Tag,
  TargetConflictCheck,
  TextEncoding,
  WorkingTreeStatus,
  Worktree,
} from '@opengit/core'
import type { AiPromptFeatureKey, AppSettings, RepoChangeReason, RepoInfo, WorkflowRun } from '@shared/types'
import type { AgentHooks, AgentStatus, CliAgentStartupState } from '@shared/agentStatus'
import type { CliAgentLaunchOrigin } from '@shared/cliAgents'
import { gitContextKey, type AgentGitContext } from '@shared/agentChat'
import { conflictPreventionFor, normalizeConflictRepoKey } from '@shared/settings'
import { api, errorMessage } from '@renderer/api/client'
import { prunePinnedRefs } from '@renderer/state/pinnedRefs'
import {
  activeBranchForAuto,
  graphRevisions,
  loadRefVisibility,
  pruneRefVisibility,
  readAutoMode,
  resolveAutoRefs,
  saveAutoMode,
  saveRefVisibility,
  withAutoMode,
  type RefVisibility,
} from '@renderer/state/refVisibility'
import { isSameOrSubpath, pathKey, samePath } from '@renderer/util/paths'
import { comparePaths } from '@renderer/util/fileTree'
import { manualToggleAmendState, reconcileSmartAmend, undoSmartAmendState } from '@renderer/util/commitChecks'

export interface AgentChatLaunchRequest {
  text: string
  context: AgentGitContext[]
  autoSend: boolean
  promptFeature?: AiPromptFeatureKey
  nonce: number
}

/** What the centre of the repository view is showing: the graph, or one view over it. */
export type CenterView =
  | { kind: 'graph' }
  | { kind: 'diff'; target: DiffTarget; path?: string; oldPath?: string; title?: string; line?: number }
  | { kind: 'file'; path: string; rev?: string; line?: number; editing?: boolean }
  | { kind: 'blame'; path: string; rev?: string }
  | { kind: 'history'; path: string }
  | { kind: 'merge'; path?: string }
  | { kind: 'rebase'; onto: string; steps: RebaseStep[] }
  | { kind: 'compare'; base: string; compare: string }
  | { kind: 'branchCleanup'; target?: string }
  | { kind: 'todoScan' }
  | { kind: 'search'; text: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean }
  /** An issue of the repository's service by its number; or of a service that tracks work apart from repositories, by its own name for it. */
  | { kind: 'issue'; number: number; key?: string; tracker?: 'jira' | 'trello' }
  /** Form to create a new issue on the repository's hosting service. */
  | { kind: 'createIssue' }
  /** A pull request of the repository on GitHub, by its number. */
  | { kind: 'pullRequest'; number: number }
  /** A run of a GitHub Actions workflow, by its database ID. */
  | { kind: 'workflowRun'; runId: number; initialRun?: WorkflowRun }

/** Which working-tree change list an open single-file diff belongs to. */
export type WorkingTreeDiffSide = 'unstaged' | 'staged'

/** Visible file-path order of each working-tree change list, or null when using default path order. */
export interface WorkingTreeDiffOrder {
  unstaged: readonly string[] | null
  staged: readonly string[] | null
}

/** A set of changes to show as a diff. */
export type DiffTarget =
  | { kind: 'unstaged' }
  | { kind: 'staged' }
  | { kind: 'worktree' }
  | { kind: 'commit'; sha: string; parent?: number }
  | { kind: 'range'; from: string; to: string; title: string }
  /** The working tree compared with a commit: every change since it, committed or not. */
  | { kind: 'againstWorktree'; sha: string; label?: string }
  | { kind: 'stash'; index: number }

export interface UndoEntry {
  id: number
  /** What was done, e.g. "Merge feature". */
  label: string
  /** What undoing will do. */
  description: string
  undo: () => Promise<void>
  redo: () => Promise<void>
}

/** A file's unsaved edits, kept for as long as the repository's view is open. */
export interface FileDraft {
  /** The edited text, with LF line endings and without a byte-order mark. */
  text: string
  /** The file as read when editing began: its line endings are kept, and it is what saving compares the file on disk with. */
  base: string
  /** The encoding the file is saved in: the one it was read in, unless another was chosen. */
  encoding: TextEncoding
  /** The encoding `base` was read in, which the file on disk is read in again to compare with it. */
  readAs: TextEncoding
}

/** A shell running in the terminal panel. */
export interface TerminalTab {
  id: string
  /** The shell's name, numbered once there are several: `zsh`, `zsh 2`. */
  title: string
  /** Set once the shell has ended; the tab stays until it is closed. */
  exitCode: number | null
  /** The folder the shell started in, when it is not the repository's own: a subfolder or an agent's worktree. */
  cwd?: string
  /** A coding agent the shell was started for, if any. */
  agent?: {
    /** Known agent id from `AGENTS`, when the agent is a known CLI rather than a custom command. */
    id?: string
    name: string
    task: string
    /** Optional short display name generated or chosen for the session. */
    sessionName?: string
    /** The agent's own session or conversation id, captured from its hooks/plugin so it can be resumed later. */
    sessionId?: string
    /** Epoch milliseconds when `sessionId` was recorded, kept stable across status updates. */
    savedAt?: number
    /** The agent can tell what it is doing: by hooks of this kind, given these settings to make it. */
    live?: { hooks: AgentHooks; settings: string }
    /** UUIDv7 id of the persisted `cli_agents` stream in `opengit.sqlite`. */
    cliAgentId?: string
    /** Launcher origin (`'user'` or `'bot'`); omitted for legacy/hook-discovered terminals (treated as `'user'`). */
    origin?: CliAgentLaunchOrigin
    /** What it last told of what it is doing. */
    status?: AgentStatus
    /** Managed readiness phase; unverified is not ready/idle for UI safety. */
    startupState?: CliAgentStartupState
    /** True while an initial or follow-up task has not completed. */
    pendingTurn?: boolean
  }
}

export interface RepoState {
  path: string
  info: RepoInfo | null
  loaded: boolean
  loadError: string | null

  /** The terminal panel's shells, the one on show, and whether the panel is in view. */
  terminals: TerminalTab[]
  activeTerminal: string | null
  terminalOpen: boolean
  terminalMaximized: boolean
  /** Unsaved edits by file path, so that leaving a file does not lose them. */
  drafts: Record<string, FileDraft>

  status: WorkingTreeStatus | null
  refs: Ref[]
  branches: Branch[]
  tags: Tag[]
  remotes: Remote[]
  stashes: Stash[]
  submodules: Submodule[]
  worktrees: Worktree[]
  operation: InProgressOperation | null
  targetConflicts: TargetConflictCheck | null
  overlaps: OverlapReport | null
  /** Target branch name of an open pull request for the checked-out branch, if any. */
  prBaseBranch: string | null
  dismissedOverlapKey: string | null

  /** Newest first; grows as the user scrolls or asks for more. */
  commits: Commit[]
  commitsExhausted: boolean
  loadingCommits: boolean
  /** Text filter applied to the graph; empty shows the normal history. */
  graphFilter: string
  /** Whether `graphFilter` is evaluated as a raw regular expression. */
  graphFilterRegex: boolean
  /** Error message when `graphFilter` has an invalid regular expression. */
  graphFilterError: string | null
  /** Result of the graph filter, used to include unloaded matches when history is not exhausted. */
  graphResults: Commit[] | null
  /** True while background history search is running for unloaded commits. */
  graphSearching: boolean
  /** The refs hidden from the graph, and the ones soloed in it. */
  refVisibility: RefVisibility
  /** Cached base branch ref (`refs/remotes/...` or `refs/heads/...`) for the active branch when Auto mode is enabled. */
  branchBase: { branch: string; ref: string | null } | null
  /** Refs pinned to the leftmost lanes of the graph, by full ref name. */
  pinnedRefs: string[]
  /** Gitflow's configuration, while it is initialised in the repository. */
  gitflow: GitflowConfig | null
  /** Explicit per-repository default branch override (`opengit.defaultBranch`), if set. */
  defaultBranchOverride: string | null

  /** Selected commits; the first one is the primary selection. */
  selected: Sha[]
  /** Incremented whenever a commit is explicitly navigated to, so the graph scrolls to it even if already selected. */
  revealRequest: number
  /**
   * What is open over the commit graph, or null for the graph itself. There is only ever one: opening
   * another view replaces it, and closing it always comes back to the graph.
   */
  view: CenterView | null
  /**
   * Whether the right panel is open. It is closed until a row of the graph is
   * clicked, and clicking that row again closes it.
   */
  panelOpen: boolean
  /** Whether the file explorer panel is open on the right. */
  explorerOpen: boolean
  /** Incremented whenever a repository refresh completes so open files and the explorer stay in sync. */
  worktreeChangeSeq: number
  /** Whether the agent chat panel is open on the right. */
  chatOpen: boolean
  /** Currently open agent chat session id, or null for the sessions list / new chat draft. */
  activeChatSessionId: string | null
  /** Repository-relative folder path for an uncommitted folder-scoped Agent Chat draft, or null for checkout root. */
  chatDraftFolder: string | null
  /** Monotonic counter incremented on every "Start a new agent chat here" invocation to reset uncommitted draft inputs. */
  chatDraftResetNonce: number
  /** Saved git context items and delivered keys per chat session id (or `'__draft__'`). */
  chatContextBySession: Record<string, { items: AgentGitContext[]; sentKeys: string[] }>
  /** Git commits, branches, and worktrees explicitly attached by the user as context for the agent chat. */
  chatContext: AgentGitContext[]
  /** Keys of pinned git context items already delivered to the current agent chat session. */
  sentChatContextKeys: string[]
  /** Incremented when opening or focusing agent chat so the composer input can take focus, and cleared once consumed. */
  chatFocusRequests: number
  /** Pre-filled draft text requested by another view (e.g. "Resolve with Agent"). */
  chatDraftPrefill: { text: string; nonce: number } | null
  /** One-shot request to open a brand-new Agent chat session with pre-populated prompt and context. */
  chatLaunchRequest: AgentChatLaunchRequest | null
  /** The commit the right panel shows, or null for the working tree's changes and the commit box. */
  inspected: Sha | null
  leftFilter: string
  commitMessage: string
  amend: boolean
  /** HEAD SHA currently auto-amended by smart amend, or null when amend is off or manually toggled. */
  smartAmendSha: Sha | null
  /** Exact message auto-prefilled by smart amend so Undo clears untouched prefills without discarding user edits. */
  smartAmendPrefilledMessage: string | null
  /** HEAD SHA for which smart amend was dismissed (Undo/uncheck) or just committed in-app. */
  smartAmendSuppressedSha: Sha | null
  undoStack: UndoEntry[]
  redoStack: UndoEntry[]

  /** Load everything, or refresh it after a change on disk. */
  init: () => Promise<void>
  refresh: (reason?: RepoChangeReason) => Promise<void>
  loadMoreCommits: () => Promise<void>
  /** Select commits. While the right panel shows a commit, it follows the primary selection. */
  select: (shas: readonly Sha[], primary?: Sha) => void
  /** Open a view over the graph, in place of any open already. */
  openView: (view: CenterView) => void
  /** Close the view over the graph, back to the graph. */
  closeView: () => void
  /** Record the currently visible order of paths in a working-tree change list (null resets to default order). */
  setChangeListOrder: (side: WorkingTreeDiffSide, paths: readonly string[] | null) => void
  /** Open the right panel on a commit, or on the working tree's changes with null. */
  inspect: (sha: Sha | null) => void
  /** Close the right panel, and clear the selection it was showing. */
  closePanel: () => void
  /** Open, close, or toggle the file explorer panel. */
  toggleExplorer: (open?: boolean) => void
  /** Open, close, or toggle the agent chat panel. */
  toggleChat: (open?: boolean) => void
  /** Switch the active agent chat session (saving and restoring per-session pinned git context). */
  setActiveChatSession: (sessionId: string | null) => void
  /** Open the agent chat panel on a specific session id. */
  openChatSession: (sessionId: string) => void
  /** Move draft pinned git context onto a newly created session id and activate it. */
  promoteDraftChatContext: (sessionId: string) => void
  /** Drop stored pinned git context for a deleted session id. */
  dropChatSessionContext: (sessionId: string) => void
  /** Attach one or more git context items to the agent chat and open the chat panel. */
  addChatContext: (items: AgentGitContext | readonly AgentGitContext[]) => void
  /** Remove one pinned git context item from the agent chat by key. */
  removeChatContext: (key: string) => void
  /** Clear all pinned git context items from the agent chat. */
  clearChatContext: () => void
  /** Clear undelivered pinned git context items from the active chat session, preserving delivered items and sent marks. */
  clearUnsentChatContext: () => void
  /** Replace all pinned git context items (e.g. restoring them after a failed send). */
  setChatContext: (items: readonly AgentGitContext[]) => void
  /** Mark git context item keys as delivered to the current agent chat session. */
  markChatContextSent: (keys: readonly string[]) => void
  /** Replace the set of git context item keys marked as delivered to the current session. */
  setSentChatContextKeys: (keys: readonly string[]) => void
  /** Populate the agent chat composer draft and open/focus the chat panel. */
  prefillChatDraft: (text: string) => void
  /** Open a new agent chat session with pre-populated prompt and optional context, optionally auto-sending. */
  startAgentChat: (options: { text: string; context?: readonly AgentGitContext[]; autoSend?: boolean; promptFeature?: AiPromptFeatureKey }) => void
  /** Start a fresh, empty, uncommitted Agent Chat draft rooted at a repository-relative folder. */
  startAgentChatInFolder: (folderPath: string) => void
  /** Clear any folder scoping on the uncommitted Agent Chat draft back to the checkout root. */
  clearChatDraftFolder: () => void
  /** Clear a consumed agent chat launch request (optionally matching its nonce). */
  clearChatLaunchRequest: (nonce?: number) => void
  /** Clear a consumed agent chat focus request (optionally matching its request counter). */
  clearChatFocusRequest: (request?: number) => void
  /** Go to a commit: the graph, with the commit selected and shown in the right panel. */
  showCommit: (sha: Sha) => void
  /** Focus a commit in the graph: select it and scroll to it without forcing the details panel open. */
  focusCommit: (sha: Sha) => void
  /** Set a file's unsaved edits, or clear them with null. */
  editFile: (path: string, draft: FileDraft | null) => void
  setGraphFilter: (text: string) => Promise<void>
  setGraphFilterRegex: (regex: boolean) => Promise<void>
  setLeftFilter: (text: string) => void
  /** Keep what the graph hides or solos for the repository. The caller refreshes for the graph to follow. */
  setRefVisibility: (next: RefVisibility) => void
  /** Keep which refs are pinned to the left edge of the graph for this repository. */
  setPinnedRefs: (next: readonly string[]) => void
  setCommitMessage: (message: string, amend?: boolean) => void
  /** Update the commit message text while keeping the current amend and smart-amend state intact. */
  editCommitMessage: (message: string) => void
  /** Reconcile a smart-amend eligibility check against current commit state. */
  applySmartAmend: (info: SmartAmendInfo, options: { enabled: boolean }) => void
  /** Undo an automatically activated smart amend without confirmation. */
  undoSmartAmend: () => void
  /** Manually toggle amend from the commit panel checkbox. */
  setManualAmend: (next: boolean, fallbackHeadMessage?: string) => void
  /** Prevent smart amend from auto-activating for `sha` (e.g. immediately after committing it). */
  suppressSmartAmendFor: (sha: Sha | null) => void
  pushUndo: (entry: Omit<UndoEntry, 'id'>) => void
/** Take the most recent entry off, which is the last: undo goes back through the actions in reverse order. */
  popUndo: () => UndoEntry | undefined
  /** Put the most recent entry back, when its undo failed. */
  putBackUndo: (entry: UndoEntry) => void
  pushRedo: (entry: UndoEntry) => void
  popRedo: () => UndoEntry | undefined
  clearHistory: () => void
  setPullRequestBaseBranch: (baseBranch: string | null) => void
  dismissOverlaps: () => void
  refreshConflictChecks: () => void
}

let nextUndoId = 1

/** Whether a change warrants reloading refs and history, not just the status. */
function isHeavy(reason: RepoChangeReason): boolean {
  return reason !== 'worktree' && reason !== 'index'
}

export interface RepoPinStoreAdapter {
  getPinnedRefs: (repoKey: string) => readonly string[]
  setPinnedRefs: (repoKey: string, refs: readonly string[]) => void
}

export function createRepoStore(
  path: string,
  settings: () => AppSettings,
  initialInfo: RepoInfo | null = null,
  pinStore?: RepoPinStoreAdapter,
): StoreApi<RepoState> {
  // Only the latest refresh may write state: file watchers fire in bursts.
  let refreshToken = 0
  let heavyPending = false
  // Only the latest navigation request may keep loading older commits to find its target.
  let revealToken = 0
  // Only the latest background target-conflict or overlap check may write its respective state.
  let targetConflictToken = 0
  let overlapToken = 0
  // Only the latest commit search request may write `graphResults` or `graphFilterError`.
  let searchToken = 0
  // Visible path order reported by the changes panel; read during refresh without triggering subscribers.
  const changeListOrder: WorkingTreeDiffOrder = { unstaged: null, staged: null }

  const loadRefs = async () => {
    const [refs, branches, tags, remotes, stashes, worktrees, submodules, gitflow, defaultBranchOverride] = await Promise.all([
      api.git.refs(path),
      api.git.branches(path),
      api.git.tags(path),
      api.git.remotes(path),
      api.git.stashes(path),
      api.git.worktrees(path),
      api.git.submodules(path),
      api.git.gitflowConfig(path),
      api.git.defaultBranchOverride(path).catch(() => null),
    ])
    return { refs, branches, tags, remotes, stashes, worktrees, submodules, gitflow, defaultBranchOverride }
  }

  // Stash entries are commits too, so they are listed and drawn in the graph. What is walked follows
  // what is hidden, soloed, or auto-focused: the refs are needed to know whether a rule still matches anything.
  const loadCommits = async (
    count: number,
    refs: readonly Ref[],
    stashes: readonly Stash[],
    visibility: RefVisibility,
    autoRevisions?: readonly string[],
  ) => {
    const limit = Math.max(count, settings().graph.pageSize)
    const commits = await api.git.log(path, { limit, refs: graphRevisions(visibility, refs, stashes, autoRevisions) })
    return { commits, commitsExhausted: commits.length < limit }
  }

  const pinnedStorageKey = (info: RepoInfo | null): string => pathKey(info?.commonDir ?? path)
  const legacyAutoPaths = (info: RepoInfo | null): (string | undefined)[] => [path, info?.mainWorktreePath]
  const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item, i) => item === b[i])

  const computeAutoRevisions = (
    state: Pick<RepoState, 'status' | 'operation' | 'branches' | 'refs' | 'branchBase'> & { pinnedRefs: readonly string[] },
  ): string[] => {
    const rebasing = state.operation?.type === 'rebase' ? state.operation.branch : undefined
    const activeBranch = activeBranchForAuto(state.status?.head ?? null, rebasing)
    const baseRef = state.branchBase && state.branchBase.branch === activeBranch ? state.branchBase.ref : null
    return resolveAutoRefs({
      head: state.status?.head ?? null,
      rebasing,
      branches: state.branches,
      refs: state.refs,
      baseRef,
      pinnedRefs: state.pinnedRefs,
    }).revisions
  }

  /** Drops selected commits that are no longer in the loaded history. */
  const pruneSelection = (commits: readonly Commit[], selected: readonly Sha[]) =>
    selected.filter((sha) => commits.some((commit) => commit.sha === sha))

  const store = createStore<RepoState>()((set, get) => ({
    path,
    info: initialInfo,
    loaded: false,
    loadError: null,
    terminals: [],
    activeTerminal: null,
    terminalOpen: false,
    terminalMaximized: false,
    drafts: {},
    status: null,
    refs: [],
    branches: [],
    tags: [],
    remotes: [],
    stashes: [],
    submodules: [],
    worktrees: [],
    operation: null,
    targetConflicts: null,
    overlaps: null,
    prBaseBranch: null,
    dismissedOverlapKey: null,
    commits: [],
    commitsExhausted: false,
    loadingCommits: false,
    graphFilter: '',
    graphFilterRegex: false,
    graphFilterError: null,
    graphResults: null,
    graphSearching: false,
    refVisibility: loadRefVisibility(path, initialInfo?.commonDir, legacyAutoPaths(initialInfo)),
    branchBase: null,
    pinnedRefs: pinStore ? [...pinStore.getPinnedRefs(pinnedStorageKey(initialInfo))] : [],
    gitflow: null,
    defaultBranchOverride: null,
    selected: [],
    revealRequest: 0,
    view: null,
    panelOpen: false,
    explorerOpen: false,
    worktreeChangeSeq: 0,
    chatOpen: false,
    activeChatSessionId: null,
    chatDraftFolder: null,
    chatDraftResetNonce: 0,
    chatContextBySession: {},
    chatContext: [],
    sentChatContextKeys: [],
    chatFocusRequests: 0,
    chatDraftPrefill: null,
    chatLaunchRequest: null,
    inspected: null,
    leftFilter: '',
    commitMessage: '',
    amend: false,
    smartAmendSha: null,
    smartAmendPrefilledMessage: null,
    smartAmendSuppressedSha: null,
    undoStack: [],
    redoStack: [],

    init: async () => {
      const state = get()
      if (state.loaded || state.loadError) return
      try {
        await get().refresh('refs')
      } catch {
        // `refresh` records the error itself.
      }
    },

    refresh: async (reason = 'worktree') => {
      const token = ++refreshToken
      const first = !get().loaded
      const heavy = isHeavy(reason) || first || heavyPending
      if (heavy) heavyPending = true
      try {
        const [info, status, operation] = await Promise.all([
          first && !get().info ? api.repo.inspect(path) : Promise.resolve(get().info),
          api.git.status(path),
          api.git.operation(path),
        ])
        if (token !== refreshToken) return
        set((state) => {
          const prefill = mergeMessagePrefill(state.operation, operation, state.commitMessage)
          return {
            info,
            status,
            operation,
            ...(prefill !== null ? { commitMessage: prefill } : {}),
            ...(state.status !== null && isWorkingTreeDiffStale(state.view, status)
              ? { view: nextWorkingTreeDiffView(state.view, state.status, status, changeListOrder) }
              : {}),
          }
        })

        if (heavy) {
          const prevOverride = get().defaultBranchOverride
          const refs = await loadRefs()
          if (token !== refreshToken) return
          const overrideChanged = prevOverride !== refs.defaultBranchOverride
          set(refs)
          // A rule for a ref that is gone, such as a branch deleted in a terminal, is dropped with the ref.
          const storedAuto = info?.commonDir ? readAutoMode(info.commonDir, legacyAutoPaths(info)) : null
          const currentVisibility = get().refVisibility
          const syncedVisibility =
            storedAuto !== null && storedAuto !== currentVisibility.auto
              ? withAutoMode(currentVisibility, storedAuto)
              : currentVisibility
          const visibility = pruneRefVisibility(syncedVisibility, refs.refs, refs.stashes)
          if (visibility !== currentVisibility) {
            saveRefVisibility(path, visibility)
            set({ refVisibility: visibility })
          }
          const currentPinned = pinStore ? pinStore.getPinnedRefs(pinnedStorageKey(info)) : get().pinnedRefs
          const pinned = prunePinnedRefs(currentPinned, refs.refs)
          if (pinned !== currentPinned) get().setPinnedRefs(pinned)
          else if (!sameList(pinned, get().pinnedRefs)) set({ pinnedRefs: [...pinned] })

          const rebasing = operation?.type === 'rebase' ? operation.branch : undefined
          const activeBranch = activeBranchForAuto(status?.head ?? null, rebasing)
          let branchBase = get().branchBase
          if (overrideChanged && branchBase !== null) {
            branchBase = null
            set({ branchBase: null })
          }
          if (visibility.auto && activeBranch) {
            const validCached =
              branchBase?.branch === activeBranch &&
              branchBase.ref !== null &&
              refs.refs.some((ref) => ref.name === branchBase?.ref)
            if (!validCached) {
              const ref = await api.git.branchBase(path, activeBranch).catch(() => null)
              if (token !== refreshToken) return
              branchBase = { branch: activeBranch, ref }
              set({ branchBase })
            }
          } else if (!activeBranch && branchBase !== null) {
            branchBase = null
            set({ branchBase: null })
          }
          const autoRevisions = visibility.auto
            ? computeAutoRevisions({ status, operation, branches: refs.branches, refs: refs.refs, branchBase, pinnedRefs: pinned })
            : undefined

          const commits = await loadCommits(get().commits.length, refs.refs, refs.stashes, visibility, autoRevisions)
          if (token !== refreshToken) return
          const activeFilter = get().graphFilter.trim()
          const activeRegex = get().graphFilterRegex
          const compiledFilter = activeFilter ? compileCommitSearch(activeFilter, { regex: activeRegex }) : null
          const searchRefs = graphRevisions(visibility, refs.refs, refs.stashes, autoRevisions)
          const graphResults =
            activeFilter && compiledFilter && !compiledFilter.error
              ? commits.commitsExhausted
                ? commits.commits.filter(compiledFilter.matches)
                : await api.git.searchCommits(path, { query: activeFilter, regex: activeRegex, refs: searchRefs, limit: 500 })
              : activeFilter
                ? []
                : null
          if (token !== refreshToken) return
          const sameFilter =
            activeFilter !== '' && get().graphFilter.trim() === activeFilter && get().graphFilterRegex === activeRegex
          set({
            commits: commits.commits,
            commitsExhausted: commits.commitsExhausted,
            ...(sameFilter ? { graphResults, graphFilterError: compiledFilter?.error ?? null, graphSearching: false } : {}),
            selected: pruneSelection(commits.commits, get().selected),
          })
        }
        if (heavy) heavyPending = false
        // Only now is there something to show: this avoids flashing an empty history.
        set((state) => ({ loaded: true, loadError: null, worktreeChangeSeq: state.worktreeChangeSeq + 1 }))
        scheduleConflictChecks(heavy)
      } catch (error) {
        if (token !== refreshToken) return
        if (heavy) heavyPending = false
        set({ loadError: errorMessage(error), loaded: true })
      }
    },

    loadMoreCommits: async () => {
      const { commits, commitsExhausted, loadingCommits } = get()
      if (commitsExhausted || loadingCommits) return
      set({ loadingCommits: true })
      try {
        const visibility = get().refVisibility
        const autoRevisions = visibility.auto ? computeAutoRevisions(get()) : undefined
        const next = await loadCommits(commits.length + settings().graph.pageSize, get().refs, get().stashes, visibility, autoRevisions)
        if (get().loadingCommits) set(next)
      } catch (error) {
        set({ loadError: errorMessage(error) })
      } finally {
        set({ loadingCommits: false })
      }
    },

    select: (shas, primary) => {
      const unique = [...new Set(shas)]
      const head = primary && unique.includes(primary) ? primary : unique[0]
      set((state) => ({
        selected: head ? [head, ...unique.filter((sha) => sha !== head)] : [],
        inspected: state.inspected !== null && head ? head : state.inspected,
      }))
    },

    openView: (view) => set({ view }),

    closeView: () => set({ view: null }),

    setChangeListOrder: (side, paths) => {
      changeListOrder[side] = paths
    },

    // The working tree's changes are not a commit, so showing them leaves no commit selected.
    inspect: (sha) =>
      set((state) => ({ panelOpen: true, inspected: sha, selected: sha === null ? [] : state.selected[0] !== sha ? [sha] : state.selected })),

    closePanel: () => set({ panelOpen: false, inspected: null, selected: [] }),

    toggleExplorer: (open) => set((state) => ({ explorerOpen: open ?? !state.explorerOpen })),

    toggleChat: (open) =>
      set((state) => {
        const next = open ?? !state.chatOpen
        return next
          ? { chatOpen: true, chatFocusRequests: state.chatFocusRequests + 1 }
          : { chatOpen: false, chatFocusRequests: 0 }
      }),

    setActiveChatSession: (sessionId) =>
      set((state) => {
        if (state.activeChatSessionId === sessionId && state.chatDraftFolder === null) return state
        const prevKey = state.activeChatSessionId ?? '__draft__'
        const nextKey = sessionId ?? '__draft__'
        const nextMap = {
          ...state.chatContextBySession,
          [prevKey]: { items: state.chatContext, sentKeys: state.sentChatContextKeys },
        }
        const restored = nextMap[nextKey] ?? { items: [], sentKeys: [] }
        return {
          activeChatSessionId: sessionId,
          chatDraftFolder: null,
          chatContextBySession: nextMap,
          chatContext: restored.items,
          sentChatContextKeys: restored.sentKeys,
        }
      }),

    openChatSession: (sessionId) =>
      set((state) => {
        if (state.activeChatSessionId === sessionId && state.chatDraftFolder === null) {
          return { chatOpen: true, chatFocusRequests: state.chatFocusRequests + 1 }
        }
        const prevKey = state.activeChatSessionId ?? '__draft__'
        const nextMap = {
          ...state.chatContextBySession,
          [prevKey]: { items: state.chatContext, sentKeys: state.sentChatContextKeys },
        }
        const restored = nextMap[sessionId] ?? { items: [], sentKeys: [] }
        return {
          chatOpen: true,
          activeChatSessionId: sessionId,
          chatDraftFolder: null,
          chatContextBySession: nextMap,
          chatContext: restored.items,
          sentChatContextKeys: restored.sentKeys,
          chatFocusRequests: state.chatFocusRequests + 1,
        }
      }),

    promoteDraftChatContext: (sessionId) =>
      set((state) => {
        const { __draft__: _ignored, ...rest } = state.chatContextBySession
        return {
          activeChatSessionId: sessionId,
          chatDraftFolder: null,
          chatContextBySession: {
            ...rest,
            [sessionId]: { items: state.chatContext, sentKeys: state.sentChatContextKeys },
          },
        }
      }),

    dropChatSessionContext: (sessionId) =>
      set((state) => {
        const { [sessionId]: _removed, ...rest } = state.chatContextBySession
        if (state.activeChatSessionId !== sessionId) return { chatContextBySession: rest }
        const draft = rest.__draft__ ?? { items: [], sentKeys: [] }
        return {
          activeChatSessionId: null,
          chatContextBySession: rest,
          chatContext: draft.items,
          sentChatContextKeys: draft.sentKeys,
        }
      }),

    addChatContext: (incoming) =>
      set((state) => {
        const list = Array.isArray(incoming) ? incoming : [incoming]
        if (list.length === 0) return { chatOpen: true, chatFocusRequests: state.chatFocusRequests + 1 }
        const seen = new Set(state.chatContext.map(gitContextKey))
        const next = [...state.chatContext]
        for (const item of list) {
          const key = gitContextKey(item)
          if (seen.has(key)) continue
          seen.add(key)
          next.push(item)
        }
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          chatOpen: true,
          chatContext: next,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: next, sentKeys: state.sentChatContextKeys },
          },
          chatFocusRequests: state.chatFocusRequests + 1,
        }
      }),

    removeChatContext: (key) =>
      set((state) => {
        const nextItems = state.chatContext.filter((item) => gitContextKey(item) !== key)
        const nextSent = state.sentChatContextKeys.filter((sentKey) => sentKey !== key)
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          chatContext: nextItems,
          sentChatContextKeys: nextSent,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: nextItems, sentKeys: nextSent },
          },
        }
      }),

    clearChatContext: () =>
      set((state) => {
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          chatContext: [],
          sentChatContextKeys: [],
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: [], sentKeys: [] },
          },
        }
      }),

    clearUnsentChatContext: () =>
      set((state) => {
        const sent = new Set(state.sentChatContextKeys)
        const nextItems = state.chatContext.filter((item) => sent.has(gitContextKey(item)))
        if (nextItems.length === state.chatContext.length) return state
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          chatContext: nextItems,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: nextItems, sentKeys: state.sentChatContextKeys },
          },
        }
      }),

    setChatContext: (items) =>
      set((state) => {
        const valid = new Set(items.map(gitContextKey))
        const nextItems = [...items]
        const nextSent = state.sentChatContextKeys.filter((key) => valid.has(key))
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          chatContext: nextItems,
          sentChatContextKeys: nextSent,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: nextItems, sentKeys: nextSent },
          },
        }
      }),

    markChatContextSent: (keys) =>
      set((state) => {
        if (keys.length === 0) return state
        const seen = new Set(state.sentChatContextKeys)
        const next = [...state.sentChatContextKeys]
        for (const key of keys) {
          if (seen.has(key)) continue
          seen.add(key)
          next.push(key)
        }
        if (next.length === state.sentChatContextKeys.length) return state
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          sentChatContextKeys: next,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: state.chatContext, sentKeys: next },
          },
        }
      }),

    setSentChatContextKeys: (keys) =>
      set((state) => {
        const nextSent = [...new Set(keys)]
        const activeKey = state.activeChatSessionId ?? '__draft__'
        return {
          sentChatContextKeys: nextSent,
          chatContextBySession: {
            ...state.chatContextBySession,
            [activeKey]: { items: state.chatContext, sentKeys: nextSent },
          },
        }
      }),

    prefillChatDraft: (text) =>
      set((state) => ({
        chatOpen: true,
        chatDraftPrefill: { text, nonce: Date.now() + Math.random() },
        chatFocusRequests: state.chatFocusRequests + 1,
      })),

    startAgentChat: ({ text, context = [], autoSend = false, promptFeature }) =>
      set((state) => {
        const seen = new Set<string>()
        const nextContext: AgentGitContext[] = []
        for (const item of context) {
          const key = gitContextKey(item)
          if (seen.has(key)) continue
          seen.add(key)
          nextContext.push(item)
        }
        const nextMap = state.activeChatSessionId
          ? {
              ...state.chatContextBySession,
              [state.activeChatSessionId]: { items: state.chatContext, sentKeys: state.sentChatContextKeys },
            }
          : { ...state.chatContextBySession }
        nextMap.__draft__ = { items: nextContext, sentKeys: [] }
        return {
          chatOpen: true,
          activeChatSessionId: null,
          chatDraftFolder: null,
          chatContextBySession: nextMap,
          chatContext: nextContext,
          sentChatContextKeys: [],
          chatLaunchRequest: {
            text,
            context: nextContext,
            autoSend: Boolean(autoSend),
            ...(promptFeature ? { promptFeature } : {}),
            nonce: Date.now() + Math.random(),
          },
          chatFocusRequests: state.chatFocusRequests + 1,
        }
      }),

    startAgentChatInFolder: (folderPath) =>
      set((state) => {
        const nextMap = state.activeChatSessionId
          ? {
              ...state.chatContextBySession,
              [state.activeChatSessionId]: { items: state.chatContext, sentKeys: state.sentChatContextKeys },
            }
          : { ...state.chatContextBySession }
        nextMap.__draft__ = { items: [], sentKeys: [] }
        return {
          chatOpen: true,
          activeChatSessionId: null,
          chatDraftFolder: folderPath,
          chatDraftResetNonce: state.chatDraftResetNonce + 1,
          chatContextBySession: nextMap,
          chatContext: [],
          sentChatContextKeys: [],
          chatLaunchRequest: null,
          chatFocusRequests: state.chatFocusRequests + 1,
        }
      }),

    clearChatDraftFolder: () => set({ chatDraftFolder: null }),

    clearChatLaunchRequest: (nonce) =>
      set((state) => {
        if (!state.chatLaunchRequest) return state
        if (nonce !== undefined && state.chatLaunchRequest.nonce !== nonce) return state
        return { chatLaunchRequest: null }
      }),

    clearChatFocusRequest: (request) =>
      set((state) => {
        if (state.chatFocusRequests === 0) return state
        if (request !== undefined && state.chatFocusRequests !== request) return state
        return { chatFocusRequests: 0 }
      }),

    showCommit: (sha) => {
      const state = get()
      const clearFilter = state.graphResults !== null && !state.graphResults.some((commit) => commit.sha === sha)
      const nextRequest = state.revealRequest + 1
      set({
        view: null,
        selected: [sha],
        panelOpen: true,
        inspected: sha,
        revealRequest: nextRequest,
        ...(clearFilter ? { graphFilter: '', graphResults: null, graphFilterError: null, graphSearching: false } : {}),
      })
      ensureCommitLoaded(sha)
    },

    focusCommit: (sha) => {
      const state = get()
      set({
        selected: [sha],
        inspected: state.inspected !== null ? sha : state.inspected,
        revealRequest: state.revealRequest + 1,
      })
      ensureCommitLoaded(sha)
    },

    editFile: (path, draft) =>
      set((state) => {
        if (draft === null) {
          const { [path]: _removed, ...drafts } = state.drafts
          return { drafts }
        }
        return { drafts: { ...state.drafts, [path]: draft } }
      }),


    setGraphFilter: (text) => runGraphSearch(text, get().graphFilterRegex),

    setGraphFilterRegex: (regex) => runGraphSearch(get().graphFilter, regex),

    setLeftFilter: (text) => set({ leftFilter: text }),

    setRefVisibility: (next) => {
      saveRefVisibility(path, next)
      const commonDir = get().info?.commonDir
      if (commonDir) saveAutoMode(commonDir, next.auto)
      set({ refVisibility: next })
    },

    setPinnedRefs: (next) => {
      const list = [...next]
      const key = pinnedStorageKey(get().info)
      set({ pinnedRefs: list })
      if (pinStore) pinStore.setPinnedRefs(key, list)
      else void api.app?.setPinnedRefs?.(key, list)?.catch(() => undefined)
    },

    setCommitMessage: (message, amend = false) =>
      set({ commitMessage: message, amend, smartAmendSha: null, smartAmendPrefilledMessage: null }),

    editCommitMessage: (message) => set({ commitMessage: message }),

    applySmartAmend: (info, options) =>
      set((state) => {
        const patch = reconcileSmartAmend(state, info, {
          enabled: options.enabled,
          hasOperation: state.operation !== null,
        })
        return patch ?? state
      }),

    undoSmartAmend: () =>
      set((state) => {
        const currentHeadSha = state.status?.head && state.status.head.type !== 'unborn' ? state.status.head.sha : null
        return undoSmartAmendState(state, currentHeadSha)
      }),

    setManualAmend: (next, fallbackHeadMessage) =>
      set((state) => {
        const currentHeadSha = state.status?.head && state.status.head.type !== 'unborn' ? state.status.head.sha : null
        return manualToggleAmendState(state, next, fallbackHeadMessage, currentHeadSha)
      }),

    suppressSmartAmendFor: (sha) => set({ smartAmendSuppressedSha: sha }),

    pushUndo: (entry) =>
      set((state) => ({
        undoStack: [...state.undoStack.slice(-49), { ...entry, id: nextUndoId++ }],
        // A new action invalidates the redo history.
        redoStack: [],
      })),

    popUndo: () => {
      const entry = get().undoStack.at(-1)
      if (entry) set((state) => ({ undoStack: state.undoStack.slice(0, -1) }))
      return entry
    },

    putBackUndo: (entry) => set((state) => ({ undoStack: [...state.undoStack, entry] })),

    pushRedo: (entry) => set((state) => ({ redoStack: [...state.redoStack, entry] })),

    popRedo: () => {
      const entry = get().redoStack.at(-1)
      if (entry) set((state) => ({ redoStack: state.redoStack.slice(0, -1) }))
      return entry
    },

    clearHistory: () => set({ undoStack: [], redoStack: [] }),

    setPullRequestBaseBranch: (baseBranch) => {
      const next = baseBranch?.trim() || null
      if (get().prBaseBranch === next) return
      set({ prBaseBranch: next })
      if (get().loaded) scheduleConflictChecks(true)
    },

    dismissOverlaps: () => {
      const ov = get().overlaps
      if (!ov) return
      const key = ov.overlaps.map((o) => `${o.refOrPath}:${o.files.map((f) => f.path).join(',')}`).join('\0')
      set({ dismissedOverlapKey: key })
    },

    refreshConflictChecks: () => scheduleConflictChecks(true),
  }))

  function ensureCommitLoaded(sha: Sha): void {
    const token = ++revealToken
    const state = store.getState()
    if (state.commits.some((commit) => commit.sha === sha) || state.commitsExhausted) return
    void (async () => {
      let step = settings().graph.pageSize
      const maxAutoLoad = Math.max(10_000, step * 20)
      while (token === revealToken) {
        const current = store.getState()
        if (current.selected[0] !== sha || current.commitsExhausted) return
        if (current.commits.some((commit) => commit.sha === sha)) return
        if (current.commits.length >= maxAutoLoad) return
        const targetCount = Math.min(maxAutoLoad, current.commits.length + step)
        const beforeRefresh = refreshToken
        store.setState({ loadingCommits: true })
        try {
          const autoRevisions = current.refVisibility.auto ? computeAutoRevisions(current) : undefined
          const next = await loadCommits(targetCount, current.refs, current.stashes, current.refVisibility, autoRevisions)
          if (token !== revealToken || beforeRefresh !== refreshToken) return
          const grew = next.commits.length > current.commits.length
          store.setState({ commits: next.commits, commitsExhausted: next.commitsExhausted })
          if (!grew || next.commits.some((commit) => commit.sha === sha) || next.commitsExhausted) return
        } catch (error) {
          if (token === revealToken) store.setState({ loadError: errorMessage(error) })
          return
        } finally {
          if (token === revealToken) store.setState({ loadingCommits: false })
        }
        step *= 2
      }
    })()
  }

  async function runGraphSearch(text: string, regex: boolean): Promise<void> {
    const token = ++searchToken
    const trimmed = text.trim()
    if (!trimmed) {
      store.setState({ graphFilter: text, graphFilterRegex: regex, graphResults: null, graphFilterError: null, graphSearching: false })
      return
    }
    const compiled = compileCommitSearch(trimmed, { regex })
    if (compiled.error) {
      store.setState({ graphFilter: text, graphFilterRegex: regex, graphResults: [], graphFilterError: compiled.error, graphSearching: false })
      return
    }
    const state = store.getState()
    const localMatches = state.commits.filter(compiled.matches)
    if (state.commitsExhausted) {
      store.setState({
        graphFilter: text,
        graphFilterRegex: regex,
        graphFilterError: null,
        graphResults: localMatches,
        graphSearching: false,
      })
      return
    }
    store.setState({
      graphFilter: text,
      graphFilterRegex: regex,
      graphFilterError: null,
      graphResults: localMatches,
      graphSearching: true,
    })
    try {
      const autoRevisions = state.refVisibility.auto ? computeAutoRevisions(state) : undefined
      const refs = graphRevisions(state.refVisibility, state.refs, state.stashes, autoRevisions)
      const results = await api.git.searchCommits(path, { query: trimmed, regex, refs, limit: 500 })
      const current = store.getState()
      if (token === searchToken && current.graphFilter.trim() === trimmed && current.graphFilterRegex === regex) {
        const currentLocal = current.commits.filter(compiled.matches)
        if (current.commitsExhausted) {
          store.setState({ graphResults: currentLocal, graphFilterError: null, graphSearching: false })
        } else {
          const seen = new Set(currentLocal.map((commit) => commit.sha))
          const merged = [...currentLocal]
          for (const commit of results) {
            if (seen.has(commit.sha)) continue
            seen.add(commit.sha)
            merged.push(commit)
          }
          store.setState({ graphResults: merged, graphFilterError: null, graphSearching: false })
        }
      }
    } catch (error) {
      const current = store.getState()
      if (token === searchToken && current.graphFilter.trim() === trimmed && current.graphFilterRegex === regex) {
        store.setState({ graphResults: [], graphFilterError: errorMessage(error), graphSearching: false })
      }
    }
  }

  function scheduleConflictChecks(includeTarget: boolean) {
    const state = store.getState()
    const currentSettings = settings()
    const repoKey = normalizeConflictRepoKey(state.info?.commonDir ?? path)
    const repoConfig = conflictPreventionFor(currentSettings, repoKey)
    const wantTarget = currentSettings.predictTargetConflicts && repoConfig.enabled
    const wantOverlaps = currentSettings.previewFeatures.overlappingLinesWarning

    if (state.operation !== null) {
      ++targetConflictToken
      ++overlapToken
      if (state.targetConflicts !== null || state.overlaps !== null) {
        store.setState({ targetConflicts: null, overlaps: null })
      }
      return
    }

    const clearPatch: Partial<RepoState> = {}
    if (!wantTarget) {
      ++targetConflictToken
      if (state.targetConflicts !== null) clearPatch.targetConflicts = null
    }
    if (!wantOverlaps) {
      ++overlapToken
      if (state.overlaps !== null) clearPatch.overlaps = null
    }
    if (Object.keys(clearPatch).length > 0) store.setState(clearPatch)

    const runTarget = includeTarget && wantTarget
    const runOverlaps = wantOverlaps
    if (!runTarget && !runOverlaps) return

    if (runTarget) {
      const token = ++targetConflictToken
      const targetOptions = {
        baseBranchPatterns: repoConfig.baseBranches,
        ...(state.prBaseBranch ? { prBaseBranch: state.prBaseBranch } : {}),
      }
      void (async () => {
        try {
          const targetConflicts = await api.git.checkTargetConflicts(path, targetOptions).catch(() => null)
          if (token !== targetConflictToken) return
          if (store.getState().operation !== null) return
          const current = settings()
          const latestRepoConfig = conflictPreventionFor(current, repoKey)
          store.setState({
            targetConflicts: current.predictTargetConflicts && latestRepoConfig.enabled ? targetConflicts : null,
          })
        } catch {
          // Background prediction never surfaces as a load error.
        }
      })()
    }

    if (runOverlaps) {
      const token = ++overlapToken
      void (async () => {
        try {
          const overlaps = await api.git.detectOverlaps(path).catch(() => null)
          if (token !== overlapToken) return
          if (store.getState().operation !== null) return
          const current = settings()
          store.setState({
            overlaps: current.previewFeatures.overlappingLinesWarning ? overlaps : null,
          })
        } catch {
          // Background prediction never surfaces as a load error.
        }
      })()
    }
  }

  return store
}

/** The store of the repository being displayed; provided by the tab's view. */
export const RepoContext = createContext<StoreApi<RepoState> | null>(null)

/** Read the current repository's state. Re-renders only when the selected value changes. */
export function useRepo<T>(selector: (state: RepoState) => T): T {
  const store = useContext(RepoContext)
  if (!store) throw new Error('useRepo must be used inside a repository view')
  return useStore(store, selector)
}

export const useRepoStore = (): StoreApi<RepoState> => {
  const store = useContext(RepoContext)
  if (!store) throw new Error('useRepoStore must be used inside a repository view')
  return store
}

/** Files with unstaged or untracked changes. */
export function unstagedFiles(status: WorkingTreeStatus | null): FileChange[] {
  return (status?.files ?? []).filter((file) => file.unstaged || file.untracked)
}

/** Files with staged changes. */
export function stagedFiles(status: WorkingTreeStatus | null): FileChange[] {
  return (status?.files ?? []).filter((file) => file.staged)
}

/**
 * Returns git's prepared merge summary when entering a new in-progress merge
 * with an empty commit message, or null when the message should stay unchanged.
 */
export function mergeMessagePrefill(
  previous: InProgressOperation | null,
  next: InProgressOperation | null,
  currentMessage: string,
): string | null {
  if (next?.type !== 'merge') return null
  if (
    previous?.type === 'merge' &&
    previous.origHead === next.origHead &&
    previous.heads.length === next.heads.length &&
    previous.heads.every((head, index) => head === next.heads[index])
  ) {
    return null
  }
  if (currentMessage.trim().length > 0) return null
  const summary = next.message?.trim()
  return summary ? summary : null
}

/**
 * The branch a stopped rebase belongs to. HEAD is detached then, but that
 * branch is still the one to show as checked out.
 */
export function rebasingBranch(state: RepoState): string | undefined {
  const operation = state.operation
  return operation?.type === 'rebase' ? operation.branch : undefined
}

/** Conflicted files, whether or not a merge operation is in progress. */
export function conflictedFiles(status: WorkingTreeStatus | null): FileChange[] {
  return (status?.files ?? []).filter((file) => file.conflicted)
}

function headSha(head: Head): Sha | null {
  return head.type === 'unborn' ? null : head.sha
}

/** Whether `HEAD` moved between two status snapshots (e.g., an external commit, amend, reset, or checkout). */
export function hasHeadChanged(previous: WorkingTreeStatus | null, next: WorkingTreeStatus | null): boolean {
  if (!previous || !next) return false
  return headSha(previous.head) !== headSha(next.head)
}

/** Whether an open view is a working-tree diff that no longer has matching changes in `status`. */
export function isWorkingTreeDiffStale(view: CenterView | null, status: WorkingTreeStatus | null): boolean {
  if (view?.kind !== 'diff' || !status) return false
  const { kind } = view.target
  const files = status.files
  if (kind === 'staged') {
    return view.path ? !files.some((file) => file.path === view.path && file.staged) : !files.some((file) => file.staged)
  }
  if (kind === 'unstaged') {
    return view.path
      ? !files.some((file) => file.path === view.path && (file.unstaged || file.untracked))
      : !files.some((file) => file.unstaged || file.untracked)
  }
  if (kind === 'worktree') {
    return view.path ? !files.some((file) => file.path === view.path) : files.length === 0
  }
  return false
}

/**
 * Choose the next center view when a working-tree diff becomes stale after a status refresh.
 * When `HEAD` moved (commit, checkout, reset), or when the diff is not a single-file staged/unstaged
 * view, it closes back to the graph. Otherwise it advances to the next remaining file in the same
 * list (or the previous one if the removed file was last), closing when no matching file remains.
 */
export function nextWorkingTreeDiffView(
  view: CenterView | null,
  previous: WorkingTreeStatus | null,
  next: WorkingTreeStatus | null,
  order?: WorkingTreeDiffOrder,
): CenterView | null {
  if (view?.kind !== 'diff' || !next) return view
  if (!isWorkingTreeDiffStale(view, next)) return view
  if (hasHeadChanged(previous, next)) return null

  const { kind } = view.target
  if (!view.path || (kind !== 'unstaged' && kind !== 'staged')) return null

  const nextList = kind === 'staged' ? stagedFiles(next) : unstagedFiles(next)
  if (nextList.length === 0) return null

  const remainingByPath = new Map(nextList.map((file) => [file.path, file]))
  const visibleOrder = order?.[kind] ?? null
  const previousOrder =
    visibleOrder !== null && visibleOrder.includes(view.path)
      ? visibleOrder
      : (kind === 'staged' ? stagedFiles(previous) : unstagedFiles(previous))
          .map((file) => file.path)
          .sort((a, b) => comparePaths(a, b, false))

  const index = previousOrder.indexOf(view.path)
  if (index < 0) return null

  for (let i = index + 1; i < previousOrder.length; i++) {
    const candidate = remainingByPath.get(previousOrder[i])
    if (candidate) {
      return { kind: 'diff', target: { kind }, path: candidate.path, oldPath: kind === 'staged' ? candidate.originalPath : undefined }
    }
  }
  for (let i = index - 1; i >= 0; i--) {
    const candidate = remainingByPath.get(previousOrder[i])
    if (candidate) {
      return { kind: 'diff', target: { kind }, path: candidate.path, oldPath: kind === 'staged' ? candidate.originalPath : undefined }
    }
  }
  return null
}

/** Whether a terminal tab belongs to `repoPath` (including subdirectories, while excluding foreign worktrees). */
export function isWorktreeTerminal(
  tab: Pick<TerminalTab, 'cwd' | 'agent'>,
  repoPath: string,
  worktrees?: readonly Pick<Worktree, 'path'>[],
): boolean {
  if (tab.cwd === undefined) return true
  if (!isSameOrSubpath(tab.cwd, repoPath)) return false
  if (tab.agent && worktrees) {
    for (const worktree of worktrees) {
      if (samePath(worktree.path, repoPath)) continue
      if (isSameOrSubpath(worktree.path, repoPath) && isSameOrSubpath(tab.cwd, worktree.path)) return false
    }
  }
  return true
}

/** Terminal tabs attached to the store's own worktree (excluding foreign-worktree sessions hosted in the background). */
export function worktreeTerminals(state: Pick<RepoState, 'path' | 'terminals'> & Partial<Pick<RepoState, 'worktrees'>>): TerminalTab[] {
  return state.terminals.filter((tab) => isWorktreeTerminal(tab, state.path, state.worktrees))
}

/** The active terminal tab id among terminals attached to this worktree, or the first local terminal if `activeTerminal` is missing or foreign. */
export function activeWorktreeTerminal(
  state: Pick<RepoState, 'path' | 'terminals' | 'activeTerminal'> & Partial<Pick<RepoState, 'worktrees'>>,
): string | null {
  const local = worktreeTerminals(state)
  if (local.length === 0) return null
  if (state.activeTerminal && local.some((tab) => tab.id === state.activeTerminal)) return state.activeTerminal
  return local[0].id
}
