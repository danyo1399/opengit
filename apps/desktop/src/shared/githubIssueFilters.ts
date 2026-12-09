/**
 * Saved GitHub issue filters: repository-scoped filter definitions, query
 * tokenization and validation, syntax reference metadata, and persistence
 * document normalization. Shared by main and renderer; free of Node/DOM APIs.
 */

export interface GitHubIssueFilter {
  id: string
  name: string
  query: string
}

export interface GitHubIssueFilterInput {
  id?: string
  name: string
  query: string
}

export interface GitHubIssueFilterValidation {
  valid: boolean
  error?: string
}

export interface GitHubFilterSyntaxOperator {
  label: string
  examples: readonly string[]
}

export const GITHUB_FILTER_SYNTAX_HELP_URL = 'https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/filtering-and-searching-issues-and-pull-requests'

export const GITHUB_FILTER_SYNTAX_OPERATORS: readonly GitHubFilterSyntaxOperator[] = [
  { label: 'Assignee', examples: ['assignee:user_name', 'assignee:@me', 'assignee:none'] },
  { label: 'Assignee (any)', examples: ['assignee:*'] },
  { label: 'Creator', examples: ['creator:user_name', 'author:user_name'] },
  { label: 'Mentioned', examples: ['mentioned:user_name'] },
  { label: 'State', examples: ['state:open', 'state:closed', 'state:all'] },
  { label: 'Milestone', examples: ['milestone:milestone_name', 'milestone:*'] },
  { label: 'Labels', examples: ['labels:label_name,label_name', 'label:bug'] },
  { label: 'Since', examples: ['since:2024-01-15', 'since:2024-01-15T19:20:16Z'] },
  { label: 'Sorting', examples: ['sort:created', 'sort:updated', 'sort:comments'] },
  { label: 'Sorting Direction', examples: ['direction:asc', 'direction:desc'] },
]

const VALID_STATES = new Set(['open', 'closed', 'all'])
const VALID_IS_VALUES = new Set(['open', 'closed', 'all', 'issue', 'locked', 'unlocked', 'public', 'private', 'pinned', 'unpinned'])
const VALID_DIRECTIONS = new Set(['asc', 'desc'])
const VALID_NO_VALUES = new Set(['label', 'milestone', 'assignee', 'project', 'type'])
const SORT_VALUE_RE = /^(created|updated|comments|interactions|reactions(?:-(?:\+1|-1|smile|tada|thinking_face|heart|rocket|eyes))?)(?:-(asc|desc))?$/i
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2}))?$/i
const KNOWN_STRING_OPERATORS = new Set([
  'label',
  'assignee',
  'author',
  'creator',
  'mentions',
  'mentioned',
  'commenter',
  'involves',
  'milestone',
  'created',
  'updated',
  'closed',
  'comments',
  'reactions',
  'interactions',
  'in',
  'reason',
  'type',
  'linked',
  'project',
  'team',
])

/** Canonical key for a GitHub repository slug (`owner/repo` or `host/owner/repo`). */
export function normalizeGitHubFilterRepoKey(slug: string): string {
  return slug.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
}

/**
 * Split a GitHub filter query into whitespace-separated tokens while keeping
 * double-quoted segments together (for example `label:"good first issue"` or `"exact phrase"`).
 */
export function tokenizeGitHubFilterQuery(query: string): { tokens: string[]; error?: string } {
  const tokens: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < query.length; i += 1) {
    const ch = query[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }

  if (inQuotes) {
    return { tokens: [], error: 'Unclosed quote in filter query.' }
  }
  if (current) tokens.push(current)
  return { tokens }
}

/** Split a string on commas outside double quotes. */
export function splitUnquotedCommas(value: string): string[] {
  const parts: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (!inQuotes && ch === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function stripOuterQuotes(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value
}

function isValidIsoDateOrDatetime(value: string): boolean {
  const match = ISO_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return false
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4])
    const minute = Number(match[5])
    const second = Number(match[6])
    if (hour > 23 || minute > 59 || second > 59) return false
    const tz = match[7]
    if (tz && tz.toUpperCase() !== 'Z') {
      const [tzHour, tzMinute] = tz.slice(1).split(':').map(Number)
      if (tzHour > 23 || tzMinute > 59) return false
    }
  }
  return true
}

/** Validate a GitHub issue filter query before saving or previewing. */
export function validateGitHubIssueFilterQuery(query: string): GitHubIssueFilterValidation {
  if (!query.trim()) return { valid: true }

  const tokenized = tokenizeGitHubFilterQuery(query)
  if (tokenized.error) return { valid: false, error: tokenized.error }

  for (const token of tokenized.tokens) {
    if (token.startsWith('"') || token.startsWith('-"')) continue
    if (/^-?:/.test(token)) return { valid: false, error: 'Invalid operator ":".' }

    const operatorMatch = /^(-?)([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(token)
    if (!operatorMatch) continue

    const negated = operatorMatch[1] === '-'
    const key = operatorMatch[2].toLowerCase()
    const rawValue = operatorMatch[3]
    const unquoted = stripOuterQuotes(rawValue)

    if (!unquoted) {
      return { valid: false, error: `Missing value for "${key}:".` }
    }

    switch (key) {
      case 'state':
        if (negated) return { valid: false, error: 'state: cannot be negated.' }
        if (!VALID_STATES.has(unquoted.toLowerCase())) {
          return { valid: false, error: 'state: must be open, closed, or all.' }
        }
        break
      case 'is':
        if (!VALID_IS_VALUES.has(unquoted.toLowerCase())) {
          return { valid: false, error: `Unsupported value "${unquoted}" for "is:".` }
        }
        break
      case 'direction':
        if (negated) return { valid: false, error: 'direction: cannot be negated.' }
        if (!VALID_DIRECTIONS.has(unquoted.toLowerCase())) {
          return { valid: false, error: 'direction: must be asc or desc.' }
        }
        break
      case 'sort':
        if (negated) return { valid: false, error: 'sort: cannot be negated.' }
        if (!SORT_VALUE_RE.test(unquoted)) {
          return { valid: false, error: `Unsupported sort value "${unquoted}".` }
        }
        break
      case 'since':
        if (negated) return { valid: false, error: 'since: cannot be negated.' }
        if (!isValidIsoDateOrDatetime(unquoted)) {
          return { valid: false, error: 'since: must be a valid ISO-8601 date (e.g. 2024-01-15).' }
        }
        break
      case 'no':
        if (!VALID_NO_VALUES.has(unquoted.toLowerCase())) {
          return { valid: false, error: `Unsupported value "${unquoted}" for "no:".` }
        }
        break
      case 'labels': {
        const segments = splitUnquotedCommas(rawValue)
        if (segments.some((segment) => !stripOuterQuotes(segment).trim())) {
          return { valid: false, error: 'Missing label name in "labels:".' }
        }
        break
      }
      default:
        if (!KNOWN_STRING_OPERATORS.has(key)) {
          return { valid: false, error: `Unknown operator "${key}:".` }
        }
        break
    }
  }

  return { valid: true }
}

/** Validate a saved filter name against empty, length, and case-insensitive uniqueness constraints. */
export function validateGitHubIssueFilterName(
  name: string,
  existing: readonly GitHubIssueFilter[],
  editingId?: string,
): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'Enter a name for this filter.'
  if (trimmed.length > 80) return 'Filter name must be 80 characters or fewer.'
  const lower = trimmed.toLowerCase()
  const duplicate = existing.some((item) => item.id !== editingId && item.name.trim().toLowerCase() === lower)
  if (duplicate) return 'A filter with this name already exists.'
  return undefined
}

/** Generate a unique copy name (`Name (copy)`, `Name (copy 2)`, ...) for duplicating a filter. */
export function nextDuplicateFilterName(baseName: string, existing: readonly GitHubIssueFilter[]): string {
  const taken = new Set(existing.map((item) => item.name.trim().toLowerCase()))
  const clean = baseName.trim() || 'Filter'
  const first = `${clean} (copy)`
  if (!taken.has(first.toLowerCase())) return first
  let index = 2
  while (taken.has(`${clean} (copy ${index})`.toLowerCase())) {
    index += 1
  }
  return `${clean} (copy ${index})`
}

function normalizeFilterEntry(raw: unknown): GitHubIssueFilter | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const entry = raw as Record<string, unknown>
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  const query = typeof entry.query === 'string' ? entry.query : ''
  if (!id || !name) return null
  return { id, name, query }
}

/** Normalize the persisted `github-issue-filters.json` document from disk. */
export function normalizeGitHubIssueFiltersDocument(raw: unknown): Record<string, GitHubIssueFilter[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, GitHubIssueFilter[]> = {}

  for (const [rawKey, rawList] of Object.entries(raw as Record<string, unknown>)) {
    const repoKey = normalizeGitHubFilterRepoKey(rawKey)
    if (!repoKey || !Array.isArray(rawList)) continue
    const seenIds = new Set<string>(result[repoKey]?.map((item) => item.id) ?? [])
    const items = result[repoKey] ? [...result[repoKey]] : []
    for (const rawItem of rawList) {
      const normalized = normalizeFilterEntry(rawItem)
      if (!normalized || seenIds.has(normalized.id)) continue
      seenIds.add(normalized.id)
      items.push(normalized)
    }
    if (items.length > 0) result[repoKey] = items
  }

  return result
}
