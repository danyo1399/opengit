/** Pure multi-selection state transitions for the working-tree changes lists. */
import type { FileChange } from '@opengit/core'
import type { FileTreeNode } from '@renderer/util/fileTree'

export type SelectableChangeSide = 'unstaged' | 'staged'

export interface FileSelectionState {
  side: SelectableChangeSide | null
  paths: ReadonlySet<string>
  anchor: string | null
  /** True when the selection came from Cmd/Ctrl-click or Shift-click rather than a plain click. */
  explicit: boolean
}

export const EMPTY_FILE_SELECTION: FileSelectionState = {
  side: null,
  paths: new Set(),
  anchor: null,
  explicit: false,
}

/** Collect visible file paths from a file tree in rendered DFS order, skipping collapsed folders. */
export function visibleTreeFilePaths<T extends { path: string }>(
  nodes: readonly FileTreeNode<T>[],
  closedFolders: ReadonlySet<string>,
): string[] {
  const paths: string[] = []
  const visit = (list: readonly FileTreeNode<T>[]) => {
    for (const node of list) {
      if (node.kind === 'file') {
        paths.push(node.path)
      } else if (!closedFolders.has(node.path)) {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return paths
}

/** Update selection on row click according to Shift (range), Cmd/Ctrl (toggle), or plain click. */
export function selectFileRow(
  state: FileSelectionState,
  side: SelectableChangeSide,
  path: string,
  orderedPaths: readonly string[],
  modifiers: { toggle: boolean; range: boolean },
): FileSelectionState {
  if (modifiers.range) {
    if (state.side === side && state.anchor !== null) {
      const anchorIdx = orderedPaths.indexOf(state.anchor)
      const targetIdx = orderedPaths.indexOf(path)
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const start = Math.min(anchorIdx, targetIdx)
        const end = Math.max(anchorIdx, targetIdx)
        return {
          side,
          paths: new Set(orderedPaths.slice(start, end + 1)),
          anchor: state.anchor,
          explicit: true,
        }
      }
    }
    return { side, paths: new Set([path]), anchor: path, explicit: true }
  }

  if (modifiers.toggle) {
    const next = state.side === side ? new Set(state.paths) : new Set<string>()
    if (next.has(path)) {
      next.delete(path)
      if (next.size === 0) return EMPTY_FILE_SELECTION
      let nextAnchor = state.anchor && next.has(state.anchor) ? state.anchor : null
      if (nextAnchor === null) {
        for (const item of next) nextAnchor = item
      }
      return { side, paths: next, anchor: nextAnchor, explicit: true }
    }
    next.add(path)
    return { side, paths: next, anchor: path, explicit: true }
  }

  return { side, paths: new Set([path]), anchor: path, explicit: false }
}

/** Resolve the effective selection when opening a context menu on a file row. */
export function contextMenuSelection(
  state: FileSelectionState,
  side: SelectableChangeSide,
  path: string,
): { nextState: FileSelectionState; selectedPaths: ReadonlySet<string> } {
  if (state.side === side && state.paths.has(path)) {
    return { nextState: state, selectedPaths: state.paths }
  }
  const nextState: FileSelectionState = { side, paths: new Set([path]), anchor: path, explicit: false }
  return { nextState, selectedPaths: nextState.paths }
}

/** Drop paths that are no longer present in the rendered group (e.g., after staging or filtering). */
export function pruneFileSelection(
  state: FileSelectionState,
  side: SelectableChangeSide,
  validPaths: ReadonlySet<string>,
): FileSelectionState {
  if (state.side !== side || state.paths.size === 0) return state
  const kept = new Set<string>()
  for (const path of state.paths) {
    if (validPaths.has(path)) kept.add(path)
  }
  const anchorValid = state.anchor !== null && kept.has(state.anchor)
  if (kept.size === state.paths.size && (state.anchor === null || anchorValid)) {
    return state
  }
  if (kept.size === 0) return EMPTY_FILE_SELECTION
  return {
    side,
    paths: kept,
    anchor: anchorValid ? state.anchor : null,
    explicit: state.explicit,
  }
}

/** Return the selected `FileChange` objects ordered by `orderedPaths`, appending any hidden ones. */
export function selectedFilesInOrder(
  files: readonly FileChange[],
  orderedPaths: readonly string[],
  selectedPaths: ReadonlySet<string>,
): FileChange[] {
  if (selectedPaths.size === 0) return []
  const byPath = new Map(files.map((file) => [file.path, file]))
  const result: FileChange[] = []
  const seen = new Set<string>()
  for (const path of orderedPaths) {
    if (!selectedPaths.has(path) || seen.has(path)) continue
    const file = byPath.get(path)
    if (file) {
      result.push(file)
      seen.add(path)
    }
  }
  for (const file of files) {
    if (selectedPaths.has(file.path) && !seen.has(file.path)) {
      result.push(file)
      seen.add(file.path)
    }
  }
  return result
}
