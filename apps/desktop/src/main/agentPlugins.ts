/**
 * Agent plugins: a hook added to a coding agent's own
 * settings that makes it tell opengit what it is doing, whoever started it, as
 * long as it runs in one of opengit's terminals. Each of those terminals carries
 * where its note goes and the script that writes it (`agentStatus`); outside
 * opengit the hook finds neither and does nothing.
 *
 * Claude Code takes hooks in its settings file; Codex in its hooks file, in the
 * same shape; Cursor's command line in its own hooks file, in a shape of its own.
 * OpenCode's plugins are a different thing, still changing, and are not offered yet.
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLAUDE_HOOK_EVENTS } from '../shared/agentStatus'
import type { AgentPluginInfo } from '../shared/types'
import { listAgents } from './tooling'

/** What every hook runs: the note script of the terminal it runs in, if it runs in one of opengit's; else nothing. */
export const PLUGIN_COMMAND = '[ -n "$OPENGIT_AGENT_HOOK" ] && [ -n "$OPENGIT_AGENT_NOTE" ] && "$OPENGIT_AGENT_HOOK" "$OPENGIT_AGENT_NOTE"; exit 0'
/** How a hook of opengit's is known again, to say it is there and to take it away. */
const MARK = 'OPENGIT_AGENT_HOOK'

/**
 * How an agent's hooks file holds a hook: Claude Code's and Codex's as `{ hooks: [{ type, command }] }` under each
 * moment; Cursor's as `{ command }`, in a file that says its version.
 */
export type HookShape = 'claude' | 'cursor'

interface PluginAgent {
  id: string
  name: string
  shape?: HookShape
  /** The file the hooks go in. */
  file?: () => string
  events?: readonly string[]
  /** Why there is no plugin for it. */
  unsupported?: string
}

const home = (variable: string, fallback: string): string => process.env[variable] || path.join(os.homedir(), fallback)

const PLUGIN_AGENTS: readonly PluginAgent[] = [
  { id: 'claude', name: 'Claude Code', file: () => path.join(home('CLAUDE_CONFIG_DIR', '.claude'), 'settings.json'), events: CLAUDE_HOOK_EVENTS },
  // The moments Codex's hooks reference lists that say what it is doing.
  { id: 'codex', name: 'Codex', file: () => path.join(home('CODEX_HOME', '.codex'), 'hooks.json'), events: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] },
  // Only the moments whose hooks decide nothing: one that answers whether a tool may run would have to say yes or no
  // for the user, and Cursor waits for no answer from these. It has no moment for waiting on the user's approval.
  {
    id: 'cursor',
    name: 'Cursor',
    shape: 'cursor',
    file: () => path.join(os.homedir(), '.cursor', 'hooks.json'),
    events: ['sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'stop', 'sessionEnd'],
  },
  { id: 'opencode', name: 'OpenCode', unsupported: 'Not available yet: OpenCode’s plugin interface is changing.' },
]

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

async function writeSettings(file: string, settings: HookSettings): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  // Written aside and moved into place, so that the agent never reads half a file.
  const temporary = `${file}.opengit-${process.pid}`
  await fs.writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`)
  await fs.rename(temporary, file)
}

/** The settings without any hook of opengit's, and without what that leaves empty. */
export function withoutPlugin(settings: HookSettings): HookSettings {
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
export function withPlugin(settings: HookSettings, events: readonly string[], shape: HookShape = 'claude'): HookSettings {
  const clean = withoutPlugin(settings)
  const hooks = { ...(clean.hooks ?? {}) }
  const entry: HookEntry = shape === 'cursor' ? { command: PLUGIN_COMMAND } : { hooks: [{ type: 'command', command: PLUGIN_COMMAND }] }
  for (const event of events) hooks[event] = [...(hooks[event] ?? []), entry]
  // Cursor reads a hooks file only where it says which version it is.
  return shape === 'cursor' ? { version: 1, ...clean, hooks } : { ...clean, hooks }
}

const installedIn = (settings: HookSettings): boolean => Object.values(settings.hooks ?? {}).some((entries) => Array.isArray(entries) && entries.some(ours))

const find = (id: string): PluginAgent => {
  const agent = PLUGIN_AGENTS.find((item) => item.id === id)
  if (!agent) throw new Error(`There is no plugin for ${id}.`)
  if (agent.unsupported || !agent.file || !agent.events) throw new Error(agent.unsupported ?? `There is no plugin for ${agent.name}.`)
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
        return { ...base, supported: true, installed: installedIn(await readSettings(file)), file, note: '' }
      } catch (cause) {
        return { ...base, supported: true, installed: false, file, note: cause instanceof Error ? cause.message : String(cause) }
      }
    }),
  )
}

export async function installAgentPlugin(id: string): Promise<void> {
  const agent = find(id)
  const file = agent.file!()
  await writeSettings(file, withPlugin(await readSettings(file), agent.events!, agent.shape))
}

export async function uninstallAgentPlugin(id: string): Promise<void> {
  const agent = find(id)
  const file = agent.file!()
  const settings = await readSettings(file)
  if (installedIn(settings)) await writeSettings(file, withoutPlugin(settings))
}
