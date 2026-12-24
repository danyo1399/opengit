/**
 * Profile-scoped managed secrets store persisted in `secrets.json` inside the
 * active profile's data directory.
 *
 * Secret values are encrypted with Electron `safeStorage` when the OS keychain
 * is available and fall back to plaintext (explicitly flagged in storage and
 * metadata so the UI can warn) when encryption is unavailable.
 *
 * Exposure boundary:
 * - IPC methods on `store.api` return metadata only and NEVER return stored values.
 * - Placeholder resolution helpers live strictly in the main process and NEVER
 *   expose values to models, bots, transcripts, or logs.
 */
import { safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { SecretsApi } from '../shared/api'
import {
  extractSecretPlaceholders,
  findInvalidSecretPlaceholders,
  normalizeSecretDescription,
  SECRET_NAME_PATTERN,
  SECRET_PLACEHOLDER_PATTERN,
  toPublicSecretMetadata,
  validateSecretName,
  validateSecretValue,
  type SecretMetadata,
  type SecretMutationResult,
  type SecretReference,
  type SecretsListResult,
} from '../shared/secrets'
import { recordActivityError } from './activity'
import { logger } from './log'

const log = logger('secrets')

export const SECRETS_FILE = 'secrets.json'
const STORE_VERSION = 1

export type SecretResolutionErrorCode = 'MISSING_SECRET' | 'INVALID_SECRET_REFERENCE' | 'DECRYPT_ERROR'

/**
 * Error thrown when resolving `${secret:NAME}` placeholders fails.
 * Messages and serialized fields NEVER contain resolved secret values or raw surrounding config text.
 */
export class SecretResolutionError extends Error {
  override name = 'SecretResolutionError'
  readonly code: SecretResolutionErrorCode
  readonly secretNames: readonly string[]
  readonly invalidReferences: readonly string[]

  constructor(
    code: SecretResolutionErrorCode,
    message: string,
    options: { secretNames?: readonly string[]; invalidReferences?: readonly string[] } = {},
  ) {
    super(message)
    this.code = code
    this.secretNames = options.secretNames ?? []
    this.invalidReferences = options.invalidReferences ?? []
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      secretNames: [...this.secretNames],
      invalidReferences: [...this.invalidReferences],
    }
  }
}

/** Encryption adapter matching Electron's `safeStorage` surface (injectable for unit tests). */
export interface SecretCrypto {
  isEncryptionAvailable(): boolean
  encryptString(plaintext: string): Buffer
  decryptString(ciphertext: Buffer): string
}

/** Returns secret name -> list of references found in a configuration surface. */
export type SecretReferenceFinder = () =>
  | Promise<Map<string, SecretReference[]>>
  | Map<string, SecretReference[]>

interface StoredSecretEntry {
  name: string
  description: string
  createdAt: string
  updatedAt: string
  encrypted: boolean
  valueEncrypted?: string
  valuePlaintext?: string
}

interface StoredSecretsDocument {
  version: number
  secrets: StoredSecretEntry[]
}

interface LoadedSecret {
  entry: StoredSecretEntry
  value: string | null
  decryptError: boolean
}

export interface CreateSecretsStoreOptions {
  crypto?: SecretCrypto
  now?: () => Date
  onChanged?: (state: SecretsListResult) => void
  /** Additional reference finders beyond the built-in profile MCP config scanner. */
  referenceFinders?: SecretReferenceFinder[]
  /** Set false to disable the default `agent-runtime/mcp.json` reference scanner. */
  includeDefaultMcpReferenceFinder?: boolean
}

export interface SecretsStore {
  /** Metadata-only IPC surface safe to register for renderer calls. Never returns values or exposes resolution helpers. */
  api: SecretsApi
  list(): Promise<SecretsListResult>
  set(name: string, value: string, description?: string): Promise<SecretMutationResult>
  replaceValue(name: string, value: string): Promise<SecretMutationResult>
  updateDescription(name: string, description: string): Promise<SecretMutationResult>
  delete(name: string): Promise<SecretsListResult>
  findSecretReferences(name: string): Promise<SecretReference[]>
  resolveSecretPlaceholders(text: string): Promise<string>
  resolveRecordSecrets(record: Record<string, string> | undefined): Promise<Record<string, string> | undefined>
  resolveMcpServerSecrets<T extends { env?: Record<string, string>; headers?: Record<string, string> }>(
    entry: T,
  ): Promise<T>
  redactSecrets(text: string): Promise<string>
  registerReferenceFinder(finder: SecretReferenceFinder): () => void
}

/** Default OS keychain adapter backed by Electron `safeStorage`. */
export function createElectronSecretCrypto(): SecretCrypto {
  return {
    isEncryptionAvailable() {
      if (process.env.OPENGIT_MOCK_KEYCHAIN_UNAVAILABLE === '1') return false
      try {
        return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
      } catch {
        return false
      }
    },
    encryptString(plaintext: string) {
      return safeStorage.encryptString(plaintext)
    },
    decryptString(ciphertext: Buffer) {
      return safeStorage.decryptString(ciphertext)
    },
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeStoredEntries(raw: unknown): StoredSecretEntry[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw.secrets)) return []
  const result: StoredSecretEntry[] = []
  const seenLower = new Set<string>()
  const fallbackIso = new Date(0).toISOString()

  for (const item of raw.secrets) {
    if (!isPlainRecord(item)) continue
    const name = typeof item.name === 'string' ? item.name : ''
    if (!SECRET_NAME_PATTERN.test(name)) continue
    const lower = name.toLowerCase()
    if (seenLower.has(lower)) continue

    const encrypted = Boolean(item.encrypted)
    const valueEncrypted = typeof item.valueEncrypted === 'string' && item.valueEncrypted.length > 0 ? item.valueEncrypted : undefined
    const valuePlaintext = typeof item.valuePlaintext === 'string' && item.valuePlaintext.length > 0 ? item.valuePlaintext : undefined

    if (encrypted && !valueEncrypted) continue
    if (!encrypted && !valuePlaintext) continue

    seenLower.add(lower)
    const createdAt = typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : fallbackIso
    const updatedAt = typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : createdAt
    const description = typeof item.description === 'string' ? item.description : ''

    result.push({
      name,
      description,
      createdAt,
      updatedAt,
      encrypted,
      ...(encrypted ? { valueEncrypted } : { valuePlaintext }),
    })
  }

  return result
}

async function readStoredEntries(file: string): Promise<StoredSecretEntry[]> {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown
    return normalizeStoredEntries(raw)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('secrets file unreadable; falling back to empty store', { file, error })
      recordActivityError({ label: 'Secrets', detail: 'Read secrets store', error })
    }
    return []
  }
}

async function writeStoredEntries(file: string, entries: readonly StoredSecretEntry[]): Promise<void> {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`)
  const doc: StoredSecretsDocument = {
    version: STORE_VERSION,
    secrets: entries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      encrypted: entry.encrypted,
      ...(entry.encrypted ? { valueEncrypted: entry.valueEncrypted } : { valuePlaintext: entry.valuePlaintext }),
    })),
  }
  await fs.writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await fs.chmod(temp, 0o600).catch(() => undefined)
  await fs.rename(temp, file)
}

/**
 * Scan the profile's Pi-compatible MCP configuration (`<profileDataDir>/agent-runtime/mcp.json`)
 * for `${secret:NAME}` references inside `mcpServers.<name>.env` and `.headers`.
 */
export async function scanMcpConfigReferences(profileDir: string): Promise<Map<string, SecretReference[]>> {
  const refs = new Map<string, SecretReference[]>()
  const mcpFile = path.join(profileDir, 'agent-runtime', 'mcp.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(mcpFile, 'utf8')) as unknown
  } catch {
    return refs
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) return refs

  const addRef = (secretName: string, ref: SecretReference) => {
    const list = refs.get(secretName) ?? []
    if (!list.some((item) => item.kind === ref.kind && item.id === ref.id && item.location === ref.location)) {
      list.push(ref)
      refs.set(secretName, list)
    }
  }

  for (const [serverName, rawServer] of Object.entries(parsed.mcpServers)) {
    if (!isPlainRecord(rawServer)) continue
    for (const section of ['env', 'headers'] as const) {
      const mapping = rawServer[section]
      if (!isPlainRecord(mapping)) continue
      for (const [fieldKey, fieldValue] of Object.entries(mapping)) {
        if (typeof fieldValue !== 'string') continue
        for (const secretName of extractSecretPlaceholders(fieldValue)) {
          addRef(secretName, {
            kind: 'mcp-server',
            id: serverName,
            label: `MCP server "${serverName}"`,
            location: `${section}.${fieldKey}`,
          })
        }
      }
    }
  }

  return refs
}

function mergeReferenceMaps(maps: readonly Map<string, SecretReference[]>[]): Map<string, SecretReference[]> {
  const merged = new Map<string, SecretReference[]>()
  for (const map of maps) {
    for (const [name, list] of map.entries()) {
      const target = merged.get(name) ?? []
      for (const ref of list) {
        if (!target.some((item) => item.kind === ref.kind && item.id === ref.id && item.location === ref.location)) {
          target.push(ref)
        }
      }
      merged.set(name, target)
    }
  }
  return merged
}

function formatQuotedList(items: readonly string[]): string {
  return items.map((item) => `"${item}"`).join(', ')
}

export function createSecretsStore(
  storageDir: () => string,
  options: CreateSecretsStoreOptions = {},
): SecretsStore {
  const crypto = options.crypto ?? createElectronSecretCrypto()
  const now = options.now ?? (() => new Date())
  const onChanged = options.onChanged
  const finders: SecretReferenceFinder[] = []
  if (options.includeDefaultMcpReferenceFinder !== false) {
    finders.push(() => scanMcpConfigReferences(storageDir()))
  }
  if (options.referenceFinders) {
    finders.push(...options.referenceFinders)
  }

  let pending: Promise<void> = Promise.resolve()

  const fileFor = (): string => path.join(storageDir(), SECRETS_FILE)

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = pending.then(fn, fn)
    pending = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const canEncrypt = (): boolean => {
    try {
      return crypto.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  const encodeValue = (plaintext: string): { encrypted: true; valueEncrypted: string } | { encrypted: false; valuePlaintext: string } => {
    if (canEncrypt()) {
      try {
        const cipher = crypto.encryptString(plaintext).toString('base64')
        return { encrypted: true, valueEncrypted: cipher }
      } catch (error) {
        log.warn('OS keychain encryption failed; falling back to plaintext storage', { error })
      }
    }
    return { encrypted: false, valuePlaintext: plaintext }
  }

  const decodeEntry = (entry: StoredSecretEntry): LoadedSecret => {
    if (!entry.encrypted) {
      return {
        entry,
        value: entry.valuePlaintext ?? null,
        decryptError: !entry.valuePlaintext,
      }
    }
    try {
      const value = crypto.decryptString(Buffer.from(entry.valueEncrypted ?? '', 'base64'))
      return { entry, value, decryptError: false }
    } catch (error) {
      log.warn('stored secret could not be decrypted', { secretName: entry.name, error })
      return { entry, value: null, decryptError: true }
    }
  }

  const collectReferences = async (): Promise<Map<string, SecretReference[]>> => {
    const maps = await Promise.all(
      finders.map(async (finder) => {
        try {
          return await finder()
        } catch (error) {
          log.warn('secret reference scan failed', { error })
          return new Map<string, SecretReference[]>()
        }
      }),
    )
    return mergeReferenceMaps(maps)
  }

  const buildListResult = async (entries: readonly StoredSecretEntry[]): Promise<SecretsListResult> => {
    const refs = await collectReferences()
    const encryptionAvailable = canEncrypt()
    const secrets: SecretMetadata[] = entries
      .map((entry) => {
        const loaded = decodeEntry(entry)
        return toPublicSecretMetadata({
          name: entry.name,
          description: entry.description,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          encrypted: entry.encrypted,
          ...(loaded.decryptError ? { decryptError: true } : {}),
          references: refs.get(entry.name) ?? [],
        })
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    const hasPlaintextFallback = secrets.some((secret) => !secret.encrypted)
    return {
      secrets,
      encryptionAvailable,
      hasPlaintextFallback,
    }
  }

  const loadDecodedMap = async (): Promise<Map<string, LoadedSecret>> => {
    await pending
    const entries = await readStoredEntries(fileFor())
    const map = new Map<string, LoadedSecret>()
    for (const entry of entries) {
      map.set(entry.name, decodeEntry(entry))
    }
    return map
  }

  const resolveTextWithMap = (
    text: string,
    loadedMap: ReadonlyMap<string, LoadedSecret>,
  ): { resolved: string; missing: string[]; decryptFailed: string[]; invalid: string[] } => {
    const invalid = findInvalidSecretPlaceholders(text)
    const names = extractSecretPlaceholders(text)
    if (invalid.length === 0 && names.length === 0) {
      return { resolved: text, missing: [], decryptFailed: [], invalid: [] }
    }

    const missing: string[] = []
    const decryptFailed: string[] = []
    for (const name of names) {
      const loaded = loadedMap.get(name)
      if (!loaded) {
        missing.push(name)
      } else if (loaded.decryptError || loaded.value === null) {
        decryptFailed.push(name)
      }
    }

    if (invalid.length > 0 || missing.length > 0 || decryptFailed.length > 0) {
      return { resolved: '', missing, decryptFailed, invalid }
    }

    SECRET_PLACEHOLDER_PATTERN.lastIndex = 0
    const resolved = text.replace(SECRET_PLACEHOLDER_PATTERN, (_match, secretName: string) => {
      // Returning from a replacer function treats `$` sequences (`$&`, `$$`, `$1`) literally.
      return loadedMap.get(secretName)!.value!
    })
    return { resolved, missing: [], decryptFailed: [], invalid: [] }
  }

  const throwIfResolutionErrors = (errors: {
    invalid: readonly string[]
    missing: readonly string[]
    decryptFailed: readonly string[]
  }): void => {
    if (errors.invalid.length > 0) {
      const unique = [...new Set(errors.invalid)]
      throw new SecretResolutionError(
        'INVALID_SECRET_REFERENCE',
        unique.length === 1
          ? `Invalid secret placeholder ${formatQuotedList(unique)}. Secret names may only contain letters, digits, underscores, and hyphens.`
          : `Invalid secret placeholders ${formatQuotedList(unique)}. Secret names may only contain letters, digits, underscores, and hyphens.`,
        { invalidReferences: unique },
      )
    }
    if (errors.missing.length > 0) {
      const unique = [...new Set(errors.missing)]
      throw new SecretResolutionError(
        'MISSING_SECRET',
        unique.length === 1
          ? `Missing secret ${formatQuotedList(unique)}. Add it in Preferences › Secrets or update the configuration.`
          : `Missing secrets ${formatQuotedList(unique)}. Add them in Preferences › Secrets or update the configuration.`,
        { secretNames: unique },
      )
    }
    if (errors.decryptFailed.length > 0) {
      const unique = [...new Set(errors.decryptFailed)]
      throw new SecretResolutionError(
        'DECRYPT_ERROR',
        unique.length === 1
          ? `Secret ${formatQuotedList(unique)} could not be decrypted. Replace its value in Preferences › Secrets.`
          : `Secrets ${formatQuotedList(unique)} could not be decrypted. Replace their values in Preferences › Secrets.`,
        { secretNames: unique },
      )
    }
  }

  const list = async (): Promise<SecretsListResult> => {
    await pending
    const entries = await readStoredEntries(fileFor())
    return buildListResult(entries)
  }

  const set = async (name: string, value: string, description?: string): Promise<SecretMutationResult> => {
    const valueError = validateSecretValue(value)
    if (valueError) throw new Error(valueError)

    return runSerialized(async () => {
      const file = fileFor()
      const current = await readStoredEntries(file)
      const nameError = validateSecretName(
        name,
        current.map((entry) => entry.name),
      )
      if (nameError) throw new Error(nameError)

      const timestamp = now().toISOString()
      const encoded = encodeValue(value)
      const created: StoredSecretEntry = {
        name,
        description: normalizeSecretDescription(description),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...encoded,
      }
      const next = [...current, created]
      await writeStoredEntries(file, next)
      const state = await buildListResult(next)
      const secret = state.secrets.find((item) => item.name === name)!
      onChanged?.(state)
      return { secret, state }
    })
  }

  const replaceValue = async (name: string, value: string): Promise<SecretMutationResult> => {
    const valueError = validateSecretValue(value)
    if (valueError) throw new Error(valueError)

    return runSerialized(async () => {
      const file = fileFor()
      const current = await readStoredEntries(file)
      const existing = current.find((entry) => entry.name === name)
      if (!existing) {
        throw new Error(`Secret "${name}" does not exist.`)
      }

      const timestamp = now().toISOString()
      const encoded = encodeValue(value)
      const updated: StoredSecretEntry = {
        name: existing.name,
        description: existing.description,
        createdAt: existing.createdAt,
        updatedAt: timestamp,
        ...encoded,
      }
      const next = current.map((entry) => (entry.name === name ? updated : entry))
      await writeStoredEntries(file, next)
      const state = await buildListResult(next)
      const secret = state.secrets.find((item) => item.name === name)!
      onChanged?.(state)
      return { secret, state }
    })
  }

  const updateDescription = async (name: string, description: string): Promise<SecretMutationResult> => {
    return runSerialized(async () => {
      const file = fileFor()
      const current = await readStoredEntries(file)
      const existing = current.find((entry) => entry.name === name)
      if (!existing) {
        throw new Error(`Secret "${name}" does not exist.`)
      }

      const updated: StoredSecretEntry = {
        ...existing,
        description: normalizeSecretDescription(description),
        updatedAt: now().toISOString(),
      }
      const next = current.map((entry) => (entry.name === name ? updated : entry))
      await writeStoredEntries(file, next)
      const state = await buildListResult(next)
      const secret = state.secrets.find((item) => item.name === name)!
      onChanged?.(state)
      return { secret, state }
    })
  }

  const deleteSecret = async (name: string): Promise<SecretsListResult> => {
    return runSerialized(async () => {
      const file = fileFor()
      const current = await readStoredEntries(file)
      const next = current.filter((entry) => entry.name !== name)
      if (next.length !== current.length) {
        await writeStoredEntries(file, next)
      }
      const state = await buildListResult(next)
      if (next.length !== current.length) {
        onChanged?.(state)
      }
      return state
    })
  }

  const findSecretReferences = async (name: string): Promise<SecretReference[]> => {
    const refs = await collectReferences()
    return (refs.get(name) ?? []).map((ref) => ({ ...ref }))
  }

  const resolveSecretPlaceholders = async (text: string): Promise<string> => {
    if (!text || !text.includes('${secret:')) return text
    const loadedMap = await loadDecodedMap()
    const outcome = resolveTextWithMap(text, loadedMap)
    throwIfResolutionErrors(outcome)
    return outcome.resolved
  }

  const resolveRecordSecrets = async (
    record: Record<string, string> | undefined,
  ): Promise<Record<string, string> | undefined> => {
    if (!record) return undefined
    const entries = Object.entries(record)
    if (entries.length === 0) return {}
    const needsLookup = entries.some(([, value]) => typeof value === 'string' && value.includes('${secret:'))
    if (!needsLookup) return { ...record }

    const loadedMap = await loadDecodedMap()
    const invalid: string[] = []
    const missing: string[] = []
    const decryptFailed: string[] = []
    const resolvedEntries: [string, string][] = []

    for (const [key, value] of entries) {
      if (typeof value !== 'string' || !value.includes('${secret:')) {
        resolvedEntries.push([key, value])
        continue
      }
      const outcome = resolveTextWithMap(value, loadedMap)
      invalid.push(...outcome.invalid)
      missing.push(...outcome.missing)
      decryptFailed.push(...outcome.decryptFailed)
      if (outcome.invalid.length === 0 && outcome.missing.length === 0 && outcome.decryptFailed.length === 0) {
        resolvedEntries.push([key, outcome.resolved])
      }
    }

    throwIfResolutionErrors({ invalid, missing, decryptFailed })
    return Object.fromEntries(resolvedEntries)
  }

  const resolveMcpServerSecrets = async <
    T extends { env?: Record<string, string>; headers?: Record<string, string> },
  >(
    entry: T,
  ): Promise<T> => {
    const envEntries = entry.env ? Object.entries(entry.env) : []
    const headerEntries = entry.headers ? Object.entries(entry.headers) : []
    const needsLookup = [...envEntries, ...headerEntries].some(
      ([, value]) => typeof value === 'string' && value.includes('${secret:'),
    )
    if (!needsLookup) {
      return {
        ...entry,
        ...(entry.env ? { env: { ...entry.env } } : {}),
        ...(entry.headers ? { headers: { ...entry.headers } } : {}),
      }
    }

    const loadedMap = await loadDecodedMap()
    const invalid: string[] = []
    const missing: string[] = []
    const decryptFailed: string[] = []

    const resolveMap = (source: Record<string, string> | undefined): Record<string, string> | undefined => {
      if (!source) return undefined
      const out: Record<string, string> = {}
      for (const [key, value] of Object.entries(source)) {
        if (typeof value !== 'string' || !value.includes('${secret:')) {
          out[key] = value
          continue
        }
        const outcome = resolveTextWithMap(value, loadedMap)
        invalid.push(...outcome.invalid)
        missing.push(...outcome.missing)
        decryptFailed.push(...outcome.decryptFailed)
        if (outcome.invalid.length === 0 && outcome.missing.length === 0 && outcome.decryptFailed.length === 0) {
          out[key] = outcome.resolved
        }
      }
      return out
    }

    const resolvedEnv = resolveMap(entry.env)
    const resolvedHeaders = resolveMap(entry.headers)
    throwIfResolutionErrors({ invalid, missing, decryptFailed })

    return {
      ...entry,
      ...(resolvedEnv !== undefined ? { env: resolvedEnv } : {}),
      ...(resolvedHeaders !== undefined ? { headers: resolvedHeaders } : {}),
    }
  }

  const redactSecrets = async (text: string): Promise<string> => {
    if (!text) return text
    const loadedMap = await loadDecodedMap()
    const values = [...loadedMap.values()]
      .map((item) => item.value)
      .filter((val): val is string => typeof val === 'string' && val.length >= 4)
      .sort((a, b) => b.length - a.length)
    let out = text
    for (const secretValue of values) {
      if (out.includes(secretValue)) {
        out = out.split(secretValue).join('[redacted]')
      }
    }
    return out
  }

  const registerReferenceFinder = (finder: SecretReferenceFinder): (() => void) => {
    finders.push(finder)
    return () => {
      const idx = finders.indexOf(finder)
      if (idx >= 0) finders.splice(idx, 1)
    }
  }

  /** Strict metadata-only IPC surface — never exposes values or resolution functions. */
  const api: SecretsApi = {
    list: () => list(),
    set: (input) => set(input.name, input.value, input.description),
    replaceValue: (input) => replaceValue(input.name, input.value),
    updateDescription: (input) => updateDescription(input.name, input.description),
    delete: (name) => deleteSecret(name),
    findReferences: (name) => findSecretReferences(name),
  }

  return {
    api,
    list,
    set,
    replaceValue,
    updateDescription,
    delete: deleteSecret,
    findSecretReferences,
    resolveSecretPlaceholders,
    resolveRecordSecrets,
    resolveMcpServerSecrets,
    redactSecrets,
    registerReferenceFinder,
  }
}
