/**
 * Shared source of truth for Antigravity native tool canonicalization,
 * argument-key aliasing, and safe legacy transcript display fallback.
 *
 * Used by:
 * - `cliBotBackend.ts` (Antigravity CLI-backed bot ingestion/display/correlation)
 * - `botsDb.ts` (read-path legacy tool projection before transport compaction)
 * - `agentChat.ts` (`toolCallSectionLabel` and `toolSummary` support)
 * - `agentStatus.ts` (aligned Antigravity native tool names for managed CLI status)
 * - Desktop `ChatTranscriptItems.tsx` and Remote Web `TranscriptView.tsx` (legacy display fallback)
 *
 * Intentionally NOT used by `cliAgentTranscript.ts` so managed CLI Agents keep raw harness names.
 */

export type CanonicalAntigravityNativeToolName = 'read' | 'write' | 'edit' | 'bash' | 'grep' | 'find' | 'ls'

/**
 * Pure `rawToolName -> canonicalToolName` alias table for Antigravity native file/shell/search tools.
 * Never depends on arguments so tool-result fallback calls with `{}` resolve identically.
 */
export const ANTIGRAVITY_NATIVE_TOOL_ALIASES: Readonly<Record<string, CanonicalAntigravityNativeToolName>> = {
  read_file: 'read',
  view_file: 'read',
  write_file: 'write',
  write_to_file: 'write',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  run_command: 'bash',
  grep_search: 'grep',
  grep: 'grep',
  find_files: 'find',
  find_by_name: 'find',
  list_directory: 'ls',
  list_dir: 'ls',
}

/**
 * Per-canonical-tool argument-key alias table (`canonicalKey -> ordered provider alias keys`).
 * Aliased keys are replaced in place without duplicating old/new keys; unknown fields are preserved
 * untouched and line bounds are renamed cleanly without offset/limit arithmetic.
 */
export const ANTIGRAVITY_NATIVE_ARG_ALIASES: Readonly<
  Record<CanonicalAntigravityNativeToolName, Readonly<Record<string, readonly string[]>>>
> = {
  read: {
    path: ['Path', 'AbsolutePath'],
    startLine: ['StartLine'],
    endLine: ['EndLine'],
  },
  write: {
    path: ['Path', 'TargetFile'],
    content: ['Content'],
  },
  edit: {
    path: ['Path', 'TargetFile'],
  },
  bash: {
    command: ['CommandLine'],
  },
  grep: {
    pattern: ['Query', 'Pattern'],
    path: ['SearchPath', 'Path'],
  },
  find: {
    pattern: ['Pattern'],
    path: ['SearchDirectory', 'Path'],
  },
  ls: {
    path: ['DirectoryPath', 'Path'],
  },
}

/** Safe fallback summary shown for legacy aliased rows whose raw JSON was truncated before extractable keys. */
export const LEGACY_ANTIGRAVITY_TRUNCATED_SUMMARY = '(arguments truncated)'

/** Pure lookup mapping an Antigravity native tool name to its canonical bot tool name, if known. */
export function resolveAntigravityNativeToolAlias(
  rawToolName: string,
): CanonicalAntigravityNativeToolName | undefined {
  if (!rawToolName) return undefined
  return Object.prototype.hasOwnProperty.call(ANTIGRAVITY_NATIVE_TOOL_ALIASES, rawToolName)
    ? ANTIGRAVITY_NATIVE_TOOL_ALIASES[rawToolName]
    : undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Normalize Antigravity native tool arguments in place for a known canonical tool:
 * - Replaces aliased PascalCase keys with canonical camelCase keys without duplicating keys.
 * - Preserves an existing defined canonical key over any alias key.
 * - Preserves all unknown/extra fields (e.g. `toolSummary`, `WaitMsBeforeAsync`) verbatim.
 * - Never mutates the caller's object and never performs arithmetic on line bounds.
 */
export function normalizeAntigravityNativeToolArgs(
  canonicalToolName: CanonicalAntigravityNativeToolName,
  rawArgs: unknown,
): unknown {
  if (!isPlainRecord(rawArgs)) return rawArgs
  const aliasGroups = ANTIGRAVITY_NATIVE_ARG_ALIASES[canonicalToolName]
  const aliasToCanonical = new Map<string, string>()
  for (const [canonicalKey, aliases] of Object.entries(aliasGroups)) {
    for (const aliasKey of aliases) {
      aliasToCanonical.set(aliasKey, canonicalKey)
    }
  }

  // Precompute the winning value for each canonical key (canonical key wins, then aliases in priority order).
  const resolvedCanonicalValues = new Map<string, unknown>()
  for (const [canonicalKey, aliases] of Object.entries(aliasGroups)) {
    if (Object.prototype.hasOwnProperty.call(rawArgs, canonicalKey) && rawArgs[canonicalKey] !== undefined) {
      resolvedCanonicalValues.set(canonicalKey, rawArgs[canonicalKey])
      continue
    }
    for (const aliasKey of aliases) {
      if (Object.prototype.hasOwnProperty.call(rawArgs, aliasKey) && rawArgs[aliasKey] !== undefined) {
        resolvedCanonicalValues.set(canonicalKey, rawArgs[aliasKey])
        break
      }
    }
  }

  const out: Record<string, unknown> = {}
  const emittedCanonical = new Set<string>()
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue
    if (Object.prototype.hasOwnProperty.call(aliasGroups, key)) {
      if (!emittedCanonical.has(key) && resolvedCanonicalValues.has(key)) {
        out[key] = resolvedCanonicalValues.get(key)
        emittedCanonical.add(key)
      }
      continue
    }
    const mappedCanonical = aliasToCanonical.get(key)
    if (mappedCanonical !== undefined) {
      if (!emittedCanonical.has(mappedCanonical) && resolvedCanonicalValues.has(mappedCanonical)) {
        out[mappedCanonical] = resolvedCanonicalValues.get(mappedCanonical)
        emittedCanonical.add(mappedCanonical)
      }
      continue
    }
    out[key] = value
  }
  return out
}

export interface NormalizedAntigravityNativeToolCall {
  toolName: string
  /** Original raw provider tool name when it differs from canonical `toolName`. */
  rawToolName?: string
  /** Normalized arguments with aliased keys replaced in place. */
  input: unknown
  /** Original arguments before key aliasing (preserves original provider key casing/fields). */
  rawInput: unknown
  /** True when `rawToolName` matched a known Antigravity native alias. */
  matchedAlias: boolean
}

/**
 * Pure canonicalization for Antigravity native tool calls.
 * - Name mapping depends strictly on `rawToolName` (works even with `{}`).
 * - Unknown / non-filesystem native tools pass through untouched.
 */
export function normalizeAntigravityNativeToolCall(
  rawToolName: string,
  rawArgs: unknown,
): NormalizedAntigravityNativeToolCall {
  const canonical = resolveAntigravityNativeToolAlias(rawToolName)
  if (!canonical) {
    return {
      toolName: rawToolName || 'tool',
      input: rawArgs,
      rawInput: rawArgs,
      matchedAlias: false,
    }
  }
  return {
    toolName: canonical,
    ...(rawToolName !== canonical ? { rawToolName } : {}),
    input: normalizeAntigravityNativeToolArgs(canonical, rawArgs),
    rawInput: rawArgs,
    matchedAlias: true,
  }
}

const STRING_EXTRACT_KEYS_BY_TOOL: Readonly<Record<CanonicalAntigravityNativeToolName, ReadonlySet<string>>> = {
  read: new Set(['path', 'file_path', 'Path', 'AbsolutePath']),
  write: new Set(['path', 'file_path', 'Path', 'TargetFile']),
  edit: new Set(['path', 'file_path', 'Path', 'TargetFile']),
  bash: new Set(['command', 'CommandLine']),
  grep: new Set(['pattern', 'Query', 'Pattern', 'path', 'SearchPath', 'Path']),
  find: new Set(['pattern', 'Pattern', 'path', 'SearchDirectory', 'Path']),
  ls: new Set(['path', 'DirectoryPath', 'Path']),
}

const NUMBER_EXTRACT_KEYS_BY_TOOL: Readonly<Record<CanonicalAntigravityNativeToolName, ReadonlySet<string>>> = {
  read: new Set(['startLine', 'endLine', 'StartLine', 'EndLine']),
  write: new Set(),
  edit: new Set(),
  bash: new Set(),
  grep: new Set(),
  find: new Set(),
  ls: new Set(),
}

/**
 * Decode a JSON string literal starting at index `start` (pointing at opening `"`).
 * Handles both complete JSON strings and truncated strings cut off before the closing `"`.
 */
function scanJsonStringLiteral(
  source: string,
  start: number,
): { value: string; nextIndex: number; truncated: boolean } {
  let i = start + 1
  let out = ''
  const len = source.length
  while (i < len) {
    const ch = source[i]
    if (ch === '"') {
      return { value: out, nextIndex: i + 1, truncated: false }
    }
    if (ch === '\\') {
      if (i + 1 >= len) {
        return { value: out, nextIndex: len, truncated: true }
      }
      const esc = source[i + 1]
      switch (esc) {
        case '"':
          out += '"'
          i += 2
          break
        case '\\':
          out += '\\'
          i += 2
          break
        case '/':
          out += '/'
          i += 2
          break
        case 'b':
          out += '\b'
          i += 2
          break
        case 'f':
          out += '\f'
          i += 2
          break
        case 'n':
          out += '\n'
          i += 2
          break
        case 'r':
          out += '\r'
          i += 2
          break
        case 't':
          out += '\t'
          i += 2
          break
        case 'u': {
          const hex = source.slice(i + 2, i + 6)
          if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16))
            i += 6
          } else {
            return { value: out, nextIndex: len, truncated: true }
          }
          break
        }
        default:
          out += esc
          i += 2
          break
      }
      continue
    }
    out += ch
    i += 1
  }
  return { value: out, nextIndex: len, truncated: true }
}

function skipWhitespace(source: string, index: number): number {
  let i = index
  while (i < source.length) {
    const ch = source.charCodeAt(i)
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) i++
    else break
  }
  return i
}

/** Skip any JSON value starting at `index` in linear time, stopping cleanly on truncated input. */
function skipJsonValue(source: string, index: number): number {
  const len = source.length
  let i = skipWhitespace(source, index)
  if (i >= len) return len
  const ch = source[i]
  if (ch === '"') {
    return scanJsonStringLiteral(source, i).nextIndex
  }
  if (ch === '{' || ch === '[') {
    let depth = 0
    while (i < len) {
      const c = source[i]
      if (c === '"') {
        i = scanJsonStringLiteral(source, i).nextIndex
        continue
      }
      if (c === '{' || c === '[') depth++
      else if (c === '}' || c === ']') {
        depth--
        if (depth === 0) return i + 1
      }
      i++
    }
    return len
  }
  // Primitive (number, true, false, null)
  while (i < len) {
    const c = source[i]
    if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      break
    }
    i++
  }
  return i
}

function cleanTruncatedExtractedString(raw: string): string {
  // Strip trailing `capToolText` notice (`\n… (N more characters)`) or trailing ellipsis added by transport compaction.
  let cleaned = raw.replace(/\r?\n… \(\d+ more characters\)$/, '').replace(/…+$/, '').trimEnd()
  if (!cleaned) return ''
  if (cleaned.length > 200) {
    cleaned = cleaned.slice(0, 199).trimEnd()
  }
  return `${cleaned}…`
}

/**
 * Safely parse a legacy JSON object string (valid or truncated at 200/600/4,000 chars)
 * for a known Antigravity native tool, returning normalized canonical arguments when any
 * summary-relevant key (`Path`, `CommandLine`, `Query`, `Pattern`, `StartLine`, etc.) is found.
 *
 * Uses a strictly O(n) single-pass top-level JSON scanner so nested keys inside string
 * values (e.g. `"Content": "{\"Path\":\"fake\"}"`) can never spoof extraction and no ReDoS is possible.
 */
export function extractLegacyAntigravityArgsFromJson(
  canonicalToolName: CanonicalAntigravityNativeToolName,
  rawText: string,
): Record<string, unknown> | null {
  const trimmed = rawText.trim()
  if (!trimmed.startsWith('{')) return null

  // Fast path: complete valid JSON object.
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isPlainRecord(parsed)) {
      const normalized = normalizeAntigravityNativeToolArgs(canonicalToolName, parsed)
      return isPlainRecord(normalized) ? normalized : null
    }
    return null
  } catch {
    // Fall through to safe anchored top-level scanner for truncated JSON.
  }

  const wantedStrings = STRING_EXTRACT_KEYS_BY_TOOL[canonicalToolName]
  const wantedNumbers = NUMBER_EXTRACT_KEYS_BY_TOOL[canonicalToolName]
  const extracted: Record<string, unknown> = {}
  const len = trimmed.length
  let i = skipWhitespace(trimmed, 1) // after opening '{'

  while (i < len) {
    if (trimmed[i] === '}') break
    if (trimmed[i] !== '"') break
    const keyRes = scanJsonStringLiteral(trimmed, i)
    if (keyRes.truncated) break
    const key = keyRes.value
    i = skipWhitespace(trimmed, keyRes.nextIndex)
    if (i >= len || trimmed[i] !== ':') break
    i = skipWhitespace(trimmed, i + 1)
    if (i >= len) break

    const valChar = trimmed[i]
    if (wantedStrings.has(key) && valChar === '"') {
      const valRes = scanJsonStringLiteral(trimmed, i)
      const val = valRes.truncated ? cleanTruncatedExtractedString(valRes.value) : valRes.value
      if (val && !(key in extracted)) {
        extracted[key] = val
      }
      i = valRes.nextIndex
    } else if (wantedNumbers.has(key) && valChar >= '0' && valChar <= '9') {
      let end = i
      while (end < len && trimmed[end] >= '0' && trimmed[end] <= '9') end++
      const delimiter = end < len ? trimmed[end] : ''
      // Only accept numeric bounds when cleanly terminated (not mid-digit truncation).
      if (
        end > i &&
        (delimiter === ',' || delimiter === '}' || delimiter === ' ' || delimiter === '\t' || delimiter === '\n' || delimiter === '\r')
      ) {
        const num = Number(trimmed.slice(i, end))
        if (Number.isFinite(num) && num > 0 && !(key in extracted)) {
          extracted[key] = num
        }
      }
      i = end
    } else {
      i = skipJsonValue(trimmed, i)
    }

    i = skipWhitespace(trimmed, i)
    if (i < len && trimmed[i] === ',') {
      i = skipWhitespace(trimmed, i + 1)
      continue
    }
    break
  }

  if (Object.keys(extracted).length === 0) return null
  const normalized = normalizeAntigravityNativeToolArgs(canonicalToolName, extracted)
  return isPlainRecord(normalized) ? normalized : null
}

/** Format a friendly summary for a canonical Antigravity native tool from normalized args. */
export function formatCanonicalAntigravityToolSummary(
  canonicalToolName: CanonicalAntigravityNativeToolName,
  args: Record<string, unknown>,
): string {
  const str = (key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '')
  switch (canonicalToolName) {
    case 'bash':
      return str('command')
    case 'read': {
      const filePath = str('path') || str('file_path')
      const parseLine = (val: unknown): number | undefined =>
        typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.floor(val) : undefined
      const start = parseLine(args.startLine ?? args.StartLine)
      const end = parseLine(args.endLine ?? args.EndLine)
      if (!filePath) return ''
      if (start !== undefined) {
        const range = end !== undefined && end !== start ? `${start}-${end}` : `${start}`
        return `${filePath}:${range}`
      }
      return filePath
    }
    case 'write':
    case 'edit':
      return str('path') || str('file_path')
    case 'grep':
    case 'find':
      return [str('pattern'), str('path')].filter(Boolean).join(' in ')
    case 'ls':
      return str('path') || '.'
  }
}

export interface LegacyToolDisplayFields {
  name: string
  rawToolName?: string
  summary: string
  input?: string
  rawArgs?: string
}

/**
 * Project a persisted or already-compacted legacy Antigravity native tool item for display
 * without mutating the source item or fabricating `rawArgs`/`hasRawArgs`.
 *
 * - Idempotent: already-canonical rows with non-JSON summaries return the exact input reference.
 * - Prefers richer uncompacted sources (`rawArgs` -> `input` -> `summary`) so hydration before
 *   transport compaction can parse complete JSON even when `summary` was truncated at 200 chars.
 * - Falls back to safe top-level truncated-JSON extraction for already-compacted/truncated rows,
 *   and shows a safe fallback summary instead of broken raw JSON if no known key is extractable.
 */
export function projectLegacyAntigravityToolItem<T extends LegacyToolDisplayFields>(item: T): T {
  const canonical = resolveAntigravityNativeToolAlias(item.name)
  if (!canonical) return item

  const trimmedSummary = item.summary.trim()
  const summaryLooksJson = trimmedSummary.startsWith('{')
  const needsNameChange = canonical !== item.name
  // When `name` is already canonical (specifically `grep`), `toolSummary('grep', ...)` never emitted raw JSON;
  // a `{`-prefixed summary is a legitimate search pattern (e.g. `{foo in src` or `{"type": in src`), whereas
  // legacy Antigravity `grep` rows with PascalCase `Query`/`SearchPath` had `summary: ''`.
  const needsSummaryFallback = needsNameChange
    ? summaryLooksJson || trimmedSummary.length === 0
    : trimmedSummary.length === 0

  if (!needsNameChange && !needsSummaryFallback) {
    return item
  }

  let nextSummary = item.summary
  if (needsSummaryFallback) {
    const sources = [item.rawArgs, item.input, item.summary].filter(
      (value): value is string => typeof value === 'string' && value.trim().startsWith('{'),
    )
    let resolvedSummary = ''
    let parsedEmptyObject = false
    for (const src of sources) {
      const trimmedSrc = src.trim()
      if (trimmedSrc === '{}') {
        parsedEmptyObject = true
        continue
      }
      const extracted = extractLegacyAntigravityArgsFromJson(canonical, src)
      if (!extracted) continue
      if (Object.keys(extracted).length === 0) {
        parsedEmptyObject = true
        continue
      }
      const formatted = formatCanonicalAntigravityToolSummary(canonical, extracted)
      if (formatted) {
        resolvedSummary = formatted
        break
      }
    }
    if (resolvedSummary) {
      nextSummary = resolvedSummary
    } else if (needsNameChange && summaryLooksJson) {
      if (parsedEmptyObject) {
        nextSummary = canonical === 'ls' ? '.' : ''
      } else {
        nextSummary = canonical === 'ls' ? '.' : LEGACY_ANTIGRAVITY_TRUNCATED_SUMMARY
      }
    }
  }

  const nextRawToolName = item.rawToolName ?? (needsNameChange ? item.name : undefined)
  if (!needsNameChange && nextSummary === item.summary && nextRawToolName === item.rawToolName) {
    return item
  }
  return {
    ...item,
    name: canonical,
    ...(nextRawToolName ? { rawToolName: nextRawToolName } : {}),
    summary: nextSummary,
  }
}
