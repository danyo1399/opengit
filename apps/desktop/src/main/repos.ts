import { promises as fs, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { clone, init, isLfsRepo, listWorktrees, openRepo, type Repo } from '@opengit/core/git'
import type { GitProgress } from '@opengit/core'
import type { RepoChangeReason, RepoInfo } from '../shared/types'

/** The changes from the most consequential down. */
const PRIORITY: readonly RepoChangeReason[] = ['operation', 'head', 'refs', 'index', 'worktree']

/** The change to report for a burst of them: the most consequential, so that nothing lighter hides it. */
export function reasonFor(reasons: ReadonlySet<RepoChangeReason>): RepoChangeReason {
  return PRIORITY.find((candidate) => reasons.has(candidate)) ?? 'worktree'
}

interface Watcher {
  handles: FSWatcher[]
  timer: NodeJS.Timeout | null
  reasons: Set<RepoChangeReason>
}

/** Reason for a change inside a repository, inferred from the file that changed. */
export function classifyChange(relativePath: string): RepoChangeReason {
  const file = relativePath.split(/[\\/]/).join('/')
  const base = file.slice(file.lastIndexOf('/') + 1)
  if (
    /(^|\/)(MERGE_HEAD|MERGE_MSG|REBASE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|AUTO_MERGE)$/.test(file) ||
    file.includes('rebase-merge') ||
    file.includes('rebase-apply') ||
    /(^|\/)sequencer\//.test(file)
  ) {
    return 'operation'
  }
  if (base === 'index' || base === 'index.lock') return 'index'
  if (base === 'HEAD' || file.endsWith('/logs/HEAD')) return 'head'
  if (/(^|\/)refs\/|packed-refs|(^|\/)logs\//.test(file)) return 'refs'
  return 'worktree'
}

/**
 * Owns the open repositories: their git handles and their file watchers.
 */
export class RepoManager {
  private repos = new Map<string, Repo>()
  private watchers = new Map<string, Watcher>()
  private readonly debounceMs: number

  constructor(
    private onChange: (repoPath: string, reason: RepoChangeReason) => void,
    options: { debounceMs?: number } = {},
  ) {
    this.debounceMs = options.debounceMs ?? 200
  }

  /** Canonical repository path for `dir`, or null when it is not in a repository. */
  async resolve(dir: string): Promise<string | null> {
    const repo = await openRepo(dir)
    return repo ? repo.rootDir : null
  }

  /** The git handle for a repository, opening it on first use. */
  async get(repoPath: string): Promise<Repo> {
    const key = path.normalize(repoPath)
    let repo = this.repos.get(key)
    if (!repo) {
      repo = (await openRepo(repoPath)) ?? undefined
      if (!repo) throw new Error(`Not a git repository: ${repoPath}`)
      this.repos.set(key, repo)
    }
    return repo
  }

  /** Forget a repository, e.g. after it was moved or deleted on disk. */
  evict(repoPath: string): void {
    this.repos.delete(path.normalize(repoPath))
  }

  /** Describe the repository at or above `dir`. */
  async inspect(dir: string): Promise<RepoInfo | null> {
    const repo = await openRepo(dir)
    if (!repo) return null
    const [usesLfs, worktrees] = await Promise.all([isLfsRepo(repo), listWorktrees(repo)])
    const isShallow = await fs
      .access(path.join(repo.commonDir, 'shallow'))
      .then(() => true)
      .catch(() => false)
    const main = worktrees.find((worktree) => worktree.isMain)
    return {
      path: repo.rootDir,
      name: path.basename(repo.rootDir),
      gitDir: repo.gitDir,
      commonDir: repo.commonDir,
      isBare: repo.isBare,
      isLinkedWorktree: repo.isLinkedWorktree,
      mainWorktreePath: repo.isLinkedWorktree && main ? main.path : undefined,
      isShallow,
      usesLfs,
    }
  }

  async init(dir: string, options: { initialBranch?: string } = {}): Promise<RepoInfo> {
    await init(dir, options)
    return (await this.inspect(dir))!
  }

  async clone(
    url: string,
    dir: string,
    options: { branch?: string; recursive?: boolean } = {},
    onProgress?: (progress: GitProgress) => void,
  ): Promise<RepoInfo> {
    await clone(url, dir, { ...options, onProgress })
    return (await this.inspect(dir))!
  }

  /** Watch the repository and report changes until `unwatch`. */
  async watch(repoPath: string): Promise<void> {
    const key = path.normalize(repoPath)
    if (this.watchers.has(key)) return
    const repo = await this.get(key)
    const watcher: Watcher = { handles: [], timer: null, reasons: new Set() }
    this.watchers.set(key, watcher)

    const schedule = (relative: string): void => {
      watcher.reasons.add(classifyChange(relative))
      if (watcher.timer) clearTimeout(watcher.timer)
      watcher.timer = setTimeout(() => {
        watcher.timer = null
        // Report the most consequential change seen in this burst.
        const reason = reasonFor(watcher.reasons)
        watcher.reasons.clear()
        this.onChange(key, reason)
      }, this.debounceMs)
    }

    // A linked worktree keeps its HEAD and index in a private git directory,
    // while the refs live in the shared one: both must be watched.
    const targets = [repo.gitDir]
    if (repo.commonDir !== repo.gitDir) targets.push(repo.commonDir)
    if (!repo.isBare) targets.push(repo.rootDir)

    for (const target of targets) {
      try {
        const handle = await new Promise<FSWatcher>((resolve, reject) => {
          const watcher = watch(target, { recursive: true }, (_eventType, filename) => {
            const name = filename ?? ''
            schedule(path.isAbsolute(name) ? path.relative(target, name) : name)
          })
          watcher.once('error', reject)
          watcher.on('error', () => undefined)
          resolve(watcher)
        })
        // The repository may be deleted while open; the renderer unwatched it.
        watcher.handles.push(handle)
      } catch {
        /* Watching is best effort: focusing the window also refreshes. */
      }
    }
  }

  unwatch(repoPath: string): void {
    const key = path.normalize(repoPath)
    const watcher = this.watchers.get(key)
    if (!watcher) return
    if (watcher.timer) clearTimeout(watcher.timer)
    for (const handle of watcher.handles) handle.close()
    this.watchers.delete(key)
  }

  isWatched(repoPath: string): boolean {
    return this.watchers.has(path.normalize(repoPath))
  }

  close(): void {
    for (const key of [...this.watchers.keys()]) this.unwatch(key)
  }
}
