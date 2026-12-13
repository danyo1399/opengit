/**
 * Whether a file's diff reads the same as another reading of it: so that what
 * was picked in the one still stands in the other, its hunks and lines being
 * at the same places. A refresh that changed nothing reads the same; another
 * diff does not.
 */
import type { DiffLine, FileDiff, Hunk } from '@opengit/core'
import { filePathTip } from './fileTree'

export interface DiffHeaderPath {
  displayPath?: string
  renamedFrom?: string
  tip?: string
}

/** Resolve the header path, rename source, and full-path tooltip for a single-file diff. */
export function resolveDiffHeaderPath({
  path,
  oldPath,
  file,
}: {
  path?: string
  oldPath?: string
  file?: Pick<FileDiff, 'path' | 'oldPath'> | null
}): DiffHeaderPath {
  if (!path) return {}
  const displayPath = file?.path ?? path
  const renamedFrom = file
    ? file.oldPath !== file.path
      ? file.oldPath
      : undefined
    : oldPath && oldPath !== path
      ? oldPath
      : undefined
  return {
    displayPath,
    renamedFrom,
    tip: filePathTip(displayPath, renamedFrom),
  }
}

export function sameDiff(before: FileDiff, after: FileDiff): boolean {
  return (
    before.path === after.path &&
    before.oldPath === after.oldPath &&
    before.status === after.status &&
    before.oldMode === after.oldMode &&
    before.newMode === after.newMode &&
    before.oldSha === after.oldSha &&
    before.newSha === after.newSha &&
    before.truncated === after.truncated &&
    before.hunks.length === after.hunks.length &&
    before.hunks.every((hunk, index) => sameHunk(hunk, after.hunks[index]))
  )
}

function sameHunk(before: Hunk, after: Hunk): boolean {
  return (
    before.oldStart === after.oldStart &&
    before.oldLines === after.oldLines &&
    before.newStart === after.newStart &&
    before.newLines === after.newLines &&
    before.section === after.section &&
    before.lines.length === after.lines.length &&
    before.lines.every((line, index) => sameLine(line, after.lines[index]))
  )
}

function sameLine(before: DiffLine, after: DiffLine): boolean {
  return (
    before.type === after.type &&
    before.oldLineNumber === after.oldLineNumber &&
    before.newLineNumber === after.newLineNumber &&
    before.text === after.text &&
    before.noNewline === after.noNewline
  )
}
