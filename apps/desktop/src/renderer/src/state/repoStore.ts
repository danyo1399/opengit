/**
 * Per-repository UI state: everything the repository's screens show, plus the
 * basic actions for loading it. Git operations live in `state/actions/*` and
 * take this store as their first argument.
 */
import { createContext, useContext } from 'react'
import { createStore, useStore, type StoreApi } from 'zustand'
import type {
  Branch,
  Commit,
  FileChange,
  GitflowConfig,
  InProgressOperation,
  RebaseStep,
  Ref,
  Remote,
  Sha,
  Stash,
  Submodule,
  Tag,
  TextEncoding,
  WorkingTreeStatus,
  Worktree,
} from '@opengit/core'
import type { AppSettings, RepoChangeReason, RepoInfo } from '@shared/types'
import type { AgentHooks, AgentStatus } from '@shared/agentStatus'
import { api, errorMessage } from '@renderer/api/client'
import { graphRevisions, loadRefVisibility, pruneRefVisibility, saveRefVisibility, type RefVisibility } from '@renderer/state/refVisibility'

/** What the centre of the repository view is showing: the graph, or one view over it. */
export type CenterView =
  | { kind: 'graph' }
  | { kind: 'diff'; target: DiffTarget; path?: string; title?: string }
  | { kind: 'file'; path: string; rev?: string; line?: number; editing?: boolean }
  | { kind: 'blame'; path: string; rev?: string }
  | { kind: 'history'; path: string }
  | { kind: 'merge'; path?: string }
  | { kind: 'rebase'; onto: string; steps: RebaseStep[] }
  | { kind: 'search'; text: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean }
  /** An issue of the repository's service by its number; or of a service that tracks work apart from repositories, by its own name for it. */
  | { kind: 'issue'; number: number; key?: string; tracker?: 'jira' | 'trello' }
  /** A pull request of the repository on GitHub, by its number. */
  | { kind: 'pullRequest'; number: number }
  /** The built-in agent's chat for this checkout. */
  | { kind: 'agentChat' }

/** A set of changes to show as a diff. */
export type DiffTarget =
  | { kind: 'unstaged' }
  | { kind: 'staged' }
  | { kind: 'worktree' }
  | { kind: 'commit'; sha: string; parent?: number }
  | { kind: 'range'; from: string; to: string; title: string }
  /** The working tree compared with a commit: every change since it, committed or not. */
  | { kind: 'againstWorktree'; sha: string }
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
  /** The folder the shell started in, when it is not the repository's own: an agent's worktree. */
  cwd?: string
  /** A coding agent the shell was started for, if any. */
  agent?: {
    name: string
    task: string
    /** The agent can tell what it is doing: by hooks of this kind, given these settings to make it. */
    live?: { hooks: AgentHooks; settings: string }
    /** What it last told of what it is doing. */
    status?: AgentStatus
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

  /** Newest first; grows as the user scrolls or asks for more. */
  commits: Commit[]
  commitsExhausted: boolean
  loadingCommits: boolean
  /** Text filter applied to the graph; empty shows the normal history. */
  graphFilter: string
  /** Result of the graph filter, replacing `commits` when set. */
  graphResults: Commit[] | null
  /** The refs hidden from the graph, and the ones soloed in it. */
  refVisibility: RefVisibility
  /** Gitflow's configuration, while it is initialised in the repository. */
  gitflow: GitflowConfig | null

  /** Selected commits; the first one is the primary selection. */
  selected: Sha[]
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
  /** The commit the right panel shows, or null for the working tree's changes and the commit box. */
  inspected: Sha | null
  leftFilter: string
  commitMessage: string
  amend: boolean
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
  /** Open the right panel on a commit, or on the working tree's changes with null. */
  inspect: (sha: Sha | null) => void
  /** Close the right panel, and clear the selection it was showing. */
  closePanel: () => void
  /** Go to a commit: the graph, with the commit selected and shown in the right panel. */
  showCommit: (sha: Sha) => void
  /** Set a file's unsaved edits, or clear them with null. */
  editFile: (path: string, draft: FileDraft | null) => void
  setGraphFilter: (text: string) => void
  setLeftFilter: (text: string) => void
  /** Keep what the graph hides or solos for the repository. The caller refreshes for the graph to follow. */
  setRefVisibility: (next: RefVisibility) => void
  setCommitMessage: (message: string, amend?: boolean) => void
  pushUndo: (entry: Omit<UndoEntry, 'id'>) => void
/** Take the most recent entry off, which is the last: undo goes back through the actions in reverse order. */
  popUndo: () => UndoEntry | undefined
  /** Put the most recent entry back, when its undo failed. */
  putBackUndo: (entry: UndoEntry) => void
  pushRedo: (entry: UndoEntry) => void
  popRedo: () => UndoEntry | undefined
  clearHistory: () => void
}

let nextUndoId = 1

/** Whether a change warrants reloading refs and history, not just the status. */
function isHeavy(reason: RepoChangeReason): boolean {
  return reason !== 'worktree' && reason !== 'index'
}

export function createRepoStore(path: string, settings: () => AppSettings): StoreApi<RepoState> {
  // Only the latest refresh may write state: file watchers fire in bursts.
  let refreshToken = 0

  const loadRefs = async () => {
    const [refs, branches, tags, remotes, stashes, worktrees, submodules, gitflow] = await Promise.all([
      api.git.refs(path),
      api.git.branches(path),
      api.git.tags(path),
      api.git.remotes(path),
      api.git.stashes(path),
      api.git.worktrees(path),
      api.git.submodules(path),
      api.git.gitflowConfig(path),
    ])
    return { refs, branches, tags, remotes, stashes, worktrees, submodules, gitflow }
  }

  // Stash entries are commits too, so they are listed and drawn in the graph. What is walked follows
  // what is hidden or soloed: the refs are needed to know whether a rule still matches anything.
  const loadCommits = async (count: number, refs: readonly Ref[], stashes: readonly Stash[], visibility: RefVisibility) => {
    const limit = Math.max(count, settings().graph.pageSize)
    const commits = await api.git.log(path, { limit, refs: graphRevisions(visibility, refs, stashes) })
    return { commits, commitsExhausted: commits.length < limit }
  }

  /** Drops selected commits that are no longer in the loaded history. */
  const pruneSelection = (commits: readonly Commit[], selected: readonly Sha[]) =>
    selected.filter((sha) => commits.some((commit) => commit.sha === sha))

  const store = createStore<RepoState>()((set, get) => ({
    path,
    info: null,
    loaded: false,
    loadError: null,
    terminals: [],
    activeTerminal: null,
    terminalOpen: false,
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
    commits: [],
    commitsExhausted: false,
    loadingCommits: false,
    graphFilter: '',
    graphResults: null,
    refVisibility: loadRefVisibility(path),
    gitflow: null,
    selected: [],
    view: null,
    panelOpen: false,
    inspected: null,
    leftFilter: '',
    commitMessage: '',
    amend: false,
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
      const heavy = isHeavy(reason)
      const first = !get().loaded
      try {
        const [info, status, operation] = await Promise.all([
          first ? api.repo.inspect(path) : Promise.resolve(get().info),
          api.git.status(path),
          api.git.operation(path),
        ])
        if (token !== refreshToken) return
        set({ info, status, operation })

        if (heavy || first) {
          const refs = await loadRefs()
          if (token !== refreshToken) return
          set(refs)
          // A rule for a ref that is gone, such as a branch deleted in a terminal, is dropped with the ref.
          const visibility = pruneRefVisibility(get().refVisibility, refs.refs, refs.stashes)
          if (visibility !== get().refVisibility) get().setRefVisibility(visibility)
          const commits = await loadCommits(get().commits.length, refs.refs, refs.stashes, visibility)
          if (token !== refreshToken) return
          set({
            commits: commits.commits,
            commitsExhausted: commits.commitsExhausted,
            selected: pruneSelection(commits.commits, get().selected),
          })
        }
        // Only now is there something to show: this avoids flashing an empty history.
        set({ loaded: true, loadError: null })
      } catch (error) {
        if (token !== refreshToken) return
        set({ loadError: errorMessage(error), loaded: true })
      }
    },

    loadMoreCommits: async () => {
      const { commits, commitsExhausted, loadingCommits } = get()
      if (commitsExhausted || loadingCommits) return
      set({ loadingCommits: true })
      try {
        const next = await loadCommits(commits.length + settings().graph.pageSize, get().refs, get().stashes, get().refVisibility)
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

    // The working tree's changes are not a commit, so showing them leaves no commit selected.
    inspect: (sha) =>
      set((state) => ({ panelOpen: true, inspected: sha, selected: sha === null ? [] : state.selected[0] !== sha ? [sha] : state.selected })),

    closePanel: () => set({ panelOpen: false, inspected: null, selected: [] }),

    showCommit: (sha) => set({ view: null, selected: [sha], panelOpen: true, inspected: sha }),

    editFile: (path, draft) =>
      set((state) => {
        if (draft === null) {
          const { [path]: _removed, ...drafts } = state.drafts
          return { drafts }
        }
        return { drafts: { ...state.drafts, [path]: draft } }
      }),


    setGraphFilter: async (text) => {
      const trimmed = text.trim()
      set({ graphFilter: text, graphResults: trimmed ? [] : null })
      if (!trimmed) return
      try {
        const results = await api.git.searchCommits(path, { text: trimmed, limit: 500 })
        if (get().graphFilter.trim() === trimmed) set({ graphResults: results })
      } catch (error) {
        set({ graphFilter: '', graphResults: null, loadError: errorMessage(error) })
      }
    },

    setLeftFilter: (text) => set({ leftFilter: text }),

    setRefVisibility: (next) => {
      saveRefVisibility(path, next)
      set({ refVisibility: next })
    },

    setCommitMessage: (message, amend = false) => set({ commitMessage: message, amend }),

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
  }))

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
