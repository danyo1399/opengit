/**
 * The Jira account signed in to in Preferences, kept in `jira-accounts.json`
 * in the active profile's user data folder. Its token is encrypted with the OS
 * keychain through Electron's `safeStorage`; without a keychain it is kept in
 * plain text, and the interface says so.
 */
import { safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { JiraAccount } from '../shared/types'
import { activeProfileDataDir } from './profiles'

/** A Jira account with its secret token, as the main process alone holds it. */
export interface StoredJiraAccount extends JiraAccount {
  token: string
  accountId?: string
}

/** What is written to disk: the token encrypted, or else in plain text. */
interface Written extends Omit<JiraAccount, 'encrypted'> {
  tokenEncrypted?: string
  token?: string
  accountId?: string
}

/** Persistence for the active profile's Jira PAT / API token account. */
export interface JiraAccountStore {
  get(): Promise<StoredJiraAccount | null>
  save(account: Omit<StoredJiraAccount, 'encrypted'>): Promise<StoredJiraAccount>
  remove(): Promise<void>
}

const file = (): string => path.join(activeProfileDataDir(), 'jira-accounts.json')

function canEncrypt(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

export function createJiraAccountStore(): JiraAccountStore {
  let cache: StoredJiraAccount | null | undefined = undefined

  const read = async (): Promise<StoredJiraAccount | null> => {
    if (cache !== undefined) return cache
    let written: Written | null = null
    try {
      const parsed = JSON.parse(await fs.readFile(file(), 'utf8')) as { account?: Written | null }
      if (parsed && typeof parsed === 'object' && parsed.account && typeof parsed.account === 'object') {
        written = parsed.account
      }
    } catch {
      /* None yet, or an unreadable file: no account. */
    }
    if (!written) {
      cache = null
      return null
    }
    let token = typeof written.token === 'string' ? written.token : ''
    if (written.tokenEncrypted) {
      try {
        token = safeStorage.decryptString(Buffer.from(written.tokenEncrypted, 'base64'))
      } catch {
        token = ''
      }
    }
    const baseUrl = typeof written.baseUrl === 'string' ? written.baseUrl : ''
    const authType = written.authType === 'basic' || written.authType === 'bearer' ? written.authType : null
    const apiVersion = written.apiVersion === 2 || written.apiVersion === 3 ? written.apiVersion : null
    if (!token || !baseUrl || !authType || !apiVersion) {
      cache = null
      return null
    }
    cache = {
      baseUrl,
      displayName: typeof written.displayName === 'string' ? written.displayName : '',
      email: typeof written.email === 'string' ? written.email : '',
      authType,
      apiVersion,
      encrypted: Boolean(written.tokenEncrypted),
      token,
      ...(typeof written.accountId === 'string' && written.accountId ? { accountId: written.accountId } : {}),
    }
    return cache
  }

  const write = async (account: StoredJiraAccount | null): Promise<void> => {
    cache = account
    await fs.mkdir(path.dirname(file()), { recursive: true })
    if (!account) {
      await fs.writeFile(file(), `${JSON.stringify({ account: null }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      return
    }
    const { token, encrypted, refused: _refused, ...rest } = account
    const written: Written = {
      ...rest,
      ...(encrypted ? { tokenEncrypted: safeStorage.encryptString(token).toString('base64') } : { token }),
    }
    // Readable by the user alone, whether or not the token in it is encrypted.
    await fs.writeFile(file(), `${JSON.stringify({ account: written }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  return {
    get: read,
    async save(account) {
      const stored: StoredJiraAccount = { ...account, encrypted: canEncrypt() }
      await write(stored)
      return stored
    },
    async remove() {
      await write(null)
    },
  }
}
