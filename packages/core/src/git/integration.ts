import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  CherryPickOptions,
  InProgressOperation,
  InteractiveRebaseOptions,
  MergeOptions,
  MergeOutcome,
  OperationOutcome,
  RebaseStep,
  RevertOptions,
  Sha,
  TargetConflictCheck,
  TargetConflictCheckOptions,
} from '../types'
import { getBranchBase, getDefaultBranch, getDefaultBranchOverride } from './branch'
import { getConfig } from './config'
import { globMatchBranch, hasExplicitPositivePattern, matchesBaseBranchPatterns } from './conflictPatterns'
import type { Repo, RunResult } from './repo'
import { GitError } from './repo'

/** Paths with unmerged index entries: the conflicts of the operation in progress. */
export async function unmerged(repo: Repo): Promise<string[]> {
  return splitNul((await repo.run(['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
}

/** Merge `ref` into the current branch. Never throws on conflicts: inspect the outcome. */
export async function merge(repo: Repo, options: MergeOptions): Promise<MergeOutcome> {
  return repo.mutate(() => mergeUnlocked(repo, options))
}

/**
 * `merge` for a caller that already holds the repo lock, i.e. runs inside
 * `repo.mutate`. The lock cannot be taken twice, so such a caller cannot call `merge`.
 */
export async function mergeUnlocked(repo: Repo, options: MergeOptions): Promise<MergeOutcome> {
  const args = ['merge']
  if (options.noFf) args.push('--no-ff')
  if (options.ffOnly) args.push('--ff-only')
  if (options.squash) args.push('--squash')
  if (options.noCommit) args.push('--no-commit')
  if (options.noEdit) args.push('--no-edit')
  if (options.autostash) args.push('--autostash')
  if (options.noVerify) args.push('--no-verify')
  if (options.strategyOption) args.push('-X', options.strategyOption)
  if (options.message !== undefined) args.push('-m', options.message)
  args.push(options.ref)

  const before = await headSha(repo)
  const result = await repo.run(args, { allowFailure: true })
  const conflicted = await unmerged(repo)
  if (result.exitCode !== 0) {
    if (conflicted.length > 0) return { result: 'conflicts', status: 'conflicts', conflicted }
    // git has no state or exit code for this case; LC_ALL=C keeps the message stable.
    if (/refusing to merge unrelated histories/.test(result.stderr)) return { result: 'no-merge-base', status: 'noop', conflicted: [] }
    // E.g. local changes would be overwritten: the caller can offer to stash them and retry.
    throw failure(repo, args, result)
  }
  const after = await headSha(repo)
  if (after === before) {
    // Nothing was committed. `--no-commit` and `--squash` stage the result instead and mark that with MERGE_HEAD or SQUASH_MSG.
    const staged = (options.noCommit || options.squash) && ((await repo.exists(repo.gitPath('MERGE_HEAD'))) || (await repo.exists(repo.gitPath('SQUASH_MSG'))))
    const outcome: MergeOutcome = staged ? { result: 'merged', status: 'clean', conflicted: [] } : { result: 'already-up-to-date', status: 'noop', conflicted: [] }
    return withStashConflicts(outcome, conflicted)
  }
  const parents = (await repo.text(['rev-list', '--parents', '-n', '1', after])).split(' ').length - 1
  const outcome: MergeOutcome = parents > 1 ? { result: 'merged', status: 'clean', sha: after, conflicted: [] } : { result: 'fast-forwarded', status: 'clean', conflicted: [] }
  return withStashConflicts(outcome, conflicted)
}

/**
 * Complete the outcome of a command that succeeded. Changes stashed for the
 * operation are applied again once it has; when they conflict with its result
 * they are left unresolved and kept in the stash, which the outcome then says.
 * `conflicted` is what the command left unresolved, which can only be that.
 */
export function withStashConflicts<T extends OperationOutcome>(outcome: T, conflicted: string[]): T {
  return conflicted.length > 0 ? { ...outcome, conflicted, stashConflicts: true } : outcome
}

export interface MergePreview {
  clean: boolean
  conflicted: string[]
}

/** Predict whether merging `ref` into the current branch conflicts, without touching the working tree. */
export async function previewMerge(repo: Repo, ref: string): Promise<MergePreview> {
  const result = await repo.run(['merge-tree', '--write-tree', '--name-only', 'HEAD', ref], { allowFailure: true })
  if (result.exitCode === 0) return { clean: true, conflicted: [] }
  // On a conflict the result tree's id comes first and the conflicted paths follow, one per line, up to an empty line.
  const [tree, ...rest] = result.stdout.split('\n')
  // Exit 1 without a tree id (e.g. an unknown ref) and every other failure mean no prediction can be made.
  if (result.exitCode !== 1 || !/^[0-9a-f]+$/.test(tree)) return { clean: false, conflicted: [] }
  const conflicted: string[] = []
  for (const line of rest) {
    if (line === '') break
    conflicted.push(line)
  }
  return { clean: false, conflicted }
}

/** Strip `refs/remotes/` or `refs/heads/` from a ref name for display. */
function shortRefName(fullRef: string): string {
  if (fullRef.startsWith('refs/remotes/')) return fullRef.slice('refs/remotes/'.length)
  if (fullRef.startsWith('refs/heads/')) return fullRef.slice('refs/heads/'.length)
  return fullRef
}

/** Extract the remote name from a `refs/remotes/<remote>/<branch>` ref, supporting remote names with slashes. */
function remoteForRef(fullRef: string, remotesLongestFirst: readonly string[]): string | undefined {
  if (!fullRef.startsWith('refs/remotes/')) return undefined
  const rest = fullRef.slice('refs/remotes/'.length)
  const matched = remotesLongestFirst.find((remote) => rest.startsWith(`${remote}/`))
  if (matched) return matched
  const slash = rest.indexOf('/')
  return slash > 0 ? rest.slice(0, slash) : undefined
}

async function refExists(repo: Repo, fullRef: string): Promise<boolean> {
  const result = await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', fullRef], { allowFailure: true })
  return result.exitCode === 0
}

/** Count commits reachable from `to` and not from `from`. Returns 0 on failure (e.g. unborn). */
async function revCount(repo: Repo, from: string, to: string): Promise<number> {
  const result = await repo.run(['rev-list', '--count', `${from}..${to}`], { allowFailure: true })
  if (result.exitCode !== 0) return 0
  const count = Number(result.stdout.trim())
  return Number.isFinite(count) ? count : 0
}

function defaultBranchPriority(fullRef: string, remotesLongestFirst: readonly string[], override?: string | null): number {
  const short = shortRefName(fullRef)
  const remote = remoteForRef(fullRef, remotesLongestFirst)
  const leaf = remote ? short.slice(remote.length + 1) : short
  if (override && leaf === override) return 0
  if (leaf === 'main') return 1
  if (leaf === 'master') return 2
  if (leaf === 'develop') return 3
  return 4
}

async function resolvePrBaseRef(
  repo: Repo,
  prBaseBranch: string,
  currentBranch: string,
  currentRemote: string | null,
  remotes: readonly string[],
): Promise<string | null> {
  const trimmed = prBaseBranch.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('refs/heads/') || trimmed.startsWith('refs/remotes/')) {
    return (await refExists(repo, trimmed)) ? trimmed : null
  }
  const candidates: string[] = []
  if (currentRemote && currentRemote !== '.') {
    candidates.push(`refs/remotes/${currentRemote}/${trimmed}`)
  }
  if (remotes.includes('origin')) {
    candidates.push(`refs/remotes/origin/${trimmed}`)
  }
  for (const remote of remotes) {
    candidates.push(`refs/remotes/${remote}/${trimmed}`)
  }
  const localCandidate = `refs/heads/${trimmed}`
  if (localCandidate !== `refs/heads/${currentBranch}`) {
    candidates.push(localCandidate)
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (await refExists(repo, candidate)) return candidate
  }
  return null
}

/**
 * Check whether the current branch diverges from its target branch and would
 * conflict if merged/rebased right now. Returns null when detached, unborn,
 * in an operation, or when no target branch is known or allowed.
 */
export async function checkTargetConflicts(
  repo: Repo,
  targetOrOptions?: string | TargetConflictCheckOptions,
): Promise<TargetConflictCheck | null> {
  if ((await getOperation(repo)) !== null) return null

  const options: TargetConflictCheckOptions =
    typeof targetOrOptions === 'string' ? { targetRef: targetOrOptions } : (targetOrOptions ?? {})

  const headRefRes = await repo.run(['symbolic-ref', '--short', 'HEAD'], { allowFailure: true })
  if (headRefRes.exitCode !== 0) return null
  const currentBranch = headRefRes.stdout.trim()
  if (!currentBranch) return null

  const headExists = await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })
  if (headExists.exitCode !== 0) return null

  const [remoteList, currentRemote, currentMerge, defaultBranchOverride] = await Promise.all([
    repo.run(['remote'], { allowFailure: true }),
    getConfig(repo, `branch.${currentBranch}.remote`),
    getConfig(repo, `branch.${currentBranch}.merge`),
    getDefaultBranchOverride(repo),
  ])
  const remotes =
    remoteList.exitCode === 0
      ? remoteList.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
      : []
  const remotesLongestFirst = [...remotes].sort((a, b) => b.length - a.length)
  const selfRef = `refs/heads/${currentBranch}`

  let target: string | null = options.targetRef ?? null

  if (!target && options.prBaseBranch) {
    target = await resolvePrBaseRef(repo, options.prBaseBranch, currentBranch, currentRemote, remotes)
  }

  if (!target) {
    const patterns = options.baseBranchPatterns !== undefined ? options.baseBranchPatterns : ['**']
    const allowed = (fullRef: string): boolean => matchesBaseBranchPatterns(shortRefName(fullRef), patterns)
    const inferred = await getBranchBase(repo, currentBranch)

    if (inferred && allowed(inferred)) {
      target = inferred
    } else {
      const refsRes = await repo.run(['for-each-ref', '--format=%(refname)%09%(upstream)', 'refs/heads', 'refs/remotes'], {
        allowFailure: true,
      })
      const existingRefs = new Set<string>()
      const upstreamByLocalRef = new Map<string, string>()
      if (refsRes.exitCode === 0) {
        for (const line of refsRes.stdout.split('\n')) {
          if (!line) continue
          const [refName, upstream = ''] = line.split('\t')
          if (!refName || refName === selfRef || /^refs\/remotes\/[^/]+\/HEAD$/.test(refName)) continue
          existingRefs.add(refName)
          if (upstream) upstreamByLocalRef.set(refName, upstream)
        }
      }

      const isBackedByExcludedRemote = (fullRef: string): boolean => {
        if (!fullRef.startsWith('refs/heads/')) return false
        const upstream = upstreamByLocalRef.get(fullRef)
        if (!upstream || !upstream.startsWith('refs/remotes/') || !existingRefs.has(upstream)) return false
        return !allowed(upstream)
      }

      if (hasExplicitPositivePattern(patterns)) {
        const cleanedPatterns = patterns.map((entry) => entry.trim()).filter(Boolean)
        const explicitlyPositiveMatches = (shortName: string): boolean =>
          cleanedPatterns.some((entry) => !entry.startsWith('!') && entry !== '**' && globMatchBranch(shortName, entry))
        const explicitlyNamesExact = (shortName: string): boolean =>
          cleanedPatterns.some((entry) => !entry.startsWith('!') && !entry.includes('*') && !entry.includes('?') && entry === shortName)

        const currentUpstreamBranch = currentMerge ? currentMerge.replace(/^refs\/heads\//, '') : ''
        const currentUpstreamRef =
          currentRemote && currentRemote !== '.' && currentUpstreamBranch
            ? `refs/remotes/${currentRemote}/${currentUpstreamBranch}`
            : null

        const candidates = [...existingRefs]
          .filter((ref) => {
            if (!allowed(ref)) return false
            const shortName = shortRefName(ref)
            if (isBackedByExcludedRemote(ref) && !explicitlyPositiveMatches(shortName)) return false
            if (currentUpstreamRef && ref === currentUpstreamRef && currentUpstreamBranch === currentBranch && !explicitlyNamesExact(shortName)) {
              return false
            }
            return true
          })
          .sort((a, b) => {
            const prioDiff =
              defaultBranchPriority(a, remotesLongestFirst, defaultBranchOverride) -
              defaultBranchPriority(b, remotesLongestFirst, defaultBranchOverride)
            if (prioDiff !== 0) return prioDiff
            const aRemote = a.startsWith('refs/remotes/') ? 0 : 1
            const bRemote = b.startsWith('refs/remotes/') ? 0 : 1
            if (aRemote !== bRemote) return aRemote - bRemote
            return a.localeCompare(b)
          })
          .slice(0, 40)

        const ranked: { ref: string; ahead: number; behind: number }[] = []
        for (const candidate of candidates) {
          const mb = await repo.run(['merge-base', 'HEAD', candidate], { allowFailure: true })
          if (mb.exitCode !== 0) continue
          const [ahead, behind] = await Promise.all([revCount(repo, candidate, 'HEAD'), revCount(repo, 'HEAD', candidate)])
          ranked.push({ ref: candidate, ahead, behind })
        }

        ranked.sort((a, b) => {
          if (a.ahead !== b.ahead) return a.ahead - b.ahead
          const prioDiff =
            defaultBranchPriority(a.ref, remotesLongestFirst, defaultBranchOverride) -
            defaultBranchPriority(b.ref, remotesLongestFirst, defaultBranchOverride)
          if (prioDiff !== 0) return prioDiff
          const aRemote = a.ref.startsWith('refs/remotes/') ? 0 : 1
          const bRemote = b.ref.startsWith('refs/remotes/') ? 0 : 1
          if (aRemote !== bRemote) return aRemote - bRemote
          return a.behind - b.behind
        })
        target = ranked[0]?.ref ?? null
      } else {
        const sortedRemotes = [...remotes].sort((a, b) => a.localeCompare(b))
        const orderedRemotes = sortedRemotes.includes('origin') ? ['origin', ...sortedRemotes.filter((r) => r !== 'origin')] : sortedRemotes
        if (defaultBranchOverride) {
          for (const remote of orderedRemotes) {
            const candidate = `refs/remotes/${remote}/${defaultBranchOverride}`
            if (existingRefs.has(candidate) && allowed(candidate)) {
              target = candidate
              break
            }
          }
          if (!target) {
            const localOverride = `refs/heads/${defaultBranchOverride}`
            if (
              localOverride !== selfRef &&
              existingRefs.has(localOverride) &&
              allowed(localOverride) &&
              !isBackedByExcludedRemote(localOverride)
            ) {
              target = localOverride
            }
          }
        }
        if (!target) {
          for (const remote of orderedRemotes) {
            const symbolic = await getDefaultBranch(repo, remote)
            const remoteCandidates = [
              ...(symbolic ? [`refs/remotes/${remote}/${symbolic}`] : []),
              `refs/remotes/${remote}/main`,
              `refs/remotes/${remote}/master`,
            ]
            for (const candidate of remoteCandidates) {
              if (existingRefs.has(candidate) && allowed(candidate)) {
                target = candidate
                break
              }
            }
            if (target) break
          }
        }

        if (!target) {
          for (const candidate of ['refs/heads/main', 'refs/heads/master']) {
            if (candidate !== selfRef && existingRefs.has(candidate) && allowed(candidate) && !isBackedByExcludedRemote(candidate)) {
              target = candidate
              break
            }
          }
        }

        if (!target && inferred === null && currentRemote && currentRemote !== '.' && currentMerge) {
          const upstream = `refs/remotes/${currentRemote}/${currentMerge.replace(/^refs\/heads\//, '')}`
          if (existingRefs.has(upstream) && allowed(upstream)) {
            target = upstream
          }
        }
      }
    }
  }
  if (!target) return null

  if (!(await refExists(repo, target))) return null

  const targetName = shortRefName(target)
  const targetRemote = remoteForRef(target, remotesLongestFirst)
  const [behind, ahead] = await Promise.all([revCount(repo, 'HEAD', target), revCount(repo, target, 'HEAD')])
  if (behind === 0 || ahead === 0) {
    return { targetRef: target, targetName, ...(targetRemote ? { targetRemote } : {}), behind, conflicted: [] }
  }

  const preview = await previewMerge(repo, target)
  return {
    targetRef: target,
    targetName,
    ...(targetRemote ? { targetRemote } : {}),
    behind,
    conflicted: preview.clean ? [] : preview.conflicted,
  }
}

/** Rebase the current branch onto `onto`, replaying only `steps` in the given order. Never throws on conflicts. */
export async function interactiveRebase(repo: Repo, options: InteractiveRebaseOptions): Promise<OperationOutcome> {
  return repo.mutate(async () => {
    const steps = await resolveSteps(repo, options.steps)
    validateSteps(steps)
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rebase-'))
    try {
      const { text, messages } = todoList(steps, scratch)
      const todo = path.join(scratch, 'todo')
      await fs.writeFile(todo, text)
      for (const [file, message] of messages) await fs.writeFile(file, message)

      // git runs the sequence editor as `sh -c "<editor> <todo file>"`; replacing git's todo with ours makes
      // git's own conflict, continue and abort machinery drive the rebase.
      const args = ['-c', `sequence.editor=cp ${shellQuote(todo)}`, 'rebase', '-i', '--empty=drop', ...(options.autostash ? ['--autostash'] : []), options.onto]
      const result = await repo.run(args, { allowFailure: true })
      // Pausing for an `edit` is no failure, whatever exit code git gives it. That only goes for this first
      // run: a `--continue` that leaves the rebase paused, e.g. over an unstaged change, has failed.
      if (result.exitCode !== 0 && (await unmerged(repo)).length === 0 && (await readRebase(repo))?.stoppedForEdit) {
        return { status: 'clean', conflicted: [] }
      }
      return await sequencerOutcome(repo, args, result)
    } finally {
      await fs.rm(scratch, { recursive: true, force: true })
    }
  })
}

export async function cherryPick(repo: Repo, shas: string[], options: CherryPickOptions = {}): Promise<OperationOutcome> {
  // `noVerify` needs no flag: cherry-pick has no `--no-verify` and never runs the pre-commit or commit-msg hook.
  return repo.mutate(async () => {
    const args = [
      'cherry-pick',
      ...(options.noCommit ? ['--no-commit'] : []),
      ...(options.mainline !== undefined ? ['-m', String(options.mainline)] : []),
      ...shas,
    ]
    const before = await headSha(repo)
    const result = await repo.run(args, { allowFailure: true })
    if (result.exitCode !== 0 && (await unmerged(repo)).length === 0 && (await repo.exists(repo.gitPath('CHERRY_PICK_HEAD'))) && (await nothingStaged(repo))) {
      // The change is already in the branch: git stops with "The previous cherry-pick is now empty".
      return skipEmpty(repo, 'cherry-pick', before)
    }
    return sequencerOutcome(repo, args, result)
  })
}

export async function revert(repo: Repo, shas: string[], options: RevertOptions = {}): Promise<OperationOutcome> {
  return repo.mutate(async () => {
    const args = [
      'revert',
      ...(options.noEdit === false ? [] : ['--no-edit']),
      ...(options.noCommit ? ['--no-commit'] : []),
      ...(options.mainline !== undefined ? ['-m', String(options.mainline)] : []),
      ...shas,
    ]
    const before = await headSha(repo)
    const result = await repo.run(args, { allowFailure: true })
    // Nothing left to undo: unlike an empty pick, this exits 1 and leaves no REVERT_HEAD, only a sequence to finish.
    if (result.exitCode === 1 && (await unmerged(repo)).length === 0 && !(await repo.exists(repo.gitPath('REVERT_HEAD')))) {
      return skipEmpty(repo, 'revert', before)
    }
    return sequencerOutcome(repo, args, result)
  })
}

/**
 * End a pick or revert that stopped because the commit changed nothing, such as a change
 * the branch already has. The commits still waiting in its sequence go on without it;
 * that may stop the same way again. The outcome says so with `detail: 'empty'`;
 * `before` is HEAD from before the command started, which tells whether
 * anything was applied.
 */
async function skipEmpty(repo: Repo, type: 'cherry-pick' | 'revert', before: string): Promise<OperationOutcome> {
  const done = async (status: 'clean' | 'noop'): Promise<OperationOutcome> =>
    withStashConflicts({ status, detail: 'empty', conflicted: [] }, await unmerged(repo))
  for (;;) {
    // The stopped commit is still the first line of the todo, so others are waiting only when there is more.
    const todo = await repo.readFileMaybe(repo.gitPath('sequencer', 'todo'))
    if (todo === null || commands(todo).length < 2) {
      await repo.run([type, '--quit'])
      // Nothing else was applied along the way when HEAD is where it was.
      return done((await headSha(repo)) === before ? 'noop' : 'clean')
    }
    const args = [type, '--skip']
    const result = await repo.run(args, { allowFailure: true })
    if (result.exitCode === 0) return done('clean')
    const conflicted = await unmerged(repo)
    if (conflicted.length > 0) return { status: 'conflicts', conflicted }
    // Otherwise it stopped the same way again, or failed for another reason.
    const stoppedEmpty =
      type === 'cherry-pick'
        ? (await repo.exists(repo.gitPath('CHERRY_PICK_HEAD'))) && (await nothingStaged(repo))
        : result.exitCode === 1 && !(await repo.exists(repo.gitPath('REVERT_HEAD')))
    if (!stoppedEmpty) throw failure(repo, args, result)
  }
}

/** Reset the current branch to `target`. */
export async function reset(repo: Repo, target: string, mode: 'soft' | 'mixed' | 'hard' | 'keep' | 'merge'): Promise<void> {
  await repo.mutate(() => repo.run(['reset', `--${mode}`, '--quiet', target]))
}

/** The merge, rebase, cherry-pick or revert in progress, or null. */
export async function getOperation(repo: Repo): Promise<InProgressOperation | null> {
  const mergeHead = await repo.readFileMaybe(repo.gitPath('MERGE_HEAD'))
  if (mergeHead !== null) {
    const [origHead, message] = await Promise.all([repo.readFileMaybe(repo.gitPath('ORIG_HEAD')), repo.readFileMaybe(repo.gitPath('MERGE_MSG'))])
    return {
      type: 'merge',
      heads: shas(mergeHead),
      origHead: origHead?.trim() || undefined,
      message: message?.split('\n')[0] || undefined,
      conflicted: await unmerged(repo),
    }
  }
  const rebase = await readRebase(repo)
  if (rebase !== null) return rebase
  const pick = await repo.readFileMaybe(repo.gitPath('CHERRY_PICK_HEAD'))
  if (pick !== null) return sequencerOperation(repo, 'cherry-pick', pick)
  const revert = await repo.readFileMaybe(repo.gitPath('REVERT_HEAD'))
  return revert === null ? null : sequencerOperation(repo, 'revert', revert)
}

/** Abort the operation in progress and restore the pre-operation state. */
export async function abortOperation(repo: Repo): Promise<void> {
  await repo.mutate(async () => {
    const operation = await getOperation(repo)
    if (operation === null) return
    if (operation.type === 'merge') {
      await repo.run(['merge', '--abort'])
    } else if (operation.type === 'rebase') {
      await repo.run(operation.am && (await isAmSession(repo)) ? ['am', '--abort'] : ['rebase', '--abort'])
    } else {
      // Without a sequence to roll back to (e.g. after `--no-commit`), `--abort` fails; `--quit` still forgets the operation.
      if ((await repo.run([operation.type, '--abort'], { allowFailure: true })).exitCode !== 0) await repo.run([operation.type, '--quit'])
    }
  })
}

/** Continue a stopped rebase or cherry-pick after conflicts were resolved. */
export async function continueOperation(repo: Repo, options: { noVerify?: boolean } = {}): Promise<OperationOutcome> {
  // `noVerify` needs no flag: continuing runs none of the hooks `--no-verify` skips, and git rejects it next to `--continue`.
  void options.noVerify
  return repo.mutate(async () => {
    const conflicted = await unmerged(repo)
    if (conflicted.length > 0) return { status: 'conflicts', conflicted }
    const operation = await getOperation(repo)
    if (operation === null) throw new GitError('Nothing to continue: no merge, rebase, cherry-pick or revert is in progress.', [], null, '', '', repo.rootDir)
    if (operation.type === 'merge') {
      throw new GitError('A merge is not continued: commit to conclude it, or abort it.', [], null, '', '', repo.rootDir)
    }
    if (operation.type === 'rebase') {
      const args = operation.am && (await isAmSession(repo)) ? ['am', '--continue'] : ['rebase', '--continue']
      return await sequencerOutcome(repo, args, await repo.run(args, { allowFailure: true }))
    }
    const args = [operation.type, '--continue']
    return await sequencerOutcome(repo, args, await repo.run(args, { allowFailure: true }))
  })
}

/** Skip the commit that could not be applied during a rebase. */
export async function skipCommit(repo: Repo): Promise<void> {
  await repo.mutate(async () => {
    const operation = await getOperation(repo)
    if (operation === null) throw new GitError('Nothing to skip: no merge, rebase, cherry-pick or revert is in progress.', [], null, '', '', repo.rootDir)
    if (operation.type === 'merge') {
      throw new GitError('A merge has no commit to skip: resolve the conflicts and commit, or abort it.', [], null, '', '', repo.rootDir)
    }
    // Skipping goes on with the rest, which may well stop again; that is a state for getOperation to report, not a failure.
    if (operation.type === 'rebase') {
      const args = operation.am && (await isAmSession(repo)) ? ['am', '--skip'] : ['rebase', '--skip']
      await sequencerOutcome(repo, args, await repo.run(args, { allowFailure: true }))
    } else {
      const args = [operation.type, '--skip']
      await sequencerOutcome(repo, args, await repo.run(args, { allowFailure: true }))
    }
  })
}

/** A rebase step whose sha has been resolved to a full commit id. */
interface ResolvedStep {
  step: RebaseStep
  commit: Sha
}

/** Every step resolved to a full commit id, rejecting the commits an interactive rebase cannot replay. */
async function resolveSteps(repo: Repo, steps: RebaseStep[]): Promise<ResolvedStep[]> {
  if (steps.length === 0) return []
  // Without `--verify` rev-parse takes several arguments and answers them in order, repeats included.
  const commits = await repo.lines(['rev-parse', ...steps.map((step) => `${step.sha}^{commit}`)])
  const merges = new Set(await repo.lines(['rev-list', '--merges', '--no-walk=unsorted', ...commits]))
  return steps.map((step, index) => {
    const commit = commits[index]
    if (merges.has(commit)) {
      throw new Error(`Cannot rebase ${commit.slice(0, 7)}: it is a merge commit, and an interactive rebase can only replay commits with one parent.`)
    }
    return { step, commit }
  })
}

/** Reject what git would stop for in the middle of the rebase, before anything runs. */
function validateSteps(steps: ResolvedStep[]): void {
  // Whether a commit exists that the next squash or fixup can be folded into.
  let anchored = false
  for (const { step, commit } of steps) {
    if (step.action === 'drop') continue
    if ((step.action === 'squash' || step.action === 'fixup') && !anchored) {
      throw new Error(`Cannot ${step.action} ${commit.slice(0, 7)}: it must follow a pick, reword, squash or fixup, not an edit or a drop.`)
    }
    // Nothing is folded after an `edit` until the rebase is continued.
    anchored = step.action !== 'edit'
  }
}

/**
 * The todo list that replays `steps` in their given order, and the replacement
 * messages its `exec` lines use. git has no way to give `reword` or `squash` a
 * message without an editor, so those are followed by a command that amends it in.
 */
function todoList(steps: ResolvedStep[], scratch: string): { text: string; messages: [file: string, message: string][] } {
  const lines: string[] = []
  const messages: [string, string][] = []
  const amend = (message: string): string => {
    const file = path.join(scratch, `message-${messages.length}`)
    messages.push([file, message])
    return `exec git commit --amend --no-verify -F ${shellQuote(file)}`
  }
  // The message given for the squash/fixup group being built; a later squash's message replaces an earlier one.
  let groupMessage: string | undefined
  const closeGroup = (): void => {
    if (groupMessage !== undefined) lines.push(amend(groupMessage))
    groupMessage = undefined
  }
  for (const { step, commit } of steps) {
    if (step.action === 'drop') continue
    if (step.action === 'squash' || step.action === 'fixup') {
      // Without a message, git combines the messages of the group.
      if (step.action === 'squash' && step.message?.trim()) groupMessage = step.message
      lines.push(`${step.action} ${commit}`)
      continue
    }
    closeGroup()
    // `reword` is a pick plus the amend below; without a message it is just a pick.
    lines.push(`${step.action === 'reword' ? 'pick' : step.action} ${commit}`)
    if (step.action === 'reword' && step.message?.trim()) lines.push(amend(step.message))
  }
  closeGroup()
  // With every step dropped, `noop` still moves the branch to `onto` and, unlike `reset --hard`, refuses or autostashes local changes.
  return { text: lines.length > 0 ? `${lines.join('\n')}\n` : 'noop\n', messages }
}

/**
 * How a cherry-pick, revert or rebase command ended: clean, stopped on
 * conflicts, or failed. A failed command that stopped for no conflict is an
 * error even when it leaves the operation paused, e.g. for an `edit`.
 */
async function sequencerOutcome(repo: Repo, args: string[], result: RunResult): Promise<OperationOutcome> {
  if (result.exitCode === 0) return withStashConflicts({ status: 'clean', conflicted: [] }, await unmerged(repo))
  const conflicted = await unmerged(repo)
  if (conflicted.length > 0) return { status: 'conflicts', conflicted }
  throw failure(repo, args, result)
}

/** The rebase variant of `InProgressOperation`. */
type RebaseOperation = Extract<InProgressOperation, { type: 'rebase' }>

/** The rebase in progress (either backend), or null. */
async function readRebase(repo: Repo): Promise<RebaseOperation | null> {
  for (const [dir, am] of [['rebase-merge', false], ['rebase-apply', true]] as const) {
    if (await repo.exists(repo.gitPath(dir))) return rebaseOperation(repo, repo.gitPath(dir), am)
  }
  return null
}

async function rebaseOperation(repo: Repo, dir: string, am: boolean): Promise<RebaseOperation> {
  const read = async (name: string): Promise<string | undefined> => (await repo.readFileMaybe(path.join(dir, name)))?.trim() || undefined
  const names = ['onto', 'orig-head', 'abort-safety', 'head-name', 'stopped-sha', 'original-commit', 'autostash', 'done', 'git-rebase-todo', 'next', 'last', 'msgnum', 'end']
  const values = await Promise.all(names.map(read))
  const [onto, origHead, abortSafety, headName, stoppedSha, originalCommit, autostash, done, todo, next, last, msgnum, end] = values
  const conflicted = await unmerged(repo)

  // A plain `git am` shares the directory but records neither head: its patches go on top of the commit in `abort-safety`.
  const start = origHead ?? abortSafety ?? ''
  // `done` lists the commands already started, the one that stopped included, so its length is the current step.
  // The apply backend keeps no such file: it counts in `next`, `last`, `msgnum` and `end` instead.
  const started = am ? [] : commands(done ?? '')
  const applied = started.filter(appliesCommit)
  const remaining = am ? [] : commands(todo ?? '').filter(appliesCommit)
  const lastAction = am ? undefined : started.at(-1)
  const count = (value: string | undefined): number | undefined => (value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined)
  const step = am ? (count(msgnum) ?? count(next) ?? 1) : Math.max(1, applied.length)
  const total = am ? (count(end) ?? count(last) ?? step) : applied.length + remaining.length
  return {
    type: 'rebase',
    onto: onto ?? start,
    origHead: start,
    branch: headName === undefined || headName === 'detached HEAD' ? undefined : headName.replace(/^refs\/heads\//, ''),
    step,
    total,
    stoppedSha: stoppedSha ?? (am ? originalCommit : undefined),
    stoppedForEdit: !am && conflicted.length === 0 && /^edit\s/.test(lastAction ?? ''),
    lastAction,
    autostash,
    am,
    conflicted,
  }
}

/** A pick or revert in progress. */
async function sequencerOperation(repo: Repo, type: 'cherry-pick' | 'revert', head: string): Promise<InProgressOperation> {
  // A pick never moves ORIG_HEAD, so that would be a stale sha from an earlier command. The start of the sequence
  // is in `sequencer/head`; a single pick records none and has not moved HEAD.
  const start = await repo.readFileMaybe(repo.gitPath('sequencer', 'head'))
  return {
    type,
    heads: shas(head),
    origHead: (start ?? (await headSha(repo))).trim() || undefined,
    conflicted: await unmerged(repo),
  }
}

/** True while a plain `git am` is in progress: it shares `rebase-apply` with the apply rebase backend but has its own commands. */
async function isAmSession(repo: Repo): Promise<boolean> {
  return !(await repo.exists(repo.gitPath('rebase-apply', 'rebasing')))
}

/** The commands of a todo file, without comments and blank lines. */
function commands(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

/** True for a todo command that replays a commit; `exec`, `break` and the ref commands are not steps. */
const appliesCommit = (command: string): boolean => !/^(exec|x|break|b|noop|label|l|reset|t|update-ref|u)\b/.test(command)

/** Full sha of HEAD; empty when the branch has no commits yet. */
async function headSha(repo: Repo): Promise<string> {
  return (await repo.run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true })).stdout.trim()
}

/** True when the index matches HEAD, i.e. a stopped pick left no changes staged. */
async function nothingStaged(repo: Repo): Promise<boolean> {
  return (await repo.run(['diff', '--cached', '--quiet'], { allowFailure: true })).exitCode === 0
}

/** Quote `value` so the shell takes it as one word. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function shas(text: string): Sha[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function failure(repo: Repo, args: string[], result: RunResult): GitError {
  return new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
}

/** Split NUL-terminated output; no output is an empty list. */
function splitNul(out: string): string[] {
  return out ? (out.endsWith('\0') ? out.slice(0, -1) : out).split('\0') : []
}
