import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { HookInfo } from '../types'
import type { Repo } from './repo'

/** The hooks git runs on the client, in the order githooks(5) lists them. */
const STANDARD_HOOKS = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'post-update',
  'post-auto-gc',
  'post-rewrite',
  'push-to-checkout',
  'sendemail-validate',
]

/** The standard client-side hooks and whether opengit runs them. */
export async function listHooks(repo: Repo): Promise<HookInfo[]> {
  const dir = await hooksDir(repo)
  const files = await fs.readdir(dir).catch<string[]>(() => [])
  const hooks: HookInfo[] = []
  for (const name of STANDARD_HOOKS) {
    const enabled = files.includes(name)
    // A hook that was switched off is kept as `<name>.disabled`.
    const file = enabled ? path.join(dir, name) : files.includes(`${name}.disabled`) ? path.join(dir, `${name}.disabled`) : undefined
    if (file === undefined) continue
    hooks.push({ name, enabled, exists: true, path: file, content: readUtf8(await fs.readFile(file).catch(() => Buffer.alloc(0))) })
  }
  return hooks
}

/**
 * Enable or disable a hook. A disabled hook is renamed to `<name>.disabled`
 * so that git itself skips it, in every client.
 */
export async function setHookEnabled(repo: Repo, name: string, enabled: boolean): Promise<void> {
  await repo.mutate(async () => {
    const active = hookFile(await hooksDir(repo), name)
    const disabled = `${active}.disabled`
    if (enabled) {
      if (await repo.exists(disabled)) await fs.rename(disabled, active)
      // git only runs a hook that is executable.
      if (await repo.exists(active)) await fs.chmod(active, 0o755)
    } else if (await repo.exists(active)) {
      await fs.rename(active, disabled)
    }
  })
}

/** Write a hook's script and make it executable. */
export async function saveHook(repo: Repo, name: string, content: string): Promise<void> {
  await repo.mutate(async () => {
    const active = hookFile(await hooksDir(repo), name)
    // Editing the script of a disabled hook must not switch it on.
    const file = !(await repo.exists(active)) && (await repo.exists(`${active}.disabled`)) ? `${active}.disabled` : active
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content, { mode: 0o755 })
    await fs.chmod(file, 0o755)
  })
}

/** git's own answer to "where are the hooks": it honours `core.hooksPath` and linked worktrees. */
const hooksDir = (repo: Repo): Promise<string> =>
  repo.text(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])

function hookFile(dir: string, name: string): string {
  // The name becomes a file name, so it must not reach outside the hooks directory.
  if (name === '' || name === '.' || name === '..' || name !== path.basename(name)) {
    throw new Error(`Invalid hook name: ${name}`)
  }
  return path.join(dir, name)
}

/** A hook script is text; anything that is not valid UTF-8 is shown as empty. */
function readUtf8(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return ''
  }
}
