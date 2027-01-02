import { BrowserWindow, nativeTheme, safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { validAgentAccess } from '../shared/agentChat'
import {
  DEFAULT_SETTINGS,
  mergeSettings,
  normalizeAgentConfigs,
  normalizeAiSettings,
  normalizeAutoInstalledPlugins,
  normalizeBotsSettings,
  normalizeConflictPrevention,
  normalizeLiveServerRoots,
  normalizeNotificationCategorySettings,
  normalizeRemoteWebSettings,
  normalizeRepoAliases,
  normalizeCustomTerminal,
  normalizeLeftPanelSettings,
  normalizePreviewFeatures,
  normalizeUserContextSettings,
  themeBackgroundColor,
  validAutoFetchInterval,
  validIssuesScope,
  validPullRequestMergeMethod,
  validZoom,
  visibleGraphColumnCount,
  zoomToFactor,
  type SettingsPatch,
} from '../shared/settings'
import type { AiSettings, AppSettings, ThemeId } from '../shared/types'
import { normalizeIgnoredArtifactPatterns } from '../shared/worktreeStatus'
import { recordActivityError } from './activity'
import { logger } from './log'
import { activeProfileDataDir } from './profiles'

const log = logger('settings')

export { DEFAULT_SETTINGS }

/** What is written to disk: provider API keys are encrypted when the OS provides a keychain. */
type StoredSettings = Omit<AppSettings, 'ai' | 'agents' | 'bots' | 'userContext' | 'remoteWeb' | 'notificationCategories'> & {
  ai?: unknown
  agents?: Partial<AppSettings['agents']> & { piAccess?: unknown; terminal?: unknown }
  bots?: unknown
  userContext?: unknown
  remoteWeb?: unknown
  notificationCategories?: unknown
  /** Encrypted API keys by provider id. */
  providerKeysEncrypted?: Record<string, string>
  /** Legacy single encrypted API key (migrated on load). */
  apiKeyEncrypted?: string
}

let cache: AppSettings | null = null
let writeQueue: Promise<void> = Promise.resolve()

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task)
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function settingsFile(): string {
  return path.join(activeProfileDataDir(), 'settings.json')
}

/** The OS keychain is only usable on some setups; without it keys are stored in plain text. */
function canEncrypt(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function decrypt(text: string): string {
  try {
    return safeStorage.decryptString(Buffer.from(text, 'base64'))
  } catch (error) {
    log.warn('a stored AI key could not be decrypted; it is left empty', { error })
    recordActivityError({ label: 'Settings', detail: 'Decrypt AI key', error })
    return ''
  }
}

function encrypt(text: string): string | null {
  try {
    return safeStorage.encryptString(text).toString('base64')
  } catch {
    return null
  }
}

export async function loadSettings(): Promise<AppSettings> {
  if (cache) return cache
  const base = DEFAULT_SETTINGS
  let stored: Partial<StoredSettings> = {}
  try {
    stored = JSON.parse(await fs.readFile(settingsFile(), 'utf8')) as Partial<StoredSettings>
  } catch (error) {
    /* First run, or an unreadable file: use the defaults. */
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') log.info('no settings file yet; using the defaults', { file: settingsFile() })
    else {
      log.error('settings file unreadable; using the defaults', { file: settingsFile(), error })
      recordActivityError({ label: 'Settings', detail: 'Read settings file', error })
    }
  }
  const { ai, agents, bots, userContext, remoteWeb, notificationCategories, apiKeyEncrypted, providerKeysEncrypted, ...rest } = stored
  const decryptedKeys: Record<string, string> = {}
  if (providerKeysEncrypted && typeof providerKeysEncrypted === 'object') {
    for (const [id, cipher] of Object.entries(providerKeysEncrypted)) {
      if (typeof cipher === 'string' && cipher) decryptedKeys[id] = decrypt(cipher)
    }
  }
  const legacyApiKey = apiKeyEncrypted ? decrypt(apiKeyEncrypted) : undefined
  const normalizedAi = normalizeAiSettings(ai, { decryptedKeys, legacyApiKey })
  const rawAccess = agents?.chatAccess ?? agents?.piAccess
  const { piAccess: _legacyPiAccess, terminal: _legacyAgentTerminal, ...cleanAgents } = agents ?? {}
  const graph = { ...base.graph, ...(rest.graph ?? {}) }
  if (typeof graph.colorByLane !== 'boolean') graph.colorByLane = base.graph.colorByLane
  if (visibleGraphColumnCount(graph) === 0) graph.showMessage = true
  cache = {
    ...base,
    ...rest,
    zoom: validZoom(rest.zoom),
    autoFetchInterval: validAutoFetchInterval(rest.autoFetchInterval),
    issuesScope: validIssuesScope(rest.issuesScope),
    pullRequestMergeMethod: validPullRequestMergeMethod(rest.pullRequestMergeMethod),
    systemNotifications: typeof rest.systemNotifications === 'boolean' ? rest.systemNotifications : base.systemNotifications,
    notificationCategories: normalizeNotificationCategorySettings(notificationCategories),
    smartAmendHint: typeof rest.smartAmendHint === 'boolean' ? rest.smartAmendHint : base.smartAmendHint,
    liveServerUsePreferredPort:
      typeof rest.liveServerUsePreferredPort === 'boolean' ? rest.liveServerUsePreferredPort : base.liveServerUsePreferredPort,
    liveServerRoots: normalizeLiveServerRoots(rest.liveServerRoots),
    customTerminal: normalizeCustomTerminal(rest.customTerminal),
    conflictPrevention: normalizeConflictPrevention(rest.conflictPrevention),
    repoAliases: normalizeRepoAliases(rest.repoAliases),
    previewFeatures: normalizePreviewFeatures(rest.previewFeatures),
    leftPanel: normalizeLeftPanelSettings(rest.leftPanel),
    graph,
    ai: normalizedAi,
    agents: {
      ...base.agents,
      ...cleanAgents,
      switchWorktreeOnSessionStart:
        typeof cleanAgents.switchWorktreeOnSessionStart === 'boolean'
          ? cleanAgents.switchWorktreeOnSessionStart
          : base.agents.switchWorktreeOnSessionStart,
      recordConversations:
        typeof cleanAgents.recordConversations === 'boolean'
          ? cleanAgents.recordConversations
          : base.agents.recordConversations,
      chatAccess: validAgentAccess(rawAccess),
      chatMinimalView: typeof cleanAgents.chatMinimalView === 'boolean' ? cleanAgents.chatMinimalView : base.agents.chatMinimalView,
      chatSessionsSidebar: typeof cleanAgents.chatSessionsSidebar === 'boolean' ? cleanAgents.chatSessionsSidebar : base.agents.chatSessionsSidebar,
      ignoredArtifactPatterns: normalizeIgnoredArtifactPatterns(cleanAgents.ignoredArtifactPatterns),
      configs: normalizeAgentConfigs(cleanAgents.configs),
      autoInstalledPlugins: normalizeAutoInstalledPlugins(cleanAgents.autoInstalledPlugins),
    },
    bots: normalizeBotsSettings(bots),
    userContext: normalizeUserContextSettings(userContext),
    remoteWeb: normalizeRemoteWebSettings(remoteWeb),
  }
  return cache
}

async function writeSettingsUnqueued(settings: AppSettings): Promise<void> {
  const encryptAvailable = canEncrypt()
  const providerKeysEncrypted: Record<string, string> = {}
  const storedProviders = settings.ai.providers.map((provider) => {
    if (provider.apiKey && encryptAvailable) {
      const cipher = encrypt(provider.apiKey)
      if (cipher) {
        providerKeysEncrypted[provider.id] = cipher
        return { ...provider, apiKey: '' }
      }
    }
    return provider
  })
  const storedAi: AiSettings = {
    ...settings.ai,
    providers: storedProviders,
  }
  const stored: StoredSettings = {
    ...settings,
    ai: storedAi,
    ...(Object.keys(providerKeysEncrypted).length > 0 ? { providerKeysEncrypted } : {}),
  }
  await fs.mkdir(path.dirname(settingsFile()), { recursive: true })
  await fs.writeFile(settingsFile(), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
  cache = settings
  log.debug('settings saved', { file: settingsFile(), encryptedKeys: Object.keys(providerKeysEncrypted).length })
}

export function saveSettings(settings: AppSettings): Promise<void> {
  return enqueueWrite(() => writeSettingsUnqueued(settings))
}

/** Apply a partial update on top of the current settings and persist it. */
export function updateSettings(patch: SettingsPatch): Promise<AppSettings> {
  return enqueueWrite(async () => {
    const current = await loadSettings()
    const next = mergeSettings(current, patch)
    await writeSettingsUnqueued(next)
    return next
  })
}

/**
 * Atomically read, transform, and persist settings inside the serialized write queue.
 * Returning `null` from `mutator` skips writing and leaves `changed: false`.
 */
export function mutateSettings(
  mutator: (current: AppSettings) => AppSettings | null,
): Promise<{ settings: AppSettings; changed: boolean }> {
  return enqueueWrite(async () => {
    const current = await loadSettings()
    const next = mutator(current)
    if (!next) return { settings: current, changed: false }
    await writeSettingsUnqueued(next)
    return { settings: next, changed: true }
  })
}

/** Zoom the windows' pages to `zoom` percent (scaled from `ZOOM_BASE_FACTOR`): every window's, unless some are named. */
export function applyZoom(zoom: number, windows: BrowserWindow[] = BrowserWindow.getAllWindows()): void {
  const factor = zoomToFactor(zoom)
  for (const window of windows) {
    if (!window.isDestroyed()) window.webContents.setZoomFactor(factor)
  }
}

/** Sync Electron's native theme source and window background color to `theme`. */
export function applyWindowTheme(theme: ThemeId, windows: BrowserWindow[] = BrowserWindow.getAllWindows()): void {
  nativeTheme.themeSource = theme
  const background = themeBackgroundColor(theme)
  for (const window of windows) {
    if (!window.isDestroyed()) window.setBackgroundColor(background)
  }
}
