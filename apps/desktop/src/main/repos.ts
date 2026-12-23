import { promises as fs, watch, type FSWatcher } from 'node:fs'
import path from 'node:path'
import { clone, init, isLfsRepo, listRemotes, listWorktrees, openRepo, type Repo } from '@opengit/core/git'
import type { GitProgress } from '@opengit/core'
import { repoPage } from '../shared/remotePages'
import type { RepoChangeReason, RepoInfo } from '../shared/types'
import { recordActivityError } from './activity'
import { pooled } from './concurrency'
import { logger } from './log'

const log = logger('repos')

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
export function classifyChange(relativePath: string, options?: { inGitDir?: boolean }): RepoChangeReason {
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
  if (
    /(^|\/)refs\/|packed-refs|(^|\/)logs\//.test(file) ||
    file === 'config' ||
    file === 'config.worktree' ||
    /(^|\/)\.git\/(config|config\.worktree)$/.test(file) ||
    /(^|\/)worktrees\/[^/]+\/(config\.worktree|gitdir|locked|commondir)$/.test(file) ||
    /(^|\/)\.git\/worktrees(\/[^/]+)?$/.test(file) ||
    (options?.inGitDir === true && /^worktrees(\/[^/]+)?$/.test(file))
  ) {
    return 'refs'
  }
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
    private onChange: (repoPath: string, reason: RepoChangeReason, commonDir?: string) => void,
    options: { debounceMs?: number } = {},
  ) {
    this.debounceMs = options.debounceMs ?? 200
  }

  /** Canonical repository path for `dir`, or null when it is not in a repository. */
  async resolve(dir: string): Promise<string | null> {
    const repo = await openRepo(dir)
    return repo ? repo.rootDir : null
  }

  /** Resolve the canonical Git common directory for each path, reusing open handles when available. */
  async commonDirs(dirs: readonly string[]): Promise<Record<string, string | null>> {
    const unique = [...new Set(dirs.filter(Boolean))]
    const result: Record<string, string | null> = {}
    await pooled(unique, 6, async (dir) => {
      const key = path.normalize(dir)
      const cached = this.repos.get(key)
      if (cached) {
        result[dir] = cached.commonDir
        return
      }
      try {
        const repo = await openRepo(dir)
        result[dir] = repo ? repo.commonDir : null
      } catch {
        result[dir] = null
      }
    })
    return result
  }

  /** The git handle for a repository, opening it on first use. */
  async get(repoPath: string): Promise<Repo> {
    const key = path.normalize(repoPath)
    let repo = this.repos.get(key)
    if (!repo) {
      repo = (await openRepo(repoPath)) ?? undefined
      if (!repo) {
        log.warn('not a git repository', { repoPath })
        throw new Error(`Not a git repository: ${repoPath}`)
      }
      log.debug('opened repository', { repoPath: key, gitDir: repo.gitDir, commonDir: repo.commonDir, bare: repo.isBare, linkedWorktree: repo.isLinkedWorktree })
      this.repos.set(key, repo)
    }
    return repo
  }

  /** Cached canonical Git common directory for an already-opened repository handle, or null. */
  cachedCommonDir(repoPath: string): string | null {
    return this.repos.get(path.normalize(repoPath))?.commonDir ?? null
  }

  /** Forget a repository, e.g. after it was moved or deleted on disk. */
  evict(repoPath: string): void {
    log.debug('forgot repository', { repoPath })
    this.repos.delete(path.normalize(repoPath))
  }

  /**
   * Resolve the main checkout path (and original branch/worktree name when available)
   * for a linked worktree path, including when the worktree folder was already removed
   * if it had previously been opened in this session.
   */
  async resolveMainCheckout(cwd: string): Promise<{ mainCwd: string; branch?: string; worktreeName?: string } | null> {
    const normalized = path.normalize(cwd)
    const findMainFromRepo = async (repo: Repo): Promise<{ mainCwd: string; branch?: string; worktreeName?: string } | null> => {
      const worktrees = await listWorktrees(repo).catch(() => [])
      const main = worktrees.find((worktree) => worktree.isMain && !worktree.isBare)
      if (!main) return null
      if (path.normalize(main.path) === normalized) return null
      const matching = worktrees.find((worktree) => path.normalize(worktree.path) === normalized)
      return {
        mainCwd: main.path,
        ...(matching?.branch ? { branch: matching.branch } : {}),
        worktreeName: matching?.name ?? (path.basename(normalized) || undefined),
      }
    }

    const live = await openRepo(cwd).catch(() => null)
    if (live?.isLinkedWorktree) {
      const resolved = await findMainFromRepo(live)
      if (resolved) return resolved
    }

    const cached = this.repos.get(normalized)
    if (cached?.isLinkedWorktree && cached.commonDir) {
      const mainRepo = await openRepo(path.dirname(cached.commonDir)).catch(() => null)
      if (mainRepo) {
        const resolved = await findMainFromRepo(mainRepo)
        if (resolved) return resolved
      }
    }

    return null
  }

  /** Describe the repository at or above `dir`. */
  async inspect(dir: string): Promise<RepoInfo | null> {
    const repo = await openRepo(dir)
    if (!repo) return null
    const [usesLfs, worktrees, remotes] = await Promise.all([
      isLfsRepo(repo),
      listWorktrees(repo),
      listRemotes(repo).catch(() => []),
    ])
    const isShallow = await fs
      .access(path.join(repo.commonDir, 'shallow'))
      .then(() => true)
      .catch(() => false)
    const main = worktrees.find((worktree) => worktree.isMain)
    const mainWorktreePath = repo.isLinkedWorktree && main && !main.isBare ? main.path : undefined
    const repoBase = repo.isLinkedWorktree && main ? path.basename(main.path) : path.basename(repo.rootDir)
    const name = repo.isLinkedWorktree && main?.isBare && repoBase.endsWith('.git') ? repoBase.slice(0, -4) || repoBase : repoBase
    const defaultRemote = remotes.find((remote) => remote.isDefault) ?? remotes[0]
    const webUrl = defaultRemote ? (repoPage(defaultRemote.fetchUrl ?? '') ?? repoPage(defaultRemote.pushUrl ?? '')) : null
    return {
      path: repo.rootDir,
      name,
      gitDir: repo.gitDir,
      commonDir: repo.commonDir,
      isBare: repo.isBare,
      isLinkedWorktree: repo.isLinkedWorktree,
      mainWorktreePath,
      isShallow,
      usesLfs,
      webUrl,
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

    const schedule = (relative: string, inGitDir: boolean): void => {
      watcher.reasons.add(classifyChange(relative, { inGitDir }))
      if (watcher.timer) clearTimeout(watcher.timer)
      watcher.timer = setTimeout(() => {
        watcher.timer = null
        // Report the most consequential change seen in this burst.
        const reason = reasonFor(watcher.reasons)
        log.debug('repository changed on disk', { repoPath: key, reason, seen: [...watcher.reasons] })
        watcher.reasons.clear()
        this.onChange(key, reason, repo.commonDir)
      }, this.debounceMs)
    }

    // A linked worktree keeps its HEAD and index in a private git directory,
    // while the refs live in the shared one: both must be watched.
    const targets: Array<{ dir: string; inGitDir: boolean }> = [{ dir: repo.gitDir, inGitDir: true }]
    if (repo.commonDir !== repo.gitDir) targets.push({ dir: repo.commonDir, inGitDir: true })
    if (!repo.isBare) targets.push({ dir: repo.rootDir, inGitDir: false })

    for (const { dir: target, inGitDir } of targets) {
      try {
        const handle = await new Promise<FSWatcher>((resolve, reject) => {
          const watcher = watch(target, { recursive: true }, (_eventType, filename) => {
            const name = filename ?? ''
            schedule(path.isAbsolute(name) ? path.relative(target, name) : name, inGitDir)
          })
          watcher.once('error', reject)
          watcher.on('error', (error) => {
            log.warn('file watcher failed', { repoPath: key, target, error })
            recordActivityError({ scope: 'repository', repoPath: key, label: 'File watcher', detail: target, error })
          })
          resolve(watcher)
        })
        // The repository may be deleted while open; the renderer unwatched it.
        watcher.handles.push(handle)
      } catch (error) {
        /* Watching is best effort: focusing the window also refreshes. */
        log.warn('could not watch a folder of the repository; changes there are seen on focus only', { repoPath: key, target, error })
        recordActivityError({ scope: 'repository', repoPath: key, label: 'File watcher', detail: target, error })
      }
    }
    log.debug('watching repository', { repoPath: key, targets: targets.map((t) => t.dir), watching: watcher.handles.length })
  }

  unwatch(repoPath: string): void {
    const key = path.normalize(repoPath)
    const watcher = this.watchers.get(key)
    if (!watcher) return
    log.debug('stopped watching repository', { repoPath: key })
    if (watcher.timer) clearTimeout(watcher.timer)
    for (const handle of watcher.handles) handle.close()
    this.watchers.delete(key)
  }

  isWatched(repoPath: string): boolean {
    return this.watchers.has(path.normalize(repoPath))
  }

  /** Normalized paths of repositories currently watched by this manager. */
  watchedPaths(): string[] {
    return [...this.watchers.keys()]
  }

  close(): void {
    for (const key of [...this.watchers.keys()]) this.unwatch(key)
  }
}
