import { existsSync, promises as fs, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import {
  agentCommand,
  agentResumeCommand,
  buildAntigravityBotTurnArgs,
  findAgentById,
  redactCliBotLaunchCommand,
} from '../src/shared/agents'
import {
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
import { createAntigravityCliBotAdapter, normalizeAntigravityToolCall } from '../src/main/cliBotBackend'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { ToolCatalog } from '../src/main/toolCatalog'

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
 * Create a deterministic executable Node stand-in for `agy` that:
 * - logs every invocation (argv, cwd, prompt, plugin presence) to a JSONL log file
 * - reads scripted behavior from a JSON file so each turn can call the real local MCP bridge,
 *   delay, omit conversation_id, fail, or emit stream-json NDJSON events.
 */
async function createFakeAntigravityBin(dir: string): Promise<{
  binPath: string
  logPath: string
  scriptPath: string
  setScript: (script: Record<string, unknown>) => Promise<void>
  readInvocations: () => Promise<FakeCliInvocation[]>
}> {
  const binPath = path.join(dir, 'fake-agy.mjs')
  const logPath = path.join(dir, 'fake-agy-invocations.jsonl')
  const scriptPath = path.join(dir, 'fake-agy-script.json')

  const code = `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

const logPath = ${JSON.stringify(logPath)}
const scriptPath = ${JSON.stringify(scriptPath)}
const argv = process.argv.slice(2)
const cwd = process.cwd()

function flagValue(flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null
}

const prompt = flagValue('--print') ?? ''
const conversationArg = flagValue('--conversation')
const modelArg = flagValue('--model')
const effortArg = flagValue('--effort')

const pluginMcpPath = path.join(cwd, '.agents', 'plugins', 'opengit-bot', 'mcp_config.json')
let mcpUrl = null
let mcpToken = null
const hasPlugin = fs.existsSync(pluginMcpPath)
if (hasPlugin) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginMcpPath, 'utf8'))
    const server = parsed?.mcpServers?.tools
    mcpUrl = server?.url ?? server?.serverUrl ?? null
    const auth = server?.headers?.Authorization ?? ''
    mcpToken = auth.startsWith('Bearer ') ? auth.slice(7) : null
  } catch {}
}

const invRecord = {
  argv,
  cwd,
  prompt,
  conversationArg,
  modelArg,
  effortArg,
  hasPlugin,
  mcpUrl,
  envHookPresent: 'OPENGIT_AGENT_HOOK' in process.env || 'OPENGIT_AGENT_NOTE' in process.env,
  agentsMdExists: fs.existsSync(path.join(cwd, 'AGENTS.md')),
}
fs.appendFileSync(logPath, JSON.stringify(invRecord) + '\\n')

let script = {}
if (fs.existsSync(scriptPath)) {
  try {
    script = JSON.parse(fs.readFileSync(scriptPath, 'utf8'))
  } catch {}
}

const turnIndex = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length - 1
const turns = Array.isArray(script.turns) ? script.turns : []
const turn = turns[turnIndex] ?? script.defaultTurn ?? {}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

async function callMcp(toolName, args) {
  if (!mcpUrl || !mcpToken) {
    throw new Error('Missing MCP config in bot home')
  }
  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + mcpToken,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  if (!initRes.ok) throw new Error('MCP initialize failed: ' + initRes.status)
  const callRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + mcpToken,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  })
  const payload = await callRes.json()
  return payload
}

async function main() {
  const convId =
    turn.omitConversationId === true
      ? null
      : (turn.conversationId ?? conversationArg ?? script.conversationId ?? 'agy-conv-default-1')

  if (convId) {
    emit({ event: 'init', conversation_id: convId })
  }

  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    await new Promise((r) => setTimeout(r, turn.delayMs))
  }

  if (turn.failExitCode) {
    process.stderr.write(turn.stderr ?? 'Simulated CLI crash\\n')
    process.exit(turn.failExitCode)
  }

  let stepIdx = 1
  if (Array.isArray(turn.mcpCalls)) {
    for (const call of turn.mcpCalls) {
      let resolvedArgs = call.args ?? {}
      if (call.extractMessageIdFromPrompt) {
        const match = prompt.match(/messageId:\\s*["']?([^"'\\s\\n,)]+)/i) || prompt.match(/message_id[:=]\\s*["']?([^"'\\s\\n,)]+)/i)
        if (match) {
          resolvedArgs = { ...resolvedArgs, messageId: match[1] }
        }
      }
      const params = {
        ServerName: 'opengit-bot_tools',
        ToolName: call.name,
        Arguments: resolvedArgs,
      }
      emit({
        event: 'step_update',
        step_update: {
          step_index: stepIdx,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          parameters: params,
        },
      })
      const mcpResp = await callMcp(call.name, resolvedArgs)
      const contentText = mcpResp?.result?.content?.[0]?.text ?? JSON.stringify(mcpResp)
      const isErr = Boolean(mcpResp?.result?.isError || mcpResp?.error)
      emit({
        event: 'step_update',
        step_update: {
          step_index: stepIdx,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          parameters: params,
          output: 'Created At: 2026-12-28T00:00:00Z\\nCompleted At: 2026-12-28T00:00:01Z\\n' + contentText,
          is_error: isErr,
        },
      })
      stepIdx += 1
    }
  }

  if (turn.thinking) {
    emit({
      event: 'step_update',
      step_update: {
        step_index: stepIdx,
        state: 'ACTIVE',
        step_type: 'agent_response',
        thinking_delta: turn.thinking,
      },
    })
  }

  const responseText =
    typeof turn.response === 'string'
      ? turn.response
      : 'Fake Antigravity response to: ' + prompt.slice(0, 60)

  if (turn.streamChunks !== false) {
    emit({
      event: 'step_update',
      step_update: {
        step_index: stepIdx,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: responseText,
      },
    })
  }

  emit({
    event: 'result',
    result: {
      ...(convId ? { conversation_id: convId } : {}),
      status: turn.resultStatus ?? 'SUCCESS',
      response: responseText,
      ...(turn.resultError ? { error: turn.resultError } : {}),
    },
  })
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\\n')
  process.exit(1)
})
`
  await fs.writeFile(binPath, code, { mode: 0o755 })
  await fs.writeFile(scriptPath, JSON.stringify({}), 'utf8')

  return {
    binPath,
    logPath,
    scriptPath,
    async setScript(script) {
      await fs.writeFile(scriptPath, JSON.stringify(script), 'utf8')
    },
    async readInvocations() {
      if (!existsSync(logPath)) return []
      const raw = await fs.readFile(logPath, 'utf8')
      return raw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCliInvocation)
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
      expect(BOTS_SCHEMA_VERSION).toBe(26)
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
      expect(JSON.parse(freshArgs[freshArgs.indexOf('--settings') + 1])).toEqual({
        trustedWorkspaces: ['/tmp/bots/bot-1'],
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
      expect(resumeArgs.slice(-2)).toEqual(['--print', 'Follow-up question'])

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

    it('renders CLI-backed AGENTS.md with backend metadata, rules/skills, and no Pi chat-history.jsonl instructions', () => {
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

      // Pi-only controls and Pi reasoningEffort update are rejected on CLI-backed bots (FR-2, FR-6).
      await expect(run1.svc.api.update(cliBot.id, { reasoningEffort: 'high' })).rejects.toThrow(/cli-backed bots/i)
      await expect(run1.svc.api.compact(cliBot.id)).rejects.toThrow(/cli-backed bots/i)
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

      await vi.waitFor(async () => {
        const detail = await run1.svc.api.open(cliBot.id)
        expect(detail.bot.busy).toBe(false)
        expect(detail.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('UI glitch at 0:04'))).toBe(
          true,
        )
      })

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

      // Wait for both turns to complete in FIFO order.
      await vi.waitFor(async () => {
        const d = await svc.api.open(bot.id)
        expect(d.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Turn 2 drained cleanly'))).toBe(
          true,
        )
      })
      const invs = await fakeCli.readInvocations()
      expect(invs).toHaveLength(2)
      expect(invs[0].prompt).toContain('First prompt')
      expect(invs[1].prompt).toContain('Queued second prompt')
      expect(invs[1].conversationArg).toBe('agy-conv-queue-1')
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

      const pi = createFakePiBackend({
        async onPrompt(_botId, message, emit, tools) {
          parentTurnCount += 1
          if (parentTurnCount === 1) {
            // Create Antigravity CLI-backed sub-bot via create_bot tool.
            const created = (await tools.execute('create_bot', {
              name: 'Video Sub-Bot',
              about: 'Native video analysis sub-bot.',
              backend: 'cli-agent',
              harnessId: 'antigravity',
              model: 'gemini-2.5-pro',
              reasoningEffort: 'medium',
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
      // Second turn was the bounded obligation reminder on the SAME conversation!
      expect(invs[1].conversationArg).toBe('agy-subbot-conv-77')
      expect(invs[1].prompt).toMatch(/respond_to_message/i)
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
      const symlinkPi = createFakePiBackend({
        async onPrompt(_botId, _msg, emit, tools) {
          const created = (await tools.execute('create_bot', {
            name: 'Symlink Target CLI Bot',
            about: 'Tests symlink staging.',
            backend: 'cli-agent',
            harnessId: 'antigravity',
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
})
