import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

export type GitRunner = (...args: string[]) => string

export interface BuildIdentityOptions {
  root?: string
  git?: GitRunner
}

export const RELEASE_TAG_PATTERN = 'v[0-9]*.[0-9]*.[0-9]*'

/**
 * Matches untracked `git status --porcelain` lines for temporary compiled copies of
 * `electron.vite.config.ts` written by `electron-vite` (e.g. `electron.vite.config.ts.<ts>-<hex>.mjs`).
 */
export const TEMP_CONFIG_STATUS_LINE =
  /^\?\? (?:"(?:.*[\\/])?electron\.vite\.config\.ts\.[^"]+\.(?:mjs|cjs)"|(?:.*[\\/])?electron\.vite\.config\.ts\.[^\s]+\.(?:mjs|cjs))$/

/**
 * Returns true when a single `git status --porcelain` line refers only to an untracked
 * temporary compiled `electron.vite.config.ts` artifact.
 */
export function isTempConfigStatusLine(line: string): boolean {
  return TEMP_CONFIG_STATUS_LINE.test(line)
}

/**
 * Checks whether the working tree has uncommitted changes, ignoring untracked
 * `electron-vite` temp config artifacts and optionally `apps/desktop/package.json`
 * (which release CI modifies for version/maintainer metadata before building).
 */
export function isWorktreeDirty(
  runGit: GitRunner,
  options: { excludeDesktopPackageJson?: boolean } = {},
): boolean {
  const statusOutput = options.excludeDesktopPackageJson
    ? runGit('status', '--porcelain', '--', '.', ':!apps/desktop/package.json')
    : runGit('status', '--porcelain')

  const lines = statusOutput
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !isTempConfigStatusLine(line))

  return lines.length > 0
}

/**
 * What the app shows next to its version when the build is not a tagged release: the short
 * commit it was built from, with `-dirty` appended when the working tree had changes. Empty
 * on a clean release tag — a release build shows the plain version — and when git is not around.
 */
export function buildIdentity(options: BuildIdentityOptions = {}): string {
  try {
    const root = options.root ?? resolve(import.meta.dirname, '../../..')
    const runGit: GitRunner =
      options.git ??
      ((...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trimEnd())

    const sha = runGit('rev-parse', '--short', 'HEAD').trim()
    if (!sha) return ''

    let isReleaseTag = false
    try {
      runGit('describe', '--tags', '--exact-match', '--match', RELEASE_TAG_PATTERN)
      isReleaseTag = true
    } catch {
      // not a release-tagged commit
    }

    const dirty = isWorktreeDirty(runGit, { excludeDesktopPackageJson: isReleaseTag })
    if (isReleaseTag) return dirty ? `${sha}-dirty` : ''
    return dirty ? `${sha}-dirty` : sha
  } catch {
    return ''
  }
}
