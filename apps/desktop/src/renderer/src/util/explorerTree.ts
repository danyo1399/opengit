/**
 * Tree-building, filtering, and path-rebasing helpers for the working-tree
 * file explorer panel.
 */
import type { WorktreeEntry } from '@shared/types'
import { compileFilterExpression, type CompiledFilter, type FilterExpressionOptions } from './fileFilter'

export interface ExplorerTreeFolder {
  kind: 'folder'
  path: string
  name: string
  children: ExplorerTreeNode[]
  ignored?: boolean
  lazy?: boolean
  symlink?: boolean
  symlinkTarget?: string
}

export interface ExplorerTreeFile {
  kind: 'file'
  path: string
  name: string
  ignored?: boolean
  symlink?: boolean
  brokenSymlink?: boolean
  symlinkTarget?: string
}

export type ExplorerTreeNode = ExplorerTreeFolder | ExplorerTreeFile

/**
 * Build a hierarchical folder/file tree from flat worktree entries.
 * Empty folders are preserved, folders appear before files at each level,
 * and names are sorted with natural numeric ordering.
 */
export function buildWorktreeTree(entries: readonly WorktreeEntry[], descending = false): ExplorerTreeNode[] {
  const root: ExplorerTreeFolder = { kind: 'folder', path: '', name: '', children: [] }
  const folders = new Map<string, ExplorerTreeFolder>([['', root]])
  const seenFiles = new Set<string>()

  const ensureFolder = (folderPath: string): ExplorerTreeFolder => {
    const existing = folders.get(folderPath)
    if (existing) return existing
    const slash = folderPath.lastIndexOf('/')
    const parent = ensureFolder(slash < 0 ? '' : folderPath.slice(0, slash))
    const folder: ExplorerTreeFolder = {
      kind: 'folder',
      path: folderPath,
      name: slash < 0 ? folderPath : folderPath.slice(slash + 1),
      children: [],
    }
    parent.children.push(folder)
    folders.set(folderPath, folder)
    return folder
  }

  for (const entry of entries) {
    if (entry.kind === 'dir') {
      const folder = ensureFolder(entry.path)
      if (entry.ignored) folder.ignored = true
      if (entry.lazy) folder.lazy = true
      if (entry.symlink) folder.symlink = true
      if (entry.symlinkTarget) folder.symlinkTarget = entry.symlinkTarget
    } else if (!seenFiles.has(entry.path)) {
      seenFiles.add(entry.path)
      const slash = entry.path.lastIndexOf('/')
      const parent = ensureFolder(slash < 0 ? '' : entry.path.slice(0, slash))
      parent.children.push({
        kind: 'file',
        path: entry.path,
        name: slash < 0 ? entry.path : entry.path.slice(slash + 1),
        ...(entry.ignored ? { ignored: true } : {}),
        ...(entry.symlink ? { symlink: true } : {}),
        ...(entry.brokenSymlink ? { brokenSymlink: true } : {}),
        ...(entry.symlinkTarget ? { symlinkTarget: entry.symlinkTarget } : {}),
      })
    }
  }

  const sortNodes = (nodes: ExplorerTreeNode[]): ExplorerTreeNode[] => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
      const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      return descending ? -byName : byName
    })
    for (const node of nodes) {
      if (node.kind === 'folder') sortNodes(node.children)
    }
    return nodes
  }

  return sortNodes(root.children)
}

/**
 * Filter worktree entries using the search filter expression, keeping matching
 * files, matching folders, and all ancestor directories needed to reach them.
 */
export function filterWorktreeEntries(
  entries: readonly WorktreeEntry[],
  filter: string | CompiledFilter,
  options?: FilterExpressionOptions,
): WorktreeEntry[] {
  const compiled = typeof filter === 'string' ? compileFilterExpression(filter, options) : filter
  if (!compiled.active) return [...entries]
  if (compiled.error) return []
  const matched = entries.filter((entry) => compiled.matches(entry.path))
  const keepPaths = new Set<string>()
  for (const entry of matched) {
    keepPaths.add(entry.path)
    let slash = entry.path.lastIndexOf('/')
    while (slash > 0) {
      const ancestor = entry.path.slice(0, slash)
      keepPaths.add(ancestor)
      slash = ancestor.lastIndexOf('/')
    }
  }
  return entries.filter((entry) => keepPaths.has(entry.path))
}

/** If `targetPath` is `fromPath` or inside `fromPath/`, return it rebased under `toPath`. */
export function rebasePath(targetPath: string, fromPath: string, toPath: string): string | null {
  if (targetPath === fromPath) return toPath
  if (targetPath.startsWith(`${fromPath}/`)) return `${toPath}${targetPath.slice(fromPath.length)}`
  return null
}

/** Tooltip summary for a symbolic link entry (or its broken-link badge). */
export function symlinkTooltip(broken: boolean, target?: string): string {
  if (broken) return target ? `Broken symbolic link → ${target}` : 'Broken symbolic link'
  return target ? `Symbolic link → ${target}` : 'Symbolic link'
}

/**
 * Tooltip text for a File Explorer file or folder row: its full repository-relative
 * path, with the symbolic link summary on a second line for symbolic links.
 */
export function explorerEntryTooltip(
  entryPath: string,
  options?: { symlink?: boolean; brokenSymlink?: boolean; symlinkTarget?: string },
): string {
  if (!options?.symlink) return entryPath
  return `${entryPath}\n${symlinkTooltip(Boolean(options.brokenSymlink), options.symlinkTarget)}`
}
