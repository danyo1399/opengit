/**
 * Read-only External User-Level Skill Sources (FR-17..FR-24, TR-10..TR-12).
 *
 * Discovers third-party Agent Skills folder bundles (`<folder>/SKILL.md` +
 * nested references, helpers, scripts, and binaries) in place without ever
 * writing to, modifying, copying into profile storage, or deleting files in
 * external source folders.
 */
import { createHash } from 'node:crypto'
import { constants as fsConstants, existsSync, promises as fs, watch, type FSWatcher } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { looksBinary } from '../shared/agentChat'
import {
  classifyAttachmentKind,
  detectSkillScriptRuntime,
  inferMimeTypeFromName,
} from '../shared/bots'
import {
  EXTERNAL_SKILL_IGNORED_DIR_NAMES,
  EXTERNAL_SKILL_MAX_BUNDLES_PER_SOURCE,
  EXTERNAL_SKILL_MAX_DEPTH,
  EXTERNAL_SKILL_MAX_FILES,
  EXTERNAL_SKILL_MAX_SKILL_MD_BYTES,
  EXTERNAL_SKILL_MAX_SCAN_DEPTH,
  formatExternalFileHandle,
  normalizeExternalRelativePath,
  validateExternalSkillDescription,
  validateExternalSkillName,
  type ExternalSkillFileEntry,
  type ExternalSkillRuntimeKind,
  type ExternalSkillStatus,
} from '../shared/skillLibrary'

export const EXTERNAL_SKILL_MD_FILENAME = 'SKILL.md'

export interface ParsedExternalSkillMd {
  valid: boolean
  name: string | null
  description: string | null
  content: string
  validationError: string | null
}

export interface DiscoveredExternalSkillBundle {
  id: string
  sourceId: string
  relativePath: string
  folderPath: string
  skillMdPath: string
  name: string | null
  description: string | null
  content: string
  status: ExternalSkillStatus
  validationError: string | null
  contentHash: string
  manifest: ExternalSkillFileEntry[]
  fileCount: number
  scriptCount: number
  manifestTruncated: boolean
  skippedSymlinks: number
}

export interface ScanExternalSourceResult {
  sourceId: string
  rootPath: string
  ok: boolean
  error: string | null
  bundles: DiscoveredExternalSkillBundle[]
  truncated: boolean
}

export interface BinaryFormatInfo {
  format: 'macho' | 'elf' | 'pe' | 'script' | 'unknown'
  supportedOnPlatform: boolean
  reason?: string
}

/** Resolve the default `~/.agents/skills` directory path (injectable via env/options for tests). */
export function resolveDefaultExternalSkillsDir(override?: string | null): string {
  if (typeof override === 'string') {
    return override.trim() ? path.resolve(override.trim()) : ''
  }
  const envOverride = process.env.OPENGIT_DEFAULT_EXTERNAL_SKILLS_DIR
  if (typeof envOverride === 'string') {
    return envOverride.trim() ? path.resolve(envOverride.trim()) : ''
  }
  return path.join(os.homedir(), '.agents', 'skills')
}

/** Deterministic stable external source ID derived from normalized root path. */
export function makeExternalSourceId(rootPath: string): string {
  const normalized = path.resolve(rootPath)
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return `src-${digest}`
}

/** Deterministic stable external skill ID keyed strictly by `(sourceId, relativePath)` (FR-18). */
export function makeExternalSkillId(sourceId: string, relativePath: string): string {
  const digest = createHash('sha256').update(`${sourceId}\0${relativePath}`).digest('hex').slice(0, 16)
  return `ext-${digest}`
}

/** Check whether `candidate` stays strictly inside `rootReal` (or equals `rootReal`). */
export function isRealPathInsideRoot(rootReal: string, candidateReal: string, allowEqual = false): boolean {
  const normRoot = path.resolve(rootReal)
  const normCand = path.resolve(candidateReal)
  if (allowEqual && normCand === normRoot) return true
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`
  return normCand.startsWith(prefix)
}

/**
 * Safely resolve a relative path inside an external skill bundle folder,
 * verifying both lexical normalization and `realpath` containment against symlink escapes.
 */
export async function resolveContainedExternalFile(
  folderPath: string,
  rawRelativePath: string,
): Promise<
  | { ok: true; relativePath: string; absolutePath: string; realPath: string; rootRealPath: string }
  | { ok: false; error: string }
> {
  const relativePath = normalizeExternalRelativePath(rawRelativePath)
  if (!relativePath) {
    return {
      ok: false,
      error: `Invalid relative file path "${rawRelativePath}": path must be relative, non-empty, and cannot contain traversal or VCS segments.`,
    }
  }
  let rootRealPath: string
  try {
    rootRealPath = await fs.realpath(folderPath)
  } catch {
    return { ok: false, error: 'External skill folder is no longer accessible on disk.' }
  }
  const absolutePath = path.resolve(rootRealPath, ...relativePath.split('/'))
  if (!isRealPathInsideRoot(rootRealPath, absolutePath, false)) {
    return { ok: false, error: `Path "${relativePath}" escapes the external skill folder.` }
  }
  let realPath: string
  try {
    realPath = await fs.realpath(absolutePath)
  } catch {
    return { ok: false, error: `File "${relativePath}" was not found inside this external skill.` }
  }
  if (!isRealPathInsideRoot(rootRealPath, realPath, false)) {
    return {
      ok: false,
      error: `File "${relativePath}" resolves outside the external skill folder via symlink and is blocked.`,
    }
  }
  return { ok: true, relativePath, absolutePath, realPath, rootRealPath }
}

/** Parse and validate an external `SKILL.md` file per Agent Skills conventions (FR-18). */
export function parseExternalSkillMd(rawText: string): ParsedExternalSkillMd {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/.exec(normalized)
  if (!match) {
    return {
      valid: false,
      name: null,
      description: null,
      content: normalized.trim(),
      validationError: 'SKILL.md is missing valid YAML frontmatter delimited by --- lines.',
    }
  }

  let frontmatter: Record<string, unknown> | null = null
  try {
    const parsed = parseYaml(match[1])
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      frontmatter = parsed as Record<string, unknown>
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return {
      valid: false,
      name: null,
      description: null,
      content: (match[2] ?? '').trim(),
      validationError: `SKILL.md YAML frontmatter failed to parse: ${detail}`,
    }
  }

  if (!frontmatter) {
    return {
      valid: false,
      name: null,
      description: null,
      content: (match[2] ?? '').trim(),
      validationError: 'SKILL.md YAML frontmatter must be a key-value mapping containing name and description.',
    }
  }

  const rawName = frontmatter.name
  const rawDesc = frontmatter.description
  const body = (match[2] ?? '').trim()

  const nameRes = validateExternalSkillName(rawName)
  const descRes = validateExternalSkillDescription(rawDesc)
  const fallbackName = typeof rawName === 'string' && rawName.trim() ? rawName.trim().slice(0, 80) : null
  const fallbackDesc =
    typeof rawDesc === 'string' && rawDesc.trim() ? rawDesc.replace(/\s+/g, ' ').trim().slice(0, 240) : null

  if (!nameRes.ok) {
    return {
      valid: false,
      name: fallbackName,
      description: descRes.ok ? descRes.description : fallbackDesc,
      content: body,
      validationError: nameRes.error,
    }
  }
  if (!descRes.ok) {
    return {
      valid: false,
      name: nameRes.name,
      description: fallbackDesc,
      content: body,
      validationError: descRes.error,
    }
  }
  if (!body) {
    return {
      valid: false,
      name: nameRes.name,
      description: descRes.description,
      content: '',
      validationError: 'SKILL.md must contain non-empty Markdown instructions after frontmatter.',
    }
  }

  return {
    valid: true,
    name: nameRes.name,
    description: descRes.description,
    content: body,
    validationError: null,
  }
}

/** Detect binary executable magic bytes and whether they match the current OS platform. */
export function inspectBinaryMagic(head: Buffer, platform: NodeJS.Platform = process.platform): BinaryFormatInfo {
  if (head.length >= 2 && head[0] === 0x23 && head[1] === 0x21) {
    // `#!` shebang script
    return { format: 'script', supportedOnPlatform: true }
  }
  if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    return {
      format: 'elf',
      supportedOnPlatform: platform === 'linux',
      ...(platform !== 'linux'
        ? { reason: `Unsupported executable format for ${platform}: ELF binary can only execute on Linux.` }
        : {}),
    }
  }
  if (
    head.length >= 4 &&
    ((head[0] === 0xfe && head[1] === 0xed && head[2] === 0xfa && (head[3] === 0xce || head[3] === 0xcf)) ||
      ((head[0] === 0xce || head[0] === 0xcf) && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) ||
      (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe))
  ) {
    return {
      format: 'macho',
      supportedOnPlatform: platform === 'darwin',
      ...(platform !== 'darwin'
        ? { reason: `Unsupported executable format for ${platform}: Mach-O binary can only execute on macOS.` }
        : {}),
    }
  }
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) {
    return {
      format: 'pe',
      supportedOnPlatform: platform === 'win32',
      ...(platform !== 'win32'
        ? { reason: `Unsupported executable format for ${platform}: Windows PE executable (.exe) cannot execute on ${platform}.` }
        : {}),
    }
  }
  return { format: 'unknown', supportedOnPlatform: false }
}

/** Read the first 512 bytes of a file to probe shebang / binary format without loading huge files. */
async function readFileHeader(filePath: string, maxBytes = 512): Promise<Buffer> {
  const fh = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/** Extract sanitized first-line shebang (e.g. `#!/usr/bin/env python3`) if present in a file header. */
export function extractShebangLine(head: Buffer): string | null {
  if (head.length < 3 || head[0] !== 0x23 || head[1] !== 0x21) return null
  const text = head.toString('utf8')
  const lineEnd = text.search(/[\r\n]/)
  const rawLine = (lineEnd >= 0 ? text.slice(0, lineEnd) : text).trim()
  if (rawLine.length < 3 || rawLine.length > 240) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(rawLine)) return null
  return rawLine
}

function isPosixExecutableMode(mode: number): boolean {
  return (mode & 0o111) !== 0
}

function isWindowsExecutableExt(fileName: string): boolean {
  return /\.(?:exe|cmd|bat|com)$/i.test(fileName)
}

/** Build a bounded recursive manifest for one external skill folder (excluding `SKILL.md` itself). */
export async function scanExternalSkillBundle(options: {
  sourceId: string
  sourceRootReal: string
  relativePath: string
  folderPath: string
  platform?: NodeJS.Platform
}): Promise<DiscoveredExternalSkillBundle> {
  const platform = options.platform ?? process.platform
  const id = makeExternalSkillId(options.sourceId, options.relativePath)
  const skillMdPath = path.join(options.folderPath, EXTERNAL_SKILL_MD_FILENAME)

  const bundleRootReal = await fs.realpath(options.folderPath).catch(() => path.resolve(options.folderPath))
  let skillMdRawBytes: Buffer | null = null
  let readError: string | null = null
  try {
    const lst = await fs.lstat(skillMdPath)
    let targetReal = skillMdPath
    if (lst.isSymbolicLink()) {
      targetReal = await fs.realpath(skillMdPath)
      if (!isRealPathInsideRoot(bundleRootReal, targetReal, false)) {
        readError = 'SKILL.md is a symlink resolving outside the skill folder and is blocked.'
      }
    } else {
      targetReal = await fs.realpath(skillMdPath).catch(() => skillMdPath)
      if (!isRealPathInsideRoot(bundleRootReal, targetReal, false)) {
        readError = 'SKILL.md resolves outside the skill folder and is blocked.'
      }
    }
    if (!readError) {
      const st = await fs.stat(targetReal)
      if (!st.isFile()) {
        readError = 'SKILL.md is not a regular file.'
      } else if (st.size > EXTERNAL_SKILL_MAX_SKILL_MD_BYTES) {
        readError = `SKILL.md exceeds maximum supported size (${EXTERNAL_SKILL_MAX_SKILL_MD_BYTES} bytes).`
      } else {
        skillMdRawBytes = await fs.readFile(targetReal)
      }
    }
  } catch (error) {
    readError = `Could not read SKILL.md: ${error instanceof Error ? error.message : String(error)}`
  }

  let parsed: ParsedExternalSkillMd
  if (readError || !skillMdRawBytes) {
    parsed = {
      valid: false,
      name: null,
      description: null,
      content: '',
      validationError: readError ?? 'SKILL.md could not be read.',
    }
  } else {
    parsed = parseExternalSkillMd(skillMdRawBytes.toString('utf8'))
  }

  const contentHash = createHash('sha256')
    .update(skillMdRawBytes ?? Buffer.from(parsed.validationError ?? '', 'utf8'))
    .digest('hex')

  const manifest: ExternalSkillFileEntry[] = []
  let manifestTruncated = false
  let skippedSymlinks = 0
  const visitedDirs = new Set<string>([bundleRootReal])

  async function walk(currentDir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > EXTERNAL_SKILL_MAX_DEPTH) {
      manifestTruncated = true
      return
    }
    let entries
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (manifest.length >= EXTERNAL_SKILL_MAX_FILES) {
        manifestTruncated = true
        return
      }
      if (EXTERNAL_SKILL_IGNORED_DIR_NAMES.has(entry.name)) continue
      const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (depth === 0 && entry.name === EXTERNAL_SKILL_MD_FILENAME) continue

      const normalizedRel = normalizeExternalRelativePath(entryRel)
      if (!normalizedRel) continue

      const absPath = path.join(currentDir, entry.name)
      let realPath: string
      let st
      try {
        realPath = await fs.realpath(absPath)
        if (!isRealPathInsideRoot(bundleRootReal, realPath, false)) {
          skippedSymlinks++
          continue
        }
        st = await fs.stat(realPath)
      } catch {
        skippedSymlinks++
        continue
      }

      if (st.isDirectory()) {
        if (visitedDirs.has(realPath)) {
          skippedSymlinks++
          continue
        }
        visitedDirs.add(realPath)
        await walk(absPath, normalizedRel, depth + 1)
        continue
      }
      if (!st.isFile()) continue

      const mimeType = inferMimeTypeFromName(entry.name)
      const baseKind = classifyAttachmentKind(mimeType, entry.name)
      const extRuntime = detectSkillScriptRuntime(entry.name)
      const executable = platform === 'win32' ? isWindowsExecutableExt(entry.name) : isPosixExecutableMode(st.mode)

      let runtime: ExternalSkillRuntimeKind | null = extRuntime
      let shebang: string | null = null
      let kind: ExternalSkillFileEntry['kind'] = baseKind

      if (st.size > 0 && (!runtime || baseKind === 'file')) {
        const head = await readFileHeader(realPath).catch(() => Buffer.alloc(0))
        if (head.length > 0) {
          const detectedShebang = extractShebangLine(head)
          if (detectedShebang) {
            shebang = detectedShebang
            if (!runtime) runtime = 'shebang'
          } else {
            const bin = inspectBinaryMagic(head, platform)
            if (bin.format === 'elf' || bin.format === 'macho' || bin.format === 'pe') {
              kind = 'binary'
              if (!runtime && (executable || bin.format === 'pe')) {
                runtime = 'binary'
              }
            } else if (baseKind === 'file' && looksBinary(head)) {
              kind = 'binary'
              if (!runtime && executable) runtime = 'binary'
            }
          }
        }
      }

      const isScript = runtime !== null
      manifest.push({
        relativePath: normalizedRel,
        handle: formatExternalFileHandle(id, normalizedRel),
        sizeBytes: st.size,
        mimeType,
        kind,
        executable,
        runtime,
        ...(shebang ? { shebang } : {}),
        isScript,
      })
    }
  }

  await walk(options.folderPath, '', 0)

  const scriptCount = manifest.filter((entry) => entry.isScript).length

  return {
    id,
    sourceId: options.sourceId,
    relativePath: options.relativePath,
    folderPath: options.folderPath,
    skillMdPath,
    name: parsed.name,
    description: parsed.description,
    content: parsed.content,
    status: parsed.valid ? 'valid' : 'invalid',
    validationError: parsed.validationError,
    contentHash,
    manifest,
    fileCount: manifest.length,
    scriptCount,
    manifestTruncated,
    skippedSymlinks,
  }
}

/**
 * Scan one external skill source folder read-only for Agent Skills bundles (`<folder>/SKILL.md`).
 * Never modifies or deletes any files. Surfaces access errors cleanly without throwing.
 */
export async function scanExternalSkillSource(options: {
  sourceId: string
  rootPath: string
  platform?: NodeJS.Platform
}): Promise<ScanExternalSourceResult> {
  const rootPath = path.resolve(options.rootPath)
  let rootStat
  try {
    rootStat = await fs.stat(rootPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    const detail =
      code === 'ENOENT'
        ? `Source folder does not exist: ${rootPath}`
        : code === 'EACCES' || code === 'EPERM'
          ? `Permission denied reading source folder: ${rootPath}`
          : `Could not access source folder: ${error instanceof Error ? error.message : String(error)}`
    return {
      sourceId: options.sourceId,
      rootPath,
      ok: false,
      error: detail,
      bundles: [],
      truncated: false,
    }
  }

  if (!rootStat.isDirectory()) {
    return {
      sourceId: options.sourceId,
      rootPath,
      ok: false,
      error: `Source path is not a directory: ${rootPath}`,
      bundles: [],
      truncated: false,
    }
  }

  try {
    await fs.access(rootPath, fsConstants.R_OK)
  } catch {
    return {
      sourceId: options.sourceId,
      rootPath,
      ok: false,
      error: `Permission denied reading source folder: ${rootPath}`,
      bundles: [],
      truncated: false,
    }
  }

  const rootReal = await fs.realpath(rootPath).catch(() => rootPath)
  const visitedDirs = new Set<string>([rootReal])
  const bundles: DiscoveredExternalSkillBundle[] = []
  let truncated = false

  async function discover(currentDir: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > EXTERNAL_SKILL_MAX_SCAN_DEPTH) return
    if (bundles.length >= EXTERNAL_SKILL_MAX_BUNDLES_PER_SOURCE) {
      truncated = true
      return
    }
    let entries
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    // If this directory (other than the source root itself) contains SKILL.md, treat it as a skill bundle root.
    if (relPrefix && entries.some((e) => e.name === EXTERNAL_SKILL_MD_FILENAME && (e.isFile() || e.isSymbolicLink()))) {
      const normalizedRel = normalizeExternalRelativePath(relPrefix)
      if (normalizedRel) {
        const bundle = await scanExternalSkillBundle({
          sourceId: options.sourceId,
          sourceRootReal: rootReal,
          relativePath: normalizedRel,
          folderPath: currentDir,
          platform: options.platform,
        })
        bundles.push(bundle)
      }
      return
    }

    for (const entry of entries) {
      if (bundles.length >= EXTERNAL_SKILL_MAX_BUNDLES_PER_SOURCE) {
        truncated = true
        return
      }
      if (EXTERNAL_SKILL_IGNORED_DIR_NAMES.has(entry.name) || entry.name === 'node_modules') continue
      const childPath = path.join(currentDir, entry.name)
      const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name

      let realChild: string
      let st
      try {
        realChild = await fs.realpath(childPath)
        if (!isRealPathInsideRoot(rootReal, realChild, false)) continue
        st = await fs.stat(realChild)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
      if (visitedDirs.has(realChild)) continue
      visitedDirs.add(realChild)

      await discover(childPath, childRel, depth + 1)
    }
  }

  await discover(rootPath, '', 0)

  return {
    sourceId: options.sourceId,
    rootPath,
    ok: true,
    error: null,
    bundles,
    truncated,
  }
}

/**
 * Debounced read-only filesystem watcher manager for registered external skill sources.
 * Uses recursive `fs.watch` on platforms supporting it (macOS/Windows) and gracefully
 * degrades to top-level + child directory watching on Linux without crashing on errors.
 */
export class ExternalSkillWatcherManager {
  private readonly watchers = new Map<string, FSWatcher[]>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceMs: number
  private readonly onSourceChanged: (sourceId: string) => void
  private readonly onSourceError: (sourceId: string, error: string) => void
  private closed = false

  constructor(options: {
    debounceMs?: number
    onSourceChanged: (sourceId: string) => void
    onSourceError: (sourceId: string, error: string) => void
  }) {
    this.debounceMs = Math.max(50, options.debounceMs ?? 250)
    this.onSourceChanged = options.onSourceChanged
    this.onSourceError = options.onSourceError
  }

  private scheduleRescan(sourceId: string): void {
    if (this.closed) return
    const existing = this.timers.get(sourceId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.timers.delete(sourceId)
      if (!this.closed) {
        this.onSourceChanged(sourceId)
      }
    }, this.debounceMs)
    timer.unref?.()
    this.timers.set(sourceId, timer)
  }

  watchSource(sourceId: string, rootPath: string, extraDirs: readonly string[] = []): void {
    this.unwatchSource(sourceId)
    if (this.closed) return
    if (!existsSync(rootPath)) return

    const active: FSWatcher[] = []
    const supportsRecursive = process.platform === 'darwin' || process.platform === 'win32'

    const attach = (dirPath: string, recursive: boolean) => {
      try {
        const w = watch(dirPath, { recursive, persistent: false }, (_eventType, filename) => {
          if (typeof filename === 'string') {
            const parts = filename.split(/[\\/]+/)
            if (parts.some((p) => EXTERNAL_SKILL_IGNORED_DIR_NAMES.has(p))) return
          }
          this.scheduleRescan(sourceId)
        })
        w.on('error', (err) => {
          const msg = err instanceof Error ? err.message : String(err)
          this.onSourceError(sourceId, `Watch error: ${msg}`)
        })
        active.push(w)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.onSourceError(sourceId, `Could not watch folder: ${msg}`)
      }
    }

    attach(rootPath, supportsRecursive)
    if (!supportsRecursive) {
      const seen = new Set<string>([path.resolve(rootPath)])
      for (const dir of extraDirs) {
        const resolved = path.resolve(dir)
        if (seen.has(resolved) || !existsSync(resolved)) continue
        seen.add(resolved)
        attach(resolved, false)
      }
    }

    if (active.length > 0) {
      this.watchers.set(sourceId, active)
    }
  }

  unwatchSource(sourceId: string): void {
    const timer = this.timers.get(sourceId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(sourceId)
    }
    const list = this.watchers.get(sourceId)
    if (list) {
      for (const w of list) {
        try {
          w.close()
        } catch {
          // Ignore close errors.
        }
      }
      this.watchers.delete(sourceId)
    }
  }

  closeAll(): void {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const list of this.watchers.values()) {
      for (const w of list) {
        try {
          w.close()
        } catch {
          // Ignore close errors.
        }
      }
    }
    this.watchers.clear()
  }
}
