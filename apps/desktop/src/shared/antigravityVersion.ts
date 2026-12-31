/**
 * Pure Antigravity CLI (`agy`) semver parser, auto-update suppression constant,
 * and version compatibility policy.
 *
 * Must stay free of Node and DOM APIs.
 */
import { stripAnsiSequences } from './antigravityPty'

/** Environment variable that suppresses Antigravity CLI background self-updates. */
export const ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV = 'AGY_CLI_DISABLE_AUTO_UPDATE'

export const ANTIGRAVITY_TESTED_MIN_VERSION = '1.6.5'
export const ANTIGRAVITY_TESTED_MAX_VERSION = '1.6.7'
export const ANTIGRAVITY_KNOWN_BROKEN_VERSIONS: readonly string[] = []

export type AgentVersionStatus = 'ok' | 'untested' | 'blocked'

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string | null
  /** Canonical normalized version string (e.g. `1.6.7` or `1.6.7-rc.1`). */
  raw: string
}

export interface AntigravityVersionPolicy {
  testedMin: string
  testedMax: string
  knownBroken: readonly string[]
}

export const DEFAULT_ANTIGRAVITY_VERSION_POLICY: AntigravityVersionPolicy = {
  testedMin: ANTIGRAVITY_TESTED_MIN_VERSION,
  testedMax: ANTIGRAVITY_TESTED_MAX_VERSION,
  knownBroken: ANTIGRAVITY_KNOWN_BROKEN_VERSIONS,
}

export interface AntigravityVersionEvaluation {
  version: string | null
  versionStatus?: AgentVersionStatus
  versionWarning: string | null
  blockedReason: string | null
}

const PURE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const PREFIXED_SEMVER_RE =
  /^(?:agy|antigravity(?:[- ]cli)?)(?:\s+version)?[\s:]+v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?:\s+\([^)]*\))?$/i

function buildParsedSemver(match: RegExpMatchArray): ParsedSemver | null {
  const major = Number.parseInt(match[1] ?? '', 10)
  const minor = Number.parseInt(match[2] ?? '', 10)
  const patch = Number.parseInt(match[3] ?? '', 10)
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = match[4]?.trim() || null
  const raw = `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`
  return { major, minor, patch, prerelease, raw }
}

/**
 * Parse semver output from `agy --version` (e.g. `1.6.7`, `v1.6.7`, or `agy 1.6.7-rc.1`).
 * Returns `null` for empty, error, or unparseable output.
 */
export function parseAntigravityVersion(output: string): ParsedSemver | null {
  if (typeof output !== 'string' || !output.trim()) return null
  const cleaned = stripAnsiSequences(output)
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const line of lines) {
    const pure = line.match(PURE_SEMVER_RE)
    if (pure) return buildParsedSemver(pure)
    const prefixed = line.match(PREFIXED_SEMVER_RE)
    if (prefixed) return buildParsedSemver(prefixed)
  }
  return null
}

function comparePrerelease(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  const aParts = a.split('.')
  const bParts = b.split('.')
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const aPart = aParts[i]
    const bPart = bParts[i]
    if (aPart === undefined) return -1
    if (bPart === undefined) return 1
    if (aPart === bPart) continue
    const aNum = /^\d+$/.test(aPart)
    const bNum = /^\d+$/.test(bPart)
    if (aNum && bNum) {
      const diff = Number(aPart) - Number(bPart)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else {
      return aPart < bPart ? -1 : 1
    }
  }
  return 0
}

/** Compare two parsed semver versions (`-1`, `0`, or `1`). */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return comparePrerelease(a.prerelease, b.prerelease)
}

/**
 * Evaluate a probed Antigravity CLI version against OpenGit's tested range and
 * known-broken list. Unprobed/unparseable versions degrade gracefully (`version: null`,
 * no warning, not blocked).
 */
export function evaluateAntigravityVersion(
  versionOutput: string | null | undefined,
  policy: AntigravityVersionPolicy = DEFAULT_ANTIGRAVITY_VERSION_POLICY,
): AntigravityVersionEvaluation {
  if (!versionOutput) {
    return { version: null, versionWarning: null, blockedReason: null }
  }
  const parsed = parseAntigravityVersion(versionOutput)
  if (!parsed) {
    return { version: null, versionWarning: null, blockedReason: null }
  }

  const normalizedBroken = new Set(
    policy.knownBroken
      .map((entry) => parseAntigravityVersion(entry)?.raw ?? entry.trim().replace(/^v/i, ''))
      .filter(Boolean),
  )

  const rangeLabel = `${policy.testedMin}–${policy.testedMax}`

  if (normalizedBroken.has(parsed.raw)) {
    const reason = `Antigravity CLI v${parsed.raw} is known to be incompatible with OpenGit and is blocked from launching. Install a tested version (${rangeLabel}).`
    return {
      version: parsed.raw,
      versionStatus: 'blocked',
      versionWarning: reason,
      blockedReason: reason,
    }
  }

  const minParsed = parseAntigravityVersion(policy.testedMin)
  const maxParsed = parseAntigravityVersion(policy.testedMax)
  const belowMin = minParsed ? compareSemver(parsed, minParsed) < 0 : false
  const aboveMax = maxParsed ? compareSemver(parsed, maxParsed) > 0 : false

  if (belowMin || aboveMax) {
    return {
      version: parsed.raw,
      versionStatus: 'untested',
      versionWarning: `Antigravity CLI v${parsed.raw} is outside OpenGit's tested range (${rangeLabel}). Sessions can still launch, but behavior may differ.`,
      blockedReason: null,
    }
  }

  return {
    version: parsed.raw,
    versionStatus: 'ok',
    versionWarning: null,
    blockedReason: null,
  }
}
