/**
 * Coding agents that can be started in the built-in terminal on a task.
 * Both processes use this: the main process to tell which are installed,
 * the interface to write the command that starts one.
 */
import type { AgentHooks } from './agentStatus'
export interface AgentDef {
  id: string
  name: string
  /** The executable, which is also how the command starts. */
  command: string
  /** Options that come between the command and the task. */
  options?: readonly string[]
  /** The agent can tell what it is doing as it works, by hooks of this kind; see `agentStatus`. */
  hooks?: AgentHooks
}

// Each line is how the agent's own command line takes a starting task, checked
// against `--help` where the agent was at hand to run it. `hooks` is where the agent's own hooks reference
// says it can be told to run a command at the moments of its session.
export const AGENTS: readonly AgentDef[] = [
  { id: 'claude', name: 'Claude Code', command: 'claude', hooks: 'claude' },
  { id: 'cursor', name: 'Cursor', command: 'cursor-agent' },
  { id: 'codex', name: 'Codex', command: 'codex' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini' },
  // pi's command line: `pi [options] [messages...]`, interactive unless `--print`.
  { id: 'pi', name: 'pi', command: 'pi', hooks: 'pi' },
  // The positional argument of the OpenCode CLI is a folder; the task goes in --prompt.
  { id: 'opencode', name: 'OpenCode', command: 'opencode', options: ['--prompt'], hooks: 'opencode' },
  { id: 'copilot', name: 'GitHub Copilot', command: 'copilot' },
  { id: 'aider', name: 'Aider', command: 'aider', options: ['--message'] },
]

/** The id under which the user types a command of their own. */
export const CUSTOM_AGENT = 'custom'

/** `text` as one word for a POSIX shell, whatever it contains. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * The command line, as typed in a shell, that starts `agent` on `task`; `extra` are more options, straight after the
 * command: before its own, which may be the one that takes the task.
 */
export function agentCommand(agent: AgentDef, task: string, extra: readonly string[] = []): string {
  return [agent.command, ...extra, ...(agent.options ?? []), shellQuote(task)].join(' ')
}

/**
 * A custom command with `{task}` standing for the task in quotes. Without the
 * placeholder the task follows the command, as it does for the known agents.
 */
export function customAgentCommand(command: string, task: string): string {
  const quoted = shellQuote(task)
  return command.includes('{task}') ? command.replaceAll('{task}', quoted) : `${command} ${quoted}`
}

/** A short name for the task, usable as a branch and as part of a folder name. */
export function taskSlug(task: string): string {
  const slug = task
    // Decomposed, a letter with an accent is the letter and a mark; the mark goes.
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    // Letters and digits only, with runs of anything else as single hyphens.
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 40)
    .replace(/-$/, '')
  return slug || 'task'
}
