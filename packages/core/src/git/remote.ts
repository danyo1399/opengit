import { promises as fs } from 'node:fs'
import type { CloneOptions, FetchOptions, OperationOutcome, PullOptions, PushOptions, Sha } from '../types'
import { mergeUnlocked, unmerged, withStashConflicts } from './integration'
import type { Repo, RunResult } from './repo'
import { GitError, runGit, trackProgress } from './repo'

export async function fetch(repo: Repo, options: FetchOptions = {}): Promise<void> {
  await repo.mutate(() => runFetch(repo, options))
}

/**
 * Fetch and then rebase onto, or merge, the upstream branch. Structured like the
 * other integration outcomes, so it never throws on conflicts.
 */
export async function pull(repo: Repo, options: PullOptions = {}): Promise<OperationOutcome> {
  // One lock covers fetching and integrating, so neither `fetch` nor `merge` can be called from here.
  return repo.mutate(async () => {
    const current = await currentBranch(repo)
    if (current === undefined) throw new GitError('Cannot pull: HEAD is detached. Check out a branch first.', [], null, '', '', repo.rootDir)
    const upstream = await upstreamOf(repo, current)
    const remote = (options.remote?.trim() || undefined) ?? upstream?.remote
    // Without a branch, it is the current branch's upstream branch, or the branch named like the
    // current branch when another remote is named.
    const branch = options.branch ?? (upstream !== undefined && upstream.remote === remote ? upstream.branch : current)
    if (remote === undefined) {
      throw new GitError(`The current branch '${current}' has no upstream branch. Pull needs a remote and a branch, e.g. 'origin' and '${current}'.`, [], null, '', '', repo.rootDir)
    }
    const tracking = `${remote}/${branch}`
    // Fetching just the branch also updates its remote-tracking ref, which is what gets integrated.
    await runFetch(repo, { ...options, remote, refspec: options.refspec ?? branch })

    if (options.rebase) {
      const args = ['rebase', ...(options.autostash ? ['--autostash'] : []), ...(options.noVerify ? ['--no-verify'] : []), tracking]
      const result = await repo.run(args, { allowFailure: true })
      if (result.exitCode === 0) {
        // A rebase that found nothing to do only says so ("Current branch ... is up to date.").
        const conflicted = await unmerged(repo)
        return withStashConflicts(
          /is up to date/.test(result.stdout) ? { status: 'noop', detail: 'already-up-to-date', conflicted: [] } : { status: 'clean', conflicted: [] },
          conflicted,
        )
      }
      const conflicted = await unmerged(repo)
      if (conflicted.length > 0) return { status: 'conflicts', conflicted }
      throw failure(repo, args, result)
    }
    const outcome = await mergeUnlocked(repo, { ref: tracking, ffOnly: options.ffOnly, autostash: options.autostash, noVerify: options.noVerify })
    // A pull has no sha to report, only how the integration went.
    const { result, sha: _sha, ...rest } = outcome
    return { ...rest, detail: result }
  })
}

/**
 * Push local commits to a remote. Throws `PushRejectedError` when the remote
 * has commits the local branch lacks and the push is not forced.
 */
export async function push(repo: Repo, options: PushOptions = {}): Promise<void> {
  await repo.mutate(async () => {
    const branch = options.branch ?? (await currentBranch(repo))
    const upstream = branch === undefined ? undefined : await upstreamOf(repo, branch)
    const remote = (options.remote?.trim() || undefined) ?? upstream?.remote ?? (await defaultRemote(repo))
    if (remote === undefined) throw new GitError('No remote to push to: add one, or name it.', [], null, '', '', repo.rootDir)

    if (options.delete) {
      if (branch === undefined) throw new GitError(`Cannot delete a branch from '${remote}' without naming it: HEAD is detached.`, [], null, '', '', repo.rootDir)
      await runPush(repo, ['push', '--progress', remote, '--delete', branch], options.onProgress)
      return
    }
    // Only pushing tags makes sense from a detached HEAD.
    if (branch === undefined && !options.tags) throw new GitError('Cannot push: HEAD is detached. Name the branch.', [], null, '', '', repo.rootDir)
    // Like plain `git push`, which refuses here; naming the branch or asking for an upstream makes it explicit instead.
    if (branch !== undefined && upstream === undefined && options.branch === undefined && !options.setUpstream) {
      throw new GitError(`The current branch '${branch}' has no upstream branch. Name the remote and branch to push to, or push with setUpstream.`, [], null, '', '', repo.rootDir)
    }

    // `-u` makes this remote and branch the upstream, so only pass it when that is not already the case.
    const setUpstream = options.setUpstream && !(upstream?.remote === remote && upstream.branch === branch)
    const args = ['push', '--progress']
    if (setUpstream) args.push('--set-upstream')
    if (options.forceWithLease) args.push('--force-with-lease')
    // Given both, the later one wins, so a plain force overrides the lease.
    if (options.force) args.push('--force')
    if (options.tags) args.push('--tags')
    args.push(remote)
    if (branch !== undefined) args.push(branch)
    await runPush(repo, args, options.onProgress)
  })
}

/** The remote refused a non-fast-forward push. */
export class PushRejectedError extends Error {
  override name = 'PushRejectedError'
}

/** git could not authenticate with the remote, e.g. an expired token or a rejected SSH key. */
export class AuthError extends GitError {
  override name = 'AuthError'
  /** What the user can do about it, where the caller knows better than git; shown in place of the general advice. */
  hint?: string

  override toJSON(): Record<string, unknown> {
    return this.hint ? { ...super.toJSON(), hint: this.hint } : super.toJSON()
  }
}

export async function addRemote(repo: Repo, name: string, url: string): Promise<void> {
  await repo.mutate(() => repo.run(['remote', 'add', name, url]))
}

export async function removeRemote(repo: Repo, name: string): Promise<void> {
  await repo.mutate(() => repo.run(['remote', 'remove', name]))
}

export async function setRemoteUrl(repo: Repo, name: string, url: string, kind: 'fetch' | 'push' = 'fetch'): Promise<void> {
  await repo.mutate(() => repo.run(['remote', 'set-url', ...(kind === 'push' ? ['--push'] : []), name, url]))
}

/** Remote refs of a repository, by URL. Needs no local repository. */
export async function lsRemote(target: string, options: { heads?: boolean; tags?: boolean } = {}): Promise<{ ref: string; sha: Sha }[]> {
  let result: RunResult
  try {
    // `--heads` leaves out the HEAD entry that tells a remote's default branch, so filter a full listing instead.
    result = await runGit(['ls-remote', target])
  } catch (error) {
    throw remoteFailure(error)
  }
  const refs: { ref: string; sha: Sha }[] = []
  for (const line of result.stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0 || !wanted(line.slice(tab + 1), options)) continue
    refs.push({ ref: line.slice(tab + 1), sha: line.slice(0, tab) })
  }
  return refs
}

/** Which refs a listing is limited to: `--heads` leaves out the HEAD entry that tells a remote's default branch. */
function wanted(ref: string, options: { heads?: boolean; tags?: boolean }): boolean {
  if (!options.heads && !options.tags) return true
  if (ref === 'HEAD') return options.heads === true
  return (options.heads === true && ref.startsWith('refs/heads/')) || (options.tags === true && ref.startsWith('refs/tags/'))
}

/** Clone `url` into `dir`, which must not exist or be empty. */
export async function clone(url: string, dir: string, options: CloneOptions = {}): Promise<void> {
  if (!(await canCloneInto(dir))) throw new Error(`fatal: destination path '${dir}' already exists and is not an empty directory.`)
  const args = [
    'clone',
    '--progress',
    ...(options.branch ? ['--branch', options.branch] : []),
    ...(options.depth !== undefined ? ['--depth', String(options.depth)] : []),
    ...(options.recursive ? ['--recurse-submodules'] : []),
    ...(options.bare ? ['--bare'] : []),
    url,
    dir,
  ]
  try {
    await runGit(args, { onStderr: trackProgress(options.onProgress) })
  } catch (error) {
    throw remoteFailure(error)
  }
}

/** The remote to use when none was given: `origin`, or the only one there is. */
async function defaultRemote(repo: Repo): Promise<string | undefined> {
  // Without a single remote `git remote` prints nothing, which is one empty line to `lines`.
  const names = (await repo.lines(['remote'])).filter(Boolean)
  return names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : undefined
}

/** The checked-out branch's name; a detached HEAD has none. */
async function currentBranch(repo: Repo): Promise<string | undefined> {
  const result = await repo.run(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFailure: true })
  return result.exitCode === 0 ? result.stdout.trim() : undefined
}

/** Where `branch` pulls from and pushes to by default, when configured. */
async function upstreamOf(repo: Repo, branch: string): Promise<{ remote: string; branch: string } | undefined> {
  const get = async (key: string): Promise<string | undefined> => {
    const result = await repo.run(['config', '--get', `branch.${branch}.${key}`], { allowFailure: true })
    return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined
  }
  const [remote, merge] = await Promise.all([get('remote'), get('merge')])
  return remote === undefined || merge === undefined ? undefined : { remote, branch: merge.replace(/^refs\/heads\//, '') }
}

/** `fetch` for a caller that already holds the repo lock. */
async function runFetch(repo: Repo, options: FetchOptions): Promise<void> {
  const args = ['fetch', '--progress']
  if (options.prune) args.push('--prune')
  if (options.tags) args.push('--tags')
  if (options.depth !== undefined) args.push('--depth', String(options.depth))
  if (options.force) args.push('--force')
  const remote = options.remote?.trim() || undefined
  if (remote) args.push(remote)
  else if (!options.refspec) args.push('--all')
  if (options.refspec) args.push(options.refspec)
  try {
    // Submodules are left to git's default, which fetches none.
    await repo.run(args, { onStderr: trackProgress(options.onProgress), timeoutMs: options.timeoutMs })
  } catch (error) {
    throw remoteFailure(error)
  }
}

async function runPush(repo: Repo, args: string[], onProgress: PushOptions['onProgress']): Promise<void> {
  try {
    await repo.run(args, { onStderr: trackProgress(onProgress) })
  } catch (error) {
    throw remoteFailure(error, true)
  }
}

/** Markers git prints when the remote refused a push: a non-fast-forward, a stale lease or a server-side rule. */
const REFUSED_PUSH = /! \[(?:remote )?rejected\]/
/** What git prints when it could not authenticate; a missing repository says "access rights" too, so that is not enough. */
const AUTH_FAILURE = /Authentication failed|Permission denied \(publickey|could not read Username|could not read Password|terminal prompts disabled/

/** Turn a failed remote command into the typed error the UI can act on; every other failure stays a GitError. */
export function remoteFailure(error: unknown, push = false): unknown {
  if (!(error instanceof GitError)) return error
  const output = `${error.stdout}\n${error.stderr}`
  // Both markers: a failed delete also says "failed to push some refs" without being a rejection.
  if (push && REFUSED_PUSH.test(output) && /failed to push some refs/.test(output)) return new PushRejectedError(error.message)
  if (AUTH_FAILURE.test(output)) return new AuthError(error.message, error.args, error.exitCode, error.stdout, error.stderr, error.cwd)
  return error
}

/** True when `dir` can be cloned into: it does not exist yet, or is an empty directory. */
async function canCloneInto(dir: string): Promise<boolean> {
  try {
    return (await fs.readdir(dir)).length === 0
  } catch (error) {
    // Anything but a missing directory (a file, an unreadable folder) is in the way.
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function failure(repo: Repo, args: string[], result: RunResult): GitError {
  return new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
}
