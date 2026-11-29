/**
 * Agent sessions: a coding agent in a worktree of its
 * own, on a branch of its own, so that it cannot touch the work at hand. The
 * session runs in this tab's terminal panel, in the worktree's folder; the
 * Agents view lists the worktrees and what each agent is doing.
 */
import type { StoreApi } from 'zustand'
import { Settings } from 'lucide-react'
import { AGENTS, CUSTOM_AGENT, agentCommand, customAgentCommand } from '@shared/agents'
import { agentStatusArgs, type AgentHooks } from '@shared/agentStatus'
import type { AgentInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import type { RepoState } from '@renderer/state/repoStore'
import { toast } from '@renderer/state/uiStore'
import { useUi } from '@renderer/state/uiStore'
import { baseName, dirName } from '@renderer/util/format'
import { joinPath } from '@renderer/util/paths'
import { prompt } from '@renderer/ui/prompt'
import { confirm } from '@renderer/ui/confirm'
import { refNameError, refNameTaken } from '@renderer/util/refs'
import { addTerminal } from './terminal'

export interface Session {
  /** What the agent is asked to do; empty when it is left to the user to tell it in the terminal. */
  task: string
  /** A known agent's id, or `CUSTOM_AGENT`. */
  agent: string
  /** The command for a custom agent; `{task}` stands for the task. */
  command: string
  /** Commands run one after another before the agent, e.g. `pnpm install`; one per line. */
  setup: string
}

/** The first word of a custom command, which is what to call the agent on its tab. */
const agentName = (session: Session): string => {
  if (session.agent !== CUSTOM_AGENT) return AGENTS.find((agent) => agent.id === session.agent)?.name ?? session.agent
  return session.command.trim().split(/\s+/)[0].replace(/^.*[/\\]/, '') || 'agent'
}

/**
 * What to type in the shell: the setup commands in turn, then the agent, given
 * the task unless there is none. `settings` are what an agent that can tell what
 * it is doing was given to make it; they go wherever that agent takes them.
 */
export function sessionCommand(session: Session, settings?: string): string {
  const task = session.task.trim()
  const agent = AGENTS.find((item) => item.id === session.agent)
  const status = settings ? agentStatusArgs(agent?.hooks, settings) : { env: [], args: [] }
  // Without a task the agent is started alone, and waits for one in the terminal.
  const start = task
    ? agent
      ? [...status.env, agentCommand(agent, task, status.args)].join(' ')
      : customAgentCommand(session.command.trim(), task)
    : [...status.env, agent?.command ?? session.command.trim().replace(/\s*\{task\}/, ''), ...status.args].filter(Boolean).join(' ')
  const setup = session.setup
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  // Each setup command must succeed for the next, and the agent, to run.
  return [...setup, start].filter(Boolean).join(' && ')
}

/** Run `command` in a terminal once its shell is up: a shell prints a prompt before it reads anything. */
function runWhenReady(id: string, command: string): void {
  let timer = 0
  let done = false
  const finish = () => {
    if (done) return
    done = true
    window.clearTimeout(timer)
    stop()
    // The prompt has been printed, but the line editor may be a moment behind it.
    window.setTimeout(() => api.terminal.write(id, `${command}\r`), 150)
  }
  const stop = window.opengit.on('terminal:data', ({ id: from }) => {
    if (from === id) finish()
  })
  // A shell that prints nothing still reads what is typed.
  timer = window.setTimeout(finish, 3000)
}

/** A branch name nobody uses yet: `main-1`, `main-2`… */
export function nextBranchName(taken: readonly string[], base: string): string {
  const names = new Set(taken)
  const stem = base || 'agent'
  for (let attempt = 1; ; attempt++) {
    if (!names.has(`${stem}-${attempt}`)) return `${stem}-${attempt}`
  }
}

/** The main checkout's folder: the worktrees of every session go beside it, whichever checkout this tab shows. */
const mainCheckout = (state: RepoState): string => state.worktrees.find((worktree) => worktree.isMain)?.path ?? state.path

/** Where a session's worktree goes: `<repo>.worktrees/<branch>`, beside the repository. */
export function worktreeFolder(mainPath: string, branch: string): string {
  return joinPath(joinPath(dirName(mainPath), `${baseName(mainPath)}.worktrees`), branch.replace(/[\\/]+/g, '-'))
}

/** The setup commands of the repository, as Preferences keeps them. */
export const setupCommandsFor = (repoPath: string): string => useApp.getState().settings.agents.setupCommands[repoPath] ?? ''

/** The agent the Start button starts: the one chosen last, if it is still installed; else the first installed. */
export function defaultAgent(agents: readonly AgentInfo[]): AgentInfo | undefined {
  const chosen = useApp.getState().settings.agents.defaultAgent
  return agents.find((agent) => agent.id === chosen && agent.available) ?? agents.find((agent) => agent.available)
}

/** The agents asked about their plugin since the app started: a no is not asked again until it restarts. */
const askedForPlugin = new Set<string>()

/**
 * An agent that cannot be told how to report by how it is started reports only through its plugin: offer to install
 * it, once, when it is not there. Whatever the answer, the session starts.
 */
async function offerPlugin(agentId: string): Promise<void> {
  if (askedForPlugin.has(agentId) || AGENTS.find((agent) => agent.id === agentId)?.hooks) return
  const plugin = (await api.app.agentPlugins().catch(() => [])).find((item) => item.id === agentId)
  if (!plugin || !plugin.supported || plugin.installed || plugin.note) return
  askedForPlugin.add(agentId)
  const install = await confirm({
    title: `Install the ${plugin.name} plugin?`,
    description: `Without it, opengit can only say that ${plugin.name} is running, not what it is doing or whether it waits for you. The plugin adds a hook to ${plugin.file}; outside opengit it does nothing. You can remove it from Agent plugins at any time.`,
    confirmLabel: 'Install and start',
    cancelLabel: 'Start without it',
  })
  if (!install) return
  try {
    await api.app.installAgentPlugin(agentId)
    toast('success', `${plugin.name} plugin installed`, agentId === 'codex' ? 'Codex asks you to trust new hooks once: run /hooks in Codex.' : undefined)
  } catch (cause) {
    toast('error', `The ${plugin.name} plugin could not be installed`, errorMessage(cause))
  }
}

/** Start the session's agent in this tab's terminal panel, in `cwd`. */
async function run(store: StoreApi<RepoState>, session: Session, cwd: string): Promise<void> {
  if (session.agent !== CUSTOM_AGENT) await offerPlugin(session.agent)
  // Always a shell of its own, even when the panel has one open already.
  const hooks: AgentHooks | undefined = AGENTS.find((item) => item.id === session.agent)?.hooks
  await addTerminal(store, { name: agentName(session), task: session.task.trim(), hooks }, cwd === store.getState().path ? undefined : cwd)
  const terminal = store.getState().terminals.at(-1)
  // Told what it is doing by the agent where it can: its settings are part of what starts it.
  if (terminal) runWhenReady(terminal.id, sessionCommand(session, terminal.agent?.live?.settings))
}

/** A new worktree on a new branch, then the session in it. */
async function launch(store: StoreApi<RepoState>, session: Session, branch: string, base: string): Promise<void> {
  const state = store.getState()
  const folder = worktreeFolder(mainCheckout(state), branch)
  let path: string
  try {
    path = (await api.git.addWorktree(state.path, { path: folder, newBranch: branch, ...(base ? { sha: base } : {}) })).path
  } catch (cause) {
    toast('error', 'The worktree could not be created', errorMessage(cause))
    return
  }
  await store.getState().refresh('refs')
  await run(store, session, path)
}

/** Start the default agent in a new worktree off the branch checked out, without asking anything. */
export async function quickAgentSession(store: StoreApi<RepoState>): Promise<void> {
  const state = store.getState()
  const agent = defaultAgent(await api.app.listAgents().catch(() => []))
  if (!agent) {
    toast('info', 'No coding agent is installed', 'Install one, such as Claude Code or OpenCode, or start a session with a command of your own.')
    return
  }
  const local = state.branches.filter((branch) => branch.isLocal)
  const current = local.find((branch) => branch.isCurrent)?.name ?? ''
  const branch = nextBranchName(local.map((item) => item.name), current)
  await launch(store, { task: '', agent: agent.id, command: '', setup: setupCommandsFor(state.path) }, branch, current)
}

/** Start `agent` in a checkout that exists, as the menu of a worktree's card does. */
export async function startAgentIn(store: StoreApi<RepoState>, cwd: string, agent: string): Promise<void> {
  await run(store, { task: '', agent, command: '', setup: '' }, cwd)
}

/** Ask for the branch, its base and the agent; then start it. */
export async function startAgentSession(store: StoreApi<RepoState>, options: { agent?: string } = {}): Promise<void> {
  const state = store.getState()
  const repoPath = state.path
  const agents = await api.app.listAgents().catch(() => [])
  const local = state.branches.filter((branch) => branch.isLocal)
  const localNames = local.map((branch) => branch.name)
  const current = local.find((branch) => branch.isCurrent)?.name ?? ''
  const chosen = options.agent ?? defaultAgent(agents)?.id ?? CUSTOM_AGENT
  await prompt({
    title: 'Start an Agent Session',
    width: 'md',
    fields: [
      {
        name: 'branch',
        type: 'text',
        label: 'Branch name',
        mono: true,
        autoFocus: true,
        selectOnFocus: true,
        value: nextBranchName(localNames, current),
        validate: (value) => refNameError(value.trim()) ?? refNameTaken(value.trim(), localNames),
      },
      {
        name: 'base',
        type: 'select',
        label: 'Base branch',
        value: current,
        options: local.map((branch) => ({ value: branch.name, label: branch.name })),
      },
      {
        name: 'agent',
        type: 'select',
        label: 'Coding agent',
        value: chosen,
        options: [
          ...agents.map((agent) => ({
            value: agent.id,
            label: agent.available ? agent.name : `${agent.name} (not installed)`,
            disabled: !agent.available,
          })),
          { value: CUSTOM_AGENT, label: 'Another command…' },
        ],
      },
      {
        name: 'command',
        type: 'text',
        label: 'Command',
        mono: true,
        placeholder: 'my-agent --fast',
        shown: (values) => values.agent === CUSTOM_AGENT,
      },
    ],
    after: (
      <button
        type="button"
        className="og-link og-dialog__link"
        data-testid="configure-setup-commands"
        onClick={() => {
          useUi.getState().closeDialog(null)
          useApp.getState().showPreferences('agents')
        }}
      >
        <Settings className="og-btn__icon" aria-hidden />
        Configure setup commands
      </button>
    ),
    submitLabel: 'Start an Agent Session',
    validate: (values) => (values.agent === CUSTOM_AGENT && !String(values.command).trim() ? 'Enter the command that starts the agent.' : undefined),
    onSubmit: async (values) => {
      const agent = String(values.agent)
      // The Start button starts this one next time.
      if (agent !== CUSTOM_AGENT) void useApp.getState().updateSettings({ agents: { defaultAgent: agent } })
      await launch(store, { task: '', agent, command: String(values.command), setup: setupCommandsFor(repoPath) }, String(values.branch).trim(), String(values.base))
    },
  })
}
