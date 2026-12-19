/**
 * Main-process document formatter resolution and execution.
 *
 * Resolution is driven by a small extension → formatter table so additional
 * per-language formatters (e.g. `.py` → black, `.go` → gofmt, `.rs` → rustfmt)
 * can later be registered as "use if installed" providers without changing the
 * IPC contract or editor integration.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { FormatDocumentResult, FormatterId, FormatterSource } from '../shared/types'
import { logger } from './log'

const log = logger('formatter')

export interface PrettierModule {
  format: (source: string, options?: Record<string, unknown>) => string | Promise<string>
  resolveConfig?: (
    filePath: string,
    options?: { useCache?: boolean; editorconfig?: boolean },
  ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
}

export interface FormatterDeps {
  /** Override bundled Prettier loading (primarily for unit tests). */
  loadBundledPrettier?: () => Promise<PrettierModule | null>
}

interface FormatterContext {
  repoRoot: string
  filePath: string
  fullPath: string
  content: string
  deps: FormatterDeps
}

type FormatterRunner = (context: FormatterContext) => Promise<FormatDocumentResult>

/**
 * Extension → ordered formatter candidates.
 * Future per-language fallbacks (`.py` → black, `.go` → gofmt, `.rs` → rustfmt)
 * can be added here alongside their provider entries in `FORMATTERS`.
 */
export const EXTENSION_FORMATTERS: Readonly<Record<string, readonly FormatterId[]>> = {
  '.js': ['prettier'],
  '.jsx': ['prettier'],
  '.ts': ['prettier'],
  '.tsx': ['prettier'],
  '.json': ['prettier'],
  '.css': ['prettier'],
  '.scss': ['prettier'],
  '.less': ['prettier'],
  '.html': ['prettier'],
  '.md': ['prettier'],
  '.mdx': ['prettier'],
  '.yaml': ['prettier'],
  '.yml': ['prettier'],
  '.graphql': ['prettier'],
}

/** Return the ordered formatter IDs configured for `filePath`, or an empty list if unsupported. */
export function formattersForPath(filePath: string): readonly FormatterId[] {
  const ext = path.extname(filePath).toLowerCase()
  if (!ext) return []
  return EXTENSION_FORMATTERS[ext] ?? []
}

/** Resolve `filePath` inside `repoPath`, rejecting empty or escaping paths. */
export function resolveRepoFilePath(repoPath: string, filePath: string): { repoRoot: string; fullPath: string } | null {
  if (!repoPath || !filePath || filePath.includes('\0')) return null
  const repoRoot = path.resolve(repoPath)
  const fullPath = path.resolve(repoRoot, filePath)
  const rel = path.relative(repoRoot, fullPath)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
  return { repoRoot, fullPath }
}

/**
 * Walk upward from the file's directory up to and including `repoRoot`,
 * returning every `node_modules/prettier` directory (nearest first) that contains a `package.json`.
 */
export function findRepoLocalPrettierDirs(fullFilePath: string, repoRoot: string): string[] {
  const root = path.resolve(repoRoot)
  let dir = path.dirname(path.resolve(fullFilePath))
  const found: string[] = []
  while (true) {
    const rel = path.relative(root, dir)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break
    const candidate = path.join(dir, 'node_modules', 'prettier')
    if (existsSync(path.join(candidate, 'package.json'))) found.push(candidate)
    if (rel === '') break
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return found
}

/**
 * Walk upward from the file's directory up to and including `repoRoot`,
 * returning the nearest `node_modules/prettier` directory that contains a `package.json`.
 */
export function findRepoLocalPrettierDir(fullFilePath: string, repoRoot: string): string | null {
  return findRepoLocalPrettierDirs(fullFilePath, repoRoot)[0] ?? null
}

function asPrettierModule(loaded: unknown): PrettierModule | null {
  if (!loaded || (typeof loaded !== 'object' && typeof loaded !== 'function')) return null
  const mod = loaded as Record<string, unknown>
  if (typeof mod.format === 'function') return mod as unknown as PrettierModule
  const def = mod.default
  if (def && (typeof def === 'object' || typeof def === 'function') && typeof (def as Record<string, unknown>).format === 'function') {
    return def as PrettierModule
  }
  return null
}

/** Pick an importable entry point from a `package.json` `exports` or `main` field. */
function extractExportTarget(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (!entry || typeof entry !== 'object') return null
  const record = entry as Record<string, unknown>
  for (const key of ['import', 'default', 'node', 'require']) {
    if (key in record) {
      const found = extractExportTarget(record[key])
      if (found) return found
    }
  }
  return null
}

function resolvePrettierEntry(prettierDir: string): string | null {
  const pkgPath = path.join(prettierDir, 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      exports?: unknown
      main?: unknown
      module?: unknown
    }
    if (pkg.exports !== undefined) {
      const rootExport =
        typeof pkg.exports === 'object' && pkg.exports !== null && '.' in (pkg.exports as Record<string, unknown>)
          ? (pkg.exports as Record<string, unknown>)['.']
          : pkg.exports
      const target = extractExportTarget(rootExport)
      if (target) {
        const resolved = path.resolve(prettierDir, target)
        if (existsSync(resolved)) return resolved
      }
    }
    for (const candidate of [pkg.main, pkg.module, 'index.mjs', 'index.cjs', 'index.js']) {
      if (typeof candidate !== 'string' || !candidate) continue
      const resolved = path.resolve(prettierDir, candidate)
      if (existsSync(resolved)) return resolved
    }
  } catch {
    // Fall back to Node's CJS resolver below.
  }
  try {
    return createRequire(pkgPath).resolve(prettierDir)
  } catch {
    return null
  }
}

async function loadPrettierFromDir(prettierDir: string): Promise<PrettierModule | null> {
  const entry = resolvePrettierEntry(prettierDir)
  if (!entry) return null
  try {
    const mod = await import(pathToFileURL(entry).href)
    const parsed = asPrettierModule(mod)
    if (parsed) return parsed
  } catch {
    // Fall back to CommonJS require below (e.g. if an older CJS package expects require semantics).
  }
  try {
    const req = createRequire(path.join(prettierDir, 'package.json'))
    return asPrettierModule(req(entry))
  } catch {
    return null
  }
}

async function loadDefaultBundledPrettier(): Promise<PrettierModule | null> {
  try {
    const mod = await import('prettier')
    return asPrettierModule(mod)
  } catch (error) {
    log.warn('bundled prettier could not be loaded', { error })
    return null
  }
}

async function resolvePrettier(
  fullPath: string,
  repoRoot: string,
  deps: FormatterDeps,
): Promise<{ prettier: PrettierModule; source: FormatterSource } | null> {
  for (const localDir of findRepoLocalPrettierDirs(fullPath, repoRoot)) {
    const local = await loadPrettierFromDir(localDir)
    if (local) return { prettier: local, source: 'repo-local' }
    log.warn('repo-local prettier found but could not be loaded; checking next candidate', { localDir })
  }

  const loadBundled = deps.loadBundledPrettier ?? loadDefaultBundledPrettier
  const bundled = await loadBundled()
  if (bundled) return { prettier: bundled, source: 'bundled' }

  return null
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

async function runPrettierFormatter(context: FormatterContext): Promise<FormatDocumentResult> {
  const resolved = await resolvePrettier(context.fullPath, context.repoRoot, context.deps)
  if (!resolved) return { status: 'no-formatter' }

  try {
    let config: Record<string, unknown> | null = null
    if (typeof resolved.prettier.resolveConfig === 'function') {
      config = await resolved.prettier.resolveConfig(context.fullPath, {
        useCache: false,
        editorconfig: true,
      })
    }
    const formatted = await resolved.prettier.format(context.content, {
      ...(config ?? {}),
      filepath: context.fullPath,
    })
    return {
      status: 'formatted',
      text: formatted,
      formatter: 'prettier',
      source: resolved.source,
    }
  } catch (error) {
    return {
      status: 'error',
      message: formatErrorMessage(error),
    }
  }
}

const FORMATTERS: Readonly<Record<FormatterId, FormatterRunner>> = {
  prettier: runPrettierFormatter,
}

/**
 * Resolve and run the appropriate formatter for `filePath` within `repoPath` on
 * the in-memory `content` buffer. Never writes to disk.
 */
export async function formatDocument(
  repoPath: string,
  filePath: string,
  content: string,
  deps: FormatterDeps = {},
): Promise<FormatDocumentResult> {
  const resolvedPaths = resolveRepoFilePath(repoPath, filePath)
  if (!resolvedPaths) {
    return { status: 'error', message: 'The file path lies outside the repository.' }
  }

  const candidates = formattersForPath(resolvedPaths.fullPath)
  if (candidates.length === 0) {
    return { status: 'no-formatter' }
  }

  for (const id of candidates) {
    const runner = FORMATTERS[id]
    const result = await runner({
      repoRoot: resolvedPaths.repoRoot,
      filePath,
      fullPath: resolvedPaths.fullPath,
      content,
      deps,
    })
    if (result.status !== 'no-formatter') return result
  }

  return { status: 'no-formatter' }
}
