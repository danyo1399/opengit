/**
 * Orchestrates first-start automatic installation of an agent's status plugin.
 * Handled agent ids are persisted in settings so explicit uninstalls are respected,
 * while transient failures or malformed user configs avoid retrying endlessly in one session.
 */
import type { AgentPluginInfo } from './types'

export type AutoInstallPluginResult =
  | { status: 'already-handled' }
  | { status: 'unsupported' }
  | { status: 'list-failed'; error: unknown }
  | { status: 'already-installed'; plugin: AgentPluginInfo }
  | { status: 'skipped-error'; plugin: AgentPluginInfo }
  | { status: 'installed'; plugin: AgentPluginInfo }
  | { status: 'failed'; plugin: AgentPluginInfo; error: unknown }

export interface AutoInstallPluginDeps {
  getHandled: () => readonly string[]
  markHandled: (agentId: string) => void
  listPlugins: () => Promise<AgentPluginInfo[]>
  installPlugin: (agentId: string) => Promise<void>
  attemptedThisSession: Set<string>
  inFlight: Map<string, Promise<AutoInstallPluginResult>>
}

/**
 * Automatically install `agentId`'s plugin if it is supported, not yet installed,
 * and has not already been handled or attempted this session.
 */
export async function autoInstallAgentPlugin(agentId: string, deps: AutoInstallPluginDeps): Promise<AutoInstallPluginResult> {
  if (!agentId || deps.getHandled().includes(agentId) || deps.attemptedThisSession.has(agentId)) {
    return { status: 'already-handled' }
  }
  const existing = deps.inFlight.get(agentId)
  if (existing) return existing

  const task = (async (): Promise<AutoInstallPluginResult> => {
    let plugins: AgentPluginInfo[]
    try {
      plugins = await deps.listPlugins()
    } catch (error) {
      return { status: 'list-failed', error }
    }
    const plugin = plugins.find((item) => item.id === agentId)
    if (!plugin || !plugin.supported) {
      return { status: 'unsupported' }
    }
    if (plugin.installed) {
      deps.markHandled(agentId)
      return { status: 'already-installed', plugin }
    }
    if (plugin.note) {
      deps.attemptedThisSession.add(agentId)
      return { status: 'skipped-error', plugin }
    }
    try {
      await deps.installPlugin(agentId)
      deps.markHandled(agentId)
      return { status: 'installed', plugin }
    } catch (error) {
      deps.attemptedThisSession.add(agentId)
      return { status: 'failed', plugin, error }
    }
  })().finally(() => {
    if (deps.inFlight.get(agentId) === task) {
      deps.inFlight.delete(agentId)
    }
  })

  deps.inFlight.set(agentId, task)
  return task
}
