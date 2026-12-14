import type { Branch, CheckoutOptions, CheckoutResult, Head } from '../types'
import type { Repo, RunResult } from './repo'
import { GitError } from './repo'
import { getConfig, setConfig } from './config'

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
export async function checkout(repo: Repo, options: CheckoutOptions): Promise<CheckoutResult> {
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
    // Checkout silently overwrites ignored files, which `--include-untracked`
    // leaves out, so include them when the target tracks one of them.
    const stashedSha = await stashChanges(repo, await ignoredWouldBeOverwritten(repo, options.ref))
    let head: Head
    try {
      head = await switchTo(repo, args)
    } catch (error) {
      if (stashedSha) await reapplyStash(repo, stashedSha).catch(() => undefined)
      throw error
    }
    if (!stashedSha) return head
    const reapplied = await reapplyStash(repo, stashedSha)
    return reapplied.kept
      ? { ...head, stashKept: true, ...(reapplied.conflicted.length > 0 ? { stashConflicts: reapplied.conflicted } : {}) }
      : head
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

/** Git config key storing a per-repository default branch override. */
export const DEFAULT_BRANCH_CONFIG_KEY = 'opengit.defaultBranch'

function normalizeBranchOverride(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed
  if (!stripped || stripped === 'HEAD' || stripped === '@' || stripped.startsWith('-')) return null
  return stripped
}

/**
 * Read the per-repository default branch override from effective Git config (`opengit.defaultBranch`).
 * Returns null when unset, empty/whitespace, or invalid, without throwing.
 */
export async function getDefaultBranchOverride(repo: Repo): Promise<string | null> {
  try {
    const raw = await getConfig(repo, DEFAULT_BRANCH_CONFIG_KEY)
    if (raw === null) return null
    const candidate = normalizeBranchOverride(raw)
    if (!candidate) return null
    // Check refs/heads/<candidate> instead of `--branch` because `--branch` resolves `@{-1}` via reflog.
    const check = await repo.run(['check-ref-format', `refs/heads/${candidate}`], { allowFailure: true })
    return check.exitCode === 0 ? candidate : null
  } catch {
    return null
  }
}

/**
 * Set or clear (`null` / empty) the per-repository default branch override in local Git config.
 * Never modifies `refs/remotes/<remote>/HEAD`.
 */
export async function setDefaultBranchOverride(repo: Repo, branch: string | null): Promise<void> {
  if (branch === null || branch.trim() === '') {
    await setConfig(repo, DEFAULT_BRANCH_CONFIG_KEY, null, { scope: 'local' })
    return
  }
  const normalized = normalizeBranchOverride(branch)
  if (!normalized) {
    throw new GitError(`Invalid default branch name: ${branch}`, ['check-ref-format', branch], 1, '', `Invalid branch name: ${branch}`, repo.rootDir)
  }
  await repo.run(['check-ref-format', `refs/heads/${normalized}`])
  await setConfig(repo, DEFAULT_BRANCH_CONFIG_KEY, normalized, { scope: 'local' })
}

const REMOTE_HEAD_REF = /^refs\/remotes\/[^/]+\/HEAD$/

/** True when `fullRef` resolves to an existing commit or ref. */
async function refExists(repo: Repo, fullRef: string): Promise<boolean> {
  const result = await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', fullRef], { allowFailure: true })
  return result.exitCode === 0
}

/** Resolve a ref expression to a full local or remote branch ref (`refs/heads/...` or `refs/remotes/...`), or null. */
async function resolveBranchRef(repo: Repo, name: string): Promise<string | null> {
  const result = await repo.run(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', '--end-of-options', name], {
    allowFailure: true,
  })
  if (result.exitCode !== 0) return null
  const fullRef = result.stdout.trim()
  if (REMOTE_HEAD_REF.test(fullRef)) return null
  return fullRef.startsWith('refs/heads/') || fullRef.startsWith('refs/remotes/') ? fullRef : null
}

/**
 * Prefer a local branch's configured remote tracking ref when it exists, falling
 * back to the local ref itself (so local-only repositories still resolve a base).
 */
async function preferRemoteForRef(repo: Repo, fullRef: string): Promise<string> {
  if (fullRef.startsWith('refs/remotes/')) return fullRef
  if (!fullRef.startsWith('refs/heads/')) return fullRef
  const localName = fullRef.slice('refs/heads/'.length)
  const [remote, merge] = await Promise.all([getConfig(repo, `branch.${localName}.remote`), getConfig(repo, `branch.${localName}.merge`)])
  if (remote && remote !== '.' && merge) {
    const remoteRef = `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//, '')}`
    if (await refExists(repo, remoteRef)) return remoteRef
  }
  return fullRef
}

/**
 * Determine the base branch that `branch` branched from (e.g. `refs/remotes/origin/main`
 * or `refs/heads/main`). Checks the branch's reflog creation entry first, then falls
 * back to the repository's default branch. Returns null when unknown or equal to `branch`.
 */
export async function getBranchBase(repo: Repo, branch: string): Promise<string | null> {
  if (!branch) return null
  const selfRef = `refs/heads/${branch}`

  const fromReflog = await branchBaseFromReflog(repo, branch, selfRef)
  if (fromReflog && fromReflog !== selfRef) return fromReflog

  const [override, remoteList] = await Promise.all([
    getDefaultBranchOverride(repo),
    repo.run(['remote'], { allowFailure: true }),
  ])
  const remotes = remoteList.exitCode === 0 ? remoteList.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : []
  const sortedRemotes = [...remotes].sort((a, b) => a.localeCompare(b))
  let preferredRemote: string | undefined = sortedRemotes.includes('origin') ? 'origin' : sortedRemotes[0]
  if (!sortedRemotes.includes('origin') && sortedRemotes.length > 1) {
    const upstream = await repo.run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFailure: true })
    if (upstream.exitCode === 0) {
      const upstreamRemote = upstream.stdout.trim().split('/')[0]
      if (upstreamRemote && sortedRemotes.includes(upstreamRemote)) preferredRemote = upstreamRemote
    }
  }
  const orderedRemotes = preferredRemote ? [preferredRemote, ...sortedRemotes.filter((r) => r !== preferredRemote)] : sortedRemotes
  const defaultRemote = orderedRemotes[0]

  if (override) {
    for (const remote of orderedRemotes) {
      const remoteRef = `refs/remotes/${remote}/${override}`
      if (await refExists(repo, remoteRef)) return remoteRef
    }
    const localOverrideRef = `refs/heads/${override}`
    if (localOverrideRef !== selfRef && (await refExists(repo, localOverrideRef))) return localOverrideRef
  }

  if (defaultRemote) {
    const symbolic = await getDefaultBranch(repo, defaultRemote)
    if (symbolic) {
      const remoteRef = `refs/remotes/${defaultRemote}/${symbolic}`
      if (await refExists(repo, remoteRef)) return remoteRef
    }
    for (const candidate of ['main', 'master']) {
      const remoteRef = `refs/remotes/${defaultRemote}/${candidate}`
      if (await refExists(repo, remoteRef)) return remoteRef
    }
  }

  for (const candidate of ['main', 'master']) {
    const localRef = `refs/heads/${candidate}`
    if (localRef !== selfRef && (await refExists(repo, localRef))) return localRef
  }

  return null
}

async function branchBaseFromReflog(repo: Repo, branch: string, selfRef: string): Promise<string | null> {
  const created = await repo.run(['reflog', 'show', selfRef, '--grep-reflog=branch: Created from '], { allowFailure: true })
  if (created.exitCode !== 0) return null
  const entries = created.stdout.split('\n').filter((line) => line.trim() !== '')
  if (entries.length !== 1) return null

  const match = /branch: Created from (.+)$/.exec(entries[0])
  if (!match) return null
  const source = match[1].trim()

  if (source !== 'HEAD') {
    const resolved = await resolveBranchRef(repo, source)
    if (resolved && resolved !== selfRef) return preferRemoteForRef(repo, resolved)
    return null
  }

  const headReflog = await repo.run(['reflog', 'show', 'HEAD', '--grep-reflog=checkout: moving from '], { allowFailure: true })
  if (headReflog.exitCode !== 0) return null
  const suffix = ` to ${branch}`
  const matching = headReflog.stdout
    .split('\n')
    .filter((line) => line.trimEnd().endsWith(suffix))
  const earliest = matching.at(-1)
  if (!earliest) return null

  const moveMatch = /checkout: moving from ([^\s]+) to /.exec(earliest)
  if (!moveMatch) return null
  const resolved = await resolveBranchRef(repo, moveMatch[1])
  if (resolved && resolved !== selfRef) return preferRemoteForRef(repo, resolved)
  return null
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

const stashCount = async (repo: Repo): Promise<number> => {
  const result = await repo.run(['rev-list', '--walk-reflogs', '--count', 'refs/stash'], { allowFailure: true })
  return result.exitCode === 0 ? Number(result.stdout.trim()) || 0 : 0
}

/** `git stash push`; returns the created stash SHA, or null when there was nothing to stash. */
async function stashChanges(repo: Repo, includeIgnored: boolean): Promise<string | null> {
  const [beforeTip, beforeCount] = await Promise.all([stashTip(repo), stashCount(repo)])
  await repo.run(['stash', 'push', includeIgnored ? '--all' : '--include-untracked', '--message', 'autostash'])
  const [afterTip, afterCount] = await Promise.all([stashTip(repo), stashCount(repo)])
  return afterTip !== '' && (afterTip !== beforeTip || afterCount > beforeCount) ? afterTip : null
}

/**
 * True when the checkout target tracks a path that is ignored here. `git
 * checkout` overwrites an ignored file without a word, while a stash leaves
 * ignored files out unless it is made with `--all`; without this they are lost.
 */
async function ignoredWouldBeOverwritten(repo: Repo, ref: string): Promise<boolean> {
  const ignored = splitNul((await repo.run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])).stdout)
  if (ignored.length === 0) return false
  const tree = await repo.run(['ls-tree', '-r', '-z', '--name-only', '--end-of-options', ref], { allowFailure: true })
  if (tree.exitCode !== 0) return false
  const tracked = splitNul(tree.stdout)
  const files = new Set(tracked)
  const directories = new Set<string>()
  for (const file of tracked) {
    for (let slash = file.indexOf('/'); slash > 0; slash = file.indexOf('/', slash + 1)) directories.add(file.slice(0, slash))
  }
  return ignored.some((file) => {
    // The same path, a directory the target turns into a file, or a file it turns into a directory.
    if (files.has(file) || directories.has(file)) return true
    for (let slash = file.lastIndexOf('/'); slash > 0; slash = file.lastIndexOf('/', slash - 1)) {
      if (files.has(file.slice(0, slash))) return true
    }
    return false
  })
}

async function dropStashBySha(repo: Repo, sha: string): Promise<void> {
  const list = await repo.run(['stash', 'list', '--format=%H'], { allowFailure: true })
  if (list.exitCode !== 0) return
  const index = list.stdout
    .split('\n')
    .map((line) => line.trim())
    .indexOf(sha)
  if (index >= 0) await repo.run(['stash', 'drop', `stash@{${index}}`])
}

async function reapplyStash(repo: Repo, sha: string): Promise<{ kept: boolean; conflicted: string[] }> {
  const applied = await repo.run(['stash', 'apply', sha], { allowFailure: true })
  // On a conflict or untracked/ignored collision the entry is kept, as `git stash pop` does.
  if (applied.exitCode === 0) {
    await dropStashBySha(repo, sha)
    return { kept: false, conflicted: [] }
  }
  const conflicted = splitNul((await repo.run(['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
  return { kept: true, conflicted }
}

/** Split NUL-terminated output; no output is an empty list. */
function splitNul(out: string): string[] {
  return out ? (out.endsWith('\0') ? out.slice(0, -1) : out).split('\0') : []
}
