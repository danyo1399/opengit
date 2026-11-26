/**
 * Git credentials for opengit's own git commands. A token signed in to in
 * Preferences is handed to git through a credential helper given in the
 * environment of each command (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n`,
 * `GIT_CONFIG_VALUE_n`), never through a config file: the user's own
 * `.gitconfig`, keychain and terminals are left as they are.
 *
 * For each host the helper list is first emptied, then the helper is added,
 * so that git asks opengit's helper alone for that host and does not store
 * the token in the user's keychain either. Other hosts keep the user's own
 * helpers. The token travels in an environment variable that the helper
 * reads, so that it is not part of the command line `ps` shows.
 */

/** A token to give git for every HTTPS address under `url`, e.g. `https://github.com`. */
export interface CredentialGrant {
  url: string
  username: string
  token: string
}

/** Names of the variables that carry the `n`th grant's username and token to its helper. */
const usernameVar = (n: number): string => `OPENGIT_GIT_USERNAME_${n}`
const tokenVar = (n: number): string => `OPENGIT_GIT_TOKEN_${n}`

/**
 * The helper for the `n`th grant, as git runs it through the shell with the
 * action as its argument: it answers `get` with the username and the token,
 * and has nothing to keep for `store` nor to drop for `erase`. What git
 * writes to it is read and left, as git expects a helper to.
 */
export function helperCommand(n: number): string {
  return `!f() { cat >/dev/null; test "$1" = get || exit 0; echo "username=$${usernameVar(n)}"; echo "password=$${tokenVar(n)}"; }; f`
}

/**
 * The environment that gives git the grants, on top of `inherited`. Config
 * that the inherited environment already gives through `GIT_CONFIG_COUNT`
 * is kept, the grants numbered after it. `undefined` removes a variable, as
 * for `setGitEnv`. Pure, so that it can be checked on its own.
 */
export function gitCredentialEnv(grants: readonly CredentialGrant[], inherited: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const given = Number(inherited.GIT_CONFIG_COUNT)
  const start = Number.isInteger(given) && given > 0 ? given : 0
  const env: Record<string, string | undefined> = {}
  let index = start
  const add = (key: string, value: string): void => {
    env[`GIT_CONFIG_KEY_${index}`] = key
    env[`GIT_CONFIG_VALUE_${index}`] = value
    index += 1
  }
  grants.forEach((grant, n) => {
    const key = `credential.${grant.url.replace(/\/+$/, '')}.helper`
    // An empty helper empties the list git has gathered so far for the address.
    add(key, '')
    add(key, helperCommand(n))
    env[usernameVar(n)] = grant.username
    env[tokenVar(n)] = grant.token
  })
  env.GIT_CONFIG_COUNT = index > 0 ? String(index) : inherited.GIT_CONFIG_COUNT
  return env
}

/** The variables last set, so that those a sign-out leaves out are removed. */
let applied = new Set<string>()

/** What was last given, so that one grant can be taken back alone. */
let given: { grants: readonly CredentialGrant[]; setEnv: (env: Record<string, string | undefined>) => void; inherited: Record<string, string | undefined> } | null = null

/**
 * Give `setEnv` (the engine's `setGitEnv`) what the grants come to, removing
 * what an earlier call set and this one does not.
 */
export function applyGitCredentials(grants: readonly CredentialGrant[], setEnv: (env: Record<string, string | undefined>) => void, inherited: Record<string, string | undefined> = process.env): void {
  const env = gitCredentialEnv(grants, inherited)
  for (const key of applied) if (!(key in env)) env[key] = inherited[key]
  applied = new Set(Object.keys(env))
  given = { grants, setEnv, inherited }
  setEnv(env)
}

/**
 * Stop giving git `token`, which the host has refused: git then asks the
 * user's own credential helpers for that host, as where no account is signed
 * in. Says whether the token was being given.
 */
export function withdrawGitCredential(token: string): boolean {
  if (!given) return false
  const grants = given.grants.filter((grant) => grant.token !== token)
  if (grants.length === given.grants.length) return false
  applyGitCredentials(grants, given.setEnv, given.inherited)
  return true
}
