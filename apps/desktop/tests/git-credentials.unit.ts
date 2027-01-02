import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBashTool } from '@earendil-works/pi-coding-agent'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  applyGitCredentials,
  currentCredentialEnv,
  setGitCredentialSource,
  withdrawGitCredential,
  withoutCredentialEnv,
} from '../src/main/gitCredentials'

const spawnPtyMock = vi.fn((..._args: unknown[]) => ({
  pid: 4242,
  onData: vi.fn(),
  onExit: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
  kill: vi.fn(),
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  app: { getPath: () => tmpdir() },
  clipboard: { readImage: () => ({ isEmpty: () => true }) },
}))

vi.mock('node-pty', () => ({
  spawn: (...args: unknown[]) => spawnPtyMock(...args),
}))

vi.mock('../src/main/agentStatus', () => ({
  openAgentStatus: vi.fn(async () => ({ env: { OPENGIT_AGENT_STATUS: 'ready' } })),
  closeAgentStatus: vi.fn(),
}))

const { buildTerminalEnv, createTerminalApi } = await import('../src/main/terminal')

const githubGrant = { url: 'https://github.com', username: 'ada', token: 'gho_secret_45' }
const gheGrant = { url: 'https://ghe.example.com', username: 'ada-work', token: 'ghp_work_45' }
const azureGrant = { url: 'https://dev.azure.com/acme', username: 'pat', token: 'azp_acme_45', auth: 'basic' as const, useHttpPath: true }

const noopSetEnv = (): void => undefined

/** Snapshot keys in `process.env` that credential injection may touch, so tests always restore them. */
function snapshotCredentialKeys(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {}
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_CONFIG_') || key.startsWith('OPENGIT_GIT_')) {
      snap[key] = process.env[key]
    }
  }
  return snap
}

function restoreCredentialKeys(snap: Record<string, string | undefined>): void {
  for (const key of Object.keys(process.env)) {
    if ((key.startsWith('GIT_CONFIG_') || key.startsWith('OPENGIT_GIT_')) && !(key in snap)) {
      delete process.env[key]
    }
  }
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

describe('currentCredentialEnv and process.env mirroring', () => {
  const initialEnv = snapshotCredentialKeys()

  afterEach(() => {
    setGitCredentialSource('github', [], noopSetEnv)
    setGitCredentialSource('azure', [], noopSetEnv)
    applyGitCredentials([], noopSetEnv)
    restoreCredentialKeys(initialEnv)
    spawnPtyMock.mockClear()
  })

  it('returns an empty object when no grants are active and returns a defensive copy without undefined values', () => {
    applyGitCredentials([], noopSetEnv, {})
    expect(currentCredentialEnv()).toEqual({})

    // Even with an inherited GIT_CONFIG_COUNT, no active grants means an empty credential env.
    applyGitCredentials([], noopSetEnv, { GIT_CONFIG_COUNT: '2' })
    expect(currentCredentialEnv()).toEqual({})

    applyGitCredentials([githubGrant], noopSetEnv, {})
    const first = currentCredentialEnv()
    expect(first.OPENGIT_GIT_USERNAME_0).toBe('ada')
    expect(first.OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
    expect(first.GIT_CONFIG_COUNT).toBe('2')
    expect(Object.values(first).every((v) => typeof v === 'string')).toBe(true)

    // Mutating the returned copy does not mutate internal state.
    first.OPENGIT_GIT_TOKEN_0 = 'tampered'
    expect(currentCredentialEnv().OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
  })

  it('does not mutate process.env when called with an explicit inherited object', () => {
    delete process.env.GIT_CONFIG_COUNT
    delete process.env.OPENGIT_GIT_TOKEN_0

    applyGitCredentials([githubGrant], noopSetEnv, {})
    expect('GIT_CONFIG_COUNT' in process.env).toBe(false)
    expect('OPENGIT_GIT_TOKEN_0' in process.env).toBe(false)
    expect(currentCredentialEnv().OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
  })

  it('mirrors grants into process.env on sign-in, keeps indices clean across providers, withdraws one token, and deletes all vars on sign-out', () => {
    delete process.env.GIT_CONFIG_COUNT

    setGitCredentialSource('github', [githubGrant], noopSetEnv)
    expect(process.env.GIT_CONFIG_COUNT).toBe('2')
    expect(process.env.GIT_CONFIG_KEY_0).toBe('credential.https://github.com.helper')
    expect(process.env.GIT_CONFIG_VALUE_1).toContain('$OPENGIT_GIT_TOKEN_0')
    expect(process.env.GIT_CONFIG_VALUE_1).not.toContain('gho_secret_45')
    expect(process.env.OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')

    // Adding a second provider computes against the un-injected baseline (no duplicate indices).
    setGitCredentialSource('azure', [azureGrant], noopSetEnv)
    expect(process.env.GIT_CONFIG_COUNT).toBe('5')
    expect(process.env.GIT_CONFIG_KEY_0).toBe('credential.https://dev.azure.com.useHttpPath')
    expect(process.env.GIT_CONFIG_KEY_5).toBeUndefined()
    expect(process.env.OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
    expect(process.env.OPENGIT_GIT_TOKEN_1).toBe('azp_acme_45')

    // Withdrawing one token removes only its entries from process.env and keeps the other provider.
    expect(withdrawGitCredential('azp_acme_45')).toBe(true)
    expect(process.env.GIT_CONFIG_COUNT).toBe('2')
    expect(process.env.OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
    expect('OPENGIT_GIT_TOKEN_1' in process.env).toBe(false)
    expect('GIT_CONFIG_KEY_2' in process.env).toBe(false)

    // Signing out removes every injected key (deleted, never the literal string "undefined").
    setGitCredentialSource('github', [], noopSetEnv)
    expect('GIT_CONFIG_COUNT' in process.env).toBe(false)
    expect('GIT_CONFIG_KEY_0' in process.env).toBe(false)
    expect('GIT_CONFIG_VALUE_0' in process.env).toBe(false)
    expect('OPENGIT_GIT_USERNAME_0' in process.env).toBe(false)
    expect('OPENGIT_GIT_TOKEN_0' in process.env).toBe(false)
    expect(currentCredentialEnv()).toEqual({})
  })

  it('preserves pre-existing GIT_CONFIG_* entries in process.env and restores GIT_CONFIG_COUNT on sign-out', () => {
    process.env.GIT_CONFIG_COUNT = '1'
    process.env.GIT_CONFIG_KEY_0 = 'user.name'
    process.env.GIT_CONFIG_VALUE_0 = 'Preexisting User'

    setGitCredentialSource('github', [githubGrant], noopSetEnv)
    expect(process.env.GIT_CONFIG_COUNT).toBe('3')
    expect(process.env.GIT_CONFIG_KEY_0).toBe('user.name')
    expect(process.env.GIT_CONFIG_VALUE_0).toBe('Preexisting User')
    expect(process.env.GIT_CONFIG_KEY_1).toBe('credential.https://github.com.helper')

    // Adding a second GitHub grant stays anchored at index 1, not index 3.
    setGitCredentialSource('github', [githubGrant, gheGrant], noopSetEnv)
    expect(process.env.GIT_CONFIG_COUNT).toBe('5')
    expect(process.env.GIT_CONFIG_KEY_3).toBe('credential.https://ghe.example.com.helper')

    // withoutCredentialEnv strips injected vars and restores original GIT_CONFIG_COUNT without mutating process.env.
    const stripped = withoutCredentialEnv(process.env)
    expect(stripped.GIT_CONFIG_COUNT).toBe('1')
    expect(stripped.GIT_CONFIG_KEY_0).toBe('user.name')
    expect('GIT_CONFIG_KEY_1' in stripped).toBe(false)
    expect('OPENGIT_GIT_TOKEN_0' in stripped).toBe(false)
    expect(process.env.GIT_CONFIG_COUNT).toBe('5')

    // Sign-out restores GIT_CONFIG_COUNT to '1' and leaves index 0 untouched.
    setGitCredentialSource('github', [], noopSetEnv)
    expect(process.env.GIT_CONFIG_COUNT).toBe('1')
    expect(process.env.GIT_CONFIG_KEY_0).toBe('user.name')
    expect('GIT_CONFIG_KEY_1' in process.env).toBe(false)
    expect(currentCredentialEnv()).toEqual({})
  })
})

describe('terminal spawn environment', () => {
  const initialEnv = snapshotCredentialKeys()
  let cwd = ''

  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'opengit-term-cred-'))
  })

  afterAll(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  afterEach(() => {
    setGitCredentialSource('github', [], noopSetEnv)
    applyGitCredentials([], noopSetEnv)
    restoreCredentialKeys(initialEnv)
    spawnPtyMock.mockClear()
  })

  it('buildTerminalEnv merges base, credentials, and status env while omitting undefined values', () => {
    const env = buildTerminalEnv(
      { PATH: '/usr/bin', UNSET_BASE: undefined },
      { GIT_CONFIG_COUNT: '2', OPENGIT_GIT_TOKEN_0: 'tok', UNSET_CRED: undefined },
      { OPENGIT_AGENT_STATUS: 'ready' },
    )
    expect(env).toEqual({
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '2',
      OPENGIT_GIT_TOKEN_0: 'tok',
      OPENGIT_AGENT_STATUS: 'ready',
    })
    expect('UNSET_BASE' in env).toBe(false)
    expect('UNSET_CRED' in env).toBe(false)
    expect('AGY_CLI_DISABLE_AUTO_UPDATE' in env).toBe(false)

    const agyEnv = buildTerminalEnv(
      { PATH: '/usr/bin' },
      {},
      { OPENGIT_AGENT_STATUS: 'ready' },
      { harnessId: 'antigravity' },
    )
    expect(agyEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(agyEnv.OPENGIT_AGENT_HARNESS).toBe('antigravity')

    const claudeEnv = buildTerminalEnv(
      { PATH: '/usr/bin' },
      {},
      { OPENGIT_AGENT_STATUS: 'ready' },
      { harnessId: 'claude' },
    )
    expect('AGY_CLI_DISABLE_AUTO_UPDATE' in claudeEnv).toBe(false)
    expect(claudeEnv.OPENGIT_AGENT_HARNESS).toBe('claude')

    // Plain and custom terminals must explicitly clear any inherited OPENGIT_AGENT_HARNESS from process.env/base.
    const plainEnv = buildTerminalEnv(
      { PATH: '/usr/bin', OPENGIT_AGENT_HARNESS: 'pi' },
      {},
      { OPENGIT_AGENT_NOTE: '/tmp/n.json' },
    )
    expect('OPENGIT_AGENT_HARNESS' in plainEnv).toBe(false)

    const customEnv = buildTerminalEnv(
      { PATH: '/usr/bin', OPENGIT_AGENT_HARNESS: 'pi' },
      {},
      { OPENGIT_AGENT_NOTE: '/tmp/n.json' },
      { harnessId: 'custom' },
    )
    expect('OPENGIT_AGENT_HARNESS' in customEnv).toBe(false)

    // Known harness overrides any stale inherited OPENGIT_AGENT_HARNESS from base.
    const overriddenEnv = buildTerminalEnv(
      { PATH: '/usr/bin', OPENGIT_AGENT_HARNESS: 'antigravity' },
      {},
      { OPENGIT_AGENT_NOTE: '/tmp/n.json', OPENGIT_AGENT_HARNESS: 'pi' },
      { harnessId: 'pi' },
    )
    expect(overriddenEnv.OPENGIT_AGENT_HARNESS).toBe('pi')
  })

  it('injects AGY_CLI_DISABLE_AUTO_UPDATE=1 for Antigravity terminal launches and forwards PTY output to cliAgents.handleTerminalData', async () => {
    const prevDisableAutoUpdate = process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
    try {
      const receivedChunks: Array<{ id: string; chunk: string }> = []
      const dataCallbacks: Array<(data: string) => void> = []
      spawnPtyMock.mockImplementationOnce(() => ({
        pid: 4242,
        onData: vi.fn((cb: (data: string) => void) => {
          dataCallbacks.push(cb)
        }),
        onExit: vi.fn(),
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
      }))
      const { api } = createTerminalApi({
        cliAgents: {
          registerTerminalContext: () => undefined,
          createFromTerminal: () => null,
          resumeFromTerminal: () => null,
          handleTerminalData: (id, chunk) => {
            receivedChunks.push({ id, chunk })
          },
          handleTerminalClosed: () => undefined,
        },
      })

      const handle = await api.open(cwd, undefined, { harnessId: 'antigravity' })
      const agySpawnEnv = (spawnPtyMock.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env
      expect(agySpawnEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')

      dataCallbacks[0]?.('Grant requested permission?\r\ntool:update_steps\r\n')
      expect(receivedChunks).toEqual([{ id: handle.id, chunk: 'Grant requested permission?\r\ntool:update_steps\r\n' }])

      // Non-antigravity agent launch must not inject AGY_CLI_DISABLE_AUTO_UPDATE.
      await api.open(cwd, undefined, { harnessId: 'claude' })
      const claudeSpawnEnv = (spawnPtyMock.mock.calls[1] as unknown as [string, string[], { env: Record<string, string> }])[2].env
      expect('AGY_CLI_DISABLE_AUTO_UPDATE' in claudeSpawnEnv).toBe(false)
    } finally {
      if (prevDisableAutoUpdate === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE
      else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = prevDisableAutoUpdate
    }
  })

  it('passes active credentials to newly opened terminals and removes them for terminals opened after sign-out', async () => {
    delete process.env.GIT_CONFIG_COUNT
    const { api } = createTerminalApi()

    // Terminal opened before sign-in keeps its spawn-time snapshot (no credentials).
    await api.open(cwd)
    const beforeEnv = (spawnPtyMock.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env
    expect('OPENGIT_GIT_TOKEN_0' in beforeEnv).toBe(false)
    expect('GIT_CONFIG_COUNT' in beforeEnv).toBe(false)
    expect(beforeEnv.OPENGIT_AGENT_STATUS).toBe('ready')

    // Sign in: newly opened terminal gets the grant; earlier snapshot is unchanged.
    setGitCredentialSource('github', [githubGrant], noopSetEnv)
    await api.open(cwd)
    const duringEnv = (spawnPtyMock.mock.calls[1] as unknown as [string, string[], { env: Record<string, string> }])[2].env
    expect(duringEnv.OPENGIT_GIT_TOKEN_0).toBe('gho_secret_45')
    expect(duringEnv.GIT_CONFIG_COUNT).toBe('2')
    expect('OPENGIT_GIT_TOKEN_0' in beforeEnv).toBe(false)

    // Sign out: newly opened terminal no longer receives the grant, and no key is "undefined".
    setGitCredentialSource('github', [], noopSetEnv)
    await api.open(cwd)
    const afterEnv = (spawnPtyMock.mock.calls[2] as unknown as [string, string[], { env: Record<string, string> }])[2].env
    expect('OPENGIT_GIT_TOKEN_0' in afterEnv).toBe(false)
    expect('GIT_CONFIG_COUNT' in afterEnv).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('agent chat bash tool inheritance with real git', () => {
  const initialEnv = snapshotCredentialKeys()
  let home = ''
  const fallbackConfig = '[credential]\n\thelper = "!f() { cat >/dev/null; echo username=mine; echo password=from-my-keychain; }; f"\n'

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'opengit-pi-cred-'))
    writeFileSync(join(home, '.gitconfig'), fallbackConfig)
  })

  afterAll(() => {
    rmSync(home, { recursive: true, force: true })
  })

  afterEach(() => {
    setGitCredentialSource('github', [], noopSetEnv)
    applyGitCredentials([], noopSetEnv)
    restoreCredentialKeys(initialEnv)
  })

  const fillViaBash = async (host: string): Promise<Record<string, string>> => {
    const bashTool = createBashTool(home)
    const command = [
      `printf 'protocol=https\\nhost=%s\\n\\n' ${JSON.stringify(host)} | env -u GIT_CONFIG_GLOBAL -u GIT_CONFIG_SYSTEM -u GIT_CONFIG_PARAMETERS -u GIT_DIR -u GIT_WORK_TREE`,
      `HOME=${JSON.stringify(home)}`,
      `XDG_CONFIG_HOME=${JSON.stringify(join(home, '.config'))}`,
      `GIT_CONFIG_NOSYSTEM=1`,
      `GIT_TERMINAL_PROMPT=0`,
      `GCM_INTERACTIVE=never`,
      `GIT_ASKPASS=''`,
      `SSH_ASKPASS=''`,
      `git credential fill`,
    ].join(' ')
    const result = await bashTool.execute('call-1', { command })
    const text = result.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim()
    return Object.fromEntries(text.split('\n').filter(Boolean).map((line) => line.split('=', 2) as [string, string]))
  }

  it('uses mirrored credentials for matching hosts, falls back for other hosts, drops them after sign-out, and never modifies .gitconfig', async () => {
    delete process.env.GIT_CONFIG_COUNT

    setGitCredentialSource('github', [githubGrant], noopSetEnv)
    expect(await fillViaBash('github.com')).toMatchObject({ username: 'ada', password: 'gho_secret_45' })
    expect(await fillViaBash('other.example.com')).toMatchObject({ username: 'mine', password: 'from-my-keychain' })

    // After sign-out, even github.com falls back to the user's own helper.
    setGitCredentialSource('github', [], noopSetEnv)
    expect(await fillViaBash('github.com')).toMatchObject({ username: 'mine', password: 'from-my-keychain' })

    // The user's .gitconfig is never touched.
    expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toBe(fallbackConfig)
  })
})
