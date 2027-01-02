import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  sanitizeToolArgsForPersistence,
  serializeToolRawArgs,
  toolInput,
  toolSummary,
} from '../src/shared/agentChat'
import { renderBotAgentsMd } from '../src/shared/bots'
import { activityLog, clearActivity } from '../src/main/activity'
import {
  ADMIN_BOT_TOOL_NAMES,
  registerAdminBotTools,
  sanitizeMcpServerConfigForAdminOutput,
  validateAdminMcpServerConfigSecrets,
} from '../src/main/botAdminTools'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { createCliAgentTemplatesService } from '../src/main/cliAgentTemplates'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createMcpService } from '../src/main/mcp'
import { createSecretsStore } from '../src/main/secrets'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import type { McpHttpServerConfig } from '../src/shared/mcp'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'opengit-admin-access-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearActivity('bot')
  clearActivity('application')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeFakeSecretsStore(dir: string) {
  return createSecretsStore(() => dir, {
    includeDefaultMcpReferenceFinder: false,
    crypto: {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    },
  })
}

function makeFakeAiBackend(): {
  backend: AiBackend
  createdToolSets: Array<{ botId?: string; activeTools: string[]; customToolNames: string[] }>
} {
  const createdToolSets: Array<{ botId?: string; activeTools: string[]; customToolNames: string[] }> = []
  const fakeModel = {
    provider: 'openai',
    id: 'gpt-test',
    name: 'GPT Test',
    providerName: 'OpenAI',
    images: false,
    reasoning: false,
    reasoningLevels: ['off' as const],
  }
  const backend = {
    listModels: () => [fakeModel],
    listChatModels: async () => [fakeModel],
    listAvailableModels: async () => [fakeModel],
    resolveModel: async () => fakeModel,
    defaultModel: () => fakeModel,
    updateSettings: () => undefined,
    createChatSession: async (opts: {
      sessionId?: string
      toolSet?: { activeTools: string[]; customTools: Array<{ name: string }> }
    }) => {
      createdToolSets.push({
        botId: opts.sessionId,
        activeTools: [...(opts.toolSet?.activeTools ?? [])],
        customToolNames: (opts.toolSet?.customTools ?? []).map((t) => t.name),
      })
      let streaming = false
      const listeners = new Set<(e: AgentChatSessionEvent) => void>()
      const handle: AgentChatSessionHandle = {
        sessionFile: path.join(os.tmpdir(), `${opts.sessionId ?? 'sess-1'}.jsonl`),
        model: fakeModel,
        reasoningEffort: 'off',
        get isStreaming() {
          return streaming
        },
        isCompacting: false,
        subscribe: (cb: (e: AgentChatSessionEvent) => void) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
        prompt: async () => {
          streaming = true
          try {
            for (const cb of listeners) cb({ type: 'text', delta: 'ok' })
            for (const cb of listeners) cb({ type: 'message_end' })
            for (const cb of listeners) cb({ type: 'settled', aborted: false })
          } finally {
            streaming = false
          }
        },
        steer: async () => undefined,
        clearQueue: () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 100 }),
        setModel: async () => fakeModel,
        syncModel: async () => fakeModel,
        setReasoningEffort: () => 'off',
        syncReasoningEffort: () => undefined,
        setReadOnly: () => undefined,
        setContextFiles: () => undefined,
        reloadExtensions: async () => undefined,
        getActiveToolNames: () => [...(opts.toolSet?.activeTools ?? [])],
        getContextStats: () => ({ estimatedTokens: 0, alreadyCompacted: false, hasHistory: false }),
        dispose: () => undefined,
      } as unknown as AgentChatSessionHandle
      return handle
    },
  } as unknown as AiBackend
  return { backend, createdToolSets }
}

describe('Bot admin access — schema migration, authorization, workflow exclusion, redaction & four domains', () => {
  it('migrates v34 bots.sqlite forward to v35 preserving existing bots with adminAccess = false and isolates setBotAdminAccess from updateBot', async () => {
    const dir = await makeTempDir('opengit-admin-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v34 database using BOTS_MIGRATIONS up to v34.
    const raw = openSqliteConnection(dbPath)
    const v34Migrations = BOTS_MIGRATIONS.filter((m) => m.version <= 34)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: v34Migrations,
      maxKnownVersion: 34,
      backup: { mode: 'none' },
    })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, settings, greeted, unread, pinned)
         VALUES (?, ?, ?, ?, ?, '{}', 0, 0, 0)`,
      )
      .run('existing-bot', 'Existing Bot', 1_000, 1_000, 'Pre-v35 bot')
    raw.close()

    const db = openBotsDb(dbPath)
    try {
      expect(BOTS_SCHEMA_VERSION).toBe(41)
      expect(db.getSchemaVersion()).toBe(41)
      const existing = db.getBot('existing-bot')
      expect(existing).not.toBeNull()
      expect(existing!.adminAccess).toBe(false)

      // Toggle via dedicated setBotAdminAccess only.
      const granted = db.setBotAdminAccess('existing-bot', true)
      expect(granted?.adminAccess).toBe(true)

      // updateBot must preserve adminAccess without touching it.
      const updated = db.updateBot('existing-bot', { name: 'Renamed Bot', updatedAt: 2_000 })
      expect(updated?.name).toBe('Renamed Bot')
      expect(updated?.adminAccess).toBe(true)

      const revoked = db.setBotAdminAccess('existing-bot', false)
      expect(revoked?.adminAccess).toBe(false)
    } finally {
      db.close()
    }
  })

  it('enforces workflowEligible: false and fails closed on workflow execution even when runAsBotId points to an admin bot', async () => {
    const catalog = new BotToolRegistry()
    const spyList = vi.fn(async () => ({ servers: [], errors: [], cliAvailable: false }))
    registerAdminBotTools(catalog, {
      isAdminBot: () => true,
      getBotTemplatesService: () => null,
      getCliAgentTemplatesService: () => null,
      getSkillLibraryService: () => null,
      getMcpService: () => ({ list: spyList } as never),
      getSecretsStore: () => null,
      getBotInfo: () => null,
      listBotsInfo: () => [],
      setBotMcpServers: async () => {
        throw new Error('unused')
      },
    })

    // 1. Every admin tool is workflowEligible: false and absent from workflow listings/search/describe.
    for (const name of ADMIN_BOT_TOOL_NAMES) {
      const entry = catalog.get(name)
      expect(entry).toBeDefined()
      expect(entry!.category).toBe('admin')
      expect(entry!.scope).toBe('bot')
      expect(entry!.botEligible).toBe(true)
      expect(entry!.workflowEligible).toBe(false)
      expect(entry!.approval).toBe('none')
    }
    expect(catalog.listWorkflowTools().some((t) => t.name.startsWith('admin_'))).toBe(false)
    expect(catalog.searchWorkflowTools('admin')).toEqual([])
    expect(catalog.describeWorkflowTool('admin_list_mcp_servers')).toBeNull()

    // 2. Direct workflow execution fails closed even with runAsBotId = admin bot & wildcard permissions.
    const wfResult = await catalog.executeCatalogTool(
      'admin_list_mcp_servers',
      {},
      {
        actor: {
          kind: 'workflow',
          workflowId: 'wf-1',
          runId: 'run-1',
          authorKind: 'user',
          runAsBotId: 'admin-bot',
        },
        botId: 'admin-bot',
        profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@example.com' },
      },
      { allowedPermissions: ['*', 'admin:*', 'admin_list_mcp_servers'], enforceWorkflowEligible: true },
    )
    expect(wfResult.isError).toBe(true)
    expect(wfResult.text).toMatch(/not available in workflows/i)
    expect(spyList).not.toHaveBeenCalled()

    // 3. Policy evaluation fails closed when adminAccess is false or omitted.
    expect(
      catalog.evaluatePolicy('admin_list_mcp_servers', {}, { botId: 'regular-bot' }),
    ).toMatchObject({ decision: 'block', category: 'admin' })
    expect(
      catalog.evaluatePolicy('admin_list_mcp_servers', {}, { botId: 'regular-bot', adminAccess: false }),
    ).toMatchObject({ decision: 'block', category: 'admin' })
    expect(
      catalog.evaluatePolicy('admin_list_mcp_servers', {}, { botId: 'admin-bot', adminAccess: true }),
    ).toMatchObject({ decision: 'allow', category: 'admin' })
  })

  it('redacts raw secret literals before canonical persistence and summaries while retaining ${secret:NAME} placeholders', () => {
    const rawArgs = {
      name: 'prod-mcp',
      config: {
        url: 'https://user:superpass@api.example.com/mcp?api_key=raw_query_secret&ok=1',
        headers: {
          Authorization: 'Bearer sk-proj-rawsecretvalue123456',
          'X-Safe': '${secret:API_TOKEN}',
          'X-Bearer-Safe': 'Bearer ${secret:API_TOKEN}',
          'X-Cmd': '!op read op://vault/key',
        },
        env: {
          RAW_TOKEN: 'ghp_abcdefghijklmnopqrstuvwx',
          SAFE_TOKEN: '${secret:GH_TOKEN}',
        },
        oauth: {
          clientId: 'client-123',
          clientSecret: 'raw-oauth-client-secret-value',
          tokenSecret: 'raw-extra-oauth-secret',
        },
      },
    }

    const sanitized = sanitizeToolArgsForPersistence('admin_save_mcp_server', rawArgs) as Record<string, unknown>
    const serialized = serializeToolRawArgs('admin_save_mcp_server', rawArgs)!.text
    const summary = toolSummary('admin_save_mcp_server', rawArgs)
    const display = toolInput('admin_save_mcp_server', rawArgs, summary) ?? ''

    for (const surface of [JSON.stringify(sanitized), serialized, summary, display]) {
      expect(surface).not.toContain('superpass')
      expect(surface).not.toContain('raw_query_secret')
      expect(surface).not.toContain('sk-proj-rawsecretvalue123456')
      expect(surface).not.toContain('!op read')
      expect(surface).not.toContain('ghp_abcdefghijklmnopqrstuvwx')
      expect(surface).not.toContain('raw-oauth-client-secret-value')
      expect(surface).not.toContain('raw-extra-oauth-secret')
    }

    // Valid placeholders and non-secret metadata are preserved.
    expect(serialized).toContain('${secret:API_TOKEN}')
    expect(serialized).toContain('Bearer ${secret:API_TOKEN}')
    expect(serialized).toContain('${secret:GH_TOKEN}')
    expect(serialized).toContain('client-123')

    // Template fields carrying inline raw secrets are also redacted before persistence.
    const tplArgs = {
      name: 'Leaky Template',
      about: 'Uses sk-ant-secretvalue1234567890 and https://alice:secretpw@host.test/x',
      instructions: 'Bearer rawtokenvalue987654321',
    }
    const tplSerialized = serializeToolRawArgs('admin_create_bot_template', tplArgs)!.text
    expect(tplSerialized).not.toContain('sk-ant-secretvalue1234567890')
    expect(tplSerialized).not.toContain('secretpw')
    expect(tplSerialized).not.toContain('rawtokenvalue987654321')
    expect(tplSerialized).toContain('[REDACTED]')

    // Handler-level MCP secret validation helper.
    const known = new Set(['API_TOKEN', 'GH_TOKEN'])
    expect(
      validateAdminMcpServerConfigSecrets(
        { url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${secret:API_TOKEN}' } },
        known,
      ),
    ).toEqual({ ok: true })
    expect(
      validateAdminMcpServerConfigSecrets(
        { command: 'npx', args: ['-y', 'srv'], env: { TOKEN: 'raw-literal' } },
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        { command: 'npx', args: ['-y', 'srv'], env: { TOKEN: '!op read op://x/y' } },
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        { command: 'npx', args: ['-y', 'srv'], env: { TOKEN: '${secret:UNKNOWN_SECRET}' } },
        known,
      ).ok,
    ).toBe(false)

    // Output sanitizer redacts legacy raw literals while preserving placeholders.
    const safeOut = sanitizeMcpServerConfigForAdminOutput({
      url: 'https://u:p@example.com/mcp?token=abc',
      headers: { Authorization: 'Bearer rawsecret', 'X-Safe': '${secret:API_TOKEN}' },
      oauth: { clientId: 'cid', clientSecret: 'raw-client-secret' },
    }) as McpHttpServerConfig
    expect(safeOut.url).not.toContain('u:p')
    expect(safeOut.url).not.toContain('token=abc')
    expect(safeOut.headers?.Authorization).toBe('[REDACTED]')
    expect(safeOut.headers?.['X-Safe']).toBe('${secret:API_TOKEN}')
    expect(safeOut.oauth?.clientSecret).toBe('[REDACTED]')
  })

  it('dynamically filters admin_* tools in CLI MCP bridge tools/list and fails closed on revocation', async () => {
    const bridge = createBotMcpBridgeServer()
    const registry = new BotToolRegistry()
    let isAdmin = false
    const handlerSpy = vi.fn(async (_ctx?: unknown) => ({ text: 'ok', details: { ok: true } }))

    registry.register({
      name: 'list_bots',
      description: 'Regular bot tool',
      category: 'agent-management',
      parameters: { type: 'object', properties: {} },
      handler: async () => ({ text: 'regular' }),
    })
    registry.register({
      name: 'admin_list_secrets',
      description: 'Admin tool',
      category: 'admin',
      scope: 'bot',
      botEligible: true,
      workflowEligible: false,
      parameters: { type: 'object', properties: {} },
      handler: async (ctx) => {
        if (!isAdmin) return { text: 'Permission denied', isError: true }
        return handlerSpy(ctx)
      },
    })

    const binding = await bridge.registerSession({
      botId: 'cli-bot-1',
      getBotName: () => 'CLI Bot',
      homeDir: os.tmpdir(),
      registry,
      getProfileIdentity: () => ({ profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' }),
      emit: () => undefined,
      isAdminAccess: () => isAdmin,
    })

    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await fetch(binding.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${binding.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      return (await res.json()) as { result?: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text: string }> } }
    }

    try {
      // Non-admin: tools/list omits admin_* and tools/call fails closed.
      const listOff = await rpc('tools/list')
      expect(listOff.result?.tools?.map((t) => t.name)).toEqual(['list_bots'])

      const callOff = await rpc('tools/call', { name: 'admin_list_secrets', arguments: {} })
      expect(callOff.result?.isError).toBe(true)
      expect(callOff.result?.content?.[0]?.text).toMatch(/Admin access/i)
      expect(handlerSpy).not.toHaveBeenCalled()

      // Grant admin live: tools/list includes admin_* and tools/call succeeds.
      isAdmin = true
      const listOn = await rpc('tools/list')
      expect(listOn.result?.tools?.map((t) => t.name)).toContain('admin_list_secrets')

      const callOn = await rpc('tools/call', { name: 'admin_list_secrets', arguments: {} })
      expect(callOn.result?.isError).toBeFalsy()
      expect(handlerSpy).toHaveBeenCalledTimes(1)

      // Revoke admin live: immediately drops from tools/list and fails closed on tools/call.
      isAdmin = false
      const listRevoked = await rpc('tools/list')
      expect(listRevoked.result?.tools?.map((t) => t.name)).toEqual(['list_bots'])

      const callRevoked = await rpc('tools/call', { name: 'admin_list_secrets', arguments: {} })
      expect(callRevoked.result?.isError).toBe(true)
      expect(handlerSpy).toHaveBeenCalledTimes(1)
    } finally {
      binding.revoke()
      await bridge.close()
    }
  })

  it('exercises all four admin domains, script-bearing/external trust boundaries, revocation abort, Pi session refresh, metrics exclusion, and single bot-scoped activity attribution', async () => {
    const dir = await makeTempDir('opengit-admin-full-')
    const agentDir = path.join(dir, 'agent-runtime')
    const externalDir = path.join(dir, 'ext-skills')
    await fs.mkdir(path.join(externalDir, 'ext-helper'), { recursive: true })
    await fs.writeFile(
      path.join(externalDir, 'ext-helper', 'SKILL.md'),
      '---\nname: ext-helper\ndescription: Read-only external helper skill\n---\nExternal body\n',
      'utf8',
    )

    const secrets = makeFakeSecretsStore(dir)
    const secretPlaintext = 'SUPER_SECRET_VALUE_99118877'
    await secrets.set('TEST_API_KEY', secretPlaintext, 'API key for test MCP')

    const oauthSignInSpy = vi.fn()
    const mcp = createMcpService({
      dataDir: () => dir,
      agentDir: () => agentDir,
      secrets,
      openExternal: oauthSignInSpy,
      cli: {
        isAvailable: async () => true,
        createCredentialStore: async () => ({} as never),
        hasStoredCredentials: async () => false,
        probeServer: async ({ name }: { name: string }) => ({
          state: name === 'failing-srv' ? 'failed' : name === 'oauth-srv' ? 'needs-auth' : 'connected',
          tools: name === 'failing-srv' || name === 'oauth-srv' ? [] : ['ping'],
          ...(name === 'failing-srv' ? { error: `Auth failed for ${secretPlaintext}` } : {}),
          checkedAt: Date.now(),
        }),
        signIn: async () => {
          oauthSignInSpy()
          throw new Error('OAuth signIn must never be invoked by admin tools')
        },
        signOut: async () => ({ removed: false }),
      } as never,
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const toolCatalog = new BotToolRegistry()
    const { backend, createdToolSets } = makeFakeAiBackend()
    let botsRef: ReturnType<typeof createBotsApi> | null = null

    const cliAgentTemplates = createCliAgentTemplatesService({
      sharedDb,
      listBots: () => (botsRef?.getDb()?.listBots() ?? []).map((b) => ({ id: b.id, name: b.name })),
      listAvailableAgents: async () => [
        { id: 'claude', name: 'Claude Code', command: 'claude', available: true } as never,
      ],
      getManagedLibrarySkill: (skillId) => {
        const loaded = botsRef?.loadManagedLibrarySkillForTemplate(skillId) ?? null
        return loaded ? { id: loaded.id, name: loaded.name } : null
      },
      listMcpServers: () => mcp.list({ probe: false }),
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      mcp,
      secrets,
      toolCatalog,
      getCliAgentTemplatesService: () => cliAgentTemplates,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      defaultExternalSkillsDir: externalDir,
      enableExternalSkillWatching: false,
    })
    botsRef = bots
    await bots.ready

    try {
      const regularBot = await bots.api.create({ name: 'Regular Bot', about: 'Non-admin' })
      const adminBot = await bots.api.create({ name: 'Admin Bot', about: 'Delegate admin' })
      const cliBot = await bots.api.create({
        name: 'CLI Bot',
        about: 'CLI backed',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      expect(regularBot.adminAccess).toBe(false)
      expect(adminBot.adminAccess).toBe(false)

      // Non-admin AGENTS.md must NOT mention admin_* tools.
      const regularAgentsMd = await fs.readFile(path.join(regularBot.homeDir, 'AGENTS.md'), 'utf8')
      expect(regularAgentsMd).not.toContain('## Admin access')
      expect(regularAgentsMd).not.toContain('admin_*')

      // Non-admin Pi session toolSet excludes admin_* tools.
      await bots.api.open(adminBot.id)
      // Trigger lazy session hydration via prompt (fake backend resolves immediately).
      await bots.api.prompt(adminBot.id, 'hello')
      expect(createdToolSets.at(-1)?.customToolNames.some((n) => n.startsWith('admin_'))).toBe(false)

      // Tools metrics dashboard excludes admin_* for non-admin bots.
      const nonAdminDash = await bots.api.getToolsMetricsDashboard({
        from: Date.now() - 60_000,
        to: Date.now() + 60_000,
        botIds: [regularBot.id],
      })
      expect(nonAdminDash.unused.neverCalledAllTime.some((t) => t.toolName.startsWith('admin_'))).toBe(false)
      expect(nonAdminDash.unused.notOfferedInRange.some((t) => t.toolName.startsWith('admin_'))).toBe(false)

      // Grant adminAccess via owner-only API -> refreshes AGENTS.md and disposes idle Pi session so next turn gets admin_* tools.
      const promoted = await bots.api.setAdminAccess(adminBot.id, true)
      expect(promoted.adminAccess).toBe(true)
      const adminAgentsMd = await fs.readFile(path.join(adminBot.homeDir, 'AGENTS.md'), 'utf8')
      expect(adminAgentsMd).toContain('## Admin access')
      expect(adminAgentsMd).toContain('admin_*')

      await bots.api.prompt(adminBot.id, 'hello again')
      expect(createdToolSets.at(-1)?.customToolNames).toContain('admin_list_bot_templates')

      // Helper to execute catalog tools as a bot.
      const execAs = (bot: { id: string; name: string }, toolName: string, args: unknown = {}) =>
        toolCatalog.executeTool(toolName, args, {
          botId: bot.id,
          botName: bot.name,
          homeDir: dir,
          profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' },
          emit: () => undefined,
        })

      // Non-admin bot fails closed on every admin tool with zero side effects.
      const denied = await execAs(regularBot, 'admin_create_library_skill', {
        name: 'blocked-skill',
        description: 'Should not be created',
        content: 'Body',
      })
      expect(denied.isError).toBe(true)
      expect(denied.text).toMatch(/Admin access/i)
      expect((await bots.api.listSkillLibrary()).managed).toHaveLength(0)

      // update_bot & create_bot reject adminAccess modifications even when called by an admin bot.
      const updAdminAttempt = await execAs(adminBot, 'update_bot', { adminAccess: false })
      expect(updAdminAttempt.isError).toBe(true)
      expect(updAdminAttempt.text).toMatch(/owner-only/i)
      const createAdminAttempt = await execAs(adminBot, 'create_bot', {
        template: 'x',
        name: 'Sub',
        about: 'Sub',
        adminAccess: true,
      })
      expect(createAdminAttempt.isError).toBe(true)
      expect(createAdminAttempt.text).toMatch(/owner-only/i)

      // --- DOMAIN 3: PROFILE SKILLS (text-only managed + read-only external) ---
      clearActivity('bot')
      clearActivity('application')
      const createdSkill = await execAs(adminBot, 'admin_create_library_skill', {
        name: 'deploy-checklist',
        description: 'Standard deployment checklist',
        content: '1. Verify tests\n2. Tag release',
      })
      expect(createdSkill.isError).toBeFalsy()
      const skillId = ((createdSkill.details as { skill: { id: number } }).skill).id

      // Verify single bot-scoped activity entry (no duplicate application / User: entry).
      const skillActivities = activityLog('bot').filter((a) => a.botId === adminBot.id)
      expect(skillActivities.some((a) => a.label.includes('Admin Bot'))).toBe(true)
      expect(activityLog('bot').filter((a) => a.label.startsWith('User: Create library skill'))).toHaveLength(0)

      // Reject attachment uploads on create/update.
      const uploadRejected = await execAs(adminBot, 'admin_update_library_skill', {
        skillId,
        name: 'deploy-checklist',
        description: 'Updated',
        content: 'Body',
        addAttachments: [{ path: '/tmp/foo.sh', name: 'foo.sh' }],
      })
      expect(uploadRejected.isError).toBe(true)
      expect(uploadRejected.text).toMatch(/Scope denied/i)

      // Update, toggle includeInAllBots, per-bot inclusion.
      const updatedSkill = await execAs(adminBot, 'admin_update_library_skill', {
        skillId,
        name: 'deploy-checklist',
        description: 'Updated deployment checklist',
        content: '1. Verify tests\n2. Deploy',
      })
      expect(updatedSkill.isError).toBeFalsy()
      expect((await execAs(adminBot, 'admin_set_library_skill_include_all', { skillId, includeInAllBots: true })).isError).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_set_bot_skill_inclusion', { botId: regularBot.id, skillId, mode: 'exclude' })).isError,
      ).toBeFalsy()
      expect((await execAs(adminBot, 'admin_list_bot_skill_inclusions', { botId: regularBot.id })).isError).toBeFalsy()

      // External skills: list/get/rescan work, mutations/inclusions are rejected!
      const libList = await execAs(adminBot, 'admin_list_skill_library', { kind: 'all' })
      expect(libList.isError).toBeFalsy()
      const extSkills = (libList.details as { external: Array<{ id: string }> }).external
      expect(extSkills.length).toBeGreaterThanOrEqual(1)
      const extId = extSkills[0].id
      expect((await execAs(adminBot, 'admin_get_library_skill', { source: 'external', id: extId })).isError).toBeFalsy()
      expect((await execAs(adminBot, 'admin_rescan_external_skill_sources', {})).isError).toBeFalsy()
      const extMutate = await execAs(adminBot, 'admin_set_bot_skill_inclusion', {
        botId: regularBot.id,
        skillId: 1,
        source: 'external',
        mode: 'include',
      })
      expect(extMutate.isError).toBe(true)
      expect(extMutate.text).toMatch(/Scope denied/i)

      // Create a script-bearing managed skill via owner API, then verify admin tools REJECT mutating/including/deleting/referencing it!
      const scriptFile = path.join(dir, 'run.sh')
      await fs.writeFile(scriptFile, '#!/bin/sh\necho hi\n', 'utf8')
      const scriptSkill = await bots.api.saveLibrarySkill({
        name: 'scripted-skill',
        description: 'Has executable script attachment',
        content: 'Run run.sh',
        addAttachments: [{ path: scriptFile, name: 'run.sh', image: false } as never],
      })
      const scriptSkillId = scriptSkill.skill.id

      expect(
        (await execAs(adminBot, 'admin_update_library_skill', {
          skillId: scriptSkillId,
          name: 'scripted-skill',
          description: 'Mutate attempt',
          content: 'Nope',
        })).isError,
      ).toBe(true)
      expect(
        (await execAs(adminBot, 'admin_set_library_skill_include_all', {
          skillId: scriptSkillId,
          includeInAllBots: true,
        })).isError,
      ).toBe(true)
      expect(
        (await execAs(adminBot, 'admin_set_bot_skill_inclusion', {
          botId: regularBot.id,
          skillId: scriptSkillId,
          mode: 'include',
        })).isError,
      ).toBe(true)
      expect(
        (await execAs(adminBot, 'admin_delete_library_skill', {
          skillId: scriptSkillId,
          confirm: true,
        })).isError,
      ).toBe(true)

      // Issue #234 coordination: admin_update_library_skill preserves per-bot amendments, and
      // admin_delete_library_skill reports amendmentCount in impact preview and cascades amendments on confirm.
      const amendableSkill = await execAs(adminBot, 'admin_create_library_skill', {
        name: 'admin-amended-skill',
        description: 'Managed skill with per-bot amendment',
        content: '# Upstream v1',
        includeInAllBots: true,
      })
      expect(amendableSkill.isError).toBeFalsy()
      const amendableSkillId = (amendableSkill.details as { skill: { id: number } }).skill.id
      const botAmended = await execAs(regularBot, 'amend_skill', {
        name: 'admin-amended-skill',
        summary: 'Regular bot local adjustment',
        content: 'Use local endpoint for testing.',
      })
      expect(botAmended.isError).toBeFalsy()

      const adminUpdated = await execAs(adminBot, 'admin_update_library_skill', {
        skillId: amendableSkillId,
        name: 'admin-amended-skill',
        description: 'Managed skill v2',
        content: '# Upstream v2',
      })
      expect(adminUpdated.isError).toBeFalsy()
      const regularAfterAdminUpdate = await execAs(regularBot, 'get_skill', { name: 'admin-amended-skill' })
      expect(regularAfterAdminUpdate.text).toContain('# Upstream v2')
      expect(regularAfterAdminUpdate.text).toContain('Use local endpoint for testing.')

      const deletePreview = await execAs(adminBot, 'admin_delete_library_skill', {
        skillId: amendableSkillId,
      })
      expect(deletePreview.isError).toBeFalsy()
      expect(
        (deletePreview.details as { impact?: { amendmentCount?: number; amendedBotNames?: string[] } }).impact,
      ).toMatchObject({
        amendmentCount: 1,
        amendedBotNames: [regularBot.name],
      })

      const deleteConfirmed = await execAs(adminBot, 'admin_delete_library_skill', {
        skillId: amendableSkillId,
        confirm: true,
      })
      expect(deleteConfirmed.isError).toBeFalsy()
      expect(bots.getDb()!.skillLibrary.listAmendmentsForSkill(amendableSkillId)).toHaveLength(0)

      // --- DOMAIN 4: MCP SERVERS & MANAGED SECRETS ---
      const secretsRes = await execAs(adminBot, 'admin_list_secrets')
      expect(secretsRes.isError).toBeFalsy()
      expect(secretsRes.text).toContain('TEST_API_KEY')
      expect(secretsRes.text).not.toContain(secretPlaintext)

      // Reject raw secret literal & !command in admin_save_mcp_server.
      expect(
        (await execAs(adminBot, 'admin_save_mcp_server', {
          name: 'bad-raw',
          config: { command: 'npx', args: ['-y', 'demo'], env: { KEY: 'raw-secret' } },
        })).isError,
      ).toBe(true)
      expect(
        (await execAs(adminBot, 'admin_save_mcp_server', {
          name: 'bad-cmd',
          config: { command: 'npx', args: ['-y', 'demo'], env: { KEY: '!cat /etc/passwd' } },
        })).isError,
      ).toBe(true)

      // Save valid stdio server with ${secret:TEST_API_KEY}, OAuth HTTP server, and failing server.
      const savedStdio = await execAs(adminBot, 'admin_save_mcp_server', {
        name: 'my-mcp',
        config: { command: 'npx', args: ['-y', 'demo-mcp'], env: { API_KEY: '${secret:TEST_API_KEY}' } },
        defaultForNewBots: false,
      })
      expect(savedStdio.isError).toBeFalsy()
      expect(savedStdio.text).toContain('${secret:TEST_API_KEY}')
      expect(savedStdio.text).not.toContain(secretPlaintext)

      const savedOAuth = await execAs(adminBot, 'admin_save_mcp_server', {
        name: 'oauth-srv',
        config: { url: 'https://mcp.example.com/sse' },
      })
      expect(savedOAuth.isError).toBeFalsy()
      expect(savedOAuth.text).toContain('needs-auth')
      expect(oauthSignInSpy).not.toHaveBeenCalled()

      await execAs(adminBot, 'admin_save_mcp_server', {
        name: 'failing-srv',
        config: { url: 'https://fail.example.com/mcp', headers: { Authorization: 'Bearer ${secret:TEST_API_KEY}' } },
      })
      const failTest = await execAs(adminBot, 'admin_test_mcp_server', { name: 'failing-srv' })
      expect(failTest.isError).toBeFalsy()
      expect(failTest.text).not.toContain(secretPlaintext)

      const okTest = await execAs(adminBot, 'admin_test_mcp_server', { name: 'my-mcp' })
      expect(okTest.isError).toBeFalsy()
      expect(okTest.text).toContain('connected')

      expect((await execAs(adminBot, 'admin_set_mcp_server_default', { name: 'my-mcp', defaultForNewBots: true })).isError).toBeFalsy()
      expect((await execAs(adminBot, 'admin_list_mcp_servers')).isError).toBeFalsy()
      expect((await execAs(adminBot, 'admin_get_mcp_server', { name: 'my-mcp' })).isError).toBeFalsy()

      // Per-bot Pi MCP assignment works; CLI bot rejected; general fields & adminAccess untouched.
      const assignPi = await execAs(adminBot, 'admin_set_bot_mcp_servers', {
        botId: regularBot.id,
        mcpServers: ['my-mcp'],
      })
      expect(assignPi.isError).toBeFalsy()
      expect(bots.getDb()?.getBot(regularBot.id)?.mcpServers).toEqual(['my-mcp'])
      expect(bots.getDb()?.getBot(regularBot.id)?.adminAccess).toBe(false)

      const assignCli = await execAs(adminBot, 'admin_set_bot_mcp_servers', {
        botId: cliBot.id,
        mcpServers: ['my-mcp'],
      })
      expect(assignCli.isError).toBe(true)
      expect(assignCli.text).toMatch(/Pi-backed/i)

      // --- DOMAIN 1: BOT TEMPLATES ---
      // Reject script-bearing managed skill in Bot Template.
      const badBotTpl = await execAs(adminBot, 'admin_create_bot_template', {
        name: 'Bad Script Tpl',
        about: 'Tries to reference script skill',
        backend: 'pi',
        model: { provider: 'openai', id: 'gpt-test' },
        librarySkillIds: [scriptSkillId],
      })
      expect(badBotTpl.isError).toBe(true)
      expect(badBotTpl.text).toMatch(/Scope denied/i)

      clearActivity('bot')
      clearActivity('application')
      const createdBotTpl = await execAs(adminBot, 'admin_create_bot_template', {
        name: 'Reviewer Preset',
        about: 'Code review assistant',
        backend: 'pi',
        model: { provider: 'openai', id: 'gpt-test' },
        mcpServers: ['my-mcp'],
        librarySkillIds: [skillId],
        assignToAllBots: false,
      })
      expect(createdBotTpl.isError).toBeFalsy()
      const botTplId = (createdBotTpl.details as { template: { id: string } }).template.id
      // No duplicate application activity entry.
      expect(activityLog('application').filter((a) => a.label === 'Bot Templates: Create template')).toHaveLength(0)

      expect((await execAs(adminBot, 'admin_list_bot_templates')).text).toContain('Reviewer Preset')
      expect((await execAs(adminBot, 'admin_get_bot_template', { templateId: botTplId })).isError).toBeFalsy()
      const updatedBotTpl = await execAs(adminBot, 'admin_update_bot_template', {
        templateId: botTplId,
        name: 'Reviewer Preset v2',
        about: 'Updated review assistant',
        backend: 'pi',
        model: { provider: 'openai', id: 'gpt-test' },
        mcpServers: ['my-mcp'],
        librarySkillIds: [skillId],
      })
      expect(updatedBotTpl.isError).toBeFalsy()
      expect((updatedBotTpl.details as { template: { currentRevision: number } }).template.currentRevision).toBe(2)

      expect(
        (await execAs(adminBot, 'admin_set_bot_template_assign_all', { templateId: botTplId, assignToAllBots: true }))
          .isError,
      ).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_set_bot_template_overrides', {
          botId: regularBot.id,
          overrides: [{ templateId: botTplId, mode: 'exclude' }],
        })).isError,
      ).toBeFalsy()
      expect((await execAs(adminBot, 'admin_list_bot_template_assignments', { botId: regularBot.id })).isError).toBeFalsy()
      expect((await execAs(adminBot, 'admin_get_bot_template_impact', { skillId, mcpServerName: 'my-mcp' })).text).toContain(
        'Reviewer Preset v2',
      )

      // Sub-bot created from template by an admin parent does NOT inherit adminAccess!
      const createdSub = await bots.api.create({
        name: 'Child Sub Bot',
        about: 'Direct sub-bot',
        parentBotId: adminBot.id,
      })
      expect(createdSub.adminAccess).toBe(false)

      // Unconfirmed delete returns preflight without deleting; confirmed without unassignFirst blocks; confirmed with unassignFirst deletes!
      const preflightDelBotTpl = await execAs(adminBot, 'admin_delete_bot_template', { templateId: botTplId })
      expect((preflightDelBotTpl.details as { requiresConfirmation: boolean }).requiresConfirmation).toBe(true)
      const blockedDelBotTpl = await execAs(adminBot, 'admin_delete_bot_template', {
        templateId: botTplId,
        confirm: true,
      })
      expect((blockedDelBotTpl.details as { blocked: boolean }).blocked).toBe(true)
      const confirmedDelBotTpl = await execAs(adminBot, 'admin_delete_bot_template', {
        templateId: botTplId,
        confirm: true,
        unassignFirst: true,
      })
      expect((confirmedDelBotTpl.details as { deleted: boolean }).deleted).toBe(true)

      // --- DOMAIN 2: CLI AGENT TEMPLATES ---
      // Reject script-bearing managed skill in CLI Agent Template.
      const badCliTpl = await execAs(adminBot, 'admin_create_cli_agent_template', {
        name: 'Bad CLI Tpl',
        about: 'Tries script skill',
        harnessId: 'claude',
        model: 'claude-sonnet-4-5',
        skillIds: [scriptSkillId],
      })
      expect(badCliTpl.isError).toBe(true)
      expect(badCliTpl.text).toMatch(/Scope denied/i)

      const createdCliTpl = await execAs(adminBot, 'admin_create_cli_agent_template', {
        name: 'Claude Worker',
        about: 'Autonomous coding worker',
        harnessId: 'claude',
        model: 'claude-sonnet-4-5',
        skillIds: [skillId],
        mcpServerNames: ['my-mcp'],
        assignToAllBots: false,
      })
      expect(createdCliTpl.isError).toBeFalsy()
      const cliTplId = (createdCliTpl.details as { template: { id: string } }).template.id
      expect((await execAs(adminBot, 'admin_list_cli_agent_templates')).text).toContain('Claude Worker')
      expect((await execAs(adminBot, 'admin_get_cli_agent_template', { templateId: cliTplId })).isError).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_set_cli_agent_template_assign_all', { templateId: cliTplId, assignToAllBots: true }))
          .isError,
      ).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_set_cli_agent_template_overrides', {
          botId: regularBot.id,
          overrides: [{ templateId: cliTplId, mode: 'exclude' }],
        })).isError,
      ).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_list_cli_agent_template_assignments', { botId: regularBot.id })).isError,
      ).toBeFalsy()
      expect(
        (await execAs(adminBot, 'admin_get_cli_agent_template_impact', { skillId, mcpServerName: 'my-mcp' })).text,
      ).toContain('Claude Worker')
      const confirmedDelCliTpl = await execAs(adminBot, 'admin_delete_cli_agent_template', {
        templateId: cliTplId,
        confirm: true,
        unassignFirst: true,
      })
      expect((confirmedDelCliTpl.details as { deleted: boolean }).deleted).toBe(true)

      // Confirmed deletes for library skill and MCP server.
      const preflightSkillDel = await execAs(adminBot, 'admin_delete_library_skill', { skillId })
      expect((preflightSkillDel.details as { requiresConfirmation: boolean }).requiresConfirmation).toBe(true)
      const confirmedSkillDel = await execAs(adminBot, 'admin_delete_library_skill', { skillId, confirm: true })
      expect((confirmedSkillDel.details as { deleted: boolean }).deleted).toBe(true)

      const preflightMcpDel = await execAs(adminBot, 'admin_delete_mcp_server', { name: 'my-mcp' })
      expect((preflightMcpDel.details as { requiresConfirmation: boolean }).requiresConfirmation).toBe(true)
      const confirmedMcpDel = await execAs(adminBot, 'admin_delete_mcp_server', { name: 'my-mcp', confirm: true })
      expect((confirmedMcpDel.details as { deleted: boolean }).deleted).toBe(true)

      // Revoking adminAccess removes ## Admin access, refreshes Pi session toolSet, and fails closed on new calls.
      const revoked = await bots.api.setAdminAccess(adminBot.id, false)
      expect(revoked.adminAccess).toBe(false)
      const revokedAgentsMd = await fs.readFile(path.join(adminBot.homeDir, 'AGENTS.md'), 'utf8')
      expect(revokedAgentsMd).not.toContain('## Admin access')

      const postRevoke = await execAs(adminBot, 'admin_list_secrets')
      expect(postRevoke.isError).toBe(true)
      expect(postRevoke.text).toMatch(/Admin access/i)

      await bots.api.prompt(adminBot.id, 'after revoke')
      expect(createdToolSets.at(-1)?.customToolNames.some((n) => n.startsWith('admin_'))).toBe(false)
    } finally {
      await bots.shutdown()
      mcp.shutdown()
      sharedDb.close()
    }
  })

  it('aborts in-flight admin tool calls on best-effort basis when adminAccess is revoked', async () => {
    const catalog = new BotToolRegistry()
    let isAdmin = true
    let trackedController: AbortController | null = null
    let resolveSlow!: () => void
    const slowPromise = new Promise<void>((r) => {
      resolveSlow = r
    })

    registerAdminBotTools(catalog, {
      isAdminBot: () => isAdmin,
      trackInFlightAdminCall: (_botId, controller) => {
        trackedController = controller
        return () => {
          if (trackedController === controller) trackedController = null
        }
      },
      getBotTemplatesService: () => null,
      getCliAgentTemplatesService: () => null,
      getSkillLibraryService: () => null,
      getMcpService: () =>
        ({
          list: async () => {
            await slowPromise
            return { servers: [], errors: [], cliAvailable: false }
          },
        }) as never,
      getSecretsStore: () => null,
      getBotInfo: () => null,
      listBotsInfo: () => [],
      setBotMcpServers: async () => {
        throw new Error('unused')
      },
    })

    const inFlight = catalog.executeTool('admin_list_mcp_servers', {}, {
      botId: 'bot-a',
      botName: 'Bot A',
      homeDir: os.tmpdir(),
      profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' },
      emit: () => undefined,
    })

    // Simulate owner revocation while call is in flight.
    expect(trackedController).not.toBeNull()
    isAdmin = false
    trackedController!.abort(new Error('Admin access revoked.'))
    resolveSlow()

    const result = await inFlight
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/aborted|revoked/i)
  })

  it('renders ## Admin access in AGENTS.md strictly when adminAccess is true', () => {
    const nonAdminMd = renderBotAgentsMd({
      id: 'bot-1',
      name: 'Helper',
      createdAt: Date.UTC(2026, 0, 1),
      about: 'Regular bot',
      adminAccess: false,
    })
    expect(nonAdminMd).not.toContain('## Admin access')
    expect(nonAdminMd).not.toContain('admin_*')

    const adminMd = renderBotAgentsMd({
      id: 'bot-2',
      name: 'Admin Helper',
      createdAt: Date.UTC(2026, 0, 1),
      about: 'Admin bot',
      adminAccess: true,
    })
    expect(adminMd).toContain('## Admin access')
    expect(adminMd).toContain('admin_*')
  })

  it('rejects assigning owner-created Bot Templates and CLI Agent Templates that reference script-bearing managed skills', async () => {
    const dir = await makeTempDir('opengit-admin-tpl-script-boundary-')
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = makeFakeSecretsStore(dir)
    const mcp = createMcpService({ dataDir: () => dir, agentDir: () => agentDir, secrets, openExternal: () => undefined })
    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dir, 'opengit.sqlite') })
    sharedDb.open()
    const toolCatalog = new BotToolRegistry()
    const { backend } = makeFakeAiBackend()
    let botsRef: ReturnType<typeof createBotsApi> | null = null

    const cliAgentTemplates = createCliAgentTemplatesService({
      sharedDb,
      listBots: () => (botsRef?.getDb()?.listBots() ?? []).map((b) => ({ id: b.id, name: b.name })),
      listAvailableAgents: async () => [
        { id: 'claude', name: 'Claude Code', command: 'claude', available: true } as never,
      ],
      getManagedLibrarySkill: (skillId) => {
        const loaded = botsRef?.loadManagedLibrarySkillForTemplate(skillId) ?? null
        return loaded ? { id: loaded.id, name: loaded.name } : null
      },
      listMcpServers: () => mcp.list({ probe: false }),
    })

    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      mcp,
      secrets,
      toolCatalog,
      getCliAgentTemplatesService: () => cliAgentTemplates,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    botsRef = bots
    await bots.ready

    try {
      const adminBot = await bots.api.create({ name: 'Admin Bot', about: 'Admin' })
      const targetBot = await bots.api.create({ name: 'Target Bot', about: 'Regular' })
      await bots.api.setAdminAccess(adminBot.id, true)

      const scriptFile = path.join(dir, 'helper.sh')
      await fs.writeFile(scriptFile, '#!/bin/sh\necho hi\n', 'utf8')
      const scriptSkill = await bots.api.saveLibrarySkill({
        name: 'owner-script-skill',
        description: 'Owner script skill',
        content: 'Run helper.sh',
        addAttachments: [{ path: scriptFile, name: 'helper.sh', image: false } as never],
      })
      const scriptSkillId = scriptSkill.skill.id

      // Owner creates Bot Templates (one off, one assignToAllBots: true) referencing the script skill.
      const botTemplatesSvc = bots.botTemplates
      const offBotTpl = await botTemplatesSvc.api.create({
        name: 'Owner Script Bot Tpl Off',
        about: 'Has script skill',
        backend: 'pi',
        model: { provider: 'openai', id: 'gpt-test' },
        librarySkillIds: [scriptSkillId],
        assignToAllBots: false,
      })
      const globalBotTpl = await botTemplatesSvc.api.create({
        name: 'Owner Script Bot Tpl Global',
        about: 'Has script skill globally',
        backend: 'pi',
        model: { provider: 'openai', id: 'gpt-test' },
        librarySkillIds: [scriptSkillId],
        assignToAllBots: true,
      })

      // Owner creates CLI Agent Templates (one off, one assignToAllBots: true) referencing the script skill.
      const offCliTpl = await cliAgentTemplates.api.create({
        name: 'Owner Script CLI Tpl Off',
        about: 'Has script skill',
        harnessId: 'claude',
        model: 'claude-sonnet-4-5',
        skillIds: [scriptSkillId],
        assignToAllBots: false,
      })
      const globalCliTpl = await cliAgentTemplates.api.create({
        name: 'Owner Script CLI Tpl Global',
        about: 'Has script skill globally',
        harnessId: 'claude',
        model: 'claude-sonnet-4-5',
        skillIds: [scriptSkillId],
        assignToAllBots: true,
      })

      const execAsAdmin = (toolName: string, args: unknown) =>
        toolCatalog.executeTool(toolName, args, {
          botId: adminBot.id,
          botName: adminBot.name,
          homeDir: dir,
          profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' },
          emit: () => undefined,
        })

      // Bot Template: enabling assignToAllBots on script-bearing template fails closed.
      const botAssignAll = await execAsAdmin('admin_set_bot_template_assign_all', {
        templateId: offBotTpl.id,
        assignToAllBots: true,
      })
      expect(botAssignAll.isError).toBe(true)
      expect(botAssignAll.text).toMatch(/Scope denied/i)
      expect((await botTemplatesSvc.api.get(offBotTpl.id))?.assignToAllBots).toBe(false)

      // Bot Template: include override on script-bearing template fails closed.
      const botInclude = await execAsAdmin('admin_set_bot_template_overrides', {
        botId: adminBot.id,
        overrides: [{ templateId: offBotTpl.id, mode: 'include' }],
      })
      expect(botInclude.isError).toBe(true)
      expect(botInclude.text).toMatch(/Scope denied/i)
      expect(
        (await botTemplatesSvc.api.listBotAssignments(adminBot.id)).find((a) => a.templateId === offBotTpl.id)
          ?.effectiveAssigned,
      ).toBe(false)

      // Bot Template: exclude first, then inherit override when assignToAllBots === true fails closed.
      expect(
        (await execAsAdmin('admin_set_bot_template_overrides', {
          botId: targetBot.id,
          overrides: [{ templateId: globalBotTpl.id, mode: 'exclude' }],
        })).isError,
      ).toBeFalsy()
      const botInheritGlobal = await execAsAdmin('admin_set_bot_template_overrides', {
        botId: targetBot.id,
        overrides: [{ templateId: globalBotTpl.id, mode: 'inherit' }],
      })
      expect(botInheritGlobal.isError).toBe(true)
      expect(botInheritGlobal.text).toMatch(/Scope denied/i)
      expect(
        (await botTemplatesSvc.api.listBotAssignments(targetBot.id)).find((a) => a.templateId === globalBotTpl.id)?.mode,
      ).toBe('exclude')

      // Disabling assignToAllBots on a script-bearing template is allowed (narrows scope).
      expect(
        (await execAsAdmin('admin_set_bot_template_assign_all', {
          templateId: globalBotTpl.id,
          assignToAllBots: false,
        })).isError,
      ).toBeFalsy()

      // CLI Agent Template: enabling assignToAllBots on script-bearing template fails closed.
      const cliAssignAll = await execAsAdmin('admin_set_cli_agent_template_assign_all', {
        templateId: offCliTpl.id,
        assignToAllBots: true,
      })
      expect(cliAssignAll.isError).toBe(true)
      expect(cliAssignAll.text).toMatch(/Scope denied/i)
      expect((await cliAgentTemplates.api.get(offCliTpl.id))?.assignToAllBots).toBe(false)

      // CLI Agent Template: include override on script-bearing template fails closed.
      const cliInclude = await execAsAdmin('admin_set_cli_agent_template_overrides', {
        botId: adminBot.id,
        overrides: [{ templateId: offCliTpl.id, mode: 'include' }],
      })
      expect(cliInclude.isError).toBe(true)
      expect(cliInclude.text).toMatch(/Scope denied/i)
      expect(
        (await cliAgentTemplates.api.listBotAssignments(adminBot.id)).find((a) => a.templateId === offCliTpl.id)?.effectiveAssigned,
      ).toBe(false)

      // CLI Agent Template: exclude works, then inherit when assignToAllBots === true fails closed.
      expect(
        (await execAsAdmin('admin_set_cli_agent_template_overrides', {
          botId: targetBot.id,
          overrides: [{ templateId: globalCliTpl.id, mode: 'exclude' }],
        })).isError,
      ).toBeFalsy()
      const cliInheritGlobal = await execAsAdmin('admin_set_cli_agent_template_overrides', {
        botId: targetBot.id,
        overrides: [{ templateId: globalCliTpl.id, mode: 'inherit' }],
      })
      expect(cliInheritGlobal.isError).toBe(true)
      expect(cliInheritGlobal.text).toMatch(/Scope denied/i)
      expect(
        (await cliAgentTemplates.api.listBotAssignments(targetBot.id)).find((a) => a.templateId === globalCliTpl.id)?.mode,
      ).toBe('exclude')

      // Disabling assignToAllBots on CLI script-bearing template is allowed.
      expect(
        (await execAsAdmin('admin_set_cli_agent_template_assign_all', {
          templateId: globalCliTpl.id,
          assignToAllBots: false,
        })).isError,
      ).toBeFalsy()
    } finally {
      await bots.shutdown()
      mcp.shutdown()
      sharedDb.close()
    }
  })

  it('sanitizes admin_* args in compileBotSessionToolSet().summarizeTool and in non-JSON / malformed JSON serializeToolRawArgs fallbacks', () => {
    const catalog = new BotToolRegistry()
    registerAdminBotTools(catalog, {
      isAdminBot: () => true,
      getBotTemplatesService: () => null,
      getCliAgentTemplatesService: () => null,
      getSkillLibraryService: () => null,
      getMcpService: () => null,
      getSecretsStore: () => null,
      getBotInfo: () => null,
      listBotsInfo: () => [],
      setBotMcpServers: async () => {
        throw new Error('unused')
      },
    })

    const toolSet = catalog.compileBotSessionToolSet({
      botId: 'admin-bot-1',
      botName: 'Admin Bot',
      homeDir: os.tmpdir(),
      getProfileIdentity: () => ({ profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' }),
      emit: () => undefined,
    })

    // Pi tool_start summary must redact inline secrets echoed from admin_* args.
    const tplSummary = toolSet.summarizeTool?.('admin_create_bot_template', {
      name: 'Use sk-proj-supersecret1234567890 in name',
    })
    expect(tplSummary).toBeDefined()
    expect(tplSummary).not.toContain('sk-proj-supersecret1234567890')
    expect(tplSummary).toContain('[REDACTED]')

    const mcpSummary = toolSet.summarizeTool?.('admin_save_mcp_server', {
      name: 'Bearer rawtokenvalue987654321',
    })
    expect(mcpSummary).toBeDefined()
    expect(mcpSummary).not.toContain('rawtokenvalue987654321')
    expect(mcpSummary).toContain('[REDACTED]')

    // Malformed / truncated JSON string passed to serializeToolRawArgs for admin_* tool.
    const malformedJson =
      '{"name":"srv","config":{"url":"https://alice:topsecretpw@mcp.example.com/sse?api_key=rawqueryval","env":{"RAW_KEY":"plain-env-secret","SAFE_KEY":"${secret:API_TOKEN}","TRUNC":"unclosed-secret-val'
    const malformedOut = serializeToolRawArgs('admin_save_mcp_server', malformedJson)!.text
    expect(malformedOut).not.toContain('topsecretpw')
    expect(malformedOut).not.toContain('rawqueryval')
    expect(malformedOut).not.toContain('plain-env-secret')
    expect(malformedOut).not.toContain('unclosed-secret-val')
    expect(malformedOut).toContain('${secret:API_TOKEN}')
    expect(malformedOut).toContain('[REDACTED]')

    const malformedJson2 =
      '{"name":"srv","config":{"headers":{"Authorization":"Bearer rawheadertok999","X-Safe":"Bearer ${secret:API_TOKEN}"},"oauth":{"clientSecret":"raw-oauth-sec"},"apiKey":"raw-extra-apikey","token":"raw-extra-tok"'
    const malformedOut2 = serializeToolRawArgs('admin_save_mcp_server', malformedJson2)!.text
    expect(malformedOut2).not.toContain('rawheadertok999')
    expect(malformedOut2).not.toContain('raw-oauth-sec')
    expect(malformedOut2).not.toContain('raw-extra-apikey')
    expect(malformedOut2).not.toContain('raw-extra-tok')
    expect(malformedOut2).toContain('Bearer ${secret:API_TOKEN}')

    // Non-JSON plain string passed to serializeToolRawArgs for admin_* tool.
    const plainString =
      'apiKey=plain-kv-secret clientSecret: colon-secret Bearer rawbearertok12345 https://bob:bobpass@host.test/mcp?token=qtok123'
    const plainOut = serializeToolRawArgs('admin_save_mcp_server', plainString)!.text
    expect(plainOut).not.toContain('plain-kv-secret')
    expect(plainOut).not.toContain('colon-secret')
    expect(plainOut).not.toContain('rawbearertok12345')
    expect(plainOut).not.toContain('bobpass')
    expect(plainOut).not.toContain('qtok123')
    expect(plainOut).toContain('[REDACTED]')
  })

  it('validates and redacts extra top-level and nested MCP config keys (apiKey, clientSecret, token, description, cwd)', async () => {
    const known = new Set(['API_TOKEN'])

    // Reject raw secrets in arbitrary extra top-level and nested keys.
    expect(
      validateAdminMcpServerConfigSecrets(
        { url: 'https://api.example.com/mcp', apiKey: 'raw-top-level-key' } as never,
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        { url: 'https://api.example.com/mcp', clientSecret: 'raw-client-secret' } as never,
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        { url: 'https://api.example.com/mcp', token: 'raw-token-value' } as never,
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        { url: 'https://api.example.com/mcp', nested: { accessToken: 'raw-nested-token' } } as never,
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        {
          command: 'npx',
          args: ['-y', 'srv'],
          description: 'Uses sk-ant-rawdescriptionsecret12345',
        },
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        {
          command: 'npx',
          args: ['-y', 'srv'],
          cwd: '/tmp/https://u:p@example.com/dir',
        },
        known,
      ).ok,
    ).toBe(false)
    expect(
      validateAdminMcpServerConfigSecrets(
        {
          url: 'https://api.example.com/mcp',
          endpoint: 'https://api.example.com/alt?api_key=rawq',
        } as never,
        known,
      ).ok,
    ).toBe(false)

    // Accept valid ${secret:NAME} placeholders in extra sensitive keys and clean metadata.
    expect(
      validateAdminMcpServerConfigSecrets(
        {
          url: 'https://api.example.com/mcp',
          apiKey: '${secret:API_TOKEN}',
          description: 'Clean MCP server description',
        } as never,
        known,
      ),
    ).toEqual({ ok: true })

    // Output sanitizer redacts legacy raw secrets across extra top-level keys, nested keys, description, and cwd.
    const sanitized = sanitizeMcpServerConfigForAdminOutput({
      command: 'npx',
      args: ['-y', 'srv'],
      description: 'Legacy sk-proj-rawdescsecret123456 and https://a:b@host.test/mcp?token=qraw',
      cwd: '/tmp/Bearer rawcwdtoken123456',
      apiKey: 'raw-top-level-apikey',
      clientSecret: 'raw-top-level-clientsecret',
      token: 'raw-top-level-token',
      safeToken: '${secret:API_TOKEN}',
      nested: {
        password: 'raw-nested-password',
        endpoint: 'https://u:p@nested.test/mcp?api_key=nestedraw',
      },
    } as never) as Record<string, unknown>

    const dumped = JSON.stringify(sanitized)
    expect(dumped).not.toContain('sk-proj-rawdescsecret123456')
    expect(dumped).not.toContain('a:b')
    expect(dumped).not.toContain('qraw')
    expect(dumped).not.toContain('rawcwdtoken123456')
    expect(dumped).not.toContain('raw-top-level-apikey')
    expect(dumped).not.toContain('raw-top-level-clientsecret')
    expect(dumped).not.toContain('raw-top-level-token')
    expect(dumped).not.toContain('raw-nested-password')
    expect(dumped).not.toContain('nestedraw')
    expect(sanitized.apiKey).toBe('[REDACTED]')
    expect(sanitized.clientSecret).toBe('[REDACTED]')
    expect(sanitized.token).toBe('[REDACTED]')
    expect(sanitized.safeToken).toBe('${secret:API_TOKEN}')
    expect((sanitized.nested as Record<string, unknown>).password).toBe('[REDACTED]')

    // End-to-end check through admin_save_mcp_server & admin_get_mcp_server.
    const dir = await makeTempDir('opengit-admin-mcp-extra-')
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = makeFakeSecretsStore(dir)
    await secrets.set('API_TOKEN', 'REAL_SECRET_XYZ_1234', 'Test token')
    const mcp = createMcpService({ dataDir: () => dir, agentDir: () => agentDir, secrets, openExternal: () => undefined })
    const toolCatalog = new BotToolRegistry()
    const { backend } = makeFakeAiBackend()
    const bots = createBotsApi({
      backend,
      dataDir: () => dir,
      mcp,
      secrets,
      toolCatalog,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    await bots.ready

    try {
      const adminBot = await bots.api.create({ name: 'Admin Bot', about: 'Admin' })
      await bots.api.setAdminAccess(adminBot.id, true)
      const execAsAdmin = (toolName: string, args: unknown) =>
        toolCatalog.executeTool(toolName, args, {
          botId: adminBot.id,
          botName: adminBot.name,
          homeDir: dir,
          profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' },
          emit: () => undefined,
        })

      // admin_save_mcp_server rejects raw extra top-level apiKey with zero writes.
      const saveBad = await execAsAdmin('admin_save_mcp_server', {
        name: 'extra-secret-srv',
        config: { url: 'https://api.example.com/mcp', apiKey: 'raw-extra-secret-literal' },
      })
      expect(saveBad.isError).toBe(true)
      expect((await mcp.list({ probe: false })).servers.some((s) => s.name === 'extra-secret-srv')).toBe(false)

      // Owner saves legacy config with raw extra keys; admin_get_mcp_server returns them redacted.
      await mcp.api.saveServer({
        name: 'legacy-extra-srv',
        config: {
          url: 'https://api.example.com/mcp',
          apiKey: 'legacy-raw-apikey',
          clientSecret: 'legacy-raw-client-secret',
          token: '${secret:API_TOKEN}',
          description: 'Legacy Bearer rawdesctoken99999',
        } as never,
      })

      const got = await execAsAdmin('admin_get_mcp_server', { name: 'legacy-extra-srv' })
      expect(got.isError).toBeFalsy()
      expect(got.text).not.toContain('legacy-raw-apikey')
      expect(got.text).not.toContain('legacy-raw-client-secret')
      expect(got.text).not.toContain('rawdesctoken99999')
      expect(got.text).not.toContain('REAL_SECRET_XYZ_1234')
      expect(got.text).toContain('${secret:API_TOKEN}')
      expect(got.text).toContain('[REDACTED]')
    } finally {
      await bots.shutdown()
      mcp.shutdown()
    }
  })

  it('bypasses same-session fast-path on mid-turn setAdminAccess toggle, emits bot.turn.settled + leader wake, disposes stale Pi session, and drains queued prompt on refreshed Pi session', async () => {
    const dir = await makeTempDir('opengit-admin-reload-drain-')
    const agentDir = path.join(dir, 'agent-runtime')
    const secrets = makeFakeSecretsStore(dir)
    const mcp = createMcpService({ dataDir: () => dir, agentDir: () => agentDir, secrets, openExternal: () => undefined })
    const toolCatalog = new BotToolRegistry()

    const fakeModel = {
      provider: 'openai',
      id: 'gpt-test',
      name: 'GPT Test',
      providerName: 'OpenAI',
      images: false,
      reasoning: false,
      reasoningLevels: ['off' as const],
    }

    type TrackedSession = {
      botId: string
      customToolNames: string[]
      prompts: string[]
      disposed: boolean
    }
    const sessions: TrackedSession[] = []
    let subBotId = ''
    let leaderBotId = ''
    let turn1StartedResolve!: () => void
    const turn1Started = new Promise<void>((r) => {
      turn1StartedResolve = r
    })
    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r
    })
    let turn2DoneResolve!: () => void
    const turn2Done = new Promise<void>((r) => {
      turn2DoneResolve = r
    })
    let leaderWokenResolve!: () => void
    const leaderWoken = new Promise<void>((r) => {
      leaderWokenResolve = r
    })
    let subPromptCount = 0

    const controllableBackend = {
      listModels: () => [fakeModel],
      listChatModels: async () => [fakeModel],
      listAvailableModels: async () => [fakeModel],
      resolveModel: async () => fakeModel,
      defaultModel: () => fakeModel,
      updateSettings: () => undefined,
      createChatSession: async (opts: {
        sessionId?: string
        toolSet?: { activeTools: string[]; customTools: Array<{ name: string }> }
      }) => {
        const botId = opts.sessionId ?? ''
        const tracked: TrackedSession = {
          botId,
          customToolNames: (opts.toolSet?.customTools ?? []).map((t) => t.name),
          prompts: [],
          disposed: false,
        }
        sessions.push(tracked)
        let streaming = false
        const listeners = new Set<(e: AgentChatSessionEvent) => void>()
        const handle: AgentChatSessionHandle = {
          sessionFile: path.join(dir, `${botId}-${sessions.length}.jsonl`),
          model: fakeModel,
          reasoningEffort: 'off',
          get isStreaming() {
            return streaming
          },
          isCompacting: false,
          subscribe: (cb: (e: AgentChatSessionEvent) => void) => {
            listeners.add(cb)
            return () => listeners.delete(cb)
          },
          prepareAttachments: async () => ({ text: '', images: [], shown: [] }),
          prompt: async (text: string) => {
            tracked.prompts.push(text)
            streaming = true
            try {
              if (botId === subBotId) {
                subPromptCount++
                if (subPromptCount === 1) {
                  turn1StartedResolve()
                  await turn1Gate
                }
              }
              for (const cb of listeners) cb({ type: 'text', delta: `reply:${subPromptCount}` })
              for (const cb of listeners) cb({ type: 'message_end' })
              for (const cb of listeners) cb({ type: 'settled', aborted: false })
              if (botId === subBotId && subPromptCount === 2) {
                turn2DoneResolve()
              }
              if (botId === leaderBotId) {
                leaderWokenResolve()
              }
            } finally {
              streaming = false
            }
          },
          steer: async () => undefined,
          clearQueue: () => undefined,
          abort: async () => undefined,
          compact: async () => ({ summary: 'ok', tokensBefore: 100 }),
          setModel: async () => fakeModel,
          syncModel: async () => fakeModel,
          setReasoningEffort: () => 'off',
          syncReasoningEffort: () => undefined,
          setReadOnly: () => undefined,
          setContextFiles: () => undefined,
          reloadExtensions: async () => undefined,
          getActiveToolNames: () => [...(opts.toolSet?.activeTools ?? [])],
          getContextStats: () => ({ estimatedTokens: 0, alreadyCompacted: false, hasHistory: false }),
          dispose: () => {
            tracked.disposed = true
          },
        } as unknown as AgentChatSessionHandle
        return handle
      },
    } as unknown as AiBackend

    const bots = createBotsApi({
      backend: controllableBackend,
      dataDir: () => dir,
      mcp,
      secrets,
      toolCatalog,
      emitEvent: () => undefined,
      emitSkillLibraryEvent: () => undefined,
      enableExternalSkillWatching: false,
    })
    await bots.ready

    try {
      const leader = await bots.api.create({ name: 'Leader Bot', about: 'Team leader' })
      const subBot = await bots.api.create({
        name: 'Sub Worker',
        about: 'Direct sub-bot',
        parentBotId: leader.id,
      })
      leaderBotId = leader.id
      subBotId = subBot.id

      // Kick off a team turn on the sub-bot by posting a team message mentioning @sub-worker.
      const teamPost = await toolCatalog.executeTool(
        'post_team_message',
        { text: '@sub-worker please complete task 1' },
        {
          botId: leader.id,
          botName: leader.name,
          homeDir: dir,
          profileIdentity: { profileId: 'default', profileName: 'Default', authorName: 'User', email: 'u@e.com' },
          emit: () => undefined,
        },
      )
      expect(teamPost.isError).toBeFalsy()

      // Wait until turn 1 is actively streaming on subBot's first Pi session.
      await turn1Started
      const subSessionsAfterTurn1Start = sessions.filter((s) => s.botId === subBot.id)
      expect(subSessionsAfterTurn1Start).toHaveLength(1)
      expect(subSessionsAfterTurn1Start[0].customToolNames.some((n) => n.startsWith('admin_'))).toBe(false)

      // Queue a second prompt into durable bot.inbox while turn 1 is still active.
      await bots.api.prompt(subBot.id, 'follow-up prompt requiring admin tools')

      // Toggle adminAccess ON mid-turn (must defer disposal until settle, not dispose mid-stream).
      const promoted = await bots.api.setAdminAccess(subBot.id, true)
      expect(promoted.adminAccess).toBe(true)
      expect(subSessionsAfterTurn1Start[0].disposed).toBe(false)

      // Release turn 1 -> must:
      // 1. bypass same-session fast-path,
      // 2. emit bot.turn.settled + wake leader,
      // 3. dispose stale Pi session 1,
      // 4. notify bot.inbox so queued turn 2 hydrates fresh Pi session 2 WITH admin_* tools.
      releaseTurn1()

      await Promise.all([turn2Done, leaderWoken])

      const subSessions = sessions.filter((s) => s.botId === subBot.id)
      expect(subSessions).toHaveLength(2)
      expect(subSessions[0].prompts).toHaveLength(1)
      expect(subSessions[0].disposed).toBe(true)
      expect(subSessions[0].customToolNames.some((n) => n.startsWith('admin_'))).toBe(false)

      expect(subSessions[1].prompts).toHaveLength(1)
      expect(subSessions[1].prompts[0]).toContain('follow-up prompt requiring admin tools')
      expect(subSessions[1].customToolNames).toContain('admin_list_bot_templates')

      // Verify bot.turn.settled team event was persisted on leader's team stream.
      const teamEvents = bots.getDb()!.listTeamEventsPage(leader.id, { limit: 50 }).events
      const settledEvent = teamEvents.find(
        (ev) => ev.type === 'bot.turn.settled' && ev.actorBotId === subBot.id,
      )
      expect(settledEvent).toBeDefined()

      // Verify leader received the settle wake prompt.
      const leaderSessions = sessions.filter((s) => s.botId === leader.id)
      expect(leaderSessions.length).toBeGreaterThanOrEqual(1)
      expect(leaderSessions.some((s) => s.prompts.length > 0)).toBe(true)
    } finally {
      await bots.shutdown()
      mcp.shutdown()
    }
  })
})
