/**
 * The GitHub accounts signed in to in Preferences, one per host, kept in
 * `github-accounts.json` in the user data folder (so each profile has its
 * own). A token is encrypted with the OS keychain through Electron's
 * `safeStorage`, as the AI key is; without a keychain it is kept in plain
 * text, and the interface says so.
 */
import { safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { GitHubAccount } from '../shared/types'
import { activeProfileDataDir } from './profiles'

/** An account with its token, as the main process alone holds it. */
export interface StoredGitHubAccount extends GitHubAccount {
  token: string
  refreshToken?: string
  expiresAt?: number
  refreshExpiresAt?: number
}

/** What is written for an account: the token encrypted, or else in plain text. */
interface Written extends Omit<GitHubAccount, 'encrypted'> {
  tokenEncrypted?: string
  token?: string
  refreshTokenEncrypted?: string
  refreshToken?: string
  expiresAt?: number
  refreshExpiresAt?: number
}

/** Where the accounts are read and written, and the keychain they are encrypted with. */
export interface GitHubAccountStore {
  list(): Promise<StoredGitHubAccount[]>
  save(account: Omit<StoredGitHubAccount, 'encrypted'>): Promise<StoredGitHubAccount>
  remove(host: string): Promise<void>
}

const file = (): string => path.join(activeProfileDataDir(), 'github-accounts.json')

function canEncrypt(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

export function createGitHubAccountStore(): GitHubAccountStore {
  let cache: StoredGitHubAccount[] | null = null

  const read = async (): Promise<StoredGitHubAccount[]> => {
    if (cache) return cache
    let written: Written[] = []
    try {
      const parsed = JSON.parse(await fs.readFile(file(), 'utf8')) as { accounts?: Written[] }
      written = Array.isArray(parsed.accounts) ? parsed.accounts : []
    } catch {
      /* None yet, or an unreadable file: no accounts. */
    }
    cache = written.flatMap((item): StoredGitHubAccount[] => {
      let token = item.token ?? ''
      if (item.tokenEncrypted) {
        try {
          token = safeStorage.decryptString(Buffer.from(item.tokenEncrypted, 'base64'))
        } catch {
          token = ''
        }
      }
      if (!token || typeof item.host !== 'string' || typeof item.login !== 'string') return []
      let refreshToken = item.refreshToken || undefined
      if (item.refreshTokenEncrypted) {
        try {
          refreshToken = safeStorage.decryptString(Buffer.from(item.refreshTokenEncrypted, 'base64')) || undefined
        } catch {
          refreshToken = undefined
        }
      }
      const expiresAt = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? item.expiresAt : undefined
      const refreshExpiresAt = typeof item.refreshExpiresAt === 'number' && Number.isFinite(item.refreshExpiresAt) ? item.refreshExpiresAt : undefined
      return [{
        host: item.host,
        login: item.login,
        method: item.method === 'oauth' ? 'oauth' : 'token',
        scopes: Array.isArray(item.scopes) ? item.scopes : [],
        encrypted: Boolean(item.tokenEncrypted),
        token,
        ...(refreshToken ? { refreshToken } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
      }]
    })
    return cache
  }

  const write = async (accounts: StoredGitHubAccount[]): Promise<void> => {
    cache = accounts
    const written: Written[] = accounts.map(({ token, refreshToken, encrypted, refused: _refused, expiresAt, refreshExpiresAt, ...rest }) => ({
      ...rest,
      ...(encrypted
        ? {
            tokenEncrypted: safeStorage.encryptString(token).toString('base64'),
            ...(refreshToken ? { refreshTokenEncrypted: safeStorage.encryptString(refreshToken).toString('base64') } : {}),
          }
        : {
            token,
            ...(refreshToken ? { refreshToken } : {}),
          }),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
    }))
    await fs.mkdir(path.dirname(file()), { recursive: true })
    // Readable by the user alone, whether or not the token in it is encrypted.
    await fs.writeFile(file(), `${JSON.stringify({ accounts: written }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  return {
    list: read,
    async save(account) {
      const stored: StoredGitHubAccount = { ...account, encrypted: canEncrypt() }
      await write([...(await read()).filter((item) => item.host !== account.host), stored])
      return stored
    },
    async remove(host) {
      await write((await read()).filter((item) => item.host !== host))
    },
  }
}
