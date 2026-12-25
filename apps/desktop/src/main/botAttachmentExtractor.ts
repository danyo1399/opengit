/**
 * Best-effort async content extraction for durable bot attachments:
 * - Documents (PDF, Office, HTML, EPub, MSG, ZIP, etc.) → Markdown via the
 *   bundled PyInstaller `opengit-extract` sidecar (MarkItDown wrapper).
 * - Small plain-text files → direct UTF-8 read so text attachments are indexed
 *   even when the sidecar binary is unavailable.
 * - Images → LLM-generated descriptions via `backend.complete()` with one retry.
 * - Videos & audio → metadata-only (`skipped`) in v1.
 *
 * Extraction is strictly non-blocking and never throws.
 */
import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { looksBinary, MAX_INLINE_FILE_BYTES, type AgentModelInfo } from '../shared/agentChat'
import {
  BOT_ATTACHMENT_MAX_EXTRACTED_CHARS,
  type BotAttachmentExtractionStatus,
  type BotAttachmentRecord,
} from '../shared/bots'
import type { AiBackend, AiExchangeTraceSink } from './aiBackend'

export const DEFAULT_EXTRACTOR_TIMEOUT_MS = 30_000
export const DEFAULT_EXTRACTOR_MAX_BUFFER = 16 * 1024 * 1024
export const DEFAULT_IMAGE_DESCRIPTION_TIMEOUT_MS = 45_000

const IMAGE_DESCRIPTION_SYSTEM =
  'You describe attached images for a searchable conversation index. Write a concise, accurate, factual description (1–3 short paragraphs) covering key subjects, visible text, diagrams, UI elements, errors, or numbers.'
const IMAGE_DESCRIPTION_PROMPT = 'Describe this image clearly for future text search.'

export interface ExtractContentResult {
  status: BotAttachmentExtractionStatus
  text?: string
  error?: string | null
}

export interface DescribeImageResult {
  status: BotAttachmentExtractionStatus
  description?: string
  error?: string | null
}

function extractorExecutableName(): string {
  return process.platform === 'win32' ? 'opengit-extract.exe' : 'opengit-extract'
}

/**
 * Locate the bundled `opengit-extract` sidecar binary, or return `null` when
 * unavailable. An explicit `override === null` or `OPENGIT_EXTRACT_BIN=""`
 * forces unavailable mode (used in unit/E2E tests).
 */
export function resolveExtractorBinary(override?: string | null): string | null {
  if (override !== undefined) {
    if (override === null || !override.trim()) return null
    return existsSync(override) ? override : null
  }
  if (process.env.OPENGIT_EXTRACT_BIN !== undefined) {
    const envBin = process.env.OPENGIT_EXTRACT_BIN.trim()
    if (!envBin) return null
    return existsSync(envBin) ? envBin : null
  }

  const exe = extractorExecutableName()
  const candidates: string[] = []
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'sidecars', 'opengit-extract', exe))
  }
  const cwd = process.cwd()
  candidates.push(
    path.join(cwd, 'build', 'sidecars', 'opengit-extract', exe),
    path.join(cwd, 'apps', 'desktop', 'build', 'sidecars', 'opengit-extract', exe),
    path.join(cwd, 'sidecars', 'opengit-extract', 'dist', 'opengit-extract', exe),
  )
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

interface SidecarJsonOutput {
  ok?: unknown
  markdown?: unknown
  error?: unknown
}

/** Invoke the `opengit-extract` sidecar once against `filePath` with a timeout. Never throws. */
export function extractDocumentViaSidecar(
  filePath: string,
  options: {
    binaryPath?: string | null
    timeoutMs?: number
    maxChars?: number
    signal?: AbortSignal
  } = {},
): Promise<ExtractContentResult> {
  const binary = resolveExtractorBinary(options.binaryPath)
  if (!binary) {
    return Promise.resolve({
      status: 'unavailable',
      error: 'Document extractor sidecar (opengit-extract) is not installed.',
    })
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXTRACTOR_TIMEOUT_MS
  const maxChars = options.maxChars ?? BOT_ATTACHMENT_MAX_EXTRACTED_CHARS

  return new Promise<ExtractContentResult>((resolve) => {
    let settled = false
    const finish = (result: ExtractContentResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    let child: ReturnType<typeof execFile>
    try {
      child = execFile(
        binary,
        [filePath, '--max-chars', String(maxChars)],
        {
          timeout: timeoutMs,
          maxBuffer: DEFAULT_EXTRACTOR_MAX_BUFFER,
          windowsHide: true,
          encoding: 'utf8',
          env: {
            ...process.env,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
          },
          signal: options.signal,
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout.trim() : ''
          if (out) {
            try {
              const parsed = JSON.parse(out) as SidecarJsonOutput
              if (parsed.ok === true && typeof parsed.markdown === 'string') {
                const text =
                  parsed.markdown.length > maxChars
                    ? parsed.markdown.slice(0, maxChars)
                    : parsed.markdown
                finish({ status: 'done', text })
                return
              }
              if (parsed.ok === false && typeof parsed.error === 'string' && parsed.error.trim()) {
                finish({ status: 'failed', error: parsed.error.trim() })
                return
              }
            } catch {
              // Fall through to error handling below.
            }
          }
          if (error) {
            const code = (error as { code?: unknown }).code
            if (code === 'ENOENT') {
              finish({
                status: 'unavailable',
                error: 'Document extractor sidecar (opengit-extract) could not be launched.',
              })
              return
            }
            if (options.signal?.aborted) {
              finish({
                status: 'failed',
                error: 'Document extraction cancelled.',
              })
              return
            }
            if ((error as { killed?: boolean }).killed || code === 'ETIMEDOUT' || error.name === 'AbortError') {
              finish({
                status: 'failed',
                error: `Document extraction timed out after ${Math.round(timeoutMs / 1000)}s.`,
              })
              return
            }
            const errText = (typeof stderr === 'string' && stderr.trim()) || error.message || 'Document extraction failed.'
            finish({ status: 'failed', error: errText.slice(0, 500) })
            return
          }
          finish({ status: 'failed', error: 'Extractor returned unexpected output.' })
        },
      )
    } catch (error) {
      finish({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    child.on('error', (error) => {
      const code = (error as { code?: unknown }).code
      if (code === 'ENOENT') {
        finish({
          status: 'unavailable',
          error: 'Document extractor sidecar (opengit-extract) could not be launched.',
        })
        return
      }
      finish({ status: 'failed', error: error.message || String(error) })
    })
  })
}

/**
 * Extract searchable text for a stored attachment record.
 * - `video` / `audio`: metadata-only (`skipped`).
 * - `image`: handled separately post-turn via `describeImageAttachment`.
 * - `text` (small non-binary UTF-8): read directly in Node so indexing works without sidecar.
 * - `document` / `file` / large text: extracted via `opengit-extract` sidecar.
 */
export async function extractAttachmentContent(
  record: Pick<BotAttachmentRecord, 'storedPath' | 'kind' | 'sizeBytes'>,
  options: {
    binaryPath?: string | null
    timeoutMs?: number
    maxChars?: number
    signal?: AbortSignal
  } = {},
): Promise<ExtractContentResult> {
  if (record.kind === 'video' || record.kind === 'audio' || record.kind === 'image') {
    return { status: 'skipped' }
  }
  const maxChars = options.maxChars ?? BOT_ATTACHMENT_MAX_EXTRACTED_CHARS
  if (record.kind === 'text' && record.sizeBytes <= MAX_INLINE_FILE_BYTES) {
    try {
      const bytes = await fs.readFile(record.storedPath)
      if (!looksBinary(bytes)) {
        const text = bytes.toString('utf8').replace(/^\uFEFF/, '')
        return {
          status: 'done',
          text: text.length > maxChars ? text.slice(0, maxChars) : text,
        }
      }
    } catch (error) {
      return {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  return extractDocumentViaSidecar(record.storedPath, options)
}

const STANDARD_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

export interface DescribeImageDeps {
  backend: AiBackend
  preferredModel?: AgentModelInfo | null
  prepareImageForModel?: (filePath: string) => Promise<{ data: string; mimeType: string } | null>
  timeoutMs?: number
  /** Optional read-only trace sink to record bot image-description `complete` exchanges. */
  traceSink?: AiExchangeTraceSink
}

async function resolveVisionModel(
  backend: AiBackend,
  preferredModel?: AgentModelInfo | null,
): Promise<AgentModelInfo | null> {
  if (preferredModel?.images) return preferredModel
  const chatModels = await backend.listChatModels().catch(() => [])
  const chatVision = chatModels.find((m) => m.images)
  if (chatVision) return chatVision
  const allModels = await backend.listAvailableModels().catch(() => [])
  return allModels.find((m) => m.images) ?? null
}

/**
 * Generate a searchable text description for an image attachment using a
 * vision-capable model (bot's model first, else any configured vision model).
 * Performs at most one retry on failure and never throws.
 */
export async function describeImageAttachment(
  record: Pick<BotAttachmentRecord, 'storedPath' | 'originalName' | 'mimeType'>,
  deps: DescribeImageDeps,
): Promise<DescribeImageResult> {
  const visionModel = await resolveVisionModel(deps.backend, deps.preferredModel)
  if (!visionModel) {
    return {
      status: 'skipped',
      error: 'No vision-capable model is configured for image descriptions.',
    }
  }

  let imagePayload: { data: string; mimeType: string } | null = null
  if (deps.prepareImageForModel) {
    imagePayload = await deps.prepareImageForModel(record.storedPath).catch(() => null)
  } else if (STANDARD_IMAGE_MIMES.has(record.mimeType.toLowerCase())) {
    const bytes = await fs.readFile(record.storedPath).catch(() => null)
    if (bytes) {
      imagePayload = { data: bytes.toString('base64'), mimeType: record.mimeType.toLowerCase() }
    }
  }
  if (!imagePayload) {
    return {
      status: 'failed',
      error: 'Could not read or convert image for description generation.',
    }
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_IMAGE_DESCRIPTION_TIMEOUT_MS
  let lastError = 'Image description generation failed.'
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await deps.backend.complete({
        system: IMAGE_DESCRIPTION_SYSTEM,
        prompt: `${IMAGE_DESCRIPTION_PROMPT}\nFilename: ${record.originalName}`,
        images: [{ type: 'image', data: imagePayload.data, mimeType: imagePayload.mimeType }],
        model: { provider: visionModel.provider, id: visionModel.id },
        timeoutMs,
        ...(deps.traceSink
          ? {
              trace: {
                source: 'image_description',
                sink: deps.traceSink,
                imageLabels: [record.originalName],
              },
            }
          : {}),
      })
      const description = result.text.trim()
      if (description) {
        return { status: 'done', description }
      }
      lastError = 'Model returned an empty image description.'
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  return { status: 'failed', error: lastError.slice(0, 500) }
}
