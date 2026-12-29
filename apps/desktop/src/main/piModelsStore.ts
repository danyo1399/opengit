/**
 * OpenGit-owned persistent `ModelsStore` for Pi SDK's `ModelRuntime`.
 *
 * Persists refreshed built-in provider model catalogs inside the active
 * profile's `agent-runtime/models-store.json` directory (never `~/.pi/agent`).
 * Writes are serialized in-process and committed atomically via temp file +
 * rename so concurrent provider refreshes or crashes cannot corrupt cached
 * catalog state.
 */
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { logger } from './log'

const log = logger('ai-catalog-store')

/** Structural match for `@earendil-works/pi-ai`'s `ModelsStoreEntry`. */
export interface PiModelsStoreEntry {
  models: readonly Record<string, unknown>[]
  lastModified?: number
  checkedAt?: number
  etag?: string
  source?: string
}

/** Structural match for `@earendil-works/pi-ai`'s `ModelsStoreOperationOptions`. */
export interface PiModelsStoreOperationOptions {
  signal?: AbortSignal
}

/** Summary of valid cached built-in catalog data stored on disk. */
export interface PiModelsStoreSummary {
  hasCachedCatalog: boolean
  lastSuccessAt: number | null
  providerIds: string[]
}

/** Structural match for `@earendil-works/pi-ai`'s `ModelsStore` plus metadata inspection. */
export interface OpenGitModelsStore {
  read(providerId: string, options?: PiModelsStoreOperationOptions): Promise<PiModelsStoreEntry | undefined>
  write(providerId: string, entry: PiModelsStoreEntry, options?: PiModelsStoreOperationOptions): Promise<void>
  delete(providerId: string, options?: PiModelsStoreOperationOptions): Promise<void>
  inspectSummary(): Promise<PiModelsStoreSummary>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeEntry(raw: unknown): PiModelsStoreEntry | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.models)) return undefined
  const models = raw.models.filter(isRecord)
  const entry: PiModelsStoreEntry = { models }
  if (typeof raw.lastModified === 'number' && Number.isFinite(raw.lastModified)) {
    entry.lastModified = raw.lastModified
  }
  if (typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt)) {
    entry.checkedAt = raw.checkedAt
  }
  if (typeof raw.etag === 'string' && raw.etag.length > 0) {
    entry.etag = raw.etag
  }
  if (typeof raw.source === 'string' && raw.source.length > 0) {
    entry.source = raw.source
  }
  return entry
}

function hasUsableCachedCatalog(entry: PiModelsStoreEntry): boolean {
  return entry.models.length > 0 || (typeof entry.lastModified === 'number' && entry.lastModified > 0)
}

function parseStoreJson(raw: string, filePath: string): Record<string, PiModelsStoreEntry> {
  const cleaned = raw.replace(/^\uFEFF/, '').trim()
  if (!cleaned) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch (error) {
    log.warn('ignoring corrupt Pi model catalog cache file', { filePath, error })
    return {}
  }
  if (!isRecord(parsed)) {
    log.warn('ignoring non-object Pi model catalog cache file', { filePath })
    return {}
  }
  const result: Record<string, PiModelsStoreEntry> = {}
  for (const [providerId, value] of Object.entries(parsed)) {
    if (!providerId) continue
    const entry = sanitizeEntry(value)
    if (entry) result[providerId] = entry
  }
  return result
}

async function readStoreFile(filePath: string): Promise<Record<string, PiModelsStoreEntry>> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return parseStoreJson(raw, filePath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return {}
    log.warn('failed to read Pi model catalog cache file; falling back to empty cache', { filePath, error })
    return {}
  }
}

async function writeStoreFileAtomic(filePath: string, data: Record<string, PiModelsStoreEntry>): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  const serialized = `${JSON.stringify(data, null, 2)}\n`
  try {
    await fs.writeFile(tmpPath, serialized, 'utf8')
    await fs.rename(tmpPath, filePath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Create an OpenGit-owned persistent `ModelsStore` backed by `<agentDir>/models-store.json`.
 */
export function createFileModelsStore(getFilePath: () => string): OpenGitModelsStore {
  let queue: Promise<unknown> = Promise.resolve()

  const serialize = <T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted()
    const run = queue.then(
      () => {
        signal?.throwIfAborted()
        return work()
      },
      () => {
        signal?.throwIfAborted()
        return work()
      },
    )
    queue = run.catch(() => undefined)
    return run
  }

  return {
    async read(providerId, options) {
      return serialize(async () => {
        const data = await readStoreFile(getFilePath())
        options?.signal?.throwIfAborted()
        const entry = data[providerId]
        return entry ? structuredClone(entry) : undefined
      }, options?.signal)
    },

    async write(providerId, entry, options) {
      const cloned = structuredClone(entry)
      await serialize(async () => {
        const filePath = getFilePath()
        const data = await readStoreFile(filePath)
        options?.signal?.throwIfAborted()
        data[providerId] = cloned
        await writeStoreFileAtomic(filePath, data)
      }, options?.signal)
    },

    async delete(providerId, options) {
      await serialize(async () => {
        const filePath = getFilePath()
        const data = await readStoreFile(filePath)
        options?.signal?.throwIfAborted()
        if (!(providerId in data)) return
        delete data[providerId]
        await writeStoreFileAtomic(filePath, data)
      }, options?.signal)
    },

    async inspectSummary() {
      return serialize(async () => {
        const data = await readStoreFile(getFilePath())
        const providerIds: string[] = []
        let lastSuccessAt: number | null = null
        for (const [providerId, entry] of Object.entries(data)) {
          if (!hasUsableCachedCatalog(entry)) continue
          providerIds.push(providerId)
          const ts =
            typeof entry.checkedAt === 'number' && entry.checkedAt > 0
              ? entry.checkedAt
              : typeof entry.lastModified === 'number' && entry.lastModified > 0
                ? entry.lastModified
                : null
          if (ts !== null && (lastSuccessAt === null || ts > lastSuccessAt)) {
            lastSuccessAt = ts
          }
        }
        return {
          hasCachedCatalog: providerIds.length > 0,
          lastSuccessAt,
          providerIds,
        }
      })
    },
  }
}
