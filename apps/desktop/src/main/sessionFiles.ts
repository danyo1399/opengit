import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { formatPromptWithAttachments, type SessionAttachment } from '../shared/agents'
import type { StagedAttachmentInput, StagedSessionFiles } from '../shared/api'

export const PROMPT_FILE_LIMIT = 256

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
}

function sanitizeFilename(name: string, mimeType: string): string {
  const base = path.basename(name || 'image').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'image'
  if (path.extname(base)) return base
  return `${base}${MIME_EXTENSIONS[mimeType.toLowerCase()] ?? '.png'}`
}

function uniqueFilename(filename: string, used: Set<string>): string {
  const ext = path.extname(filename)
  const stem = ext ? filename.slice(0, -ext.length) : filename
  let candidate = filename
  let attempt = 2
  while (used.has(candidate.toLowerCase())) {
    candidate = `${stem}-${attempt++}${ext}`
  }
  used.add(candidate.toLowerCase())
  return candidate
}

export function needsPromptFile(prompt: string): boolean {
  return (
    prompt.includes('\n') ||
    prompt.includes('\r') ||
    prompt.length > PROMPT_FILE_LIMIT ||
    Buffer.byteLength(prompt, 'utf8') > PROMPT_FILE_LIMIT
  )
}

/**
 * Persist pasted in-memory images and long/multi-line prompts into a temporary
 * session directory so CLI coding agents can read them via file paths.
 */
export async function stageSessionFiles(
  input: {
    prompt?: string
    attachments?: StagedAttachmentInput[]
    inlinePaths?: 'none' | 'non-images' | 'all'
  },
  baseTmpDir = tmpdir(),
): Promise<StagedSessionFiles> {
  const items = input.attachments ?? []
  let sessionDir: string | null = null
  const ensureDir = async (): Promise<string> => {
    if (!sessionDir) {
      sessionDir = path.join(baseTmpDir, `opengit-session-${randomUUID()}`)
      await mkdir(sessionDir, { recursive: true })
    }
    return sessionDir
  }

  const usedNames = new Set<string>()
  const attachments: SessionAttachment[] = []
  for (const item of items) {
    if ('path' in item) {
      attachments.push({ path: item.path, image: item.image })
      continue
    }
    const dir = await ensureDir()
    const fileName = uniqueFilename(sanitizeFilename(item.name, item.mimeType), usedNames)
    const filePath = path.join(dir, fileName)
    await writeFile(filePath, Buffer.from(item.data, 'base64'))
    attachments.push({ path: filePath, image: true })
  }

  const prompt = formatPromptWithAttachments(input.prompt ?? '', attachments, input.inlinePaths ?? 'all')
  if (prompt && needsPromptFile(prompt)) {
    const dir = await ensureDir()
    const promptFile = path.join(dir, 'prompt.txt')
    await writeFile(promptFile, prompt, 'utf8')
    return { attachments, prompt, promptFile }
  }
  return { attachments, prompt }
}
