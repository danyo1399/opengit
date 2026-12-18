import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AddWorktreeOptions, Worktree } from '../types'
import type { Repo } from './repo'

/** Every worktree of the repository, the main worktree first and linked worktrees in creation order. */
export async function listWorktrees(repo: Repo): Promise<Worktree[]> {
  const out = await repo.text(['worktree', 'list', '--porcelain'])
  // Blocks are separated by a blank line; `text()` has trimmed the final one away.
  const worktrees = out === '' ? [] : out.split('\n\n').map(parseWorktree)
  return sortLinkedWorktreesByCreation(repo, worktrees)
}

export async function addWorktree(repo: Repo, options: AddWorktreeOptions): Promise<Worktree> {
  return repo.mutate(async () => {
    const start = options.branch ?? options.sha
    // A bare commit has no branch to check out: detach, without git's "did you mean" hint.
    const detach = options.detach || (options.sha !== undefined && !options.newBranch && !options.branch)
    await repo.run([
      'worktree',
      'add',
      '--quiet',
      ...(options.force ? ['--force'] : []),
      ...(detach ? ['--detach'] : []),
      ...(options.newBranch ? ['-b', options.newBranch] : []),
      options.path,
      ...(start === undefined ? [] : [start]),
    ])
    for (const worktree of await listWorktrees(repo)) {
      if (await samePath(worktree.path, options.path)) return worktree
    }
    throw new Error(`git did not report the new worktree at ${options.path}`)
  })
}

/** Remove a worktree directory and its administrative files. */
export async function removeWorktree(repo: Repo, path: string, options: { force?: boolean } = {}): Promise<void> {
  // git wants --force twice to remove a locked worktree; force would otherwise not be final.
  await repo.mutate(() => repo.run(options.force ? ['worktree', 'remove', '--force', '--force', path] : ['worktree', 'remove', path]))
}

/** Lock a worktree, so that git neither prunes it nor lets it be removed without force; or unlock it. */
export async function setWorktreeLocked(repo: Repo, path: string, locked: boolean): Promise<void> {
  await repo.mutate(() => repo.run(['worktree', locked ? 'lock' : 'unlock', path]))
}

export async function pruneWorktrees(repo: Repo): Promise<void> {
  await repo.mutate(() => repo.run(['worktree', 'prune']))
}

/**
 * True when `worktreePath` has no staged, unstaged, conflicted, or untracked files
 * according to `git status --porcelain`. Fails closed (`false`) when the worktree
 * has changes or cannot be inspected.
 */
export async function isWorktreeClean(repo: Repo, worktreePath: string): Promise<boolean> {
  const resolved = path.resolve(worktreePath)
  const out = await repo.run(['-C', resolved, 'status', '--porcelain', '--untracked-files=normal'], {
    allowFailure: true,
  })
  return out.exitCode === 0 && out.stdout.trim() === ''
}

function parseWorktree(block: string, index: number): Worktree {
  const lines = block.split('\n')
  // A value is what follows the field name; `locked` and `prunable` carry an optional reason.
  const value = (field: string): string | undefined => lines.find((line) => line.startsWith(field))?.slice(field.length)
  const flagged = (field: string): boolean => lines.some((line) => line === field || line.startsWith(`${field} `))
  const worktreePath = value('worktree ') ?? ''
  return {
    path: worktreePath,
    name: path.basename(worktreePath),
    branch: value('branch ')?.replace(/^refs\/heads\//, ''),
    sha: value('HEAD ') ?? '',
    isMain: index === 0,
    isBare: lines.includes('bare'),
    locked: flagged('locked'),
    prunable: flagged('prunable'),
  }
}

/** Sort linked worktrees by creation time (oldest first, newest last), keeping the main worktree first. */
async function sortLinkedWorktreesByCreation(repo: Repo, worktrees: Worktree[]): Promise<Worktree[]> {
  const main = worktrees.filter((worktree) => worktree.isMain)
  const linked = worktrees.filter((worktree) => !worktree.isMain)
  if (linked.length <= 1 || !repo.commonDir) return worktrees

  const adminRoot = repo.commonPath('worktrees')
  const entries = await fs.readdir(adminRoot, { withFileTypes: true }).catch(() => [])
  const createdByPath = new Map<string, bigint>()

  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isDirectory()) return
      const adminDir = path.join(adminRoot, entry.name)
      const gitdirRaw = await fs.readFile(path.join(adminDir, 'gitdir'), 'utf8').catch(() => '')
      const trimmed = gitdirRaw.trim()
      if (!trimmed) return
      const gitFilePath = path.isAbsolute(trimmed) ? trimmed : path.resolve(adminDir, trimmed)
      const worktreeDir = path.dirname(gitFilePath)
      const [key, createdAt] = await Promise.all([canonicalPath(worktreeDir), readWorktreeCreatedAt(adminDir)])
      if (createdAt !== null) createdByPath.set(key, createdAt)
    }),
  )

  const keyed = await Promise.all(
    linked.map(async (worktree, index) => ({
      worktree,
      index,
      createdAt: createdByPath.get(await canonicalPath(worktree.path)) ?? null,
    })),
  )

  keyed.sort((a, b) => {
    if (a.createdAt !== null && b.createdAt !== null) {
      if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
    } else if (a.createdAt !== null) {
      return -1
    } else if (b.createdAt !== null) {
      return 1
    }
    return a.index - b.index
  })

  return [...main, ...keyed.map((entry) => entry.worktree)]
}

/**
 * Read the creation timestamp of a linked worktree from its admin directory.
 * Prefers `commondir` (written once on creation and untouched by subsequent git operations),
 * falling back to `gitdir` and finally the admin directory itself.
 */
async function readWorktreeCreatedAt(adminDir: string): Promise<bigint | null> {
  for (const candidate of [path.join(adminDir, 'commondir'), path.join(adminDir, 'gitdir'), adminDir]) {
    const timestamp = await statCreatedNs(candidate)
    if (timestamp !== null) return timestamp
  }
  return null
}

/** Best-effort nanosecond creation timestamp from file stats, preferring birth time over later mtime bumps. */
async function statCreatedNs(file: string): Promise<bigint | null> {
  try {
    const stat = await fs.stat(file, { bigint: true })
    if (stat.birthtimeNs > 0n && stat.mtimeNs > 0n) {
      return stat.birthtimeNs < stat.mtimeNs ? stat.birthtimeNs : stat.mtimeNs
    }
    if (stat.birthtimeNs > 0n) return stat.birthtimeNs
    if (stat.mtimeNs > 0n) return stat.mtimeNs
    return null
  } catch {
    return null
  }
}

async function canonicalPath(file: string): Promise<string> {
  const resolved = await fs.realpath(file).catch(() => path.resolve(file))
  const normalized = path.normalize(resolved)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** git records the real path of a worktree, which may differ from the one that was given. */
async function samePath(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([canonicalPath(a), canonicalPath(b)])
  return left === right
}
