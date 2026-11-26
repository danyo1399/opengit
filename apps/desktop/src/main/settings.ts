import { app, safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DEFAULT_SETTINGS, mergeSettings, type SettingsPatch } from '../shared/settings'
import type { AiSettings, AppSettings } from '../shared/types'

export { DEFAULT_SETTINGS }

/** What is written to disk: the API key is encrypted when the OS provides a keychain. */
type StoredSettings = Omit<AppSettings, 'ai'> & {
  /** Without `apiKey` when the key is stored encrypted. */
  ai: AiSettings
  apiKeyEncrypted?: string
}

let cache: AppSettings | null = null

function settingsFile(): string {
  return path.join(app.getPath('userData'), 'settings.json')
}

/** The OS keychain is only usable on some setups; without it the key is stored in plain text. */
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
  } catch {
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
  } catch {
    /* First run, or an unreadable file: use the defaults. */
  }
  const { ai, apiKeyEncrypted, ...rest } = stored
  const apiKey = apiKeyEncrypted ? decrypt(apiKeyEncrypted) : (ai?.apiKey ?? '')
  cache = {
    ...base,
    ...rest,
    graph: { ...base.graph, ...(rest.graph ?? {}) },
    ai: { ...base.ai, ...(ai ?? {}), apiKey },
    agents: { ...base.agents, ...(rest.agents ?? {}) },
  }
  return cache
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  cache = settings
  const { apiKey, ...ai } = settings.ai
  const encrypted = apiKey && canEncrypt() ? encrypt(apiKey) : null
  const stored: StoredSettings = {
    ...settings,
    // Without a keychain the key is kept in plain text, or it could not be used.
    ai: encrypted ? { ...ai, apiKey: '' } : settings.ai,
    ...(encrypted ? { apiKeyEncrypted: encrypted } : {}),
  }
  await fs.mkdir(path.dirname(settingsFile()), { recursive: true })
  await fs.writeFile(settingsFile(), `${JSON.stringify(stored, null, 2)}\n`, 'utf8')
}

/** Apply a partial update on top of the current settings and persist it. */
export async function updateSettings(patch: SettingsPatch): Promise<AppSettings> {
  const current = await loadSettings()
  const next = mergeSettings(current, patch)
  await saveSettings(next)
  return next
}
