/**
 * What a coding agent is doing, as it tells the app itself while it works. An
 * agent that can runs a command of the app's at the moments of its session
 * (its "hooks"), and that command leaves a note which the app reads and shows.
 * An agent that cannot is known only by its shell: running until that exits.
 */

/** How sure the app is of what an agent is doing, from what it last told. */
export type AgentActivity = 'ready' | 'working' | 'waiting' | 'done' | 'failed' | 'ended'

/**
 * Managed launch readiness, kept separate from the harness's activity enum.
 * `unverified` means a bounded wait elapsed without positive readiness evidence;
 * it is not an idle/ready state and must never authorize a prompt write.
 */
export type CliAgentStartupState = 'starting' | 'booting' | 'ready' | 'unverified'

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

import { buildOpenCodeConfigObject } from './opencodeConfig'

/** `text` as one word for a POSIX shell, whatever it contains. */
const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

export interface AgentStatusArgsOptions {
  model?: string
  /** Optional reasoning/thinking variant applied via OpenCode `agents.build.model` in `OPENCODE_CONFIG_CONTENT`. */
  reasoningEffort?: string
  /** Optional session-scoped instruction file path appended via `OPENCODE_CONFIG_CONTENT.instructions`. */
  instructionsFile?: string
  /** Optional session-scoped skills directory loaded via `OPENCODE_CONFIG_CONTENT.skills.paths`. */
  skillsDir?: string
}

/**
 * How `agent` is started to take the settings written for it, at `settings`: the variables set for it alone, and the
 * arguments that come straight after its command, before its own options. Both quoted for a POSIX shell.
 */
export function agentStatusArgs(
  hooks: AgentHooks | undefined,
  settings: string,
  options?: AgentStatusArgsOptions,
): { env: string[]; args: string[] } {
  switch (hooks) {
    case undefined:
      return { env: [], args: [] }
    // pi: one more extension, beside the ones it finds itself.
    case 'pi':
      return { env: [], args: ['-e', quote(settings)] }
    // OpenCode: its plugin beside the user's, in a server of its own that runs where the terminal does.
    case 'opencode': {
      const config = buildOpenCodeConfigObject({
        plugins: [settings],
        model: options?.model,
        reasoningEffort: options?.reasoningEffort,
        instructionsFile: options?.instructionsFile,
        skillsDir: options?.skillsDir,
      }) ?? { plugins: [settings] }
      return { env: [`OPENCODE_CONFIG_CONTENT=${quote(JSON.stringify(config))}`], args: ['--standalone'] }
    }
    // Claude Code: more settings beside whatever it reads of the user's; its hooks merge with theirs.
    case 'claude':
      return { env: [], args: ['--settings', quote(settings)] }
  }
}

import { ANTIGRAVITY_NATIVE_TOOL_ALIASES, type CanonicalAntigravityNativeToolName } from './antigravityTools'

/** The first line of `text`, cut to a length a row can hold. */
const brief = (text: unknown, max = 100): string => (typeof text === 'string' ? text.trim().split('\n')[0].slice(0, max) : '')

/** The name of the file a path names. */
const fileName = (value: unknown): string => (typeof value === 'string' ? (value.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? '') : '')

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})

const STATUS_LABEL_BY_CANONICAL_TOOL: Partial<Record<CanonicalAntigravityNativeToolName, string>> = {
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  bash: 'Bash',
}

/** Other agents' tools by the names Claude Code gives the like: Antigravity CLI's, and GitHub Copilot's. */
const TOOL_NAMES: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(ANTIGRAVITY_NATIVE_TOOL_ALIASES).flatMap(([rawName, canonical]) => {
      const label = STATUS_LABEL_BY_CANONICAL_TOOL[canonical]
      return label ? [[rawName, label]] : []
    }),
  ),
  bash: 'Bash',
  powershell: 'PowerShell',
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
  const file = fileName(input.file_path ?? input.path ?? input.TargetFile ?? input.AbsolutePath ?? input.Path)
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
      const what = brief(input.description ?? input.toolSummary, 60) || brief(input.command ?? input.CommandLine, 60)
      return what ? `${tool}: ${what}` : tool
    }
    default:
      return tool.replace(/^mcp__/, '') || 'a tool'
  }
}

/** Resolve an Antigravity CLI hook payload's event name, falling back to payload shape for older builds. */
export function antigravityHookEvent(hook: Record<string, unknown>): string {
  return typeof hook.hookEventName === 'string'
    ? hook.hookEventName
    : 'terminationReason' in hook || 'fullyIdle' in hook
      ? 'Stop'
      : hook.toolCall && typeof hook.toolCall === 'object'
        ? 'error' in hook
          ? 'PostToolUse'
          : 'PreToolUse'
        : typeof hook.invocationNum === 'number'
          ? 'PreInvocation'
          : typeof hook.conversationId === 'string'
            ? 'SessionStart'
            : ''
}

/**
 * Antigravity CLI's hooks pass camelCase JSON on stdin: `hookEventName` (with payload-shape fallback for earlier
 * builds), `lastUserInput`, `toolCall` (`name` and `args`), `terminationReason`, `error`, and `fullyIdle`.
 */
function statusFromAntigravityHook(hook: Record<string, unknown>, at: number): AgentStatus | null {
  switch (antigravityHookEvent(hook)) {
    case 'SessionStart':
      return { activity: 'ready', detail: 'Waiting for a task', at }
    case 'PreInvocation': {
      const prompt = brief(hook.lastUserInput, 80)
      return { activity: 'working', detail: prompt ? `On: ${prompt}` : 'On a task', at }
    }
    case 'PreToolUse': {
      const call = record(hook.toolCall)
      const name = typeof call.name === 'string' ? call.name : ''
      const args = record(call.args)
      if (name === 'ask_question') {
        const first = Array.isArray(args.questions) ? record(args.questions[0]).question : undefined
        return { activity: 'waiting', detail: brief(first) || 'Needs your input', at }
      }
      if (name === 'ask_permission') {
        return { activity: 'waiting', detail: brief(args.Reason) || 'Needs your permission', at }
      }
      return { activity: 'working', detail: toolUse({ tool_name: name, tool_input: args }), at }
    }
    case 'Stop': {
      const error = brief(hook.error)
      if (error || hook.terminationReason === 'error') return { activity: 'failed', detail: error || 'The turn failed', at }
      if (hook.fullyIdle === false) return { activity: 'working', detail: 'Waiting on background tasks', at }
      return { activity: 'done', detail: 'Finished', at }
    }
    default:
      return null
  }
}

/**
 * What a note says the agent is doing, or null where it says nothing new.
 *
 * The notes are Claude Code's, in the shape its hooks reference documents: `hook_event_name`, and the fields of
 * that event. What it tells at each moment:
 * - `SessionStart`: that it is ready, at its prompt, for a task: it runs once the session is up, before anything is asked of it.
 * - `UserPromptSubmit`: that it is on a task.
 * - `PreToolUse`: the tool it is about to use, and on what.
 * - `PermissionRequest`, and `Notification` of a permission or a question: that it waits for the user.
 * - `Stop`: that it finished its turn, with the last thing it said; unless background work goes on. The `Notification`
 *   of an idle prompt that follows a minute later says only that it is still finished, so the agent stays done.
 * - `StopFailure`: that the turn failed, and why. `SessionEnd`: that the session ended.
 *
 * Antigravity CLI tells in camelCase JSON (`SessionStart`, `PreInvocation`, `PreToolUse`, `Stop`). GitHub Copilot
 * tells under Claude Code's names, with `ErrorOccurred` for a failure.
 *
 * Cursor's command line tells the like at its own moments: `sessionStart`, `beforeSubmitPrompt`, `postToolUse`,
 * `stop` (with how the turn ended) and `sessionEnd`. It has none for waiting on the user's approval.
 */
export function statusFromHook(note: unknown, at: number): AgentStatus | null {
  if (!note || typeof note !== 'object') return null
  const hook = record(note)
  if (typeof hook.hook_event_name !== 'string') return statusFromAntigravityHook(hook, at)
  switch (hook.hook_event_name) {
    case 'SessionStart':
      if (hook.source === 'compact') return null
      if (hook.source === 'clear') return { activity: 'ready', detail: 'Cleared; waiting for a task', at }
      return { activity: 'ready', detail: 'Waiting for a task', at }
    case 'UserPromptSubmit': {
      const prompt = brief(hook.prompt, 80)
      return { activity: 'working', detail: prompt ? `On: ${prompt}` : 'On a task', at }
    }
    case 'PreToolUse':
      return { activity: 'working', detail: toolUse(hook), at }
    case 'PermissionRequest':
      return { activity: 'waiting', detail: `Needs your permission: ${toolUse(hook)}`, at }
    case 'Notification':
      switch (hook.notification_type) {
        case 'permission_prompt':
          return { activity: 'waiting', detail: 'Needs your permission', at }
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
      return { activity: 'ready', detail: 'Waiting for a task', at }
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
export const CLAUDE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd'] as const

/** POSIX shell guard used by per-session Claude `--settings` hooks to skip emission when owned by another harness. */
export const CLAUDE_HOOK_GUARD_SCRIPT =
  'if [ -z "$OPENGIT_AGENT_HARNESS" ] || [ "$OPENGIT_AGENT_HARNESS" = "claude" ]; then "$@" 2>/dev/null; fi; exit 0'

/**
 * Settings for Claude Code, in the shape of its settings files, that make it
 * note each of those moments: given to it with `--settings`, beside whatever
 * settings of the user's it reads, its hooks merging with theirs. The note is
 * made by running `command` with `args` through a POSIX harness-marker guard,
 * preserving direct argv passing for path safety and exiting 0 cleanly.
 */
export function claudeHookSettings(note: { command: string; args: string[] }): string {
  const hook = {
    type: 'command',
    command: '/bin/sh',
    args: ['-c', CLAUDE_HOOK_GUARD_SCRIPT, '_', note.command, ...note.args],
  }
  return JSON.stringify({ hooks: Object.fromEntries(CLAUDE_HOOK_EVENTS.map((event) => [event, [{ hooks: [hook] }]])) })
}

/** Initial status for a resumed agent session before hooks report new activity: idle at its prompt, not busy. */
export function resumedAgentStatus(at = Date.now()): AgentStatus {
  return { activity: 'ready', detail: 'Waiting for a task', at }
}

/** What the Agents view calls an agent's activity in a few words, with what it last told. */
export function agentStatusText(status: AgentStatus): string {
  switch (status.activity) {
    case 'ready':
      return 'Ready'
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

/**
 * The agent's own session or conversation id from a hook note, where the agent reports one:
 * `session_id` (Claude Code, Codex, pi, OpenCode), `sessionId` (GitHub Copilot),
 * `conversationId` (Antigravity CLI), or `conversation_id` (Cursor).
 */
export function sessionIdFromHook(note: unknown): string | undefined {
  if (!note || typeof note !== 'object') return undefined
  const hook = record(note)
  for (const field of [hook.session_id, hook.sessionId, hook.conversationId, hook.conversation_id]) {
    if (typeof field === 'string' && field.trim()) return field.trim()
  }
  return undefined
}

/**
 * The user's prompt from a hook note when the agent submits a prompt (`UserPromptSubmit` for Claude Code,
 * Codex, GitHub Copilot, pi, and OpenCode; `beforeSubmitPrompt` for Cursor; `PreInvocation` for Antigravity CLI).
 */
export function promptFromHook(note: unknown): string | undefined {
  if (!note || typeof note !== 'object') return undefined
  const hook = record(note)
  if (typeof hook.hook_event_name === 'string') {
    if (hook.hook_event_name === 'UserPromptSubmit' || hook.hook_event_name === 'beforeSubmitPrompt') {
      return typeof hook.prompt === 'string' && hook.prompt.trim() ? hook.prompt.trim().slice(0, 2000) : undefined
    }
    return undefined
  }
  if (antigravityHookEvent(hook) === 'PreInvocation') {
    return typeof hook.lastUserInput === 'string' && hook.lastUserInput.trim() ? hook.lastUserInput.trim().slice(0, 2000) : undefined
  }
  return undefined
}
