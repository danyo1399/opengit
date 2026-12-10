/** Changed files grouped under their folders, for the commit panel's tree view. */
import type { FileDiffStatus } from '@opengit/core'

export interface FileTreeFolder<T> {
  kind: 'folder'
  /** The folder's path from the repository root, e.g. `src/app`. */
  path: string
  name: string
  children: FileTreeNode<T>[]
}

export interface FileTreeFile<T> {
  kind: 'file'
  path: string
  name: string
  item: T
}

export type FileTreeNode<T> = FileTreeFolder<T> | FileTreeFile<T>

/**
 * Build a tree from items with slash-separated paths. Folders come before files at each level, each
 * sorted by name; `descending` reverses both orders.
 */
export function buildFileTree<T>(items: readonly T[], pathOf: (item: T) => string, descending = false): FileTreeNode<T>[] {
  const root: FileTreeFolder<T> = { kind: 'folder', path: '', name: '', children: [] }
  const folders = new Map<string, FileTreeFolder<T>>([['', root]])

  const folderAt = (path: string): FileTreeFolder<T> => {
    const known = folders.get(path)
    if (known) return known
    const slash = path.lastIndexOf('/')
    const parent = folderAt(slash < 0 ? '' : path.slice(0, slash))
    const folder: FileTreeFolder<T> = { kind: 'folder', path, name: path.slice(slash + 1), children: [] }
    parent.children.push(folder)
    folders.set(path, folder)
    return folder
  }

  for (const item of items) {
    const path = pathOf(item)
    const slash = path.lastIndexOf('/')
    folderAt(slash < 0 ? '' : path.slice(0, slash)).children.push({ kind: 'file', path, name: path.slice(slash + 1), item })
  }

  const order = (nodes: FileTreeNode<T>[]): FileTreeNode<T>[] => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
      const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      return descending ? -byName : byName
    })
    for (const node of nodes) if (node.kind === 'folder') order(node.children)
    return nodes
  }
  return order(root.children)
}

/** Every item under a node, in tree order. */
export function itemsUnder<T>(node: FileTreeNode<T>): T[] {
  return node.kind === 'file' ? [node.item] : node.children.flatMap(itemsUnder)
}

export type ChangeBucket = 'modified' | 'added' | 'deleted' | 'conflicted'

export interface ChangeCounts {
  modified: number
  added: number
  deleted: number
  conflicted: number
}

/** Map a single-letter git status code (as shown on a FileChangeRow) to its summary count bucket. */
export function statusCodeBucket(code: string): ChangeBucket | null {
  switch (code) {
    case 'A':
    case '?':
    case 'C':
      return 'added'
    case 'D':
      return 'deleted'
    case 'M':
    case 'T':
    case 'R':
      return 'modified'
    case 'U':
      return 'conflicted'
    default:
      return null
  }
}

/** Map a diff file status (as shown in DiffFileList) to its summary count bucket. */
export function diffStatusBucket(status: FileDiffStatus): ChangeBucket {
  switch (status) {
    case 'added':
    case 'copied':
      return 'added'
    case 'deleted':
      return 'deleted'
    case 'unmerged':
      return 'conflicted'
    case 'modified':
    case 'renamed':
    case 'typechange':
      return 'modified'
  }
}

/** Count changed items by kind across a list (e.g. every item under a collapsed tree folder). */
export function countChanges<T>(items: readonly T[], bucketOf: (item: T) => ChangeBucket | null): ChangeCounts {
  const counts: ChangeCounts = { modified: 0, added: 0, deleted: 0, conflicted: 0 }
  for (const item of items) {
    const bucket = bucketOf(item)
    if (bucket) counts[bucket]++
  }
  return counts
}

export interface DiffListEntry<T extends { path: string }> {
  path: string
  /** Present when this file was changed in the diff; omitted for unchanged files in "View all files" mode. */
  diff?: T
}

/**
 * Combine a diff's changed files with every path in the commit's tree.
 * Changed files keep their diff (including deleted files, which are absent from the tree);
 * every other path in the tree is included once without a diff.
 */
export function mergeDiffFiles<T extends { path: string }>(files: readonly T[], allPaths: readonly string[]): DiffListEntry<T>[] {
  const seen = new Set<string>()
  const entries: DiffListEntry<T>[] = []
  for (const file of files) {
    seen.add(file.path)
    entries.push({ path: file.path, diff: file })
  }
  for (const path of allPaths) {
    if (!seen.has(path)) {
      seen.add(path)
      entries.push({ path })
    }
  }
  return entries
}

/** Compare two paths for the path view: by full path, ignoring case. */
export function comparePaths(a: string, b: string, descending = false): number {
  const order = a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  return descending ? -order : order
}

/** Tooltip text for a file row: its full git path, or `old → new` for renames and copies. */
export function filePathTip(path: string, oldPath?: string): string {
  return oldPath && oldPath !== path ? `${oldPath} → ${path}` : path
}

/** The summary of a commit message (its first line) and the description after it. */
export function splitCommitMessage(message: string): { summary: string; description: string } {
  const newline = message.indexOf('\n')
  if (newline < 0) return { summary: message, description: '' }
  const rest = message.slice(newline + 1)
  // The blank line git puts between them belongs to neither.
  return { summary: message.slice(0, newline), description: rest.startsWith('\n') ? rest.slice(1) : rest }
}

/** A commit message from its summary and description: the inverse of `splitCommitMessage`. */
export function joinCommitMessage(summary: string, description: string): string {
  return description ? `${summary}\n\n${description}` : summary
}
