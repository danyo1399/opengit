/**
 * Git credentials for opengit's own git commands and app-spawned agent
 * processes. A token signed in to in Preferences is handed to git through a
 * credential helper given in the environment (`GIT_CONFIG_COUNT`,
 * `GIT_CONFIG_KEY_n`, `GIT_CONFIG_VALUE_n`), never through a config file: the
 * user's own `.gitconfig`, keychain and external terminals are left as they
 * are.
 *
 * When applied against `process.env`, the active variables are also mirrored
 * into the main process environment (restoring prior values on sign-out or
 * withdrawal) so child processes such as the built-in terminal and agent chat
 * shell tools inherit the same grants.
 *
 * For each host the helper list is first emptied, then the helper is added,
 * so that git asks opengit's helper alone for that host and does not store
 * the token in the user's keychain either. Other hosts keep the user's own
 * helpers. The token travels in an environment variable that the helper
 * reads, so that it is not part of the command line `ps` shows.
 */

/** A token to give git for every HTTPS address under `url`, e.g. `https://github.com` or `https://dev.azure.com/acme`. */
export interface CredentialGrant {
  url: string
  username: string
  token: string
  /** `'basic'` (default) uses a credential helper; `'bearer'` sends `http.<url>.extraHeader` with `Authorization: Bearer`. */
  auth?: 'basic' | 'bearer'
  /** Emit `credential.<origin>.useHttpPath = true` when matching path-scoped URLs such as `https://dev.azure.com/{org}`. */
  useHttpPath?: boolean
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
  const pathOrigins = new Set<string>()
  for (const grant of grants) {
    try {
      const parsed = new URL(grant.url)
      if (grant.useHttpPath === true || parsed.pathname.replace(/\/+$/, '') !== '') {
        pathOrigins.add(`${parsed.protocol}//${parsed.host}`)
      }
    } catch {
      // Ignore malformed URLs; they cannot match origin-level useHttpPath.
    }
  }
  for (const origin of pathOrigins) {
    add(`credential.${origin}.useHttpPath`, 'true')
  }
  grants.forEach((grant, n) => {
    const normalized = grant.url.replace(/\/+$/, '')
    const key = `credential.${normalized}.helper`
    if ((grant.auth ?? 'basic') === 'bearer') {
      // Empty the helper list for this URL while the bearer grant is active so a revoked token fails instead of silently falling back before retryingSignIn runs.
      add(key, '')
      add(`http.${normalized}.extraHeader`, `Authorization: Bearer ${grant.token}`)
      return
    }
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

/** The currently active credential variables (defined values only), for callers that build child environments explicitly. */
let currentEnv: Record<string, string> = {}

/** Original values of keys currently mirrored into `process.env`, so later calls compute against the un-injected baseline and sign-out restores them. */
const mirroredOriginals = new Map<string, string | undefined>()

/** What was last given, so that one grant can be taken back alone. */
let given: { grants: readonly CredentialGrant[]; setEnv: (env: Record<string, string | undefined>) => void; inherited: Record<string, string | undefined> } | null = null

/** Grants registered per provider (`'github'`, `'azure'`, …) so updating one provider keeps the others' grants intact. */
const sources = new Map<string, readonly CredentialGrant[]>()

/**
 * A shallow copy of the currently active git credential environment variables.
 * Omits `undefined` entries so callers such as PTY spawners never stringify
 * unset variables, and returns `{}` when no grants are active.
 */
export function currentCredentialEnv(): Record<string, string> {
  return { ...currentEnv }
}

/**
 * Return a shallow copy of `env` with every variable currently mirrored by
 * opengit restored to the value it held before injection (or deleted if it was
 * unset). Used both as the clean baseline for recomputing `GIT_CONFIG_*` and
 * when spawning an isolated copy of the app in another profile.
 */
export function withoutCredentialEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = { ...env }
  for (const [key, original] of mirroredOriginals) {
    if (original === undefined) delete clean[key]
    else clean[key] = original
  }
  return clean
}

/**
 * Give `setEnv` (the engine's `setGitEnv`) what the grants come to, removing
 * what an earlier call set and this one does not. When `inherited` is
 * `process.env`, also mirror those updates into `process.env` so child
 * processes inherit the grants and lose them on sign-out or withdrawal.
 */
export function applyGitCredentials(grants: readonly CredentialGrant[], setEnv: (env: Record<string, string | undefined>) => void, inherited: Record<string, string | undefined> = process.env): void {
  const mirror = inherited === process.env
  const base = mirror ? withoutCredentialEnv(inherited) : inherited
  const env = gitCredentialEnv(grants, base)
  for (const key of applied) if (!(key in env)) env[key] = base[key]
  applied = new Set(Object.keys(env))
  if (grants.length === 0) {
    currentEnv = {}
  } else {
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) next[key] = value
    }
    currentEnv = next
  }
  given = { grants, setEnv, inherited }
  if (mirror) {
    for (const [key, value] of Object.entries(env)) {
      if (!mirroredOriginals.has(key)) mirroredOriginals.set(key, inherited[key])
      if (value === undefined) delete inherited[key]
      else inherited[key] = value
      if (inherited[key] === mirroredOriginals.get(key)) mirroredOriginals.delete(key)
    }
  }
  setEnv(env)
}

/**
 * Replace the credential grants for `source` and reapply the combined grants
 * of all registered providers.
 */
export function setGitCredentialSource(
  source: string,
  grants: readonly CredentialGrant[],
  setEnv: (env: Record<string, string | undefined>) => void,
  inherited: Record<string, string | undefined> = process.env,
): void {
  if (grants.length > 0) sources.set(source, [...grants])
  else sources.delete(source)
  applyGitCredentials([...sources.values()].flat(), setEnv, inherited)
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
  for (const [source, list] of sources) {
    const filtered = list.filter((grant) => grant.token !== token)
    if (filtered.length > 0) sources.set(source, filtered)
    else sources.delete(source)
  }
  applyGitCredentials(grants, given.setEnv, given.inherited)
  return true
}
