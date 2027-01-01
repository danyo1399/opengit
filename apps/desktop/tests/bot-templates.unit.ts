import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import {
  BOT_RULE_MAX_PER_BOT,
  renderBotAgentsMd,
} from '../src/shared/bots'
import {
  MAX_BOT_INSTRUCTIONS_BYTES,
  evaluateEffectiveBotTemplateAssignment,
  resolveBotCreationTemplateSelector,
  validateBotInstructions,
  validateBotTemplateInput,
} from '../src/shared/botTemplates'
import { MAX_ROUTINES_PER_BOT } from '../src/shared/routines'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import { DEFAULT_BOTS_SETTINGS } from '../src/shared/settings'
import type { AiBackend, AgentChatSessionHandle, CreateChatSessionOptions } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import {
  BOTS_MIGRATIONS,
  BOTS_SCHEMA_VERSION,
  openBotsDb,
} from '../src/main/botsDb'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createRoutineService } from '../src/main/botRoutines'
import { BotToolRegistry, defaultBotProfileIdentity } from '../src/main/botToolRegistry'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import type { McpService } from '../src/main/mcp'

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  id: 'stand-in',
  name: 'Stand-in Model',
  reasoning: true,
  images: true,
}

const ALT_MODEL: AgentModelInfo = {
  provider: 'standin',
  id: 'alt-model',
  name: 'Alt Model',
  reasoning: true,
  images: true,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    await fn?.()
  }
})

async function makeTempDir(prefix = 'opengit-bot-templates-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function createFakePiBackend(options?: {
  models?: AgentModelInfo[]
  onPrompt?: (ctx: {
    botId: string
    message: string
    emit: (ev: AgentChatEvent) => void
    callTool: (name: string, args: Record<string, unknown>) => Promise<{ text: string; details?: unknown; isError?: boolean }>
  }) => Promise<void> | void
}) {
  const models = options?.models ?? [TEST_MODEL, ALT_MODEL]
  const sessionTools = new Map<
    string,
    (name: string, args: Record<string, unknown>) => Promise<{ text: string; details?: unknown; isError?: boolean }>
  >()

  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return models
    },
    async listChatModels() {
      return models
    },
    async resolveModel(ref) {
      if (!ref) return models[0] ?? null
      return models.find((m) => m.provider === ref.provider && m.id === ref.id) ?? null
    },
    async runReadOnlyTask() {
      return { text: '', model: models[0] ?? null }
    },
    async syncSettings() {},
    shutdown() {},
    async complete() {
      return { text: 'OK', model: models[0] ?? null }
    },
    async createChatSession(createOpts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
      const botId = createOpts.sessionId ?? 'bot'
      const listeners = new Set<(ev: AgentChatEvent) => void>()
      const emit = (ev: AgentChatEvent) => {
        for (const l of listeners) l(ev)
      }
      const customByName = new Map((createOpts.toolSet?.customTools ?? []).map((t) => [t.name, t]))
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const tool = customByName.get(name)
        if (!tool) {
          return { text: `Unknown tool: ${name}`, isError: true }
        }
        const toolCallId = `tc-${Math.random().toString(36).slice(2, 8)}`
        if (createOpts.beforeToolCall) {
          const decision = await createOpts.beforeToolCall({ toolCallId, toolName: name, input: args })
          if (decision?.block) {
            return { text: decision.reason, isError: true }
          }
        }
        const res = await tool.execute(args, undefined, toolCallId)
        return {
          text: res.text,
          details: res.details,
          isError: Boolean(res.isError),
        }
      }
      sessionTools.set(botId, callTool)

      let activeModel: AgentModelInfo | null = models[0] ?? null
      return {
        sessionFile: createOpts.sessionFile ?? path.join(createOpts.cwd, 'chat-history.jsonl'),
        get model() {
          return activeModel
        },
        get isStreaming() {
          return false
        },
        get isCompacting() {
          return false
        },
        subscribe(listener) {
          listeners.add(listener as (ev: AgentChatEvent) => void)
          return () => listeners.delete(listener as (ev: AgentChatEvent) => void)
        },
        async prompt(message) {
          if (options?.onPrompt) {
            await options.onPrompt({ botId, message, emit, callTool })
            return
          }
          emit({ type: 'text', delta: 'OK' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
        async steer() {},
        async abort() {},
        async setModel(provider, id) {
          activeModel = models.find((m) => m.provider === provider && m.id === id) ?? activeModel ?? TEST_MODEL
          return activeModel
        },
        async syncModel(ref) {
          activeModel = ref ? (models.find((m) => m.provider === ref.provider && m.id === ref.id) ?? activeModel) : (models[0] ?? null)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        dispose() {
          listeners.clear()
        },
      }
    },
  }

  return { backend, sessionTools }
}

function createFakeMcpService(initialServers: Array<{ name: string; enabled: boolean; defaultForNewBots?: boolean }>) {
  const servers = initialServers.map((s) => ({
    name: s.name,
    enabled: s.enabled,
    defaultForNewBots: Boolean(s.defaultForNewBots),
    config: { command: 'node', args: ['-e', 'process.exit(0)'], enabled: s.enabled },
  }))
  const svc = {
    servers,
    async list() {
      return {
        servers: servers.map((s) => ({
          name: s.name,
          config: { ...s.config, enabled: s.enabled },
          enabled: s.enabled,
          defaultForNewBots: s.defaultForNewBots,
          status: { state: 'idle' as const, tools: [] },
        })),
      }
    },
    async defaultServerNamesForNewBots() {
      return servers.filter((s) => s.enabled && s.defaultForNewBots).map((s) => s.name)
    },
    async resolveBotMcpConfig(names: readonly string[]) {
      const enabledNames = names.filter((n) => servers.some((s) => s.name === n && s.enabled))
      return {
        configPath: null,
        assignedEnabledNames: enabledNames,
        warnings: [],
      }
    },
  }
  return svc as unknown as McpService & {
    servers: Array<{ name: string; enabled: boolean; defaultForNewBots: boolean; config: Record<string, unknown> }>
  }
}

async function createFullEnv(options?: {
  models?: AgentModelInfo[]
  mcpServers?: Array<{ name: string; enabled: boolean; defaultForNewBots?: boolean }>
  antigravityCliBin?: string | null
  writeAgentsMd?: (target: string, content: string) => Promise<void>
  timezone?: string
  defaultExternalSkillsDir?: string | null
}) {
  const dataDir = await makeTempDir()
  const eventBus = createEventBus()
  cleanups.push(() => eventBus.dispose())
  const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
  cleanups.push(() => sharedDb.close())
  const jobs = createJobsService({ sharedDb, manual: true, eventBus })
  cleanups.push(() => jobs.shutdown())
  const mcp = options?.mcpServers ? createFakeMcpService(options.mcpServers) : undefined
  const fakePi = createFakePiBackend({ models: options?.models })
  const toolCatalog = new BotToolRegistry()

  let routineSvcRef: ReturnType<typeof createRoutineService> | null = null

  const botsSvc = createBotsApi({
    backend: fakePi.backend,
    dataDir: () => dataDir,
    toolCatalog,
    eventBus,
    mcp,
    initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS },
    initialUserContext: { timezone: options?.timezone ?? 'Pacific/Auckland' },
    defaultExternalSkillsDir: options?.defaultExternalSkillsDir ?? path.join(dataDir, 'no-default-external'),
    enableExternalSkillWatching: false,
    antigravityCliBin: options?.antigravityCliBin !== undefined ? options.antigravityCliBin : null,
    getRoutineService: () => routineSvcRef,
    ...(options?.writeAgentsMd ? { writeAgentsMd: options.writeAgentsMd } : {}),
    emitEvent: () => {},
  })
  cleanups.push(() => botsSvc.shutdown())

  const routines = createRoutineService({
    getDb: () => botsSvc.getDb(),
    jobs,
    bots: {
      deliverRoutineTrigger: (input) => botsSvc.deliverRoutineTrigger(input),
      hasQueuedRoutinePrompt: (botId, routineId) => botsSvc.hasQueuedRoutinePrompt(botId, routineId),
      hasPendingRoutineRun: (runId) => botsSvc.hasPendingRoutineRun(runId),
      cancelQueuedRoutinePrompts: (botId, routineId) => botsSvc.cancelQueuedRoutinePrompts(botId, routineId),
      getBotName: (botId) => botsSvc.getBotContext(botId)?.botName ?? null,
    },
    getTimezone: () => botsSvc.getUserContext().timezone,
    eventBus,
  })
  routineSvcRef = routines
  routines.registerTools(toolCatalog)
  await botsSvc.ready

  return { dataDir, eventBus, sharedDb, jobs, mcp, fakePi, toolCatalog, botsSvc, routines }
}

describe('Shared Bot Templates validators & selector resolution (TR-2)', () => {
  it('validates backend-specific models, capability-gated MCP, 32 KiB / no-NUL instructions, skills, rules, and cron-only routines', () => {
    // Pi template requires model
    const missingModel = validateBotTemplateInput({
      name: 'Pi Tpl',
      backend: 'pi',
    })
    expect(missingModel.ok).toBe(false)
    if (!missingModel.ok) expect(missingModel.fieldErrors.model).toBeTruthy()

    // CLI template requires cliHarnessId + cliModel and rejects non-empty MCP
    const cliWithMcp = validateBotTemplateInput({
      name: 'CLI Tpl',
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      mcpServers: ['github'],
    })
    expect(cliWithMcp.ok).toBe(false)
    if (!cliWithMcp.ok) expect(cliWithMcp.fieldErrors.mcpServers).toMatch(/Pi bot templates/i)

    // Instructions bounds: 32 KiB & no NUL bytes
    expect(validateBotInstructions('bad\0text').ok).toBe(false)
    const oversized = 'a'.repeat(MAX_BOT_INSTRUCTIONS_BYTES + 1)
    expect(validateBotInstructions(oversized).ok).toBe(false)
    expect(validateBotInstructions('   ').ok).toBe(true)
    const blankRes = validateBotInstructions('   ')
    if (blankRes.ok) expect(blankRes.value).toBeNull()

    // Local skill intra-template slug collision & attachment rejection
    const dupSkill = validateBotTemplateInput({
      name: 'Dup Skills',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      localSkills: [
        { name: 'triage-guide', description: 'First', content: 'Body 1' },
        { name: 'triage-guide', description: 'Second', content: 'Body 2' },
      ],
    })
    expect(dupSkill.ok).toBe(false)
    if (!dupSkill.ok) expect(dupSkill.fieldErrors.localSkills).toMatch(/Duplicate template-local skill/i)

    // Rule cap
    const tooManyRules = validateBotTemplateInput({
      name: 'Too Many Rules',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      rules: Array.from({ length: BOT_RULE_MAX_PER_BOT + 1 }, (_, i) => `Rule ${i + 1}`),
    })
    expect(tooManyRules.ok).toBe(false)
    if (!tooManyRules.ok) expect(tooManyRules.fieldErrors.rules).toMatch(/500/)

    // Routine cap & rejection of once and manual schedules
    const onceRoutine = validateBotTemplateInput({
      name: 'Once Routine',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      routines: [
        {
          name: 'One-off',
          instructions: 'Run once',
          schedule: { kind: 'once', at: '2027-01-01T09:00' },
          enabled: true,
        },
      ],
    })
    expect(onceRoutine.ok).toBe(false)
    if (!onceRoutine.ok) expect(onceRoutine.fieldErrors.routines).toMatch(/once/i)

    const manualRoutine = validateBotTemplateInput({
      name: 'Manual Routine',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      routines: [
        {
          name: 'On demand',
          instructions: 'Run manually',
          schedule: { kind: 'manual' } as unknown as { kind: 'cron'; expression: string },
          enabled: true,
        },
      ],
    })
    expect(manualRoutine.ok).toBe(false)
    if (!manualRoutine.ok) {
      expect(manualRoutine.fieldErrors.routines).toMatch(/manual/i)
      expect(manualRoutine.fieldErrors.routines).toMatch(/cron/i)
    }

    const tooManyRoutines = validateBotTemplateInput({
      name: 'Many Routines',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      routines: Array.from({ length: MAX_ROUTINES_PER_BOT + 1 }, (_, i) => ({
        name: `R${i}`,
        instructions: 'Do work',
        schedule: { kind: 'cron', expression: '0 9 * * *' },
        enabled: true,
      })),
    })
    expect(tooManyRoutines.ok).toBe(false)
    if (!tooManyRoutines.ok) expect(tooManyRoutines.fieldErrors.routines).toMatch(/50/)
  })

  it('evaluates tri-state effective assignment and deterministic ID-before-name selector resolution', () => {
    expect(evaluateEffectiveBotTemplateAssignment(false, 'inherit')).toEqual({ effectiveAssigned: false, assignedViaGlobal: false })
    expect(evaluateEffectiveBotTemplateAssignment(true, 'inherit')).toEqual({ effectiveAssigned: true, assignedViaGlobal: true })
    expect(evaluateEffectiveBotTemplateAssignment(true, 'exclude')).toEqual({ effectiveAssigned: false, assignedViaGlobal: false })
    expect(evaluateEffectiveBotTemplateAssignment(false, 'include')).toEqual({ effectiveAssigned: true, assignedViaGlobal: false })

    // Zero assigned templates -> actionable guidance
    const none = resolveBotCreationTemplateSelector('anything', [])
    expect(none.ok).toBe(false)
    if (!none.ok) {
      expect(none.code).toBe('no_templates_assigned')
      expect(none.message).toContain('Preferences › Bot Templates')
    }

    // Exact ID wins over matching name
    const t1 = {
      id: 'bot-tpl-a',
      name: 'Reviewer',
      about: 'A',
      backend: 'pi' as const,
      cliHarnessId: null,
      model: { provider: 'standin', id: 'stand-in' },
      cliModel: null,
      reasoningEffort: null,
      cliReasoningEffort: null,
      hasInstructions: false,
      librarySkillCount: 0,
      localSkillCount: 0,
      ruleCount: 0,
      routineCount: 0,
      mcpServerCount: 0,
    }
    const t2 = { ...t1, id: 'bot-tpl-b', name: 'bot-tpl-a' }
    const byId = resolveBotCreationTemplateSelector('bot-tpl-a', [t2, t1])
    expect(byId.ok).toBe(true)
    if (byId.ok) expect(byId.template.id).toBe('bot-tpl-a')

    // Case-insensitive trimmed unique name match
    const byName = resolveBotCreationTemplateSelector('  reviewer  ', [t1])
    expect(byName.ok).toBe(true)
    if (byName.ok) expect(byName.template.id).toBe('bot-tpl-a')

    // Ambiguous name fails cleanly
    const dup = resolveBotCreationTemplateSelector('reviewer', [t1, { ...t1, id: 'bot-tpl-c', name: 'Reviewer' }])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.code).toBe('template_ambiguous')
  })

  it('renders ## Instructions after ## About and keeps AGENTS.md static guidance within word caps (Pi <= 275, CLI <= 295)', () => {
    const variants = [
      { backend: 'pi' as const, parentBotId: null },
      { backend: 'pi' as const, parentBotId: 'owner-bot', parentBotName: 'Lead' },
      { backend: 'cli-agent' as const, cliHarnessId: 'antigravity' as const, parentBotId: null },
      { backend: 'cli-agent' as const, cliHarnessId: 'antigravity' as const, parentBotId: 'owner-bot', parentBotName: 'Lead' },
    ]
    for (const v of variants) {
      const md = renderBotAgentsMd({
        id: 'test-bot',
        name: 'Test Bot',
        createdAt: Date.UTC(2026, 11, 30),
        about: 'Handles triage.',
        instructions: 'Always cite ticket numbers.\nNever guess.',
        backend: v.backend,
        cliHarnessId: v.cliHarnessId ?? null,
        parentBotId: v.parentBotId,
        parentBotName: v.parentBotName,
      })
      expect(md).toContain('## About\n\nHandles triage.\n\n## Instructions\n\nAlways cite ticket numbers.\nNever guess.\n\n## About the user')
      if (!v.parentBotId) {
        expect(md).toContain('list_bot_templates')
        expect(md).toContain('create_bot')
      }
      const guidanceStart = md.indexOf('## Conversation history and rules')
      const cleaned = md
        .slice(guidanceStart)
        .replace(/You are a team member[\s\S]*?(?=\n\n## OpenGit tools)/, '')
      const words = cleaned.trim().split(/\s+/).filter(Boolean)
      expect(words.length).toBeLessThanOrEqual(v.backend === 'cli-agent' ? 295 : 275)
    }
  })
})

describe('bots.sqlite forward-only migration v31 -> v32 (TR-1)', () => {
  it('upgrades a real v31 database to v32 preserving bots and adding instructions, provenance, and template tables with FK cascades', async () => {
    const dir = await makeTempDir('opengit-mig-v32-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a real v31 database using migrations 1..31
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'bots',
      filePath: dbPath,
      migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 31),
      maxKnownVersion: 31,
    })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, about, backend, settings, mcp_servers, greeted, unread, pinned, avatar_kind, avatar_color, avatar_emoji)
         VALUES ('legacy-v31', 'Legacy Bot', 1000, 1000, 'Old about', 'pi', '{}', '[]', 0, 0, 0, 'emoji', 'blue', '🤖')`,
      )
      .run()
    raw.close()

    // Open with v32 migrator
    expect(BOTS_SCHEMA_VERSION).toBe(39)
    const db = openBotsDb(dbPath)
    cleanups.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(39)

    // Verify legacy bot preserved with null instructions & null provenance
    const legacy = db.getBot('legacy-v31')
    expect(legacy).not.toBeNull()
    expect(legacy!.about).toBe('Old about')
    expect(legacy!.instructions).toBeNull()
    expect(legacy!.templateProvenance).toBeNull()

    // Verify new columns and tables
    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'instructions')).toBe(true)
      expect(hasColumn(verify, 'bots', 'template_id')).toBe(true)
      expect(hasColumn(verify, 'bots', 'template_name')).toBe(true)
      expect(hasColumn(verify, 'bots', 'template_revision')).toBe(true)
      expect(hasColumn(verify, 'bots', 'template_instantiated_at')).toBe(true)
      expect(hasColumn(verify, 'bots', 'template_snapshot_digest')).toBe(true)
    } finally {
      verify.close()
    }

    // Verify bot deletion cascades bot_template_assignments while template deletion preserves provenance & revisions
    const valid = validateBotTemplateInput({
      name: 'Migration Tpl',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
    })
    expect(valid.ok).toBe(true)
    if (!valid.ok) return
    const { template } = db.botTemplates.createTemplate(valid.value)
    db.botTemplates.setBotOverrides('legacy-v31', [{ templateId: template.id, mode: 'include' }])
    expect(db.botTemplates.listOverridesForBot('legacy-v31')).toHaveLength(1)

    db.deleteBot('legacy-v31')
    expect(db.botTemplates.listOverridesForBot('legacy-v31')).toHaveLength(0)
    expect(db.botTemplates.listRevisions(template.id)).toHaveLength(1)
  })
})

describe('Bot Templates CRUD, impact warnings, tri-state assignments, and deletion rules (FR-1, FR-2, Addendum)', () => {
  it('enforces CRUD, stable IDs across rename, immutable revisions, skill/MCP delete impacts, and blocked delete with unassignFirst', async () => {
    const env = await createFullEnv({
      mcpServers: [
        { name: 'github', enabled: true },
        { name: 'disabled-mcp', enabled: false },
      ],
    })
    const libSkill = await env.botsSvc.api.saveLibrarySkill({
      name: 'triage-sop',
      description: 'Triage standard operating procedure',
      content: '# Triage SOP\n\nStep 1.',
    })
    const bot = await env.botsSvc.api.create({ name: 'Lead', about: 'Owner bot' })

    // Rejects disabled MCP server & colliding local skill name on save
    await expect(
      env.botsSvc.botTemplates.api.create({
        name: 'Bad MCP',
        backend: 'pi',
        model: { provider: 'standin', id: 'stand-in' },
        mcpServers: ['disabled-mcp'],
      }),
    ).rejects.toThrow(/disabled/i)

    await expect(
      env.botsSvc.botTemplates.api.create({
        name: 'Colliding Skill',
        backend: 'pi',
        model: { provider: 'standin', id: 'stand-in' },
        librarySkillIds: [libSkill.skill.id],
        localSkills: [{ name: 'triage-sop', description: 'Dup', content: 'Body' }],
      }),
    ).rejects.toThrow(/collides/i)

    // Create valid template
    const created = await env.botsSvc.botTemplates.api.create({
      name: 'Reviewer Preset',
      about: 'Use for PR reviews.',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      reasoningEffort: 'high',
      instructions: 'Be thorough.',
      mcpServers: ['github'],
      librarySkillIds: [libSkill.skill.id],
      localSkills: [{ name: 'review-notes', description: 'Review format', content: '# Format\nConcise.' }],
      rules: ['Rule A', 'Rule B'],
      routines: [
        {
          name: 'Morning Check',
          instructions: 'Check open PRs',
          schedule: { kind: 'cron', expression: '0 9 * * 1-5' },
          enabled: true,
        },
      ],
    })
    expect(created.id).toMatch(/^bot-tpl-/)
    expect(created.currentRevision).toBe(1)

    // Duplicate case-insensitive trimmed name rejected
    await expect(
      env.botsSvc.botTemplates.api.create({
        name: '  reviewer preset  ',
        backend: 'pi',
        model: { provider: 'standin', id: 'stand-in' },
      }),
    ).rejects.toThrow(/already exists/i)

    // Rename preserves immutable ID and increments revision
    const updated = await env.botsSvc.botTemplates.api.update(created.id, {
      name: 'PR Reviewer v2',
      about: 'Updated guidance.',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      mcpServers: ['github'],
      librarySkillIds: [libSkill.skill.id],
      assignToAllBots: true,
    })
    expect(updated.id).toBe(created.id)
    expect(updated.currentRevision).toBe(2)
    expect(updated.assignToAllBots).toBe(true)
    expect(updated.effectiveBotCount).toBe(1)

    // Skill Library delete-impact and MCP delete-impact surface Bot Template name
    const skillImpact = await env.botsSvc.api.getLibrarySkillDeleteImpact(libSkill.skill.id)
    expect(skillImpact?.botTemplateCount).toBe(1)
    expect(skillImpact?.botTemplateNames).toEqual(['PR Reviewer v2'])
    const mcpImpact = await env.botsSvc.botTemplates.api.getMcpServerImpact('github')
    expect(mcpImpact).toEqual([{ id: created.id, name: 'PR Reviewer v2' }])

    // Delete blocked while assignToAllBots is enabled
    const blockedGlobal = await env.botsSvc.botTemplates.api.delete(created.id)
    expect(blockedGlobal.deleted).toBe(false)
    expect(blockedGlobal.blocked).toBe(true)
    expect(blockedGlobal.assignToAllBots).toBe(true)

    // Disable global toggle, add explicit include -> still blocked!
    await env.botsSvc.botTemplates.api.update(created.id, {
      name: 'PR Reviewer v2',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: false,
    })
    await env.botsSvc.botTemplates.api.setBotOverrides(bot.id, [{ templateId: created.id, mode: 'include' }])
    const blockedExplicit = await env.botsSvc.botTemplates.api.delete(created.id)
    expect(blockedExplicit.deleted).toBe(false)
    expect(blockedExplicit.blocked).toBe(true)

    // Unassign-and-delete succeeds and cleans up override rows while preserving revision history
    const deleted = await env.botsSvc.botTemplates.api.delete(created.id, { unassignFirst: true })
    expect(deleted.deleted).toBe(true)
    expect(await env.botsSvc.botTemplates.api.list()).toHaveLength(0)
    expect(env.botsSvc.getDb()!.botTemplates.listOverridesForBot(bot.id)).toHaveLength(0)
    expect(env.botsSvc.getDb()!.botTemplates.listRevisions(created.id).length).toBeGreaterThanOrEqual(3)
  })

  it('enforces tri-state assignToAllBots / inherit / include / exclude live across existing and future bots', async () => {
    const env = await createFullEnv()
    const botA = await env.botsSvc.api.create({ name: 'Bot A', about: 'A' })
    const botB = await env.botsSvc.api.create({ name: 'Bot B', about: 'B' })

    const tplGlobal = await env.botsSvc.botTemplates.api.create({
      name: 'Global Worker',
      about: 'Globally assigned',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: true,
    })
    const tplExplicit = await env.botsSvc.botTemplates.api.create({
      name: 'Special Worker',
      about: 'Explicit only',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: false,
    })

    // Exclude Bot B from tplGlobal, Include Bot B in tplExplicit
    await env.botsSvc.botTemplates.api.setBotOverrides(botB.id, [
      { templateId: tplGlobal.id, mode: 'exclude' },
      { templateId: tplExplicit.id, mode: 'include' },
    ])

    // Bot A inherits tplGlobal only
    expect(env.botsSvc.botTemplates.listEffectiveTemplatesForBotSync(botA.id).map((t) => t.id)).toEqual([tplGlobal.id])
    // Bot B excluded from tplGlobal, explicitly included in tplExplicit
    expect(env.botsSvc.botTemplates.listEffectiveTemplatesForBotSync(botB.id).map((t) => t.id)).toEqual([tplExplicit.id])

    // Future newly created bot inherits tplGlobal automatically with zero explicit override rows
    const botC = await env.botsSvc.api.create({ name: 'Bot C', about: 'Future bot' })
    expect(env.botsSvc.getDb()!.botTemplates.listOverridesForBot(botC.id)).toEqual([])
    expect(env.botsSvc.botTemplates.listEffectiveTemplatesForBotSync(botC.id).map((t) => t.id)).toEqual([tplGlobal.id])

    // Disabling assignToAllBots immediately removes effective assignment from inheriting bots
    await env.botsSvc.botTemplates.api.update(tplGlobal.id, {
      name: 'Global Worker',
      about: 'Globally assigned',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: false,
    })
    expect(env.botsSvc.botTemplates.listEffectiveTemplatesForBotSync(botA.id)).toEqual([])
    expect(env.botsSvc.botTemplates.listEffectiveTemplatesForBotSync(botC.id)).toEqual([])
  })
})

describe('Tool contract, MCP bridge parity, atomic instantiation, rollback, and post-creation mutability (FR-3..FR-6, TR-3..TR-9)', () => {
  it('enforces workflowEligible=false, sanitized list_bot_templates, override rejection, and botMcpBridge parity', async () => {
    const env = await createFullEnv({
      mcpServers: [{ name: 'docs-mcp', enabled: true, defaultForNewBots: true }],
    })
    const parent = await env.botsSvc.api.create({ name: 'Coordinator', about: 'Top-level', mcpServers: ['docs-mcp'] })

    // Verify workflowEligible: false on both list_bot_templates and create_bot
    const workflowTools = env.toolCatalog.listWorkflowTools().map((t) => t.name)
    expect(workflowTools).not.toContain('list_bot_templates')
    expect(workflowTools).not.toContain('create_bot')
    expect(env.toolCatalog.get('list_bot_templates')).toMatchObject({
      category: 'agent-management',
      scope: 'bot',
      workflowEligible: false,
      readOnlySafe: true,
      mutating: false,
      approval: 'none',
    })
    expect(env.toolCatalog.get('create_bot')).toMatchObject({
      category: 'agent-management',
      scope: 'bot',
      workflowEligible: false,
      mutating: true,
      approval: 'none',
    })

    // Hydrate parent session so we can call tools directly AND also test MCP bridge parity
    await env.botsSvc.api.prompt(parent.id, 'init')
    const exec = env.fakePi.sessionTools.get(parent.id)!

    // Zero assigned templates -> list_bot_templates returns empty, create_bot fails with actionable guidance
    const emptyList = await exec('list_bot_templates', {})
    expect(emptyList.isError).toBe(false)
    expect(emptyList.text).toContain('Preferences › Bot Templates')

    const deniedCreate = await exec('create_bot', { template: 'Anything', name: 'Child', about: 'Help' })
    expect(deniedCreate.isError).toBe(true)
    expect((deniedCreate.details as { code?: string })?.code).toBe('no_templates_assigned')
    expect(deniedCreate.text).toContain('Preferences › Bot Templates')

    // Raw override keys rejected with invalid_input
    for (const forbidden of [
      { model: 'standin/stand-in' },
      { backend: 'pi' },
      { mcpServers: ['docs-mcp'] },
      { instructions: 'hack' },
      { rules: ['hack'] },
      { routines: [] },
      { localSkills: [] },
      { librarySkillIds: [1] },
      { botTemplates: [] },
      { assignToAllBots: true },
    ]) {
      const res = await exec('create_bot', { template: 'x', name: 'Child', about: 'Role', ...forbidden })
      expect(res.isError).toBe(true)
      expect((res.details as { code?: string })?.code).toBe('invalid_input')
    }

    // Create template with secret-like instructions/rules/localSkills & verify list_bot_templates omits bodies
    const secretMarker = 'TOP_SECRET_TEMPLATE_BODY_DO_NOT_EXPOSE'
    const tpl = await env.botsSvc.botTemplates.api.create({
      name: 'Secret Preset',
      about: 'Safe selection guidance',
      backend: 'pi',
      model: { provider: 'standin', id: 'alt-model' },
      instructions: secretMarker,
      rules: [`Rule containing ${secretMarker}`],
      localSkills: [{ name: 'private-skill', description: 'Desc', content: secretMarker }],
    })
    await env.botsSvc.botTemplates.api.setBotOverrides(parent.id, [{ templateId: tpl.id, mode: 'include' }])

    const listed = await exec('list_bot_templates', {})
    expect(listed.isError).toBe(false)
    expect(listed.text).toContain('Secret Preset')
    expect(listed.text).toContain(tpl.id)
    expect(listed.text).not.toContain(secretMarker)
    expect(JSON.stringify(listed.details)).not.toContain(secretMarker)

    // Verify botMcpBridge exposes identical list_bot_templates & create_bot contracts for CLI-backed bots
    const bridge = createBotMcpBridgeServer()
    cleanups.push(() => bridge.close())
    const session = await bridge.registerSession({
      botId: parent.id,
      getBotName: () => parent.name,
      homeDir: parent.homeDir,
      registry: env.toolCatalog,
      getProfileIdentity: defaultBotProfileIdentity,
      emit: () => {},
    })
    const rpc = async (method: string, params?: unknown) => {
      const res = await fetch(session.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      return (await res.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } }
    }
    const mcpTools = await rpc('tools/list')
    const mcpToolNames = (mcpTools.result?.tools ?? []).map((t) => t.name)
    expect(mcpToolNames).toContain('list_bot_templates')
    expect(mcpToolNames).toContain('create_bot')

    const mcpListed = await rpc('tools/call', { name: 'list_bot_templates', arguments: {} })
    expect(mcpListed.result?.isError).not.toBe(true)
    expect(mcpListed.result?.content?.[0]?.text).toContain(tpl.id)
    expect(mcpListed.result?.content?.[0]?.text).not.toContain(secretMarker)

    const mcpRejectedOverride = await rpc('tools/call', {
      name: 'create_bot',
      arguments: { template: tpl.id, name: 'McpBad', about: 'Role', instructions: 'nope' },
    })
    expect(mcpRejectedOverride.result?.isError).toBe(true)

    // Bot update_bot rejects assignment & provenance fields without partial mutation
    const badUpdate = await exec('update_bot', {
      about: 'Should not apply',
      botTemplates: [],
    })
    expect(badUpdate.isError).toBe(true)
    expect(env.botsSvc.getDb()!.getBot(parent.id)?.about).toBe('Top-level')

    const badProvenance = await exec('update_bot', {
      about: 'Should not apply',
      templateId: 'spoofed',
    })
    expect(badProvenance.isError).toBe(true)
    expect(env.botsSvc.getDb()!.getBot(parent.id)?.about).toBe('Top-level')
  })

  it('atomically instantiates complete sub-bot state (instructions, ordered rules, skills, library inclusions, explicit empty MCP, cron routines + jobs, provenance) and allows full post-creation mutability', async () => {
    const env = await createFullEnv({
      mcpServers: [
        { name: 'default-mcp', enabled: true, defaultForNewBots: true },
        { name: 'parent-mcp', enabled: true, defaultForNewBots: false },
      ],
    })
    const libSkill = await env.botsSvc.api.saveLibrarySkill({
      name: 'shared-ops',
      description: 'Shared ops runbook',
      content: '# Shared Ops',
      includeInAllBots: true,
    })

    // Parent has parent-mcp AND default-mcp exists, while template explicitly has mcpServers: []!
    const parent = await env.botsSvc.api.create({
      name: 'Lead Bot',
      about: 'Orchestrator',
      mcpServers: ['parent-mcp', 'default-mcp'],
    })

    const tpl = await env.botsSvc.botTemplates.api.create({
      name: 'Full Preset',
      about: 'Complete worker template',
      backend: 'pi',
      model: { provider: 'standin', id: 'alt-model' },
      reasoningEffort: 'medium',
      instructions: 'Follow checklist strictly.',
      mcpServers: [], // explicit empty list — must NOT inherit parent-mcp or default-mcp!
      librarySkillIds: [libSkill.skill.id],
      localSkills: [{ name: 'local-audit', description: 'Local audit skill', content: '# Local Audit\nCheck diffs.' }],
      rules: ['First rule stays first', 'Second rule stays second', 'Third rule stays third'],
      routines: [
        {
          name: 'Enabled Digest',
          instructions: 'Send morning digest',
          schedule: { kind: 'cron', expression: '0 9 * * *' },
          enabled: true,
        },
        {
          name: 'Paused Weekly',
          instructions: 'Weekly summary',
          schedule: { kind: 'cron', expression: '0 10 * * 1' },
          enabled: false,
        },
      ],
    })
    await env.botsSvc.botTemplates.api.setBotOverrides(parent.id, [{ templateId: tpl.id, mode: 'include' }])

    await env.botsSvc.api.prompt(parent.id, 'init')
    const parentExec = env.fakePi.sessionTools.get(parent.id)!

    // Create sub-bot using template name
    const createRes = await parentExec('create_bot', {
      template: 'Full Preset',
      name: 'Audit Worker',
      about: 'Task-specific audit role.',
    })
    expect(createRes.isError).toBe(false)
    const childId = (createRes.details as { bot: { id: string } }).bot.id
    expect(childId).toBeTruthy()

    const db = env.botsSvc.getDb()!
    const child = db.getBot(childId)!
    expect(child.parentBotId).toBe(parent.id)
    expect(child.model).toEqual({ provider: 'standin', id: 'alt-model' })
    expect(child.reasoningEffort).toBe('medium')
    expect(child.instructions).toBe('Follow checklist strictly.')
    // Explicit empty MCP respected — zero parent or defaultForNewBots leakage!
    expect(child.mcpServers).toEqual([])
    // Child starts with zero explicit template overrides (no parent assignment inheritance)
    expect(db.botTemplates.listOverridesForBot(childId)).toEqual([])
    // Provenance recorded
    expect(child.templateProvenance).toMatchObject({
      templateId: tpl.id,
      templateName: 'Full Preset',
      templateRevision: 1,
    })
    expect(child.templateProvenance!.snapshotDigest).toMatch(/^[a-f0-9]{64}$/)

    // AGENTS.md rendered with ## About, ## Instructions, ordered ## Rules, and effective ## Skills
    const agentsMd = await fs.readFile(path.join(env.dataDir, 'bots', childId, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('## About\n\nTask-specific audit role.')
    expect(agentsMd).toContain('## Instructions\n\nFollow checklist strictly.')
    const idx1 = agentsMd.indexOf('- First rule stays first')
    const idx2 = agentsMd.indexOf('- Second rule stays second')
    const idx3 = agentsMd.indexOf('- Third rule stays third')
    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeGreaterThan(idx1)
    expect(idx3).toBeGreaterThan(idx2)
    expect(agentsMd).toContain('local-audit')
    expect(agentsMd).toContain('shared-ops')

    // Skill Library inclusion row persisted as explicit mode='include' (survives toggling includeInAllBots off!)
    const inc = db.skillLibrary.listInclusionsForBot(childId).find((r) => r.skillRefId === String(libSkill.skill.id))
    expect(inc?.mode).toBe('include')
    await env.botsSvc.api.setLibrarySkillIncludeInAllBots({ source: 'library', id: String(libSkill.skill.id) }, false)
    const agentsAfterToggleOff = await fs.readFile(path.join(env.dataDir, 'bots', childId, 'AGENTS.md'), 'utf8')
    expect(agentsAfterToggleOff).toContain('shared-ops')

    // Routines created with fresh IDs, scheduleRevision=1, empty run history; only enabled routine gets scheduled job
    const childRoutines = env.routines.listRoutines(childId)
    expect(childRoutines).toHaveLength(2)
    const enabledRoutine = childRoutines.find((r) => r.name === 'Enabled Digest')!
    const pausedRoutine = childRoutines.find((r) => r.name === 'Paused Weekly')!
    expect(enabledRoutine.scheduleRevision).toBe(1)
    expect(enabledRoutine.enabled).toBe(true)
    expect(enabledRoutine.nextRunAt).not.toBeNull()
    expect(env.routines.listRoutineRuns(childId, enabledRoutine.id)).toEqual([])
    expect(env.jobs.getScheduled(`routine.fire:${enabledRoutine.id}`)).not.toBeNull()

    expect(pausedRoutine.scheduleRevision).toBe(1)
    expect(pausedRoutine.enabled).toBe(false)
    expect(pausedRoutine.nextRunAt).toBeNull()
    expect(env.jobs.getScheduled(`routine.fire:${pausedRoutine.id}`)).toBeNull()

    // Post-creation mutability: sub-bot edits its own instructions, model, MCP, and owner edits sub-bot via update_bot
    await env.botsSvc.api.prompt(childId, 'init child')
    const childExec = env.fakePi.sessionTools.get(childId)!
    const selfUpdate = await childExec('update_bot', {
      instructions: 'Self-updated instructions.',
      mcpServers: ['default-mcp'],
    })
    expect(selfUpdate.isError, selfUpdate.text).toBe(false)
    expect(db.getBot(childId)?.instructions).toBe('Self-updated instructions.')
    expect(db.getBot(childId)?.mcpServers).toEqual(['default-mcp'])
    const agentsAfterSelfEdit = await fs.readFile(path.join(env.dataDir, 'bots', childId, 'AGENTS.md'), 'utf8')
    expect(agentsAfterSelfEdit).toContain('## Instructions\n\nSelf-updated instructions.')

    // Channel owner updates sub-bot instructions
    const ownerUpdate = await parentExec('update_bot', {
      botId: childId,
      instructions: 'Owner-updated instructions.',
    })
    expect(ownerUpdate.isError).toBe(false)
    expect(db.getBot(childId)?.instructions).toBe('Owner-updated instructions.')

    // Template edit + delete NEVER mutates existing sub-bot; provenance survives rename/unassign/delete!
    await env.botsSvc.botTemplates.api.update(tpl.id, {
      name: 'Renamed Preset',
      about: 'Changed',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      instructions: 'Completely different template instructions.',
    })
    expect(db.getBot(childId)?.instructions).toBe('Owner-updated instructions.')
    expect(db.getBot(childId)?.model).toEqual({ provider: 'standin', id: 'alt-model' })

    const delRes = await env.botsSvc.botTemplates.api.delete(tpl.id, { unassignFirst: true })
    expect(delRes.deleted).toBe(true)
    const afterDelete = db.getBot(childId)!
    expect(afterDelete.instructions).toBe('Owner-updated instructions.')
    expect(afterDelete.templateProvenance).toMatchObject({
      templateId: tpl.id,
      templateName: 'Full Preset',
      templateRevision: 1,
    })

    // Remote Web sanitization preserves botTemplates + templateProvenance and strips local paths
    const { bots } = await env.botsSvc.api.list()
    const childSummary = bots.find((b) => b.id === childId)!
    const safeWeb = sanitizeBotSummaryForWeb(childSummary)
    expect(safeWeb.templateProvenance).toEqual(childSummary.templateProvenance)
    expect(safeWeb.instructions).toBe('Owner-updated instructions.')
    expect((safeWeb as Record<string, unknown>).homeDir).toBeUndefined()
  })

  it('rolls back DB rows, channel events, home folder, and scheduled jobs completely on preflight, AGENTS.md write, or jobs failure', async () => {
    let failAgentsWrite = false
    const env = await createFullEnv({
      mcpServers: [{ name: 'live-mcp', enabled: true }],
      writeAgentsMd: async (target, content) => {
        if (failAgentsWrite) {
          throw new Error('Simulated disk full during AGENTS.md write')
        }
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
      },
    })
    const parent = await env.botsSvc.api.create({ name: 'Rollback Lead', about: 'Tests rollback' })
    const tpl = await env.botsSvc.botTemplates.api.create({
      name: 'Rollback Preset',
      about: 'With rules, skills, and 2 enabled routines',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      instructions: 'Be atomic.',
      mcpServers: ['live-mcp'],
      localSkills: [{ name: 'atomic-skill', description: 'Skill', content: 'Content' }],
      rules: ['Atomic rule'],
      routines: [
        { name: 'R1', instructions: 'Run 1', schedule: { kind: 'cron', expression: '0 9 * * *' }, enabled: true },
        { name: 'R2', instructions: 'Run 2', schedule: { kind: 'cron', expression: '0 10 * * *' }, enabled: true },
      ],
      assignToAllBots: true,
    })

    await env.botsSvc.api.prompt(parent.id, 'init')
    const exec = env.fakePi.sessionTools.get(parent.id)!
    const botsRoot = path.join(env.dataDir, 'bots')
    const dirsBefore = (await fs.readdir(botsRoot)).sort()
    const teamBefore = (await env.botsSvc.api.getTeam(parent.id)).events.length

    // 1. Simulated AGENTS.md write failure -> full rollback
    failAgentsWrite = true
    const writeFailRes = await exec('create_bot', { template: tpl.id, name: 'Should Rollback FS', about: 'Fail' })
    failAgentsWrite = false
    expect(writeFailRes.isError).toBe(true)
    expect(env.botsSvc.getDb()!.listBots()).toHaveLength(1)
    expect((await fs.readdir(botsRoot)).sort()).toEqual(dirsBefore)
    expect((await env.botsSvc.api.getTeam(parent.id)).events).toHaveLength(teamBefore)
    expect(env.jobs.listSummaries()).toHaveLength(0)

    // 2. Simulated jobs.schedule failure on 2nd routine -> cancels 1st job + rolls back DB + channel event + FS!
    const origSchedule = env.jobs.schedule.bind(env.jobs)
    let scheduleCalls = 0
    vi.spyOn(env.jobs, 'schedule').mockImplementation((...args) => {
      scheduleCalls++
      if (scheduleCalls === 2) {
        throw new Error('Simulated opengit.sqlite jobs write error')
      }
      return origSchedule(...args)
    })
    const jobsFailRes = await exec('create_bot', { template: tpl.id, name: 'Should Rollback Jobs', about: 'Fail' })
    vi.restoreAllMocks()
    expect(jobsFailRes.isError).toBe(true)
    expect(env.botsSvc.getDb()!.listBots()).toHaveLength(1)
    expect((await fs.readdir(botsRoot)).sort()).toEqual(dirsBefore)
    expect((await env.botsSvc.api.getTeam(parent.id)).events).toHaveLength(teamBefore)
    // All non-cancelled queued routine jobs must be 0 (1st job was cancelled during rollback)
    expect(env.jobs.listSummaries().filter((j) => j.state === 'queued')).toHaveLength(0)

    // 3. Preflight catches skill-name collision with newly added includeInAllBots external/library skill
    await env.botsSvc.api.saveLibrarySkill({
      name: 'atomic-skill',
      description: 'Colliding global skill',
      content: '# Collide',
      includeInAllBots: true,
    })
    const collisionRes = await exec('create_bot', { template: tpl.id, name: 'Should Fail Collision', about: 'Fail' })
    expect(collisionRes.isError).toBe(true)
    expect(collisionRes.text).toMatch(/collision/i)
    expect(env.botsSvc.getDb()!.listBots()).toHaveLength(1)

    // 4. Preflight catches degraded opengit.sqlite when template has enabled routines
    vi.spyOn(env.jobs, 'isDegraded').mockReturnValue(true)
    const degradedRes = await exec('create_bot', { template: tpl.id, name: 'Should Fail Degraded', about: 'Fail' })
    vi.restoreAllMocks()
    expect(degradedRes.isError).toBe(true)
    expect(degradedRes.text).toMatch(/degraded/i)
    expect(env.botsSvc.getDb()!.listBots()).toHaveLength(1)

    // 5. Preflight catches unavailable CLI harness
    const cliTpl = await env.botsSvc.botTemplates.api.create({
      name: 'Unavailable CLI',
      backend: 'cli-agent',
      cliHarnessId: 'antigravity',
      cliModel: 'gemini-2.5-pro',
      assignToAllBots: true,
    })
    const cliFailRes = await exec('create_bot', { template: cliTpl.id, name: 'No CLI', about: 'Fail' })
    expect(cliFailRes.isError).toBe(true)
    expect(cliFailRes.text).toMatch(/not installed|unavailable/i)
    expect(env.botsSvc.getDb()!.listBots()).toHaveLength(1)
  })

  it('setAssignToAllBots toggles immediately even with stale deleted skill / disabled MCP without bumping template revisions', async () => {
    const env = await createFullEnv({ mcpServers: [{ name: 'flaky-mcp', enabled: true }] })
    const parent = await env.botsSvc.api.create({ name: 'Toggle Lead', about: 'Top-level bot' })
    const savedSkill = await env.botsSvc.api.saveLibrarySkill({
      name: 'ephemeral-skill',
      description: 'Will be deleted while assigned',
      content: '# Ephemeral',
    })

    const tpl = await env.botsSvc.botTemplates.api.create({
      name: 'Stale Ref Preset',
      about: 'References a skill and MCP that will become stale',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      mcpServers: ['flaky-mcp'],
      librarySkillIds: [savedSkill.skill.id],
      assignToAllBots: true,
    })
    expect(tpl.currentRevision).toBe(1)
    expect(env.botsSvc.getDb()!.botTemplates.listRevisions(tpl.id)).toHaveLength(1)

    // Delete the Skill Library skill and disable the MCP server so references are now stale.
    await env.botsSvc.api.deleteLibrarySkill(savedSkill.skill.id)
    env.mcp!.servers[0].enabled = false

    // Full content update still validates references and rejects stale refs.
    await expect(
      env.botsSvc.botTemplates.api.update(tpl.id, {
        name: tpl.name,
        about: tpl.about,
        backend: 'pi',
        model: { provider: 'standin', id: 'stand-in' },
        mcpServers: ['flaky-mcp'],
        librarySkillIds: [savedSkill.skill.id],
        assignToAllBots: false,
      }),
    ).rejects.toThrow(/does not exist|disabled/i)

    // Dedicated assignment-only toggle succeeds immediately without revalidating stale refs or bumping revision!
    const unassigned = await env.botsSvc.botTemplates.api.setAssignToAllBots(tpl.id, false)
    expect(unassigned.assignToAllBots).toBe(false)
    expect(unassigned.currentRevision).toBe(1)
    expect(unassigned.effectiveBotCount).toBe(0)
    expect(env.botsSvc.getDb()!.botTemplates.listRevisions(tpl.id)).toHaveLength(1)

    // Effective assignment is revoked immediately for bots.
    await env.botsSvc.api.prompt(parent.id, 'init')
    const exec = env.fakePi.sessionTools.get(parent.id)!
    const listRes = await exec('list_bot_templates', {})
    expect(listRes.details).toMatchObject({ count: 0 })

    // Re-enabling assignment-only toggle also does not bump revision.
    const reenabled = await env.botsSvc.botTemplates.api.setAssignToAllBots(tpl.id, true)
    expect(reenabled.assignToAllBots).toBe(true)
    expect(reenabled.currentRevision).toBe(1)
    expect(env.botsSvc.getDb()!.botTemplates.listRevisions(tpl.id)).toHaveLength(1)

    // Disabling again unblocks normal deletion even with stale references still present!
    await env.botsSvc.botTemplates.api.setAssignToAllBots(tpl.id, false)
    const delRes = await env.botsSvc.botTemplates.api.delete(tpl.id)
    expect(delRes.deleted).toBe(true)
  })

  it('owner New bot prefill resolves authoritative revision snapshotDigest in main process and keeps provenance immutable', async () => {
    const env = await createFullEnv()
    const tpl = await env.botsSvc.botTemplates.api.create({
      name: 'Owner Prefill Base',
      about: 'Base preset for owner prefill',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      instructions: 'Template default instructions.',
      rules: ['Template rule 1'],
    })
    const rev1 = env.botsSvc.getDb()!.botTemplates.getTemplateRevision(tpl.id, 1)!
    expect(rev1.snapshotDigest).toMatch(/^[0-9a-f]{64}$/)

    // Simulate owner New bot prefill with customized instructions AND forged/empty client provenance fields.
    const ownerBot = await env.botsSvc.api.create({
      name: 'Owner Prefilled',
      about: 'Customized by owner',
      instructions: 'Owner edited instructions before create.',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      rules: ['Template rule 1'],
      templateProvenance: {
        templateId: tpl.id,
        templateRevision: 1,
        templateName: 'Forged Client Name',
        templateInstantiatedAt: 1,
        snapshotDigest: '',
      },
    })

    // Main process ignores empty/forged client provenance and stamps authoritative DB revision values.
    expect(ownerBot.instructions).toBe('Owner edited instructions before create.')
    expect(ownerBot.templateProvenance).toMatchObject({
      templateId: tpl.id,
      templateName: 'Owner Prefill Base',
      templateRevision: 1,
      snapshotDigest: rev1.snapshotDigest,
    })
    expect(ownerBot.templateProvenance!.templateInstantiatedAt).toBeGreaterThan(1)
    const agentsMd = await fs.readFile(path.join(ownerBot.homeDir, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('## Instructions\n\nOwner edited instructions before create.')

    // Updating (renaming + bumping to rev 2) and deleting the template leaves owner-prefilled provenance untouched.
    const updatedTpl = await env.botsSvc.botTemplates.api.update(tpl.id, {
      name: 'Renamed Preset',
      about: 'Updated preset',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      instructions: 'Rev 2 instructions.',
    })
    expect(updatedTpl.currentRevision).toBe(2)
    await env.botsSvc.botTemplates.api.delete(tpl.id)

    const persisted = env.botsSvc.getDb()!.getBot(ownerBot.id)!
    expect(persisted.templateProvenance).toEqual(ownerBot.templateProvenance)
    expect(persisted.instructions).toBe('Owner edited instructions before create.')

    // Unknown templateId in provenance is rejected rather than persisting bogus provenance.
    await expect(
      env.botsSvc.api.create({
        name: 'Bad Provenance Bot',
        about: 'Should fail',
        templateProvenance: { templateId: 'bot-tpl-does-not-exist' },
      }),
    ).rejects.toThrow(/does not exist/i)
  })

  it('bot creation and deletion emit botTemplates.changed refresh events and clean up per-bot overrides', async () => {
    const env = await createFullEnv()
    const changedReasons: Array<{ reason: string; affectedBotIds?: string[] }> = []
    env.eventBus.subscribe('botTemplates.changed', (payload) => {
      changedReasons.push({ reason: payload.reason, affectedBotIds: payload.affectedBotIds })
    })

    const globalTpl = await env.botsSvc.botTemplates.api.create({
      name: 'Global Refresh Tpl',
      about: 'Assigned globally',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: true,
    })
    const explicitTpl = await env.botsSvc.botTemplates.api.create({
      name: 'Explicit Refresh Tpl',
      about: 'Assigned explicitly',
      backend: 'pi',
      model: { provider: 'standin', id: 'stand-in' },
      assignToAllBots: false,
    })
    changedReasons.length = 0

    const bot = await env.botsSvc.api.create({ name: 'Lifecycle Bot', about: 'Created then deleted' })
    expect(changedReasons.some((e) => e.reason === 'bot-created' && e.affectedBotIds?.includes(bot.id))).toBe(true)
    expect((await env.botsSvc.botTemplates.api.get(globalTpl.id))?.effectiveBotCount).toBe(1)

    await env.botsSvc.botTemplates.api.setBotOverrides(bot.id, [{ templateId: explicitTpl.id, mode: 'include' }])
    expect((await env.botsSvc.botTemplates.api.get(explicitTpl.id))?.effectiveBotCount).toBe(1)
    expect(env.botsSvc.getDb()!.botTemplates.listOverridesForBot(bot.id)).toHaveLength(1)

    changedReasons.length = 0
    await env.botsSvc.api.delete(bot.id)

    expect(changedReasons.some((e) => e.reason === 'bot-deleted' && e.affectedBotIds?.includes(bot.id))).toBe(true)
    expect(env.botsSvc.getDb()!.botTemplates.listOverridesForBot(bot.id)).toHaveLength(0)
    expect((await env.botsSvc.botTemplates.api.get(globalTpl.id))?.effectiveBotCount).toBe(0)
    expect((await env.botsSvc.botTemplates.api.get(explicitTpl.id))?.effectiveBotCount).toBe(0)
  })
})
