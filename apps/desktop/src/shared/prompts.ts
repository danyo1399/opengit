/**
 * Shared types, normalization, validation, and formatting helpers for the
 * profile- and repository-scoped prompt library.
 */

export type PromptScope = 'profile' | 'repo'

export interface StoredPrompt {
  id: string
  label: string
  body: string
}

export interface PromptEntry extends StoredPrompt {
  scope: PromptScope
  repoCommonDir?: string
}

export interface PromptLibrary {
  profile: PromptEntry[]
  repositories: Record<string, PromptEntry[]>
}

export interface PromptListResult extends PromptLibrary {
  repo: PromptEntry[]
}

export interface PromptSaveInput {
  id?: string
  label?: string
  body: string
  scope: PromptScope
  repoCommonDir?: string
}

export interface PromptSaveResult extends PromptLibrary {
  prompt: PromptEntry
}

export interface StoredPromptsDocument {
  profile: StoredPrompt[]
  repositories: Record<string, StoredPrompt[]>
}

/** Canonical string key for a repository common directory. */
export function normalizePromptRepoKey(repoPath: string): string {
  return repoPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

/** Normalize CRLF/CR line endings in prompt bodies to LF. */
export function normalizePromptBody(body: string): string {
  return body.replace(/\r\n?/g, '\n')
}

/** Return the first trimmed non-empty line of a prompt body. */
export function defaultPromptLabel(body: string): string {
  for (const line of normalizePromptBody(body).split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/** Resolve a prompt's display label, falling back to the first non-empty line of `body`. */
export function resolvePromptLabel(label: string | undefined, body: string): string {
  return label?.trim() || defaultPromptLabel(body)
}

/** Validate a prompt save request. Returns an error message when invalid. */
export function validatePromptInput(input: PromptSaveInput): string | undefined {
  if (typeof input.body !== 'string' || input.body.trim() === '') {
    return 'Enter prompt text.'
  }
  if (input.scope !== 'profile' && input.scope !== 'repo') {
    return 'Invalid prompt scope.'
  }
  if (input.scope === 'repo' && (typeof input.repoCommonDir !== 'string' || input.repoCommonDir.trim() === '')) {
    return 'Repository scope requires a repository.'
  }
  return undefined
}

function normalizePromptEntry(
  raw: unknown,
  scope: PromptScope,
  repoCommonDir: string | undefined,
  seenIds: Set<string>,
): PromptEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string') return null
  const id = record.id.trim()
  if (!id || seenIds.has(id)) return null
  if (typeof record.body !== 'string') return null
  const body = normalizePromptBody(record.body)
  if (!body.trim()) return null
  const label = resolvePromptLabel(typeof record.label === 'string' ? record.label : undefined, body)
  if (!label) return null
  seenIds.add(id)
  return scope === 'repo' && repoCommonDir ? { id, label, body, scope, repoCommonDir } : { id, label, body, scope }
}

/** Tolerantly parse a `prompts.json` document into a normalized `PromptLibrary`. */
export function normalizePromptsDocument(raw: unknown): PromptLibrary {
  const empty: PromptLibrary = { profile: [], repositories: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  const record = raw as Record<string, unknown>
  const seenIds = new Set<string>()

  const profile: PromptEntry[] = []
  if (Array.isArray(record.profile)) {
    for (const item of record.profile) {
      const entry = normalizePromptEntry(item, 'profile', undefined, seenIds)
      if (entry) profile.push(entry)
    }
  }

  const repositories: Record<string, PromptEntry[]> = {}
  if (record.repositories && typeof record.repositories === 'object' && !Array.isArray(record.repositories)) {
    for (const [rawKey, rawList] of Object.entries(record.repositories as Record<string, unknown>)) {
      const trimmedKey = rawKey.trim()
      if (!trimmedKey || !Array.isArray(rawList)) continue
      const key = normalizePromptRepoKey(trimmedKey)
      const bucket = repositories[key] ?? []
      for (const item of rawList) {
        const entry = normalizePromptEntry(item, 'repo', key, seenIds)
        if (entry) bucket.push(entry)
      }
      if (bucket.length > 0) repositories[key] = bucket
    }
  }

  return { profile, repositories }
}

/** Strip redundant scope/repo metadata before writing `prompts.json` to disk. */
export function serializePromptsDocument(library: PromptLibrary): StoredPromptsDocument {
  const profile: StoredPrompt[] = library.profile.map(({ id, label, body }) => ({ id, label, body }))
  const repositories: Record<string, StoredPrompt[]> = {}
  for (const [rawKey, entries] of Object.entries(library.repositories)) {
    const key = normalizePromptRepoKey(rawKey)
    if (entries.length === 0) continue
    repositories[key] = entries.map(({ id, label, body }) => ({ id, label, body }))
  }
  return { profile, repositories }
}

/** Return repository-scoped prompts for `repoCommonDir` and profile-scoped prompts. */
export function promptsForRepo(
  library: Pick<PromptLibrary, 'profile' | 'repositories'>,
  repoCommonDir?: string | null,
): { repo: PromptEntry[]; profile: PromptEntry[] } {
  const key = repoCommonDir?.trim() ? normalizePromptRepoKey(repoCommonDir.trim()) : ''
  const repo = key ? (library.repositories[key] ?? []) : []
  return { repo, profile: library.profile }
}

/**
 * Prepare a prompt body for pasting into a PTY: normalize line endings to LF
 * and strip trailing newlines so it never auto-submits.
 */
export function terminalPromptPasteText(body: string): string {
  return normalizePromptBody(body).replace(/\n+$/, '')
}
