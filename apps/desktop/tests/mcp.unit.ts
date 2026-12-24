import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import {
  formatMcpToolLabel,
  isHttpMcpServerConfig,
  isMcpToolName,
  mcpServerNamespace,
  mcpToolBelongsToServer,
  prepareServerConfigForBotSession,
  sanitizeMcpServerConfigForPi,
  serverUsesOAuth,
} from '../src/shared/mcp'
import { activityLog, clearActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
  SessionMcpConfig,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry, classifyMcpToolMutating } from '../src/main/botToolRegistry'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import {
  createMcpService,
  MCP_CONFIG_FILENAME,
  MCP_META_FILENAME,
  resolvePiConfigValueWithSecrets,
  resolveServerConfigSecretsForPi,
} from '../src/main/mcp'
import { createMcpCliAdapter, McpCommandApiUnavailableError } from '../src/main/mcpCli'
import { mergeActiveToolsPreservingMcp } from '../src/main/piBackend'
import { createSecretsStore, type SecretCrypto } from '../src/main/secrets'

const tempDirs: string[] = []
const closeables: Array<() => void> = []

afterEach(async () => {
  for (const close of closeables.splice(0)) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
  clearActivity('bot')
  clearActivity('application')
})

async function makeTempDir(prefix = 'opengit-mcp-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMockCrypto(): SecretCrypto {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext) => Buffer.from(`enc:${plaintext}`, 'utf8'),
    decryptString: (ciphertext) => {
      const text = ciphertext.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('corrupt ciphertext')
      return text.slice(4)
    },
  }
}

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: false,
}

interface FakeSessionRecord {
  options: CreateChatSessionOptions
  mcpConfig: SessionMcpConfig | null
  reloadCalls: SessionMcpConfig[]
  busy: boolean
  emit: (event: AgentChatSessionEvent) => void
  toolInfo: Map<string, { label?: string; description?: string; annotations?: { readOnlyHint?: boolean } }>
}

function createFakeBackend(): {
  backend: AiBackend
  sessions: FakeSessionRecord[]
} {
  const sessions: FakeSessionRecord[] = []

  const backend: AiBackend = {
    listCatalogProviders: async () => [],
    listAvailableModels: async () => [TEST_MODEL],
    listChatModels: async () => [TEST_MODEL],
    resolveModel: async () => TEST_MODEL,
    complete: async () => ({ text: 'ok', model: TEST_MODEL }),
    runReadOnlyTask: async () => ({ text: 'ok', model: TEST_MODEL }),
    syncSettings: async () => undefined,
    shutdown: () => undefined,
    async createChatSession(options: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const record: FakeSessionRecord = {
        options,
        mcpConfig: options.mcp?.config ?? null,
        reloadCalls: [],
        busy: false,
        toolInfo: new Map(),
        emit(event) {
          for (const listener of listeners) listener(event)
        },
      }
      sessions.push(record)

      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get reasoningEffort() {
          return 'off' as const
        },
        get isStreaming() {
          return record.busy
        },
        get isCompacting() {
          return false
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
        async prompt() {
          record.busy = true
        },
        async steer() {
          // no-op
        },
        async abort() {
          record.busy = false
        },
        setModel: async () => TEST_MODEL,
        syncModel: async () => undefined,
        async reloadExtensions(nextMcpConfig) {
          if (nextMcpConfig) {
            record.mcpConfig = nextMcpConfig
            record.reloadCalls.push(nextMcpConfig)
          }
        },
        getToolInfo(toolName) {
          return record.toolInfo.get(toolName)
        },
        dispose() {
          record.busy = false
        },
      }
      return handle
    },
  }

  return { backend, sessions }
}

describe('MCP config sanitization, round-trip persistence, and metadata separation', () => {
  it('sanitizes Pi entries, strips opengit-only metadata, rejects auth.provider, and forces direct exposure for bots', () => {
    const stdio = sanitizeMcpServerConfigForPi({
      command: '  node ',
      args: ['server.js'],
      env: { API_KEY: '${secret:TOKEN}' },
      defaultForNewBots: false,
      exposure: 'codemode',
      toolExposure: { foo: 'hidden' },
    })
    expect(stdio).not.toHaveProperty('defaultForNewBots')
    expect(stdio).toMatchObject({ command: 'node', args: ['server.js'], env: { API_KEY: '${secret:TOKEN}' } })

    const forBot = prepareServerConfigForBotSession(stdio)
    expect(forBot.exposure).toBe('direct')
    expect(forBot.toolExposure).toBeUndefined()
    expect(forBot.enabled).toBe(true)

    expect(() =>
      sanitizeMcpServerConfigForPi({
        url: 'https://example.com/mcp',
        auth: { provider: 'anthropic' },
      }),
    ).toThrow(/auth\.provider/i)

    expect(() =>
      sanitizeMcpServerConfigForPi({
        command: 'node',
        url: 'https://example.com/mcp',
      }),
    ).toThrow(/cannot specify both/i)

    expect(serverUsesOAuth({ url: 'https://example.com/mcp' })).toBe(true)
    expect(serverUsesOAuth({ url: 'https://example.com/mcp', headers: { Authorization: 'Bearer abc' } })).toBe(false)
    expect(serverUsesOAuth({ command: 'node' })).toBe(false)
  })

  it('persists mcpServers in agent-runtime/mcp.json and defaultForNewBots separately in mcp-meta.json', async () => {
    const dir = await makeTempDir()
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = createSecretsStore(() => dir, { crypto: makeMockCrypto() })
    const mcp = createMcpService({
      dataDir: () => dir,
      agentDir: () => agentDir,
      secrets,
      openExternal: () => undefined,
    })

    const saved = await mcp.api.saveServer({
      name: 'docs-server',
      config: {
        url: 'https://docs.example.com/mcp',
        headers: { 'X-Client': 'opengit' },
        defaultForNewBots: false, // must be stripped from mcp.json
      },
    })
    expect(saved.name).toBe('docs-server')
    expect(saved.defaultForNewBots).toBe(true) // new server defaults to true
    expect(saved.usesOAuth).toBe(true)

    const rawMcpJson = JSON.parse(await fs.readFile(path.join(agentDir, MCP_CONFIG_FILENAME), 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(rawMcpJson.mcpServers['docs-server']).toEqual({
      url: 'https://docs.example.com/mcp',
      headers: { 'X-Client': 'opengit' },
    })
    expect(rawMcpJson.mcpServers['docs-server']).not.toHaveProperty('defaultForNewBots')

    const rawMeta = JSON.parse(await fs.readFile(path.join(dir, MCP_META_FILENAME), 'utf8')) as {
      defaultForNewBots: Record<string, boolean>
    }
    expect(rawMeta.defaultForNewBots['docs-server']).toBe(true)

    // Reject namespace collisions (`docs-server` vs `docs_server`).
    await expect(
      mcp.api.saveServer({
        name: 'docs_server',
        config: { command: 'node' },
      }),
    ).rejects.toThrow(/conflicts with existing server/i)

    // Toggle defaultForNewBots independently without rewriting mcp.json entries.
    const toggled = await mcp.api.setDefaultForNewBots('docs-server', false)
    expect(toggled.defaultForNewBots).toBe(false)
    expect(await mcp.defaultServerNamesForNewBots()).toEqual([])

    // Delete server cleans up both mcp.json and mcp-meta.json.
    const afterDelete = await mcp.api.deleteServer('docs-server')
    expect(afterDelete.servers).toEqual([])
    const metaAfterDelete = JSON.parse(await fs.readFile(path.join(dir, MCP_META_FILENAME), 'utf8')) as {
      defaultForNewBots: Record<string, boolean>
    }
    expect(metaAfterDelete.defaultForNewBots).toEqual({})
  })
})

describe('secret placeholder resolution for MCP configs (#97 integration)', () => {
  it('resolves ${secret:NAME} in memory, passes through ${VAR}/!cmd, escapes $ and leading !, and never leaks missing secrets', async () => {
    const dir = await makeTempDir()
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = createSecretsStore(() => dir, { crypto: makeMockCrypto() })
    await secrets.set('API_KEY', 'tok$100!bang')
    await secrets.set('BANG_FIRST', '!not-a-command')

    // Escapes `$` -> `$$` inside secret values while preserving `${ENV}` outside secrets.
    const combined = await resolvePiConfigValueWithSecrets('Bearer ${secret:API_KEY} ${OUTER_ENV}', secrets)
    expect(combined).toBe('Bearer tok$$100!bang ${OUTER_ENV}')

    // Leading `!` introduced by a secret is escaped as `$!` so Pi does not execute a shell command.
    const leadingBang = await resolvePiConfigValueWithSecrets('${secret:BANG_FIRST}', secrets)
    expect(leadingBang).toBe('$!not-a-command')

    // Pi-native `${VAR}` and `!command` pass through completely untouched.
    expect(await resolvePiConfigValueWithSecrets('${GITHUB_TOKEN}', secrets)).toBe('${GITHUB_TOKEN}')
    expect(await resolvePiConfigValueWithSecrets('!op read op://vault/token', secrets)).toBe('!op read op://vault/token')

    const resolvedCfg = await resolveServerConfigSecretsForPi(
      {
        url: 'https://api.example.com/mcp',
        headers: { Authorization: 'Bearer ${secret:API_KEY}' },
        oauth: { clientId: 'cid', clientSecret: '${secret:BANG_FIRST}' },
      },
      secrets,
    )
    expect(isHttpMcpServerConfig(resolvedCfg)).toBe(true)
    if (isHttpMcpServerConfig(resolvedCfg)) {
      expect(resolvedCfg.headers?.Authorization).toBe('Bearer tok$$100!bang')
      expect(resolvedCfg.oauth?.clientSecret).toBe('$!not-a-command')
    }

    // Missing secret produces a per-server config error without leaking any secret values.
    const mcp = createMcpService({
      dataDir: () => dir,
      agentDir: () => agentDir,
      secrets,
      openExternal: () => undefined,
    })
    await mcp.api.saveServer({
      name: 'good',
      config: { command: 'node', env: { KEY: '${secret:API_KEY}' } },
    })
    await mcp.api.saveServer({
      name: 'missing',
      config: { command: 'node', env: { KEY: '${secret:DOES_NOT_EXIST}' } },
    })

    const resolvedForBot = await mcp.resolveBotMcpConfig(['good', 'missing'])
    expect(resolvedForBot.servers.map((s) => s.name)).toEqual(['good'])
    expect(resolvedForBot.errors.join('\n')).toContain('DOES_NOT_EXIST')
    expect(resolvedForBot.errors.join('\n')).not.toContain('tok$100!bang')

    // Disk mcp.json still holds placeholders, never resolved secret values.
    const onDisk = await fs.readFile(path.join(agentDir, MCP_CONFIG_FILENAME), 'utf8')
    expect(onDisk).toContain('${secret:API_KEY}')
    expect(onDisk).not.toContain('tok$100!bang')
  })
})

describe('bot tool policy, active-tool preservation, and mutating classification for MCP', () => {
  it('admits assigned mcp__* and resource tools, blocks unassigned/unknown ones, and classifies mutating calls', () => {
    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()

    const assigned = new Set(['my-server'])
    const metadataMap = new Map([
      ['mcp__my_server__read_item', { label: 'my-server/read_item', annotations: { readOnlyHint: true } }],
      ['mcp__my_server__write_item', { label: 'my-server/write_item', annotations: { readOnlyHint: false } }],
      ['mcp__my_server__mystery_op', { label: 'my-server/mystery_op' }],
    ])

    // Assigned read-only MCP tool: allowed, no approval, not mutating.
    const readRes = registry.evaluatePolicy('mcp__my_server__read_item', { id: 1 }, {
      botId: 'bot-1',
      assignedMcpServers: assigned,
      getMcpToolMetadata: (n) => metadataMap.get(n),
    })
    expect(readRes).toEqual({
      decision: 'allow',
      category: 'mcp',
      effectiveApproval: 'none',
      mutating: false,
    })

    // Assigned mutating MCP tool: allowed, no approval, mutating = true.
    const writeRes = registry.evaluatePolicy('mcp__my_server__write_item', { id: 1 }, {
      botId: 'bot-1',
      assignedMcpServers: assigned,
      getMcpToolMetadata: (n) => metadataMap.get(n),
    })
    expect(writeRes).toEqual({
      decision: 'allow',
      category: 'mcp',
      effectiveApproval: 'none',
      mutating: true,
    })

    // Assigned MCP tool with missing/unknown readOnlyHint -> treated as mutating.
    const unknownRes = registry.evaluatePolicy('mcp__my_server__mystery_op', {}, {
      botId: 'bot-1',
      assignedMcpServers: assigned,
      getMcpToolMetadata: (n) => metadataMap.get(n),
    })
    expect(unknownRes).toEqual({
      decision: 'allow',
      category: 'mcp',
      effectiveApproval: 'none',
      mutating: true,
    })

    // Unassigned server tool -> blocked with clear reason.
    const blockedRes = registry.evaluatePolicy('mcp__other_server__do_thing', {}, {
      botId: 'bot-1',
      assignedMcpServers: assigned,
    })
    expect(blockedRes.decision).toBe('block')
    if (blockedRes.decision === 'block') {
      expect(blockedRes.category).toBe('mcp')
      expect(blockedRes.reason).toMatch(/not enabled or assigned/i)
    }

    // Resource tools allowed for assigned servers (read-only), blocked when unassigned or targeting another server.
    expect(
      registry.evaluatePolicy('list_mcp_resources', {}, { botId: 'bot-1', assignedMcpServers: assigned }),
    ).toEqual({ decision: 'allow', category: 'mcp', effectiveApproval: 'none', mutating: false })
    expect(
      registry.evaluatePolicy(
        'read_mcp_resource',
        { server: 'my-server', uri: 'file:///a' },
        { botId: 'bot-1', assignedMcpServers: assigned },
      ),
    ).toEqual({ decision: 'allow', category: 'mcp', effectiveApproval: 'none', mutating: false })
    expect(
      registry.evaluatePolicy(
        'read_mcp_resource',
        { server: 'unassigned', uri: 'file:///a' },
        { botId: 'bot-1', assignedMcpServers: assigned },
      ).decision,
    ).toBe('block')
    expect(
      registry.evaluatePolicy('list_mcp_resources', {}, { botId: 'bot-1', assignedMcpServers: new Set() }).decision,
    ).toBe('block')

    // Helpers & labels.
    expect(isMcpToolName('mcp__my_server__read_item')).toBe(true)
    expect(isMcpToolName('read_mcp_resource')).toBe(true)
    expect(isMcpToolName('read')).toBe(false)
    expect(mcpServerNamespace('my-server')).toBe('mcp__my_server')
    expect(mcpToolBelongsToServer('mcp__my_server__read_item', 'my-server')).toBe(true)
    expect(mcpToolBelongsToServer('mcp__other__read_item', 'my-server')).toBe(false)
    expect(classifyMcpToolMutating('list_mcp_resources')).toBe(false)
    expect(classifyMcpToolMutating('mcp__a__b', { annotations: { readOnlyHint: true } })).toBe(false)
    expect(classifyMcpToolMutating('mcp__a__b', { annotations: { readOnlyHint: false } })).toBe(true)
    expect(classifyMcpToolMutating('mcp__a__b')).toBe(true)
    expect(formatMcpToolLabel('mcp__my_server__read_item', { label: 'my-server/read_item' })).toBe(
      'my-server/read_item',
    )
    expect(registry.summarizeTool('mcp__my_server__read_item', { query: 'abc' }, { label: 'my-server/read_item' })).toContain(
      'my-server/read_item',
    )
  })

  it('preserves active mcp__* and MCP resource tools across shell-tool and tool-mode updates', () => {
    const activeWithMcp = [
      'read',
      'bash',
      'edit',
      'write',
      'mcp__docs__search',
      'mcp__docs__mutate',
      'list_mcp_resources',
      'read_mcp_resource',
    ]

    // Normal mode swap bash -> powershell keeps all MCP tools.
    const swapped = mergeActiveToolsPreservingMcp(['read', 'powershell', 'edit', 'write'], activeWithMcp)
    expect(swapped).toEqual([
      'read',
      'powershell',
      'edit',
      'write',
      'mcp__docs__search',
      'mcp__docs__mutate',
      'list_mcp_resources',
      'read_mcp_resource',
    ])

    // Read-only mode filter preserves resource tools and readOnlyHint: true MCP tools only.
    const readOnlyMerged = mergeActiveToolsPreservingMcp(['read', 'grep', 'find', 'ls'], activeWithMcp, {
      allowMcpTool: (name) => name === 'list_mcp_resources' || name === 'read_mcp_resource' || name === 'mcp__docs__search',
    })
    expect(readOnlyMerged).toEqual([
      'read',
      'grep',
      'find',
      'ls',
      'mcp__docs__search',
      'list_mcp_resources',
      'read_mcp_resource',
    ])
  })
})

describe('mcpCli adapter feature detection and error handling', () => {
  it('detects the installed Pi SDK MCP command module and handles missing/changed internals cleanly', async () => {
    const realAdapter = createMcpCliAdapter()
    expect(await realAdapter.isAvailable()).toBe(true)

    const missingEntryAdapter = createMcpCliAdapter({
      resolveSdkEntry: () => {
        throw new Error('module not found')
      },
    })
    expect(await missingEntryAdapter.isAvailable()).toBe(false)
    await expect(missingEntryAdapter.runCommand(['list'], { agentDir: '/tmp', cwd: '/tmp' })).rejects.toThrow(
      McpCommandApiUnavailableError,
    )
    await expect(missingEntryAdapter.runCommand(['list'], { agentDir: '/tmp', cwd: '/tmp' })).rejects.toThrow(
      /MCP command API unavailable/,
    )

    const missingExportAdapter = createMcpCliAdapter({
      resolveSdkEntry: () => '/fake/dist/index.js',
      importModule: async () => ({ notRunMcpCommand: true }),
    })
    expect(await missingExportAdapter.isAvailable()).toBe(false)
    await expect(missingExportAdapter.listStatuses({ agentDir: '/tmp', cwd: '/tmp' })).rejects.toThrow(
      /MCP command API unavailable/,
    )

    // Mocked list --json parsing.
    const mockAdapter = createMcpCliAdapter({
      resolveSdkEntry: () => '/fake/dist/index.js',
      importModule: async (modulePath) => {
        if (modulePath.endsWith('cli.js')) {
          return {
            runMcpCommand: async (_args: string[], opts: { log?: (line: string) => void }) => {
              opts.log?.(
                JSON.stringify({
                  servers: [
                    { name: 'alpha', enabled: true, state: 'connected', tools: ['ping'], resources: true },
                    { name: 'beta', enabled: true, state: 'needs-auth', tools: [] },
                  ],
                  errors: [],
                }),
              )
              return 0
            },
          }
        }
        return {}
      },
    })
    const listed = await mockAdapter.listStatuses({ agentDir: '/tmp', cwd: '/tmp' })
    expect(listed.servers).toEqual([
      { name: 'alpha', enabled: true, state: 'connected', tools: ['ping'], hasResources: true },
      { name: 'beta', enabled: true, state: 'needs-auth', tools: [] },
    ])
  })
})

describe('schema v11 migration, defaultForNewBots seeding, sub-bot inheritance, live reload, and activity auditing', () => {
  it('migrates v10 bots.sqlite to v11 adding nullable mcp_servers defaulting existing rows to empty array', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 10) })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread, pinned)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0)`,
      )
      .run('existing-v10', 'Existing Bot', 1000, 1000, 'Old bot')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(12)
    expect(db.getBot('existing-v10')?.mcpServers).toEqual([])

    const check = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(check, 'bots', 'mcp_servers')).toBe(true)
      const row = check.prepare('SELECT mcp_servers FROM bots WHERE id = ?').get('existing-v10') as {
        mcp_servers: string | null
      }
      expect(row.mcp_servers).toBeNull()
    } finally {
      check.close()
    }

    db.updateBot('existing-v10', { mcpServers: ['alpha', 'beta', 'alpha'], updatedAt: 2000 })
    expect(db.getBot('existing-v10')?.mcpServers).toEqual(['alpha', 'beta'])
  })

  it('seeds defaultForNewBots on creation, leaves existing bots unchanged, inherits parent selection for sub-bots, reloads idle/deferred live sessions, and audits mutating MCP calls', async () => {
    const dir = await makeTempDir()
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = createSecretsStore(() => dir, { crypto: makeMockCrypto() })
    const { backend, sessions } = createFakeBackend()

    let botsHandle: ReturnType<typeof createBotsApi> | null = null
    const mcp = createMcpService({
      dataDir: () => dir,
      agentDir: () => agentDir,
      secrets,
      openExternal: () => undefined,
      onConfigChanged: (reason) => {
        void botsHandle?.reloadMcpForBots(reason)
      },
    })
    botsHandle = createBotsApi({
      backend,
      dataDir: () => dir,
      mcp,
      emitEvent: () => undefined,
    })
    closeables.push(() => {
      botsHandle?.shutdown()
      mcp.shutdown()
    })

    // Add servers: `srv-default` (defaultForNewBots = true), `srv-optin` (false), `srv-disabled` (disabled).
    await mcp.api.saveServer({
      name: 'srv-default',
      config: { command: 'node', args: ['a.js'] },
      defaultForNewBots: true,
    })
    await mcp.api.saveServer({
      name: 'srv-optin',
      config: { command: 'node', args: ['b.js'] },
      defaultForNewBots: false,
    })
    await mcp.api.saveServer({
      name: 'srv-disabled',
      config: { command: 'node', args: ['c.js'], enabled: false },
      defaultForNewBots: true,
    })

    // New top-level bot gets only enabled servers with defaultForNewBots = true.
    const parent = await botsHandle.api.create({ name: 'Parent Bot', profile: 'Coordinator' })
    expect(parent.mcpServers).toEqual(['srv-default'])

    // Adding a new default server or toggling flags does NOT alter existing bots.
    await mcp.api.saveServer({
      name: 'srv-later',
      config: { command: 'node', args: ['d.js'] },
      defaultForNewBots: true,
    })
    await mcp.api.setDefaultForNewBots('srv-default', false)
    const listedBefore = await botsHandle.api.list()
    expect(listedBefore.bots.find((b) => b.id === parent.id)?.mcpServers).toEqual(['srv-default'])

    // Give parent custom selection `['srv-optin']` and verify sub-bot inherits parent's selection (not global defaults `['srv-later']`).
    await botsHandle.api.update(parent.id, { mcpServers: ['srv-optin'] })
    const child = await botsHandle.api.create({
      name: 'Child Bot',
      profile: 'Sub worker',
      parentBotId: parent.id,
    })
    expect(child.mcpServers).toEqual(['srv-optin'])

    // Start live session for parent by sending a prompt.
    await botsHandle.api.prompt(parent.id, 'Hello')
    expect(sessions).toHaveLength(1)
    const liveSession = sessions[0]
    expect(liveSession.mcpConfig?.servers.map((s) => s.name)).toEqual(['srv-optin'])

    // Register mock tool metadata on the fake handle to test mutating vs read-only activity logging.
    liveSession.toolInfo.set('mcp__srv_optin__read_data', {
      label: 'srv-optin/read_data',
      annotations: { readOnlyHint: true },
    })
    liveSession.toolInfo.set('mcp__srv_optin__write_data', {
      label: 'srv-optin/write_data',
      annotations: { readOnlyHint: false },
    })

    // 1) Read-only MCP tool call -> allowed, NOT logged in activity log.
    const readDecision = await liveSession.options.beforeToolCall({
      toolCallId: 'call-read',
      toolName: 'mcp__srv_optin__read_data',
      input: { q: 'status' },
    })
    expect(readDecision).toBeUndefined()
    liveSession.emit({ type: 'tool_start', id: 'call-read', name: 'mcp__srv_optin__read_data', summary: 'srv-optin/read_data' })
    liveSession.emit({ type: 'tool_end', id: 'call-read', isError: false, output: 'ok', durationMs: 12 })

    // 2) Mutating MCP tool call -> allowed, IS logged in activity log under `scope: 'bot'`.
    const writeDecision = await liveSession.options.beforeToolCall({
      toolCallId: 'call-write',
      toolName: 'mcp__srv_optin__write_data',
      input: { key: 'x' },
    })
    expect(writeDecision).toBeUndefined()
    liveSession.emit({ type: 'tool_start', id: 'call-write', name: 'mcp__srv_optin__write_data', summary: 'srv-optin/write_data' })
    liveSession.emit({ type: 'tool_end', id: 'call-write', isError: false, output: 'saved', durationMs: 25 })

    // 3) Unassigned server tool -> blocked with clear reason.
    const blockedDecision = await liveSession.options.beforeToolCall({
      toolCallId: 'call-blocked',
      toolName: 'mcp__srv_default__secret_op',
      input: {},
    })
    expect(blockedDecision?.block).toBe(true)
    expect(blockedDecision?.reason).toMatch(/not enabled or assigned/i)

    const botEntries = activityLog('bot')
    expect(botEntries.some((e) => e.label.includes('srv-optin/write_data'))).toBe(true)
    expect(botEntries.some((e) => e.label.includes('srv-optin/read_data'))).toBe(false)

    // While busy: updating assignment defers reload until turn settles!
    expect(liveSession.busy).toBe(true)
    await botsHandle.api.update(parent.id, { mcpServers: ['srv-optin', 'srv-later'] })
    expect(liveSession.reloadCalls).toHaveLength(0)

    // Settling the turn flushes the deferred MCP reload.
    liveSession.busy = false
    liveSession.emit({ type: 'settled', aborted: false } as AgentChatEvent)
    await vi.waitFor(() => {
      expect(liveSession.reloadCalls).toHaveLength(1)
    })
    expect(liveSession.reloadCalls[0].servers.map((s) => s.name).sort()).toEqual(['srv-later', 'srv-optin'])

    // When idle: updating assignment reloads immediately!
    await botsHandle.api.update(parent.id, { mcpServers: [] })
    expect(liveSession.reloadCalls).toHaveLength(2)
    expect(liveSession.reloadCalls[1].servers).toEqual([])
  })
})
