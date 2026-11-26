/** Branches grouped into slash-delimited folders for the left panel. */
import type { Branch } from '@opengit/core'

export const FOLDER_COLLAPSE_THRESHOLD = 20

export interface BranchFolderNode {
  kind: 'folder'
  /** Full folder path from the branch scope root, e.g. `dependabot/npm_and_yarn`. */
  path: string
  /** Display segment, compacted across single-child folders (e.g. `dependabot/npm_and_yarn`). */
  name: string
  /** Total descendant branch count under this folder. */
  count: number
  /** Whether any descendant branch is currently checked out. */
  hasCurrent: boolean
  children: BranchTreeNode[]
}

export interface BranchLeafNode {
  kind: 'branch'
  path: string
  /** Leaf segment displayed inside folders, or the full name at root. */
  name: string
  branch: Branch
}

export type BranchTreeNode = BranchFolderNode | BranchLeafNode

export interface BuildBranchTreeOptions {
  pathOf: (branch: Branch) => string
  isCurrent?: (branch: Branch) => boolean
}

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * Group branches by `/` into nested folders, compacting single-child folder chains
 * (e.g. `dependabot/npm_and_yarn`) without collapsing a folder onto a leaf branch.
 */
export function buildBranchTree(branches: readonly Branch[], options: BuildBranchTreeOptions): BranchTreeNode[] {
  const { pathOf, isCurrent } = options
  const root: BranchFolderNode = { kind: 'folder', path: '', name: '', count: 0, hasCurrent: false, children: [] }
  const folders = new Map<string, BranchFolderNode>([['', root]])

  const ensureFolder = (path: string, segment: string, parent: BranchFolderNode): BranchFolderNode => {
    const existing = folders.get(path)
    if (existing) return existing
    const folder: BranchFolderNode = { kind: 'folder', path, name: segment, count: 0, hasCurrent: false, children: [] }
    parent.children.push(folder)
    folders.set(path, folder)
    return folder
  }

  for (const branch of branches) {
    const fullPath = pathOf(branch)
    const segments = fullPath.split('/').filter(Boolean)
    if (segments.length <= 1) {
      root.children.push({ kind: 'branch', path: fullPath, name: segments[0] ?? fullPath, branch })
      continue
    }
    let parent = root
    for (let index = 0; index < segments.length - 1; index++) {
      const seg = segments[index]
      const folderPath = parent.path ? `${parent.path}/${seg}` : seg
      parent = ensureFolder(folderPath, seg, parent)
    }
    parent.children.push({ kind: 'branch', path: fullPath, name: segments[segments.length - 1], branch })
  }

  const finalize = (node: BranchTreeNode, depth: number): BranchTreeNode => {
    if (node.kind === 'branch') return node

    let children = node.children.map((child) => finalize(child, depth + 1))

    // Compact single-child folder chains (skip root).
    let name = node.name
    let path = node.path
    if (depth > 0) {
      while (children.length === 1 && children[0].kind === 'folder') {
        const only = children[0]
        name = `${name}/${only.name}`
        path = only.path
        children = only.children
      }
    }

    let count = 0
    let hasCurrent = false
    for (const child of children) {
      if (child.kind === 'folder') {
        count += child.count
        if (child.hasCurrent) hasCurrent = true
      } else {
        count += 1
        if (isCurrent?.(child.branch)) hasCurrent = true
      }
    }

    if (depth === 0) {
      const currentLeaves: BranchLeafNode[] = []
      const folderNodes: BranchFolderNode[] = []
      const otherLeaves: BranchLeafNode[] = []
      for (const child of children) {
        if (child.kind === 'folder') folderNodes.push(child)
        else if (isCurrent?.(child.branch)) currentLeaves.push(child)
        else otherLeaves.push(child)
      }
      folderNodes.sort((a, b) => Number(b.hasCurrent) - Number(a.hasCurrent) || compareNames(a.name, b.name))
      otherLeaves.sort((a, b) => compareNames(a.name, b.name))
      children = [...currentLeaves, ...folderNodes, ...otherLeaves]
    } else {
      children.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
        if (a.kind === 'folder' && b.kind === 'folder') {
          return Number(b.hasCurrent) - Number(a.hasCurrent) || compareNames(a.name, b.name)
        }
        const aCurrent = a.kind === 'branch' && Boolean(isCurrent?.(a.branch))
        const bCurrent = b.kind === 'branch' && Boolean(isCurrent?.(b.branch))
        return Number(bCurrent) - Number(aCurrent) || compareNames(a.name, b.name)
      })
    }

    return { kind: 'folder', path, name, count, hasCurrent, children }
  }

  return (finalize(root, 0) as BranchFolderNode).children
}

/** Every folder path in a branch tree, in pre-order traversal. */
export function allFolderPaths(nodes: readonly BranchTreeNode[]): string[] {
  const paths: string[] = []
  const walk = (list: readonly BranchTreeNode[]) => {
    for (const node of list) {
      if (node.kind === 'folder') {
        paths.push(node.path)
        walk(node.children)
      }
    }
  }
  walk(nodes)
  return paths
}

/** Storage key for remembering a folder's expanded/collapsed state within a repository. */
export function folderStorageKey(scope: 'local' | 'remote', path: string, remote?: string): string {
  return scope === 'local' ? `local:${path}` : `remote:${remote ?? ''}:${path}`
}

const storageKey = (repoPath: string): string => `opengit.branch-folders:${repoPath}`

export function loadBranchFolders(repoPath: string): Record<string, boolean> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(storageKey(repoPath)) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

export function saveBranchFolders(repoPath: string, state: Record<string, boolean>): void {
  try {
    if (Object.keys(state).length === 0) localStorage.removeItem(storageKey(repoPath))
    else localStorage.setItem(storageKey(repoPath), JSON.stringify(state))
  } catch {
    // Storage that is full or refused costs folder state persistence, nothing else.
  }
}
