import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ConfigEntry, ConfigScope } from '../types'
import { runGit, type Repo, type RunResult } from './repo'
import { GitError } from './repo'

/** Effective value of a config key; null when unset. */
export async function getConfig(repo: Repo, key: string): Promise<string | null> {
  const args = ['config', '--null', '--get', key]
  const result = await repo.run(args, { allowFailure: true })
  // An unset key is exit 1 without a message; an invalid key gets the same code, but git says so.
  if (result.exitCode === 1 && result.stderr.trim() === '') return null
  if (result.exitCode !== 0) throw failure(repo, args, result)
  return result.stdout.replace(/\0$/, '')
}

/** Set a config key, or unset it when `value` is null. */
export async function setConfig(repo: Repo, key: string, value: string | null, options: { scope?: ConfigScope } = {}): Promise<void> {
  await repo.mutate(async () => {
    const scope = options.scope ? [`--${options.scope}`] : []
    if (value === null) {
      // Exit 5 is git's "no such key", which is not an error when unsetting.
      const args = ['config', ...scope, '--unset-all', key]
      const result = await repo.run(args, { allowFailure: true })
      if (result.exitCode !== 0 && result.exitCode !== 5) throw failure(repo, args, result)
      return
    }
    // --replace-all leaves the key with exactly one value, even when it had several.
    await repo.run(['config', ...scope, '--replace-all', key, value])
  })
}

/** Config entries visible to this repository, optionally limited to one scope. */
export async function listConfig(repo: Repo, options: { scope?: ConfigScope } = {}): Promise<ConfigEntry[]> {
  // Everything in one listing and filtered here: `git config --list --<scope>` fails
  // when the file of that scope does not exist yet, as on a fresh machine.
  const entries = parseEntries((await repo.run(['config', '--list', '--show-origin', '--show-scope', '--null'])).stdout)

  // Older git prints no scope together with the origin; infer it from the file then.
  let known: string[] = []
  if (entries.some((entry) => entry.scope === undefined && entry.origin.startsWith('file:'))) {
    known = (await repo.lines(['rev-parse', '--path-format=absolute', '--git-path', 'config', '--git-path', 'config.worktree'])).map(normalizePath)
  }
  const list = entries.map(({ key, value, origin, scope }) => {
    // git prints a path inside the repository relative to the working tree.
    const file = origin.startsWith('file:') ? path.resolve(repo.rootDir, origin.slice('file:'.length)) : undefined
    return { key, value, file, scope: scope ?? scopeOfFile(file, repo, known) }
  })
  return options.scope === undefined ? list : list.filter((entry) => entry.scope === options.scope)
}

/** Create a repository in `dir` (which must exist). */
export async function init(dir: string, options: { bare?: boolean; initialBranch?: string } = {}): Promise<void> {
  // git would create `dir` and any missing parents itself; a mistyped path must not.
  if (!(await fs.stat(dir).catch(() => null))?.isDirectory()) throw new Error(`Cannot create a repository in ${dir}: not a directory`)
  await runGit([
    'init',
    '-q',
    ...(options.initialBranch === undefined ? [] : ['-b', options.initialBranch]),
    ...(options.bare ? ['--bare'] : []),
    dir,
  ])
}

/** One `<scope>\0<origin>\0<key>\n<value>` record; older git prints no scope. */
function parseEntries(out: string): { key: string; value: string; origin: string; scope: ConfigScope | undefined }[] {
  const tokens = splitNul(out)
  const entries: { key: string; value: string; origin: string; scope: ConfigScope | undefined }[] = []
  for (let i = 0; i < tokens.length; ) {
    // An origin always contains a colon (`file:`, `command line:`); a scope never does.
    const scope = tokens[i]?.includes(':') === false ? tokens[i++] : undefined
    const origin = tokens[i++] ?? ''
    const [key = '', ...value] = (tokens[i++] ?? '').split('\n')
    // git reports `command` for its `-c` options; that is no config file.
    entries.push({ key, value: value.join('\n'), origin, scope: SCOPES.find((known) => known === scope) })
  }
  return entries
}

const SCOPES: readonly ConfigScope[] = ['local', 'global', 'system', 'worktree']

/** Where an origin file lives when git did not say: the repository, the worktree, the system, or else the user. */
function scopeOfFile(file: string | undefined, repo: Repo, known: string[]): ConfigEntry['scope'] {
  if (file === undefined) return 'unknown'
  const absolute = normalizePath(path.resolve(repo.rootDir, file))
  if (absolute === known[0]) return 'local'
  if (absolute === known[1]) return 'worktree'
  return /^(?:[a-z]:)?\/?(?:etc|usr\/local\/etc)\//i.test(absolute) ? 'system' : 'global'
}

/** An absolute path with forward slashes, whichever platform wrote it. */
const normalizePath = (file: string): string => path.resolve(file).split(path.sep).join('/')

function failure(repo: Repo, args: string[], result: RunResult): GitError {
  return new GitError((result.stderr || result.stdout).trim(), args, result.exitCode, result.stdout, result.stderr, repo.rootDir)
}

/** Split NUL-terminated output; no output is an empty list. */
function splitNul(out: string): string[] {
  return out ? (out.endsWith('\0') ? out.slice(0, -1) : out).split('\0') : []
}
