import { randomUUID } from 'node:crypto'
import { chmodSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { spawn as spawnPty, type IPty } from 'node-pty'
import type { TerminalApi, TerminalHandle } from '../shared/api'
import { closeAgentStatus, openAgentStatus } from './agentStatus'
import type { CliAgentTerminalHooks } from './cliAgents'
import { recordActivityError } from './activity'
import { clipboardFilePaths } from './clipboardFiles'
import { currentCredentialEnv } from './gitCredentials'
import { stageSessionFiles } from './sessionFiles'
import { broadcast } from './rpc'
import { logger } from './log'

const log = logger('terminal')

/**
 * The shells of the built-in terminal panel. Each one is a pseudo-terminal
 * holding the user's login shell in a folder. What the shell prints is sent on
 * to the interface, which draws it; what is typed there is written to the shell.
 */

interface Session {
  pty: IPty
  /** Output not sent yet. It goes out in batches, so a flood is not one message per byte. */
  pending: string[]
  timer: NodeJS.Timeout | null
}

const sessions = new Map<string, Session>()
const FLUSH_MS = 8

/**
 * Build the environment for a new terminal PTY, merging active in-app git
 * credentials and agent-status hooks over `base`. Keys whose value is
 * `undefined` are omitted because `node-pty` stringifies them as `"undefined"`.
 */
export function buildTerminalEnv(
  base: NodeJS.ProcessEnv = process.env,
  credentials: Record<string, string | undefined> = currentCredentialEnv(),
  statusEnv?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...base, ...credentials, ...statusEnv })) {
    if (value !== undefined) env[key] = value
  }
  return env
}

/** The shell a new terminal runs: the user's own, started as a login shell so that it sets up PATH as a terminal window would. */
function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: [] }
  const darwin = process.platform === 'darwin'
  return { file: process.env.SHELL || (darwin ? '/bin/zsh' : '/bin/bash'), args: ['-l'] }
}

/**
 * node-pty starts a shell through a helper program of its own, which the
 * package ships on macOS without the execute bit. Installing opengit sets it;
 * this covers a checkout whose install step did not run. Where the app cannot
 * be written to, the failure is reported when the shell is started.
 */
function ensureHelperExecutable(): void {
  if (process.platform !== 'darwin') return
  const installed = path.join(path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json')), 'prebuilds', `${process.platform}-${process.arch}`)
  // In a packaged app the helper sits next to the archive, unpacked.
  const helper = installed.replace('app.asar', 'app.asar.unpacked') + '/spawn-helper'
  let mode: number
  try {
    mode = statSync(installed + '/spawn-helper').mode
  } catch {
    return
  }
  if (mode & 0o111) return
  chmodSync(helper, mode | 0o111)
}

function flush(id: string, session: Session): void {
  if (session.timer) clearTimeout(session.timer)
  session.timer = null
  if (session.pending.length === 0) return
  const data = session.pending.join('')
  session.pending = []
  broadcast('terminal:data', { id, data })
}

function queue(id: string, session: Session, data: string): void {
  session.pending.push(data)
  session.timer ??= setTimeout(() => flush(id, session), FLUSH_MS)
}

export interface CreateTerminalApiOptions {
  cliAgents?: CliAgentTerminalHooks
}

/** The terminal API, and a way to end every shell, e.g. when the app quits. */
export function createTerminalApi(options: CreateTerminalApiOptions = {}): { api: TerminalApi; shutdown: () => void } {
  const cliAgents = options.cliAgents
  const end = (id: string, force = false): void => {
    const session = sessions.get(id)
    if (!session) return
    sessions.delete(id)
    flush(id, session)
    // Taken off the list first, the shell's exit is not reported: so what is kept for it goes here.
    closeAgentStatus(id)
    cliAgents?.handleTerminalClosed(id)
    const pid = session.pty.pid
    log.debug('terminal closed', { id, pid })
    if (process.platform !== 'win32' && pid > 0) {
      try {
        process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
      } catch {
        // Process group already gone.
      }
    }
    try {
      session.pty.kill()
    } catch (error) {
      // Already gone.
      log.debug('terminal was already gone', { id, error })
    }
  }

  return {
    api: {
      async open(cwd, size, agent): Promise<TerminalHandle> {
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(`Cannot open a terminal: "${cwd}" is not a folder.`)
        }
        ensureHelperExecutable()
        const { file, args } = defaultShell()
        const id = randomUUID()
        // Every shell can tell what an agent in it is doing, by an agent plugin's hook; an agent started for a
        // session that can tell also gets the settings that make it, for the command that starts it. Not made,
        // for want of a folder to keep it in: the shell runs without, an agent in it known only by its shell.
        const status = await openAgentStatus(id, agent?.hooks).catch((error: unknown) => {
          log.warn('agent status could not be set up; the shell runs without it', { id, error })
          recordActivityError({ scope: 'repository', repoPath: cwd, label: 'Terminal: Agent status', error })
          return undefined
        })
        const agentStatus = status?.settings ? { settings: status.settings } : undefined
        let pty: IPty
        try {
          pty = spawnPty(file, args, {
            name: 'xterm-256color',
            cols: size?.cols,
            rows: size?.rows,
            cwd,
            env: buildTerminalEnv(process.env, currentCredentialEnv(), status?.env),
          })
        } catch (cause) {
          log.error('terminal could not start its shell', { id, file, args, cwd, error: cause })
          throw new Error(`The terminal could not start ${file}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
        }
        log.info('terminal opened', { id, pid: pty.pid, shell: file, args, cwd, cols: size?.cols, rows: size?.rows, agent: agent ? { hooks: agent.hooks, harnessId: agent.harnessId } : undefined })
        const session: Session = { pty, pending: [], timer: null }
        sessions.set(id, session)
        const terminalContext = {
          cwd,
          repoPath: agent?.repoPath ?? cwd,
          worktreePath: agent?.worktreePath ?? null,
          branch: agent?.branch ?? null,
        }
        let cliAgentId: string | undefined
        if (agent?.harnessId || agent?.hooks) {
          const created = cliAgents?.createFromTerminal(id, {
            ...terminalContext,
            harnessId: agent.harnessId ?? 'custom',
            task: agent.task ?? null,
            sessionName: agent.sessionName ?? null,
            harnessSessionId: agent.harnessSessionId ?? null,
            initialStatus: agent.initialStatus,
          })
          cliAgentId = created?.id
        } else {
          cliAgents?.registerTerminalContext(id, terminalContext)
        }
        pty.onData((data) => queue(id, session, data))
        pty.onExit(({ exitCode, signal }) => {
          if (!sessions.has(id)) return
          log.info('terminal shell exited', { id, exitCode, signal })
          sessions.delete(id)
          flush(id, session)
          closeAgentStatus(id)
          cliAgents?.handleTerminalClosed(id, exitCode ?? null)
          broadcast('terminal:exit', { id, exitCode })
        })
        return {
          id,
          pid: pty.pid,
          shell: path.basename(file),
          agentStatus,
          ...(cliAgentId ? { cliAgentId } : {}),
        }
      },

      write: (id, data) => sessions.get(id)?.pty.write(data),

      resize: (id, cols, rows) => {
        // A shell that has already exited cannot be resized; the view will hear of its exit.
        try {
          sessions.get(id)?.pty.resize(Math.max(1, Math.trunc(cols)), Math.max(1, Math.trunc(rows)))
        } catch {
          // Nothing to resize.
        }
      },

      close: (id) => end(id),

      clipboardFiles: (images) => clipboardFilePaths(images),

      stageSessionFiles: (input) => stageSessionFiles(input),
    },
    shutdown: () => {
      for (const id of [...sessions.keys()]) end(id, true)
    },
  }
}
