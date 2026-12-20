/**
 * Profile-scoped prompt library persistence stored in `prompts.json` inside
 * the active profile's data directory. Never writes into any repository tree.
 */
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  normalizePromptBody,
  normalizePromptRepoKey,
  normalizePromptsDocument,
  promptsForRepo,
  resolvePromptLabel,
  serializePromptsDocument,
  validatePromptInput,
  type PromptEntry,
  type PromptLibrary,
  type PromptListResult,
  type PromptSaveInput,
  type PromptSaveResult,
} from '../shared/prompts'
import { recordActivityError } from './activity'
import { logger } from './log'

const log = logger('prompts')

export const PROMPTS_FILE = 'prompts.json'

export interface PromptStore {
  list(repoCommonDir?: string | null): Promise<PromptListResult>
  save(input: PromptSaveInput): Promise<PromptSaveResult>
  delete(id: string): Promise<PromptLibrary>
}

async function readAll(file: string): Promise<PromptLibrary> {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return normalizePromptsDocument(raw)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('could not read prompts; falling back to empty', { file, error })
      recordActivityError({ label: 'Prompts', detail: file, error })
    }
    return { profile: [], repositories: {} }
  }
}

async function writeAll(file: string, library: PromptLibrary): Promise<void> {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  await fs.writeFile(temp, `${JSON.stringify(serializePromptsDocument(library), null, 2)}\n`, 'utf8')
  await fs.rename(temp, file)
}

function findPromptLocation(library: PromptLibrary, id: string): { scope: 'profile' } | { scope: 'repo'; repoKey: string } | null {
  if (library.profile.some((entry) => entry.id === id)) return { scope: 'profile' }
  for (const [repoKey, entries] of Object.entries(library.repositories)) {
    if (entries.some((entry) => entry.id === id)) return { scope: 'repo', repoKey }
  }
  return null
}

function removeById(library: PromptLibrary, id: string): { library: PromptLibrary; removed: boolean } {
  const profile = library.profile.filter((entry) => entry.id !== id)
  let removed = profile.length !== library.profile.length
  const repositories: Record<string, PromptEntry[]> = {}
  for (const [repoKey, entries] of Object.entries(library.repositories)) {
    const next = entries.filter((entry) => entry.id !== id)
    if (next.length !== entries.length) removed = true
    if (next.length > 0) repositories[repoKey] = next
  }
  return { library: { profile, repositories }, removed }
}

export function createPromptStore(
  storageDir: () => string,
  onChanged?: (library: PromptLibrary) => void,
): PromptStore {
  let pending: Promise<void> = Promise.resolve()

  const fileFor = (): string => path.join(storageDir(), PROMPTS_FILE)

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pending.then(fn, fn)
    pending = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  return {
    async list(repoCommonDir?: string | null): Promise<PromptListResult> {
      await pending
      const library = await readAll(fileFor())
      const { repo } = promptsForRepo(library, repoCommonDir)
      return { ...library, repo }
    },

    async save(input: PromptSaveInput): Promise<PromptSaveResult> {
      const error = validatePromptInput(input)
      if (error) throw new Error(error)

      return runSerialized(async () => {
        const file = fileFor()
        const current = await readAll(file)
        const editingId = input.id?.trim() || undefined
        const body = normalizePromptBody(input.body)
        const label = resolvePromptLabel(input.label, body)
        const targetRepoKey = input.scope === 'repo' ? normalizePromptRepoKey(input.repoCommonDir!.trim()) : undefined

        const saved: PromptEntry =
          input.scope === 'repo' && targetRepoKey
            ? { id: editingId ?? randomUUID(), label, body, scope: 'repo', repoCommonDir: targetRepoKey }
            : { id: editingId ?? randomUUID(), label, body, scope: 'profile' }

        let next: PromptLibrary
        if (editingId) {
          const existing = findPromptLocation(current, editingId)
          if (!existing) throw new Error('That prompt no longer exists.')

          const sameBucket =
            existing.scope === saved.scope &&
            (saved.scope === 'profile' || (existing.scope === 'repo' && existing.repoKey === targetRepoKey))

          if (sameBucket) {
            if (saved.scope === 'profile') {
              next = {
                profile: current.profile.map((entry) => (entry.id === editingId ? saved : entry)),
                repositories: current.repositories,
              }
            } else {
              const bucket = current.repositories[targetRepoKey!] ?? []
              next = {
                profile: current.profile,
                repositories: {
                  ...current.repositories,
                  [targetRepoKey!]: bucket.map((entry) => (entry.id === editingId ? saved : entry)),
                },
              }
            }
          } else {
            const stripped = removeById(current, editingId).library
            if (saved.scope === 'profile') {
              next = {
                profile: [...stripped.profile, saved],
                repositories: stripped.repositories,
              }
            } else {
              const bucket = stripped.repositories[targetRepoKey!] ?? []
              next = {
                profile: stripped.profile,
                repositories: {
                  ...stripped.repositories,
                  [targetRepoKey!]: [...bucket, saved],
                },
              }
            }
          }
        } else if (saved.scope === 'profile') {
          next = {
            profile: [...current.profile, saved],
            repositories: current.repositories,
          }
        } else {
          const bucket = current.repositories[targetRepoKey!] ?? []
          next = {
            profile: current.profile,
            repositories: {
              ...current.repositories,
              [targetRepoKey!]: [...bucket, saved],
            },
          }
        }

        await writeAll(file, next)
        onChanged?.(next)
        return { ...next, prompt: saved }
      })
    },

    async delete(id: string): Promise<PromptLibrary> {
      const targetId = id.trim()
      return runSerialized(async () => {
        const file = fileFor()
        const current = await readAll(file)
        if (!targetId) return current
        const { library: next, removed } = removeById(current, targetId)
        if (!removed) return current
        await writeAll(file, next)
        onChanged?.(next)
        return next
      })
    },
  }
}
