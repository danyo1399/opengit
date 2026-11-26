import type { CommitOptions, Identity, Sha } from '../types'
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
