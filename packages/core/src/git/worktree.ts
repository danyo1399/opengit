import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AddWorktreeOptions, Worktree } from '../types'
import type { Repo } from './repo'

/** Every worktree of the repository, the main worktree first. */
export async function listWorktrees(repo: Repo): Promise<Worktree[]> {
  const out = await repo.text(['worktree', 'list', '--porcelain'])
  // Blocks are separated by a blank line; `text()` has trimmed the final one away.
  return out === '' ? [] : out.split('\n\n').map(parseWorktree)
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

/** git records the real path of a worktree, which may differ from the one that was given. */
async function samePath(a: string, b: string): Promise<boolean> {
  const real = (file: string): Promise<string> => fs.realpath(file).catch(() => path.resolve(file))
  const [left, right] = await Promise.all([real(a), real(b)])
  return left === right
}
