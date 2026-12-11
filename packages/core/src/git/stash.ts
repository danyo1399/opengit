import type { FileDiff, FileDiffStatus, OperationOutcome, Stash, StashPushOptions } from '../types'
import type { Repo, RunResult } from './repo'
import { GitError } from './repo'

/** Save the working tree changes to the stash. Returns null when there was nothing to stash. */
export async function stashPush(repo: Repo, options: StashPushOptions = {}): Promise<Stash | null> {
  return repo.mutate(async () => {
    const args = ['stash', 'push']
    if (options.message !== undefined) args.push('--message', options.message)
    if (options.all) args.push('--all')
    else if (options.includeUntracked) args.push('--include-untracked')
    if (options.keepIndex) args.push('--keep-index')
    if (options.paths && options.paths.length > 0) args.push('--', ...options.paths)
    const before = await stashTip(repo)
    await repo.run(args)
    const sha = await stashTip(repo)
    // git exits 0 ("No local changes to save") when there was nothing to stash.
    return sha !== '' && sha !== before ? readStash(repo, 0, sha) : null
  })
}

/** Apply a stash entry to the working tree. `restoreIndex` also restores the staged changes. */
export async function stashApply(repo: Repo, index: number, options: { restoreIndex?: boolean } = {}): Promise<OperationOutcome> {
  return repo.mutate(() => applyStash(repo, index, options))
}

/** Apply a stash entry and drop it when the apply is clean. */
export async function stashPop(repo: Repo, index: number, options: { restoreIndex?: boolean } = {}): Promise<OperationOutcome> {
  return repo.mutate(async () => {
    const outcome = await applyStash(repo, index, options)
    if (outcome.status === 'clean') await repo.run(['stash', 'drop', stashRef(index)])
    return outcome
  })
}

/** Remove a stash entry. */
export async function stashDrop(repo: Repo, index: number): Promise<void> {
  await repo.mutate(() => repo.run(['stash', 'drop', stashRef(index)]))
}

/** Replace a stash entry's message while preserving its tree, parents, timestamps and position. */
export async function stashEditMessage(repo: Repo, index: number, message: string): Promise<Stash> {
  const ref = stashRef(index)
  const trimmed = message.trim().replace(/\r?\n/g, ' ')
  if (trimmed === '') throw new Error('Stash message cannot be empty.')

  return repo.mutate(async () => {
    await repo.run(['rev-parse', '--verify', ref])
    const listOut = await repo.run(['stash', 'list', '-z', '--format=%H%x01%gs'])
    const entries = splitNul(listOut.stdout).map((record) => {
      const sep = record.indexOf('\x01')
      return { sha: record.slice(0, sep), rawMessage: record.slice(sep + 1) }
    })
    const target = entries[index]
    if (!target) throw new RangeError(`Invalid stash index: ${index}`)

    const branch = /^(?:WIP on|On) (.*?): /.exec(target.rawMessage)?.[1] ?? ''
    const fullMessage = branch ? `On ${branch}: ${trimmed}` : trimmed

    const [tree, parentsStr = '', authorName = '', authorEmail = '', authorDate = '', committerName = '', committerEmail = '', committerDate = '', committerEpoch = '0'] =
      (await repo.text(['log', '-1', '--format=%T%x01%P%x01%an%x01%ae%x01%aI%x01%cn%x01%ce%x01%cI%x01%ct', target.sha])).split('\x01')
    const parents = parentsStr.split(' ').filter(Boolean)

    const commitArgs = ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent])]
    const newSha = (
      await repo.run(commitArgs, {
        input: `${fullMessage}\n`,
        env: {
          GIT_AUTHOR_NAME: authorName,
          GIT_AUTHOR_EMAIL: authorEmail,
          GIT_AUTHOR_DATE: authorDate,
          GIT_COMMITTER_NAME: committerName,
          GIT_COMMITTER_EMAIL: committerEmail,
          GIT_COMMITTER_DATE: committerDate,
        },
      })
    ).stdout.trim()

    for (let i = 0; i <= index; i++) {
      await repo.run(['stash', 'drop', 'stash@{0}'])
    }
    for (let i = index; i >= 0; i--) {
      const sha = i === index ? newSha : entries[i].sha
      const rawMsg = i === index ? fullMessage : entries[i].rawMessage
      await repo.run(['stash', 'store', `--message=${rawMsg}`, sha])
    }

    return {
      index,
      sha: newSha,
      message: trimmed,
      branch,
      baseSha: parents[0] ?? '',
      date: Number(committerEpoch) * 1000,
      untracked: parents.length >= 3,
    }
  })
}

/** The changes a stash entry holds, relative to the commit it was created on, including untracked files. */
export async function stashShow(repo: Repo, index: number): Promise<FileDiff[]> {
  const ref = stashRef(index)
  const tracked = await parseStashDiff(repo, [`${ref}^1`, ref])
  const untracked = await repo.run(['rev-parse', '--verify', '--quiet', `${ref}^3`], { allowFailure: true })
  if (untracked.exitCode !== 0) return tracked
  const emptyTree = await repo.text(['hash-object', '-t', 'tree', '--stdin'])
  return [...tracked, ...(await parseStashDiff(repo, [emptyTree, untracked.stdout.trim()]))]
}

async function parseStashDiff(repo: Repo, range: [string, string]): Promise<FileDiff[]> {
  // Only paths, statuses and line counts are filled in; hunks and blob ids are left empty.
  const [numstat, status] = await Promise.all([
    repo.run(['diff', '--numstat', '-z', ...range]),
    repo.run(['diff', '--name-status', '-z', ...range]),
  ])

  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>()
  const statTokens = splitNul(numstat.stdout)
  for (let i = 0; i < statTokens.length; ) {
    // `<added>\t<deleted>\t<path>`; a rename lists `<added>\t<deleted>\t\0<old>\0<new>` instead.
    const [added, deleted, ...rest] = statTokens[i++].split('\t')
    const renamed = rest.length === 0
    const file = renamed ? statTokens[i + 1] : rest.join('\t')
    i += renamed ? 2 : 0
    counts.set(file, { additions: Number(added), deletions: Number(deleted), binary: added === '-' })
  }

  const diffs: FileDiff[] = []
  const statusTokens = splitNul(status.stdout)
  for (let i = 0; i < statusTokens.length; ) {
    // `<status>\t<path>`; renames and copies have `<old>` and `<new>` paths.
    const code = statusTokens[i++]
    const oldPath = code[0] === 'R' || code[0] === 'C' ? statusTokens[i++] : undefined
    const path = statusTokens[i++]
    const count = counts.get(path)
    diffs.push({
      path,
      oldPath: oldPath ?? path,
      status: STATUSES[code[0]] ?? 'modified',
      binary: count?.binary ?? false,
      similarity: oldPath === undefined ? undefined : Number(code.slice(1)),
      additions: count?.binary ? 0 : (count?.additions ?? 0),
      deletions: count?.binary ? 0 : (count?.deletions ?? 0),
      hunks: [],
      isImage: /\.(png|jpe?g|gif|bmp|webp|ico|svg)$/i.test(path),
      truncated: false,
    })
  }
  return diffs
}

const STATUSES: Record<string, FileDiffStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'typechange',
  U: 'unmerged',
}

async function applyStash(repo: Repo, index: number, options: { restoreIndex?: boolean }): Promise<OperationOutcome> {
  const args = ['stash', 'apply', ...(options.restoreIndex ? ['--index'] : []), stashRef(index)]
  const result = await repo.run(args, { allowFailure: true })
  if (result.exitCode === 0) return { status: 'clean', conflicted: [] }
  const conflicted = splitNul((await repo.run(['diff', '--name-only', '--diff-filter=U', '-z'])).stdout)
  if (conflicted.length === 0) throw failure(repo, args, result)
  return { status: 'conflicts', conflicted }
}

/** `stash@{N}` for a 0-based index. */
function stashRef(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new RangeError(`Invalid stash index: ${index}`)
  return `stash@{${index}}`
}

async function readStash(repo: Repo, index: number, sha: string): Promise<Stash> {
  // Parents: the commit the stash was made on, the index state, and untracked files when stashed.
  const [parents, date, subject] = (await repo.text(['log', '-1', '--format=%P%n%ct%n%s', sha])).split('\n')
  return {
    index,
    sha,
    message: subject,
    branch: /^(?:WIP on|On) (.+?): /.exec(subject)?.[1] ?? '',
    baseSha: parents.split(' ')[0],
    date: Number(date) * 1000,
    untracked: parents.split(' ').length > 2,
  }
}

const stashTip = async (repo: Repo): Promise<string> =>
  (await repo.run(['rev-parse', '--verify', '--quiet', 'refs/stash'], { allowFailure: true })).stdout.trim()

function failure(repo: Repo, args: string[], result: RunResult): GitError {
  return new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
}

/** Split NUL-terminated output; no output is an empty list. */
function splitNul(out: string): string[] {
  return out ? (out.endsWith('\0') ? out.slice(0, -1) : out).split('\0') : []
}
