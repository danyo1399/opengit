export interface FilterExpressionOptions {
  /** Treat the entire filter input as a case-insensitive regular expression. */
  regex?: boolean
}

export interface CompiledFilter {
  /** Whether a non-empty filter is active. */
  active: boolean
  /** Error message when the expression contains an invalid regular expression. */
  error?: string
  /** Whether any of the candidate strings matches the compiled filter. */
  matches: (...candidates: readonly (string | undefined)[]) => boolean
}

interface ParsedRegexLiteral {
  pattern: string
  flags: string
  endIndex: number
}

interface CompiledToken {
  negated: boolean
  test: (value: string) => boolean
}

const VALID_REGEX_FLAGS = new Set(['i', 'g', 'u'])
const GLOB_META = new Set(['*', '?', '[', ']', '{', '}', '!', '\\'])

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatRegexError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : 'Invalid regular expression'
  const stripped = raw.replace(/^Invalid regular expression:\s*\/.*\/[a-z]*:\s*/i, '').trim()
  return stripped || 'Invalid regular expression'
}

function parseTrailingFlags(input: string, from: number): { flags: string; endIndex: number } | null {
  let i = from
  let flags = ''
  const seen = new Set<string>()
  while (i < input.length && !/\s/.test(input[i]!)) {
    const ch = input[i]!
    if (!VALID_REGEX_FLAGS.has(ch) || seen.has(ch)) return null
    seen.add(ch)
    flags += ch
    i++
  }
  return { flags, endIndex: i }
}

/**
 * Try to scan an inline `/pattern/flags` literal starting at the opening `/` index.
 * Returns null if `input` at `slashIndex` is not a valid regex literal boundary (for
 * example an ordinary path like `/apps/desktop/`).
 */
function scanRegexLiteral(input: string, slashIndex: number): ParsedRegexLiteral | null {
  if (input[slashIndex] !== '/') return null
  let inClass = false
  let escaped = false
  let unclosedClassCandidate: ParsedRegexLiteral | null = null

  for (let i = slashIndex + 1; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inClass && ch === '[') {
      inClass = true
      continue
    }
    if (inClass && ch === ']') {
      inClass = false
      continue
    }
    if (ch === '/') {
      if (i === slashIndex + 1) {
        if (!inClass) return null
        continue
      }
      const trailing = parseTrailingFlags(input, i + 1)
      if (!inClass) {
        if (!trailing) return null
        return {
          pattern: input.slice(slashIndex + 1, i),
          flags: trailing.flags,
          endIndex: trailing.endIndex,
        }
      }
      if (trailing && !unclosedClassCandidate) {
        unclosedClassCandidate = {
          pattern: input.slice(slashIndex + 1, i),
          flags: trailing.flags,
          endIndex: trailing.endIndex,
        }
      }
    }
  }

  return inClass ? unclosedClassCandidate : null
}

/** Find the matching closing `]` for a `[` at `openIndex`, or -1 if unclosed. */
function findClosingBracket(input: string, openIndex: number): number {
  let escaped = false
  let i = openIndex + 1
  if (i < input.length && (input[i] === '!' || input[i] === '^')) i++
  if (i < input.length && input[i] === ']') i++
  for (; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === ']') return i
  }
  return -1
}

/** Find the matching closing `}` for a `{` at `openIndex`, supporting nested braces. */
function findClosingBrace(input: string, openIndex: number): number {
  let depth = 0
  let escaped = false
  for (let i = openIndex; i < input.length; i++) {
    const ch = input[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * Split a filter string on whitespace while preserving spaces inside inline
 * `/regex/flags` literals, balanced `[...]` character classes, and balanced
 * `{...}` brace groups.
 */
function tokenizeFilterExpression(input: string): string[] {
  const tokens: string[] = []
  let i = 0

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i]!)) i++
    if (i >= input.length) break

    const regexOffset = input[i] === '!' && input[i + 1] === '/' ? i + 1 : input[i] === '/' ? i : -1
    if (regexOffset >= 0) {
      const regexLit = scanRegexLiteral(input, regexOffset)
      if (regexLit) {
        tokens.push(input.slice(i, regexLit.endIndex))
        i = regexLit.endIndex
        continue
      }
    }

    const start = i
    let escaped = false
    while (i < input.length) {
      const ch = input[i]!
      if (escaped) {
        escaped = false
        i++
        continue
      }
      if (ch === '\\') {
        escaped = true
        i++
        continue
      }
      if (/\s/.test(ch)) break
      if (ch === '[') {
        const close = findClosingBracket(input, i)
        if (close >= 0) {
          i = close + 1
          continue
        }
      } else if (ch === '{') {
        const close = findClosingBrace(input, i)
        if (close >= 0) {
          i = close + 1
          continue
        }
      }
      i++
    }
    tokens.push(input.slice(start, i))
  }

  return tokens
}

function unescapeGlobLiterals(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '\\' && i + 1 < value.length && GLOB_META.has(value[i + 1]!)) {
      out += value[i + 1]!
      i++
    } else {
      out += ch
    }
  }
  return out
}

function splitTopLevelBraceAlternatives(group: string): string[] | null {
  if (!group.startsWith('{') || !group.endsWith('}')) return null
  if (findClosingBrace(group, 0) !== group.length - 1) return null

  const inner = group.slice(1, -1)
  const parts: string[] = []
  let depth = 0
  let inClass = false
  let escaped = false
  let start = 0
  let hasComma = false

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inClass && ch === '[') {
      inClass = true
      continue
    }
    if (inClass && ch === ']') {
      inClass = false
      continue
    }
    if (inClass) continue
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      if (depth > 0) depth--
    } else if (ch === ',' && depth === 0) {
      hasComma = true
      parts.push(inner.slice(start, i))
      start = i + 1
    }
  }

  if (!hasComma) return null
  parts.push(inner.slice(start))
  return parts
}

function inspectGlobSyntax(body: string): {
  isGlob: boolean
  bracketOnly: boolean
} {
  let hasWildcard = false
  let hasBraceGroup = false
  let hasCharClass = false
  let escaped = false

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '*' || ch === '?') {
      hasWildcard = true
    } else if (ch === '[') {
      const close = findClosingBracket(body, i)
      if (close > i + 1) {
        hasCharClass = true
        i = close
      }
    } else if (ch === '{') {
      const close = findClosingBrace(body, i)
      if (close > i + 1 && splitTopLevelBraceAlternatives(body.slice(i, close + 1)) !== null) {
        hasBraceGroup = true
        i = close
      }
    }
  }

  const isGlob = hasWildcard || hasBraceGroup || hasCharClass
  return {
    isGlob,
    bracketOnly: hasCharClass && !hasWildcard && !hasBraceGroup,
  }
}

// Collapse consecutive redundant globstars (`***` -> `**`, `**/**/` -> `**/`,
// `/**/**` -> `/**`) to keep regex compilation linear without backtracking.
function collapseGlobstars(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    if (glob[i] === '\\' && i + 1 < glob.length) {
      out += glob.slice(i, i + 2)
      i += 2
      continue
    }
    if (glob[i] === '*' && glob[i + 1] === '*') {
      let end = i + 2
      while (end < glob.length && glob[end] === '*') end++
      out += '**'
      i = end
      continue
    }
    out += glob[i]!
    i++
  }

  let prev: string
  do {
    prev = out
    out = out.replace(/(^|\/)\*\*\/\*\*(\/|$)/g, '$1**$2')
  } while (out !== prev)

  return out
}

function globClassToRegexSource(glob: string, openIndex: number): { source: string; nextIndex: number } {
  const close = findClosingBracket(glob, openIndex)
  if (close <= openIndex + 1) {
    return { source: '\\[', nextIndex: openIndex + 1 }
  }

  let i = openIndex + 1
  let source = '['
  if (glob[i] === '!' || glob[i] === '^') {
    source += '^/'
    i++
  }
  if (i < close && glob[i] === ']') {
    source += '\\]'
    i++
  }
  for (; i < close; i++) {
    const ch = glob[i]!
    if (ch === '\\' && i + 1 < close) {
      const next = glob[i + 1]!
      source += next === ']' || next === '\\' || next === '-' ? `\\${next}` : next
      i++
    } else {
      source += ch
    }
  }
  source += ']'
  return { source, nextIndex: close + 1 }
}

function globToRegexSource(glob: string): string {
  let source = ''
  let i = 0

  while (i < glob.length) {
    const ch = glob[i]!

    if (ch === '\\') {
      if (i + 1 < glob.length) {
        source += escapeRegExp(glob[i + 1]!)
        i += 2
      } else {
        source += '\\\\'
        i++
      }
      continue
    }

    if (ch === '/' && glob.slice(i, i + 4) === '/**/') {
      source += '(?:/|/.*/)'
      i += 4
      continue
    }

    if (ch === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/' && (i === 0 || glob[i - 1] === '/')) {
        source += '(?:.*/)?'
        i += 3
        continue
      }
      if (i + 2 === glob.length && i > 0 && glob[i - 1] === '/') {
        source = `${source.slice(0, -1)}(?:/.*)?`
        i += 2
        continue
      }
      source += '.*'
      i += 2
      continue
    }

    if (ch === '*') {
      source += '[^/]*'
      i++
      continue
    }

    if (ch === '?') {
      source += '[^/]'
      i++
      continue
    }

    if (ch === '[') {
      const converted = globClassToRegexSource(glob, i)
      source += converted.source
      i = converted.nextIndex
      continue
    }

    if (ch === '{') {
      const close = findClosingBrace(glob, i)
      if (close > i) {
        const alts = splitTopLevelBraceAlternatives(glob.slice(i, close + 1))
        if (alts) {
          source += `(?:${alts.map(globToRegexSource).join('|')})`
          i = close + 1
          continue
        }
      }
      source += '\\{'
      i++
      continue
    }

    source += escapeRegExp(ch)
    i++
  }

  return source
}

function compileGlobMatcher(body: string, bracketOnly = false): (value: string) => boolean {
  let clean = body
  let explicitAnchor = false

  if (clean.startsWith('./')) {
    clean = clean.slice(2)
    explicitAnchor = true
  } else if (clean.startsWith('/')) {
    clean = clean.slice(1)
    explicitAnchor = true
  }

  let dirOnly = false
  if (clean.length > 1 && clean.endsWith('/') && !clean.endsWith('\\/')) {
    clean = clean.slice(0, -1)
    dirOnly = true
  }

  if (!explicitAnchor && !dirOnly) {
    const topAlts = splitTopLevelBraceAlternatives(clean)
    if (topAlts) {
      const matchers = topAlts.map((alt) => compileGlobMatcher(alt))
      const combined = (value: string) => matchers.some((match) => match(value))
      if (bracketOnly) {
        const needle = body.toLowerCase()
        return (value: string) => combined(value) || value.toLowerCase().includes(needle)
      }
      return combined
    }
  }

  clean = collapseGlobstars(clean)
  const hasSlash = clean.includes('/')
  const hasGlobstar = clean.includes('**')
  const matchFullPath = explicitAnchor || hasSlash || hasGlobstar
  const source = globToRegexSource(clean)

  let globMatch: (value: string) => boolean
  try {
    if (dirOnly) {
      const regex = new RegExp(matchFullPath ? `^${source}(?:/.*)?$` : `(?:^|/)${source}(?:/.*)?$`, 'i')
      globMatch = (value: string) => regex.test(value)
    } else if (matchFullPath) {
      const regex = new RegExp(`^${source}$`, 'i')
      globMatch = (value: string) => regex.test(value)
    } else {
      const regex = new RegExp(`^${source}$`, 'i')
      globMatch = (value: string) => {
        const slash = value.lastIndexOf('/')
        return regex.test(slash < 0 ? value : value.slice(slash + 1))
      }
    }
  } catch {
    const literal = unescapeGlobLiterals(body).toLowerCase()
    globMatch = (value: string) => value.toLowerCase().includes(literal)
  }

  if (bracketOnly) {
    const needle = body.toLowerCase()
    return (value: string) => globMatch(value) || value.toLowerCase().includes(needle)
  }

  return globMatch
}

/**
 * Compile a search filter expression supporting:
 * - plain multi-word substrings (ANDed across words, case-insensitive)
 * - glob patterns (`*`, `?`, `**`, `[...]`, `{a,b}`, leading `/` or `./`, trailing `/`)
 * - negation with `!` (e.g. `!*.test.ts`, `!src/**`, `!/\.spec\./`)
 * - inline `/pattern/flags` regex literals (supporting `i`, `g`, `u`; case-sensitive unless `i` is given)
 * - explicit regex mode (`options.regex === true`), compiled case-insensitively across the whole input
 */
export function compileFilterExpression(filter: string, options?: FilterExpressionOptions): CompiledFilter {
  const trimmed = filter.trim()
  if (trimmed === '') {
    return { active: false, matches: () => true }
  }

  if (options?.regex) {
    try {
      const re = new RegExp(trimmed, 'i')
      return {
        active: true,
        matches: (...candidates) => candidates.some((candidate) => typeof candidate === 'string' && candidate.length > 0 && re.test(candidate)),
      }
    } catch (cause) {
      return {
        active: true,
        error: formatRegexError(cause),
        matches: () => false,
      }
    }
  }

  const rawTokens = tokenizeFilterExpression(trimmed)
  if (rawTokens.length === 0) {
    return { active: false, matches: () => true }
  }

  const compiledTokens: CompiledToken[] = []

  for (const token of rawTokens) {
    const negated = token.length > 1 && token.startsWith('!')
    const body = negated ? token.slice(1) : token

    const regexLit = body.startsWith('/') ? scanRegexLiteral(body, 0) : null
    if (regexLit && regexLit.endIndex === body.length) {
      const cleanFlags = regexLit.flags.replace(/g/g, '')
      try {
        const re = new RegExp(regexLit.pattern, cleanFlags)
        compiledTokens.push({
          negated,
          test: (value: string) => re.test(value),
        })
        continue
      } catch (cause) {
        return {
          active: true,
          error: formatRegexError(cause),
          matches: () => false,
        }
      }
    }

    const globInfo = inspectGlobSyntax(body)
    if (globInfo.isGlob) {
      compiledTokens.push({
        negated,
        test: compileGlobMatcher(body, globInfo.bracketOnly),
      })
      continue
    }

    const needle = unescapeGlobLiterals(body).toLowerCase()
    compiledTokens.push({
      negated,
      test: (value: string) => value.toLowerCase().includes(needle),
    })
  }

  return {
    active: true,
    matches: (...candidates) => {
      const valid = candidates.filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
      if (valid.length === 0) return false
      return compiledTokens.every((token) => {
        const hit = valid.some(token.test)
        return token.negated ? !hit : hit
      })
    },
  }
}

/**
 * Whether a changed file is shown under a search filter expression: supports
 * multi-word substrings, glob patterns, `!` negations, `/regex/flags`, and
 * explicit regex mode across `file.path` and `file.originalPath`.
 */
export function matchesFileFilter(
  file: { path: string; originalPath?: string },
  filter: string,
  options?: FilterExpressionOptions,
): boolean {
  return compileFilterExpression(filter, options).matches(file.path, file.originalPath)
}
