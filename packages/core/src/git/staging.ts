import type { Repo } from './repo'

/** Stage files (adds new files and records modifications and deletions of tracked files). */
export async function stage(repo: Repo, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await repo.mutate(() => repo.run(['add', '--', ...paths]))
}

/** `stage` with `includeUntracked: false` only updates already-tracked files. */
export async function stageAll(repo: Repo, options: { includeUntracked?: boolean } = {}): Promise<void> {
  await repo.mutate(() => repo.run(options.includeUntracked === false ? ['add', '--update'] : ['add', '--all']))
}

/** Undo staging: the index returns to HEAD for these paths, the working tree is untouched. */
export async function unstage(repo: Repo, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await repo.mutate(() => unstagePaths(repo, paths))
}

export async function unstageAll(repo: Repo): Promise<void> {
  await repo.mutate(() => unstagePaths(repo, ['.']))
}

async function unstagePaths(repo: Repo, paths: string[]): Promise<void> {
  const head = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  // An unborn branch has no commit to restore the entries from, so they are dropped instead.
  await repo.run(head.exitCode === 0 ? ['reset', '--quiet', 'HEAD', '--', ...paths] : ['rm', '--cached', '-r', '-q', '--', ...paths])
}

export interface DiscardOptions {
  /** Also reset non-conflicted staged index entries back to HEAD (or drop them on an unborn branch). */
  includeStaged?: boolean
}

/** Throw away working tree changes: tracked files return to their index content, untracked files are deleted. With `includeStaged`, non-conflicted staged changes are reset too. */
export async function discard(repo: Repo, paths: string[], options: DiscardOptions = {}): Promise<void> {
  if (paths.length === 0) return
  await repo.mutate(() => discardPaths(repo, paths, options))
}

export async function discardAll(repo: Repo, options: DiscardOptions = {}): Promise<void> {
  await repo.mutate(() => discardPaths(repo, ['.'], options))
}

async function discardPaths(repo: Repo, paths: string[], options: DiscardOptions): Promise<void> {
  let targetPaths = paths
  if (options.includeStaged) {
    const unstaged = await unstageNonConflictedPaths(repo, paths)
    if (unstaged.length > 0 && !(paths.length === 1 && paths[0] === '.')) {
      targetPaths = [...new Set([...paths, ...unstaged])]
    }
  }
  const tracked = await trackedPathspecs(repo, targetPaths)
  if (tracked.length > 0) await restoreFromIndex(repo, tracked)
  // Without -x ignored files are left alone.
  await repo.run(['clean', '-f', '-d', '--', ...targetPaths])
}

/**
 * Reset staged index entries for `paths` while leaving unmerged conflict entries
 * untouched. Returns the exact file paths that were reset (empty on the whole-repo
 * fast path when there are no unmerged entries).
 */
async function unstageNonConflictedPaths(repo: Repo, paths: string[]): Promise<string[]> {
  const head = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  const hasHead = head.exitCode === 0
  const unmerged = new Set<string>()
  for (const entry of splitNul((await repo.run(['ls-files', '--unmerged', '-z', '--', ...paths])).stdout)) {
    const tab = entry.indexOf('\t')
    if (tab >= 0) unmerged.add(entry.slice(tab + 1))
  }

  if (paths.length === 1 && paths[0] === '.' && unmerged.size === 0) {
    await repo.run(hasHead ? ['reset', '--quiet', 'HEAD', '--', '.'] : ['rm', '--cached', '-f', '-r', '--ignore-unmatch', '-q', '--', '.'])
    return []
  }

  if (hasHead) {
    const staged = splitNul((await repo.run(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACDMRT', '--no-renames', '--', ...paths])).stdout)
    if (staged.length > 0) {
      await repo.run(['reset', '--quiet', 'HEAD', '--', ...staged.map((file) => `:(literal)${file}`)])
    }
    return staged
  }

  const staged = splitNul((await repo.run(['ls-files', '--cached', '-z', '--', ...paths])).stdout).filter((file) => !unmerged.has(file))
  if (staged.length > 0) {
    await repo.run(['rm', '--cached', '-f', '--ignore-unmatch', '-q', '--', ...staged.map((file) => `:(literal)${file}`)])
  }
  return staged
}

/**
 * The pathspecs that match an index entry. Restoring aborts as a whole on a
 * pathspec that matches nothing tracked, which is exactly what untracked files are.
 */
async function trackedPathspecs(repo: Repo, paths: string[]): Promise<string[]> {
  const entries = new Set(splitNul((await repo.run(['ls-files', '-z', '--', ...paths])).stdout))
  const tracked: string[] = []
  for (const p of paths) {
    // Directories and globs are not index entries themselves; git tells whether they match.
    if (entries.has(p) || (await repo.run(['ls-files', '--error-unmatch', '--', p], { allowFailure: true })).exitCode === 0) {
      tracked.push(p)
    }
  }
  return tracked
}

async function restoreFromIndex(repo: Repo, pathspecs: string[]): Promise<void> {
  const stages = new Map<string, Set<number>>()
  for (const entry of splitNul((await repo.run(['ls-files', '--unmerged', '-z', '--', ...pathspecs])).stdout)) {
    const tab = entry.indexOf('\t')
    const file = entry.slice(tab + 1)
    const present = stages.get(file) ?? new Set<number>()
    present.add(Number(entry[tab - 1]))
    stages.set(file, present)
  }
  if (stages.size === 0) {
    await repo.run(['checkout', '--', ...pathspecs])
    return
  }

  // A conflicted file is not restored by pathspec: without --merge git refuses any
  // unmerged path, and --merge needs both sides, so a modify/delete conflict fails
  // the whole command. Such files are restored from the side they still have.
  const merged: string[] = []
  const ours: string[] = []
  const theirs: string[] = []
  for (const [file, present] of stages) {
    if (present.has(2) && present.has(3)) merged.push(file)
    else if (present.has(2)) ours.push(file)
    else theirs.push(file)
  }
  await repo.run(['restore', '--worktree', '--ignore-unmerged', '--', ...pathspecs])
  for (const [flag, files] of [['--merge', merged], ['--ours', ours], ['--theirs', theirs]] as const) {
    if (files.length > 0) await repo.run(['checkout', flag, '--', ...files])
  }
}

/** Split NUL-terminated output; no output is an empty list. */
function splitNul(out: string): string[] {
  return out ? (out.endsWith('\0') ? out.slice(0, -1) : out).split('\0') : []
}

/**
 * Apply a unified diff patch (`git apply`). `cached` applies it to the index
 * only, `reverse` un-applies it, `check` only tests whether it applies.
 * Returns false when `check` is set and the patch does not apply cleanly.
 */
export async function applyPatch(
  repo: Repo,
  patch: string,
  options: { cached?: boolean; reverse?: boolean; check?: boolean } = {},
): Promise<boolean> {
  const args = ['apply', '--recount', '--unidiff-zero', '--whitespace=nowarn']
  if (options.reverse) args.push('-R')
  if (options.cached) args.push('--cached')
  if (options.check) args.push('--check')
  args.push('-')
  if (options.check) return (await repo.run(args, { input: patch, allowFailure: true })).exitCode === 0
  await repo.mutate(() => repo.run(args, { input: patch }))
  return true
}
