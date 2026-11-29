/**
 * What a coding agent is doing, as it tells the app itself while it works. An
 * agent that can runs a command of the app's at the moments of its session
 * (its "hooks"), and that command leaves a note which the app reads and shows.
 * An agent that cannot is known only by its shell: running until that exits.
 */

/** How sure the app is of what an agent is doing, from what it last told. */
export type AgentActivity = 'starting' | 'working' | 'waiting' | 'done' | 'failed' | 'ended'

export interface AgentStatus {
  activity: AgentActivity
  /** What it is doing, what it waits for, or how it ended: a tool and what it is used on, a message, an error. */
  detail: string
  /** When it told: epoch milliseconds. */
  at: number
}

/**
 * The agents that can be made to tell what they are doing by how they are started, each by what it takes:
 * Claude Code settings with hooks, pi an extension, OpenCode a plugin in a private server of its own.
 */
export type AgentHooks = 'claude' | 'pi' | 'opencode'

/** `text` as one word for a POSIX shell, whatever it contains. */
const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * How `agent` is started to take the settings written for it, at `settings`: the variables set for it alone, and the
 * arguments that come straight after its command, before its own options. Both quoted for a POSIX shell.
 */
export function agentStatusArgs(hooks: AgentHooks | undefined, settings: string): { env: string[]; args: string[] } {
  switch (hooks) {
    case undefined:
      return { env: [], args: [] }
    // pi: one more extension, beside the ones it finds itself.
    case 'pi':
      return { env: [], args: ['-e', quote(settings)] }
    // OpenCode: its plugin beside the user's, in a server of its own that runs where the terminal does.
    case 'opencode':
      return { env: [`OPENCODE_CONFIG_CONTENT=${quote(JSON.stringify({ plugins: [settings] }))}`], args: ['--standalone'] }
    // Claude Code: more settings beside whatever it reads of the user's; its hooks merge with theirs.
    case 'claude':
      return { env: [], args: ['--settings', quote(settings)] }
  }
}

/** The first line of `text`, cut to a length a row can hold. */
const brief = (text: unknown, max = 100): string => (typeof text === 'string' ? text.trim().split('\n')[0].slice(0, max) : '')

/** The name of the file a path names. */
const fileName = (value: unknown): string => (typeof value === 'string' ? (value.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? '') : '')

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})

/** Other agents' tools by the names Claude Code gives the like: Gemini CLI's, and GitHub Copilot's. */
const TOOL_NAMES: Record<string, string> = {
  write_file: 'Write',
  replace: 'Edit',
  read_file: 'Read',
  run_shell_command: 'Bash',
  bash: 'Bash',
  edit: 'Edit',
  create: 'Write',
  view: 'Read',
}

/**
 * What a call of a tool is, in a few words: "Edit app.ts", "Bash: pnpm test",
 * or the tool's own name where it says no more.
 */
export function toolUse(call: { tool_name?: unknown; tool_input?: unknown }): string {
  const named = typeof call.tool_name === 'string' ? call.tool_name : ''
  const tool = TOOL_NAMES[named] ?? named
  const input = record(call.tool_input)
  const file = fileName(input.file_path ?? input.path)
  switch (tool) {
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return file ? `Edit ${file}` : 'Edit a file'
    case 'Write':
      return file ? `Write ${file}` : 'Write a file'
    case 'Read':
      return file ? `Read ${file}` : 'Read a file'
    case 'Bash':
    case 'PowerShell': {
      const what = brief(input.description, 60) || brief(input.command, 60)
      return what ? `Bash: ${what}` : 'Bash'
    }
    default:
      return tool.replace(/^mcp__/, '') || 'a tool'
  }
}

/**
 * What a note says the agent is doing, or null where it says nothing new.
 *
 * The notes are Claude Code's, in the shape its hooks reference documents: `hook_event_name`, and the fields of
 * that event. What it tells at each moment:
 * - `SessionStart`: that it is starting; after a `/clear`, that it is done with what went before.
 * - `UserPromptSubmit`: that it is on a task.
 * - `PreToolUse`: the tool it is about to use, and on what.
 * - `PermissionRequest`, and `Notification` of a permission or a question: that it waits for the user.
 * - `Stop`: that it finished its turn, with the last thing it said; unless background work goes on.
 * - `StopFailure`: that the turn failed, and why. `SessionEnd`: that the session ended.
 *
 * Gemini CLI tells in the same shape, at moments of its own names: `BeforeAgent` for a task, `BeforeTool`, a
 * `Notification` of `ToolPermission`, and `AfterAgent` with what it answered. GitHub Copilot tells under Claude Code's
 * names, with `ErrorOccurred` for a failure.
 *
 * Cursor's command line tells the like at its own moments: `sessionStart`, `beforeSubmitPrompt`, `postToolUse`,
 * `stop` (with how the turn ended) and `sessionEnd`. It has none for waiting on the user's approval.
 */
export function statusFromHook(note: unknown, at: number): AgentStatus | null {
  if (!note || typeof note !== 'object') return null
  const hook = record(note)
  switch (hook.hook_event_name) {
    case 'SessionStart':
      if (hook.source === 'compact') return null
      if (hook.source === 'clear') return { activity: 'done', detail: 'Cleared; waiting for a task', at }
      return { activity: 'starting', detail: 'Starting', at }
    case 'UserPromptSubmit':
    case 'BeforeAgent': {
      const prompt = brief(hook.prompt, 80)
      return { activity: 'working', detail: prompt ? `On: ${prompt}` : 'On a task', at }
    }
    case 'PreToolUse':
    case 'BeforeTool':
      return { activity: 'working', detail: toolUse(hook), at }
    case 'PermissionRequest':
      return { activity: 'waiting', detail: `Needs your permission: ${toolUse(hook)}`, at }
    case 'Notification':
      switch (hook.notification_type) {
        case 'permission_prompt':
        case 'ToolPermission':
          return { activity: 'waiting', detail: 'Needs your permission', at }
        case 'idle_prompt':
          return { activity: 'waiting', detail: 'Waiting for you', at }
        case 'agent_needs_input':
        case 'elicitation_dialog':
          return { activity: 'waiting', detail: brief(hook.message) || 'Needs your input', at }
        case 'agent_completed':
          return { activity: 'done', detail: brief(hook.message) || 'Done', at }
        default:
          return null
      }
    case 'Stop': {
      const tasks = Array.isArray(hook.background_tasks) ? hook.background_tasks.length : 0
      if (tasks > 0) return { activity: 'working', detail: `Waiting on ${tasks} background ${tasks === 1 ? 'task' : 'tasks'}`, at }
      return { activity: 'done', detail: brief(hook.last_assistant_message, 120) || 'Finished', at }
    }
    case 'AfterAgent':
      return { activity: 'done', detail: brief(hook.prompt_response, 120) || 'Finished', at }
    case 'ErrorOccurred': {
      const error = hook.error
      const why = typeof error === 'string' ? error : brief(record(error).message)
      return { activity: 'failed', detail: why || 'The turn failed', at }
    }
    case 'StopFailure': {
      const why = [hook.error, hook.error_details].filter((part) => typeof part === 'string' && part).join(': ')
      return { activity: 'failed', detail: why || 'The turn failed', at }
    }
    case 'SessionEnd':
      return { activity: 'ended', detail: typeof hook.reason === 'string' ? `Session ended (${hook.reason})` : 'Session ended', at }
    // Cursor's command line, in the shape its hooks reference documents: its moments are named in camel case.
    case 'sessionStart':
      return { activity: 'starting', detail: 'Starting', at }
    case 'beforeSubmitPrompt': {
      const prompt = brief(hook.prompt, 80)
      return { activity: 'working', detail: prompt ? `On: ${prompt}` : 'On a task', at }
    }
    case 'postToolUse':
      return { activity: 'working', detail: toolUse(hook), at }
    case 'stop':
      if (hook.status === 'error') return { activity: 'failed', detail: 'The turn failed', at }
      return { activity: 'done', detail: hook.status === 'aborted' ? 'Stopped' : 'Done', at }
    case 'sessionEnd': {
      if (hook.final_status === 'error' && typeof hook.error_message === 'string') return { activity: 'failed', detail: brief(hook.error_message), at }
      return { activity: 'ended', detail: typeof hook.reason === 'string' ? `Session ended (${hook.reason})` : 'Session ended', at }
    }
    default:
      // After a tool, before a compaction, a subagent's end: nothing changes for the one watching.
      return null
  }
}

/** The moments of a Claude Code session whose notes say what is going on. */
export const CLAUDE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'] as const

/**
 * Settings for Claude Code, in the shape of its settings files, that make it
 * note each of those moments: given to it with `--settings`, beside whatever
 * settings of the user's it reads, its hooks merging with theirs. The note is
 * made by running `command` with `args`, told on its input what the moment was.
 */
export function claudeHookSettings(note: { command: string; args: string[] }): string {
  const hook = { type: 'command', command: note.command, args: note.args }
  return JSON.stringify({ hooks: Object.fromEntries(CLAUDE_HOOK_EVENTS.map((event) => [event, [{ hooks: [hook] }]])) })
}

/** What the Agents view calls an agent's activity in a few words, with what it last told. */
export function agentStatusText(status: AgentStatus): string {
  switch (status.activity) {
    case 'starting':
      return 'Starting'
    case 'working':
    case 'waiting':
      return status.detail
    case 'done':
      return 'Done'
    case 'failed':
      return status.detail ? `Failed: ${status.detail}` : 'Failed'
    case 'ended':
      return 'Ended'
  }
}
