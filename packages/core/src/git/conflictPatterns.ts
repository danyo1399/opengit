/**
 * Glob matching and filtering for Conflict Prevention base-branch patterns.
 * Pure string logic safe for both core/main and renderer/shared code.
 */

const REGEX_META = new Set(['.', '+', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'])

function escapeRegexChar(ch: string): string {
  return REGEX_META.has(ch) ? `\\${ch}` : ch
}

/** Match a branch name (e.g. `origin/feature/foo`) against a glob pattern (`*`, `?`, `**`). */
export function globMatchBranch(branchName: string, pattern: string): boolean {
  let regex = ''
  let i = 0
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      regex += '(?:.*/)?'
      i += 3
    } else if (pattern.startsWith('**', i)) {
      regex += '.*'
      i += 2
    } else if (pattern[i] === '*') {
      regex += '[^/]*'
      i += 1
    } else if (pattern[i] === '?') {
      regex += '[^/]'
      i += 1
    } else {
      regex += escapeRegexChar(pattern[i])
      i += 1
    }
  }
  return new RegExp('^' + regex + '$').test(branchName)
}

/**
 * Evaluate ordered base-branch patterns (1 per line, `!` prefix excludes) against `branchName`.
 * When any positive pattern is present, starts unmatched (`false`); when only exclusions exist,
 * starts matched (`true`). Patterns are applied sequentially so later entries override earlier ones.
 */
export function matchesBaseBranchPatterns(branchName: string, patterns: readonly string[]): boolean {
  const cleaned = patterns.map((entry) => entry.trim()).filter((entry) => entry.length > 0)
  if (cleaned.length === 0) return false

  const hasPositive = cleaned.some((entry) => !entry.startsWith('!'))
  let matched = !hasPositive

  for (const entry of cleaned) {
    const negated = entry.startsWith('!')
    const pattern = (negated ? entry.slice(1) : entry).trim()
    if (!pattern) continue
    if (globMatchBranch(branchName, pattern)) {
      matched = !negated
    }
  }
  return matched
}

/** True when `patterns` contains at least one positive inclusion pattern other than `**`. */
export function hasExplicitPositivePattern(patterns: readonly string[]): boolean {
  return patterns.some((entry) => {
    const trimmed = entry.trim()
    return trimmed.length > 0 && !trimmed.startsWith('!') && trimmed !== '**'
  })
}
