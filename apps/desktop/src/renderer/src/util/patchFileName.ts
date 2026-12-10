import { baseName, countLabel, dirName } from '@renderer/util/format'

export type WorkingTreePatchScope =
  | { kind: 'file'; path: string }
  | { kind: 'files'; paths: readonly string[] }
  | { kind: 'folder'; folderPath: string }
  | { kind: 'all'; side: 'unstaged' | 'staged'; repoName: string }

/** The name `git format-patch` gives a commit's patch: its number, then its summary in lowercase words joined by dashes. */
export function patchFileName(summary: string): string {
  const words = summary
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 52)
    .replace(/[-.]+$/, '')
  return `0001-${words || 'patch'}.patch`
}

function sanitizeSegment(label: string, maxLength = 60): string {
  return label
    .replace(/^\/+|\/+$/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, maxLength)
    .replace(/[-.]+$/, '')
}

/** Name a patch file for pending file or folder changes, stripping path separators and unsafe characters. */
export function changesPatchFileName(label: string): string {
  return `${sanitizeSegment(label) || 'changes'}.patch`
}

/** Derive a deterministic default filename for a working-tree patch export scope. */
export function workingTreePatchFileName(scope: WorkingTreePatchScope): string {
  switch (scope.kind) {
    case 'file':
      return changesPatchFileName(baseName(scope.path))
    case 'folder':
      return changesPatchFileName(scope.folderPath)
    case 'files': {
      if (scope.paths.length === 0) return 'changes.patch'
      if (scope.paths.length === 1) return changesPatchFileName(baseName(scope.paths[0]))
      const folders = new Set(scope.paths.map((filePath) => dirName(filePath)))
      return folders.size > 1 ? 'changes.patch' : `${scope.paths.length}-files.patch`
    }
    case 'all':
      return `${sanitizeSegment(scope.repoName, 50) || 'repo'}-${scope.side}.patch`
  }
}

/** Save dialog title for a working-tree patch export scope. */
export function workingTreePatchDialogTitle(scope: WorkingTreePatchScope): string {
  switch (scope.kind) {
    case 'file':
      return `Save changes in ${baseName(scope.path)} as a patch`
    case 'folder':
      return `Save changes in ${scope.folderPath} as a patch`
    case 'files':
      return `Save changes in ${countLabel(scope.paths.length, 'file')} as a patch`
    case 'all':
      return `Save all ${scope.side} changes as a patch`
  }
}
