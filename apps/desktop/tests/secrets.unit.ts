import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => tmpdir(),
    getVersion: () => '0.0.0-test',
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8')
      if (!str.startsWith('enc:')) throw new Error('bad ciphertext')
      return str.slice(4)
    },
  },
}))

import { describeCall, describeCallError } from '../src/shared/activity'
import {
  extractSecretPlaceholders,
  findInvalidSecretPlaceholders,
  findMissingSecretReferences,
  formatSecretPlaceholder,
  formatSecretReference,
  insertSecretPlaceholder,
  validateSecretName,
  validateSecretValue,
} from '../src/shared/secrets'
import {
  createSecretsStore,
  scanMcpConfigReferences,
  SecretResolutionError,
  SECRETS_FILE,
  type SecretCrypto,
} from '../src/main/secrets'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opengit-secrets-unit-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeCrypto(options: { available?: boolean; failDecrypt?: boolean } = {}): {
  crypto: SecretCrypto
  setAvailable: (next: boolean) => void
  setFailDecrypt: (next: boolean) => void
} {
  let available = options.available ?? true
  let failDecrypt = options.failDecrypt ?? false
  const prefix = 'fake-safe-storage::'
  return {
    crypto: {
      isEncryptionAvailable: () => available,
      encryptString: (plaintext: string) => Buffer.from(`${prefix}${plaintext}`, 'utf8'),
      decryptString: (ciphertext: Buffer) => {
        if (failDecrypt) throw new Error('Keychain locked')
        const decoded = ciphertext.toString('utf8')
        if (!decoded.startsWith(prefix)) throw new Error('Invalid ciphertext')
        return decoded.slice(prefix.length)
      },
    },
    setAvailable: (next) => {
      available = next
    },
    setFailDecrypt: (next) => {
      failDecrypt = next
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('shared secret helpers', () => {
  it('validates secret names and rejects invalid characters and case-insensitive duplicates', () => {
    expect(validateSecretName('GITHUB_MCP_TOKEN')).toBeUndefined()
    expect(validateSecretName('api-key_123')).toBeUndefined()
    expect(validateSecretName('a')).toBeUndefined()

    expect(validateSecretName('')).toBe('Enter a secret name.')
    expect(validateSecretName('has space')).toMatch(/only contain letters/)
    expect(validateSecretName('dot.name')).toMatch(/only contain letters/)
    expect(validateSecretName('bad$name')).toMatch(/only contain letters/)
    expect(validateSecretName(' leading')).toMatch(/only contain letters/)

    expect(validateSecretName('API_KEY', ['API_KEY'])).toContain('already exists')
    expect(validateSecretName('api_key', ['API_KEY'])).toContain('cannot differ only by case')
    expect(validateSecretName('OTHER_KEY', ['API_KEY'])).toBeUndefined()
  })

  it('validates secret values without mutating them', () => {
    expect(validateSecretValue('')).toBe('Enter a secret value.')
    expect(validateSecretValue('   \t\n ')).toBe('Enter a secret value.')
    expect(validateSecretValue('tok_123')).toBeUndefined()
  })

  it('extracts valid placeholders, flags invalid syntax, detects missing references, and inserts placeholders', () => {
    const text = 'Bearer ${secret:API_KEY} ${VAR} !cmd ${secret:API_KEY} ${secret:SECOND_2}'
    expect(extractSecretPlaceholders(text)).toEqual(['API_KEY', 'SECOND_2'])
    expect(findInvalidSecretPlaceholders(text)).toEqual([])
    expect(findInvalidSecretPlaceholders('x ${secret:} y ${secret:bad name} z ${secret:OK_1}')).toEqual([
      '${secret:}',
      '${secret:bad name}',
    ])

    // Case-sensitive lookup: lowercase does not match uppercase stored secret.
    expect(findMissingSecretReferences('${secret:API_KEY} ${secret:api_key}', ['API_KEY'])).toEqual(['api_key'])
    expect(findMissingSecretReferences('${VAR} !echo hi', [])).toEqual([])

    expect(formatSecretPlaceholder('MY_TOKEN')).toBe('${secret:MY_TOKEN}')
    expect(insertSecretPlaceholder('Bearer ', 'MY_TOKEN', { start: 7, end: 7 })).toEqual({
      value: 'Bearer ${secret:MY_TOKEN}',
      caret: 25,
    })
    expect(insertSecretPlaceholder('prefix [replace] suffix', 'TOK', { start: 7, end: 16 })).toEqual({
      value: 'prefix ${secret:TOK} suffix',
      caret: 20,
    })
    expect(formatSecretReference({ kind: 'mcp-server', id: 'github', label: 'MCP server "github"', location: 'env.TOKEN' })).toBe(
      'MCP server "github" (env.TOKEN)',
    )
  })
})

describe('createSecretsStore', () => {
  it('encrypts values with safeStorage, persists with 0600 permissions, and round-trips across reloads', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    let tick = Date.parse('2026-12-25T10:00:00.000Z')
    const store = createSecretsStore(() => dir, { crypto, now: () => new Date(tick) })

    const sentinelValue = 'ghp_superSecret$$&$1Value'
    const created = await store.set('GITHUB_TOKEN', sentinelValue, '  GitHub token  ')
    expect(created.secret.name).toBe('GITHUB_TOKEN')
    expect(created.secret.description).toBe('GitHub token')
    expect(created.secret.encrypted).toBe(true)
    expect(created.state.encryptionAvailable).toBe(true)
    expect(created.state.hasPlaintextFallback).toBe(false)

    // Disk file stores base64 ciphertext, never the plaintext value.
    const file = join(dir, SECRETS_FILE)
    const rawDisk = readFileSync(file, 'utf8')
    expect(rawDisk).not.toContain(sentinelValue)
    const parsed = JSON.parse(rawDisk) as { secrets: Array<Record<string, unknown>> }
    expect(parsed.secrets[0].encrypted).toBe(true)
    expect(typeof parsed.secrets[0].valueEncrypted).toBe('string')
    expect(parsed.secrets[0].valuePlaintext).toBeUndefined()

    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }

    // Reload from a brand new store instance and verify exact round-trip including `$` sequences.
    const reloaded = createSecretsStore(() => dir, { crypto, now: () => new Date(tick) })
    expect(await reloaded.resolveSecretPlaceholders('Bearer ${secret:GITHUB_TOKEN}')).toBe(`Bearer ${sentinelValue}`)

    // Replace value preserves createdAt & description, updates updatedAt.
    tick = Date.parse('2026-12-25T11:00:00.000Z')
    const replaced = await reloaded.replaceValue('GITHUB_TOKEN', 'rotated-value-99')
    expect(replaced.secret.createdAt).toBe('2026-12-25T10:00:00.000Z')
    expect(replaced.secret.updatedAt).toBe('2026-12-25T11:00:00.000Z')
    expect(replaced.secret.description).toBe('GitHub token')
    expect(await reloaded.resolveSecretPlaceholders('${secret:GITHUB_TOKEN}')).toBe('rotated-value-99')

    // Update description leaves secret value untouched.
    tick = Date.parse('2026-12-25T12:00:00.000Z')
    const edited = await reloaded.updateDescription('GITHUB_TOKEN', 'Updated desc')
    expect(edited.secret.description).toBe('Updated desc')
    expect(edited.secret.updatedAt).toBe('2026-12-25T12:00:00.000Z')
    expect(await reloaded.resolveSecretPlaceholders('${secret:GITHUB_TOKEN}')).toBe('rotated-value-99')
  })

  it('supports plaintext fallback with warning flags and re-encrypts on replaceValue once keychain returns', async () => {
    const dir = makeTempDir()
    const { crypto, setAvailable } = makeFakeCrypto({ available: false })
    const store = createSecretsStore(() => dir, { crypto })

    const created = await store.set('FALLBACK_KEY', 'plain-secret-val', 'Saved without keychain')
    expect(created.secret.encrypted).toBe(false)
    expect(created.state.encryptionAvailable).toBe(false)
    expect(created.state.hasPlaintextFallback).toBe(true)

    const diskBefore = JSON.parse(readFileSync(join(dir, SECRETS_FILE), 'utf8')) as {
      secrets: Array<{ encrypted: boolean; valuePlaintext?: string; valueEncrypted?: string }>
    }
    expect(diskBefore.secrets[0].encrypted).toBe(false)
    expect(diskBefore.secrets[0].valuePlaintext).toBe('plain-secret-val')
    expect(diskBefore.secrets[0].valueEncrypted).toBeUndefined()
    expect(await store.resolveSecretPlaceholders('${secret:FALLBACK_KEY}')).toBe('plain-secret-val')

    // Keychain becomes available again: warning flag remains true until the secret is re-encrypted.
    setAvailable(true)
    const afterKeychain = await store.list()
    expect(afterKeychain.encryptionAvailable).toBe(true)
    expect(afterKeychain.hasPlaintextFallback).toBe(true)

    const reencrypted = await store.replaceValue('FALLBACK_KEY', 'now-encrypted-val')
    expect(reencrypted.secret.encrypted).toBe(true)
    expect(reencrypted.state.hasPlaintextFallback).toBe(false)

    const rawAfter = readFileSync(join(dir, SECRETS_FILE), 'utf8')
    expect(rawAfter).not.toContain('now-encrypted-val')
    expect(rawAfter).not.toContain('plain-secret-val')
  })

  it('retains metadata with decryptError when decryption fails and never leaks ciphertext in errors', async () => {
    const dir = makeTempDir()
    const { crypto, setFailDecrypt } = makeFakeCrypto({ available: true })
    const store = createSecretsStore(() => dir, { crypto })

    await store.set('LOCKED_KEY', 'top-secret-payload')
    setFailDecrypt(true)

    const listed = await store.list()
    expect(listed.secrets).toHaveLength(1)
    expect(listed.secrets[0].name).toBe('LOCKED_KEY')
    expect(listed.secrets[0].decryptError).toBe(true)

    let caught: unknown
    try {
      await store.resolveSecretPlaceholders('prefix ${secret:LOCKED_KEY} suffix')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SecretResolutionError)
    const err = caught as SecretResolutionError
    expect(err.code).toBe('DECRYPT_ERROR')
    expect(err.secretNames).toEqual(['LOCKED_KEY'])
    expect(err.message).not.toContain('top-secret-payload')
    expect(err.message).not.toContain('fake-safe-storage')
    expect(err.message).not.toContain('prefix')
  })

  it('enforces name validation, rejects case-insensitive duplicates, and recovers from corrupt JSON', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    const store = createSecretsStore(() => dir, { crypto })

    await expect(store.set('bad name', 'val')).rejects.toThrow(/only contain letters/)
    await expect(store.set('GOOD_KEY', '   ')).rejects.toThrow(/Enter a secret value/)

    await store.set('GOOD_KEY', 'val-1')
    await expect(store.set('GOOD_KEY', 'val-2')).rejects.toThrow(/already exists/)
    await expect(store.set('good_key', 'val-2')).rejects.toThrow(/cannot differ only by case/)
    await expect(store.replaceValue('NO_SUCH_KEY', 'val-2')).rejects.toThrow(/does not exist/)
    await expect(store.updateDescription('NO_SUCH_KEY', 'desc')).rejects.toThrow(/does not exist/)

    // Corrupt JSON on disk recovers cleanly to empty list.
    writeFileSync(join(dir, SECRETS_FILE), '{not valid json', 'utf8')
    expect((await store.list()).secrets).toEqual([])
  })

  it('resolves placeholders without leaking resolved values on missing/invalid errors and leaves Pi syntax untouched', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    const store = createSecretsStore(() => dir, { crypto })

    const goodValue = 'SECRET_VALUE_MUST_NOT_LEAK_12345'
    await store.set('GOOD_KEY', goodValue)

    // Pi-native ${VAR} and !command stay intact.
    expect(
      await store.resolveSecretPlaceholders('token=${secret:GOOD_KEY} env=${HOME} cmd=!echo hi'),
    ).toBe(`token=${goodValue} env=\${HOME} cmd=!echo hi`)

    // Missing secret error alongside a valid secret must NEVER leak the valid secret's resolved value or surrounding text.
    let missingErr: unknown
    try {
      await store.resolveSecretPlaceholders('Authorization: ${secret:GOOD_KEY}:${secret:MISSING_KEY}')
    } catch (error) {
      missingErr = error
    }
    expect(missingErr).toBeInstanceOf(SecretResolutionError)
    const err = missingErr as SecretResolutionError
    expect(err.code).toBe('MISSING_SECRET')
    expect(err.secretNames).toEqual(['MISSING_KEY'])
    expect(err.message).toContain('MISSING_KEY')
    expect(err.message).not.toContain(goodValue)
    expect(err.message).not.toContain('Authorization')
    expect(JSON.stringify(err.toJSON())).not.toContain(goodValue)

    // Case-sensitive mismatch fails with MISSING_SECRET.
    await expect(store.resolveSecretPlaceholders('${secret:good_key}')).rejects.toMatchObject({
      code: 'MISSING_SECRET',
      secretNames: ['good_key'],
    })

    // Invalid placeholder syntax fails with INVALID_SECRET_REFERENCE without leaking valid secret.
    let invalidErr: unknown
    try {
      await store.resolveSecretPlaceholders('${secret:GOOD_KEY} ${secret:bad name}')
    } catch (error) {
      invalidErr = error
    }
    expect(invalidErr).toBeInstanceOf(SecretResolutionError)
    expect((invalidErr as SecretResolutionError).code).toBe('INVALID_SECRET_REFERENCE')
    expect((invalidErr as SecretResolutionError).message).not.toContain(goodValue)
  })

  it('scans MCP config references, warns via findSecretReferences, deletes cleanly, and resolves MCP entries in memory without mutating disk', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    const store = createSecretsStore(() => dir, { crypto })

    await store.set('STDIO_TOKEN', 'stdio-secret-xyz')
    await store.set('HTTP_TOKEN', 'http-secret-abc')

    const agentDir = join(dir, 'agent-runtime')
    mkdirSync(agentDir, { recursive: true })
    const mcpPath = join(agentDir, 'mcp.json')
    const mcpConfig = {
      mcpServers: {
        github: {
          command: 'node',
          args: ['-e', 'process.stdout.write(process.env.GITHUB_TOKEN || "")'],
          env: {
            GITHUB_TOKEN: '${secret:STDIO_TOKEN}',
            NATIVE_VAR: '${HOME}',
          },
        },
        remote: {
          url: 'http://127.0.0.1/mcp',
          headers: {
            Authorization: 'Bearer ${secret:HTTP_TOKEN}',
            'X-Cmd': '!token-helper',
          },
        },
      },
    }
    writeFileSync(mcpPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 'utf8')

    // Direct reference scan + store.findSecretReferences + store.list().
    const scanned = await scanMcpConfigReferences(dir)
    expect(scanned.get('STDIO_TOKEN')).toEqual([
      { kind: 'mcp-server', id: 'github', label: 'MCP server "github"', location: 'env.GITHUB_TOKEN' },
    ])
    expect(await store.findSecretReferences('HTTP_TOKEN')).toEqual([
      { kind: 'mcp-server', id: 'remote', label: 'MCP server "remote"', location: 'headers.Authorization' },
    ])

    // Custom pluggable reference finder merges with MCP references.
    const unregister = store.registerReferenceFinder(() => new Map([
      ['STDIO_TOKEN', [{ kind: 'custom', id: 'hook-1', label: 'Custom hook', location: 'token' }]],
    ]))
    expect(await store.findSecretReferences('STDIO_TOKEN')).toHaveLength(2)
    unregister()
    expect(await store.findSecretReferences('STDIO_TOKEN')).toHaveLength(1)

    // In-memory resolution delivers resolved values to a real child process and local HTTP server without touching mcp.json.
    const resolvedStdio = await store.resolveMcpServerSecrets(mcpConfig.mcpServers.github)
    expect(resolvedStdio.env).toEqual({
      GITHUB_TOKEN: 'stdio-secret-xyz',
      NATIVE_VAR: '${HOME}',
    })
    // Original object and disk file stay unmodified.
    expect(mcpConfig.mcpServers.github.env.GITHUB_TOKEN).toBe('${secret:STDIO_TOKEN}')
    expect(readFileSync(mcpPath, 'utf8')).not.toContain('stdio-secret-xyz')

    const { stdout } = await execFileAsync(resolvedStdio.command, resolvedStdio.args, {
      env: { ...process.env, ...resolvedStdio.env },
    })
    expect(stdout).toBe('stdio-secret-xyz')

    const resolvedHttp = await store.resolveMcpServerSecrets(mcpConfig.mcpServers.remote)
    expect(resolvedHttp.headers).toEqual({
      Authorization: 'Bearer http-secret-abc',
      'X-Cmd': '!token-helper',
    })
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(req.headers.authorization ?? '')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address() as { port: number }
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        headers: resolvedHttp.headers,
      })
      expect(await response.text()).toBe('Bearer http-secret-abc')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    expect(readFileSync(mcpPath, 'utf8')).not.toContain('http-secret-abc')

    // Delete referenced secret: allowed, and subsequent resolution raises MISSING_SECRET.
    await store.delete('STDIO_TOKEN')
    await expect(store.resolveMcpServerSecrets(mcpConfig.mcpServers.github)).rejects.toMatchObject({
      code: 'MISSING_SECRET',
      secretNames: ['STDIO_TOKEN'],
    })
  })

  it('never returns secret values through IPC api serialization, broadcasts, or activity descriptions', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    const broadcasts: unknown[] = []
    const store = createSecretsStore(() => dir, {
      crypto,
      onChanged: (state) => broadcasts.push(state),
    })

    const secretA = 'ipc-never-expose-alpha-111'
    const secretB = 'ipc-never-expose-beta-222'

    // IPC surface must not expose resolution or redaction helpers.
    expect(Object.keys(store.api).sort()).toEqual([
      'delete',
      'findReferences',
      'list',
      'replaceValue',
      'set',
      'updateDescription',
    ])

    const responses = [
      await store.api.set({ name: 'ALPHA', value: secretA, description: 'Alpha desc' }),
      await store.api.list(),
      await store.api.replaceValue({ name: 'ALPHA', value: secretB }),
      await store.api.updateDescription({ name: 'ALPHA', description: 'Alpha updated' }),
      await store.api.findReferences('ALPHA'),
      await store.api.delete('ALPHA'),
    ]

    const serializedAll = JSON.stringify({ responses, broadcasts })
    expect(serializedAll).not.toContain(secretA)
    expect(serializedAll).not.toContain(secretB)
    expect(serializedAll).not.toContain('valueEncrypted')
    expect(serializedAll).not.toContain('valuePlaintext')

    // Activity descriptions only record the secret name, never the value.
    const setDesc = describeCall('secrets.set', [{ name: 'ALPHA', value: secretA, description: 'desc' }], true)
    expect(setDesc?.detail).toBe('ALPHA')
    expect(JSON.stringify(setDesc)).not.toContain(secretA)

    const replaceDesc = describeCall('secrets.replaceValue', [{ name: 'ALPHA', value: secretB }], true)
    expect(replaceDesc?.detail).toBe('ALPHA')
    expect(JSON.stringify(replaceDesc)).not.toContain(secretB)

    const errDesc = describeCallError('secrets.set', [{ name: 'ALPHA', value: secretA }])
    expect(JSON.stringify(errDesc)).not.toContain(secretA)
  })

  it('redacts stored secret values from arbitrary text', async () => {
    const dir = makeTempDir()
    const { crypto } = makeFakeCrypto({ available: true })
    const store = createSecretsStore(() => dir, { crypto })

    await store.set('TOKEN_LONG', 'my-unique-token-value-123')
    await store.set('TOKEN_SHORT', 'my-unique')

    const redacted = await store.redactSecrets('stderr: failed with my-unique-token-value-123 and my-unique')
    expect(redacted).toBe('stderr: failed with [redacted] and [redacted]')
  })
})
