/**
 * Working-tree file explorer filesystem operations: listing files and folders
 * (including git-ignored entries and single-level lazy directory listing),
 * creating directories, renaming/moving, copying, and deleting.
 * All paths are validated to remain strictly inside the repository worktree.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Repo } from '@opengit/core/git'
import type { WorktreeEntry } from '../shared/types'

const MAX_LISTED_ENTRIES = 50_000
const MAX_DIRECTORY_ENTRIES = 5_000

export interface IgnoredPaths {
  dirs: ReadonlySet<string>
  files: ReadonlySet<string>
}

const EMPTY_IGNORED: IgnoredPaths = { dirs: new Set(), files: new Set() }

/** Normalize a relative worktree path and ensure it stays strictly inside `repoPath` and outside `.git`. */
export function resolveWorktreePath(repoPath: string, relativePath: string): { root: string; relative: string; target: string } {
  if (relativePath.includes('\0')) throw new Error('Invalid path.')
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized) throw new Error('Enter a path inside the repository.')
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`Invalid path "${relativePath}".`)
  }
  if (segments.includes('.git')) {
    throw new Error('Cannot modify the .git directory.')
  }
  const root = path.resolve(repoPath)
  const target = path.resolve(root, normalized)
  const rel = path.relative(root, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${relativePath}" is outside the repository.`)
  }
  return { root, relative: normalized, target }
}

/** Collect ignored directories and files reported by git for this working tree. */
export async function collectIgnoredPaths(repo: Repo): Promise<IgnoredPaths> {
  if (repo.isBare) return EMPTY_IGNORED
  try {
    const out = await repo.run(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
    const dirs = new Set<string>()
    const files = new Set<string>()
    for (const raw of out.stdout.split('\0')) {
      if (!raw) continue
      const normalized = raw.replace(/\\/g, '/')
      if (normalized.endsWith('/')) {
        const clean = normalized.slice(0, -1)
        if (clean) dirs.add(clean)
      } else {
        files.add(normalized)
      }
    }
    return { dirs, files }
  } catch {
    return EMPTY_IGNORED
  }
}

/** Resolve a symbolic link target (following chains) into a file, lazy directory, or broken-link entry. */
async function classifySymlink(absPath: string, rel: string, ignored: boolean): Promise<WorktreeEntry> {
  const [symlinkTarget, targetStat] = await Promise.all([
    fs.readlink(absPath).catch(() => undefined),
    fs.stat(absPath).catch(() => null),
  ])
  const base = {
    path: rel,
    ...(ignored ? { ignored: true } : {}),
    symlink: true as const,
    ...(symlinkTarget ? { symlinkTarget } : {}),
  }
  if (!targetStat) {
    return { ...base, kind: 'file', brokenSymlink: true }
  }
  if (targetStat.isDirectory()) {
    return { ...base, kind: 'dir', lazy: true }
  }
  return { ...base, kind: 'file' }
}

/** Walk the working tree, returning files and directories (including empty, symlinked, and optionally git-ignored entries without recursing into ignored or symlinked directories). */
export async function listWorktreeEntries(
  repoPath: string,
  options: { ignoredPaths?: IgnoredPaths; includeIgnored?: boolean; maxEntries?: number } = {},
): Promise<WorktreeEntry[]> {
  const root = path.resolve(repoPath)
  const ignored = options.ignoredPaths ?? EMPTY_IGNORED
  const includeIgnored = options.includeIgnored ?? true
  const maxEntries = options.maxEntries ?? MAX_LISTED_ENTRIES
  const entries: WorktreeEntry[] = []

  const walk = async (absDir: string, relDir: string): Promise<void> => {
    if (entries.length >= maxEntries) return
    const dirents = await fs.readdir(absDir, { withFileTypes: true }).catch(() => [])
    dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))

    for (const dirent of dirents) {
      if (entries.length >= maxEntries) return
      if (dirent.name === '.git') continue
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name
      if (dirent.isSymbolicLink()) {
        // Git reports ignored symlinks (including directory symlinks) without a trailing slash.
        const isIgnored = ignored.files.has(rel) || ignored.dirs.has(rel)
        if (isIgnored && !includeIgnored) continue
        entries.push(await classifySymlink(path.join(absDir, dirent.name), rel, isIgnored))
      } else if (dirent.isDirectory()) {
        if (ignored.dirs.has(rel)) {
          if (includeIgnored) {
            entries.push({ path: rel, kind: 'dir', ignored: true, lazy: true })
          }
          continue
        }
        entries.push({ path: rel, kind: 'dir' })
        await walk(path.join(absDir, dirent.name), rel)
      } else if (ignored.files.has(rel)) {
        if (includeIgnored) {
          entries.push({ path: rel, kind: 'file', ignored: true })
        }
      } else {
        entries.push({ path: rel, kind: 'file' })
      }
    }
  }

  await walk(root, '')
  return entries
}

/** List direct children of a directory inside the working tree (for lazy expansion of ignored or symlinked directories). */
export async function listWorktreeDirectory(
  repoPath: string,
  relativeDir: string,
  options: { ignored?: boolean; maxEntries?: number } = {},
): Promise<WorktreeEntry[]> {
  const { relative, target } = resolveWorktreePath(repoPath, relativeDir)
  if (relative.split('/').includes('.git')) {
    throw new Error('Cannot access the .git directory.')
  }
  const markIgnored = options.ignored ?? true
  const maxEntries = options.maxEntries ?? MAX_DIRECTORY_ENTRIES
  const dirents = await fs.readdir(target, { withFileTypes: true }).catch(() => [])
  dirents.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))

  const entries: WorktreeEntry[] = []
  for (const dirent of dirents) {
    if (entries.length >= maxEntries) break
    if (dirent.name === '.git') continue
    const rel = `${relative}/${dirent.name}`
    if (dirent.isSymbolicLink()) {
      entries.push(await classifySymlink(path.join(target, dirent.name), rel, markIgnored))
    } else if (dirent.isDirectory()) {
      entries.push(markIgnored ? { path: rel, kind: 'dir', ignored: true, lazy: true } : { path: rel, kind: 'dir', lazy: true })
    } else {
      entries.push(markIgnored ? { path: rel, kind: 'file', ignored: true } : { path: rel, kind: 'file' })
    }
  }
  return entries
}

async function existsLstat(target: string): Promise<boolean> {
  return fs
    .lstat(target)
    .then(() => true)
    .catch(() => false)
}

/** Create a directory inside the working tree. Fails if an entry already exists at that path. */
export async function createDirectory(repoPath: string, relativePath: string): Promise<void> {
  const { relative, target } = resolveWorktreePath(repoPath, relativePath)
  if (await existsLstat(target)) {
    throw new Error(`"${relative}" already exists.`)
  }
  await fs.mkdir(target, { recursive: true })
}

function normalizeComparePath(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath
}

function isStrictlyInside(parent: string, candidate: string): boolean {
  const rel = path.relative(normalizeComparePath(parent), normalizeComparePath(candidate))
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function excludeGitFilter(src: string): boolean {
  return path.basename(src) !== '.git'
}

/** Rename or move a file or folder inside the working tree, or across repositories when `destRepoPath` differs. */
export async function renamePath(
  repoPath: string,
  fromPath: string,
  toPath: string,
  destRepoPath: string = repoPath,
): Promise<void> {
  const from = resolveWorktreePath(repoPath, fromPath)
  const to = resolveWorktreePath(destRepoPath, toPath)

  const realFromRoot = await fs.realpath(from.root).catch(() => from.root)
  const realToRoot = await fs.realpath(to.root).catch(() => to.root)
  const sameRoot = normalizeComparePath(realFromRoot) === normalizeComparePath(realToRoot)
  if (sameRoot && from.relative === to.relative) return

  const sourceStat = await fs.lstat(from.target).catch(() => null)
  if (!sourceStat) {
    throw new Error(`"${from.relative}" does not exist.`)
  }
  if (sourceStat.isDirectory()) {
    const realFrom = await fs.realpath(from.target).catch(() => from.target)
    const realTo = path.resolve(realToRoot, to.relative)
    if (isStrictlyInside(realFrom, realTo)) {
      throw new Error(`Cannot move "${from.relative}" into itself.`)
    }
  }

  const caseOnlyRename = sameRoot && from.relative.toLowerCase() === to.relative.toLowerCase()
  if (caseOnlyRename) {
    // Handle case-only renames on case-insensitive filesystems (macOS/Windows) via a temporary sibling path.
    const parent = path.dirname(from.target)
    let tempTarget = path.join(parent, `.opengit-rename-${process.pid}-${Date.now()}`)
    let seq = 0
    while (await existsLstat(tempTarget)) {
      tempTarget = path.join(parent, `.opengit-rename-${process.pid}-${Date.now()}-${++seq}`)
    }
    await fs.rename(from.target, tempTarget)
    try {
      await fs.rename(tempTarget, to.target)
    } catch (error) {
      await fs.rename(tempTarget, from.target).catch(() => undefined)
      throw error
    }
    return
  }

  if (await existsLstat(to.target)) {
    throw new Error(`"${to.relative}" already exists.`)
  }
  await fs.mkdir(path.dirname(to.target), { recursive: true })
  try {
    await fs.rename(from.target, to.target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error
    await fs.cp(from.target, to.target, {
      recursive: true,
      errorOnExist: true,
      force: false,
      filter: excludeGitFilter,
    })
    try {
      await fs.rm(from.target, { recursive: true, force: false })
    } catch (rmError) {
      await fs.rm(to.target, { recursive: true, force: true }).catch(() => undefined)
      throw rmError
    }
  }
}

function splitCopyName(name: string, isDirectory: boolean): { stem: string; ext: string } {
  if (isDirectory) return { stem: name, ext: '' }
  const dot = name.lastIndexOf('.')
  // Keep dotfiles like `.env` as extensionless when generating copy names.
  if (dot <= 0) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
}

/** Copy a file or folder inside the working tree (or across repositories when `destRepoPath` differs), generating a non-colliding `copy` suffix when needed. */
export async function copyPath(
  repoPath: string,
  fromPath: string,
  toPath: string,
  destRepoPath: string = repoPath,
): Promise<string> {
  const from = resolveWorktreePath(repoPath, fromPath)
  const to = resolveWorktreePath(destRepoPath, toPath)

  const sourceStat = await fs.lstat(from.target).catch(() => null)
  if (!sourceStat) {
    throw new Error(`"${from.relative}" does not exist.`)
  }
  if (sourceStat.isDirectory()) {
    const realFrom = await fs.realpath(from.target).catch(() => from.target)
    const realToRoot = await fs.realpath(to.root).catch(() => to.root)
    const realTo = path.resolve(realToRoot, to.relative)
    if (isStrictlyInside(realFrom, realTo)) {
      throw new Error(`Cannot copy "${from.relative}" into itself.`)
    }
  }

  const slash = to.relative.lastIndexOf('/')
  const destDirRel = slash >= 0 ? to.relative.slice(0, slash) : ''
  const base = slash >= 0 ? to.relative.slice(slash + 1) : to.relative

  let candidateRel = to.relative
  let candidateTarget = to.target
  if (await existsLstat(candidateTarget)) {
    const { stem, ext } = splitCopyName(base, sourceStat.isDirectory())
    let index = 1
    while (true) {
      const nextName = index === 1 ? `${stem} copy${ext}` : `${stem} copy ${index}${ext}`
      candidateRel = destDirRel ? `${destDirRel}/${nextName}` : nextName
      candidateTarget = path.resolve(to.root, candidateRel)
      if (!(await existsLstat(candidateTarget))) break
      index++
    }
  }

  await fs.mkdir(path.dirname(candidateTarget), { recursive: true })
  await fs.cp(from.target, candidateTarget, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: excludeGitFilter,
  })
  return candidateRel
}

/** Delete a file or folder recursively inside the working tree. */
export async function deletePath(repoPath: string, relativePath: string): Promise<void> {
  const { relative, target } = resolveWorktreePath(repoPath, relativePath)
  const info = await fs.lstat(target).catch(() => null)
  if (!info) {
    throw new Error(`"${relative}" does not exist.`)
  }
  await fs.rm(target, { recursive: true, force: false })
}
