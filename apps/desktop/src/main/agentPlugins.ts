/**
 * Agent plugins: a hook added to a coding agent's own
 * settings that makes it tell opengit what it is doing, whoever started it, as
 * long as it runs in one of opengit's terminals. Each of those terminals carries
 * where its note goes and the script that writes it (`agentStatus`); outside
 * opengit the hook finds neither and does nothing.
 *
 * Claude Code takes hooks in its settings file; Codex in its hooks file, in the
 * same shape; Cursor's command line in its own hooks file, in a shape of its own.
 * Antigravity CLI reads global hooks from `~/.gemini/config/hooks.json`, grouped under named hook objects.
 * GitHub Copilot's command line reads every hooks file in its hooks folder, so its plugin is a file of opengit's own there.
 * pi has no hooks: its plugin is an extension, a module of its own in pi's extensions folder.
 * OpenCode runs its plugins in one background service for all its sessions, which cannot tell in whose terminal a
 * session is: only the sessions opengit starts, with a server of their own, can tell, so no plugin is offered.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findAgentById } from '../shared/agents'
import { CLAUDE_HOOK_EVENTS } from '../shared/agentStatus'
import { PI_EXTENSION_FILE, PI_EXTENSION_MARK, PI_STATUS_EXTENSION } from '../shared/piStatusExtension'
import type { AgentPluginInfo } from '../shared/types'
import { listAgents } from './tooling'

const SAFE_HARNESS_ID = /^[a-z0-9_-]+$/

function assertValidHarnessId(harnessId: string): string {
  if (!findAgentById(harnessId) || !SAFE_HARNESS_ID.test(harnessId)) {
    throw new Error(`Invalid harness id for agent plugin hook: ${JSON.stringify(harnessId)}`)
  }
  return harnessId
}

/**
 * What a hook for `harnessId` runs: the note script of the terminal it runs in,
 * when running in an opengit terminal whose `OPENGIT_AGENT_HARNESS` is either
 * unset (plain/custom terminal) or matches `harnessId`; else nothing.
 */
// Never failing and never saying anything: Copilot denies a tool whose hook fails.
export function pluginCommandFor(harnessId: string): string {
  const safeHarness = assertValidHarnessId(harnessId)
  return `[ -n "$OPENGIT_AGENT_HOOK" ] && [ -n "$OPENGIT_AGENT_NOTE" ] && { [ -z "$OPENGIT_AGENT_HARNESS" ] || [ "$OPENGIT_AGENT_HARNESS" = "${safeHarness}" ]; } && "$OPENGIT_AGENT_HOOK" "$OPENGIT_AGENT_NOTE" 2>/dev/null; exit 0`
}

/** Antigravity hooks must answer with a JSON object on stdout (and `PreToolUse` requires a `decision`). */
export const antigravityHookCommand = (reply: string): string =>
  `[ -n "$OPENGIT_AGENT_HOOK" ] && [ -n "$OPENGIT_AGENT_NOTE" ] && { [ -z "$OPENGIT_AGENT_HARNESS" ] || [ "$OPENGIT_AGENT_HARNESS" = "antigravity" ]; } && "$OPENGIT_AGENT_HOOK" "$OPENGIT_AGENT_NOTE" 2>/dev/null; printf '%s\\n' '${reply}'; exit 0`
/** How a hook of opengit's is known again, to say it is there and to take it away. */
const MARK = 'OPENGIT_AGENT_HOOK'
let tempSeq = 0

/**
 * How an agent's hooks file holds a hook: Claude Code's and Codex's as `{ hooks: [{ type, command }] }` under each
 * moment; Cursor's as `{ command }`, in a file that says its version; Antigravity CLI's as named hook groups at the
 * top level of `hooks.json` (flat handler arrays for session/invocation/stop events, `{ matcher, hooks }` for tools).
 */
export type HookShape = 'claude' | 'cursor' | 'antigravity'

interface PluginAgent {
  id: string
  name: string
  shape?: HookShape
  /** The file the hooks go in. */
  file?: () => string
  events?: readonly string[]
  /** The plugin is a file of its own, `file`, with this in it, rather than hooks in a settings file. */
  source?: string
  /** What in a file of its own says it is opengit's. */
  mark?: string
  /** Why there is no plugin for it. */
  unsupported?: string
}

const home = (variable: string, fallback: string): string => process.env[variable] || path.join(os.homedir(), fallback)

const PLUGIN_AGENTS: readonly PluginAgent[] = [
  { id: 'claude', name: 'Claude Code', file: () => path.join(home('CLAUDE_CONFIG_DIR', '.claude'), 'settings.json'), events: CLAUDE_HOOK_EVENTS },
  // The moments Codex's hooks reference lists that say what it is doing.
  { id: 'codex', name: 'Codex', file: () => path.join(home('CODEX_HOME', '.codex'), 'hooks.json'), events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] },
  // Only the moments whose hooks decide nothing: one that answers whether a tool may run would have to say yes or no
  // for the user, and Cursor waits for no answer from these. It has no moment for waiting on the user's approval.
  {
    id: 'cursor',
    name: 'Cursor',
    shape: 'cursor',
    file: () => path.join(os.homedir(), '.cursor', 'hooks.json'),
    events: ['sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'stop', 'sessionEnd'],
  },
  // Antigravity CLI reads global hooks from ~/.gemini/config/hooks.json (hooks in its settings.json are not loaded).
  {
    id: 'antigravity',
    name: 'Antigravity CLI',
    shape: 'antigravity',
    file: () => path.join(os.homedir(), '.gemini', 'config', 'hooks.json'),
    events: ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'],
  },
  // Copilot's moments by their Claude Code names, under which it tells them in Claude Code's shape.
  { id: 'copilot', name: 'GitHub Copilot', file: () => path.join(home('COPILOT_HOME', '.copilot'), 'hooks', 'opengit.json'), source: copilotHooks(), mark: MARK },
  // pi finds its extensions in its own folder, which PI_CODING_AGENT_DIR moves.
  { id: 'pi', name: 'pi', file: () => path.join(home('PI_CODING_AGENT_DIR', path.join('.pi', 'agent')), 'extensions', PI_EXTENSION_FILE), source: PI_STATUS_EXTENSION, mark: PI_EXTENSION_MARK },
  {
    id: 'opencode',
    name: 'OpenCode',
    // Sessions opengit starts carry their plugin themselves (`agentStatusArgs`): nothing to install.
    unsupported: 'Not needed: sessions started from opengit run OpenCode with a server of their own that tells opengit what it is doing. An OpenCode started by hand uses its shared background service, which cannot.',
  },
]

/** Copilot's hooks file of opengit's: a version, and the hook at each moment, as a command for its shell. */
function copilotHooks(): string {
  const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'ErrorOccurred', 'SessionEnd']
  const hook = { type: 'command', bash: pluginCommandFor('copilot'), timeoutSec: 10 }
  return `${JSON.stringify({ version: 1, hooks: Object.fromEntries(events.map((event) => [event, [hook]])) }, null, 2)}\n`
}

type HookEntry = { matcher?: string; command?: string; hooks?: { type?: string; command?: string }[] }
type HookSettings = Record<string, unknown> & { hooks?: Record<string, HookEntry[]> }

const marked = (command: unknown): boolean => typeof command === 'string' && command.includes(MARK)
const ours = (entry: HookEntry): boolean => marked(entry.command) || (entry.hooks ?? []).some((hook) => marked(hook.command))

/** The agent's settings file as it is: empty when there is none yet. One that is not JSON is not touched. */
async function readSettings(file: string): Promise<HookSettings> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return {}
  }
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as HookSettings
  } catch {
    // Said below.
  }
  throw new Error(`${file} is not a JSON object, so opengit leaves it alone.`)
}

async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  // Written aside and moved into place, so that the agent never reads half a file.
  const temporary = `${file}.opengit-${process.pid}-${++tempSeq}`
  try {
    await fs.writeFile(temporary, content)
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function writeSettings(file: string, settings: HookSettings): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`)
}

const antigravityGroupHasOurs = (group: unknown): boolean =>
  Boolean(
    group &&
      typeof group === 'object' &&
      !Array.isArray(group) &&
      Object.values(group as Record<string, unknown>).some(
        (entries) => Array.isArray(entries) && entries.some((entry) => entry && typeof entry === 'object' && ours(entry as HookEntry)),
      ),
  )

/** The settings without any hook of opengit's, and without what that leaves empty. */
export function withoutPlugin(settings: HookSettings, shape: HookShape = 'claude'): HookSettings {
  if (shape === 'antigravity') {
    const kept: HookSettings = {}
    for (const [name, group] of Object.entries(settings)) {
      if (!antigravityGroupHasOurs(group)) kept[name] = group
    }
    return kept
  }
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings
  const hooks: Record<string, HookEntry[]> = {}
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const kept = Array.isArray(entries) ? entries.filter((entry) => !ours(entry)) : entries
    if (!Array.isArray(kept) || kept.length > 0) hooks[event] = kept
  }
  const { hooks: _gone, ...rest } = settings
  return Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest
}

/** The settings with opengit's hook at each of `events`, beside the user's own hooks there, held as `shape` holds them. */
export function withPlugin(
  settings: HookSettings,
  events: readonly string[],
  shape: HookShape = 'claude',
  harnessId: string = shape === 'cursor' ? 'cursor' : shape === 'antigravity' ? 'antigravity' : 'claude',
): HookSettings {
  const clean = withoutPlugin(settings, shape)
  if (shape === 'antigravity') {
    const group: Record<string, unknown> = {}
    for (const event of events) {
      if (event === 'PreToolUse' || event === 'PostToolUse') {
        // `PreToolUse` requires a `decision`; `allow` delegates to the next hook or default policy without bypassing review.
        const command = antigravityHookCommand(event === 'PreToolUse' ? '{"decision":"allow"}' : '{}')
        group[event] = [{ matcher: '*', hooks: [{ type: 'command', command }] }]
      } else {
        group[event] = [{ type: 'command', command: antigravityHookCommand('{}') }]
      }
    }
    return { ...clean, opengit: group }
  }
  const hooks = { ...(clean.hooks ?? {}) }
  const command = pluginCommandFor(harnessId)
  const entry: HookEntry = shape === 'cursor' ? { command } : { hooks: [{ type: 'command', command }] }
  for (const event of events) hooks[event] = [...(hooks[event] ?? []), entry]
  // Cursor reads a hooks file only where it says which version it is.
  return shape === 'cursor' ? { version: 1, ...clean, hooks } : { ...clean, hooks }
}

const installedIn = (settings: HookSettings, shape: HookShape = 'claude'): boolean =>
  shape === 'antigravity'
    ? Object.values(settings).some(antigravityGroupHasOurs)
    : Object.values(settings.hooks ?? {}).some((entries) => Array.isArray(entries) && entries.some(ours))

const find = (id: string): PluginAgent => {
  const agent = PLUGIN_AGENTS.find((item) => item.id === id)
  if (!agent) throw new Error(`There is no plugin for ${id}.`)
  if (agent.unsupported || !agent.file || (!agent.events && !agent.source)) throw new Error(agent.unsupported ?? `There is no plugin for ${agent.name}.`)
  return agent
}

export async function agentPlugins(): Promise<AgentPluginInfo[]> {
  const available = new Map((await listAgents()).map((agent) => [agent.id, agent.available]))
  return Promise.all(
    PLUGIN_AGENTS.map(async (agent): Promise<AgentPluginInfo> => {
      const base = { id: agent.id, name: agent.name, agentInstalled: available.get(agent.id) ?? false }
      if (agent.unsupported || !agent.file) return { ...base, supported: false, installed: false, file: '', note: agent.unsupported ?? '' }
      const file = agent.file()
      try {
        const installed = agent.source ? await ownFileInstalled(file, agent.mark!) : installedIn(await readSettings(file), agent.shape)
        return { ...base, supported: true, installed, file, note: '' }
      } catch (cause) {
        return { ...base, supported: true, installed: false, file, note: cause instanceof Error ? cause.message : String(cause) }
      }
    }),
  )
}

/** A plugin that is a file of its own is installed when the file is there and is opengit's. */
async function ownFileInstalled(file: string, mark: string): Promise<boolean> {
  const text = await fs.readFile(file, 'utf8').catch(() => '')
  return text.includes(mark)
}

export async function installAgentPlugin(id: string): Promise<void> {
  const agent = find(id)
  const file = agent.file!()
  if (agent.source) {
    await writeFileAtomic(file, agent.source)
    return
  }
  await writeSettings(file, withPlugin(await readSettings(file), agent.events!, agent.shape, agent.id))
}

export async function uninstallAgentPlugin(id: string): Promise<void> {
  const agent = find(id)
  const file = agent.file!()
  if (agent.source) {
    // Only a file of opengit's is taken away, never one the user put there under the same name.
    if (await ownFileInstalled(file, agent.mark!)) await fs.rm(file, { force: true })
    return
  }
  const settings = await readSettings(file)
  if (installedIn(settings, agent.shape)) await writeSettings(file, withoutPlugin(settings, agent.shape))
}
