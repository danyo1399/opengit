import { promises as fs } from 'node:fs'
import pathModule from 'node:path'
import type { TodoMatch, TodoScanOptions, TodoScanResult } from '../types'
import { findTodoInLine, scanFileDiffsForTodos } from '../todoScan'
import { diffWorkingTree } from './diff'
import type { Repo } from './repo'

/** Untracked files larger than this are skipped to keep scans responsive on generated/data files. */
const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024
/** Bytes inspected at the start of an untracked file to detect NUL-byte binary content. */
const BINARY_SNIFF_BYTES = 8192

/**
 * Scan added and changed lines in the working tree for `TODO` comments.
 * Inspects staged diffs, unstaged diffs, and untracked text files according to `options.scope`
 * without scanning unchanged lines or whole tracked files.
 */
export async function scanWorkingTreeTodos(repo: Repo, options: TodoScanOptions = {}): Promise<TodoScanResult> {
  const scope = options.scope ?? 'all'
  const limit = Math.max(0, Math.trunc(options.maxMatches ?? 500))
  if (limit === 0) return { matches: [], truncated: false }

  const matches: TodoMatch[] = []
  let truncated = false

  const append = (result: TodoScanResult): boolean => {
    for (const item of result.matches) {
      if (matches.length >= limit) {
        truncated = true
        return false
      }
      matches.push(item)
    }
    if (result.truncated) {
      truncated = true
      return false
    }
    return true
  }

  if (scope === 'staged' || scope === 'all') {
    const stagedDiffs = await diffWorkingTree(repo, 'staged', { contextLines: 0 })
    if (!append(scanFileDiffsForTodos(stagedDiffs, 'staged', limit - matches.length))) {
      return { matches, truncated }
    }
  }

  if (scope === 'unstaged' || scope === 'all') {
    const unstagedDiffs = await diffWorkingTree(repo, 'unstaged', { contextLines: 0 })
    if (!append(scanFileDiffsForTodos(unstagedDiffs, 'unstaged', limit - matches.length))) {
      return { matches, truncated }
    }

    const untrackedOut = (await repo.run(['ls-files', '--others', '--exclude-standard', '-z'])).stdout
    const untracked = untrackedOut.split('\0').filter((entry) => entry !== '' && !entry.endsWith('/'))
    for (const relPath of untracked) {
      const fullPath = pathModule.resolve(repo.rootDir, relPath)
      let stat
      try {
        stat = await fs.lstat(fullPath)
      } catch {
        continue
      }
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UNTRACKED_BYTES) continue
      let raw: Buffer
      try {
        raw = await fs.readFile(fullPath)
      } catch {
        continue
      }
      const sniffEnd = Math.min(raw.length, BINARY_SNIFF_BYTES)
      if (raw.subarray(0, sniffEnd).includes(0)) continue
      const lines = raw.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i]
        const hit = findTodoInLine(lineText)
        if (!hit) continue
        if (matches.length >= limit) {
          truncated = true
          return { matches, truncated }
        }
        matches.push({
          path: relPath,
          line: i + 1,
          column: hit.column,
          text: lineText,
          source: 'untracked',
        })
      }
    }
  }

  return { matches, truncated }
}
