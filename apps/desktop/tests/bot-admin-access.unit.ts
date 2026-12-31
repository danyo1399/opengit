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
      expect(BOTS_SCHEMA_VERSION).toBe(35)
      expect(db.getSchemaVersion()).toBe(35)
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
})
