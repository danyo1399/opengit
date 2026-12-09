/**
 * Repository-scoped GitHub issue filter persistence stored in the app-wide
 * base data directory (`baseDataDir()/github-issue-filters.json`), shared across
 * all worktrees of a repository and all profiles.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  normalizeGitHubFilterRepoKey,
  normalizeGitHubIssueFiltersDocument,
  validateGitHubIssueFilterName,
  validateGitHubIssueFilterQuery,
  type GitHubIssueFilter,
  type GitHubIssueFilterInput,
} from '../shared/githubIssueFilters'
import { recordActivityError } from './activity'
import { logger } from './log'

const log = logger('github-issue-filters')

export const GITHUB_ISSUE_FILTERS_FILE = 'github-issue-filters.json'

export interface GitHubIssueFilterStore {
  list(repoKey: string): Promise<GitHubIssueFilter[]>
  save(repoKey: string, input: GitHubIssueFilterInput): Promise<{ filter: GitHubIssueFilter; filters: GitHubIssueFilter[] }>
  remove(repoKey: string, filterId: string): Promise<GitHubIssueFilter[]>
  reorder(repoKey: string, filterIds: readonly string[]): Promise<GitHubIssueFilter[]>
}

async function readAll(file: string): Promise<Record<string, GitHubIssueFilter[]>> {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return normalizeGitHubIssueFiltersDocument(raw)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('could not read GitHub issue filters; falling back to empty', { file, error })
      recordActivityError({ label: 'GitHub issue filters', detail: file, error })
    }
    return {}
  }
}

async function writeAll(file: string, doc: Record<string, GitHubIssueFilter[]>): Promise<void> {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  await fs.writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  await fs.rename(temp, file)
}

export function createGitHubIssueFilterStore(storageDir: () => string): GitHubIssueFilterStore {
  let pending: Promise<void> = Promise.resolve()

  const fileFor = (): string => path.join(storageDir(), GITHUB_ISSUE_FILTERS_FILE)

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pending.then(fn, fn)
    pending = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return {
    async list(rawRepoKey: string): Promise<GitHubIssueFilter[]> {
      const repoKey = normalizeGitHubFilterRepoKey(rawRepoKey)
      if (!repoKey) return []
      // Wait for any in-flight write in this process, then read fresh from disk so
      // changes made in another profile window are immediately visible.
      await pending
      const doc = await readAll(fileFor())
      return doc[repoKey] ?? []
    },

    async save(rawRepoKey: string, input: GitHubIssueFilterInput): Promise<{ filter: GitHubIssueFilter; filters: GitHubIssueFilter[] }> {
      const repoKey = normalizeGitHubFilterRepoKey(rawRepoKey)
      if (!repoKey) throw new Error('Invalid GitHub repository key.')
      return runSerialized(async () => {
        const file = fileFor()
        const doc = await readAll(file)
        const existing = doc[repoKey] ?? []
        const editingId = input.id?.trim() || undefined

        const nameError = validateGitHubIssueFilterName(input.name, existing, editingId)
        if (nameError) throw new Error(nameError)

        const query = input.query.trim()
        const queryValidation = validateGitHubIssueFilterQuery(query)
        if (!queryValidation.valid) throw new Error(queryValidation.error ?? 'Invalid filter query.')

        const cleanName = input.name.trim()
        let saved: GitHubIssueFilter
        let nextList: GitHubIssueFilter[]

        if (editingId) {
          const index = existing.findIndex((item) => item.id === editingId)
          if (index === -1) throw new Error('That filter no longer exists.')
          saved = { id: editingId, name: cleanName, query }
          nextList = existing.map((item) => (item.id === editingId ? saved : item))
        } else {
          saved = { id: randomUUID(), name: cleanName, query }
          nextList = [...existing, saved]
        }

        doc[repoKey] = nextList
        await writeAll(file, doc)
        return { filter: saved, filters: nextList }
      })
    },

    async remove(rawRepoKey: string, filterId: string): Promise<GitHubIssueFilter[]> {
      const repoKey = normalizeGitHubFilterRepoKey(rawRepoKey)
      if (!repoKey) return []
      return runSerialized(async () => {
        const file = fileFor()
        const doc = await readAll(file)
        const existing = doc[repoKey] ?? []
        const nextList = existing.filter((item) => item.id !== filterId)
        if (nextList.length > 0) doc[repoKey] = nextList
        else delete doc[repoKey]
        await writeAll(file, doc)
        return nextList
      })
    },

    async reorder(rawRepoKey: string, filterIds: readonly string[]): Promise<GitHubIssueFilter[]> {
      const repoKey = normalizeGitHubFilterRepoKey(rawRepoKey)
      if (!repoKey) return []
      return runSerialized(async () => {
        const file = fileFor()
        const doc = await readAll(file)
        const existing = doc[repoKey] ?? []
        if (existing.length === 0) return []
        const byId = new Map(existing.map((item) => [item.id, item]))
        const seen = new Set<string>()
        const reordered: GitHubIssueFilter[] = []
        for (const id of filterIds) {
          const found = byId.get(id)
          if (!found || seen.has(id)) continue
          seen.add(id)
          reordered.push(found)
        }
        for (const item of existing) {
          if (!seen.has(item.id)) reordered.push(item)
        }
        doc[repoKey] = reordered
        await writeAll(file, doc)
        return reordered
      })
    },
  }
}
