/**
 * Pre-trust newly opened or created workspaces (such as Git worktrees) for coding agents
 * that do not support a safe interactive CLI trust flag, and resolve canonical workspace paths
 * so CLI-based trust overrides match symlink-resolved paths.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { logger } from './log'

const log = logger('agent-trust')

const fileQueues = new Map<string, Promise<void>>()
let tempSeq = 0

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function enqueueWrite(file: string, task: () => Promise<void>): Promise<void> {
  const prev = fileQueues.get(file) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(task)
  const tracked = run.finally(() => {
    if (fileQueues.get(file) === tracked) fileQueues.delete(file)
  })
  fileQueues.set(file, tracked)
  return run
}

async function existingFileMode(file: string, fallback: number): Promise<number> {
  try {
    return (await fs.stat(file)).mode & 0o777
  } catch {
    return fallback
  }
}

async function writeFileAtomic(file: string, content: string, mode: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.opengit-${process.pid}-${++tempSeq}`
  try {
    await fs.writeFile(temporary, content, { mode })
    await fs.chmod(temporary, mode).catch(() => undefined)
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function updateJsonFile(
  file: string,
  mutate: (obj: Record<string, unknown>) => boolean,
  defaultMode = 0o600,
): Promise<void> {
  await enqueueWrite(file, async () => {
    let text = ''
    let missing = false
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true
      else throw error
    }

    let obj: Record<string, unknown> = {}
    if (!missing && text.trim()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        log.warn('ignoring non-JSON agent config file', { file })
        return
      }
      if (!isPlainObject(parsed)) {
        log.warn('ignoring non-object agent config file', { file })
        return
      }
      obj = parsed
    }

    if (!mutate(obj)) return

    const mode = missing ? defaultMode : await existingFileMode(file, defaultMode)
    await writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, mode)
  })
}

async function appendTrustedArray(file: string, key: string, paths: readonly string[]): Promise<void> {
  await updateJsonFile(file, (obj) => {
    const current = obj[key]
    if (current !== undefined && !Array.isArray(current)) return false
    const list: unknown[] = current ? [...current] : []
    let changed = false
    for (const p of paths) {
      if (!list.includes(p)) {
        list.push(p)
        changed = true
      }
    }
    if (!changed) return false
    obj[key] = list
    return true
  })
}

async function trustClaude(paths: readonly string[]): Promise<void> {
  const file = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(os.homedir(), '.claude.json')
  await updateJsonFile(file, (obj) => {
    if (obj.projects !== undefined && !isPlainObject(obj.projects)) return false
    const projects: Record<string, unknown> = isPlainObject(obj.projects) ? { ...obj.projects } : {}
    let changed = false
    for (const p of paths) {
      const existing = projects[p]
      if (isPlainObject(existing) && existing.hasTrustDialogAccepted === true) continue
      projects[p] = { ...(isPlainObject(existing) ? existing : {}), hasTrustDialogAccepted: true }
      changed = true
    }
    if (!changed) return false
    obj.projects = projects
    return true
  })
}

async function trustCopilot(paths: readonly string[]): Promise<void> {
  const file = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'config.json')
  await appendTrustedArray(file, 'trusted_folders', paths)
}

async function trustAntigravityFile(paths: readonly string[]): Promise<void> {
  const file = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')
  await appendTrustedArray(file, 'trustedWorkspaces', paths)
}

async function trustCodexFile(paths: readonly string[]): Promise<void> {
  const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml')
  await enqueueWrite(file, async () => {
    let text = ''
    let missing = false
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = true
      else throw error
    }

    const existingHeaders = new Set(text.split(/\r?\n/).map((line) => line.trim()))
    let next = text
    let changed = false
    for (const p of paths) {
      const header = `[projects.${JSON.stringify(p)}]`
      if (existingHeaders.has(header)) continue
      const prefix = next && !next.endsWith('\n') ? '\n\n' : next ? '\n' : ''
      next += `${prefix}${header}\ntrust_level = "trusted"\n`
      existingHeaders.add(header)
      changed = true
    }
    if (!changed) return

    const mode = missing ? 0o600 : await existingFileMode(file, 0o600)
    await writeFileAtomic(file, next, mode)
  })
}

/**
 * Resolve canonical workspace paths for `cwd` and, when needed for `agentId`,
 * pre-trust those paths in the agent's user configuration before launch.
 */
export async function trustAgentWorkspace(
  agentId: string,
  cwd: string,
  options?: { platform?: string },
): Promise<{ paths: string[] }> {
  if (!cwd.trim()) return { paths: [] }
  const fallback = path.resolve(cwd)
  const canonical = await fs.realpath(cwd).catch(() => fallback)
  const paths = canonical === cwd ? [canonical] : [canonical, cwd]
  const platform = options?.platform ?? process.platform

  try {
    switch (agentId) {
      case 'claude':
        await trustClaude(paths)
        break
      case 'copilot':
        await trustCopilot(paths)
        break
      case 'antigravity':
        if (platform === 'win32') await trustAntigravityFile(paths)
        break
      case 'codex':
        if (platform === 'win32') await trustCodexFile(paths)
        break
    }
  } catch (error) {
    log.warn('could not pre-trust agent workspace', { agentId, cwd, error })
  }

  return { paths }
}
