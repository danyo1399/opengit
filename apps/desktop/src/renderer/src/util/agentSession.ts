import type { TerminalTab } from '@renderer/state/repoStore'

/** The tip of a session's row: what it last told, or why it tells nothing. */
export function sessionTip(tab: Pick<TerminalTab, 'exitCode' | 'agent'>, folder: string): string {
  const name = tab.agent?.name ?? 'Agent'
  const label = tab.agent?.sessionName ? `${tab.agent.sessionName} (${name})` : name
  if (tab.agent?.status?.activity === 'waiting') {
    return `${label}: ${tab.agent.status.detail || 'Waiting for input'}`
  }
  if (tab.agent?.pendingTurn) {
    if (tab.agent.status?.activity === 'working' && tab.agent.status.detail) {
      return `${label}: ${tab.agent.status.detail}`
    }
    return `${label}: Task in progress`
  }
  if (tab.agent?.startupState === 'unverified') {
    return `${label}: Startup unverified — readiness not confirmed`
  }
  if (tab.agent?.startupState === 'starting' || tab.agent?.startupState === 'booting') {
    return `${label}: Starting agent…`
  }
  if (tab.agent?.status?.detail) {
    return `${label}: ${tab.agent.status.detail}`
  }
  // Started without settings of its own that make it tell, and nothing heard since: only a plugin can make it.
  if (tab.exitCode === null && !tab.agent?.status && !tab.agent?.live) {
    return `${label} in ${folder}. It has not said what it is doing; an agent with a plugin (the plug button above) can, once that is installed.`
  }
  return `${label} in ${folder}`
}

/** Compact label shown beside the harness icon in a terminal tab. */
export function agentTerminalLabel(agent: { name: string; task: string; sessionName?: string }, cwd?: string): string {
  const cwdBasename = cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) ?? '' : ''
  return agent.sessionName || agent.task || cwdBasename || agent.name
}
