/** Changed files grouped under their folders, for the commit panel's tree view. */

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

/** Compare two paths for the path view: by full path, ignoring case. */
export function comparePaths(a: string, b: string, descending = false): number {
  const order = a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  return descending ? -order : order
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
