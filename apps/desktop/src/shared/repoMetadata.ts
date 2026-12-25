/**
 * Shared types and pure helpers for OpenGit repository metadata exposed to bots
 * and main-process consumers.
 *
 * Pure module free of Node, Electron, and DOM APIs.
 */
import type { Branch, GitflowConfig, Remote } from '@opengit/core'
import type { DefaultBranchSourceKind } from './defaultBranch'
import type { ConflictPreventionRepoSettings } from './types'

/** Sanitized Git remote entry with all embedded credentials stripped/redacted. */
export interface SanitizedRemote {
  name: string
  fetchUrl?: string
  pushUrl?: string
  isDefault: boolean
}

/** Per-repository OpenGit settings surfaced to read-only metadata consumers. */
export interface RepoOpenGitSettings {
  conflictPrevention: ConflictPreventionRepoSettings
  liveServerRoots: string[]
}

/** Effective default branch resolution fields exposed across repository and Git tools. */
export interface EffectiveDefaultBranchInfo {
  defaultBranch: string | null
  defaultBranchSource: DefaultBranchSourceKind
  defaultBranchOverride: string | null
  defaultBranchOverrideStale: boolean
}

/** Complete OpenGit + Git metadata for a repository or linked worktree. */
export interface RepositoryMetadata extends EffectiveDefaultBranchInfo {
  path: string
  canonicalRoot: string | null
  name: string
  alias?: string
  webUrl: string | null
  commonDir?: string
  isBare: boolean
  isLinkedWorktree: boolean
  mainWorktreePath?: string
  isShallow: boolean
  usesLfs: boolean
  exists: boolean
  pinnedRefs: string[]
  pinnedBranches: string[]
  pinnedWorktrees: string[]
  open: boolean
  watched: boolean
  active: boolean
  favorite: boolean
  recent: boolean
  lastOpened: number
  workspaces: string[]
  settings: RepoOpenGitSettings
  gitflow: GitflowConfig | null
  remotes: SanitizedRemote[]
}

const SENSITIVE_QUERY_PARAM = /^(?:access_token|refresh_token|private_token|token|key|api_key|apikey|password|passwd|secret|client_secret|sig|signature|auth|pat)$/i

const TOKEN_LIKE_USERNAME = /^(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|ATATT[A-Za-z0-9_=-]{10,}|x-access-token|oauth2)$/i

const EMBEDDED_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|ATATT[A-Za-z0-9_=-]{20,}|ogk_[A-Za-z0-9_-]{32,})\b/g,
]

function scrubTokens(value: string): string {
  let out = value
  for (const pattern of EMBEDDED_TOKEN_PATTERNS) {
    out = out.replace(pattern, '[redacted]')
  }
  return out
}

/**
 * Strip or redact embedded credentials (userinfo, passwords, PATs, and
 * credential query parameters) from a Git remote URL while preserving clean
 * repository addresses (including standard `git@host:org/repo.git` SSH remotes).
 */
export function sanitizeRemoteUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return ''

  // Standard scheme:// URLs (https://, http://, ssh://, git://, etc.)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const protocol = parsed.protocol.toLowerCase()
      if (protocol === 'http:' || protocol === 'https:') {
        parsed.username = ''
        parsed.password = ''
      } else {
        if (parsed.password) parsed.password = ''
        if (parsed.username && TOKEN_LIKE_USERNAME.test(parsed.username)) {
          parsed.username = ''
        }
      }
      if (parsed.searchParams) {
        const keys = [...parsed.searchParams.keys()]
        for (const key of keys) {
          if (SENSITIVE_QUERY_PARAM.test(key)) {
            parsed.searchParams.delete(key)
          }
        }
      }
      return scrubTokens(parsed.toString())
    } catch {
      // Malformed scheme URL: fall back to regex stripping of userinfo.
      const stripped = trimmed
        .replace(/^(https?:\/\/)[^/\s@]+@/i, '$1')
        .replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/\s@:]+):[^/\s@]*@/i, '$1$2@')
        .replace(/([?&])(access_token|refresh_token|private_token|token|key|api_key|apikey|password|passwd|secret|client_secret|sig|signature|auth|pat)=[^&#]*/gi, '$1$2=[redacted]')
      return scrubTokens(stripped)
    }
  }

  // SCP-style SSH URL: `user:password@host:org/repo.git` or `token@host:org/repo.git`
  const scpMatch = /^([^/\s@:]+)(?::([^/\s@]*))?@([^/\s:]+:.+)$/.exec(trimmed)
  if (scpMatch) {
    const [, user, password, rest] = scpMatch
    if (TOKEN_LIKE_USERNAME.test(user)) {
      return scrubTokens(rest)
    }
    if (password !== undefined) {
      return scrubTokens(`${user}@${rest}`)
    }
    return scrubTokens(trimmed)
  }

  return scrubTokens(trimmed)
}

/** Return a copy of `remote` with credentials stripped/redacted from `fetchUrl` and `pushUrl`. */
export function sanitizeRemote(remote: Remote): SanitizedRemote {
  const fetchUrl = sanitizeRemoteUrl(remote.fetchUrl)
  const pushUrl = sanitizeRemoteUrl(remote.pushUrl)
  return {
    name: remote.name,
    ...(fetchUrl !== undefined ? { fetchUrl } : {}),
    ...(pushUrl !== undefined ? { pushUrl } : {}),
    isDefault: remote.isDefault,
  }
}

/** Full Git ref name (`refs/heads/...` or `refs/remotes/...`) for a `Branch`. */
export function branchFullRef(branch: Pick<Branch, 'name' | 'isLocal' | 'isRemote'>): string {
  return branch.isRemote ? `refs/remotes/${branch.name}` : `refs/heads/${branch.name}`
}

/**
 * Resolve the full Git ref name of the effective default branch among `branches`.
 * Prefers a local branch matching `effectiveBranch` and falls back to a remote-tracking
 * branch matching `effectiveBranch` (e.g. `origin/develop`).
 */
export function resolveDefaultBranchRef(
  branches: readonly Branch[],
  effectiveBranch: string | null | undefined,
): string | null {
  if (!effectiveBranch) return null
  const localMatch = branches.find((branch) => branch.isLocal && branch.name === effectiveBranch)
  if (localMatch) return branchFullRef(localMatch)
  const remoteMatch = branches.find((branch) => branch.isRemote && branch.name === effectiveBranch)
  if (remoteMatch) return branchFullRef(remoteMatch)
  return null
}

/**
 * Format an ordered list of pinned branch labels into a bounded single-line summary
 * suitable for `list_repositories` entries (preserving order and indicating omitted count).
 */
export function formatPinnedBranchesInline(
  labels: readonly string[],
  options: { maxItems?: number; maxChars?: number } = {},
): string {
  if (labels.length === 0) return ''
  const maxItems = options.maxItems ?? 5
  const maxChars = options.maxChars ?? 120
  const shown: string[] = []
  let chars = 0

  for (const label of labels) {
    if (shown.length >= maxItems) break
    const separatorLen = shown.length > 0 ? 2 : 0
    const nextLen = chars + separatorLen + label.length
    if (shown.length > 0 && nextLen > maxChars) break
    if (shown.length === 0 && label.length > maxChars) {
      shown.push(`${label.slice(0, Math.max(1, maxChars - 1))}…`)
      chars = maxChars
      break
    }
    shown.push(label)
    chars = nextLen
  }

  const remaining = labels.length - shown.length
  return remaining > 0 ? `${shown.join(', ')} (+${remaining} more)` : shown.join(', ')
}
