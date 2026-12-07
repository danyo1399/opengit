/**
 * The Azure DevOps accounts signed in to in Preferences, kept in
 * `azure-accounts.json` in the user data folder (so each profile has its
 * own). A token is encrypted with the OS keychain through Electron's
 * `safeStorage`, as GitHub's and the AI key are; without a keychain it is
 * kept in plain text, and the interface says so.
 */
import { safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { AzureAccount } from '../shared/types'
import { activeProfileDataDir } from './profiles'

/** An account with its token, as the main process alone holds it. */
export interface StoredAzureAccount extends AzureAccount {
  token: string
  refreshToken?: string
  expiresAt?: number
  tenant?: string
}

/** What is written for an account: the token encrypted, or else in plain text. */
interface Written extends Omit<AzureAccount, 'encrypted'> {
  tokenEncrypted?: string
  token?: string
  refreshTokenEncrypted?: string
  refreshToken?: string
  expiresAt?: number
  tenant?: string
}

/** Where the accounts are read and written, and the keychain they are encrypted with. */
export interface AzureAccountStore {
  list(): Promise<StoredAzureAccount[]>
  save(account: Omit<StoredAzureAccount, 'encrypted'>): Promise<StoredAzureAccount>
  remove(id: string): Promise<void>
}

const file = (): string => path.join(activeProfileDataDir(), 'azure-accounts.json')

function canEncrypt(): boolean {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

export function createAzureAccountStore(): AzureAccountStore {
  let cache: StoredAzureAccount[] | null = null

  const read = async (): Promise<StoredAzureAccount[]> => {
    if (cache) return cache
    let written: Written[] = []
    try {
      const parsed = JSON.parse(await fs.readFile(file(), 'utf8')) as { accounts?: Written[] }
      written = Array.isArray(parsed.accounts) ? parsed.accounts : []
    } catch {
      /* None yet, or an unreadable file: no accounts. */
    }
    cache = written.flatMap((item): StoredAzureAccount[] => {
      let token = item.token ?? ''
      if (item.tokenEncrypted) {
        try {
          token = safeStorage.decryptString(Buffer.from(item.tokenEncrypted, 'base64'))
        } catch {
          token = ''
        }
      }
      if (!token || typeof item.id !== 'string' || !item.id || typeof item.login !== 'string') return []
      let refreshToken = item.refreshToken || undefined
      if (item.refreshTokenEncrypted) {
        try {
          refreshToken = safeStorage.decryptString(Buffer.from(item.refreshTokenEncrypted, 'base64')) || undefined
        } catch {
          refreshToken = undefined
        }
      }
      const expiresAt = typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt) ? item.expiresAt : undefined
      const tenant = typeof item.tenant === 'string' && item.tenant ? item.tenant : undefined
      return [
        {
          id: item.id,
          organization: typeof item.organization === 'string' ? item.organization : '',
          organizations: Array.isArray(item.organizations) ? item.organizations.filter((org): org is string => typeof org === 'string' && Boolean(org)) : [],
          login: item.login,
          method: item.method === 'oauth' ? 'oauth' : 'token',
          encrypted: Boolean(item.tokenEncrypted),
          token,
          ...(refreshToken ? { refreshToken } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(tenant ? { tenant } : {}),
        },
      ]
    })
    return cache
  }

  const write = async (accounts: StoredAzureAccount[]): Promise<void> => {
    cache = accounts
    const written: Written[] = accounts.map(({ token, refreshToken, encrypted, refused: _refused, expiresAt, tenant, ...rest }) => ({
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
      ...(tenant ? { tenant } : {}),
    }))
    await fs.mkdir(path.dirname(file()), { recursive: true })
    // Readable by the user alone, whether or not the token in it is encrypted.
    await fs.writeFile(file(), `${JSON.stringify({ accounts: written }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  return {
    list: read,
    async save(account) {
      const stored: StoredAzureAccount = { ...account, encrypted: canEncrypt() }
      await write([...(await read()).filter((item) => item.id !== account.id), stored])
      return stored
    },
    async remove(id) {
      await write((await read()).filter((item) => item.id !== id))
    },
  }
}
