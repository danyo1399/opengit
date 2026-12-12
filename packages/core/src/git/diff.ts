import { Buffer } from 'node:buffer'
import pathModule from 'node:path'
import type {
  BlameLine,
  BlobContent,
  Commit,
  CommitDiffOptions,
  DiffFilter,
  DiffKind,
  DiffLineType,
  FileContent,
  FileDiff,
  Hunk,
  Sha,
  TextSearchMatch,
  TextSearchOptions,
} from '../types'
import { GitError, type Repo } from './repo'
import { followFile, revParse } from './log'

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
// Git abbreviates the id of a missing side to `0000000`.
const ZERO_ID = /^0+$/

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico', 'avif', 'tif', 'tiff'])

/** Image formats a browser can show. SVG is text and diffs as such. */
function isImage(path: string): boolean {
  const dot = path.lastIndexOf('.')
  return dot >= 0 && IMAGE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())
}

/** A pathspec that matches exactly this path, whatever characters it holds. */
const literal = (path: string): string => `:(literal)${path}`

/** `--` followed by pathspecs for the paths given, or nothing when there are none. */
function literalPaths(paths: readonly (string | undefined)[] = []): string[] {
  const given = paths.filter((path): path is string => path !== undefined && path !== '')
  return given.length > 0 ? ['--', ...given.map(literal)] : []
}

/** The `git diff` command that shows a change. */
function diffArgs(revisions: string[], filter: DiffFilter): string[] {
  return [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    // Empty prefixes leave the bare path on the `---` and `+++` lines.
    '--src-prefix=',
    '--dst-prefix=',
    // Rename detection is left to `diff.renames`, as the status leaves it, so
    // that both show the same change.
    `--unified=${Math.max(0, Math.trunc(filter.contextLines ?? 3))}`,
    ...(filter.ignoreWhitespace ? ['-w'] : []),
    ...revisions,
    ...literalPaths([...(filter.paths ?? []), filter.path]),
  ]
}

async function runDiff(repo: Repo, revisions: string[], filter: DiffFilter): Promise<FileDiff[]> {
  const out = (await repo.run(diffArgs(revisions, filter))).stdout
  // The output ends with a newline, except after a hunk line that lacks one.
  return parseDiff(out.endsWith('\n') ? out.slice(0, -1) : out, filter.maxBytes)
}

const emptyTrees = new WeakMap<Repo, Promise<string>>()

/** The id of the empty tree, which depends on the object format of the repository. */
function emptyTree(repo: Repo): Promise<string> {
  let id = emptyTrees.get(repo)
  if (id === undefined) emptyTrees.set(repo, (id = repo.text(['hash-object', '-t', 'tree', '--stdin'])))
  return id
}

/**
 * Changes in the working tree:
 * - `unstaged`: index vs working tree
 * - `staged`: HEAD vs index
 * - `worktree`: HEAD vs working tree
 */
export async function diffWorkingTree(repo: Repo, kind: DiffKind, filter: DiffFilter = {}): Promise<FileDiff[]> {
  if (kind === 'staged') return runDiff(repo, ['--cached'], filter)
  if (kind === 'unstaged') return runDiff(repo, [], filter)
  // On an unborn branch nothing is committed yet, so the working tree is compared with an empty tree.
  const base = (await revParse(repo, 'HEAD')) === null ? await emptyTree(repo) : 'HEAD'
  return runDiff(repo, [base], filter)
}

/**
 * The working tree compared with a commit: every change since it, committed or not.
 * Untracked files are left out, as git leaves them out of every diff.
 */
export async function diffAgainstWorkingTree(repo: Repo, rev: string, filter: DiffFilter = {}): Promise<FileDiff[]> {
  // The resolved id is passed on, never the revision as it was given: it could pass for an option.
  const sha = await revParse(repo, rev)
  if (sha === null) throw new GitError(`not a commit: ${rev}`, ['rev-parse', '--verify', rev], 128, '', '', repo.rootDir)
  return runDiff(repo, [sha], filter)
}

/** Changes a commit introduced. */
export async function diffCommit(repo: Repo, sha: string, options: CommitDiffOptions = {}): Promise<FileDiff[]> {
  // `<commit> <parent>…`: a merge has several parents, the first commit none.
  const [commit = '', ...parents] = (await repo.text(['rev-list', '--max-count=1', '--parents', '--end-of-options', sha])).split(' ')
  const parent = options.parent === undefined ? parents[0] : parents[options.parent]
  if (parent === undefined && parents.length > 0) throw new Error(`commit ${sha} has no parent ${options.parent}`)
  // The resolved ids are passed on, never the revision as it was given.
  return runDiff(repo, [parent ?? (await emptyTree(repo)), commit], options)
}

/** Changes between two revisions. */
export async function diffBetween(repo: Repo, from: string, to: string, filter: DiffFilter = {}): Promise<FileDiff[]> {
  // The range form cannot be mistaken for a path, and does without a `from`.
  // It would still be taken for an option if it began with a dash: applied as
  // `--output=<file>`, it would write a file.
  if (from.startsWith('-')) throw new GitError(`not a revision: ${from}`, diffArgs([`${from}..${to}`], filter), 128, '', '', repo.rootDir)
  return runDiff(repo, [`${from}..${to}`], filter)
}

/**
 * An untracked file as an addition: all of its lines, and the mode it would be
 * added with. Git leaves untracked files out of every diff, so the file is
 * compared with nothing. Nothing is returned for a path that is not a plain file.
 */
export async function diffUntracked(repo: Repo, path: string, options: { maxBytes?: number } = {}): Promise<FileDiff[]> {
  // The path is absolute, so a name beginning with a dash cannot pass for an option.
  const args = [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=',
    '--dst-prefix=',
    '--no-index',
    '--',
    '/dev/null',
    pathModule.resolve(repo.rootDir, path),
  ]
  const result = await repo.run(args, { allowFailure: true })
  // Git exits with 1 when the two sides differ, as they do for any file with content.
  if (result.exitCode > 1) {
    throw new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
  }
  const out = result.stdout
  const files = parseDiff(out.endsWith('\n') ? out.slice(0, -1) : out, options.maxBytes)
  // Git names the file by the path it was given.
  return files.map((file) => ({ ...file, path, oldPath: path }))
}

/**
 * Build a unified patch for working-tree changes under `paths`, suitable for
 * saving to a `.patch` file and applying with `git apply`. Includes untracked
 * files when `kind` is `'unstaged'` or `'worktree'`.
 */
export async function workingTreePatch(repo: Repo, kind: DiffKind, paths: readonly string[]): Promise<string> {
  if (paths.length === 0) return ''
  const base = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--binary', '--src-prefix=a/', '--dst-prefix=b/']
  if (kind === 'staged') {
    return (await repo.run([...base, '--cached', ...literalPaths(paths)])).stdout
  }

  const trackedArgs =
    kind === 'worktree'
      ? [...base, (await revParse(repo, 'HEAD')) === null ? await emptyTree(repo) : 'HEAD', ...literalPaths(paths)]
      : [...base, ...literalPaths(paths)]
  const chunks: string[] = []
  const trackedOut = (await repo.run(trackedArgs)).stdout
  if (trackedOut) chunks.push(trackedOut)

  const untrackedOut = (await repo.run(['ls-files', '--others', '--exclude-standard', '-z', ...literalPaths(paths)])).stdout
  const untracked = untrackedOut.split('\0').filter((entry) => entry !== '' && !entry.endsWith('/'))
  for (const file of untracked) {
    const args = [...base, '--no-index', '--', '/dev/null', file]
    const result = await repo.run(args, { allowFailure: true })
    if (result.exitCode > 1) {
      throw new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
    }
    if (result.stdout) chunks.push(result.stdout)
  }

  let combined = ''
  for (const chunk of chunks) {
    if (combined !== '' && !combined.endsWith('\n')) combined += '\n'
    combined += chunk
  }
  return combined
}

// ---------------------------------------------------------------------------
// Parsing the unified diff
// ---------------------------------------------------------------------------

/** What the header of one file's patch says about it. */
interface FileHeader {
  oldPath?: string
  newPath?: string
  oldMode?: string
  newMode?: string
  oldSha?: string
  newSha?: string
  similarity?: number
  change?: 'added' | 'deleted' | 'renamed' | 'copied'
  binary: boolean
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/

/** Parse `git diff --src-prefix= --dst-prefix=`. */
function parseDiff(text: string, maxBytes?: number): FileDiff[] {
  const lines = text.split('\n')
  const files: FileDiff[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined ')) {
      // A combined diff sets an unmerged path against both of its parents at
      // once, with two-letter line prefixes. Its hunks are not shown.
      const end = until(lines, i + 1)
      const binary = lines.slice(i + 1, end).some((header) => header.startsWith('Binary files'))
      files.push(unmerged(unquotePath(line.slice(line.indexOf(' ', 6) + 1)), binary))
      i = end
    } else if (line.startsWith('* Unmerged path ')) {
      files.push(unmerged(unquotePath(line.slice('* Unmerged path '.length)), false))
      i++
    } else if (line.startsWith('diff --git ')) {
      i = parseFile(lines, i, files, maxBytes)
    } else i++
  }
  return joinTypeChanges(files)
}

function unmerged(path: string, binary: boolean): FileDiff {
  return { path, oldPath: path, status: 'unmerged', binary, additions: 0, deletions: 0, hunks: [], isImage: isImage(path), truncated: false }
}

/** Index of the first line that starts another file's patch, or of the end. */
function until(lines: string[], from: number): number {
  // Hunk lines start with a space, `+`, `-` or `\`, so they never look like a header.
  for (let i = from; i < lines.length; i++) {
    if (lines[i].startsWith('diff --') || lines[i].startsWith('* Unmerged path ')) return i
  }
  return lines.length
}

/** Read one file's patch from its `diff --git` line. Returns the index of the line after it. */
function parseFile(lines: string[], start: number, files: FileDiff[], maxBytes?: number): number {
  const [oldPath, newPath] = namePair(lines[start].slice('diff --git '.length), ' ') ?? []
  const header: FileHeader = { oldPath, newPath, binary: false }
  let i = start + 1
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('old mode ')) header.oldMode = line.slice(9)
    else if (line.startsWith('new mode ')) header.newMode = line.slice(9)
    else if (line.startsWith('new file mode ')) {
      header.change = 'added'
      header.newMode = line.slice(14)
    } else if (line.startsWith('deleted file mode ')) {
      header.change = 'deleted'
      header.oldMode = line.slice(18)
    } else if (line.startsWith('rename from ')) {
      header.change = 'renamed'
      header.oldPath = unquotePath(line.slice(12))
    } else if (line.startsWith('rename to ')) header.newPath = unquotePath(line.slice(10))
    else if (line.startsWith('copy from ')) {
      header.change = 'copied'
      header.oldPath = unquotePath(line.slice(10))
    } else if (line.startsWith('copy to ')) header.newPath = unquotePath(line.slice(8))
    else if (line.startsWith('similarity index ')) header.similarity = Number(line.slice(17, -1))
    else if (line.startsWith('dissimilarity index ')) continue
    else if (line.startsWith('index ')) readIndexLine(line, header)
    // The body of a binary patch is not text: everything up to the next file is skipped.
    else if (line === 'GIT binary patch') return finish(until(lines, i + 1), files, header, [], false)
    else if (line.startsWith('Binary files ')) {
      header.binary = true
      const names = namePair(line.slice('Binary files '.length, -' differ'.length), ' and ')
      header.oldPath ??= names?.[0]
      header.newPath ??= names?.[1]
      return finish(i + 1, files, header, [], false)
    } else break
  }

  // `---` and `+++` name the two sides; `/dev/null` is a side that does not exist.
  if (lines[i]?.startsWith('--- ')) {
    const oldLabel = labelPath(lines[i])
    const hasNewLabel = lines[i + 1]?.startsWith('+++ ') === true
    const newLabel = hasNewLabel ? labelPath(lines[i + 1]) : undefined
    if (oldLabel !== undefined && oldLabel !== '/dev/null') header.oldPath ??= oldLabel
    if (newLabel !== undefined && newLabel !== '/dev/null') header.newPath ??= newLabel
    i += hasNewLabel ? 2 : 1
  }

  const hunks: Hunk[] = []
  let bytes = 0
  let truncated = false
  while (!truncated && lines[i]?.startsWith('@@ ')) {
    const match = HUNK_HEADER.exec(lines[i])
    if (!match) break
    const hunk: Hunk = {
      oldStart: Number(match[1]),
      oldLines: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newLines: match[4] === undefined ? 1 : Number(match[4]),
      lines: [],
    }
    if (match[5] !== undefined) hunk.section = match[5]
    let old = hunk.oldStart
    let next = hunk.newStart
    // The header says how many lines of each side follow; that ends the hunk.
    let oldLeft = hunk.oldLines
    let newLeft = hunk.newLines
    i++
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const line = lines[i]
      const marker = line[0]
      // `\ No newline at end of file` belongs to the line before it.
      if (marker === '\\') {
        const previous = hunk.lines.at(-1)
        if (previous) previous.noNewline = true
        i++
        continue
      }
      // With diff.suppressBlankEmpty an empty context line has no leading space.
      const type: DiffLineType | undefined =
        marker === ' ' || line === '' ? 'context' : marker === '+' ? 'insert' : marker === '-' ? 'delete' : undefined
      if (type === undefined) break
      bytes += Buffer.byteLength(line) + 1
      // The rest of this file's diff is left out once it is too large.
      if (maxBytes !== undefined && bytes > maxBytes) {
        truncated = true
        break
      }
      hunk.lines.push({
        type,
        oldLineNumber: type === 'insert' ? null : old++,
        newLineNumber: type === 'delete' ? null : next++,
        text: line.slice(1),
        noNewline: false,
      })
      if (type !== 'insert') oldLeft--
      if (type !== 'delete') newLeft--
      i++
    }
    // The newline marker of a hunk's last line comes after the counted lines.
    while (!truncated && lines[i]?.startsWith('\\')) {
      const previous = hunk.lines.at(-1)
      if (previous) previous.noNewline = true
      i++
    }
    hunks.push(hunk)
  }
  // What is left of a cut-off diff belongs to this file still.
  return finish(truncated ? until(lines, i) : i, files, header, hunks, truncated)
}

/** Add the file read so far to `files`. */
function finish(next: number, files: FileDiff[], header: FileHeader, hunks: Hunk[], truncated: boolean): number {
  const path = header.newPath ?? header.oldPath ?? ''
  const file: FileDiff = {
    path,
    oldPath: header.oldPath ?? path,
    status: header.change ?? 'modified',
    binary: header.binary,
    additions: hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === 'insert').length, 0),
    deletions: hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line.type === 'delete').length, 0),
    hunks,
    isImage: isImage(path),
    truncated,
  }
  if (header.oldMode !== undefined) file.oldMode = header.oldMode
  if (header.newMode !== undefined) file.newMode = header.newMode
  if (header.oldSha !== undefined) file.oldSha = header.oldSha
  if (header.newSha !== undefined) file.newSha = header.newSha
  if (header.similarity !== undefined) file.similarity = header.similarity
  files.push(file)
  return next
}

/** `index <old>..<new>[ <mode>]`: the blob ids, and the mode when both sides share it. */
function readIndexLine(line: string, header: FileHeader): void {
  const [ids = '', mode] = line.slice(6).split(' ')
  const [oldSha = '', newSha = ''] = ids.split('..')
  // An added file has no old blob and a deleted one no new blob.
  if (!ZERO_ID.test(oldSha)) header.oldSha = oldSha
  if (!ZERO_ID.test(newSha)) header.newSha = newSha
  // An addition has no old mode and a deletion no new one; a rename keeps the shared mode.
  if (mode !== undefined && header.change !== 'added' && header.change !== 'deleted') {
    header.oldMode ??= mode
    header.newMode ??= mode
  }
}

/**
 * The two names of a header line such as `diff --git <a> <b>` or `Binary
 * files <a> and <b> differ`. Unquoted names are not marked off, so they can
 * only be told apart when both are the same.
 */
function namePair(text: string, separator: string): [string, string] | undefined {
  if (text.startsWith('"')) {
    const first = readPath(text)
    if (!text.startsWith(separator, first.end)) return undefined
    return [first.path, readPath(text, first.end + separator.length).path]
  }
  const width = (text.length - separator.length) / 2
  if (!Number.isInteger(width) || width < 0) return undefined
  const name = text.slice(0, width)
  return text === `${name}${separator}${name}` ? [name, name] : undefined
}

/** The path on a `--- ` or `+++ ` line. A name with a space ends at a tab, which no other line ends with. */
function labelPath(line: string): string {
  const label = line.slice(4)
  return label.startsWith('"') ? unquotePath(label) : label.replace(/\t$/, '')
}

/** Read a `"…"` quoted path from `at`, or else the rest of the text. */
function readPath(text: string, at = 0): { path: string; end: number } {
  if (text[at] !== '"') return { path: text.slice(at), end: text.length }
  let end = at + 1
  while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
  return { path: unquotePath(text.slice(at, end + 1)), end: end + 1 }
}

const ESCAPES: Record<string, number> = { a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '\\': 0x5c, '"': 0x22 }

/**
 * A path as git writes it in a patch header: quoted, with C escapes, when it
 * holds a control character, a quote or a backslash. Escapes stand for bytes
 * of the UTF-8 name.
 */
function unquotePath(text: string): string {
  if (!text.startsWith('"')) return text
  const bytes: number[] = []
  for (let i = 1; i < text.length && text[i] !== '"'; i++) {
    const char = text[i]
    if (char !== '\\') {
      bytes.push(...new TextEncoder().encode(char))
      continue
    }
    const escaped = text[++i]
    if (escaped >= '0' && escaped <= '7') {
      let value = Number(escaped)
      for (let digit = 1; digit < 3 && text[i + 1] >= '0' && text[i + 1] <= '7'; digit++) value = value * 8 + Number(text[++i])
      bytes.push(value)
    } else bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0))
  }
  return new TextDecoder().decode(Uint8Array.from(bytes))
}

/** The kind of file an octal mode describes: regular file, symlink or submodule. */
function fileType(mode: string | undefined): number | undefined {
  return mode === undefined ? undefined : Number.parseInt(mode, 8) & 0o170000
}

/**
 * Git shows a change of file type, such as a file becoming a symlink, as a
 * deletion followed by an addition of the same path. They are one change.
 */
function joinTypeChanges(files: FileDiff[]): FileDiff[] {
  const joined: FileDiff[] = []
  for (const file of files) {
    const previous = joined.at(-1)
    if (file.status === 'added' && previous?.status === 'deleted' && previous.path === file.path && fileType(previous.oldMode) !== fileType(file.newMode)) {
      const change: FileDiff = {
        path: file.path,
        oldPath: file.path,
        status: 'typechange',
        binary: false,
        additions: file.additions,
        deletions: previous.deletions,
        hunks: [...previous.hunks, ...file.hunks],
        isImage: file.isImage,
        truncated: previous.truncated || file.truncated,
      }
      if (previous.oldMode !== undefined) change.oldMode = previous.oldMode
      if (file.newMode !== undefined) change.newMode = file.newMode
      if (previous.oldSha !== undefined) change.oldSha = previous.oldSha
      if (file.newSha !== undefined) change.newSha = file.newSha
      joined[joined.length - 1] = change
      continue
    }
    joined.push(file)
  }
  return joined
}

// ---------------------------------------------------------------------------
// File contents
// ---------------------------------------------------------------------------

/** Bytes of a blob: either a blob id, or a `rev:path` expression. Null when it does not exist. */
export async function readBlob(repo: Repo, blob: string, options: { maxBytes?: number } = {}): Promise<BlobContent | null> {
  // No object name starts with a dash: git would take it for an option.
  const bytes = blob.startsWith('-') ? null : await catBlob(repo, blob)
  if (bytes === null) return null
  const size = bytes.byteLength
  const shown = options.maxBytes === undefined ? size : Math.min(size, Math.max(0, options.maxBytes))
  return {
    size,
    truncated: shown < size,
    // A copy, so that a cut short view does not keep the whole blob alive.
    bytes: new Uint8Array(bytes.subarray(0, shown)),
  }
}

async function catBlob(repo: Repo, object: string): Promise<Uint8Array | null> {
  const out = await repo.run(['cat-file', 'blob', '--', object], { allowFailure: true, encoding: 'buffer' })
  return out.exitCode === 0 ? (out.stdout as unknown as Uint8Array) : null
}

/** Content of a file at a revision; null when the path does not exist there. */
export async function getFileContent(
  repo: Repo,
  rev: string,
  path: string,
  options: { maxBytes?: number } = {},
): Promise<FileContent | null> {
  // An empty revision would name the index instead of a commit.
  if (rev === '') return null
  const blob = await readBlob(repo, `${rev}:${path}`, options)
  if (blob === null) return null
  // Git takes content with a NUL byte for binary.
  const binary = blob.bytes.includes(0)
  return { path, content: binary ? '' : textOf(blob.bytes, blob.truncated), binary, size: blob.size, truncated: blob.truncated }
}

/** Content of a blob by id (or `rev:path`); null when it does not exist. */
export async function getBlobContent(
  repo: Repo,
  blob: string,
  options: { maxBytes?: number } = {},
): Promise<FileContent | null> {
  if (blob === '') return null
  const content = await readBlob(repo, blob, options)
  if (content === null) return null
  const binary = content.bytes.includes(0)
  return {
    path: blob,
    content: binary ? '' : textOf(content.bytes, content.truncated),
    binary,
    size: content.size,
    truncated: content.truncated,
  }
}

/** The text of a blob. One cut short ends on a character boundary. */
function textOf(bytes: Uint8Array, truncated: boolean): string {
  let end = bytes.length
  if (truncated && end > 0) {
    // Walk back over the continuation bytes to the first byte of the last character.
    let first = end - 1
    while (first > 0 && (bytes[first] & 0xc0) === 0x80) first--
    const lead = bytes[first]
    const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
    // The character is incomplete when the cut came apart within it.
    if (end - first < width) end = first
  }
  return new TextDecoder().decode(bytes.subarray(0, end))
}

// ---------------------------------------------------------------------------
// Blame and history
// ---------------------------------------------------------------------------

/** Line-by-line authorship of a file, in the working tree or at a revision. */
export async function blame(repo: Repo, path: string, options: { rev?: string; maxLines?: number } = {}): Promise<BlameLine[]> {
  const limit = options.maxLines === undefined ? Infinity : Math.max(0, Math.trunc(options.maxLines))
  const args = ['blame', '--porcelain']
  // Asking git for the first lines costs less than reading the whole file.
  if (limit > 0 && limit < Infinity) args.push('-L', `1,${limit}`)
  if (options.rev !== undefined) {
    // `git blame` takes a revision that starts with a dash for an option, so
    // it is resolved first and passed on as a sha.
    const sha = await revParse(repo, options.rev)
    if (sha === null) throw new GitError(`no such revision: ${options.rev}`, args, 128, '', '', repo.rootDir)
    args.push(sha)
  }
  const out = await repo.run([...args, '--', path])
  return parseBlame(out.stdout).slice(0, limit)
}

/**
 * Parse `git blame --porcelain`: each line starts with a header naming its
 * commit; the commit's author and summary follow the first line of a run.
 */
function parseBlame(out: string): BlameLine[] {
  const lines: BlameLine[] = []
  let sha = ''
  let number = 0
  let name = ''
  let email = ''
  let time = 0
  let summary = ''
  for (const line of out.split('\n')) {
    // The text of the line follows a tab.
    if (line.startsWith('\t')) {
      lines.push({ sha, line: number, author: { name, email }, authorDate: time * 1000, summary, text: line.slice(1) })
      continue
    }
    const space = line.indexOf(' ')
    if (space < 0) continue
    const key = line.slice(0, space)
    const value = line.slice(space + 1)
    if (key === 'author') name = value
    else if (key === 'author-mail') email = value.replace(/^<|>$/g, '')
    else if (key === 'author-time') time = Number(value)
    else if (key === 'summary') summary = value
    // The header `<sha> <original line> <final line> [<count>]`: the line has its final number.
    else if (COMMIT_ID.test(key)) {
      sha = key
      number = Number(value.split(' ')[1])
    }
  }
  return lines
}

/** Commits that changed a file, most recent first, following renames. */
export async function getFileHistory(repo: Repo, path: string, options: { rev?: string; limit?: number } = {}): Promise<Commit[]> {
  return followFile(repo, path, options.rev, options.limit)
}

// ---------------------------------------------------------------------------
// Text search
// ---------------------------------------------------------------------------

/** Text search across tracked files. */
export async function searchText(repo: Repo, options: TextSearchOptions): Promise<TextSearchMatch[]> {
  // An empty pattern would match every line of every file.
  if (options.text === '') return []
  // `"worktree"` names the working tree, which is the default.
  const rev = options.rev !== undefined && options.rev !== 'worktree' ? options.rev : undefined
  const limit = options.maxMatches ?? 2000
  const paths = (options.paths ?? []).filter((path) => path !== '').map(literal)
  const args = [
    'grep',
    '-n',
    '-I',
    '--column',
    '-z',
    ...(options.caseSensitive ? [] : ['-i']),
    ...(options.wholeWord ? ['-w'] : []),
    // A plain search is literal: a bracket typed into a search box is not a regular expression.
    ...(options.regex ? ['-E'] : ['-F']),
    '-e',
    options.text,
  ]
  // Untracked files exist in the working tree only. After `--end-of-options`
  // a revision is never taken for an option; the pathspecs follow it directly.
  args.push(...(rev ? ['--end-of-options', rev, ...paths] : ['--untracked', ...(paths.length > 0 ? ['--', ...paths] : [])]))
  let out: string
  try {
    out = (await repo.run(args)).stdout
  } catch (error) {
    // Exit code 1 means that nothing matched; anything else is a failed command.
    if (error instanceof GitError && error.exitCode === 1) return []
    throw error
  }
  // Git prints the revision in front of every path.
  return parseGrep(out, rev === undefined ? '' : `${rev}:`).slice(0, Math.max(0, limit))
}

/**
 * Parse `git grep --column -n -z`. Each match is `path`, line and column,
 * each NUL-terminated, followed by the text of the line and a newline.
 */
function parseGrep(out: string, prefix: string): TextSearchMatch[] {
  const matches: TextSearchMatch[] = []
  let at = 0
  while (at < out.length) {
    const pathEnd = out.indexOf('\0', at)
    if (pathEnd < 0) break
    const lineEnd = out.indexOf('\0', pathEnd + 1)
    const columnEnd = lineEnd < 0 ? -1 : out.indexOf('\0', lineEnd + 1)
    if (columnEnd < 0) break
    const textEnd = out.indexOf('\n', columnEnd + 1)
    const path = out.slice(at, pathEnd)
    const text = out.slice(columnEnd + 1, textEnd < 0 ? out.length : textEnd)
    matches.push({
      path: path.startsWith(prefix) ? path.slice(prefix.length) : path,
      line: Number(out.slice(pathEnd + 1, lineEnd)),
      column: characterColumn(text, Number(out.slice(lineEnd + 1, columnEnd))),
      text,
    })
    at = (textEnd < 0 ? out.length : textEnd) + 1
  }
  return matches
}

/** Git counts the column in bytes from the start of the line; make it a position in the text. */
function characterColumn(text: string, byte: number): number {
  const bytes = new TextEncoder().encode(text).subarray(0, Math.max(0, byte - 1))
  return new TextDecoder().decode(bytes).length + 1
}

// ---------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------

/** Blob ids of the merge conflict stages, for building image diffs. */
export async function mergeStageShas(
  repo: Repo,
  path: string,
): Promise<{ base: Sha | null; ours: Sha | null; theirs: Sha | null }> {
  const out = await repo.run(['ls-files', '--unmerged', '-z', ...literalPaths([path])])
  const stages: { base: Sha | null; ours: Sha | null; theirs: Sha | null } = { base: null, ours: null, theirs: null }
  for (const record of out.stdout.split('\0')) {
    if (record === '') continue
    // `<mode> <sha> <stage>\t<path>`: stage 1 the common ancestor, 2 ours, 3 theirs.
    const fields = record.slice(0, record.indexOf('\t')).split(' ')
    const sha = fields[1]
    if (sha === undefined) continue
    if (fields[2] === '1' && stages.base === null) stages.base = sha
    else if (fields[2] === '2' && stages.ours === null) stages.ours = sha
    else if (fields[2] === '3' && stages.theirs === null) stages.theirs = sha
  }
  return stages
}
