import { useEffect, useState } from 'react'
import type { FileDiff } from '@opengit/core'
import { api } from '@renderer/api/client'
import { splitContextLines, type FileContextLines } from './diffModel'

const MAX_CONTEXT_BYTES = 8 * 1024 * 1024
const MAX_CACHE_ENTRIES = 32

const blobContextCache = new Map<string, FileContextLines | null>()

function setCached(key: string, value: FileContextLines | null): void {
  if (blobContextCache.has(key)) blobContextCache.delete(key)
  else if (blobContextCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = blobContextCache.keys().next().value
    if (oldest !== undefined) blobContextCache.delete(oldest)
  }
  blobContextCache.set(key, value)
}

/**
 * Loads the full old-side lines of `file` by its `oldSha` when hunk-view context expansion
 * is enabled, caching by `(repoPath, oldSha)` so refreshes and revisits stay instant.
 */
export function useBlobContextLines(repoPath: string, file: FileDiff | null, enabled: boolean): FileContextLines | null {
  const eligible =
    enabled &&
    file !== null &&
    !file.binary &&
    !file.isImage &&
    !file.truncated &&
    file.hunks.length > 0 &&
    file.status !== 'added' &&
    file.status !== 'deleted' &&
    file.status !== 'typechange' &&
    file.status !== 'unmerged' &&
    Boolean(file.oldSha)

  const cacheKey = eligible && file?.oldSha ? `${repoPath}\0${file.oldSha}` : null
  const blobSha = eligible ? file?.oldSha ?? null : null
  const cached = cacheKey !== null && blobContextCache.has(cacheKey) ? blobContextCache.get(cacheKey)! : undefined
  const [loaded, setLoaded] = useState<{ key: string; lines: FileContextLines | null } | null>(null)

  useEffect(() => {
    if (!cacheKey || !blobSha || cached !== undefined) return
    let cancelled = false
    api.git
      .blobContent(repoPath, blobSha, { maxBytes: MAX_CONTEXT_BYTES })
      .then((result) => {
        if (cancelled) return
        const parsed = result && !result.binary && !result.truncated ? splitContextLines(result.content) : null
        setCached(cacheKey, parsed)
        setLoaded({ key: cacheKey, lines: parsed })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ key: cacheKey, lines: null })
      })
    return () => {
      cancelled = true
    }
  }, [repoPath, cacheKey, blobSha, cached])

  if (cacheKey === null) return null
  if (cached !== undefined) return cached
  return loaded && loaded.key === cacheKey ? loaded.lines : null
}
