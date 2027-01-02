import { spawnSync } from 'node:child_process'
import { existsSync, promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE,
  applyAgentChatEvent,
  toolCallSectionLabel,
  toolInput,
  toolSummary,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
  type AgentTranscriptItem,
} from '../src/shared/agentChat'
import {
  ANTIGRAVITY_NATIVE_TOOL_ALIASES,
  LEGACY_ANTIGRAVITY_TRUNCATED_SUMMARY,
  extractLegacyAntigravityArgsFromJson,
  normalizeAntigravityNativeToolCall,
  projectLegacyAntigravityToolItem,
} from '../src/shared/antigravityTools'
import {
  agentCommand,
  agentResumeCommand,
  buildAntigravityBotTurnArgs,
  findAgentById,
  redactCliBotLaunchCommand,
} from '../src/shared/agents'
import {
  OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME,
  renderBotAgentsMd,
  validateBotBackendCreateConfig,
  validateCliBotModel,
  validateCliBotReasoningEffort,
} from '../src/shared/bots'
import { sanitizeBotSummaryForWeb } from '../src/shared/remoteWeb'
import type { AppEvents } from '../src/shared/types'
import { activityLog, clearActivity } from '../src/main/activity'
import type { AiBackend, AgentChatSessionEvent, AgentChatSessionHandle } from '../src/main/aiBackend'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { createBotsApi } from '../src/main/bots'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import {
  OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME as BACKEND_ANTIGRAVITY_MCP_SERVER_NAME,
  OPENGIT_CLI_BOT_MCP_SERVER_KEY as BACKEND_CLI_BOT_MCP_SERVER_KEY,
  OPENGIT_CLI_BOT_PLUGIN_NAME as BACKEND_CLI_BOT_PLUGIN_NAME,
  POSIX_BOT_HOOK_RELAY_SCRIPT,
  WIN_BOT_HOOK_RELAY_SCRIPT,
  canonicalizeToolInputForCorrelation,
  createAntigravityCliBotAdapter,
  normalizeAntigravityToolCall,
  writeAntigravityBotMcpPlugin,
} from '../src/main/cliBotBackend'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { ToolCatalog } from '../src/main/toolCatalog'
import {
  createFakeInteractiveAntigravityBin,
  type FakeInteractiveAgyScript,
} from './fakeInteractiveAgy'

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-cli-bot-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      await close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActivity('application')
  clearActivity('bot')
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_PI_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: true,
  reasoning: true,
  reasoningLevels: ['off', 'low', 'medium', 'high'],
}

function createFakePiBackend(options?: {
  onPrompt?: (
    botId: string,
    message: string,
    emit: (ev: AgentChatSessionEvent) => void,
    tools: { execute: (name: string, args: Record<string, unknown>) => Promise<unknown> },
  ) => Promise<void> | void
}): {
  backend: AiBackend
  prompts: Array<{ botId: string; message: string }>
} {
  const prompts: Array<{ botId: string; message: string }> = []
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_PI_MODEL]
    },
    async listChatModels() {
      return [TEST_PI_MODEL]
    },
    async resolveModel() {
      return TEST_PI_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession(sessionOpts) {
      const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
      let busy = false
      const emit = (ev: AgentChatSessionEvent) => {
        for (const l of listeners) l(ev)
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_PI_MODEL
        },
        get isStreaming() {
          return busy
        },
        get isCompacting() {
          return false
        },
        get sessionFile() {
          return sessionOpts.sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prompt(message) {
          const sessionId = sessionOpts.sessionId ?? ''
          prompts.push({ botId: sessionId, message })
          busy = true
          try {
            if (options?.onPrompt) {
              await options.onPrompt(sessionId, message, emit, {
                async execute(name, args) {
                  const list = sessionOpts.toolSet?.customTools ?? sessionOpts.customTools ?? []
                  const tool = list.find((t) => t.name === name)
                  if (!tool) throw new Error(`Tool not found: ${name}`)
                  return tool.execute(args)
                },
              })
            } else {
              emit({ type: 'text', delta: `Pi reply to: ${message.slice(0, 40)}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            busy = false
          }
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async syncModel() {},
        async steer() {},
        async setModel() {
          return TEST_PI_MODEL
        },
        setReasoningEffort(effort) {
          return effort
        },
        async abort() {},
        async dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }
  return { backend, prompts }
}

interface FakeCliInvocation {
  argv: string[]
  cwd: string
  prompt: string
  conversationArg: string | null
  modelArg: string | null
  effortArg: string | null
  hasPlugin: boolean
  mcpUrl: string | null
  envHookPresent: boolean
  agentsMdExists: boolean
}

/**
 * Wrapper over the shared deterministic fake interactive Antigravity CLI stand-in
 * exposing per-turn `readInvocations()` joined with per-process launch metadata.
 */
async function createFakeAntigravityBin(dir: string): Promise<{
  binPath: string
  logPath: string
  scriptPath: string
  setScript: (script: FakeInteractiveAgyScript) => Promise<void>
  readInvocations: () => Promise<FakeCliInvocation[]>
}> {
  const handle = await createFakeInteractiveAntigravityBin(dir)
  return {
    binPath: handle.binPath,
    logPath: handle.turnLogPath,
    scriptPath: handle.scriptPath,
    setScript: handle.setScript,
    async readInvocations(): Promise<FakeCliInvocation[]> {
      const [procs, turns] = await Promise.all([handle.readProcesses(), handle.readTurns()])
      const procByPid = new Map(procs.map((p) => [p.pid, p]))
      return turns.map((turn) => {
        const proc = procByPid.get(turn.pid) ?? procs.at(-1)
        return {
          argv: proc?.argv ?? [],
          cwd: proc?.cwd ?? turn.cwd,
          prompt: turn.prompt,
          conversationArg: proc?.conversationArg ?? null,
          modelArg: proc?.modelArg ?? turn.modelArg,
          effortArg: proc?.effortArg ?? turn.effortArg,
          hasPlugin: proc?.hasPlugin ?? false,
          mcpUrl: proc?.mcpUrl ?? null,
          envHookPresent: proc?.envHookPresent ?? false,
          agentsMdExists: proc?.agentsMdExists ?? false,
        }
      })
    },
  }
}

describe('CLI-agent-backed bots (Issue #173)', () => {
  describe('bots.sqlite v24 -> v25 migration and persistence (FR-1, TR-4)', () => {
    it('migrates a real v24 database forward to v25, defaulting legacy bots to Pi and persisting CLI bot config', async () => {
      const dir = await makeTempDir()
      const dbPath = path.join(dir, 'bots.sqlite')

      // Build a real v24 database first.
      const raw = openSqliteConnection(dbPath)
      configureSqliteConnection(raw)
      migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 24) })
      raw
        .prepare(
          `INSERT INTO bots (id, name, created_at, updated_at, about, greeted, unread)
           VALUES (?, ?, ?, ?, ?, 1, 0)`,
        )
        .run('legacy-pi-bot', 'Legacy Pi Bot', 1_000, 1_000, 'Existing Pi bot')
      raw.close()

      // Open via openBotsDb -> applies forward-only v25 migration.
      const db = openBotsDb(dbPath)
      closeables.push(() => db.close())
      expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
      expect(BOTS_SCHEMA_VERSION).toBe(44)
      expect(BOTS_MIGRATIONS.find((m) => m.version === 25)?.destructive).toBeUndefined()

      // Legacy bot remains Pi-backed with null CLI columns.
      const legacy = db.getBot('legacy-pi-bot')
      expect(legacy).not.toBeNull()
      expect(legacy?.backend).toBe('pi')
      expect(legacy?.cliHarnessId).toBeNull()
      expect(legacy?.cliModel).toBeNull()
      expect(legacy?.cliReasoningEffort).toBeNull()
      expect(legacy?.cliSessionId).toBeNull()
      expect(legacy?.cliLaunchConfig).toBeNull()

      // Insert and update a CLI-backed bot.
      db.insertBot({
        id: 'cli-agy-bot',
        name: 'Antigravity Analyst',
        parentBotId: null,
        groupId: null,
        about: 'Inspects videos and runs browser tasks.',
        createdAt: 2_000,
        updatedAt: 2_000,
        backend: 'cli-agent',
        cliHarnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'high',
        cliSessionId: null,
        cliLaunchConfig: null,
        model: null,
        reasoningEffort: null,
        settings: { showThinkingAndTools: false },
        mcpServers: [],
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
      })

      db.updateBot('cli-agy-bot', {
        cliModel: 'gemini-2.5-flash',
        cliReasoningEffort: 'medium',
        cliSessionId: 'conv-abc-123',
        cliLaunchConfig: {
          harnessId: 'antigravity',
          command: 'agy',
          args: ['--output-format', 'stream-json', '--model', 'gemini-2.5-flash', '--effort', 'medium'],
          commandLine: 'agy --output-format stream-json --model gemini-2.5-flash --effort medium',
          effectiveModel: 'gemini-2.5-flash',
          effectiveReasoningEffort: 'medium',
          resumed: false,
          conversationId: 'conv-abc-123',
          launchedAt: 2_500,
        },
        updatedAt: 2_500,
      })

      const stored = db.getBot('cli-agy-bot')!
      expect(stored.backend).toBe('cli-agent')
      expect(stored.cliHarnessId).toBe('antigravity')
      expect(stored.cliModel).toBe('gemini-2.5-flash')
      expect(stored.cliReasoningEffort).toBe('medium')
      expect(stored.cliSessionId).toBe('conv-abc-123')
      expect(stored.cliLaunchConfig?.effectiveModel).toBe('gemini-2.5-flash')
      expect(stored.cliLaunchConfig?.effectiveReasoningEffort).toBe('medium')

      // Check columns directly and verify replay-safety by reopening.
      db.close()
      const check = openSqliteConnection(dbPath)
      try {
        expect(hasColumn(check, 'bots', 'backend')).toBe(true)
        expect(hasColumn(check, 'bots', 'cli_harness_id')).toBe(true)
        expect(hasColumn(check, 'bots', 'cli_model')).toBe(true)
        expect(hasColumn(check, 'bots', 'cli_reasoning_effort')).toBe(true)
        expect(hasColumn(check, 'bots', 'cli_session_id')).toBe(true)
        expect(hasColumn(check, 'bots', 'cli_launch_config')).toBe(true)
      } finally {
        check.close()
      }

      const reopened = openBotsDb(dbPath)
      closeables.push(() => reopened.close())
      expect(reopened.getBot('legacy-pi-bot')?.backend).toBe('pi')
      expect(reopened.getBot('cli-agy-bot')?.cliSessionId).toBe('conv-abc-123')
    })
  })

  describe('Shared validation, CLI argument builders, redaction, and AGENTS.md (FR-1, FR-4, FR-11, TR-2)', () => {
    it('validates backend, harnessId, cliModel, and cliReasoningEffort strictly', () => {
      expect(validateBotBackendCreateConfig({})).toEqual({
        ok: true,
        backend: 'pi',
        cliHarnessId: null,
        cliModel: null,
        cliReasoningEffort: null,
      })

      expect(
        validateBotBackendCreateConfig({
          backend: 'cli-agent',
          harnessId: 'antigravity',
          cliModel: 'gemini-2.5-pro',
          cliReasoningEffort: 'high',
        }),
      ).toEqual({
        ok: true,
        backend: 'cli-agent',
        cliHarnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'high',
      })

      // Reject unsupported backend / harness / invalid fields.
      expect(validateBotBackendCreateConfig({ backend: 'custom' as 'pi' }).ok).toBe(false)
      expect(validateBotBackendCreateConfig({ backend: 'cli-agent', harnessId: 'claude' as 'antigravity' }).ok).toBe(false)
      expect(validateBotBackendCreateConfig({ backend: 'cli-agent', harnessId: 'custom' as 'antigravity' }).ok).toBe(false)
      expect(validateBotBackendCreateConfig({ backend: 'cli-agent' }).ok).toBe(false)
      expect(validateBotBackendCreateConfig({ backend: 'pi', harnessId: 'antigravity' }).ok).toBe(false)
      expect(validateBotBackendCreateConfig({ backend: 'pi', cliModel: 'gemini-2.5-pro' }).ok).toBe(false)
      expect(
        validateBotBackendCreateConfig({
          backend: 'cli-agent',
          harnessId: 'antigravity',
          model: { provider: 'openai', id: 'gpt-4o' },
        }).ok,
      ).toBe(false)
      expect(validateCliBotModel('bad\nmodel').ok).toBe(false)
      expect(validateCliBotModel('x'.repeat(260)).ok).toBe(false)
      expect(validateCliBotReasoningEffort('ultra', 'antigravity').ok).toBe(false)
      expect(validateCliBotReasoningEffort('xhigh', 'antigravity')).toEqual({ ok: true, value: 'xhigh' })
      expect(validateCliBotReasoningEffort('', 'antigravity')).toEqual({ ok: true, value: null })
    })

    it('builds Antigravity launch and resume CLI args with model and effort flags before --print, and redacts secrets', () => {
      const freshArgs = buildAntigravityBotTurnArgs({
        prompt: 'Analyze clip.mp4',
        model: 'gemini-2.5-pro',
        reasoningEffort: 'high',
        trustWorkspacePath: '/tmp/bots/bot-1',
      })
      expect(freshArgs).toContain('--output-format')
      expect(freshArgs[freshArgs.indexOf('--output-format') + 1]).toBe('stream-json')
      expect(freshArgs).toContain('--dangerously-skip-permissions')
      expect(freshArgs).toContain('--disable-slash-commands')
      expect(freshArgs).toContain('--model')
      expect(freshArgs[freshArgs.indexOf('--model') + 1]).toBe('gemini-2.5-pro')
      expect(freshArgs).toContain('--effort')
      expect(freshArgs[freshArgs.indexOf('--effort') + 1]).toBe('high')
      expect(freshArgs).toContain('--settings')
      expect(freshArgs.filter((a) => a === '--settings')).toHaveLength(1)
      expect(JSON.parse(freshArgs[freshArgs.indexOf('--settings') + 1])).toEqual({
        trustedWorkspaces: ['/tmp/bots/bot-1'],
        artifactReviewPolicy: 'always-proceed',
      })
      expect(freshArgs).not.toContain('--conversation')
      // --output-format and other flags MUST precede --print <prompt>.
      expect(freshArgs.indexOf('--output-format')).toBeLessThan(freshArgs.indexOf('--print'))
      expect(freshArgs.slice(-2)).toEqual(['--print', 'Analyze clip.mp4'])

      const resumeArgs = buildAntigravityBotTurnArgs({
        prompt: 'Follow-up question',
        conversationId: 'conv-uuid-123',
        model: null,
        reasoningEffort: null,
      })
      expect(resumeArgs).toContain('--conversation')
      expect(resumeArgs[resumeArgs.indexOf('--conversation') + 1]).toBe('conv-uuid-123')
      expect(resumeArgs).not.toContain('--model')
      expect(resumeArgs).not.toContain('--effort')
      expect(resumeArgs.filter((a) => a === '--settings')).toHaveLength(1)
      expect(JSON.parse(resumeArgs[resumeArgs.indexOf('--settings') + 1])).toEqual({
        artifactReviewPolicy: 'always-proceed',
      })
      expect(resumeArgs.slice(-2)).toEqual(['--print', 'Follow-up question'])

      // Windows without settingsFilePath omits inline JSON; with settingsFilePath passes the file path directly.
      const winNoFile = buildAntigravityBotTurnArgs({
        prompt: 'Win check',
        trustWorkspacePath: 'C:\\bots\\bot-1',
        platform: 'win32',
      })
      expect(winNoFile).not.toContain('--settings')
      const winWithFile = buildAntigravityBotTurnArgs({
        prompt: 'Win check',
        trustWorkspacePath: 'C:\\bots\\bot-1',
        settingsFilePath: 'C:\\bots\\bot-1\\.agents\\plugins\\opengit-bot\\antigravity-settings.json',
        platform: 'win32',
      })
      expect(winWithFile.filter((a) => a === '--settings')).toHaveLength(1)
      expect(winWithFile[winWithFile.indexOf('--settings') + 1]).toBe(
        'C:\\bots\\bot-1\\.agents\\plugins\\opengit-bot\\antigravity-settings.json',
      )

      // Shared managed-CLI command builders support optional model/reasoning for Antigravity without breaking defaults.
      const agyDef = findAgentById('antigravity')!
      expect(agentCommand(agyDef, '')).toBe('agy')
      expect(agentCommand(agyDef, '', [], { model: 'gemini-2.5-pro', reasoningEffort: 'high' })).toBe(
        "agy --model 'gemini-2.5-pro' --effort 'high'",
      )
      expect(
        agentResumeCommand(agyDef, 'conv-42', [], { model: 'gemini-2.5-flash', reasoningEffort: 'low' }),
      ).toBe("agy --model 'gemini-2.5-flash' --effort 'low' --conversation 'conv-42'")

      // Redaction strips bearer tokens, API keys, passwords, and bounds length.
      const redacted = redactCliBotLaunchCommand('agy', [
        '--output-format',
        'stream-json',
        '--settings',
        '{"token":"Bearer secret-jwt-token-xyz","api_key":"sk-live-secret1234567890"}',
        '--print',
        'A'.repeat(2_000),
      ])
      expect(redacted.commandLine).not.toContain('secret-jwt-token-xyz')
      expect(redacted.commandLine).not.toContain('sk-live-secret1234567890')
      expect(redacted.commandLine).toContain('[REDACTED]')
      expect(redacted.commandLine.length).toBeLessThanOrEqual(1024)
    })

    it('stages a per-bot Antigravity settings file on Windows for interactive and turn launches and cleans it up with workspace MCP', async () => {
      const botHome = await makeTempDir('opengit-win-bot-settings-')
      const adapter = createAntigravityCliBotAdapter({ antigravityBin: 'agy.exe', platform: 'win32' })

      const interactiveSpec = adapter.buildInteractiveLaunch({
        commandPath: 'agy.exe',
        homeDir: botHome,
        conversationId: 'conv-win-bot',
        model: 'gemini-2.5-pro',
        reasoningEffort: 'high',
        logFilePath: path.join(botHome, 'logs', 'antigravity.log'),
        spoolPath: path.join(botHome, '.agents', 'plugins', 'opengit-bot', 'hooks.spool.jsonl'),
        botId: 'bot-win-1',
        platform: 'win32',
      })
      expect(interactiveSpec.args.filter((a) => a === '--settings')).toHaveLength(1)
      const settingsPath = interactiveSpec.args[interactiveSpec.args.indexOf('--settings') + 1]
      expect(settingsPath).toBe(path.join(botHome, '.agents', 'plugins', 'opengit-bot', 'antigravity-settings.json'))
      expect(existsSync(settingsPath)).toBe(true)
      expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).toEqual({
        trustedWorkspaces: [botHome],
        artifactReviewPolicy: 'always-proceed',
      })

      const turnSpec = adapter.buildTurnLaunch({
        commandPath: 'agy.exe',
        homeDir: botHome,
        prompt: 'Check status',
        conversationId: null,
        model: 'gemini-2.5-pro',
        reasoningEffort: null,
        platform: 'win32',
      })
      expect(turnSpec.args.filter((a) => a === '--settings')).toHaveLength(1)
      expect(turnSpec.args[turnSpec.args.indexOf('--settings') + 1]).toBe(settingsPath)

      await adapter.cleanupWorkspaceMcp(botHome)
      expect(existsSync(settingsPath)).toBe(false)
    })

    it('strips OPENGIT_AGENT_HARNESS alongside OPENGIT_AGENT_HOOK/NOTE/SPOOL in both buildInteractiveLaunch and buildTurnLaunch', async () => {
      const botHome = await makeTempDir('opengit-bot-env-strip-')
      const adapter = createAntigravityCliBotAdapter({ antigravityBin: 'agy', platform: 'darwin' })
      const prev = {
        OPENGIT_AGENT_HOOK: process.env.OPENGIT_AGENT_HOOK,
        OPENGIT_AGENT_NOTE: process.env.OPENGIT_AGENT_NOTE,
        OPENGIT_AGENT_SPOOL: process.env.OPENGIT_AGENT_SPOOL,
        OPENGIT_AGENT_HARNESS: process.env.OPENGIT_AGENT_HARNESS,
      }
      process.env.OPENGIT_AGENT_HOOK = '/tmp/note.sh'
      process.env.OPENGIT_AGENT_NOTE = '/tmp/note.json'
      process.env.OPENGIT_AGENT_SPOOL = '/tmp/note.spool.jsonl'
      process.env.OPENGIT_AGENT_HARNESS = 'pi'
      try {
        const interactiveSpec = adapter.buildInteractiveLaunch({
          commandPath: 'agy',
          homeDir: botHome,
          conversationId: null,
          model: 'gemini-2.5-pro',
          reasoningEffort: null,
          logFilePath: path.join(botHome, 'logs', 'antigravity.log'),
          spoolPath: path.join(botHome, '.agents', 'plugins', 'opengit-bot', 'hooks.spool.jsonl'),
          botId: 'bot-strip-1',
        })
        expect('OPENGIT_AGENT_HOOK' in interactiveSpec.env).toBe(false)
        expect('OPENGIT_AGENT_NOTE' in interactiveSpec.env).toBe(false)
        expect('OPENGIT_AGENT_SPOOL' in interactiveSpec.env).toBe(false)
        expect('OPENGIT_AGENT_HARNESS' in interactiveSpec.env).toBe(false)

        const turnSpec = adapter.buildTurnLaunch({
          commandPath: 'agy',
          homeDir: botHome,
          prompt: 'Check status',
          conversationId: null,
          model: 'gemini-2.5-pro',
          reasoningEffort: null,
        })
        expect(turnSpec.env).toBeDefined()
        expect('OPENGIT_AGENT_HOOK' in turnSpec.env!).toBe(false)
        expect('OPENGIT_AGENT_NOTE' in turnSpec.env!).toBe(false)
        expect('OPENGIT_AGENT_SPOOL' in turnSpec.env!).toBe(false)
        expect('OPENGIT_AGENT_HARNESS' in turnSpec.env!).toBe(false)
      } finally {
        for (const [key, value] of Object.entries(prev)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    })

    it('normalizes Antigravity call_mcp_tool calls for opengit bot tools and third-party MCP tools', () => {
      expect(
        normalizeAntigravityToolCall('call_mcp_tool', {
          ServerName: 'opengit-bot_tools',
          ToolName: 'respond_to_message',
          Arguments: { messageId: 'm1', text: 'Done' },
        }),
      ).toEqual({
        toolName: 'respond_to_message',
        input: { messageId: 'm1', text: 'Done' },
        isOpengitMcpTool: true,
      })

      expect(
        normalizeAntigravityToolCall('call_mcp_tool', {
          ServerName: 'external_mcp',
          ToolName: 'fetch_url',
          Arguments: { url: 'https://example.com' },
        }),
      ).toEqual({
        toolName: 'external_mcp/fetch_url',
        input: { url: 'https://example.com' },
        isOpengitMcpTool: false,
      })
    })

    it('shares OpenGit CLI MCP server constants between shared/bots and main/cliBotBackend', () => {
      expect(OPENGIT_CLI_BOT_PLUGIN_NAME).toBe('opengit-bot')
      expect(OPENGIT_CLI_BOT_MCP_SERVER_KEY).toBe('tools')
      expect(OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME).toBe('opengit-bot_tools')
      expect(BACKEND_CLI_BOT_PLUGIN_NAME).toBe(OPENGIT_CLI_BOT_PLUGIN_NAME)
      expect(BACKEND_CLI_BOT_MCP_SERVER_KEY).toBe(OPENGIT_CLI_BOT_MCP_SERVER_KEY)
      expect(BACKEND_ANTIGRAVITY_MCP_SERVER_NAME).toBe(OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME)
    })

    it('renders CLI-backed AGENTS.md with backend metadata, MCP tool guidance, rules/skills, and no Pi chat-history.jsonl instructions', () => {
      const md = renderBotAgentsMd({
        id: 'bot-cli-1',
        name: 'Video Bot',
        about: 'Inspects clips.',
        createdAt: 1_766_000_000_000,
        backend: 'cli-agent',
        cliHarnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'high',
        rules: [{ content: 'Always cite timestamps.' }],
        skills: [
          {
            name: 'video-check',
            description: 'Check video artifacts',
          },
        ],
      })
      expect(md).toContain('backend: cli-agent')
      expect(md).toContain('harness: antigravity')
      expect(md).toContain('cliModel: gemini-2.5-pro')
      expect(md).toContain('cliReasoningEffort: high')
      expect(md).toContain('Always cite timestamps.')
      expect(md).toContain('video-check')
      expect(md).not.toContain('chat-history.jsonl')
      expect(md).toContain('bot_search_history')

      const openGitToolsSection = md.slice(md.indexOf('## OpenGit tools'), md.indexOf('## Scheduled routines'))
      expect(openGitToolsSection).toContain(`\`${OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME}\``)
      expect(openGitToolsSection).toContain('`call_mcp_tool`')
      expect(openGitToolsSection).toMatch(/lazy-loaded/i)

      const staticGuidance = md.slice(md.indexOf('## Conversation history and rules'), md.indexOf('## Rules'))
      const staticWords = staticGuidance.trim().split(/\s+/).filter(Boolean)
      expect(staticWords.length).toBeLessThanOrEqual(295)
    })

    it('renders generic local MCP server guidance for CLI-backed bots with omitted, null, or non-Antigravity cliHarnessId', () => {
      for (const harness of [undefined, null, 'future-harness'] as const) {
        const md = renderBotAgentsMd({
          id: 'bot-cli-generic',
          name: 'Generic CLI Bot',
          about: 'Runs on another CLI harness.',
          createdAt: 1_766_000_000_000,
          backend: 'cli-agent',
          ...(harness !== undefined ? { cliHarnessId: harness } : {}),
        })
        const openGitToolsSection = md.slice(md.indexOf('## OpenGit tools'), md.indexOf('## Scheduled routines'))
        expect(openGitToolsSection).toMatch(/local OpenGit MCP server/i)
        expect(openGitToolsSection).toMatch(/lazy-loaded/i)
        expect(md).not.toContain(OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME)
        expect(md).not.toContain('call_mcp_tool')

        const guidanceStart = md.indexOf('## Conversation history and rules')
        const guidanceWords = md.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
        expect(guidanceWords.length).toBeLessThanOrEqual(295)
      }
    })

    it('leaves Pi-backed AGENTS.md unchanged without CLI MCP server guidance and within 275 static guidance words', () => {
      const piExplicit = renderBotAgentsMd({
        id: 'bot-pi-1',
        name: 'Pi Bot',
        about: 'Built-in Pi assistant.',
        createdAt: 1_766_000_000_000,
        backend: 'pi',
      })
      const piDefault = renderBotAgentsMd({
        id: 'bot-pi-1',
        name: 'Pi Bot',
        about: 'Built-in Pi assistant.',
        createdAt: 1_766_000_000_000,
      })
      expect(piExplicit).toBe(piDefault)
      expect(piExplicit).toContain('chat-history.jsonl')
      expect(piExplicit).not.toContain(OPENGIT_ANTIGRAVITY_MCP_SERVER_NAME)
      expect(piExplicit).not.toContain('call_mcp_tool')
      expect(piExplicit).not.toContain('local OpenGit MCP server')
      expect(piExplicit).toContain(
        [
          '## OpenGit tools',
          '',
          '- Tools: repos (`list_repositories`), PRs, issues, actions, workflows (`list_workflows`/`get_workflow`/`run_workflow`), jobs (`list_jobs`/`get_job`/`cancel_job`/`retry_job`), tasks (`list_tasks`/`get_task`/`cancel_task`), CLI agents (`watch_cli_agent` over polling).',
          '- CLI agents: call `list_cli_agent_templates`, then `start_cli_agent` with an assigned `template` ID (preferred) or unique name; raw harness/custom-command and per-call overrides are prohibited.',
        ].join('\n'),
      )

      const guidanceStart = piExplicit.indexOf('## Conversation history and rules')
      const guidanceWords = piExplicit.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
      expect(guidanceWords.length).toBeLessThanOrEqual(275)
    })
  })

  describe('Local scoped MCP bot-tool bridge (FR-12, FR-13, TR-4)', () => {
    it('enforces per-session bearer token scoping, rejects cross-bot/unauthenticated/revoked calls, filters tools, runs policy checks, and audits mutating calls', async () => {
      const catalog = new ToolCatalog()
      const executed: Array<{ botId: string; tool: string; args: unknown }> = []

      catalog.register({
        name: 'custom_read_info',
        description: 'Read-only bot tool',
        category: 'opengit-read',
        botEligible: true,
        parameters: { type: 'object', properties: { key: { type: 'string' } } },
        async handler(ctx, args) {
          executed.push({ botId: ctx.botId ?? '', tool: 'custom_read_info', args })
          return { text: `read:${ctx.botId}:${String((args as { key?: string }).key ?? '')}` }
        },
      })
      catalog.register({
        name: 'custom_write_action',
        description: 'Mutating bot tool',
        category: 'opengit-action',
        botEligible: true,
        parameters: { type: 'object', properties: { value: { type: 'string' } } },
        async handler(ctx, args) {
          executed.push({ botId: ctx.botId ?? '', tool: 'custom_write_action', args })
          return { text: `wrote:${ctx.botId}:${String((args as { value?: string }).value ?? '')}` }
        },
      })
      catalog.register({
        name: 'non_bot_tool',
        description: 'Hidden from bots',
        category: 'opengit-read',
        botEligible: false,
        parameters: { type: 'object', properties: {} },
        async handler() {
          return { text: 'secret' }
        },
      })

      const registry = new BotToolRegistry(catalog)
      const bridge = createBotMcpBridgeServer()
      closeables.push(() => bridge.close())

      const deniedPolicyTools = new Set<string>(['custom_write_action'])
      const bindingA = await bridge.registerSession({
        botId: 'bot-a',
        homeDir: await makeTempDir('opengit-mcp-a-'),
        getBotName: () => 'Bot A',
        registry,
        getProfileIdentity: () => ({
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test User',
          email: 'test@example.com',
        }),
        emit: () => undefined,
        beforeToolCall: async ({ toolName }) => {
          if (deniedPolicyTools.has(toolName)) {
            return { block: true, reason: 'Blocked by bot policy' }
          }
          return undefined
        },
      })
      const bindingB = await bridge.registerSession({
        botId: 'bot-b',
        homeDir: await makeTempDir('opengit-mcp-b-'),
        getBotName: () => 'Bot B',
        registry,
        getProfileIdentity: () => ({
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test User',
          email: 'test@example.com',
        }),
        emit: () => undefined,
      })

      expect(bindingA.endpointUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//)
      expect(bindingA.token).not.toBe(bindingB.token)

      // 1. Missing token -> 401
      const noAuth = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(noAuth.status).toBe(401)

      // 2. Cross-bot token (Bot B's token against Bot A's URL) -> 401
      const crossBot = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingB.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(crossBot.status).toBe(401)

      // 3. Valid tools/list exposes only eligible custom tools (no Pi built-in bash/read, no non_bot_tool).
      const listRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      })
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
      const names = listJson.result.tools.map((t) => t.name)
      expect(names).toContain('custom_read_info')
      expect(names).toContain('custom_write_action')
      expect(names).not.toContain('non_bot_tool')
      expect(names).not.toContain('bash')
      expect(names).not.toContain('read')

      // 4. Valid tools/call runs in Bot A's context only.
      const callReadRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'custom_read_info', arguments: { key: 'alpha' } },
        }),
      })
      const callReadJson = (await callReadRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean }
      }
      expect(Boolean(callReadJson.result.isError)).toBe(false)
      expect(callReadJson.result.content[0].text).toBe('read:bot-a:alpha')

      // 5. Policy block enforced before execution.
      const blockedRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'custom_write_action', arguments: { value: 'blocked' } },
        }),
      })
      const blockedJson = (await blockedRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean }
      }
      expect(blockedJson.result.isError).toBe(true)
      expect(blockedJson.result.content[0].text).toContain('Blocked by bot policy')
      expect(executed.filter((e) => e.tool === 'custom_write_action')).toHaveLength(0)

      // 6. Allowed mutating call executes AND writes a `scope: 'bot'` activity audit entry.
      deniedPolicyTools.clear()
      const allowedMutRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'custom_write_action', arguments: { value: 'ok' } },
        }),
      })
      const allowedMutJson = (await allowedMutRes.json()) as {
        result: { content: Array<{ text: string }>; isError?: boolean }
      }
      expect(Boolean(allowedMutJson.result.isError)).toBe(false)
      expect(allowedMutJson.result.content[0].text).toBe('wrote:bot-a:ok')
      const auditEntries = activityLog('bot', 'bot-a').filter(
        (e) => e.scope === 'bot' && e.label.includes('custom_write_action'),
      )
      expect(auditEntries.length).toBeGreaterThanOrEqual(1)
      expect(auditEntries[0].botId).toBe('bot-a')

      // 6b. GET without SSE stream returns 405 Method Not Allowed with Allow: POST, DELETE (MCP Streamable HTTP 2025-03-26).
      const getRes = await fetch(bindingA.endpointUrl, {
        method: 'GET',
        headers: { authorization: `Bearer ${bindingA.token}` },
      })
      expect(getRes.status).toBe(405)
      expect(getRes.headers.get('allow')).toContain('POST')
      expect(getRes.headers.get('allow')).toContain('DELETE')

      // 7. Revoking session immediately invalidates its token -> 401.
      bindingA.revoke()
      const afterRevoke = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list' }),
      })
      expect(afterRevoke.status).toBe(401)
    })

    it('notifies onLifecycleRpc for authenticated single and batched initialize/tools/list after HTTP 200 finishes and ignores unauthorized/revoked/notification requests (Issue #239)', async () => {
      const registry = new BotToolRegistry()
      const bridge = createBotMcpBridgeServer()
      closeables.push(() => bridge.close())

      const eventsA: Array<{ method: 'initialize' | 'tools/list'; sessionId: string; at: number }> = []
      const eventsB: Array<{ method: 'initialize' | 'tools/list'; sessionId: string; at: number }> = []

      const bindingA = await bridge.registerSession({
        botId: 'bot-life-a',
        homeDir: await makeTempDir('opengit-mcp-life-a-'),
        getBotName: () => 'Life Bot A',
        registry,
        getProfileIdentity: () => ({
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test User',
          email: 'test@example.com',
        }),
        emit: () => undefined,
        onLifecycleRpc: (ev) => {
          eventsA.push(ev)
        },
      })
      const bindingB = await bridge.registerSession({
        botId: 'bot-life-b',
        homeDir: await makeTempDir('opengit-mcp-life-b-'),
        getBotName: () => 'Life Bot B',
        registry,
        getProfileIdentity: () => ({
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test User',
          email: 'test@example.com',
        }),
        emit: () => undefined,
        onLifecycleRpc: (ev) => {
          eventsB.push(ev)
        },
      })

      // 1. Missing token, wrong token, and cross-bot token -> 401 and zero callbacks.
      expect(
        (
          await fetch(bindingA.endpointUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await fetch(bindingA.endpointUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await fetch(bindingA.endpointUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingB.token}` },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
          })
        ).status,
      ).toBe(401)
      expect(eventsA).toHaveLength(0)
      expect(eventsB).toHaveLength(0)

      // 2. Notification without JSON-RPC id -> 202 and zero callbacks.
      const notifRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' }),
      })
      expect(notifRes.status).toBe(202)
      expect(eventsA).toHaveLength(0)

      // 3. Authenticated single initialize and tools/list -> HTTP 200 and callbacks fired after flush.
      const initRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
      })
      expect(initRes.status).toBe(200)
      await initRes.json()
      await vi.waitFor(() => expect(eventsA).toHaveLength(1))
      expect(eventsA[0]).toMatchObject({ method: 'initialize', sessionId: bindingA.sessionId })

      const listRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
      })
      expect(listRes.status).toBe(200)
      await listRes.json()
      await vi.waitFor(() => expect(eventsA).toHaveLength(2))
      expect(eventsA[1]).toMatchObject({ method: 'tools/list', sessionId: bindingA.sessionId })

      // 4. Batched POST containing both initialize and tools/list -> HTTP 200 and both callbacks fire in order.
      const batchRes = await fetch(bindingB.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingB.token}` },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 20, method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 21, method: 'tools/list' },
        ]),
      })
      expect(batchRes.status).toBe(200)
      const batchJson = (await batchRes.json()) as unknown[]
      expect(batchJson).toHaveLength(2)
      await vi.waitFor(() => expect(eventsB).toHaveLength(2))
      expect(eventsB.map((e) => e.method)).toEqual(['initialize', 'tools/list'])
      expect(eventsB.every((e) => e.sessionId === bindingB.sessionId)).toBe(true)

      // 5. Revoked session rejects with 401 and emits no further lifecycle callbacks.
      bindingA.revoke()
      const revokedRes = await fetch(bindingA.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingA.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }),
      })
      expect(revokedRes.status).toBe(401)
      expect(eventsA).toHaveLength(2)

      // 6. Observer errors are isolated and do not break the HTTP 200 response.
      const bindingC = await bridge.registerSession({
        botId: 'bot-life-c',
        homeDir: await makeTempDir('opengit-mcp-life-c-'),
        getBotName: () => 'Life Bot C',
        registry,
        getProfileIdentity: () => ({
          profileId: 'p1',
          profileName: 'Default',
          authorName: 'Test User',
          email: 'test@example.com',
        }),
        emit: () => undefined,
        onLifecycleRpc: () => {
          throw new Error('observer boom')
        },
      })
      const cRes = await fetch(bindingC.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bindingC.token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'tools/list' }),
      })
      expect(cRes.status).toBe(200)
      expect((await cRes.json()) as Record<string, unknown>).toHaveProperty('result')
    })
  })

  describe('End-to-end Bots service integration with fake Antigravity CLI & MCP bridge', () => {
    it('runs CLI bot turns, mirrors transcript & MCP tools, supports history search, resumes across idle/restart, updates model/effort, blocks Pi-only controls, and cleans up on delete', async () => {
      const dir = await makeTempDir()
      const binDir = await makeTempDir('opengit-fake-agy-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const pi = createFakePiBackend()
      const events: Array<{ botId: string; event: AgentChatEvent }> = []

      const makeService = () => {
        const catalog = new BotToolRegistry()
        const svc = createBotsApi({
          backend: pi.backend,
          dataDir: () => dir,
          toolCatalog: catalog,
          antigravityCliBin: fakeCli.binPath,
          emitEvent: (channel, payload) => {
            if (channel === 'bots:event') {
              events.push(payload as AppEvents['bots:event'])
            }
          },
        })
        return {
          svc,
          shutdown: () => {
            svc.shutdown()
          },
        }
      }

      const run1 = makeService()
      closeables.push(() => run1.shutdown())

      // 1. Validation rejects unsupported backend / harness on create.
      await expect(
        run1.svc.api.create({ name: 'Bad', about: '', backend: 'cli-agent', harnessId: 'claude' as 'antigravity' }),
      ).rejects.toThrow(/unsupported cli agent harness/i)

      // 2. Create Antigravity CLI-backed bot with model + reasoningEffort.
      const cliBot = await run1.svc.api.create({
        name: 'Clip Inspector',
        about: 'Inspects videos natively.',
        backend: 'cli-agent',
        harnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'high',
      })
      expect(cliBot.backend).toBe('cli-agent')
      expect(cliBot.cliHarnessId).toBe('antigravity')
      expect(cliBot.cliModel).toBe('gemini-2.5-pro')
      expect(cliBot.cliReasoningEffort).toBe('high')
      expect(cliBot.cliHarnessAvailable).toBe(true)
      expect(cliBot.piSessionFile).toBeNull()

      // Remote web DTO hides raw cliLaunchConfig and sets hasSession=false.
      const webDto = sanitizeBotSummaryForWeb(cliBot)
      expect(webDto.backend).toBe('cli-agent')
      expect(webDto.cliHarnessId).toBe('antigravity')
      expect(webDto.hasSession).toBe(false)
      expect('cliLaunchConfig' in webDto).toBe(false)

      // Backend/harness cannot be changed on update (FR-2).
      await expect(run1.svc.api.update(cliBot.id, { backend: 'pi' })).rejects.toThrow(/after creation/i)
      await expect(
        run1.svc.api.update(cliBot.id, { harnessId: 'claude' as 'antigravity' }),
      ).rejects.toThrow(/after creation/i)

      // Pi-only controls and Pi reasoningEffort update are rejected on CLI-backed bots (FR-2, FR-6);
      // native CLI compaction rejects cleanly before any conversation history exists.
      await expect(run1.svc.api.update(cliBot.id, { reasoningEffort: 'high' })).rejects.toThrow(/cli-backed bots/i)
      await expect(run1.svc.api.compact(cliBot.id)).rejects.toThrow(/nothing to compact/i)
      await expect(run1.svc.api.setModel(cliBot.id, { provider: 'standin', id: 'stand-in' })).rejects.toThrow(
        /cli-backed bots/i,
      )
      await expect(run1.svc.api.setReasoningEffort(cliBot.id, 'low')).rejects.toThrow(/cli-backed bots/i)

      // Save a skill to confirm AGENTS.md inclusion (FR-11), and add a rule via MCP during the turn.
      await run1.svc.api.saveSkill(cliBot.id, {
        name: 'video-triage',
        description: 'Triage video clips cleanly.',
        content: 'Inspect video files at their path.',
      })

      // 3. Send a user prompt with a video attachment (.mp4) + scripted MCP tool calls (add_rule + notify_user).
      await fakeCli.setScript({
        conversationId: 'agy-conv-persist-001',
        turns: [
          {
            thinking: 'Checking the attached clip path.',
            mcpCalls: [
              { name: 'add_rule', args: { content: 'Always mention frame timing.' } },
              { name: 'notify_user', args: { title: 'Video checked', body: 'Clip reviewed at 0:04.' } },
            ],
            response: 'I reviewed clip.mp4 and found a UI glitch at 0:04.',
          },
          {
            response: 'Second turn confirmed with updated model and effort.',
          },
          {
            response: 'Third turn after full restart resumed the exact conversation.',
          },
        ],
      })

      const fakeMp4 = Buffer.from('00000018667479706d703432', 'hex')
      await run1.svc.api.prompt(cliBot.id, 'Please inspect this video clip.', {
        attachments: [
          {
            name: 'clip.mp4',
            mimeType: 'video/mp4',
            data: fakeMp4.toString('base64'),
          },
        ],
      })

      await vi.waitFor(
        async () => {
          const detail = await run1.svc.api.open(cliBot.id)
          expect(detail.bot.busy).toBe(false)
          expect(detail.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('UI glitch at 0:04'))).toBe(
            true,
          )
        },
        { timeout: 5_000 },
      )

      // Verify invocation details: bot home cwd, no managed-CLI hook env vars, AGENTS.md & plugin present,
      // video path passed cleanly with NO base64 media in prompt, and NO chat-history.jsonl created.
      const invs1 = await fakeCli.readInvocations()
      expect(invs1).toHaveLength(1)
      expect(invs1[0].cwd).toBe(await fs.realpath(cliBot.homeDir))
      expect(invs1[0].envHookPresent).toBe(false)
      expect(invs1[0].agentsMdExists).toBe(true)
      expect(invs1[0].hasPlugin).toBe(true)
      expect(invs1[0].modelArg).toBe('gemini-2.5-pro')
      expect(invs1[0].effortArg).toBe('high')
      expect(invs1[0].conversationArg).toBeNull()
      expect(invs1[0].prompt).toContain('clip.mp4')
      expect(invs1[0].prompt).toContain(path.join(cliBot.homeDir, 'attachments'))
      expect(invs1[0].prompt).not.toContain(fakeMp4.toString('base64'))
      expect(existsSync(path.join(cliBot.homeDir, 'chat-history.jsonl'))).toBe(false)

      // Check plugin file mode is 0o600 on POSIX.
      const mcpConfigPath = path.join(cliBot.homeDir, '.agents', 'plugins', 'opengit-bot', 'mcp_config.json')
      expect(existsSync(mcpConfigPath)).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(mcpConfigPath).mode & 0o777).toBe(0o600)
      }

      // Check mirrored transcript has tool call + assistant response + persisted cliSessionId & redacted launch snapshot.
      const detail1 = await run1.svc.api.open(cliBot.id)
      expect(detail1.bot.cliLaunchConfig?.effectiveModel).toBe('gemini-2.5-pro')
      expect(detail1.bot.cliLaunchConfig?.effectiveReasoningEffort).toBe('high')
      expect(detail1.transcript.items.some((i) => i.kind === 'tool' && i.name === 'notify_user')).toBe(true)

      // Check bot_search_history works over mirrored CLI transcript (FR-11) and cliSessionId persisted in SQLite.
      const db1 = openBotsDb(path.join(dir, 'bots.sqlite'))
      try {
        expect(db1.getBot(cliBot.id)?.cliSessionId).toBe('agy-conv-persist-001')
        const hits = db1.searchMessages(cliBot.id, { query: 'glitch' })
        expect(hits.length).toBeGreaterThanOrEqual(1)
      } finally {
        db1.close()
      }

      // 4. Edit cliModel & cliReasoningEffort on idle live session -> next prompt passes updated flags + --conversation!
      const updated = await run1.svc.api.update(cliBot.id, {
        cliModel: 'gemini-2.5-flash',
        cliReasoningEffort: 'low',
      })
      expect(updated.cliModel).toBe('gemini-2.5-flash')
      expect(updated.cliReasoningEffort).toBe('low')

      await run1.svc.api.prompt(cliBot.id, 'Follow-up after model update.')
      await vi.waitFor(async () => {
        const invs = await fakeCli.readInvocations()
        expect(invs.length).toBe(2)
      })
      await vi.waitFor(
        async () => {
          const d = await run1.svc.api.open(cliBot.id)
          expect(d.bot.busy).toBe(false)
          expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Second turn confirmed'))).toBe(
            true,
          )
        },
        { timeout: 5_000 },
      )
      const invs2 = await fakeCli.readInvocations()
      expect(invs2[1].conversationArg).toBe('agy-conv-persist-001')
      expect(invs2[1].modelArg).toBe('gemini-2.5-flash')
      expect(invs2[1].effortArg).toBe('low')

      // 5. Simulate app restart (shutdown + reopen createBotsApi) -> resumes same --conversation!
      run1.shutdown()
      const run2 = makeService()
      closeables.push(() => run2.shutdown())

      await run2.svc.api.prompt(cliBot.id, 'Follow-up after restart.')
      await vi.waitFor(
        async () => {
          const d = await run2.svc.api.open(cliBot.id)
          expect(d.bot.busy).toBe(false)
          expect(
            d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Third turn after full restart')),
          ).toBe(true)
        },
        { timeout: 5_000 },
      )
      const invs3 = await fakeCli.readInvocations()
      expect(invs3).toHaveLength(3)
      expect(invs3[2].conversationArg).toBe('agy-conv-persist-001')
      expect(invs3[2].modelArg).toBe('gemini-2.5-flash')
      expect(invs3[2].effortArg).toBe('low')

      // 6. Delete bot -> removes bot home including MCP plugin directory cleanly.
      await run2.svc.api.delete(cliBot.id)
      expect(existsSync(cliBot.homeDir)).toBe(false)
      expect((await run2.svc.api.list()).bots).toHaveLength(0)
    })

    it('queues mid-turn inbound prompts durably, rejects steerQueued, and drains FIFO after turn settles (FR-6)', async () => {
      const dir = await makeTempDir()
      const binDir = await makeTempDir('opengit-fake-agy-queue-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const pi = createFakePiBackend()
      const svc = createBotsApi({
        backend: pi.backend,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        emitEvent: () => undefined,
      })
      closeables.push(() => {
        svc.shutdown()
      })

      await fakeCli.setScript({
        conversationId: 'agy-conv-queue-1',
        turns: [
          { delayMs: 250, response: 'Turn 1 complete.' },
          { response: 'Turn 2 drained cleanly.' },
        ],
      })

      const bot = await svc.api.create({
        name: 'Queue Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      // Start turn 1 (slow).
      await svc.api.prompt(bot.id, 'First prompt')
      // Immediately send turn 2 while turn 1 is active -> must queue, NOT steer.
      await svc.api.prompt(bot.id, 'Queued second prompt')
      const queuedDetail = await svc.api.open(bot.id)
      const queuedList = queuedDetail.transcript.queued ?? []
      expect(queuedList.length).toBeGreaterThanOrEqual(1)
      const queuedId = queuedList[0].id

      // Steer must be rejected on CLI-backed bots.
      await expect(svc.api.steerQueued(bot.id, queuedId)).rejects.toThrow(/not supported for cli-backed/i)

      // Wait for both turns to complete in FIFO order on the SAME persistent process!
      await vi.waitFor(
        async () => {
          const d = await svc.api.open(bot.id)
          expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 2 drained cleanly'))).toBe(
            true,
          )
        },
        { timeout: 6000 },
      )
      const invs = await fakeCli.readInvocations()
      expect(invs).toHaveLength(2)
      expect(invs[0].prompt).toContain('First prompt')
      expect(invs[1].prompt).toContain('Queued second prompt')
    })

    it(
      'supports parent Pi bot creating an Antigravity CLI sub-bot via create_bot, staging external video attachments safely, enforcing direct response obligation retries, and delivering respond_to_message back to parent (FR-3, FR-8, FR-10, FR-15)',
      async () => {
      const dir = await makeTempDir()
      const binDir = await makeTempDir('opengit-fake-agy-subbot-')
      const externalDir = await makeTempDir('opengit-external-video-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const catalog = new BotToolRegistry()

      const externalVideoPath = path.join(externalDir, 'demo-recording.mp4')
      await fs.writeFile(externalVideoPath, Buffer.from('FAKE_MP4_BINARY_PAYLOAD_12345'))

      let createdSubBotId = ''
      let parentReceivedReply = ''
      let parentTurnCount = 0

      let cliTemplateId = ''
      const pi = createFakePiBackend({
        async onPrompt(_botId, message, emit, tools) {
          parentTurnCount += 1
          if (parentTurnCount === 1) {
            // Create Antigravity CLI-backed sub-bot via create_bot tool from assigned template.
            const created = (await tools.execute('create_bot', {
              template: cliTemplateId,
              name: 'Video Sub-Bot',
              about: 'Native video analysis sub-bot.',
            })) as { details?: { bot?: { id?: string; backend?: string; cliHarnessId?: string } } }
            createdSubBotId = created.details?.bot?.id ?? ''
            expect(createdSubBotId).toBeTruthy()
            expect(created.details?.bot?.backend).toBe('cli-agent')
            expect(created.details?.bot?.cliHarnessId).toBe('antigravity')

            // Send direct message with external path-only video attachment (`store: false` to verify CLI bot copies/stages safely).
            const msgRes = (await tools.execute('message_bot', {
              botId: createdSubBotId,
              text: 'Please analyze the attached demo recording.',
              attachments: [{ path: externalVideoPath, name: 'demo-recording.mp4', store: false }],
            })) as { isError?: boolean; content?: Array<{ text?: string }> }
            expect(Boolean(msgRes?.isError)).toBe(false)
            emit({ type: 'text', delta: 'Delegated video inspection to Video Sub-Bot.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
            return
          }
          // Subsequent turn is the reply delivered back via respond_to_message!
          parentReceivedReply += `\n${message}`
          emit({ type: 'text', delta: 'Received reply from Video Sub-Bot.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
      })

      const svc = createBotsApi({
        backend: pi.backend,
        dataDir: () => dir,
        toolCatalog: catalog,
        antigravityCliBin: fakeCli.binPath,
        emitEvent: () => undefined,
      })
      closeables.push(() => {
        svc.shutdown()
      })

      // Script CLI sub-bot:
      // - Turn 0 (initial direct message): forgets to call respond_to_message -> triggers obligation reminder!
      // - Turn 1 (internal obligation reminder): calls respond_to_message via MCP bridge!
      await fakeCli.setScript({
        conversationId: 'agy-subbot-conv-77',
        turns: [
          {
            response: 'I watched the video internally (forgot to call respond_to_message).',
          },
          {
            mcpCalls: [
              {
                name: 'respond_to_message',
                args: { text: 'Analysis complete: button overlaps header at 0:08.' },
              },
            ],
            response: 'Sent reply to parent bot.',
          },
        ],
      })

      const cliTpl = await svc.botTemplates.api.create({
        name: 'Antigravity Video Analyst',
        about: 'CLI-backed video analyst template.',
        backend: 'cli-agent',
        cliHarnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        cliReasoningEffort: 'medium',
        assignToAllBots: true,
      })
      cliTemplateId = cliTpl.id

      const parent = await svc.api.create({ name: 'Parent Coordinator', about: 'Coordinates sub-bots.' })
      await svc.api.prompt(parent.id, 'Delegate demo-recording.mp4 to an Antigravity sub-bot.')

      await vi.waitFor(
        () => {
          expect(parentReceivedReply).toContain('Analysis complete: button overlaps header at 0:08.')
        },
        { timeout: 10_000 },
      )

      const invs = await fakeCli.readInvocations()
      expect(invs).toHaveLength(2)
      // First turn received a safely copied/staged path inside the sub-bot's home dir, NOT the raw external path!
      expect(invs[0].modelArg).toBe('gemini-2.5-pro')
      expect(invs[0].effortArg).toBe('medium')
      expect(invs[0].prompt).toContain('demo-recording.mp4')
      expect(invs[0].prompt).toContain(path.join(invs[0].cwd.replace(/^\/private/, ''), 'attachments'))
      expect(invs[0].prompt).not.toContain(externalVideoPath)
      // Second turn was the bounded obligation reminder on the SAME persistent interactive session!
      expect(invs[1].prompt).toMatch(/respond_to_message/i)

      // Issue #180: Verify BOTH parent Pi bot (`message_bot`) and CLI sub-bot (`respond_to_message` via MCP)
      // persisted first-class `outgoing_bot_message` rows and suppressed their linked tool chips in projection!
      const parentDetail = await svc.api.open(parent.id)
      const parentOutgoing = parentDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
      expect(parentOutgoing).toHaveLength(1)
      expect(parentOutgoing[0]).toMatchObject({
        kind: 'outgoing_bot_message',
        targetBotId: createdSubBotId,
        targetBotName: 'Video Sub-Bot',
        targetRole: 'sub-bot',
        toolName: 'message_bot',
        deliveryStatus: 'delivered',
        text: 'Please analyze the attached demo recording.',
      })

      const subDetail = await svc.api.open(createdSubBotId)
      const subOutgoing = subDetail.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
      expect(subOutgoing).toHaveLength(1)
      expect(subOutgoing[0]).toMatchObject({
        kind: 'outgoing_bot_message',
        targetBotId: parent.id,
        targetBotName: 'Parent Coordinator',
        targetRole: 'parent',
        toolName: 'respond_to_message',
        deliveryStatus: 'delivered',
        text: 'Analysis complete: button overlaps header at 0:08.',
      })
      const { visibleBotTranscriptItems } = await import('../src/shared/agentChat')
      const subVisible = visibleBotTranscriptItems(subDetail.transcript.items, true)
      expect(subVisible.entries.some((e) => e.item.kind === 'outgoing_bot_message')).toBe(true)
      expect(subVisible.entries.some((e) => e.item.kind === 'tool' && e.item.name === 'respond_to_message')).toBe(false)
      },
      15_000,
    )

    it(
      'preserves Pi/CLI direct-reply parity (issue #194): CLI sub-bot receives optional direct reply without reminders or reciprocal wait tasks, and parent settles silently on CLI reply',
      async () => {
        const dir = await makeTempDir('opengit-cli-reply-parity-')
        const binDir = await makeTempDir('opengit-fake-agy-reply-')
        const fakeCli = await createFakeAntigravityBin(binDir)
        const catalog = new BotToolRegistry()

        let cliSubId = ''
        let parentReplyPrompt = ''
        let parentReplyTurns = 0

        const pi = createFakePiBackend({
          async onPrompt(_botId, message, emit, tools) {
            if (message.includes('DELEGATE_CLI')) {
              await tools.execute('message_bot', {
                botId: cliSubId,
                text: 'Run CLI check',
              })
              emit({ type: 'text', delta: 'Delegated to CLI.' })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
              return
            }
            if (message.includes('CLI_CHECK_DONE')) {
              parentReplyTurns++
              parentReplyPrompt = message
              // Send one optional reply back via respond_to_message so CLI sub-bot receives a direct reply!
              await tools.execute('respond_to_message', {
                text: 'OPTIONAL_PARENT_REPLY: noted, keep monitoring.',
              })
              emit({ type: 'text', delta: 'Noted CLI result.' })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
              return
            }
            emit({ type: 'text', delta: 'OK' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          },
        })

        const svc = createBotsApi({
          backend: pi.backend,
          dataDir: () => dir,
          toolCatalog: catalog,
          antigravityCliBin: fakeCli.binPath,
          emitEvent: () => undefined,
        })
        closeables.push(() => {
          svc.shutdown()
        })

        // Turn 0: CLI sub-bot receives message_bot request -> responds via MCP respond_to_message.
        // Turn 1: CLI sub-bot receives parent's optional respond_to_message reply -> settles with plain text ONLY (ZERO reminders!).
        await fakeCli.setScript({
          conversationId: 'agy-reply-parity-1',
          turns: [
            {
              mcpCalls: [{ name: 'respond_to_message', args: { text: 'CLI_CHECK_DONE' } }],
              response: 'Replied to parent.',
            },
            {
              response: 'Understood, staying silent without calling respond_to_message.',
            },
          ],
        })

        const parent = await svc.api.create({ name: 'Pi Lead', about: '' })
        const cliSub = await svc.api.create({
          name: 'CLI Worker',
          about: '',
          parentBotId: parent.id,
          backend: 'cli-agent',
          harnessId: 'antigravity',
        })
        cliSubId = cliSub.id

        await svc.api.prompt(parent.id, 'DELEGATE_CLI')

        await vi.waitFor(
          async () => {
            const invs = await fakeCli.readInvocations()
            expect(invs.length).toBeGreaterThanOrEqual(2)
            expect((await svc.api.open(cliSub.id)).transcript.busy).toBe(false)
            expect((await svc.api.open(parent.id)).transcript.busy).toBe(false)
          },
          { timeout: 10_000 },
        )
        await new Promise((r) => setTimeout(r, 80))

        const invs = await fakeCli.readInvocations()
        // Exactly 2 invocations on the CLI sub-bot: request turn + optional reply turn (ZERO reminder turns!).
        expect(invs).toHaveLength(2)
        expect(invs[0].prompt).toContain('[Message from bot "Pi Lead"')
        expect(invs[1].prompt).toContain('[Direct reply from bot "Pi Lead"')
        expect(invs[1].prompt).toContain('No acknowledgement required.')
        expect(invs[1].prompt).toContain('## Active turn: direct reply from a bot')
        expect(parentReplyTurns).toBe(1)
        expect(parentReplyPrompt).toContain('[Direct reply from bot "CLI Worker"')
        expect(parentReplyPrompt).toContain('No acknowledgement required.')

        const db = svc.getDb()!
        // Parent's original message_bot wait task completed 'replied'; NO wait tasks created by either respond_to_message reply!
        const parentWaits = db.listWaitTasksForOwner(parent.id)
        expect(parentWaits).toHaveLength(1)
        expect(parentWaits[0]).toMatchObject({ status: 'completed', outcome: 'replied' })
        expect(db.listWaitTasksForOwner(cliSub.id)).toHaveLength(0)
        // waitTaskId never leaked into CLI prompts!
        expect(invs[0].prompt).not.toContain(parentWaits[0].id)
        expect(invs[1].prompt).not.toContain(parentWaits[0].id)
      },
      15_000,
    )

    it('retains non-resumable live CLI sessions across idle sweep and surfaces clear error when Antigravity CLI is unavailable (FR-2, FR-7)', async () => {
      const dir = await makeTempDir()
      const binDir = await makeTempDir('opengit-fake-agy-nonresume-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const pi = createFakePiBackend()
      let clock = 1_700_000_000_000

      // 1. Unavailable CLI surfaces clear error and marks cliHarnessAvailable=false.
      const unavailSvc = createBotsApi({
        backend: pi.backend,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: null,
        now: () => clock,
        emitEvent: () => undefined,
      })
      closeables.push(() => unavailSvc.shutdown())

      const unavailBot = await unavailSvc.api.create({
        name: 'Missing CLI Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      expect(unavailBot.cliHarnessAvailable).toBe(false)
      expect(unavailBot.cliHarnessUnavailableReason).toMatch(/antigravity cli/i)
      await expect(unavailSvc.api.prompt(unavailBot.id, 'Hello?')).rejects.toThrow(/antigravity cli/i)
      unavailSvc.shutdown()

      // 2. Non-resumable session (no conversation_id emitted) is retained on idle sweep rather than disposed.
      const dir2 = await makeTempDir()
      const svc2 = createBotsApi({
        backend: pi.backend,
        dataDir: () => dir2,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        now: () => clock,
        idleSessionDisposeMs: 1_000,
        emitEvent: () => undefined,
      })
      closeables.push(() => svc2.shutdown())

      await fakeCli.setScript({
        turns: [{ omitConversationId: true, response: 'Turn without conversation id.' }],
      })

      const nonResumeBot = await svc2.api.create({
        name: 'Non-Resumable Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      await svc2.api.prompt(nonResumeBot.id, 'First turn')
      await vi.waitFor(async () => {
        const d = await svc2.api.open(nonResumeBot.id)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn without'))).toBe(true)
      })
      // Verify cliSessionId is null in SQLite and plugin dir is STILL present (live handle retained across idle time).
      const db2 = openBotsDb(path.join(dir2, 'bots.sqlite'))
      try {
        expect(db2.getBot(nonResumeBot.id)?.cliSessionId).toBeNull()
      } finally {
        db2.close()
      }
      expect(existsSync(path.join(nonResumeBot.homeDir, '.agents', 'plugins', 'opengit-bot', 'mcp_config.json'))).toBe(
        true,
      )
      // Legacy Pi bot still works normally in the same service.
      const piBot = await svc2.api.create({ name: 'Classic Pi Bot', about: '' })
      expect(piBot.backend).toBe('pi')
      await svc2.api.prompt(piBot.id, 'Hi Pi')
      await vi.waitFor(async () => {
        const d = await svc2.api.open(piBot.id)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Pi reply'))).toBe(true)
      })
    })

    it('records accurate MCP tool & skill metrics with zero bogus failure entries, strips synthetic cli:* model on image attachment descriptions, rejects IDE-only antigravity fallback, surfaces spawn/availability errors in transcript & turn metrics, and safely stages in-home symlinks escaping bot home', async () => {
      // 1. Availability check strictly probes `agy`, never falling back to the `antigravity` IDE GUI binary.
      const probedCommands: string[] = []
      const prevOverride = process.env.OPENGIT_ANTIGRAVITY_CLI_BIN
      try {
        delete process.env.OPENGIT_ANTIGRAVITY_CLI_BIN
        const adapter = createAntigravityCliBotAdapter({
          findExecutable: async (cmd) => {
            probedCommands.push(cmd)
            // Simulate a host where Antigravity IDE (`antigravity`) is installed, but CLI (`agy`) is NOT.
            return cmd === 'antigravity' ? '/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity' : null
          },
        })
        const avail = await adapter.checkAvailability()
        expect(avail.available).toBe(false)
        expect(probedCommands).toEqual(['agy'])
      } finally {
        if (prevOverride !== undefined) process.env.OPENGIT_ANTIGRAVITY_CLI_BIN = prevOverride
        else delete process.env.OPENGIT_ANTIGRAVITY_CLI_BIN
      }

      // 2. MCP tool & skill metrics (zero bogus "Tool did not complete" rows) + image attachment description safety.
      const dir = await makeTempDir()
      const binDir = await makeTempDir('opengit-metrics-agy-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const piCompleteModels: string[] = []
      const noVisionPiModel: AgentModelInfo = {
        ...TEST_PI_MODEL,
        images: false,
      }
      const piWithSpy: AiBackend = {
        ...createFakePiBackend().backend,
        async listAvailableModels() {
          return [noVisionPiModel]
        },
        async listChatModels() {
          return [noVisionPiModel]
        },
        async resolveModel() {
          return noVisionPiModel
        },
        async complete(req) {
          piCompleteModels.push(`${req.model?.provider ?? 'none'}:${req.model?.id ?? 'none'}`)
          return { text: 'Should not be called with cli:*', model: noVisionPiModel }
        },
      }

      const svc = createBotsApi({
        backend: piWithSpy,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: () => undefined,
      })
      closeables.push(() => svc.shutdown())

      const bot = await svc.api.create({
        name: 'Metrics CLI Bot',
        about: 'Tests MCP tool & skill metrics.',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      await svc.api.saveSkill(bot.id, {
        name: 'clip-review',
        description: 'Inspect clips thoroughly.',
        content: 'Check frame-by-frame timing.',
      })

      await fakeCli.setScript({
        conversationId: 'agy-metrics-conv-1',
        turns: [
          {
            mcpCalls: [
              { name: 'get_skill', args: { name: 'clip-review' } },
              { name: 'notify_user', args: { title: 'Checked', message: 'All good.' } },
            ],
            response: 'Loaded skill and notified user.',
          },
        ],
      })

      // Attach a 1x1 PNG image to verify background image description strips synthetic `cli:antigravity` model.
      const tinyPngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      await svc.api.prompt(bot.id, 'Use clip-review on this screenshot.', {
        attachments: [{ name: 'frame.png', mimeType: 'image/png', data: tinyPngBase64 }],
      })

      await vi.waitFor(
        async () => {
          const d = await svc.api.open(bot.id)
          expect(d.bot.busy).toBe(false)
          expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Loaded skill'))).toBe(true)
        },
        { timeout: 5_000 },
      )
      // Wait for background image description task to settle cleanly as `'skipped'` (NOT `'failed'`).
      await vi.waitFor(async () => {
        const list = await svc.api.listAttachments(bot.id)
        expect(list.attachments).toHaveLength(1)
        expect(list.attachments[0].extractionStatus).toBe('skipped')
      })
      expect(piCompleteModels.some((m) => m.startsWith('cli:'))).toBe(false)

      // Inspect SQLite metrics tables directly: exact 1 row per MCP tool, status='ok', ZERO bogus failures, and resolved skill row!
      const rawDb = openSqliteConnection(path.join(dir, 'bots.sqlite'))
      try {
        const toolRows = rawDb
          .prepare('SELECT tool_name, status, error_category FROM bot_tool_call_metrics WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(bot.id) as Array<{ tool_name: string; status: string; error_category: string | null }>
        expect(toolRows).toEqual([
          { tool_name: 'get_skill', status: 'ok', error_category: null },
          { tool_name: 'notify_user', status: 'ok', error_category: null },
        ])
        const skillRows = rawDb
          .prepare('SELECT action, skill_name, resolved, outcome FROM bot_skill_usage_metrics WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(bot.id) as Array<{ action: string; skill_name: string | null; resolved: number; outcome: string }>
        expect(skillRows).toEqual([
          { action: 'get_skill', skill_name: 'clip-review', resolved: 1, outcome: 'found' },
        ])
      } finally {
        rawDb.close()
      }

      // 3. Symlink inside CLI bot home pointing to mutable external file MUST be staged into `<botHome>/attachments/`.
      const externalDir = await makeTempDir('opengit-symlink-ext-')
      const externalSecretFile = path.join(externalDir, 'mutable-outside.mp4')
      await fs.writeFile(externalSecretFile, Buffer.from('EXTERNAL_MUTABLE_VIDEO'))
      const escapingSymlink = path.join(bot.homeDir, 'inside-link.mp4')
      await fs.symlink(externalSecretFile, escapingSymlink)

      const senderDir = await makeTempDir('opengit-symlink-parent-')
      const fakeCli2 = await createFakeAntigravityBin(senderDir)
      await fakeCli2.setScript({
        conversationId: 'agy-symlink-conv-1',
        turns: [
          {
            mcpCalls: [{ name: 'respond_to_message', args: { noResponse: true } }],
            response: 'Checked staged copy.',
          },
        ],
      })
      let symlinkSubId = ''
      let subSymlinkPath = ''
      let parentDone = false
      let symTemplateId = ''
      const symlinkPi = createFakePiBackend({
        async onPrompt(_botId, _msg, emit, tools) {
          const created = (await tools.execute('create_bot', {
            template: symTemplateId,
            name: 'Symlink Target CLI Bot',
            about: 'Tests symlink staging.',
          })) as { details?: { bot?: { id?: string; homeDir?: string } } }
          symlinkSubId = created.details?.bot?.id ?? ''
          const subHome = created.details?.bot?.homeDir ?? ''
          subSymlinkPath = path.join(subHome, 'escaped-link.mp4')
          await fs.symlink(externalSecretFile, subSymlinkPath)
          const res = (await tools.execute('message_bot', {
            botId: symlinkSubId,
            text: 'Check escaped-link.mp4',
            attachments: [{ path: subSymlinkPath, name: 'escaped-link.mp4', store: false }],
          })) as { isError?: boolean }
          expect(Boolean(res?.isError)).toBe(false)
          parentDone = true
          emit({ type: 'text', delta: 'Sent symlink attachment.' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
      })
      const svcSymlink = createBotsApi({
        backend: symlinkPi.backend,
        dataDir: () => senderDir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli2.binPath,
        emitEvent: () => undefined,
      })
      closeables.push(() => svcSymlink.shutdown())
      const symTpl = await svcSymlink.botTemplates.api.create({
        name: 'Symlink CLI Preset',
        about: 'CLI template for symlink test.',
        backend: 'cli-agent',
        cliHarnessId: 'antigravity',
        cliModel: 'gemini-2.5-pro',
        assignToAllBots: true,
      })
      symTemplateId = symTpl.id
      const symParent = await svcSymlink.api.create({ name: 'Symlink Parent', about: '' })
      await svcSymlink.api.prompt(symParent.id, 'Send escaping symlink')
      await vi.waitFor(async () => {
        expect(parentDone).toBe(true)
        const invs = await fakeCli2.readInvocations()
        expect(invs.length).toBeGreaterThanOrEqual(1)
      })
      const symInvs = await fakeCli2.readInvocations()
      expect(symInvs[0].prompt).toContain('attachments/')
      expect(symInvs[0].prompt).not.toContain(externalSecretFile)
      expect(symInvs[0].prompt).not.toContain(subSymlinkPath)
      expect(symInvs[0].prompt).not.toContain(' path="')

      // 4. Spawn failure (`ENOENT` on nonexistent executable) surfaces error notice in transcript AND marks turn failed.
      const errDir = await makeTempDir('opengit-spawn-err-')
      const svcSpawnErr = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => errDir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: path.join(errDir, 'definitely-missing-agy-binary'),
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: () => undefined,
      })
      closeables.push(() => svcSpawnErr.shutdown())
      const spawnBot = await svcSpawnErr.api.create({
        name: 'Broken Bin Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      await svcSpawnErr.api.prompt(spawnBot.id, 'This spawn should fail cleanly.')
      await vi.waitFor(
        async () => {
          const d = await svcSpawnErr.api.open(spawnBot.id)
          expect(d.bot.busy).toBe(false)
          expect(
            d.transcript.items.some(
              (i) =>
                (i.kind === 'assistant' && typeof i.error === 'string' && /failed to launch/i.test(i.error)) ||
                (i.kind === 'notice' && i.tone === 'error' && /failed to launch/i.test(i.text)),
            ),
          ).toBe(true)
        },
        { timeout: 5_000 },
      )
      const errDb = openSqliteConnection(path.join(errDir, 'bots.sqlite'))
      try {
        const turns = errDb
          .prepare('SELECT status, error_message FROM bot_turns WHERE bot_id = ?')
          .all(spawnBot.id) as Array<{ status: string; error_message: string | null }>
        expect(turns).toHaveLength(1)
        expect(turns[0].status).toBe('failed')
        expect(turns[0].error_message).toMatch(/failed to launch/i)
      } finally {
        errDb.close()
      }
    })
  })

  describe('Antigravity bot hook relay and hook/transcript tool correlation (Issue #191)', () => {
    it('emits exact valid JSON from generated POSIX hook relay and keeps Windows relay valid (FR-1, FR-5, TR-1)', async () => {
      // Use a bot home directory containing spaces to verify quoting survives spaces & special chars.
      const baseDir = await makeTempDir('opengit-hook-relay test-')
      const homeDir = path.join(baseDir, 'bot home (with spaces)')
      const spoolPath = path.join(homeDir, 'spool dir', 'hooks spool.jsonl')
      await fs.mkdir(path.dirname(spoolPath), { recursive: true })

      const posixPlugin = await writeAntigravityBotMcpPlugin(
        homeDir,
        { endpointUrl: 'http://127.0.0.1:43210/mcp/sess-1', token: 'tok-secret-1' },
        { spoolPath, platform: 'darwin' },
      )
      const relayPath = path.join(posixPlugin.pluginDir, 'hook-relay.sh')
      expect(existsSync(relayPath)).toBe(true)
      expect(POSIX_BOT_HOOK_RELAY_SCRIPT).not.toContain('${1:-{}}')

      if (process.platform !== 'win32') {
        const runRelay = (args: string[], stdinPayload: string, env: Record<string, string>) =>
          spawnSync(relayPath, args, {
            input: stdinPayload,
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
            encoding: 'utf8',
          })

        // 1. PreToolUse allow reply -> exact `{"decision":"allow"}\n` (no trailing extra `}`) and payload spooled.
        const prePayload = '{\n  "hookEventName": "PreToolUse",\n  "toolCall": { "id": "call_1", "name": "read_file" }\n}'
        const allowRes = runRelay(['{"decision":"allow"}'], prePayload, { OPENGIT_CLI_BOT_SPOOL: spoolPath })
        expect(allowRes.status).toBe(0)
        expect(allowRes.stderr).toBe('')
        expect(allowRes.stdout).toBe('{"decision":"allow"}\n')
        expect(JSON.parse(allowRes.stdout)).toEqual({ decision: 'allow' })

        // 2. Explicit `{}` reply -> exact `{}\n`.
        const emptyObjRes = runRelay(['{}'], '{"hookEventName":"PostToolUse"}', { OPENGIT_CLI_BOT_SPOOL: spoolPath })
        expect(emptyObjRes.status).toBe(0)
        expect(emptyObjRes.stderr).toBe('')
        expect(emptyObjRes.stdout).toBe('{}\n')
        expect(JSON.parse(emptyObjRes.stdout)).toEqual({})

        // 3. Empty string and omitted reply arg -> exact `{}\n`.
        const emptyArgRes = runRelay([''], '{"hookEventName":"Stop"}', { OPENGIT_CLI_BOT_SPOOL: spoolPath })
        expect(emptyArgRes.status).toBe(0)
        expect(emptyArgRes.stdout).toBe('{}\n')
        const noArgRes = runRelay([], '{"hookEventName":"SessionStart"}', {})
        expect(noArgRes.status).toBe(0)
        expect(noArgRes.stdout).toBe('{}\n')

        // Verify multiline payload was collapsed to single line and appended to spool path with spaces.
        const spooledLines = (await fs.readFile(spoolPath, 'utf8')).trim().split('\n')
        expect(spooledLines).toHaveLength(3)
        expect(JSON.parse(spooledLines[0])).toMatchObject({ hookEventName: 'PreToolUse' })
        expect(JSON.parse(spooledLines[1])).toMatchObject({ hookEventName: 'PostToolUse' })
        expect(JSON.parse(spooledLines[2])).toMatchObject({ hookEventName: 'Stop' })

        // 4. Execute every command directly from generated `hooks.json` via `/bin/sh -c` in pluginDir.
        const hooksJson = JSON.parse(await fs.readFile(posixPlugin.hooksPath, 'utf8')) as {
          'opengit-bot': {
            SessionStart: Array<{ command: string }>
            PreInvocation: Array<{ command: string }>
            PreToolUse: Array<{ hooks: Array<{ command: string }> }>
            PostToolUse: Array<{ hooks: Array<{ command: string }> }>
            Stop: Array<{ command: string }>
          }
        }
        const commands: Array<[string, string, Record<string, unknown>]> = [
          ['SessionStart', hooksJson['opengit-bot'].SessionStart[0].command, {}],
          ['PreInvocation', hooksJson['opengit-bot'].PreInvocation[0].command, {}],
          ['PreToolUse', hooksJson['opengit-bot'].PreToolUse[0].hooks[0].command, { decision: 'allow' }],
          ['PostToolUse', hooksJson['opengit-bot'].PostToolUse[0].hooks[0].command, {}],
          ['Stop', hooksJson['opengit-bot'].Stop[0].command, {}],
        ]
        for (const [eventName, cmd, expectedJson] of commands) {
          const res = spawnSync('/bin/sh', ['-c', cmd], {
            cwd: posixPlugin.pluginDir,
            input: JSON.stringify({ hookEventName: eventName }),
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', OPENGIT_CLI_BOT_SPOOL: spoolPath },
            encoding: 'utf8',
          })
          expect(res.status, `${eventName} exit code`).toBe(0)
          expect(res.stderr, `${eventName} stderr`).toBe('')
          expect(res.stdout, `${eventName} exact JSON stdout`).toBe(`${JSON.stringify(expectedJson)}\n`)
        }
      }

      // 5. Validate Windows relay script & hooks.json generation (no broken `\"` or unguarded `"%reply%"==""`).
      const winHome = path.join(baseDir, 'win-bot-home')
      const winPlugin = await writeAntigravityBotMcpPlugin(
        winHome,
        { endpointUrl: 'http://127.0.0.1:43210/mcp/sess-win', token: 'tok-win-1' },
        { platform: 'win32' },
      )
      const winRelay = await fs.readFile(path.join(winPlugin.pluginDir, 'hook-relay.cmd'), 'utf8')
      expect(winRelay).toBe(WIN_BOT_HOOK_RELAY_SCRIPT)
      expect(winRelay).toContain('EnableDelayedExpansion')
      expect(winRelay).toContain('if not defined reply set "reply={}"')
      expect(winRelay).toContain('set reply={"decision":"allow"}')
      expect(winRelay).toContain('echo !reply!')
      expect(winRelay).not.toContain('if "%reply%"==""')
      const winHooks = JSON.parse(await fs.readFile(winPlugin.hooksPath, 'utf8')) as {
        'opengit-bot': {
          PreToolUse: Array<{ hooks: Array<{ command: string }> }>
          PostToolUse: Array<{ hooks: Array<{ command: string }> }>
          Stop: Array<{ command: string }>
        }
      }
      expect(winHooks['opengit-bot'].PreToolUse[0].hooks[0].command).toBe('.\\hook-relay.cmd allow')
      expect(winHooks['opengit-bot'].PostToolUse[0].hooks[0].command).toBe('.\\hook-relay.cmd "{}"')
      expect(winHooks['opengit-bot'].Stop[0].command).toBe('.\\hook-relay.cmd "{}"')

      // 6. Canonical argument helper normalizes key ordering and JSON-stringified objects deterministically.
      expect(canonicalizeToolInputForCorrelation({ b: 2, a: { y: 1, x: 2 } })).toBe(
        canonicalizeToolInputForCorrelation('{"a":{"x":2,"y":1},"b":2}'),
      )
    })

    it(
      'correlates provider hook IDs with synthetic transcript step IDs across parallel, deferred, sequential, identical, native, and MCP calls without duplicate rows, lingering spinners, or bogus metrics (FR-2, FR-3, FR-4, TR-2, TR-3)',
      async () => {
        const dir = await makeTempDir('opengit-191-correlate-')
        const binDir = await makeTempDir('opengit-191-bin-')
        const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
        const emittedEvents: AgentChatEvent[] = []

        const makeService = () =>
          createBotsApi({
            backend: createFakePiBackend().backend,
            dataDir: () => dir,
            toolCatalog: new BotToolRegistry(),
            antigravityCliBin: fakeCli.binPath,
            cliBotTimings: {
              readyAfterOutputMs: 120,
              activeSyncPollMs: 40,
              submitDelayMs: 25,
            },
            initialBotsSettings: {
              resumeCompactIdleMs: 60 * 60 * 1_000,
              resumeCompactMinTokens: 100_000,
              proactiveIdleCompact: false,
              recordAiExchanges: false,
              recordAiMetrics: true,
              messageMaxHops: 5,
              messageCollapseMaxLines: 30,
            },
            emitEvent: (channel, payload) => {
              if (channel === 'bots:event') {
                emittedEvents.push((payload as AppEvents['bots:event']).event)
              }
            },
          })

        const svc = makeService()
        closeables.push(() => svc.shutdown())

        const bot = await svc.api.create({
          name: 'Antigravity Multi-Tool Bot',
          about: 'Runs realistic parallel and sequential Antigravity tool steps.',
          backend: 'cli-agent',
          harnessId: 'antigravity',
        })
        await svc.api.saveSkill(bot.id, {
          name: 'audit-repo',
          description: 'Audit files cleanly.',
          content: 'Read files and verify commands.',
        })

        await fakeCli.setScript({
          conversationId: 'agy-191-conv-1',
          useHookRelay: true,
          turns: [
            {
              // Realistic Antigravity turn: transcript omits tool_calls[].id and GENERIC tool_call_id/tool_name,
              // while PreToolUse/PostToolUse hooks emit provider IDs (`call_...`) through the real POSIX relay script.
              omitTranscriptToolIds: true,
              toolSteps: [
                {
                  // Step 1: Hook-before-transcript + reversed hook order + deferred GENERIC results + mixed native & MCP calls!
                  thinking: 'Reading both files, running a check command, and loading the skill in parallel.',
                  content: 'Inspecting files and running checks.',
                  hookBeforeTranscript: true,
                  reverseHookOrder: true,
                  deferToolResults: true,
                  parallelCalls: true,
                  nativeCalls: [
                    {
                      name: 'read_file',
                      args: { Path: '/repo/a.ts', StartLine: 1 },
                      hookCallId: 'call_provider_read_a',
                      output: 'CONTENTS_OF_A_TS',
                    },
                    {
                      name: 'read_file',
                      args: { Path: '/repo/b.ts', StartLine: 1 },
                      hookCallId: 'call_provider_read_b',
                      output: 'CONTENTS_OF_B_TS',
                    },
                    {
                      name: 'run_command',
                      args: { CommandLine: 'pnpm test' },
                      hookCallId: 'call_provider_cmd_fail',
                      output: 'Test failed: assertion mismatch',
                      exitCode: 1,
                    },
                  ],
                  mcpCalls: [
                    { name: 'get_skill', args: { name: 'audit-repo' }, hookCallId: 'call_provider_mcp_skill' },
                    { name: 'add_rule', args: { content: 'Always verify parallel tool outputs.' }, hookCallId: 'call_provider_mcp_rule' },
                  ],
                },
                {
                  // Step 2: Transcript-before-hook + TWO identical parallel calls (`run_command` with identical args) + sequential check!
                  content: 'Running follow-up verification commands.',
                  hookBeforeTranscript: false,
                  parallelCalls: true,
                  deferToolResults: false,
                  nativeCalls: [
                    {
                      name: 'run_command',
                      args: { CommandLine: 'pwd' },
                      hookCallId: 'call_provider_pwd_1',
                      output: '/repo/first-pwd',
                    },
                    {
                      name: 'run_command',
                      args: { CommandLine: 'pwd' },
                      hookCallId: 'call_provider_pwd_2',
                      output: '/repo/second-pwd',
                    },
                  ],
                },
              ],
              response: 'All 7 tool calls completed cleanly without duplicates.',
            },
          ],
        })

        await svc.api.prompt(bot.id, 'Run parallel native + MCP checks and follow-up commands.')

        await vi.waitFor(
          async () => {
            const d = await svc.api.open(bot.id)
            expect(d.bot.busy).toBe(false)
            expect(
              d.transcript.items.some(
                (i) => i.kind === 'assistant' && i.text.includes('All 7 tool calls completed cleanly'),
              ),
            ).toBe(true)
          },
          { timeout: 10_000 },
        )

        // 1. Live transcript: EXACTLY 7 tool items, ZERO duplicates, ZERO still-running spinners, exact outputs & error statuses!
        const detail = await svc.api.open(bot.id)
        const toolItems = detail.transcript.items.filter(
          (i): i is Extract<(typeof detail.transcript.items)[number], { kind: 'tool' }> => i.kind === 'tool',
        )
        expect(toolItems).toHaveLength(7)
        expect(toolItems.filter((t) => t.status === 'running')).toHaveLength(0)

        // Check live emitted events had exactly 7 tool_start and 7 tool_end with matching IDs.
        const starts = emittedEvents.filter((e) => e.type === 'tool_start')
        const ends = emittedEvents.filter((e) => e.type === 'tool_end')
        expect(starts).toHaveLength(7)
        expect(ends).toHaveLength(7)
        expect(new Set(starts.map((s) => s.id)).size).toBe(7)
        expect(new Set(ends.map((e) => e.id))).toEqual(new Set(starts.map((s) => s.id)))

        // Check exact pairing for read_file -> read /a.ts vs /b.ts despite reversed hook order!
        const readA = toolItems.find((t) => t.name === 'read' && t.summary.includes('/repo/a.ts'))
        const readB = toolItems.find((t) => t.name === 'read' && t.summary.includes('/repo/b.ts'))
        expect(readA).toMatchObject({ status: 'done', output: 'CONTENTS_OF_A_TS', rawToolName: 'read_file', summary: '/repo/a.ts:1' })
        expect(readB).toMatchObject({ status: 'done', output: 'CONTENTS_OF_B_TS', rawToolName: 'read_file', summary: '/repo/b.ts:1' })
        expect(readA?.input).toBeUndefined()
        expect(readB?.input).toBeUndefined()
        expect(readA?.durationMs).toBeGreaterThanOrEqual(0)
        expect(readB?.durationMs).toBeGreaterThanOrEqual(0)

        // Check failing run_command -> bash has error status, friendly summary, & output.
        const cmdFail = toolItems.find((t) => t.name === 'bash' && t.summary === 'pnpm test')
        expect(cmdFail).toMatchObject({ status: 'error', rawToolName: 'run_command' })
        expect(cmdFail?.input).toBeUndefined()
        expect(cmdFail?.output).toContain('Test failed: assertion mismatch')

        // Check MCP tools closed cleanly as done.
        const getSkillTool = toolItems.find((t) => t.name === 'get_skill')
        const addRuleTool = toolItems.find((t) => t.name === 'add_rule')
        expect(getSkillTool?.status).toBe('done')
        expect(addRuleTool?.status).toBe('done')

        // Check both identical `pwd` calls kept separate rows and paired in order.
        const pwdTools = toolItems.filter((t) => t.name === 'bash' && t.summary === 'pwd')
        expect(pwdTools).toHaveLength(2)
        expect(pwdTools.map((t) => t.output)).toEqual(['/repo/first-pwd', '/repo/second-pwd'])
        expect(pwdTools.every((t) => t.status === 'done' && t.rawToolName === 'run_command')).toBe(true)

        // 2. Metrics integrity: exact 7 tool metrics with canonical names & sandbox/builtin/mutating classification
        //    (no duplicates, no rawToolName leakage, no bogus "Tool did not complete"/"Interrupted"),
        //    1 resolved skill metric, and turn tool_calls = 7!
        const rawDb = openSqliteConnection(path.join(dir, 'bots.sqlite'))
        try {
          const metricRows = rawDb
            .prepare(
              'SELECT tool_name, category, source, mutating, status, error_category FROM bot_tool_call_metrics WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC',
            )
            .all(bot.id) as Array<{
              tool_name: string
              category: string
              source: string
              mutating: number | null
              status: string
              error_category: string | null
            }>
          expect(metricRows).toHaveLength(7)
          expect(metricRows.filter((r) => r.tool_name === 'read_file' || r.tool_name === 'run_command')).toHaveLength(0)
          const readMetrics = metricRows.filter((r) => r.tool_name === 'read')
          expect(readMetrics).toHaveLength(2)
          expect(readMetrics.every((r) => r.status === 'ok' && r.category === 'sandbox' && r.source === 'builtin' && r.mutating === 0)).toBe(true)
          expect(metricRows.filter((r) => r.tool_name === 'get_skill')).toMatchObject([
            { tool_name: 'get_skill', status: 'ok', error_category: null },
          ])
          expect(metricRows.filter((r) => r.tool_name === 'add_rule')).toMatchObject([
            { tool_name: 'add_rule', status: 'ok', error_category: null },
          ])
          const cmdMetrics = metricRows.filter((r) => r.tool_name === 'bash')
          expect(cmdMetrics).toHaveLength(3)
          expect(cmdMetrics.every((r) => r.category === 'sandbox' && r.source === 'builtin' && r.mutating === 1)).toBe(true)
          expect(cmdMetrics.filter((r) => r.status === 'ok')).toHaveLength(2)
          expect(cmdMetrics.filter((r) => r.status === 'error')).toHaveLength(1)

          const turnRows = rawDb
            .prepare('SELECT status, tool_call_count FROM bot_turns WHERE bot_id = ?')
            .all(bot.id) as Array<{ status: string; tool_call_count: number }>
          expect(turnRows).toEqual([{ status: 'succeeded', tool_call_count: 7 }])
        } finally {
          rawDb.close()
        }

        // 3. Persistence across restart + pagination + search!
        svc.shutdown()
        const svc2 = makeService()
        closeables.push(() => svc2.shutdown())
        const reloaded = await svc2.api.open(bot.id)
        const reloadedTools = reloaded.transcript.items.filter((i) => i.kind === 'tool')
        expect(reloadedTools).toHaveLength(7)
        expect(reloadedTools.every((t) => t.status !== 'running')).toBe(true)

        // Verify pagination returns consistent slices without duplicates.
        const db2 = openBotsDb(path.join(dir, 'bots.sqlite'))
        try {
          const page1 = db2.hydrateTranscriptPage(bot.id, { limit: 4 })
          expect(page1.page.hasMore).toBe(true)
          const page2 = db2.hydrateTranscriptPage(bot.id, {
            beforeMessageId: page1.page.oldestMessageId!,
            limit: 20,
          })
          const combinedTools = [...page2.transcript.items, ...page1.transcript.items].filter((i) => i.kind === 'tool')
          expect(combinedTools).toHaveLength(7)
        } finally {
          db2.close()
        }
      },
      15_000,
    )

    it('supports hook-only fallback when transcript is unavailable, closes only genuinely unresolved tools on error, preserves #180 outgoing-message chip suppression with omitted transcript IDs, and correlates manual terminal turns (FR-2, FR-3, FR-4)', async () => {
      // 1. Hook-only fallback (no transcriptPath emitted at all).
      const dir1 = await makeTempDir('opengit-191-hook-only-')
      const binDir1 = await makeTempDir('opengit-191-hook-only-bin-')
      const fakeCli1 = await createFakeInteractiveAntigravityBin(binDir1)
      const svc1 = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => dir1,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli1.binPath,
        cliBotTimings: { readyAfterOutputMs: 120, activeSyncPollMs: 40, submitDelayMs: 25 },
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: () => undefined,
      })
      closeables.push(() => svc1.shutdown())

      await fakeCli1.setScript({
        conversationId: 'agy-191-hook-only',
        omitTranscript: true,
        useHookRelay: true,
        turns: [
          {
            nativeCalls: [
              { name: 'read_file', args: { Path: '/repo/only-hook.ts' }, hookCallId: 'call_hook_ok', output: 'hook ok output' },
              {
                name: 'run_command',
                args: { CommandLine: 'exit 2' },
                hookCallId: 'call_hook_err',
                output: 'hook command failed',
                exitCode: 2,
              },
            ],
            mcpCalls: [{ name: 'add_rule', args: { content: 'Hook-only rule.' }, hookCallId: 'call_hook_mcp' }],
            response: 'Completed via hook-only fallback.',
          },
        ],
      })

      const hookBot = await svc1.api.create({
        name: 'Hook Fallback Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })
      await svc1.api.prompt(hookBot.id, 'Run without transcript file.')
      await vi.waitFor(
        async () => {
          const d = await svc1.api.open(hookBot.id)
          expect(d.bot.busy).toBe(false)
          expect(
            d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Completed via hook-only fallback.')),
          ).toBe(true)
        },
        { timeout: 8_000 },
      )

      const hookDetail = await svc1.api.open(hookBot.id)
      const hookTools = hookDetail.transcript.items.filter(
        (i): i is Extract<(typeof hookDetail.transcript.items)[number], { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(hookTools).toHaveLength(3)
      expect(hookTools.find((t) => t.name === 'read')).toMatchObject({
        status: 'done',
        output: 'hook ok output',
        rawToolName: 'read_file',
        summary: '/repo/only-hook.ts',
      })
      expect(hookTools.find((t) => t.name === 'bash')).toMatchObject({
        status: 'error',
        output: 'hook command failed',
        rawToolName: 'run_command',
        summary: 'exit 2',
      })
      expect(hookTools.find((t) => t.name === 'add_rule')).toMatchObject({ status: 'done' })

      const db1 = openSqliteConnection(path.join(dir1, 'bots.sqlite'))
      try {
        const rows = db1
          .prepare('SELECT tool_name, category, source, mutating, status FROM bot_tool_call_metrics WHERE bot_id = ? ORDER BY created_at ASC, rowid ASC')
          .all(hookBot.id) as Array<{ tool_name: string; category: string; source: string; mutating: number | null; status: string }>
        expect(rows).toEqual([
          { tool_name: 'read', category: 'sandbox', source: 'builtin', mutating: 0, status: 'ok' },
          { tool_name: 'bash', category: 'sandbox', source: 'builtin', mutating: 1, status: 'error' },
          { tool_name: 'add_rule', category: 'retrieval', source: 'custom', mutating: 0, status: 'ok' },
        ])
      } finally {
        db1.close()
      }

      // 2. Genuinely unresolved call + manual terminal turn + #180 outgoing-message suppression with omitted transcript IDs.
      const dir2 = await makeTempDir('opengit-191-unresolved-')
      const binDir2 = await makeTempDir('opengit-191-unresolved-bin-')
      const fakeCli2 = await createFakeInteractiveAntigravityBin(binDir2)
      const svc2 = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => dir2,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli2.binPath,
        cliBotTimings: { readyAfterOutputMs: 120, activeSyncPollMs: 40, submitDelayMs: 25 },
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: () => undefined,
      })
      closeables.push(() => svc2.shutdown())

      const peerBot = await svc2.api.create({ name: 'Peer Receiver', about: '' })
      const senderBot = await svc2.api.create({
        name: 'Sender CLI Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      await fakeCli2.setScript({
        conversationId: 'agy-191-unresolved-conv',
        turns: [
          {
            // Turn 0: completed native + `message_bot` MCP calls in step 1, then a genuinely unresolved call in step 2 (all with omitted transcript IDs!)
            omitTranscriptToolIds: true,
            toolSteps: [
              {
                hookBeforeTranscript: true,
                nativeCalls: [
                  { name: 'read_file', args: { Path: '/repo/ok.ts' }, hookCallId: 'call_ok_1', output: 'ok file content' },
                ],
                mcpCalls: [
                  {
                    name: 'message_bot',
                    args: { botId: peerBot.id, text: 'Hello peer from omitted-id CLI turn.' },
                    hookCallId: 'call_msg_peer',
                  },
                ],
              },
              {
                hookBeforeTranscript: true,
                nativeCalls: [
                  {
                    name: 'run_command',
                    args: { CommandLine: 'sleep 999' },
                    hookCallId: 'call_dangling_1',
                    leaveUnresolved: true,
                  },
                ],
              },
            ],
            response: 'Turn finished with one unresolved tool and one direct message.',
          },
          {
            // Turn 1: Manual terminal turn with omitted transcript IDs and parallel native calls.
            omitTranscriptToolIds: true,
            hookBeforeTranscript: true,
            parallelMcpCalls: true,
            nativeCalls: [
              { name: 'read_file', args: { Path: '/repo/m1.ts' }, hookCallId: 'call_manual_1', output: 'MANUAL_1' },
              { name: 'read_file', args: { Path: '/repo/m2.ts' }, hookCallId: 'call_manual_2', output: 'MANUAL_2' },
            ],
            response: 'Manual terminal turn done.',
          },
        ],
      })

      await svc2.api.prompt(senderBot.id, 'Run mixed completed/unresolved/message_bot turn.')
      await vi.waitFor(
        async () => {
          const d = await svc2.api.open(senderBot.id)
          expect(d.bot.busy).toBe(false)
          expect(
            d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn finished with one unresolved')),
          ).toBe(true)
        },
        { timeout: 8_000 },
      )

      const dTurn0 = await svc2.api.open(senderBot.id)
      const turn0Tools = dTurn0.transcript.items.filter(
        (i): i is Extract<(typeof dTurn0.transcript.items)[number], { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(turn0Tools).toHaveLength(3)
      expect(turn0Tools.find((t) => t.name === 'read')).toMatchObject({
        status: 'done',
        output: 'ok file content',
        rawToolName: 'read_file',
        summary: '/repo/ok.ts',
      })
      expect(turn0Tools.find((t) => t.name === 'bash')).toMatchObject({
        status: 'error',
        output: 'Interrupted.',
        rawToolName: 'run_command',
        summary: 'sleep 999',
      })
      expect(turn0Tools.find((t) => t.name === 'message_bot')).toMatchObject({ status: 'done' })

      // Verify #180 outgoing-message row persisted and linked tool chip is suppressed!
      const outgoing = dTurn0.transcript.items.filter((i) => i.kind === 'outgoing_bot_message')
      expect(outgoing).toHaveLength(1)
      const { visibleBotTranscriptItems } = await import('../src/shared/agentChat')
      const visible = visibleBotTranscriptItems(dTurn0.transcript.items, true)
      expect(visible.entries.some((e) => e.item.kind === 'outgoing_bot_message')).toBe(true)
      expect(visible.entries.some((e) => e.item.kind === 'tool' && e.item.name === 'message_bot')).toBe(false)

      // Manual terminal turn with parallel calls -> exact 2 additional tool rows, zero duplicates or spinners!
      await svc2.api.attachCliTerminal(senderBot.id)
      await svc2.api.writeCliTerminal(senderBot.id, 'Manual parallel check\r')
      await vi.waitFor(
        async () => {
          const d = await svc2.api.open(senderBot.id)
          expect(d.bot.busy).toBe(false)
          expect(d.bot.cliManualControl).toBe(false)
          expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Manual terminal turn done.'))).toBe(
            true,
          )
        },
        { timeout: 8_000 },
      )
      const dTurn1 = await svc2.api.open(senderBot.id)
      const allToolsAfterManual = dTurn1.transcript.items.filter(
        (i): i is Extract<(typeof dTurn1.transcript.items)[number], { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(allToolsAfterManual).toHaveLength(5)
      expect(allToolsAfterManual.filter((t) => t.status === 'running')).toHaveLength(0)
      expect(allToolsAfterManual.find((t) => t.summary === '/repo/m1.ts')?.output).toBe('MANUAL_1')
      expect(allToolsAfterManual.find((t) => t.summary === '/repo/m2.ts')?.output).toBe('MANUAL_2')
      await svc2.api.detachCliTerminal(senderBot.id)
    })

    it('does not steal a reserved exact-match hook entry for an earlier subset-args call in the same parallel PLANNER_RESPONSE batch (FR-2, FR-3)', async () => {
      const dir = await makeTempDir('opengit-191-subset-batch-')
      const binDir = await makeTempDir('opengit-191-subset-batch-bin-')
      const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
      const emittedEvents: AgentChatEvent[] = []

      const svc = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        cliBotTimings: {
          readyAfterOutputMs: 120,
          activeSyncPollMs: 30,
          submitDelayMs: 25,
        },
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: (channel, payload) => {
          if (channel === 'bots:event') {
            emittedEvents.push((payload as AppEvents['bots:event']).event)
          }
        },
      })
      closeables.push(() => svc.shutdown())

      await fakeCli.setScript({
        conversationId: 'agy-191-subset-batch-conv',
        useHookRelay: true,
        turns: [
          {
            omitTranscriptToolIds: true,
            toolSteps: [
              {
                // tc:0 has args `{ Path: '/repo/foo.ts' }` (subset of tc:1's args).
                // tc:1's PreToolUse (`call_subset_1`) arrives BEFORE PLANNER_RESPONSE is written,
                // while tc:0's PreToolUse (`call_subset_0`) arrives AFTER PLANNER_RESPONSE is synced.
                preHookIndices: [1],
                deferToolResults: true,
                nativeCalls: [
                  {
                    name: 'read_file',
                    args: { Path: '/repo/foo.ts' },
                    hookCallId: 'call_subset_0',
                    output: 'FULL_FOO_TS',
                  },
                  {
                    name: 'read_file',
                    args: { Path: '/repo/foo.ts', StartLine: 10 },
                    hookCallId: 'call_subset_1',
                    output: 'FOO_FROM_LINE_10',
                  },
                ],
              },
            ],
            response: 'Subset-args parallel reads completed cleanly.',
          },
        ],
      })

      const bot = await svc.api.create({
        name: 'Subset Batch Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      await svc.api.prompt(bot.id, 'Read foo.ts completely and also from line 10.')
      await vi.waitFor(
        async () => {
          const d = await svc.api.open(bot.id)
          expect(d.bot.busy).toBe(false)
          expect(
            d.transcript.items.some(
              (i) => i.kind === 'assistant' && i.text.includes('Subset-args parallel reads completed cleanly.'),
            ),
          ).toBe(true)
        },
        { timeout: 8_000 },
      )

      const detail = await svc.api.open(bot.id)
      const toolItems = detail.transcript.items.filter(
        (i): i is Extract<(typeof detail.transcript.items)[number], { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(toolItems).toHaveLength(2)
      expect(toolItems.filter((t) => t.status === 'running')).toHaveLength(0)

      const starts = emittedEvents.filter((e) => e.type === 'tool_start')
      const ends = emittedEvents.filter((e) => e.type === 'tool_end')
      expect(starts).toHaveLength(2)
      expect(ends).toHaveLength(2)
      expect(new Set(starts.map((s) => s.id)).size).toBe(2)
      expect(new Set(ends.map((e) => e.id))).toEqual(new Set(starts.map((s) => s.id)))

      const fullRead = toolItems.find((t) => t.name === 'read' && t.summary === '/repo/foo.ts')
      const rangedRead = toolItems.find((t) => t.name === 'read' && t.summary === '/repo/foo.ts:10')
      expect(fullRead).toMatchObject({ status: 'done', output: 'FULL_FOO_TS', rawToolName: 'read_file' })
      expect(rangedRead).toMatchObject({ status: 'done', output: 'FOO_FROM_LINE_10', rawToolName: 'read_file' })

      const rawDb = openSqliteConnection(path.join(dir, 'bots.sqlite'))
      try {
        const metrics = rawDb
          .prepare('SELECT tool_name, category, source, mutating, status FROM bot_tool_call_metrics WHERE bot_id = ?')
          .all(bot.id) as Array<{ tool_name: string; category: string; source: string; mutating: number | null; status: string }>
        expect(metrics).toEqual([
          { tool_name: 'read', category: 'sandbox', source: 'builtin', mutating: 0, status: 'ok' },
          { tool_name: 'read', category: 'sandbox', source: 'builtin', mutating: 0, status: 'ok' },
        ])
      } finally {
        rawDb.close()
      }
    })
  })

  describe('Antigravity native tool canonicalization & legacy fallback (Issue #197)', () => {
    it('normalizes all mapped Antigravity native tools and arg keys purely from rawToolName without duplicating keys or altering line bounds (FR-1, TR-1)', () => {
      const cases: Array<{
        rawName: string
        rawArgs: Record<string, unknown>
        expectedName: string
        expectedRawToolName?: string
        expectedInput: Record<string, unknown>
        expectedSummary: string
      }> = [
        {
          rawName: 'read_file',
          rawArgs: { Path: '/repo/src/app.ts', StartLine: 120, EndLine: 150, ByteOffset: 0 },
          expectedName: 'read',
          expectedRawToolName: 'read_file',
          expectedInput: { path: '/repo/src/app.ts', startLine: 120, endLine: 150, ByteOffset: 0 },
          expectedSummary: '/repo/src/app.ts:120-150',
        },
        {
          rawName: 'view_file',
          rawArgs: { AbsolutePath: '/repo/README.md', StartLine: 10 },
          expectedName: 'read',
          expectedRawToolName: 'view_file',
          expectedInput: { path: '/repo/README.md', startLine: 10 },
          expectedSummary: '/repo/README.md:10',
        },
        {
          rawName: 'write_file',
          rawArgs: { Path: '/repo/out.ts', Content: 'export const ok = true\n', Overwrite: true },
          expectedName: 'write',
          expectedRawToolName: 'write_file',
          expectedInput: { path: '/repo/out.ts', content: 'export const ok = true\n', Overwrite: true },
          expectedSummary: '/repo/out.ts',
        },
        {
          rawName: 'write_to_file',
          rawArgs: { TargetFile: '/repo/notes.md', Content: '# Notes\n' },
          expectedName: 'write',
          expectedRawToolName: 'write_to_file',
          expectedInput: { path: '/repo/notes.md', content: '# Notes\n' },
          expectedSummary: '/repo/notes.md',
        },
        {
          rawName: 'edit_file',
          rawArgs: { Path: '/repo/src/a.ts', Target: 'foo', Replacement: 'bar' },
          expectedName: 'edit',
          expectedRawToolName: 'edit_file',
          expectedInput: { path: '/repo/src/a.ts', Target: 'foo', Replacement: 'bar' },
          expectedSummary: '/repo/src/a.ts',
        },
        {
          rawName: 'replace_file_content',
          rawArgs: { TargetFile: '/repo/src/b.ts', StartLine: 5, EndLine: 8 },
          expectedName: 'edit',
          expectedRawToolName: 'replace_file_content',
          expectedInput: { path: '/repo/src/b.ts', StartLine: 5, EndLine: 8 },
          expectedSummary: '/repo/src/b.ts',
        },
        {
          rawName: 'multi_replace_file_content',
          rawArgs: { TargetFile: '/repo/src/c.ts', ReplacementChunks: [{ StartLine: 1 }] },
          expectedName: 'edit',
          expectedRawToolName: 'multi_replace_file_content',
          expectedInput: { path: '/repo/src/c.ts', ReplacementChunks: [{ StartLine: 1 }] },
          expectedSummary: '/repo/src/c.ts',
        },
        {
          rawName: 'run_command',
          rawArgs: { CommandLine: 'cd /repo && rg foo', toolSummary: 'Search foo', WaitMsBeforeAsync: 5000 },
          expectedName: 'bash',
          expectedRawToolName: 'run_command',
          expectedInput: { command: 'cd /repo && rg foo', toolSummary: 'Search foo', WaitMsBeforeAsync: 5000 },
          expectedSummary: 'cd /repo && rg foo',
        },
        {
          rawName: 'grep_search',
          rawArgs: { Query: 'normalizeAntigravity', SearchPath: '/repo/apps', FixedStrings: true },
          expectedName: 'grep',
          expectedRawToolName: 'grep_search',
          expectedInput: { pattern: 'normalizeAntigravity', path: '/repo/apps', FixedStrings: true },
          expectedSummary: 'normalizeAntigravity in /repo/apps',
        },
        {
          rawName: 'grep',
          rawArgs: { Pattern: 'TODO', Path: '/repo/src' },
          expectedName: 'grep',
          expectedRawToolName: undefined,
          expectedInput: { pattern: 'TODO', path: '/repo/src' },
          expectedSummary: 'TODO in /repo/src',
        },
        {
          rawName: 'find_files',
          rawArgs: { Pattern: '*.unit.ts', SearchDirectory: '/repo/apps/desktop/tests' },
          expectedName: 'find',
          expectedRawToolName: 'find_files',
          expectedInput: { pattern: '*.unit.ts', path: '/repo/apps/desktop/tests' },
          expectedSummary: '*.unit.ts in /repo/apps/desktop/tests',
        },
        {
          rawName: 'find_by_name',
          rawArgs: { Pattern: 'bots.ts', Path: '/repo' },
          expectedName: 'find',
          expectedRawToolName: 'find_by_name',
          expectedInput: { pattern: 'bots.ts', path: '/repo' },
          expectedSummary: 'bots.ts in /repo',
        },
        {
          rawName: 'list_directory',
          rawArgs: { DirectoryPath: '/repo/docs/specs' },
          expectedName: 'ls',
          expectedRawToolName: 'list_directory',
          expectedInput: { path: '/repo/docs/specs' },
          expectedSummary: '/repo/docs/specs',
        },
        {
          rawName: 'list_dir',
          rawArgs: { Path: '/repo/packages' },
          expectedName: 'ls',
          expectedRawToolName: 'list_dir',
          expectedInput: { path: '/repo/packages' },
          expectedSummary: '/repo/packages',
        },
      ]

      // Ensure every entry in ANTIGRAVITY_NATIVE_TOOL_ALIASES is exercised.
      expect(new Set(cases.map((c) => c.rawName))).toEqual(new Set(Object.keys(ANTIGRAVITY_NATIVE_TOOL_ALIASES)))

      for (const tc of cases) {
        const res = normalizeAntigravityToolCall(tc.rawName, tc.rawArgs)
        expect(res.toolName).toBe(tc.expectedName)
        expect(res.rawToolName).toBe(tc.expectedRawToolName)
        expect(res.isOpengitMcpTool).toBe(false)
        expect(res.input).toEqual(tc.expectedInput)
        // Original rawInput preserves original PascalCase key casing without mutation.
        expect(res.rawInput).toEqual(tc.rawArgs)
        expect(toolSummary(res.toolName, res.input)).toBe(tc.expectedSummary)
        expect(toolInput(res.toolName, res.input, tc.expectedSummary)).toBeUndefined()

        // Empty-args aliasing works purely from rawToolName (used by tool_result fallback).
        const emptyRes = normalizeAntigravityToolCall(tc.rawName, {})
        expect(emptyRes.toolName).toBe(tc.expectedName)
        expect(emptyRes.rawToolName).toBe(tc.expectedRawToolName)
        expect(emptyRes.isOpengitMcpTool).toBe(false)
        expect(emptyRes.input).toEqual({})
      }

      // Canonical key wins over alias when both are present, and aliased key is NOT duplicated.
      const dedup = normalizeAntigravityNativeToolCall('read_file', {
        path: '/canonical.ts',
        Path: '/alias.ts',
        AbsolutePath: '/alias2.ts',
      })
      expect(dedup.input).toEqual({ path: '/canonical.ts' })
      expect(Object.keys(dedup.input as Record<string, unknown>)).toEqual(['path'])

      // Unknown / non-filesystem Antigravity native tools pass through untouched with isOpengitMcpTool = false.
      const unknown = normalizeAntigravityToolCall('ask_question', { questions: [{ question: 'Proceed?' }] })
      expect(unknown).toEqual({
        toolName: 'ask_question',
        input: { questions: [{ question: 'Proceed?' }] },
        isOpengitMcpTool: false,
      })

      // Opengit MCP tools keep unchanged normalization and isOpengitMcpTool = true.
      const mcp = normalizeAntigravityToolCall('call_mcp_tool', {
        ServerName: 'opengit-bot_tools',
        ToolName: 'list_repositories',
        Arguments: { query: 'opengit' },
      })
      expect(mcp).toEqual({
        toolName: 'list_repositories',
        input: { query: 'opengit' },
        isOpengitMcpTool: true,
      })

      // Section label maps canonical bash and legacy run_command to Command.
      expect(toolCallSectionLabel('bash')).toBe('Command')
      expect(toolCallSectionLabel('run_command')).toBe('Command')
      expect(toolCallSectionLabel('read')).toBe('Input')
      expect(toolCallSectionLabel('read_file')).toBe('Input')
    })

    it('preserves full raw provider args with original key casing, redacts update_bot avatarImagePath, strips rawArgs on transport, and leaves historical metrics untouched (FR-1, FR-2, FR-3)', async () => {
      const dir = await makeTempDir('opengit-197-full-args-')
      const binDir = await makeTempDir('opengit-197-full-args-bin-')
      const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
      const emittedEvents: AgentChatEvent[] = []

      const svc = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        antigravityCliBin: fakeCli.binPath,
        cliBotTimings: { readyAfterOutputMs: 120, activeSyncPollMs: 30, submitDelayMs: 25 },
        initialBotsSettings: {
          resumeCompactIdleMs: 60 * 60 * 1_000,
          resumeCompactMinTokens: 100_000,
          proactiveIdleCompact: false,
          recordAiExchanges: false,
          recordAiMetrics: true,
          messageMaxHops: 5,
          messageCollapseMaxLines: 30,
        },
        emitEvent: (channel, payload) => {
          if (channel === 'bots:event') {
            emittedEvents.push((payload as AppEvents['bots:event']).event)
          }
        },
      })
      closeables.push(() => svc.shutdown())

      const bot = await svc.api.create({
        name: 'Canonical Native Bot',
        about: 'Tests canonicalization, rawArgs, redaction, and metrics.',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      // Seed a historical pre-rollout metric row to verify rollout cutover never rewrites historical rows.
      const seedDb = openSqliteConnection(path.join(dir, 'bots.sqlite'))
      try {
        const histAt = Date.now() - 60_000
        seedDb
          .prepare(
            `INSERT INTO bot_tool_call_metrics (
              call_id, exchange_id, turn_id, trace_id, bot_id, bot_name,
              tool_name, category, source, mutating, status, error_category,
              duration_ms, created_at, completed_at
            ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .run(
            'hist-call-1',
            'hist-turn-1',
            'hist-trace-1',
            bot.id,
            bot.name,
            'read_file',
            'unknown',
            'unknown',
            null,
            'ok',
            15,
            histAt,
            histAt + 15,
          )
      } finally {
        seedDb.close()
      }

      await fakeCli.setScript({
        conversationId: 'agy-197-full-args-conv',
        useHookRelay: true,
        turns: [
          {
            omitTranscriptToolIds: true,
            toolSteps: [
              {
                hookBeforeTranscript: true,
                nativeCalls: [
                  {
                    name: 'read_file',
                    args: { Path: '/repo/src/main.ts', StartLine: 120, EndLine: 165 },
                    hookCallId: 'call_197_read',
                    output: 'lines 120..165',
                  },
                  {
                    name: 'run_command',
                    args: { CommandLine: 'git status --short', toolSummary: 'Check git status', WaitMsBeforeAsync: 5000 },
                    hookCallId: 'call_197_bash',
                    output: 'M apps/desktop/src/main/cliBotBackend.ts',
                  },
                  {
                    name: 'grep_search',
                    args: { Query: 'toolSummary', SearchPath: '/repo/apps' },
                    hookCallId: 'call_197_grep',
                    output: 'agentChat.ts:1388',
                  },
                ],
                mcpCalls: [
                  {
                    name: 'update_bot',
                    args: { name: 'Canonical Native Bot Renamed', avatarImagePath: '/Users/secret/private-avatar.png' },
                    hookCallId: 'call_197_update_bot',
                  },
                ],
              },
            ],
            response: 'Normalized native tools and redacted update_bot.',
          },
        ],
      })

      await svc.api.prompt(bot.id, 'Inspect main.ts, check git status, search toolSummary, and update profile.')
      await vi.waitFor(
        async () => {
          const d = await svc.api.open(bot.id)
          expect(d.bot.busy).toBe(false)
          expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Normalized native tools'))).toBe(
            true,
          )
        },
        { timeout: 10_000 },
      )

      // Live tool_start events MUST strip rawArgs and carry canonical names + friendly summaries.
      const toolStarts = emittedEvents.filter(
        (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> => e.type === 'tool_start',
      )
      expect(toolStarts).toHaveLength(4)
      expect(toolStarts.every((e) => e.rawArgs === undefined && e.hasRawArgs === true)).toBe(true)

      const detail = await svc.api.open(bot.id)
      const toolItems = detail.transcript.items.filter(
        (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(toolItems).toHaveLength(4)

      const readItem = toolItems.find((t) => t.name === 'read')!
      expect(readItem).toMatchObject({
        name: 'read',
        rawToolName: 'read_file',
        summary: '/repo/src/main.ts:120-165',
        hasRawArgs: true,
        inputTruncated: true,
      })
      expect(readItem.input).toBeUndefined()
      expect(readItem.rawArgs).toBeUndefined()

      // On-demand getToolOutput returns full raw provider JSON with original PascalCase keys!
      const readDetail = await svc.api.getToolOutput(bot.id, Number(readItem.messageId))
      expect(readDetail).not.toBeNull()
      expect(readDetail?.hasRawArgs).toBe(true)
      expect(readDetail?.rawToolName).toBe('read_file')
      expect(JSON.parse(readDetail!.rawArgs!)).toEqual({
        Path: '/repo/src/main.ts',
        StartLine: 120,
        EndLine: 165,
      })

      const bashItem = toolItems.find((t) => t.name === 'bash')!
      expect(bashItem).toMatchObject({
        name: 'bash',
        rawToolName: 'run_command',
        summary: 'git status --short',
        hasRawArgs: true,
      })
      expect(bashItem.input).toBeUndefined()
      const bashDetail = await svc.api.getToolOutput(bot.id, Number(bashItem.messageId))
      expect(JSON.parse(bashDetail!.rawArgs!)).toEqual({
        CommandLine: 'git status --short',
        toolSummary: 'Check git status',
        WaitMsBeforeAsync: 5000,
      })

      const grepItem = toolItems.find((t) => t.name === 'grep')!
      expect(grepItem).toMatchObject({
        name: 'grep',
        rawToolName: 'grep_search',
        summary: 'toolSummary in /repo/apps',
      })

      // update_bot avatarImagePath MUST be redacted in summary, input, AND rawArgs!
      const updateItem = toolItems.find((t) => t.name === 'update_bot')!
      expect(updateItem.summary).not.toContain('private-avatar.png')
      expect(updateItem.input ?? '').not.toContain('private-avatar.png')
      const updateDetail = await svc.api.getToolOutput(bot.id, Number(updateItem.messageId))
      expect(updateDetail?.rawArgs).toContain('(uploaded image)')
      expect(updateDetail?.rawArgs).not.toContain('private-avatar.png')

      // Historical pre-rollout row stays untouched alongside new canonical rows!
      const verifyDb = openSqliteConnection(path.join(dir, 'bots.sqlite'))
      try {
        const rows = verifyDb
          .prepare('SELECT call_id, tool_name, category, source, mutating FROM bot_tool_call_metrics WHERE bot_id = ? ORDER BY created_at ASC')
          .all(bot.id) as Array<{ call_id: string; tool_name: string; category: string; source: string; mutating: number | null }>
        expect(rows.find((r) => r.call_id === 'hist-call-1')).toEqual({
          call_id: 'hist-call-1',
          tool_name: 'read_file',
          category: 'unknown',
          source: 'unknown',
          mutating: null,
        })
        expect(rows.find((r) => r.tool_name === 'read')).toMatchObject({ category: 'sandbox', source: 'builtin', mutating: 0 })
        expect(rows.find((r) => r.tool_name === 'bash')).toMatchObject({ category: 'sandbox', source: 'builtin', mutating: 1 })
        expect(rows.find((r) => r.tool_name === 'grep')).toMatchObject({ category: 'sandbox', source: 'builtin', mutating: 0 })
      } finally {
        verifyDb.close()
      }
    })

    it('normalizes legacy persisted Antigravity tool rows on read before compaction without rewriting SQLite, including truncated JSON fallback (FR-4, TR-3)', async () => {
      const dir = await makeTempDir('opengit-197-legacy-')
      const svc = createBotsApi({
        backend: createFakePiBackend().backend,
        dataDir: () => dir,
        toolCatalog: new BotToolRegistry(),
        emitEvent: () => undefined,
      })
      closeables.push(() => svc.shutdown())

      const bot = await svc.api.create({
        name: 'Legacy Transcript Bot',
        about: 'Has pre-197 raw Antigravity rows.',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      const dbPath = path.join(dir, 'bots.sqlite')
      const db = openBotsDb(dbPath)
      closeables.push(() => db.close())

      const longBody = 'A'.repeat(1_200)
      const legacyValidInputTruncatedSummary: AgentTranscriptItem = {
        kind: 'tool',
        id: 'legacy-1',
        name: 'write_file',
        // Summary truncated at 200 chars BEFORE "Path" even appears!
        summary: `{"Content":"${'A'.repeat(185)}`,
        // Full 1,200+ char input in SQLite is valid JSON, >600 chars so transport compaction would truncate it if not projected first!
        input: JSON.stringify({ Content: longBody, Path: '/Users/me/project/src/generated.ts' }, null, 2),
        status: 'done',
        output: 'Wrote file',
      }
      const legacyBothTruncatedWithPath: AgentTranscriptItem = {
        kind: 'tool',
        id: 'legacy-2',
        name: 'read_file',
        summary: '{"Path":"/Users/me/repo/src/cliBotBackend.ts","StartLine":120,"EndLine":150,"Note":"' + 'x'.repeat(130),
        input: '{\n  "Path": "/Users/me/repo/src/cliBotBackend.ts",\n  "StartLine": 120,\n  "EndLine": 150,\n  "Note": "' + 'x'.repeat(800),
        status: 'done',
        output: 'file lines',
      }
      const legacyTruncatedCommandLine: AgentTranscriptItem = {
        kind: 'tool',
        id: 'legacy-3',
        name: 'run_command',
        summary: '{"CommandLine":"cd /Users/me/repo && rg -n \\"normalizeAntigravity\\" apps/desktop/src/main/cliBotBackend.ts && echo ' + 'z'.repeat(100),
        input: '{\n  "CommandLine": "cd /Users/me/repo && rg -n \\"normalizeAntigravity\\" apps/desktop/src/main/cliBotBackend.ts && echo ' + 'z'.repeat(700),
        status: 'done',
        output: 'matches',
      }
      const legacyUnextractableTruncated: AgentTranscriptItem = {
        kind: 'tool',
        id: 'legacy-4',
        name: 'write_file',
        summary: '{"Content":"{\\"Path\\":\\"/spoofed.ts\\"} ' + 'B'.repeat(170),
        input: '{\n  "Content": "{\\"Path\\":\\"/spoofed.ts\\"} ' + 'B'.repeat(700),
        status: 'done',
        output: 'ok',
      }

      const rowId1 = db.insertMessage(bot.id, legacyValidInputTruncatedSummary, 1_000)
      const rowId2 = db.insertMessage(bot.id, legacyBothTruncatedWithPath, 2_000)
      const rowId3 = db.insertMessage(bot.id, legacyTruncatedCommandLine, 3_000)
      const rowId4 = db.insertMessage(bot.id, legacyUnextractableTruncated, 4_000)

      // Snapshot raw SQLite payloads before reading.
      const rawConn = openSqliteConnection(dbPath)
      const rawPayloadsBefore = rawConn
        .prepare('SELECT id, tool_name, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC')
        .all(bot.id) as Array<{ id: number; tool_name: string; payload: string }>

      // Open via bots API (hydrates and then runs compactTranscriptItemsForPayload).
      const opened = await svc.api.open(bot.id)
      const tools = opened.transcript.items.filter(
        (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(tools).toHaveLength(4)

      // 1. Pre-compaction hydration extracted Path from valid 1,200-char input even though 200-char summary & compacted 600-char input omitted Path!
      expect(tools[0]).toMatchObject({
        id: 'legacy-1',
        name: 'write',
        rawToolName: 'write_file',
        summary: '/Users/me/project/src/generated.ts',
        inputTruncated: true,
      })
      expect(tools[0].hasRawArgs).toBeUndefined()

      // 2. Truncated invalid JSON in both summary & input still extracts Path + line bounds safely.
      expect(tools[1]).toMatchObject({
        id: 'legacy-2',
        name: 'read',
        rawToolName: 'read_file',
        summary: '/Users/me/repo/src/cliBotBackend.ts:120-150',
      })
      expect(tools[1].hasRawArgs).toBeUndefined()

      // 3. Truncated CommandLine extracts readable command with escapes unescaped & single ellipsis.
      expect(tools[2]).toMatchObject({
        id: 'legacy-3',
        name: 'bash',
        rawToolName: 'run_command',
      })
      expect(tools[2].summary).toContain('cd /Users/me/repo && rg -n "normalizeAntigravity"')
      expect(tools[2].summary.startsWith('{')).toBe(false)
      expect(tools[2].summary.endsWith('…')).toBe(true)
      expect(tools[2].summary.endsWith('……')).toBe(false)

      // 4. Unextractable truncated JSON with spoofed inner "Path" does NOT spoof and renders safe fallback summary.
      expect(tools[3]).toMatchObject({
        id: 'legacy-4',
        name: 'write',
        rawToolName: 'write_file',
        summary: LEGACY_ANTIGRAVITY_TRUNCATED_SUMMARY,
      })
      expect(tools[3].summary).not.toContain('/spoofed.ts')

      // Verify getToolOutput keeps legacy hasRawArgs=false accurate and returns full stored legacy input.
      const legacyDetail1 = await svc.api.getToolOutput(bot.id, rowId1)
      expect(legacyDetail1?.hasRawArgs).toBe(false)
      expect(legacyDetail1?.rawArgs).toBeUndefined()
      expect(legacyDetail1?.input).toContain('/Users/me/project/src/generated.ts')

      // Verify ZERO SQLite rows were rewritten or backfilled!
      const rawPayloadsAfter = rawConn
        .prepare('SELECT id, tool_name, payload FROM bot_messages WHERE bot_id = ? ORDER BY id ASC')
        .all(bot.id) as Array<{ id: number; tool_name: string; payload: string }>
      expect(rawPayloadsAfter).toEqual(rawPayloadsBefore)
      expect(rawPayloadsAfter.map((r) => [r.id, r.tool_name])).toEqual([
        [rowId1, 'write_file'],
        [rowId2, 'read_file'],
        [rowId3, 'run_command'],
        [rowId4, 'write_file'],
      ])
      rawConn.close()

      // Verify direct extractor + display fallback handles already-compacted rows identically and is idempotent.
      expect(extractLegacyAntigravityArgsFromJson('read', '{"Path":"/a.ts","StartLine":5,"EndLine":9,"Rest":"cut')).toEqual({
        path: '/a.ts',
        startLine: 5,
        endLine: 9,
      })
      const projectedOnce = projectLegacyAntigravityToolItem(legacyBothTruncatedWithPath)
      expect(projectedOnce.name).toBe('read')
      expect(projectedOnce.summary).toBe('/Users/me/repo/src/cliBotBackend.ts:120-150')
      expect(projectLegacyAntigravityToolItem(projectedOnce)).toBe(projectedOnce)
      expect(LEGACY_TOOL_ARGS_UNAVAILABLE_NOTE).toContain('Raw tool arguments were not captured')

      // Pi-backed and canonical CLI-backed `grep` items whose search pattern starts with `{`
      // MUST pass through unchanged (both with and without `rawArgs`), while legacy `grep` rows
      // with `summary: ''` and PascalCase `input` still extract `pattern in path` (FR-2, FR-5).
      const piGrepBraceNoRawArgs: AgentTranscriptItem = {
        kind: 'tool',
        id: 'pi-grep-brace-1',
        name: 'grep',
        summary: '{foo in src',
        status: 'done',
        output: 'src/a.ts:1:{foo',
      }
      const piGrepJsonLikePatternWithRawArgs: AgentTranscriptItem = {
        kind: 'tool',
        id: 'pi-grep-brace-2',
        name: 'grep',
        summary: '{"type": in src',
        rawArgs: JSON.stringify({ pattern: '{"type":', path: 'src' }, null, 2),
        hasRawArgs: true,
        status: 'done',
        output: 'src/b.ts:4:{"type": "a"}',
      }
      const canonicalCliGrepStrippedTransport: AgentTranscriptItem = {
        kind: 'tool',
        id: 'cli-grep-brace-3',
        name: 'grep',
        summary: '{"Query":"literal" in src',
        hasRawArgs: true,
        inputTruncated: true,
        status: 'done',
        output: 'src/c.ts:2:{"Query":"literal"',
      }
      expect(projectLegacyAntigravityToolItem(piGrepBraceNoRawArgs)).toBe(piGrepBraceNoRawArgs)
      expect(projectLegacyAntigravityToolItem(piGrepJsonLikePatternWithRawArgs)).toBe(piGrepJsonLikePatternWithRawArgs)
      expect(projectLegacyAntigravityToolItem(canonicalCliGrepStrippedTransport)).toBe(canonicalCliGrepStrippedTransport)

      const legacyEmptySummaryGrep: AgentTranscriptItem = {
        kind: 'tool',
        id: 'legacy-grep-empty-1',
        name: 'grep',
        summary: '',
        input: JSON.stringify({ Query: 'normalizeAntigravity', SearchPath: '/repo/apps' }, null, 2),
        status: 'done',
        output: 'cliBotBackend.ts:390',
      }
      const projectedLegacyGrep = projectLegacyAntigravityToolItem(legacyEmptySummaryGrep)
      expect(projectedLegacyGrep).toMatchObject({
        id: 'legacy-grep-empty-1',
        name: 'grep',
        summary: 'normalizeAntigravity in /repo/apps',
      })
      expect(projectedLegacyGrep.rawToolName).toBeUndefined()

      // Verify the same `{`-prefixed grep preservation and empty-summary legacy grep extraction through SQLite hydration.
      db.insertMessage(bot.id, piGrepBraceNoRawArgs, 5_000)
      db.insertMessage(bot.id, piGrepJsonLikePatternWithRawArgs, 6_000)
      db.insertMessage(bot.id, legacyEmptySummaryGrep, 7_000)
      const reopened = await svc.api.open(bot.id)
      const reopenedTools = reopened.transcript.items.filter(
        (i): i is Extract<AgentTranscriptItem, { kind: 'tool' }> => i.kind === 'tool',
      )
      expect(reopenedTools.find((t) => t.id === 'pi-grep-brace-1')?.summary).toBe('{foo in src')
      expect(reopenedTools.find((t) => t.id === 'pi-grep-brace-2')?.summary).toBe('{"type": in src')
      expect(reopenedTools.find((t) => t.id === 'legacy-grep-empty-1')?.summary).toBe('normalizeAntigravity in /repo/apps')
    })

    it('closes CLI bot thinking blocks across multi-step tool turns without lingering spinners and preserves chronological SQLite order', async () => {
      const dir = await makeTempDir('opengit-cli-thinking-spinners-')
      const binDir = await makeTempDir('opengit-cli-thinking-spinners-bin-')
      const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
      const emittedEvents: AgentChatEvent[] = []
      const makeService = () =>
        createBotsApi({
          backend: createFakePiBackend().backend,
          dataDir: () => dir,
          toolCatalog: new BotToolRegistry(),
          antigravityCliBin: fakeCli.binPath,
          cliBotTimings: {
            readyAfterOutputMs: 120,
            activeSyncPollMs: 40,
            submitDelayMs: 25,
          },
          emitEvent: (channel, payload) => {
            if (channel === 'bots:event') {
              emittedEvents.push((payload as AppEvents['bots:event']).event)
            }
          },
        })

      const svc = makeService()
      closeables.push(() => svc.shutdown())

      try {
        const bot = await svc.api.create({
          name: 'Thinking Spinner Check Bot',
          about: 'Verifies multi-step CLI thinking blocks close cleanly.',
          backend: 'cli-agent',
          harnessId: 'antigravity',
        })

        await fakeCli.setScript({
          conversationId: 'agy-thinking-spinners-1',
          useHookRelay: true,
          turns: [
            {
              omitTranscriptToolIds: true,
              toolSteps: [
                {
                  // Step 1: transcript-before-hook with thinking + tool call
                  thinking: 'Step 1 thought: inspect first file.',
                  hookBeforeTranscript: false,
                  nativeCalls: [
                    {
                      name: 'read_file',
                      args: { Path: '/repo/one.ts' },
                      hookCallId: 'call_think_1',
                      output: 'ONE_OK',
                    },
                  ],
                },
                {
                  // Step 2: hook-before-transcript (PreToolUse precedes PLANNER_RESPONSE) with thinking + tool call
                  thinking: 'Step 2 thought: run grep check.',
                  hookBeforeTranscript: true,
                  nativeCalls: [
                    {
                      name: 'run_command',
                      args: { CommandLine: 'rg -n foo apps/' },
                      hookCallId: 'call_think_2',
                      output: 'GREP_OK',
                    },
                  ],
                },
                {
                  // Step 3: transcript-before-hook with thinking + intermediate text + tool call
                  thinking: 'Step 3 thought: read second file.',
                  content: 'Checking second file now.',
                  hookBeforeTranscript: false,
                  nativeCalls: [
                    {
                      name: 'read_file',
                      args: { Path: '/repo/two.ts' },
                      hookCallId: 'call_think_3',
                      output: 'TWO_OK',
                    },
                  ],
                },
              ],
              response: 'All three steps finished cleanly.',
            },
          ],
        })

        await svc.api.prompt(bot.id, 'Investigate multi-step issue.')

        await vi.waitFor(
          async () => {
            const d = await svc.api.open(bot.id)
            expect(d.bot.busy).toBe(false)
            expect(
              d.transcript.items.some(
                (i) => i.kind === 'assistant' && i.text.includes('All three steps finished cleanly.'),
              ),
            ).toBe(true)
          },
          { timeout: 10_000 },
        )

        // Every emitted thinking delta must be paired with thinking_end, and folding the live
        // event stream step by step must NEVER leave multiple active thinking spinners (in fact,
        // once each thinking+thinking_end pair completes, zero completed blocks remain active).
        const thinkingEvents = emittedEvents.filter((e) => e.type === 'thinking')
        const thinkingEndEvents = emittedEvents.filter((e) => e.type === 'thinking_end')
        expect(thinkingEvents).toHaveLength(3)
        expect(thinkingEndEvents).toHaveLength(3)

        let folded: AgentTranscript = { items: [], busy: false }
        let maxActiveThinkingSpinners = 0
        for (const ev of emittedEvents) {
          folded = applyAgentChatEvent(folded, ev)
          const activeCount = folded.items.filter(
            (i) => i.kind === 'assistant' && Boolean(i.thinkingActive),
          ).length
          if (activeCount > maxActiveThinkingSpinners) {
            maxActiveThinkingSpinners = activeCount
          }
          // Whenever any tool starts or finishes, zero assistant thinking blocks may remain active.
          if (ev.type === 'tool_start' || ev.type === 'tool_end' || ev.type === 'thinking_end' || ev.type === 'message_end') {
            expect(activeCount).toBe(0)
          }
        }
        // Only transiently active for the single instant between `thinking` and its immediate `thinking_end`.
        expect(maxActiveThinkingSpinners).toBeLessThanOrEqual(1)

        // Reload from SQLite and verify thinking blocks and intermediate text persisted in chronological
        // order (not appended after the final reply during `settled`).
        svc.shutdown()
        const svc2 = makeService()
        closeables.push(() => svc2.shutdown())
        const reloaded = await svc2.api.open(bot.id)
        const step1ThoughtIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'assistant' && i.thinking.includes('Step 1 thought'),
        )
        const step1ToolIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'tool' && i.summary.includes('/repo/one.ts'),
        )
        const step2ThoughtIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'assistant' && i.thinking.includes('Step 2 thought'),
        )
        const step3ThoughtIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'assistant' && i.thinking.includes('Step 3 thought') && i.text.includes('Checking second file now.'),
        )
        const step3ToolIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'tool' && i.summary.includes('/repo/two.ts'),
        )
        const finalReplyIdx = reloaded.transcript.items.findIndex(
          (i) => i.kind === 'assistant' && i.text.includes('All three steps finished cleanly.'),
        )

        expect(step1ThoughtIdx).toBeGreaterThan(0)
        expect(step1ThoughtIdx).toBeLessThan(step1ToolIdx)
        expect(step2ThoughtIdx).toBeGreaterThan(step1ToolIdx)
        expect(step3ThoughtIdx).toBeGreaterThan(step2ThoughtIdx)
        expect(step3ThoughtIdx).toBeLessThan(step3ToolIdx)
        expect(finalReplyIdx).toBeGreaterThan(step3ToolIdx)
      } finally {
        svc.shutdown()
      }
    })

    it('enforces CLI MCP bridge parity for channel-scoped sub-bot handles, sub-bot -> external top-level peer message_bot, and top-level -> foreign sub-bot respond_to_message reply-back (#216)', async () => {
      // Part 1: CLI-backed sub-bot (Team A Principal Developer) discovers external top-level peers,
      // receives routing hints for channel/status, and sends message_bot('@principal-developer')
      // to a same-named external top-level Pi peer (non-self-first!) who replies via respond_to_message.
      {
        const dir = await makeTempDir('opengit-216-cli-sub-')
        const binDir = await makeTempDir('opengit-216-cli-sub-bin-')
        const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
        let teamBOwnerId = ''
        let peerReplied = false

        const piBackend = createFakePiBackend({
          onPrompt: async (botId, message, emit, tools) => {
            if (botId === teamBOwnerId && message.includes('CLI_SUB_TO_EXTERNAL_PEER_216')) {
              const replyRes = (await tools.execute('respond_to_message', {
                text: 'PI_PEER_REPLY_BACK_216',
              })) as { isError?: boolean }
              expect(replyRes.isError).toBeFalsy()
              peerReplied = true
            }
            emit({ type: 'text', delta: 'Pi peer handled turn.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          },
        })

        const svc = createBotsApi({
          backend: piBackend.backend,
          dataDir: () => dir,
          toolCatalog: new BotToolRegistry(),
          antigravityCliBin: fakeCli.binPath,
          cliBotTimings: { readyAfterOutputMs: 120, activeSyncPollMs: 30, submitDelayMs: 25 },
          emitEvent: () => undefined,
        })
        closeables.push(() => svc.shutdown())

        const teamAOwner = await svc.api.create({ name: 'Team A Lead', about: 'Owner A.' })
        const teamAPd = await svc.api.create({
          name: 'Principal Developer',
          about: 'CLI sub-bot PD.',
          parentBotId: teamAOwner.id,
          backend: 'cli-agent',
          harnessId: 'antigravity',
        })
        const teamBOwner = await svc.api.create({ name: 'Principal Developer', about: 'Pi top-level PD.' })
        const teamBSub = await svc.api.create({
          name: 'Team B Secret Sub',
          about: 'Hidden sub-bot.',
          parentBotId: teamBOwner.id,
        })
        teamBOwnerId = teamBOwner.id

        await fakeCli.setScript({
          conversationId: 'agy-216-cli-sub',
          turns: [
            {
              mcpCalls: [
                { name: 'list_bots', args: { scope: 'peers' } },
                { name: 'get_bot', args: { botId: teamBSub.id } },
                { name: 'bot_status', args: { botId: `@${teamBOwner.id}` } },
                { name: 'post_team_message', args: { text: `Ping @${teamBOwner.id} in team` } },
                { name: 'message_bot', args: { botId: '@principal-developer', text: 'CLI_SUB_TO_EXTERNAL_PEER_216' } },
              ],
              response: 'CLI sub-bot finished checks and messaged external peer.',
            },
            {
              response: 'CLI sub-bot received reply and settled silently.',
            },
          ],
        })

        await svc.api.prompt(teamAPd.id, 'START_CLI_216')

        await vi.waitFor(
          async () => {
            expect(peerReplied).toBe(true)
            const subDetail = await svc.api.open(teamAPd.id)
            expect(subDetail.bot.busy).toBe(false)
            expect(
              subDetail.transcript.items.some(
                (i) => i.kind === 'assistant' && i.text.includes('CLI sub-bot received reply and settled silently.'),
              ),
            ).toBe(true)
          },
          { timeout: 15_000 },
        )

        const subDetailFinal = await svc.api.open(teamAPd.id)
        const subToolsByName = new Map<string, { status: string; text: string }>()
        for (const item of subDetailFinal.transcript.items) {
          if (item.kind === 'tool') {
            subToolsByName.set(item.name, { status: item.status, text: item.output ?? '' })
          }
        }
        expect(subToolsByName.get('list_bots')?.status).toBe('done')
        expect(subToolsByName.get('list_bots')?.text).toContain('top-level, team leader')
        expect(subToolsByName.get('list_bots')?.text).toContain('top-level, peer')
        expect(subToolsByName.get('get_bot')?.status).toBe('error')
        expect(subToolsByName.get('get_bot')?.text).toMatch(/not found or is not visible/i)
        expect(subToolsByName.get('get_bot')?.text).not.toContain('Team B Secret Sub')
        expect(subToolsByName.get('bot_status')?.status).toBe('error')
        expect(subToolsByName.get('bot_status')?.text).toContain('get_bot')
        expect(subToolsByName.get('post_team_message')?.status).toBe('error')
        expect(subToolsByName.get('post_team_message')?.text).toContain('message_bot')
        expect(
          subDetailFinal.transcript.items.some(
            (i) => i.kind === 'outgoing_bot_message' && i.targetBotId === teamBOwner.id && i.targetRole === 'peer',
          ),
        ).toBe(true)
      }

      // Part 2: CLI-backed external top-level peer receives a direct request from a foreign Pi sub-bot,
      // fails unsolicited get_bot / message_bot to that foreign sub-bot with generic not_found,
      // and succeeds replying back via MCP respond_to_message!
      {
        const dir = await makeTempDir('opengit-216-cli-peer-')
        const binDir = await makeTempDir('opengit-216-cli-peer-bin-')
        const fakeCli = await createFakeInteractiveAntigravityBin(binDir)
        let teamAPdId = ''
        let subReceivedCliReply = false

        const piBackend = createFakePiBackend({
          onPrompt: async (botId, message, emit, tools) => {
            if (botId === teamAPdId && message.includes('SEND_TO_CLI_PEER')) {
              const res = (await tools.execute('message_bot', {
                botId: '@principal-developer',
                text: 'PI_SUB_REQUEST_TO_CLI_PEER_216',
              })) as { isError?: boolean }
              expect(res.isError).toBeFalsy()
            } else if (botId === teamAPdId && message.includes('CLI_PEER_REPLY_BACK_216')) {
              subReceivedCliReply = true
            }
            emit({ type: 'text', delta: 'Pi sub handled turn.' })
            emit({ type: 'message_end' })
            emit({ type: 'settled', aborted: false })
          },
        })

        const svc = createBotsApi({
          backend: piBackend.backend,
          dataDir: () => dir,
          toolCatalog: new BotToolRegistry(),
          antigravityCliBin: fakeCli.binPath,
          cliBotTimings: { readyAfterOutputMs: 120, activeSyncPollMs: 30, submitDelayMs: 25 },
          emitEvent: () => undefined,
        })
        closeables.push(() => svc.shutdown())

        const teamAOwner = await svc.api.create({ name: 'Team A Lead', about: 'Owner A.' })
        const teamAPd = await svc.api.create({
          name: 'Principal Developer',
          about: 'Pi sub-bot PD.',
          parentBotId: teamAOwner.id,
        })
        const teamBOwner = await svc.api.create({
          name: 'Principal Developer',
          about: 'CLI top-level PD.',
          backend: 'cli-agent',
          harnessId: 'antigravity',
        })
        teamAPdId = teamAPd.id

        await fakeCli.setScript({
          conversationId: 'agy-216-cli-peer',
          turns: [
            {
              mcpCalls: [
                { name: 'get_bot', args: { botId: teamAPd.id } },
                { name: 'message_bot', args: { botId: teamAPd.id, text: 'Unsolicited DM from CLI peer' } },
                { name: 'respond_to_message', args: { text: 'CLI_PEER_REPLY_BACK_216' } },
              ],
              response: 'CLI peer replied via respond_to_message.',
            },
          ],
        })

        await svc.api.prompt(teamAPd.id, 'SEND_TO_CLI_PEER')

        await vi.waitFor(
          async () => {
            expect(subReceivedCliReply).toBe(true)
            const peerDetail = await svc.api.open(teamBOwner.id)
            expect(peerDetail.bot.busy).toBe(false)
          },
          { timeout: 15_000 },
        )

        const peerDetailFinal = await svc.api.open(teamBOwner.id)
        const peerToolsByName = new Map<string, { status: string; text: string }>()
        for (const item of peerDetailFinal.transcript.items) {
          if (item.kind === 'tool') {
            peerToolsByName.set(item.name, { status: item.status, text: item.output ?? '' })
          }
        }
        expect(peerToolsByName.get('get_bot')?.status).toBe('error')
        expect(peerToolsByName.get('get_bot')?.text).toMatch(/not found or is not visible/i)
        expect(peerToolsByName.get('message_bot')?.status).toBe('error')
        expect(peerToolsByName.get('message_bot')?.text).toMatch(/not found or is not visible/i)
        expect(
          peerDetailFinal.transcript.items.some(
            (i) => i.kind === 'outgoing_bot_message' && i.targetBotId === teamAPd.id && i.targetRole === 'peer',
          ),
        ).toBe(true)
      }
    })

    it('wraps direct user prompts sent to CLI-backed bots with active userContext.name while keeping transcript clean (#232)', async () => {
      const dir = await makeTempDir('opengit-232-cli-user-attr-')
      const binDir = await makeTempDir('opengit-232-cli-user-attr-bin-')
      const fakeCli = await createFakeAntigravityBin(binDir)
      const piBackend = createFakePiBackend()

      const svc = createBotsApi({
        backend: piBackend.backend,
        dataDir: () => dir,
        initialUserContext: { name: 'Dan Young', timezone: 'UTC', aboutMe: '' },
        antigravityCliBin: fakeCli.binPath,
        emitEvent: () => undefined,
      })
      closeables.push(() => {
        svc.shutdown()
      })

      await fakeCli.setScript({
        conversationId: 'agy-232-attr',
        turns: [
          { response: 'Hello Dan!' },
          { response: 'Hello again!' },
        ],
      })

      const cliBot = await svc.api.create({
        name: 'CLI Attr Bot',
        about: '',
        backend: 'cli-agent',
        harnessId: 'antigravity',
      })

      await svc.api.prompt(cliBot.id, 'First CLI user prompt')
      await vi.waitFor(
        async () => {
          expect((await fakeCli.readInvocations()).length).toBeGreaterThanOrEqual(1)
          expect((await svc.api.open(cliBot.id)).transcript.busy).toBe(false)
        },
        { timeout: 10_000 },
      )

      await svc.syncUserContext({ name: '', timezone: 'UTC', aboutMe: '' })
      await svc.api.prompt(cliBot.id, 'Second CLI user prompt')
      await vi.waitFor(
        async () => {
          expect((await fakeCli.readInvocations()).length).toBeGreaterThanOrEqual(2)
          expect((await svc.api.open(cliBot.id)).transcript.busy).toBe(false)
        },
        { timeout: 10_000 },
      )

      const invs = await fakeCli.readInvocations()
      expect(invs[0].prompt).toBe('[Message from user "Dan Young":]\n\nFirst CLI user prompt')
      expect(invs[1].prompt).toBe('[Message from the user:]\n\nSecond CLI user prompt')

      const detail = await svc.api.open(cliBot.id)
      const userTexts = detail.transcript.items.filter((i) => i.kind === 'user').map((i) => i.text)
      expect(userTexts).toEqual(['First CLI user prompt', 'Second CLI user prompt'])
    })
  })
})
