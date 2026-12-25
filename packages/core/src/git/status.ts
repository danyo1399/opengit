import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { FileChange, FileChangeKind, Head, StatusCode, WorkingTreeStatus } from '../types'
import { GitError, type Repo } from './repo'
import { revParse } from './log'

/**
 * Working tree status: HEAD, branch tracking summary and every staged,
 * unstaged, untracked and conflicted file. Untracked files are listed
 * individually (never collapsed into directories).
 */
export async function getStatus(repo: Repo): Promise<WorkingTreeStatus> {
  const out = await repo.run(['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'])
  return parseStatus(out.stdout)
}

/**
 * Working tree status for a worktree directory without spawning `openRepo` first.
 * Returns `null` when `dir` is missing or not a git worktree.
 */
export async function getStatusAt(repo: Repo, dir: string): Promise<WorkingTreeStatus | null> {
  const [dirStat, gitStat] = await Promise.all([
    fs.stat(dir).catch(() => null),
    fs.stat(path.join(dir, '.git')).catch(() => null),
  ])
  if (!dirStat?.isDirectory() || !gitStat) return null
  const args =
    dir === repo.rootDir
      ? ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']
      : ['-C', dir, 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']
  const out = await repo.run(args, { allowFailure: true })
  if (out.exitCode !== 0) {
    if (
      /not a git repository|gitfile does not point to a valid repository|cannot change to/i.test(
        out.stderr,
      ) ||
      !(await fs.stat(dir).catch(() => null))?.isDirectory()
    ) {
      return null
    }
    throw new GitError(
      (out.stderr || out.stdout).trim() || `git exited with code ${out.exitCode}`,
      args,
      out.exitCode,
      out.stdout,
      out.stderr,
      dir,
    )
  }
  return parseStatus(out.stdout)
}

interface BranchHeader {
  oid?: string
  name?: string
  upstream?: string
  ahead: number
  behind: number
  /** `# branch.ab` is printed unless the upstream ref is gone. */
  counted: boolean
}

/**
 * Parse `git status --porcelain=v2 -z --branch`. Records are NUL-terminated;
 * the `# branch.*` headers come first, then one record per path:
 * `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`, `2 ... <path>\0<origPath>`
 * (rename/copy), `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
 * (unmerged: one more mode and hash than the ordinary form) and `? <path>`.
 * `.` stands for unchanged where the v1 format has a space.
 */
function parseStatus(out: string): WorkingTreeStatus {
  const header: BranchHeader = { ahead: 0, behind: 0, counted: false }
  const files: FileChange[] = []
  const records = out.split('\0')
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record === '') continue
    if (record.startsWith('# branch.')) {
      readHeader(record, header)
      continue
    }
    const type = record[0]
    if (type === '?') {
      files.push(makeChange(record.slice(2), '?', '?'))
      continue
    }
    // Fields before the path: type, `XY`, `<sub>`, then the modes and hashes
    // (one mode/hash pair more for unmerged entries, a score for renames).
    const leading = type === '1' ? 8 : type === '2' ? 9 : type === 'u' ? 10 : -1
    if (leading < 0) continue
    // The path is last and may contain spaces, so it is taken whole.
    const fields = splitFields(record, leading)
    const path = fields.pop() ?? ''
    const codes = fields[1] ?? ''
    // For `2` records the original path follows as its own record.
    const originalPath = type === '2' ? records[++i] : undefined
    files.push(makeChange(path, code(codes[0]), code(codes[1]), originalPath, fields[2], type === 'u'))
  }
  return buildStatus(header, files)
}

/**
 * The first `count` space-separated fields of `text`, followed by everything
 * after them. `String.split` cannot do this: its limit drops the remainder.
 */
function splitFields(text: string, count: number): string[] {
  const fields: string[] = []
  let at = 0
  for (let i = 0; i < count; i++) {
    const space = text.indexOf(' ', at)
    if (space < 0) break
    fields.push(text.slice(at, space))
    at = space + 1
  }
  fields.push(text.slice(at))
  return fields
}

const KNOWN_CODES = ' MADRCTU?!'

/** A status code; `.` and anything but the known letters count as unchanged. */
function code(letter: string | undefined): StatusCode {
  return letter !== undefined && letter !== '.' && KNOWN_CODES.includes(letter) ? (letter as StatusCode) : ' '
}

/** Read one `# branch.<key> <value>` line. */
function readHeader(record: string, header: BranchHeader): void {
  const space = record.indexOf(' ', 2)
  if (space < 0) return
  const key = record.slice(2, space)
  const value = record.slice(space + 1)
  if (key === 'branch.oid') header.oid = value
  else if (key === 'branch.head') header.name = value
  else if (key === 'branch.upstream') header.upstream = value
  else if (key === 'branch.ab') {
    const match = /^\+(\d+) -(\d+)$/.exec(value)
    if (match) {
      header.ahead = Number(match[1])
      header.behind = Number(match[2])
      header.counted = true
    }
  }
}

/**
 * Build a `FileChange` from the two status codes. `x` is the index status and
 * `y` the working tree status.
 */
function makeChange(path: string, x: StatusCode, y: StatusCode, originalPath?: string, sub = 'N...', unmerged = false): FileChange {
  const change: FileChange = {
    path,
    indexStatus: x,
    worktreeStatus: y,
    kind: kindOf(x, y),
    staged: false,
    unstaged: false,
    untracked: false,
    conflicted: false,
  }
  if (originalPath !== undefined) change.originalPath = originalPath
  if (sub.startsWith('S')) {
    // `S<C><M><U>`: a different commit is checked out, tracked content or
    // untracked content differs.
    change.submodule = { modified: sub[1] === 'C' || sub[2] === 'M', untracked: sub[3] === 'U' }
  }
  if (unmerged) {
    change.kind = 'conflicted'
    change.conflicted = true
  } else if (x === '?' && y === '?') {
    change.kind = 'untracked'
    change.untracked = true
  } else {
    change.staged = x !== ' '
    change.unstaged = y !== ' '
  }
  return change
}

/** The kind of an ordinary change: renames and copies win, then the most significant code. */
function kindOf(x: StatusCode, y: StatusCode): FileChangeKind {
  if (x === 'R') return 'renamed'
  if (x === 'C') return 'copied'
  const codes = x + y
  if (codes.includes('A')) return 'added'
  if (codes.includes('D')) return 'deleted'
  if (codes.includes('T')) return 'typechange'
  if (codes.includes('U')) return 'conflicted'
  return 'modified'
}

function buildStatus(header: BranchHeader, files: FileChange[]): WorkingTreeStatus {
  const detached = header.name === '(detached)'
  const unborn = header.oid === '(initial)'
  const name = (header.name ?? '').replace(/^refs\/heads\//, '')
  let head: Head
  if (detached) head = { type: 'detached', sha: header.oid ?? '' }
  else if (unborn || header.oid === undefined) head = { type: 'unborn', name }
  else head = { type: 'branch', name, sha: header.oid }

  const status: WorkingTreeStatus = {
    head,
    files,
    clean: files.length === 0,
    stagedCount: files.filter((file) => file.staged).length,
    unstagedCount: files.filter((file) => file.unstaged).length,
    untrackedCount: files.filter((file) => file.untracked).length,
    conflictCount: files.filter((file) => file.conflicted).length,
  }
  // Detached HEAD has no branch to track. An unborn branch is reported with its
  // name and zero counts; its upstream is configured but cannot be compared.
  if (!detached) {
    status.branch = {
      name,
      ahead: unborn ? 0 : header.ahead,
      behind: unborn ? 0 : header.behind,
      // The upstream ref no longer exists when it is named but not counted.
      gone: !unborn && header.upstream !== undefined && !header.counted,
    }
    if (header.upstream !== undefined) status.branch.upstream = header.upstream
  }
  return status
}

/**
 * Every file of the repository: without `rev`, the working tree's tracked files and untracked ones
 * not ignored; with `rev`, the files in that commit's tree.
 */
export async function listFiles(repo: Repo, rev?: string): Promise<string[]> {
  if (rev !== undefined) {
    const sha = await revParse(repo, rev)
    if (sha === null) throw new GitError(`not a commit: ${rev}`, ['rev-parse', '--verify', rev], 128, '', '', repo.rootDir)
    const out = await repo.run(['ls-tree', '-r', '-z', '--name-only', '--full-tree', sha])
    return out.stdout.split('\0').filter(Boolean)
  }
  if (repo.isBare) return []
  const out = await repo.run(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  // A file both staged and changed, or in conflict, is listed once per entry.
  return [...new Set(out.stdout.split('\0').filter(Boolean))]
}
