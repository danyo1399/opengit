import { compileCommitSearch } from '../commitSearch'
import type { BranchComparison, Commit, CommitSearchQuery, CompareBranchesOptions, ComparedCommit, LogOptions, Sha } from '../types'
import { GitError, type Repo } from './repo'

// One commit per NUL-terminated record. `%B` comes last so that the newlines
// of a message can never land on a field boundary.
const COMMIT_FORMAT = '%H%x01%P%x01%an%x01%ae%x01%at%x01%cn%x01%ce%x01%ct%x01%B'

/** Walked when no revisions are given: everything the graph shows. */
const ALL_REFS = ['--branches', '--remotes', '--tags', 'HEAD']

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * Commits, most recent first, with every child listed before its parents:
 * a commit is never shown before all of its children.
 */
export async function getLog(repo: Repo, options: LogOptions = {}): Promise<Commit[]> {
  const refs = options.refs ?? ALL_REFS
  const filters = ['log', '-z', '--date-order', `--format=${COMMIT_FORMAT}`, ...filterArgs(options)]
  // `--date-order` never lists a parent before its children, whatever the
  // commit timestamps say; the default order only sorts by them.
  const out = await runLog(repo, (walked) => [...filters, ...walked, '--', ...(options.paths ?? [])], refs)
  return parseCommits(out)
}

/** The `git log` options that limit and filter a walk. */
function filterArgs(options: LogOptions): string[] {
  const args: string[] = []
  if (options.limit !== undefined) args.push(`--max-count=${options.limit}`)
  if (options.skip) args.push(`--skip=${options.skip}`)
  // The `--option=value` form keeps a value that happens to start with a dash.
  if (options.author) args.push(`--author=${options.author}`)
  if (options.message) args.push(`--grep=${options.message}`)
  if (options.since) args.push(`--since=${options.since}`)
  if (options.until) args.push(`--until=${options.until}`)
  if (options.noMerges) args.push('--no-merges')
  if (options.firstParent) args.push('--first-parent')
  return args
}

/**
 * Commits that changed a file, most recent first, following renames; an
 * unborn branch has no history. `getFileHistory` in the diff module is the
 * public form of this.
 */
export async function followFile(repo: Repo, path: string, rev?: string, limit?: number): Promise<Commit[]> {
  const out = await runLog(
    repo,
    (walked) => [
      'log',
      '-z',
      '--follow',
      `--format=${COMMIT_FORMAT}`,
      ...(limit !== undefined ? [`--max-count=${limit}`] : []),
      ...walked,
      '--',
      path,
    ],
    [rev ?? 'HEAD'],
  )
  return parseCommits(out)
}

/**
 * Run a `git log` command over `refs`. Git refuses the whole command when a
 * single revision does not resolve, such as `HEAD` on an unborn branch or a
 * stash dropped since it was listed. The revisions that do not resolve are
 * then left out and the command run once more. Without any revision or
 * selector there is nothing to walk either.
 */
async function runLog(repo: Repo, build: (refs: readonly string[]) => string[], refs: readonly string[]): Promise<string> {
  try {
    return (await repo.run(build(refs))).stdout
  } catch (error) {
    if (!(error instanceof GitError)) throw error
    const kept = await resolvable(repo, refs)
    // Nothing was dropped, so the command failed for another reason.
    if (kept.length === refs.length) throw error
    return kept.length > 0 ? (await repo.run(build(kept))).stdout : ''
  }
}

/**
 * `refs` without the revisions git cannot resolve. Flags such as
 * `--branches` always apply.
 */
async function resolvable(repo: Repo, refs: readonly string[]): Promise<string[]> {
  // When git cannot even name the repository, the command failed for another
  // reason than a revision: nothing is dropped and that failure is reported.
  if ((await repo.run(['rev-parse', '--git-dir'], { allowFailure: true })).exitCode !== 0) return [...refs]
  const checks = await Promise.all(
    refs.map(async (ref) => {
      if (ref.startsWith('-')) return true
      const probe = await repo.run(['rev-list', '--max-count=1', '--quiet', '--end-of-options', ref], { allowFailure: true })
      return probe.exitCode === 0
    }),
  )
  return refs.filter((_, index) => checks[index])
}

/** Parse a single NUL-delimited record emitted by `git log -z --format=<COMMIT_FORMAT>`. */
function parseCommitRecord(record: string): Commit | null {
  if (record === '') return null
  // The message follows the eighth separator; anything after it is message too.
  const fields: string[] = []
  let at = 0
  while (fields.length < 8) {
    const separator = record.indexOf('\x01', at)
    if (separator < 0) break
    fields.push(record.slice(at, separator))
    at = separator + 1
  }
  const [sha = '', parents = '', authorName = '', authorEmail = '', authorTime = '', committerName = '', committerEmail = '', committerTime = ''] = fields
  if (fields.length < 8 || !FULL_SHA.test(sha)) return null
  const message = record.slice(at).trim()
  const newline = message.indexOf('\n')
  return {
    sha,
    parents: parents === '' ? [] : parents.split(' '),
    author: { name: authorName, email: authorEmail },
    authorDate: Number(authorTime) * 1000,
    committer: { name: committerName, email: committerEmail },
    commitDate: Number(committerTime) * 1000,
    message,
    // A message with CRLF line endings leaves its carriage return at the end of the first line.
    summary: (newline < 0 ? message : message.slice(0, newline)).replace(/\r$/, ''),
    body: newline < 0 ? '' : message.slice(newline + 1).trim(),
  }
}

/**
 * Parse the output of `git log -z --format=<COMMIT_FORMAT>`. Messages are
 * verbatim, so they may end without a newline or with blank lines.
 */
function parseCommits(out: string): Commit[] {
  const commits: Commit[] = []
  for (const record of out.split('\0')) {
    const commit = parseCommitRecord(record)
    if (commit) commits.push(commit)
  }
  return commits
}

/** A single commit by sha, ref or revision expression; null when it does not resolve. */
export async function getCommit(repo: Repo, rev: string): Promise<Commit | null> {
  const out = await repo.run(['log', '-z', '-1', `--format=${COMMIT_FORMAT}`, '--end-of-options', rev], { allowFailure: true })
  return out.exitCode === 0 ? (parseCommits(out.stdout)[0] ?? null) : null
}

/**
 * One commit as a patch in the mailbox form `git am` applies: author, date and
 * message, then its changes, binary files included.
 */
export async function formatPatch(repo: Repo, rev: string): Promise<string> {
  return (await repo.run(['format-patch', '-1', '--stdout', '--binary', '--end-of-options', rev])).stdout
}

/** Resolve a revision expression to a full sha; null when it does not resolve. */
export async function revParse(repo: Repo, rev: string): Promise<Sha | null> {
  const out = await repo.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { allowFailure: true })
  const sha = out.stdout.trim()
  return out.exitCode === 0 && FULL_SHA.test(sha) ? sha : null
}

/** True when `ancestor` is an ancestor of (or equal to) `descendant`. */
export async function isAncestor(repo: Repo, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await repo.run(['merge-base', '--is-ancestor', '--end-of-options', ancestor, descendant])
    return true
  } catch (error) {
    // Exit code 1 is the answer "no"; anything else is a failed command.
    if (error instanceof GitError && error.exitCode === 1) return false
    throw error
  }
}

/** Best common ancestor of two revisions; null when the histories are unrelated. */
export async function mergeBase(repo: Repo, a: string, b: string): Promise<Sha | null> {
  try {
    return (await repo.run(['merge-base', '--end-of-options', a, b])).stdout.trim()
  } catch (error) {
    // Exit code 1 means there is no common ancestor.
    if (error instanceof GitError && error.exitCode === 1) return null
    throw error
  }
}

/** Shas in a range such as `main..feature`, most recent first. */
export async function listRevRange(repo: Repo, range: string, options: { noMerges?: boolean } = {}): Promise<Sha[]> {
  const out = await repo.run(['rev-list', ...(options.noMerges ? ['--no-merges'] : []), '--end-of-options', range])
  return out.stdout.split('\n').filter((sha) => sha !== '')
}

/** Search commit messages, authors, emails and shas; most recent first. */
export async function searchCommits(repo: Repo, query: CommitSearchQuery): Promise<Commit[]> {
  if (query.refs !== undefined && query.refs.length === 0) return []
  const expr = query.query?.trim() ?? ''
  const commits = new Map<Sha, Commit>()
  const walkedRefs = query.refs ?? ['--all']

  if (expr !== '') {
    const compiled = compileCommitSearch(expr, { regex: query.regex })
    if (compiled.error) {
      throw new Error(`Invalid regular expression: ${compiled.error}`)
    }
    const structured = filterArgs({
      author: query.author,
      message: query.text,
      since: query.since,
      until: query.until,
    })
    const out = await runLog(
      repo,
      (walked) => [
        'log',
        '-z',
        '--date-order',
        ...walked,
        ...(query.author || query.text ? ['--regexp-ignore-case', '--fixed-strings'] : []),
        `--format=${COMMIT_FORMAT}`,
        ...structured,
      ],
      walkedRefs,
    )
    let at = 0
    while (at < out.length) {
      const end = out.indexOf('\0', at)
      const record = end < 0 ? out.slice(at) : out.slice(at, end)
      at = end < 0 ? out.length : end + 1
      const commit = parseCommitRecord(record)
      if (commit && compiled.matches(commit)) commits.set(commit.sha, commit)
    }
    if (!query.refs && !query.regex && !query.text && !query.author && !query.since && !query.until && /^[0-9a-f]{4,64}$/i.test(expr)) {
      for (const commit of await commitsWithPrefix(repo, expr)) commits.set(commit.sha, commit)
    }
    if (!query.refs) {
      for (const commit of await commitsWithPrefix(repo, query.sha)) commits.set(commit.sha, commit)
    }
    return [...commits.values()].sort((a, b) => b.commitDate - a.commitDate).slice(0, query.limit ?? Infinity)
  }

  if (query.text || query.author || query.since || query.until) {
    const out = await runLog(
      repo,
      (walked) => [
        'log',
        '-z',
        '--date-order',
        ...walked,
        '--regexp-ignore-case',
        // Searched text is literal: a bracket typed into a search box is not a regex.
        '--fixed-strings',
        `--format=${COMMIT_FORMAT}`,
        ...filterArgs({ limit: query.limit, author: query.author, message: query.text, since: query.since, until: query.until }),
      ],
      walkedRefs,
    )
    for (const commit of parseCommits(out)) commits.set(commit.sha, commit)
  }
  if (!query.refs) {
    for (const commit of await commitsWithPrefix(repo, query.sha)) commits.set(commit.sha, commit)
  }
  // Both lookups already come most recent first; the stable sort keeps that for equal dates.
  return [...commits.values()].sort((a, b) => b.commitDate - a.commitDate).slice(0, query.limit ?? Infinity)
}

/** Walk one side of a symmetric difference with `--cherry-mark` so each commit keeps both side ownership and patch-id status. */
async function walkComparedSide(
  repo: Repo,
  baseSha: Sha,
  compareSha: Sha,
  side: 'left' | 'right',
  limit: number,
): Promise<{ commits: ComparedCommit[]; truncated: boolean }> {
  const maxCount = limit > 0 ? [`--max-count=${limit + 1}`] : []
  const out = await repo.run([
    'log',
    '-z',
    side === 'left' ? '--left-only' : '--right-only',
    '--cherry-mark',
    '--date-order',
    ...maxCount,
    `--format=%m%x01${COMMIT_FORMAT}`,
    '--end-of-options',
    `${baseSha}...${compareSha}`,
  ])
  const parsed: ComparedCommit[] = []
  for (const record of out.stdout.split('\0')) {
    if (record === '') continue
    const sep = record.indexOf('\x01')
    if (sep < 0) continue
    const mark = record.slice(0, sep)
    const commit = parseCommitRecord(record.slice(sep + 1))
    if (commit) parsed.push({ ...commit, applied: mark === '=' })
  }
  const truncated = limit > 0 && parsed.length > limit
  return { commits: truncated ? parsed.slice(0, limit) : parsed, truncated }
}

/**
 * Two-way commit comparison between `base` and `compare`.
 * Marks rebased or cherry-picked commits whose patch-id is already present on the other branch as `applied: true`.
 */
export async function compareBranches(
  repo: Repo,
  base: string,
  compare: string,
  options: CompareBranchesOptions = {},
): Promise<BranchComparison> {
  const [baseSha, compareSha] = await Promise.all([revParse(repo, base), revParse(repo, compare)])
  if (baseSha === null) {
    throw new GitError(`not a commit: ${base}`, ['rev-parse', '--verify', base], 128, '', '', repo.rootDir)
  }
  if (compareSha === null) {
    throw new GitError(`not a commit: ${compare}`, ['rev-parse', '--verify', compare], 128, '', '', repo.rootDir)
  }
  if (baseSha === compareSha) {
    return {
      base,
      compare,
      baseSha,
      compareSha,
      mergeBase: baseSha,
      ahead: [],
      behind: [],
      aheadTruncated: false,
      behindTruncated: false,
    }
  }
  const limit = options.limit === undefined ? 500 : Math.max(0, Math.trunc(options.limit))
  const [commonBase, aheadResult, behindResult] = await Promise.all([
    mergeBase(repo, baseSha, compareSha),
    walkComparedSide(repo, baseSha, compareSha, 'right', limit),
    walkComparedSide(repo, baseSha, compareSha, 'left', limit),
  ])
  return {
    base,
    compare,
    baseSha,
    compareSha,
    mergeBase: commonBase,
    ahead: aheadResult.commits,
    behind: behindResult.commits,
    aheadTruncated: aheadResult.truncated,
    behindTruncated: behindResult.truncated,
  }
}

/**
 * Commits whose object name starts with an abbreviation of at least four
 * digits, the shortest git accepts. Anything else is not a sha and finds nothing.
 */
async function commitsWithPrefix(repo: Repo, prefix: string | undefined): Promise<Commit[]> {
  if (prefix === undefined || !/^[0-9a-f]{4,64}$/i.test(prefix)) return []
  // Lists every object with that name, whatever its type.
  const objects = (await repo.run(['rev-parse', `--disambiguate=${prefix.toLowerCase()}`])).stdout.split('\n').filter((oid) => oid !== '')
  if (objects.length === 0) return []
  const types = await repo.run(['cat-file', '--batch-check'], { input: `${objects.join('\n')}\n` })
  const commits: string[] = []
  for (const line of types.stdout.split('\n')) {
    const [oid = '', type = ''] = line.split(' ')
    if (type === 'commit') commits.push(oid)
  }
  if (commits.length === 0) return []
  const out = await repo.run(['log', '-z', '--no-walk=unsorted', `--format=${COMMIT_FORMAT}`, '--end-of-options', ...commits])
  return parseCommits(out.stdout)
}
