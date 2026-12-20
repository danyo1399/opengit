import type { CommitOptions, Identity, Sha, SmartAmendInfo } from '../types'
import type { Repo } from './repo'
import { GitError } from './repo'

/** Commit the staged changes and return the new sha. */
export async function commit(repo: Repo, options: CommitOptions): Promise<Sha> {
  return repo.mutate(async () => {
    const args = ['commit', '-q', '-F', '-']
    if (options.amend) args.push('--amend')
    if (options.allowEmpty) args.push('--allow-empty')
    if (options.signoff) args.push('--signoff')
    if (options.noVerify) args.push('--no-verify')
    if (options.author) args.push(`--author=${options.author.name} <${options.author.email}>`)
    if (options.date !== undefined) args.push('--date', typeof options.date === 'string' ? options.date : options.date.toISOString())
    try {
      await repo.run(args, { input: options.message })
    } catch (error) {
      throw withoutIdentityTutorial(error)
    }
    return repo.text(['rev-parse', '--verify', 'HEAD'])
  })
}

/**
 * Without `user.name` / `user.email` git prints a "Please tell me who you are"
 * tutorial for terminal users. The app can only report the problem, so say that.
 */
function withoutIdentityTutorial(error: unknown): unknown {
  if (error instanceof GitError && /Please tell me who you are|auto-detection is disabled|empty ident/.test(error.stderr)) {
    return new GitError(
      'Git has no identity configured: set user.name and user.email before committing.',
      error.args,
      error.exitCode,
      error.stdout,
      error.stderr,
      error.cwd,
    )
  }
  return error
}

/** Effective `user.name` / `user.email`; null when git has no identity configured. */
export async function getIdentity(repo: Repo): Promise<Identity | null> {
  const [name, email] = await Promise.all(
    ['user.name', 'user.email'].map(async (key) => {
      const result = await repo.run(['config', '--null', '--get', key], { allowFailure: true })
      return result.exitCode === 0 ? result.stdout.replace(/\0$/, '') : ''
    }),
  )
  return name && email ? { name, email } : null
}

/**
 * Determine whether HEAD is eligible for smart-amend defaulting:
 * 1. HEAD exists and has exactly one parent (not unborn, root, or merge).
 * 2. HEAD's author matches the repository's effective Git identity.
 * 3. HEAD is not contained in any remote-tracking branch (`git branch -r --contains HEAD` is empty).
 */
export async function checkSmartAmend(repo: Repo): Promise<SmartAmendInfo> {
  const logResult = await repo.run(['log', '-1', '--format=%H%x00%P%x00%an%x00%ae%x00%B', 'HEAD'], { allowFailure: true })
  if (logResult.exitCode !== 0 || !logResult.stdout) {
    return { eligible: false, headSha: null }
  }

  const out = logResult.stdout
  const s1 = out.indexOf('\0')
  const s2 = s1 >= 0 ? out.indexOf('\0', s1 + 1) : -1
  const s3 = s2 >= 0 ? out.indexOf('\0', s2 + 1) : -1
  const s4 = s3 >= 0 ? out.indexOf('\0', s3 + 1) : -1
  if (s1 < 0 || s2 < 0 || s3 < 0 || s4 < 0) {
    return { eligible: false, headSha: null }
  }

  const headSha = out.slice(0, s1).trim()
  if (!headSha) return { eligible: false, headSha: null }

  const parentsRaw = out.slice(s1 + 1, s2).trim()
  const parents = parentsRaw ? parentsRaw.split(' ').filter(Boolean) : []
  if (parents.length !== 1) return { eligible: false, headSha }

  const authorName = out.slice(s2 + 1, s3).trim()
  const authorEmail = out.slice(s3 + 1, s4).trim()
  const headMessage = out.slice(s4 + 1).trim()

  const identity = await getIdentity(repo)
  if (!identity) return { eligible: false, headSha }

  const sameAuthor =
    authorName === identity.name.trim() && authorEmail.toLowerCase() === identity.email.trim().toLowerCase()
  if (!sameAuthor) return { eligible: false, headSha }

  const remoteContains = await repo.run(['branch', '--no-color', '-r', '--contains', headSha], { allowFailure: true })
  if (remoteContains.exitCode !== 0 || remoteContains.stdout.trim() !== '') {
    return { eligible: false, headSha }
  }

  return { eligible: true, headSha, headMessage }
}
