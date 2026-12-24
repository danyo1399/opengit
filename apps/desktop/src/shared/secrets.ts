/**
 * Shared types and pure helpers for the profile-level managed secrets store.
 *
 * Secret values are write-only across the IPC boundary: none of the metadata
 * types defined here ever carry a plaintext or encrypted secret value.
 */

/** Allowed characters for a managed secret name (non-empty, immutable after creation). */
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9_-]+$/

/** Valid `${secret:NAME}` placeholder token inside configuration values. */
export const SECRET_PLACEHOLDER_PATTERN = /\$\{secret:([A-Za-z0-9_-]+)\}/g

/** Any `${secret:...}` token, used to detect malformed secret placeholders. */
const ANY_SECRET_PLACEHOLDER_PATTERN = /\$\{secret:([^}]*)\}/g

/** A configuration entry referencing a managed secret via `${secret:NAME}`. */
export interface SecretReference {
  /** Consumer category, e.g. `'mcp-server'`. */
  kind: string
  /** Consumer identifier, e.g. MCP server name. */
  id: string
  /** Human-readable consumer label shown in UI and delete warnings. */
  label: string
  /** Optional field path within the consumer, e.g. `env.GITHUB_TOKEN` or `headers.Authorization`. */
  location?: string
}

/** Public metadata for a stored secret. Never includes the secret value. */
export interface SecretMetadata {
  name: string
  description: string
  createdAt: string
  updatedAt: string
  /** True when the secret value is stored encrypted via OS keychain (`safeStorage`). */
  encrypted: boolean
  /** True when an encrypted entry could not be decrypted by the current OS keychain. */
  decryptError?: boolean
  /** Known configuration references to `${secret:<name>}`. */
  references: SecretReference[]
}

/** Snapshot returned by `secrets.list()` and broadcast on `secrets:changed`. */
export interface SecretsListResult {
  secrets: SecretMetadata[]
  /** Whether OS keychain encryption (`safeStorage`) is currently available. */
  encryptionAvailable: boolean
  /** True when at least one stored secret is currently stored in plaintext fallback mode. */
  hasPlaintextFallback: boolean
}

export interface SecretSetInput {
  name: string
  value: string
  description?: string
}

export interface SecretReplaceValueInput {
  name: string
  value: string
}

export interface SecretUpdateDescriptionInput {
  name: string
  description: string
}

export interface SecretMutationResult {
  secret: SecretMetadata
  state: SecretsListResult
}

/** Format the configuration placeholder syntax for a secret name. */
export function formatSecretPlaceholder(name: string): string {
  return `\${secret:${name}}`
}

/**
 * Validate a secret name.
 * Names are non-empty `[A-Za-z0-9_-]+`, case-sensitive, and reject case-insensitive duplicates.
 */
export function validateSecretName(name: string, existingNames?: readonly string[]): string | undefined {
  if (typeof name !== 'string' || name.length === 0) {
    return 'Enter a secret name.'
  }
  if (!SECRET_NAME_PATTERN.test(name)) {
    return 'Secret names may only contain letters, digits, underscores, and hyphens (A-Z, a-z, 0-9, _, -).'
  }
  if (existingNames) {
    const lower = name.toLowerCase()
    const match = existingNames.find((existing) => existing.toLowerCase() === lower)
    if (match) {
      if (match === name) {
        return `A secret named "${match}" already exists.`
      }
      return `A secret named "${match}" already exists (names cannot differ only by case).`
    }
  }
  return undefined
}

/** Validate a write-only secret value submitted for creation or replacement. */
export function validateSecretValue(value: string): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return 'Enter a secret value.'
  }
  return undefined
}

/** Normalize an optional secret description. */
export function normalizeSecretDescription(description: string | undefined): string {
  return typeof description === 'string' ? description.trim() : ''
}

/** Extract unique valid secret names referenced via `${secret:NAME}` in order of appearance. */
export function extractSecretPlaceholders(text: string): string[] {
  if (!text) return []
  const names: string[] = []
  const seen = new Set<string>()
  SECRET_PLACEHOLDER_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SECRET_PLACEHOLDER_PATTERN.exec(text)) !== null) {
    const name = match[1]
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/**
 * Return any malformed `${secret:...}` tokens whose name portion does not match `[A-Za-z0-9_-]+`.
 * Useful for catching typos like `${secret:}` or `${secret:my token}`.
 */
export function findInvalidSecretPlaceholders(text: string): string[] {
  if (!text) return []
  const invalid: string[] = []
  const seen = new Set<string>()
  ANY_SECRET_PLACEHOLDER_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ANY_SECRET_PLACEHOLDER_PATTERN.exec(text)) !== null) {
    const full = match[0]
    const inner = match[1]
    if (!SECRET_NAME_PATTERN.test(inner) && !seen.has(full)) {
      seen.add(full)
      invalid.push(full)
    }
  }
  return invalid
}

/**
 * Return secret names referenced via `${secret:NAME}` in `text` that are not present
 * in `knownNames` (exact case-sensitive match).
 */
export function findMissingSecretReferences(
  text: string,
  knownNames: ReadonlySet<string> | readonly string[],
): string[] {
  const referenced = extractSecretPlaceholders(text)
  if (referenced.length === 0) return []
  const known = knownNames instanceof Set ? knownNames : new Set(knownNames)
  return referenced.filter((name) => !known.has(name))
}

/**
 * Insert `${secret:NAME}` into a text value at the specified selection range (or at the end).
 * Returns the next text value and the caret position immediately after the inserted placeholder.
 */
export function insertSecretPlaceholder(
  currentValue: string,
  secretName: string,
  selection?: { start: number | null; end: number | null },
): { value: string; caret: number } {
  const token = formatSecretPlaceholder(secretName)
  const start =
    selection?.start !== undefined && selection.start !== null
      ? Math.max(0, Math.min(selection.start, currentValue.length))
      : currentValue.length
  const end =
    selection?.end !== undefined && selection.end !== null
      ? Math.max(start, Math.min(selection.end, currentValue.length))
      : start
  const value = currentValue.slice(0, start) + token + currentValue.slice(end)
  return { value, caret: start + token.length }
}

/** Format a human-readable reference entry for delete warnings and tooltips. */
export function formatSecretReference(ref: SecretReference): string {
  return ref.location ? `${ref.label} (${ref.location})` : ref.label
}

/** Construct a clean metadata-only object to guarantee no secret fields leak across boundaries. */
export function toPublicSecretMetadata(entry: SecretMetadata): SecretMetadata {
  return {
    name: entry.name,
    description: entry.description,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    encrypted: entry.encrypted,
    ...(entry.decryptError ? { decryptError: true } : {}),
    references: entry.references.map((ref) => ({
      kind: ref.kind,
      id: ref.id,
      label: ref.label,
      ...(ref.location ? { location: ref.location } : {}),
    })),
  }
}
