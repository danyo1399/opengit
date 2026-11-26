import type { Branch, CheckoutOptions, Head } from '../types'
import type { Repo, RunResult } from './repo'
import { GitError } from './repo'
import { getConfig } from './config'

/**
 * `checkout` refused to switch because uncommitted work would be lost.
 * Catch this to offer "stash and checkout", i.e. a retry with `autostash: true`.
 */
export class CheckoutConflictError extends GitError {
  override name = 'CheckoutConflictError'
}

/** Create a branch at `sha` (default: HEAD), optionally checking it out and setting an upstream. */
export async function createBranch(
  repo: Repo,
  name: string,
  options: { sha?: string; checkout?: boolean; track?: string } = {},
): Promise<Branch> {
  return repo.mutate(async () => {
    await repo.run(['check-ref-format', '--branch', name])
    const start = options.sha ? [options.sha] : []
    if (options.checkout) await switchTo(repo, ['checkout', '-b', name, ...start])
    else await repo.run(['branch', name, ...start])
    // --track has no argument: the upstream comes from the start point, so set it separately.
    if (options.track) await repo.run(['branch', '--set-upstream-to', options.track, name])
    return readBranch(repo, name)
  })
}

export async function renameBranch(repo: Repo, oldName: string, newName: string): Promise<void> {
  await repo.mutate(async () => {
    await repo.run(['check-ref-format', '--branch', newName])
    await repo.run(['branch', '--move', oldName, newName])
  })
}

/** Delete a local branch, or a branch on a remote (`remote` + `force`). */
export async function deleteBranch(repo: Repo, name: string, options: { force?: boolean; remote?: string } = {}): Promise<void> {
  await repo.mutate(() =>
    repo.run(options.remote ? ['push', options.remote, '--delete', name] : ['branch', options.force ? '-D' : '-d', name]),
  )
}

/**
 * Switch the working tree to `ref`. Throws a GitError when local changes
 * would be overwritten and neither `autostash` nor `force` is set.
 */
export async function checkout(repo: Repo, options: CheckoutOptions): Promise<Head> {
  return repo.mutate(async () => {
    const args = ['checkout']
    if (options.detach) args.push('--detach')
    // autostash never loses work, so it wins when both are set.
    if (options.force && !options.autostash) args.push('--force')
    if (options.createLocal && !options.detach && (await isRemoteBranch(repo, options.ref))) args.push('--track')
    args.push(options.ref)

    if (!options.autostash) return switchTo(repo, args)

    // git has no `checkout --autostash` (only rebase, merge and pull do): stash
    // around the switch like `git rebase --autostash` does, and keep the stash
    // when it cannot be reapplied. The checkout itself still happened then.
    const stashed = await stashChanges(repo)
    try {
      const head = await switchTo(repo, args)
      if (stashed) await reapplyStash(repo)
      return head
    } catch (error) {
      if (stashed) await reapplyStash(repo).catch(() => undefined)
      throw error
    }
  })
}

/** Set (or, with null, unset) the upstream of a local branch. */
export async function setUpstream(repo: Repo, branch: string, upstream: string | null): Promise<void> {
  await repo.mutate(() =>
    repo.run(upstream === null ? ['branch', '--unset-upstream', branch] : ['branch', '--set-upstream-to', upstream, branch]),
  )
}

/** Move a branch pointer to `target`, resetting it like `git reset`. */
export async function moveBranch(repo: Repo, name: string, target: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void> {
  await repo.mutate(async () => {
    // A branch must point at a commit, not at the tag object an annotated tag name resolves to.
    const sha = await repo.text(['rev-parse', '--verify', `${target}^{commit}`])
    const ref = `refs/heads/${name}`
    const head = await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
    if (head.exitCode === 0 && head.stdout.trim() === ref) {
      await repo.run(['reset', `--${mode}`, '--quiet', sha])
      return
    }
    // Unlike `git reset`, this also works for a branch checked out in another worktree.
    // The current sha is passed as the expected value: update-ref would create a missing branch.
    const before = await repo.run(['rev-parse', '--verify', '--quiet', ref], { allowFailure: true })
    if (before.exitCode !== 0) {
      throw new GitError(`No such branch: ${name}`, ['rev-parse', '--verify', '--quiet', ref], before.exitCode, before.stdout, before.stderr, repo.rootDir)
    }
    await repo.run(['update-ref', '-m', `reset: moving to ${sha}`, ref, sha, before.stdout.trim()])
  })
}

/** True when `branch` can be fast-forwarded to `to`. */
export async function canFastForward(repo: Repo, branch: string, to: string): Promise<boolean> {
  const args = ['merge-base', '--is-ancestor', branch, to]
  const result = await repo.run(args, { allowFailure: true })
  if (result.exitCode === 0) return true
  if (result.exitCode === 1) return false
  throw failure(repo, args, result)
}

/** Fast-forward `branch` to `to`. Returns false when the branch has diverged. */
export async function fastForward(repo: Repo, branch: string, to: string): Promise<boolean> {
  return repo.mutate(async () => {
    if (!(await canFastForward(repo, branch, to))) return false
    const target = await repo.text(['rev-parse', '--verify', `${to}^{commit}`])
    const head = await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
    if (head.exitCode === 0 && head.stdout.trim() === `refs/heads/${branch}`) {
      // A merge takes the working tree along.
      await repo.run(['merge', '--ff-only', target])
    } else {
      await repo.run(['update-ref', '-m', `merge ${to}: Fast-forward`, `refs/heads/${branch}`, target])
    }
    return true
  })
}

/** The remote's default branch (e.g. from `refs/remotes/origin/HEAD`); null when unknown. */
export async function getDefaultBranch(repo: Repo, remote: string): Promise<string | null> {
  const ref = `refs/remotes/${remote}/HEAD`
  const result = await repo.run(['symbolic-ref', '-q', ref], { allowFailure: true })
  const target = result.stdout.trim()
  return result.exitCode === 0 && target.startsWith(`refs/remotes/${remote}/`) ? target.slice(`refs/remotes/${remote}/`.length) : null
}

/** Run `git checkout` and turn a refusal to overwrite local changes into a CheckoutConflictError. */
async function switchTo(repo: Repo, args: string[]): Promise<Head> {
  const result = await repo.run(args, { allowFailure: true })
  if (result.exitCode !== 0) throwCheckoutFailure(repo, args, result)
  return currentHead(repo)
}

function throwCheckoutFailure(repo: Repo, args: string[], result: RunResult): never {
  // git has no exit code for this case; LC_ALL=C keeps the message stable.
  const conflict = /would be overwritten by checkout|Please commit your changes or stash them/.test(`${result.stdout}\n${result.stderr}`)
  throw conflict
    ? new CheckoutConflictError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
    : failure(repo, args, result)
}

function failure(repo: Repo, args: string[], result: RunResult): GitError {
  return new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
}

/** Where HEAD points now. */
async function currentHead(repo: Repo): Promise<Head> {
  const ref = await repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true })
  const sha = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  if (sha.exitCode !== 0 && ref.exitCode !== 0) throw failure(repo, ['rev-parse', '--verify', 'HEAD'], sha)
  if (ref.exitCode !== 0) return { type: 'detached', sha: sha.stdout.trim() }
  const name = ref.stdout.trim().replace(/^refs\/heads\//, '')
  return sha.exitCode === 0 ? { type: 'branch', name, sha: sha.stdout.trim() } : { type: 'unborn', name }
}

/** The `Branch` view of a local branch, including its tracking state. */
async function readBranch(repo: Repo, name: string): Promise<Branch> {
  const ref = `refs/heads/${name}`
  const [sha, head, remote, merge] = await Promise.all([
    repo.text(['rev-parse', '--verify', ref]),
    repo.run(['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }),
    getConfig(repo, `branch.${name}.remote`),
    getConfig(repo, `branch.${name}.merge`),
  ])
  const branch: Branch = { name, shortName: name, sha, isLocal: true, isRemote: false, isCurrent: head.stdout.trim() === ref, ahead: 0, behind: 0, gone: false }
  if (remote === null || merge === null) return branch

  const upstreamBranch = merge.replace(/^refs\/heads\//, '')
  const local = remote === '.'
  const upstreamRef = local ? `refs/heads/${upstreamBranch}` : `refs/remotes/${remote}/${upstreamBranch}`
  const tracking: Branch = { ...branch, upstream: local ? upstreamBranch : `${remote}/${upstreamBranch}`, upstreamRemote: local ? undefined : remote, upstreamBranch }
  const tip = await repo.run(['rev-parse', '--verify', '--quiet', upstreamRef], { allowFailure: true })
  // The upstream is configured but the remote no longer has the branch.
  if (tip.exitCode !== 0) return { ...tracking, gone: true }

  const counts = await repo.text(['rev-list', '--left-right', '--count', `${ref}...${upstreamRef}`])
  const [ahead, behind] = counts.split('\t')
  return { ...tracking, ahead: Number(ahead), behind: Number(behind) }
}

const isRemoteBranch = async (repo: Repo, ref: string): Promise<boolean> =>
  (await repo.run(['rev-parse', '--verify', '--quiet', `refs/remotes/${ref}`], { allowFailure: true })).exitCode === 0

const stashTip = async (repo: Repo): Promise<string> =>
  (await repo.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { allowFailure: true })).stdout.trim()

/** `git stash push --include-untracked`; true when an entry was created, since git exits 0 when there was nothing to stash. */
async function stashChanges(repo: Repo): Promise<boolean> {
  const before = await stashTip(repo)
  await repo.run(['stash', 'push', '--include-untracked', '--message', 'autostash'])
  return (await stashTip(repo)) !== before
}

async function reapplyStash(repo: Repo): Promise<void> {
  const applied = await repo.run(['stash', 'apply', 'stash@{0}'], { allowFailure: true })
  // On a conflict the entry is kept, as `git stash pop` does.
  if (applied.exitCode === 0) await repo.run(['stash', 'drop', 'stash@{0}'])
}
