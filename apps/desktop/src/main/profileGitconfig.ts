/**
 * A profile's git identity, for one running opengit alone. Two copies of the
 * app may run at once in different profiles (one for work, one at home), so
 * the identity cannot live in the global .gitconfig that both would share.
 *
 * Instead each profile with an identity gets a file of its own that git reads
 * in place of the global configuration (`GIT_CONFIG_GLOBAL`, set in this
 * process's environment, so opengit's git commands and its terminals both
 * get it). The file first includes the global configuration git would read
 * otherwise, then names the profile's identity. Precedence stays as git has
 * it: the profile's identity replaces the global one, and a repository's own
 * `user.name` and `user.email` still come after both. The user's .gitconfig
 * is never written.
 *
 * What `git config --global` writes while it runs in the profile (in one of
 * opengit's terminals, say) lands in this file, so the part below the mark is
 * kept each time the file is written again. Pure apart from the file system,
 * so that it can be checked on its own.
 */
import path from 'node:path'

/** Where this launch keeps the `GIT_CONFIG_GLOBAL` it inherited, for copies of the app it starts. Empty: there was none. */
export const ORIGINAL_GLOBAL_VAR = 'OPENGIT_ORIGINAL_GIT_CONFIG_GLOBAL'

/** The file in a profile's folder. */
export const PROFILE_GITCONFIG = 'profile.gitconfig'

const KEPT_MARK = '# Below: what "git config --global" wrote while opengit ran in this profile. Kept as it is.'

/**
 * `GIT_CONFIG_GLOBAL` as git would have it without a profile's file: what
 * the environment gave, or none for git's own places. A copy of the app started
 * by another (a switch, or a profile opened in a new window) inherits that
 * one's file, so the original travels alongside it.
 */
export function inheritedGitConfigGlobal(env: Record<string, string | undefined>): string | undefined {
  const value = ORIGINAL_GLOBAL_VAR in env ? env[ORIGINAL_GLOBAL_VAR] : env.GIT_CONFIG_GLOBAL
  return value || undefined
}

/** The files git reads as the global configuration, in the order it reads them: the one given, else XDG's then ~/.gitconfig. */
export function globalConfigFiles(inherited: string | undefined, env: Record<string, string | undefined>, home: string): string[] {
  if (inherited) return [inherited]
  const xdg = env.XDG_CONFIG_HOME ? path.join(env.XDG_CONFIG_HOME, 'git', 'config') : path.join(home, '.config', 'git', 'config')
  return [xdg, path.join(home, '.gitconfig')]
}

/** A value as git's config files quote it: on one line, its backslashes and quotes escaped. */
const quoted = (value: string): string => `"${value.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** What a profile's file held below the mark, to keep when it is written again. */
export function keptPart(existing: string): string {
  const at = existing.indexOf(`${KEPT_MARK}\n`)
  return at < 0 ? '' : existing.slice(at + KEPT_MARK.length + 1)
}

/** The profile's file: the global configuration, then its identity, then what was kept. Missing included files are passed over by git. */
export function profileGitconfig(identity: { name: string; email: string }, includes: readonly string[], kept = ''): string {
  const lines = [
    '# Written by opengit. While opengit runs in this profile, git reads this file in place of the global configuration:',
    '# that first, then the profile’s identity. A repository’s own configuration still comes after both.',
    '[include]',
    ...includes.map((file) => `\tpath = ${quoted(file)}`),
  ]
  const name = identity.name.trim()
  const email = identity.email.trim()
  if (name || email) lines.push('[user]', ...(name ? [`\tname = ${quoted(name)}`] : []), ...(email ? [`\temail = ${quoted(email)}`] : []))
  lines.push(KEPT_MARK)
  return `${lines.join('\n')}\n${kept}`
}

/**
 * The environment for another copy of the app: the global configuration as
 * this one inherited it, so that the other starts from that and not from this
 * profile's file, and no link, path, or scripted pick of this launch's to open again.
 */
export function environmentForAnotherCopy(env: Record<string, string | undefined>): Record<string, string> {
  const inherited = inheritedGitConfigGlobal(env)
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) next[key] = value
  delete next[ORIGINAL_GLOBAL_VAR]
  delete next.OPENGIT_OPEN_LINK
  delete next.OPENGIT_OPEN_PATH
  delete next.OPENGIT_PICK_PATH
  if (inherited) next.GIT_CONFIG_GLOBAL = inherited
  else delete next.GIT_CONFIG_GLOBAL
  return next
}
