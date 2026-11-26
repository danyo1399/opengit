import type { AgentSettings, AiSettings, AppSettings, GraphSettings } from './types'

/** A settings update: every part is optional, including the nested groups. */
export type SettingsPatch = Partial<Omit<AppSettings, 'graph' | 'ai' | 'agents'>> & {
  graph?: Partial<GraphSettings>
  ai?: Partial<AiSettings>
  agents?: Partial<AgentSettings>
}

/** `current` with `patch` on top, the nested groups merged key by key. */
export function mergeSettings(current: AppSettings, patch: SettingsPatch): AppSettings {
  return {
    ...current,
    ...patch,
    graph: { ...current.graph, ...(patch.graph ?? {}) },
    ai: { ...current.ai, ...(patch.ai ?? {}) },
    agents: { ...current.agents, ...(patch.agents ?? {}) },
  }
}

/** Settings on a fresh profile; also fills in any key missing from an older settings file. */
export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  uiScale: 'md',
  diffLayout: 'hunk',
  wordDiff: true,
  ignoreWhitespace: false,
  diffWordWrap: false,
  contextLines: 3,
  defaultPull: 'merge',
  autoFetch: true,
  autoFetchInterval: 60,
  pruneOnFetch: false,
  graph: {
    showRemoteBranches: true,
    showTags: true,
    showStashes: true,
    showHeadRefs: true,
    showDate: true,
    useAuthorDate: false,
    relativeDates: true,
    pageSize: 500,
  },
  terminal: '',
  terminalInApp: true,
  editor: '',
  diffTool: '',
  gitPath: '',
  confirmDiscardAll: true,
  confirmForcePush: true,
  changesView: 'path',
  pushAfterCommit: false,
  startInLaunchpad: false,
  reopenLastTabs: true,
  extendedActivityLog: false,
  ai: {
    provider: 'none',
    baseUrl: 'https://api.openai.com/v1',
    model: '',
    apiKey: '',
    maxTokens: 1024,
  },
  agents: {
    showWorktreeWip: true,
    setupCommands: {},
    defaultAgent: '',
  },
}
