/**
 * Pure helpers for Git prerequisite status, version parsing, and platform
 * installation guidance. Safe to import from main, preload, and renderer.
 */
import type { GitStatus, ParsedGitVersion, Platform } from './types'

export const MIN_GIT_VERSION = '2.31.0'
export const MIN_GIT_VERSION_PARSED: ParsedGitVersion = { major: 2, minor: 31, patch: 0 }
export const GIT_DOWNLOAD_URL = 'https://git-scm.com/downloads'

/**
 * Extract `major.minor.patch` from `git --version` output, including vendor-suffixed
 * strings like `git version 2.47.1.windows.1` or `git version 2.39.5 (Apple Git-154)`.
 * Returns null if the output does not look like a valid Git version line.
 */
export function parseGitVersion(output: string): ParsedGitVersion | null {
  const match = /\bgit\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] !== undefined ? Number(match[3]) : 0
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null
  return { major, minor, patch }
}

/** Compare two parsed Git versions; returns negative, zero, or positive. */
export function compareGitVersion(a: ParsedGitVersion, b: ParsedGitVersion): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

/** True when `version` meets opengit's minimum supported Git version (`2.31.0`). */
export function isSupportedGitVersion(version: ParsedGitVersion): boolean {
  return compareGitVersion(version, MIN_GIT_VERSION_PARSED) >= 0
}

/** Format a parsed version as `major.minor.patch`. */
export function formatParsedGitVersion(version: ParsedGitVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`
}

export interface GitInstallGuidance {
  downloadUrl: string
  command: string
  hint: string
}

/** Platform-specific installation guidance for missing or outdated Git. */
export function gitInstallGuidance(platform: Platform): GitInstallGuidance {
  if (platform === 'win32') {
    return {
      downloadUrl: GIT_DOWNLOAD_URL,
      command: 'winget install Git.Git',
      hint: 'Install Git for Windows, then click Re-check.',
    }
  }
  if (platform === 'darwin') {
    return {
      downloadUrl: GIT_DOWNLOAD_URL,
      command: 'xcode-select --install',
      hint: 'Install Xcode Command Line Tools (or Homebrew Git via brew install git), then click Re-check.',
    }
  }
  return {
    downloadUrl: GIT_DOWNLOAD_URL,
    command: 'sudo apt install git',
    hint: 'Install Git with your distribution package manager (e.g. apt, dnf, or pacman), then click Re-check.',
  }
}

export interface GitStatusDescription {
  headline: string
  detail: string
  tone: 'ok' | 'warning' | 'error'
}

/** Human-readable summary of a `GitStatus` for banners, toasts, and Preferences. */
export function describeGitStatus(status: GitStatus): GitStatusDescription {
  switch (status.status) {
    case 'ok':
      return {
        headline: 'Git is ready',
        detail: status.path ? `Using ${status.version} at ${status.path}.` : status.version,
        tone: 'ok',
      }
    case 'missing':
      return {
        headline: 'Git is not installed',
        detail: status.detail || 'opengit requires Git to open, clone, and create repositories.',
        tone: 'error',
      }
    case 'invalid-custom-path':
      return {
        headline: 'Configured Git executable is invalid',
        detail:
          status.detail ||
          (status.configuredPath
            ? `"${status.configuredPath}" could not be used as a Git executable.`
            : 'The configured Git executable could not be used.'),
        tone: 'error',
      }
    case 'unsupported-version': {
      const found = status.parsedVersion ? formatParsedGitVersion(status.parsedVersion) : status.version || 'unknown'
      return {
        headline: `Git ${found} is unsupported`,
        detail: status.detail || `opengit requires Git ${status.minVersion} or newer. Upgrade Git and click Re-check.`,
        tone: 'warning',
      }
    }
    case 'error':
      return {
        headline: 'Could not run Git',
        detail: status.detail || (status.path ? `Running "${status.path} --version" failed.` : 'Checking Git failed.'),
        tone: 'error',
      }
  }
}
