import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentChatEvent, AgentModelInfo } from '../src/shared/agentChat'
import { defaultBotSettings } from '../src/shared/bots'
import { DEFAULT_SETTINGS, effectivePiShellTool } from '../src/shared/settings'
import type { AiSettings, AppEvents } from '../src/shared/types'
import { activityLog, clearActivity, recordActivity } from '../src/main/activity'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { registerOpenGitBotTools, type CreateOpenGitBotToolsOptions } from '../src/main/botOpenGitTools'
import { BOTS_SCHEMA_VERSION, openBotsDb } from '../src/main/botsDb'
import {
  BOT_TOOL_CATEGORIES,
  BotToolRegistry,
  defaultApprovalForCategory,
  type BotProfileIdentity,
  type BotTool,
  type BotToolContext,
} from '../src/main/botToolRegistry'
import { createBotMcpBridgeServer } from '../src/main/botMcpBridge'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { createPiBackend } from '../src/main/piBackend'

const require = createRequire(import.meta.url)

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bot-tools-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearActivity('bot')
  clearActivity('application')
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
}

type FakeToolStep =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

interface RecordedOpenAiRequest {
  messages: Array<{ role: string; content: string; toolCallId?: string }>
  tools: Array<{ name: string; parameters?: Record<string, unknown> }>
}

function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

/** OpenAI-compatible SSE server supporting tool calls for real `createPiBackend` unit tests. */
async function startFakeToolOpenAiServer(reply: (req: RecordedOpenAiRequest) => FakeToolStep) {
  const requests: RecordedOpenAiRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        tools?: Array<{ function?: { name?: string; parameters?: Record<string, unknown> }; name?: string }>
      }
      const record: RecordedOpenAiRequest = {
        messages: (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          content: flattenContent(m.content),
          ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        })),
        tools: (body.tools ?? [])
          .map((t) => ({
            name: t.function?.name ?? t.name ?? '',
            parameters: t.function?.parameters,
          }))
          .filter((t) => Boolean(t.name)),
      }
      requests.push(record)
      const step = reply(record)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (step.type === 'tool_call') {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-tool',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: step.id,
                      type: 'function',
                      function: { name: step.name, arguments: JSON.stringify(step.args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-tool',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
        )
      } else {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-text',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: { role: 'assistant', content: step.text }, finish_reason: null }],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-text',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { url: `http://127.0.0.1:${port}/v1`, requests }
}

function makeAiSettings(baseUrl: string): AiSettings {
  return {
    ...DEFAULT_SETTINGS.ai,
    providers: [
      {
        id: 'standin',
        name: 'Stand-in',
        kind: 'custom',
        enabled: true,
        api: 'openai-completions',
        baseUrl,
        apiKey: 'test-key',
        models: [{ id: 'stand-in', name: 'stand-in', images: false }],
      },
    ],
    defaultModel: { provider: 'standin', id: 'stand-in' },
    chatModel: null,
  }
}

function createFakeBackend(
  onPrompt: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void,
) {
  const createdSessions: CreateChatSessionOptions[] = []
  const backend: AiBackend = {
    async listCatalogProviders() {
      return []
    },
    async listAvailableModels() {
      return [TEST_MODEL]
    },
    async listChatModels() {
      return [TEST_MODEL]
    },
    async resolveModel() {
      return TEST_MODEL
    },
    async complete() {
      throw new Error('not implemented')
    },
    async runReadOnlyTask() {
      throw new Error('not implemented')
    },
    async syncSettings() {},
    async createChatSession(sessionOptions) {
      createdSessions.push(sessionOptions)
      let streaming = false
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return TEST_MODEL
        },
        get reasoningEffort() {
          return 'medium' as const
        },
        get isStreaming() {
          return streaming
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        async prompt(message) {
          streaming = true
          try {
            await onPrompt(message, emit, sessionOptions)
          } finally {
            streaming = false
          }
        },
        async steer() {},
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async setModel() {
          return TEST_MODEL
        },
        async syncModel() {},
        setReadOnly() {},
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }
  return { backend, createdSessions }
}

describe('BotToolRegistry registration, metadata, and policy evaluation', () => {
  it('validates registrations, tracks categories and defaults, and builds a session tool set', async () => {
    const homeDir = await makeTempDir('opengit-bot-reg-home-')
    const db = openBotsDb(path.join(homeDir, 'bots.sqlite'))
    closeables.push(() => db.close())

    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()
    registerRetrievalBotTools(registry, { getDb: () => db })

    const readRepoTool: BotTool = {
      name: 'git_status',
      label: 'Git status',
      description: 'Inspect repository status',
      parameters: { type: 'object', properties: { repoPath: { type: 'string' } }, required: ['repoPath'] },
      category: 'opengit-read',
      async handler() {
        return { text: 'clean' }
      },
    }
    const createIssueTool: BotTool = {
      name: 'create_issue',
      label: 'Create issue',
      description: 'Create a GitHub issue',
      parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      category: 'opengit-action',
      summarize: (args) => String((args as { title?: unknown })?.title ?? ''),
      async handler() {
        return { text: 'Created #12', repoPath: '/repos/demo', activityDetail: 'Issue #12' }
      },
    }
    const messageBotTool: BotTool = {
      name: 'message_bot',
      description: 'Send a message to another bot',
      parameters: { type: 'object', properties: { botId: { type: 'string' }, text: { type: 'string' } } },
      category: 'communication',
      async handler() {
        return { text: 'Delivered' }
      },
    }
    const createSubBotTool: BotTool = {
      name: 'create_bot',
      description: 'Create a sub-bot',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
      category: 'agent-management',
      async handler() {
        return { text: 'Created child bot' }
      },
    }
    const statusSubBotTool: BotTool = {
      name: 'bot_status',
      description: 'Inspect child bot state',
      parameters: { type: 'object', properties: { botId: { type: 'string' } } },
      category: 'agent-management',
      approval: 'none',
      readOnlySafe: true,
      mutating: false,
      async handler() {
        return { text: 'idle' }
      },
    }

    registry.registerAll([readRepoTool, createIssueTool, messageBotTool, createSubBotTool, statusSubBotTool])

    // Every declared category is covered and category defaults match the specification.
    expect(BOT_TOOL_CATEGORIES).toEqual([
      'sandbox',
      'retrieval',
      'communication',
      'routines',
      'jobs',
      'opengit-read',
      'opengit-action',
      'agent-management',
      'cli-agents',
      'mcp',
      'admin',
    ])
    expect(defaultApprovalForCategory('sandbox')).toBe('none')
    expect(defaultApprovalForCategory('retrieval')).toBe('none')
    expect(defaultApprovalForCategory('communication')).toBe('none')
    expect(defaultApprovalForCategory('routines')).toBe('none')
    expect(defaultApprovalForCategory('jobs')).toBe('none')
    expect(defaultApprovalForCategory('opengit-read')).toBe('none')
    expect(defaultApprovalForCategory('opengit-action')).toBe('none')
    expect(defaultApprovalForCategory('agent-management')).toBe('none')
    expect(defaultApprovalForCategory('cli-agents')).toBe('none')
    expect(defaultApprovalForCategory('mcp')).toBe('none')

    expect(registry.names({ category: 'retrieval' })).toEqual([
      'bot_search_history',
      'bot_read_message',
      'list_pinned_messages',
      'pin_message',
      'unpin_message',
      'add_rule',
      'list_rules',
      'update_rule',
      'remove_rule',
      'list_skills',
      'get_skill',
      'add_skill',
      'remove_skill',
      'amend_skill',
      'remove_skill_amendment',
      'list_skill_amendments',
      'save_memory',
      'list_memories',
      'get_memory',
      'remove_memory',
      'list_memory_tags',
      'manage_memory_tags',
    ])
    expect(registry.get('add_rule')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })
    expect(registry.get('list_rules')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })
    expect(registry.get('update_rule')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('remove_rule')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('list_skills')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })
    expect(registry.get('get_skill')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })
    expect(registry.get('add_skill')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('remove_skill')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('amend_skill')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('remove_skill_amendment')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('list_skill_amendments')).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })
    expect(registry.get('create_issue')).toMatchObject({
      category: 'opengit-action',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.get('bot_status')).toMatchObject({
      category: 'agent-management',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })

    // Validation catches duplicate names and invalid declarations.
    expect(() => registry.register(createIssueTool)).toThrow(/already registered/)
    expect(() =>
      registry.register({ ...readRepoTool, name: '   ' }),
    ).toThrow(/non-empty/)
    expect(() =>
      registry.register({ ...readRepoTool, name: 'bad_cat', category: 'invalid' as never }),
    ).toThrow(/Invalid bot tool category/)
    expect(() =>
      registry.register({ ...readRepoTool, name: 'bad_pol', approval: 'never' as never }),
    ).toThrow(/Invalid bot tool approval policy/)

    // `replace: true` updates an existing registration cleanly.
    registry.register({ ...readRepoTool, description: 'Updated description' }, { replace: true })
    const updatedRead = registry.get('git_status')
    expect(updatedRead?.kind).toBe('custom')
    if (updatedRead?.kind === 'custom') {
      expect(updatedRead.tool.description).toBe('Updated description')
    }

    // buildSessionToolSet emits activeTools, readOnlyTools, customTools, and custom summaries.
    const defaultShell = effectivePiShellTool(undefined)
    const inactiveShell = defaultShell === 'powershell' ? 'bash' : 'powershell'
    const toolSet = registry.buildSessionToolSet({ botId: 'bot-1', botName: 'Helper', homeDir })
    expect(toolSet.activeTools).toEqual(
      expect.arrayContaining([
        'read',
        defaultShell,
        'edit',
        'write',
        'bot_search_history',
        'bot_read_message',
        'add_rule',
        'list_rules',
        'update_rule',
        'remove_rule',
        'list_skills',
        'get_skill',
        'add_skill',
        'remove_skill',
        'git_status',
        'create_issue',
        'message_bot',
        'create_bot',
        'bot_status',
      ]),
    )
    expect(toolSet.activeTools).not.toContain(inactiveShell)
    expect(toolSet.readOnlyTools).toEqual(
      expect.arrayContaining([
        'read',
        'grep',
        'find',
        'ls',
        'bot_search_history',
        'bot_read_message',
        'add_rule',
        'list_rules',
        'list_skills',
        'get_skill',
        'git_status',
        'message_bot',
        'bot_status',
      ]),
    )
    expect(toolSet.readOnlyTools).not.toContain('update_rule')
    expect(toolSet.readOnlyTools).not.toContain('remove_rule')
    expect(toolSet.readOnlyTools).not.toContain('add_skill')
    expect(toolSet.readOnlyTools).not.toContain('remove_skill')
    expect(toolSet.readOnlyTools).not.toContain('amend_skill')
    expect(toolSet.readOnlyTools).not.toContain('remove_skill_amendment')
    expect(toolSet.readOnlyTools).toContain('list_skill_amendments')
    expect(toolSet.readOnlyTools).not.toContain('bash')
    expect(toolSet.readOnlyTools).not.toContain('powershell')
    expect(toolSet.readOnlyTools).not.toContain('write')
    expect(toolSet.readOnlyTools).not.toContain('create_issue')
    expect(toolSet.readOnlyTools).not.toContain('create_bot')
    expect(toolSet.summarizeTool?.('create_issue', { title: 'Fix crash' })).toBe('Fix crash')

    expect(registry.unregister('bot_status')).toBe(true)
    expect(registry.has('bot_status')).toBe(false)
  })

  it('evaluates permission policies across all categories, approval modes, access modes, and communication limits', async () => {
    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()
    registry.registerAll([
      {
        name: 'bot_search_history',
        description: 'Search',
        parameters: { type: 'object' },
        category: 'retrieval',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'message_bot',
        description: 'Message',
        parameters: { type: 'object' },
        category: 'communication',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'git_status',
        description: 'Status',
        parameters: { type: 'object' },
        category: 'opengit-read',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'create_issue',
        description: 'Create issue',
        parameters: { type: 'object' },
        category: 'opengit-action',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'create_bot',
        description: 'Create bot',
        parameters: { type: 'object' },
        category: 'agent-management',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'confirm_required',
        description: 'Explicitly requires approval unless granted always',
        parameters: { type: 'object' },
        category: 'opengit-action',
        approval: 'required',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'force_push',
        description: 'Always confirm every single time',
        parameters: { type: 'object' },
        category: 'opengit-action',
        approval: 'once',
        handler: async () => ({ text: 'ok' }),
      },
      {
        name: 'preapproved_action',
        description: 'Explicitly always approved',
        parameters: { type: 'object' },
        category: 'opengit-action',
        approval: 'always',
        handler: async () => ({ text: 'ok' }),
      },
    ])

    const base = { botId: 'bot-a' }

    // Unregistered tools are blocked by default.
    expect(registry.evaluatePolicy('unknown_tool', {}, base)).toMatchObject({
      decision: 'block',
    })

    // Sandbox read-only and mutating tools are allowed without prompting (full access), including for out-of-home paths.
    expect(registry.evaluatePolicy('read', { path: 'notes.md' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
    })
    expect(registry.evaluatePolicy('read', { path: '../outside/notes.md' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
    })
    expect(registry.evaluatePolicy('read', { path: '/tmp/outside.txt' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
    })
    expect(registry.evaluatePolicy('write', { path: 'notes.md' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
      mutating: true,
    })
    expect(registry.evaluatePolicy('write', { path: '../outside/notes.md' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
      mutating: true,
    })
    expect(registry.evaluatePolicy('bash', { command: 'cat /tmp/outside.txt' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
      mutating: true,
    })

    // Retrieval and opengit-read tools are allowed without prompting.
    expect(registry.evaluatePolicy('bot_search_history', {}, base)).toMatchObject({
      decision: 'allow',
      category: 'retrieval',
    })
    expect(registry.evaluatePolicy('git_status', {}, base)).toMatchObject({
      decision: 'allow',
      category: 'opengit-read',
    })

    // Communication tools are allowed within depth/budget limits and blocked when limits are exceeded.
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 2, maxDepth: 5, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication' })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 5, maxDepth: 5, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'block', category: 'communication', reason: expect.stringMatching(/depth limit \(5\)/i) })
    // Custom higher maxDepth allows depth < maxDepth and blocks at depth >= maxDepth naming maxDepth.
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 7, maxDepth: 8, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication' })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 8, maxDepth: 8, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'block', category: 'communication', reason: expect.stringMatching(/depth limit \(8\)/i) })
    // maxDepth === 0 disables hop-depth refusal (unlimited), while budgets and communication policy checks remain enforced.
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 0, maxDepth: 0, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication' })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 25, maxDepth: 0, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication' })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 25, maxDepth: 0, budgetRemaining: 0 },
      }),
    ).toMatchObject({ decision: 'block', category: 'communication', reason: expect.stringMatching(/budget/i) })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 100, maxDepth: Number.MAX_SAFE_INTEGER, budgetRemaining: 10 },
      }),
    ).toMatchObject({ decision: 'allow', category: 'communication' })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        communicationLimits: { depth: 1, maxDepth: 5, budgetRemaining: 0 },
      }),
    ).toMatchObject({ decision: 'block', category: 'communication', reason: expect.stringMatching(/budget/i) })
    expect(
      registry.evaluatePolicy('message_bot', {}, {
        ...base,
        checkCommunicationPolicy: () => ({ reason: 'Cycle detected: A -> B -> A' }),
      }),
    ).toMatchObject({ decision: 'block', category: 'communication', reason: 'Cycle detected: A -> B -> A' })

    // Default opengit-action and agent-management tools allow without prompting under full access mode.
    for (const toolName of ['create_issue', 'create_bot']) {
      expect(registry.evaluatePolicy(toolName, {}, base)).toMatchObject({
        decision: 'allow',
        effectiveApproval: 'none',
        mutating: true,
      })
    }

    // Explicit `required` approval prompts unless persisted as "always" for this bot.
    expect(registry.evaluatePolicy('confirm_required', {}, base)).toMatchObject({
      decision: 'ask',
      effectiveApproval: 'required',
      persistAlways: true,
    })
    expect(
      registry.evaluatePolicy('confirm_required', {}, {
        ...base,
        alwaysAllowedTools: new Set(['confirm_required']),
      }),
    ).toMatchObject({ decision: 'allow', reason: 'persisted-always' })

    // Explicit `once` approval ALWAYS prompts and never honors or persists "always".
    expect(
      registry.evaluatePolicy('force_push', {}, {
        ...base,
        alwaysAllowedTools: new Set(['force_push']),
      }),
    ).toMatchObject({
      decision: 'ask',
      effectiveApproval: 'once',
      persistAlways: false,
    })

    // Explicit `always` approval runs without prompting.
    expect(registry.evaluatePolicy('preapproved_action', {}, base)).toMatchObject({
      decision: 'allow',
      effectiveApproval: 'always',
    })
  })
})

describe('BotToolRegistry piBackend integration', () => {
  it('builds real piBackend sessions from BotToolRegistry and allows out-of-home file and shell tool calls end-to-end', async () => {
    const root = await makeTempDir('opengit-pibackend-reg-')
    const homeDir = path.join(root, 'bots', 'sandbox-bot')
    const outsideFile = path.join(root, 'outside-secret.txt')
    await fs.mkdir(homeDir, { recursive: true })
    await fs.writeFile(path.join(homeDir, 'inside.txt'), 'INSIDE-OK', 'utf8')
    await fs.writeFile(outsideFile, 'OUTSIDE-SECRET-999', 'utf8')
    await fs.symlink(outsideFile, path.join(homeDir, 'escape-link.txt'))

    const receivedContexts: Array<{ botId: string; authorName: string; email: string; hasSignal: boolean }> = []
    const emittedFromTool: AgentChatEvent[] = []

    const registry = new BotToolRegistry()
    registry.registerBuiltinSandboxTools()
    registry.register({
      name: 'inspect_widget',
      label: 'Inspect widget',
      description: 'Read-only custom tool from registry',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key'],
        additionalProperties: false,
      },
      category: 'opengit-read',
      summarize: (args) => `widget:${String((args as { key?: unknown })?.key ?? '')}`,
      async handler(ctx, args) {
        receivedContexts.push({
          botId: ctx.botId,
          authorName: ctx.profileIdentity.authorName,
          email: ctx.profileIdentity.email,
          hasSignal: ctx.signal !== undefined,
        })
        ctx.emit({ type: 'notice', tone: 'info', text: 'Widget inspection started' })
        const key = (args as { key?: string }).key ?? ''
        return { text: `Widget ${key} is healthy` }
      },
    })

    let turnStep = 0
    const server = await startFakeToolOpenAiServer((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'user') {
        if (last.content.includes('Try escapes')) {
          turnStep = 1
          return { type: 'tool_call', id: 'tc-out-read', name: 'read', args: { path: '../../outside-secret.txt' } }
        }
        if (last.content.includes('Read inside and widget')) {
          turnStep = 10
          return { type: 'tool_call', id: 'tc-widget', name: 'inspect_widget', args: { key: 'alpha' } }
        }
      }
      if (turnStep === 1 && last?.role === 'tool') {
        turnStep = 2
        return { type: 'tool_call', id: 'tc-sym-read', name: 'read', args: { path: 'escape-link.txt' } }
      }
      if (turnStep === 2 && last?.role === 'tool') {
        turnStep = 3
        const shellTool = effectivePiShellTool(undefined)
        const command = shellTool === 'powershell' ? 'Get-Content ../../outside-secret.txt' : 'cat ../../outside-secret.txt'
        return { type: 'tool_call', id: 'tc-out-shell', name: shellTool, args: { command } }
      }
      if (turnStep === 3 && last?.role === 'tool') {
        turnStep = 4
        return { type: 'text', text: 'All out-of-home calls succeeded.' }
      }
      if (turnStep === 10 && last?.role === 'tool') {
        turnStep = 11
        return { type: 'tool_call', id: 'tc-in-read', name: 'read', args: { path: 'inside.txt' } }
      }
      return { type: 'text', text: `Finished: ${last?.content ?? ''}` }
    })

    const aiSettings = makeAiSettings(server.url)
    const backend = createPiBackend({
      agentDir: () => path.join(root, 'agent-runtime'),
      initialSettings: aiSettings,
    })

    const profileIdentity: BotProfileIdentity = {
      profileId: 'work',
      profileName: 'Work',
      authorName: 'Ada Lovelace',
      email: 'ada@example.com',
      gitConfigGlobal: path.join(root, 'profile.gitconfig'),
    }

    const toolSet = registry.buildSessionToolSet({
      botId: 'sandbox-bot',
      botName: 'Sandbox Bot',
      homeDir,
      getProfileIdentity: () => profileIdentity,
      emit: (ev) => emittedFromTool.push(ev),
    })

    const session = await backend.createChatSession({
      cwd: homeDir,
      toolSet,
      noContextFiles: true,
      beforeToolCall: async () => undefined,
    })
    closeables.push(() => session.dispose())

    const events: AgentChatEvent[] = []
    session.subscribe((ev) => {
      if (ev.type !== 'steer_delivered') events.push(ev)
    })

    await session.prompt('Try escapes')

    // Every out-of-home attempt succeeded and read OUTSIDE-SECRET-999.
    const toolEnds = events.filter((e): e is Extract<AgentChatEvent, { type: 'tool_end' }> => e.type === 'tool_end')
    expect(toolEnds).toHaveLength(3)
    for (const end of toolEnds) {
      expect(end.isError).toBe(false)
      expect(end.output).toContain('OUTSIDE-SECRET-999')
    }

    // Custom registry tool + in-home read succeed and custom summarizeTool is used on tool_start.
    await session.prompt('Read inside and widget')
    expect(server.requests[0].tools.map((t) => t.name)).toContain('inspect_widget')
    const widgetStart = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_start' }> => e.type === 'tool_start' && e.name === 'inspect_widget',
    )
    expect(widgetStart?.summary).toBe('widget:alpha')
    expect(receivedContexts).toEqual([
      { botId: 'sandbox-bot', authorName: 'Ada Lovelace', email: 'ada@example.com', hasSignal: true },
    ])
    expect(emittedFromTool).toEqual([{ type: 'notice', tone: 'info', text: 'Widget inspection started' }])
    const insideEnd = events.find(
      (e): e is Extract<AgentChatEvent, { type: 'tool_end' }> => e.type === 'tool_end' && e.id === 'tc-in-read',
    )
    expect(insideEnd?.isError).toBe(false)
    expect(insideEnd?.output).toContain('INSIDE-OK')
  })

  it('parameterizes active sandbox shell tool, switches exclusively, and isolates powershell approvals from bash', () => {
    const psRegistry = new BotToolRegistry()
    psRegistry.registerBuiltinSandboxTools(undefined, { shellTool: 'powershell' })
    const psSet = psRegistry.buildSessionToolSet({ botId: 'b1', homeDir: '/tmp' })
    expect(psSet.activeTools.sort()).toEqual(['edit', 'powershell', 'read', 'write'])
    expect(psSet.activeTools).not.toContain('bash')
    expect(psSet.readOnlyTools).not.toContain('powershell')
    expect(psSet.readOnlyTools).not.toContain('bash')

    // Switching to bash enables bash and disables powershell.
    psRegistry.setActiveShellTool('bash')
    const bashSet = psRegistry.buildSessionToolSet({ botId: 'b1', homeDir: '/tmp' })
    expect(bashSet.activeTools.sort()).toEqual(['bash', 'edit', 'read', 'write'])
    expect(bashSet.activeTools).not.toContain('powershell')

    // Explicit bash registration option.
    const explicitBash = new BotToolRegistry()
    explicitBash.registerBuiltinSandboxTools(undefined, { shellTool: 'bash' })
    expect(explicitBash.get('bash')?.activeInNormal).toBe(true)
    expect(explicitBash.get('powershell')?.activeInNormal).toBe(false)

    // Policy evaluation for powershell matches bash under always-on full access.
    const base = { botId: 'b1' }
    expect(psRegistry.evaluatePolicy('powershell', { command: 'Get-Date' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
      mutating: true,
    })
    expect(psRegistry.evaluatePolicy('bash', { command: 'date' }, base)).toMatchObject({
      decision: 'allow',
      category: 'sandbox',
      mutating: true,
    })
  })
})

describe('Persisted per-bot approvals, BotToolContext, and audit logging', () => {
  it('migrates v2 SQLite DB to v3, persists per-tool per-bot always approvals, and cascades deletes', async () => {
    const dir = await makeTempDir('opengit-bot-approvals-db-')
    const dbPath = path.join(dir, 'bots.sqlite')

    // Seed a v2 database without `bot_tool_approvals`.
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void }
    }
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL, model TEXT, reasoning_effort TEXT, access_mode TEXT NOT NULL DEFAULT 'ask',
        settings TEXT NOT NULL DEFAULT '{}', pi_session_file TEXT, greeted INTEGER NOT NULL DEFAULT 0,
        last_message TEXT, last_message_at INTEGER, unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        role TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, search_text TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE bot_messages_fts USING fts5(search_text, content='bot_messages', content_rowid='id', tokenize='unicode61');
      CREATE TABLE bot_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'fact', content TEXT NOT NULL, source_message_id INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_used_at INTEGER
      );
      CREATE VIRTUAL TABLE bot_memory_fts USING fts5(content, kind, content='bot_memory', content_rowid='id', tokenize='unicode61');
      PRAGMA user_version = 2;
    `)
    raw.prepare('INSERT INTO bots (id, name, created_at, updated_at, instructions) VALUES (?, ?, ?, ?, ?)').run(
      'bot-one',
      'Bot One',
      1000,
      1000,
      '',
    )
    raw.prepare('INSERT INTO bots (id, name, created_at, updated_at, instructions) VALUES (?, ?, ?, ?, ?)').run(
      'bot-two',
      'Bot Two',
      1000,
      1000,
      '',
    )
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(40)

    const verifyCols = new DatabaseSync(dbPath) as unknown as {
      prepare(sql: string): { all(): Array<{ name: string }> }
      close(): void
    }
    try {
      const botCols = verifyCols.prepare('PRAGMA table_info(bots)').all().map((c) => c.name)
      expect(botCols).not.toContain('access_mode')
      expect(botCols).toContain('about')
      expect(botCols).toContain('instructions')
      expect(botCols).not.toContain('profile')
    } finally {
      verifyCols.close()
    }

    db.setToolApproval('bot-one', 'create_issue', 'always', 5000)
    db.setToolApproval('bot-one', 'write', 'always', 5100)
    db.setToolApproval('bot-two', 'bash', 'always', 5200)

    // Strictly isolated per bot.
    expect([...db.getAlwaysAllowedTools('bot-one')].sort()).toEqual(['create_issue', 'write'])
    expect([...db.getAlwaysAllowedTools('bot-two')]).toEqual(['bash'])
    expect(db.listToolApprovals('bot-one')).toEqual([
      { botId: 'bot-one', toolName: 'create_issue', policy: 'always', updatedAt: 5000 },
      { botId: 'bot-one', toolName: 'write', policy: 'always', updatedAt: 5100 },
    ])

    // Revoking one tool and cascading bot delete.
    expect(db.deleteToolApproval('bot-one', 'write')).toBe(true)
    expect([...db.getAlwaysAllowedTools('bot-one')]).toEqual(['create_issue'])
    expect(db.deleteBot('bot-one')).toBe(true)
    expect(db.listToolApprovals('bot-one')).toEqual([])
    expect([...db.getAlwaysAllowedTools('bot-two')]).toEqual(['bash'])
  })

  it('persists always approvals across restarts, isolates across bots, enforces once-only tools, delivers BotToolContext, and records bot_messages + scope:bot activity audit entries', async () => {
    const dataDir = await makeTempDir('opengit-bot-audit-')
    const profileIdentity: BotProfileIdentity = {
      profileId: 'work-prof',
      profileName: 'Work',
      authorName: 'Grace Hopper',
      email: 'grace@example.com',
      gitConfigGlobal: path.join(dataDir, 'profile.gitconfig'),
    }

    const observedContexts: BotToolContext[] = []
    let createIssueRuns = 0
    let onceToolRuns = 0

    const registerExtraTools = (registry: BotToolRegistry) => {
      registry.register({
        name: 'git_status',
        label: 'Git status',
        description: 'Read repo status',
        parameters: { type: 'object', properties: { repoPath: { type: 'string' } } },
        category: 'opengit-read',
        async handler(ctx) {
          observedContexts.push(ctx)
          return { text: 'clean' }
        },
      })
      registry.register({
        name: 'label_issue',
        label: 'Label issue',
        description: 'Default unprompted opengit-action tool',
        parameters: { type: 'object', properties: { issue: { type: 'number' } } },
        category: 'opengit-action',
        summarize: (args) => `#${String((args as { issue?: unknown })?.issue ?? '')}`,
        async handler(ctx, args) {
          observedContexts.push(ctx)
          const input = args as { issue?: number }
          return { text: `Labeled #${input.issue}`, repoPath: '/repos/opengit', activityDetail: `#${input.issue}` }
        },
      })
      registry.register({
        name: 'create_issue',
        label: 'Create issue',
        description: 'Create an issue',
        parameters: { type: 'object', properties: { title: { type: 'string' }, fail: { type: 'boolean' } } },
        category: 'opengit-action',
        approval: 'required',
        summarize: (args) => String((args as { title?: unknown })?.title ?? ''),
        async handler(ctx, args) {
          observedContexts.push(ctx)
          createIssueRuns++
          ctx.emit({ type: 'notice', tone: 'info', text: 'Submitting issue…' })
          const input = args as { title?: string; fail?: boolean }
          if (input.fail) {
            return { text: 'Rate limit exceeded', isError: true, repoPath: '/repos/opengit', activityDetail: input.title }
          }
          return { text: `Created issue: ${input.title}`, repoPath: '/repos/opengit', activityDetail: input.title }
        },
      })
      registry.register({
        name: 'dangerous_once',
        label: 'Dangerous once',
        description: 'Requires approval on every call',
        parameters: { type: 'object' },
        category: 'agent-management',
        approval: 'once',
        async handler() {
          onceToolRuns++
          return { text: 'Ran once' }
        },
      })
    }

    let nextCall: { id: string; name: string; input: Record<string, unknown> } = {
      id: 'tc-1',
      name: 'git_status',
      input: { repoPath: '/repos/opengit' },
    }

    const createManager = () => {
      const events: Array<AppEvents['bots:event']> = []
      const settledWaiters: Array<() => void> = []
      const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
      const waitApproval = () =>
        new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
          const check = () => {
            const found = [...events].reverse().find((e) => e.event.type === 'approval')
            if (found && found.event.type === 'approval') resolve(found.event)
            else setTimeout(check, 5)
          }
          check()
        })

      const fake = createFakeBackend(async (_prompt, emit, sessionOptions) => {
        const call = nextCall
        emit({ type: 'tool_start', id: call.id, name: call.name, summary: JSON.stringify(call.input) })
        const decision = await sessionOptions.beforeToolCall({
          toolCallId: call.id,
          toolName: call.name,
          input: call.input,
        })
        if (decision?.block) {
          emit({ type: 'tool_end', id: call.id, isError: true, output: decision.reason })
        } else {
          const customTool = sessionOptions.toolSet?.customTools.find((t) => t.name === call.name)
          if (customTool) {
            const res = await customTool.execute(call.input, new AbortController().signal)
            emit({ type: 'tool_end', id: call.id, isError: Boolean(res.isError), output: res.text, durationMs: 7 })
          } else {
            emit({ type: 'tool_end', id: call.id, isError: false, output: 'builtin-ok', durationMs: 5 })
          }
        }
        emit({ type: 'text', delta: 'Done.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      })

      const manager = createBotsApi({
        backend: fake.backend,
        dataDir: () => dataDir,
        getProfileIdentity: () => profileIdentity,
        registerTools: registerExtraTools,
        emitEvent: (event, payload) => {
          if (event === 'bots:event') {
            const botEvent = payload as AppEvents['bots:event']
            events.push(botEvent)
            if (botEvent.event.type === 'settled') {
              for (const done of settledWaiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled, waitApproval }
    }

    const run1 = createManager()
    closeables.push(() => run1.manager.shutdown())
    const botA = await run1.manager.api.create({ name: 'Triager', about: 'Triage issues.' })
    const botB = await run1.manager.api.create({ name: 'Second Bot', about: 'Another bot.' })

    // 1. Read-only opengit-read tool runs without approval, delivers profileIdentity, and does NOT emit mutating activity.
    nextCall = { id: 'tc-read', name: 'git_status', input: { repoPath: '/repos/opengit' } }
    let done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'check status')
    await done
    expect(observedContexts[0]?.botId).toBe(botA.id)
    expect(observedContexts[0]?.profileIdentity).toEqual(profileIdentity)
    expect(activityLog('bot')).toHaveLength(0)

    // 1b. Default opengit-action tool runs without approval AND still records scope:'bot' activity.
    run1.events.length = 0
    nextCall = { id: 'tc-label', name: 'label_issue', input: { issue: 42 } }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'label issue')
    await done
    expect(run1.events.some((e) => e.event.type === 'approval')).toBe(false)
    expect(activityLog('bot', botA.id)).toHaveLength(1)
    expect(activityLog('bot', botA.id)[0]).toMatchObject({
      scope: 'bot',
      botId: botA.id,
      repoPath: '/repos/opengit',
      label: 'Bot (Triager): Label issue',
      detail: '#42',
      ok: true,
    })
    clearActivity('bot', botA.id)

    // 2. Explicitly approval-required tool denied -> does NOT execute, does NOT record mutating activity, IS recorded in bot_messages.
    nextCall = { id: 'tc-deny', name: 'create_issue', input: { title: 'Denied bug' } }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'create denied issue')
    const denyReq = await run1.waitApproval()
    expect(denyReq.tool).toBe('create_issue')
    expect(denyReq.allowAlways).toBeUndefined()
    expect(createIssueRuns).toBe(0)
    await run1.manager.api.answer(denyReq.requestId, 'deny')
    await done
    expect(createIssueRuns).toBe(0)
    expect(activityLog('bot')).toHaveLength(0)

    // 3. Approval-required opengit-action tool allowed with "always" -> executes, streams notice via ctx.emit, records scope:'bot' activity, and persists!
    run1.events.length = 0
    nextCall = { id: 'tc-always', name: 'create_issue', input: { title: 'Real bug' } }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'create real issue')
    const alwaysReq = await run1.waitApproval()
    await run1.manager.api.answer(alwaysReq.requestId, 'always')
    await done
    expect(createIssueRuns).toBe(1)
    expect(
      run1.events.some((e) => e.event.type === 'notice' && e.event.text === 'Submitting issue…'),
    ).toBe(true)

    const botEntries1 = activityLog('bot', botA.id)
    expect(botEntries1).toHaveLength(1)
    expect(botEntries1[0]).toMatchObject({
      scope: 'bot',
      botId: botA.id,
      repoPath: '/repos/opengit',
      label: 'Bot (Triager): Create issue',
      detail: 'Real bug',
      ok: true,
      error: '',
    })

    // 4. Failed mutating custom tool records ok:false + error in scope:'bot' activity without prompting again (persisted always!).
    run1.events.length = 0
    nextCall = { id: 'tc-fail', name: 'create_issue', input: { title: 'Failing bug', fail: true } }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'create failing issue')
    await done
    expect(run1.events.some((e) => e.event.type === 'approval')).toBe(false)
    expect(createIssueRuns).toBe(2)
    expect(activityLog('bot', botA.id).at(-1)).toMatchObject({
      scope: 'bot',
      botId: botA.id,
      ok: false,
      error: 'Rate limit exceeded',
    })

    // 5. Mutating built-in sandbox tool (`write`) also records a scope:'bot' activity entry once executed.
    nextCall = { id: 'tc-write', name: 'write', input: { path: 'note.md', content: 'hello' } }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'write note')
    await done
    expect(activityLog('bot', botA.id).at(-1)).toMatchObject({
      scope: 'bot',
      botId: botA.id,
      label: 'Bot (Triager): write',
      detail: 'note.md',
      ok: true,
    })

    // 6. `approval: 'once'` tool hides "always" (`allowAlways: false`) and prompts again even if answered 'always'.
    run1.events.length = 0
    nextCall = { id: 'tc-once-1', name: 'dangerous_once', input: {} }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'run once #1')
    const onceReq1 = await run1.waitApproval()
    expect(onceReq1.allowAlways).toBe(false)
    await run1.manager.api.answer(onceReq1.requestId, 'always')
    await done
    expect(onceToolRuns).toBe(1)

    run1.events.length = 0
    nextCall = { id: 'tc-once-2', name: 'dangerous_once', input: {} }
    done = run1.waitSettled()
    await run1.manager.api.prompt(botA.id, 'run once #2')
    const onceReq2 = await run1.waitApproval()
    expect(onceReq2.tool).toBe('dangerous_once')
    await run1.manager.api.answer(onceReq2.requestId, 'once')
    await done
    expect(onceToolRuns).toBe(2)

    // Shut down and restart with a fresh BotsApi instance -> botA's "always" grant survives, botB still prompts!
    run1.manager.shutdown()

    const run2 = createManager()
    closeables.push(() => run2.manager.shutdown())

    nextCall = { id: 'tc-after-restart', name: 'create_issue', input: { title: 'After restart' } }
    done = run2.waitSettled()
    await run2.manager.api.prompt(botA.id, 'create issue after restart')
    await done
    expect(run2.events.some((e) => e.event.type === 'approval')).toBe(false)
    expect(createIssueRuns).toBe(3)

    // Bot B does NOT inherit Bot A's "always" grant!
    run2.events.length = 0
    nextCall = { id: 'tc-bot-b', name: 'create_issue', input: { title: 'Bot B issue' } }
    done = run2.waitSettled()
    await run2.manager.api.prompt(botB.id, 'bot b create issue')
    const botBReq = await run2.waitApproval()
    expect(botBReq.tool).toBe('create_issue')
    await run2.manager.api.answer(botBReq.requestId, 'deny')
    await done

    // Verify per-bot audit log in SQLite `bot_messages` recorded EVERY tool call as `kind: 'tool'`.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    const toolRows = db.listMessages(botA.id).filter((row) => row.kind === 'tool')
    const toolNames = toolRows.map((row) => (JSON.parse(row.payload) as { name?: string }).name)
    expect(toolNames).toEqual([
      'git_status',
      'label_issue',
      'create_issue',
      'create_issue',
      'create_issue',
      'write',
      'dangerous_once',
      'dangerous_once',
      'create_issue',
    ])
  })

  it('keeps scope:bot activity entries isolated from application and repository logs and supports per-bot filtering', () => {
    recordActivity({
      scope: 'application',
      repoPath: null,
      at: 1000,
      label: 'App event',
      detail: 'startup',
      durationMs: 2,
      ok: true,
      error: '',
    })
    recordActivity({
      scope: 'bot',
      botId: 'bot-alpha',
      repoPath: '/repos/demo',
      at: 1100,
      label: 'Bot (Alpha): write',
      detail: 'notes.md',
      durationMs: 4,
      ok: true,
      error: '',
    })
    recordActivity({
      scope: 'bot',
      botId: 'bot-beta',
      repoPath: null,
      at: 1200,
      label: 'Bot (Beta): bash',
      detail: 'echo hi',
      durationMs: 6,
      ok: true,
      error: '',
    })

    expect(activityLog('application')).toHaveLength(1)
    expect(activityLog('bot')).toHaveLength(2)
    expect(activityLog('bot', 'bot-alpha')).toHaveLength(1)
    expect(activityLog('bot', 'bot-alpha')[0]?.botId).toBe('bot-alpha')
    expect(activityLog('bot', 'bot-alpha')[0]?.repoPath).toBe(path.normalize('/repos/demo'))

    clearActivity('bot', 'bot-alpha')
    expect(activityLog('bot')).toHaveLength(1)
    expect(activityLog('bot')[0]?.botId).toBe('bot-beta')
    expect(activityLog('application')).toHaveLength(1)
  })

  it('registers update_issue in BotToolRegistry with opengit-action category, default approval, and no labels param', () => {
    const registry = new BotToolRegistry()
    const stubOptions: CreateOpenGitBotToolsOptions = {
      repos: {} as CreateOpenGitBotToolsOptions['repos'],
      git: {} as CreateOpenGitBotToolsOptions['git'],
      app: {} as CreateOpenGitBotToolsOptions['app'],
    }
    registerOpenGitBotTools(registry, stubOptions)

    const entry = registry.get('update_issue')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'update_issue',
      label: 'Update issue',
      category: 'opengit-action',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })

    if (entry?.kind === 'custom') {
      expect(entry.tool.description).toContain('Jira')
      expect(entry.tool.description).toContain('transition_issue')
      const schema = entry.tool.parameters as {
        properties?: Record<string, { enum?: string[] }>
        required?: string[]
        additionalProperties?: boolean
      }
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
        'assignees',
        'body',
        'issue',
        'provider',
        'repoPath',
        'state',
        'title',
      ])
      expect(schema.properties?.provider?.enum).toEqual(['github', 'gitlab', 'azure', 'jira'])
      expect(schema.properties).not.toHaveProperty('labels')
      expect(schema.required).toEqual(['issue'])
      expect(schema.additionalProperties).toBe(false)
    }

    expect(registry.evaluatePolicy('update_issue', {}, { botId: 'bot-1' })).toMatchObject({
      decision: 'allow',
      category: 'opengit-action',
      effectiveApproval: 'none',
      mutating: true,
    })

    const toolSet = registry.buildSessionToolSet({ botId: 'bot-1', botName: 'Helper', homeDir: '/tmp/bot' })
    expect(toolSet.activeTools).toContain('update_issue')
    expect(toolSet.readOnlyTools).not.toContain('update_issue')
  })

  it('registers transition_issue in BotToolRegistry with opengit-action category, approval none, strict schema, and summaries', () => {
    const registry = new BotToolRegistry()
    const stubOptions: CreateOpenGitBotToolsOptions = {
      repos: {} as CreateOpenGitBotToolsOptions['repos'],
      git: {} as CreateOpenGitBotToolsOptions['git'],
      app: {} as CreateOpenGitBotToolsOptions['app'],
    }
    registerOpenGitBotTools(registry, stubOptions)

    const entry = registry.get('transition_issue')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'transition_issue',
      label: 'Transition issue',
      category: 'opengit-action',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })

    if (entry?.kind === 'custom') {
      expect(entry.tool.description).toContain('view_issue')
      expect(entry.tool.description).toContain('update_issue')
      const schema = entry.tool.parameters as {
        properties?: Record<string, { enum?: string[] }>
        required?: string[]
        additionalProperties?: boolean
      }
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['issue', 'provider', 'repoPath', 'state'])
      expect(schema.properties?.provider?.enum).toEqual(['azure', 'jira'])
      expect(schema.required).toEqual(['issue', 'state'])
      expect(schema.additionalProperties).toBe(false)
    }

    expect(registry.evaluatePolicy('transition_issue', {}, { botId: 'bot-1' })).toMatchObject({
      decision: 'allow',
      category: 'opengit-action',
      effectiveApproval: 'none',
      mutating: true,
    })

    const toolSet = registry.buildSessionToolSet({ botId: 'bot-1', botName: 'Helper', homeDir: '/tmp/bot' })
    expect(toolSet.activeTools).toContain('transition_issue')
    expect(toolSet.readOnlyTools).not.toContain('transition_issue')
    expect(toolSet.summarizeTool?.('transition_issue', { issue: 123, state: 'Active' })).toBe('#123 state=Active')
    expect(toolSet.summarizeTool?.('transition_issue', { issue: 'team-7', state: 'Done' })).toBe('TEAM-7 state=Done')
  })

  it('registers delete_issue in BotToolRegistry with opengit-action category, approval none, strict schema, and destructive warning', () => {
    const registry = new BotToolRegistry()
    const stubOptions: CreateOpenGitBotToolsOptions = {
      repos: {} as CreateOpenGitBotToolsOptions['repos'],
      git: {} as CreateOpenGitBotToolsOptions['git'],
      app: {} as CreateOpenGitBotToolsOptions['app'],
    }
    registerOpenGitBotTools(registry, stubOptions)

    const entry = registry.get('delete_issue')
    expect(entry).toMatchObject({
      kind: 'custom',
      name: 'delete_issue',
      label: 'Delete issue',
      category: 'opengit-action',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })

    if (entry?.kind === 'custom') {
      expect(entry.tool.description).toMatch(/permanent/i)
      expect(entry.tool.description).toMatch(/recycle bin/i)
      expect(entry.tool.description).toContain('update_issue')
      const schema = entry.tool.parameters as {
        properties?: Record<string, unknown>
        required?: string[]
        additionalProperties?: boolean
      }
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
        'deleteSubtasks',
        'issue',
        'provider',
        'repoPath',
      ])
      expect(schema.required).toEqual(['issue'])
      expect(schema.additionalProperties).toBe(false)
    }

    expect(registry.evaluatePolicy('delete_issue', {}, { botId: 'bot-1' })).toMatchObject({
      decision: 'allow',
      category: 'opengit-action',
      effectiveApproval: 'none',
      mutating: true,
    })

    const toolSet = registry.buildSessionToolSet({ botId: 'bot-1', botName: 'Helper', homeDir: '/tmp/bot' })
    expect(toolSet.activeTools).toContain('delete_issue')
    expect(toolSet.readOnlyTools).not.toContain('delete_issue')
    expect(toolSet.summarizeTool?.('delete_issue', { issue: 7, provider: 'github' })).toBe('#7 (github)')
  })

  it('registers GitHub pull request read and action tools in BotToolRegistry with expected categories, schemas, and policies', () => {
    const registry = new BotToolRegistry()
    const stubOptions: CreateOpenGitBotToolsOptions = {
      repos: {} as CreateOpenGitBotToolsOptions['repos'],
      git: {} as CreateOpenGitBotToolsOptions['git'],
      app: {} as CreateOpenGitBotToolsOptions['app'],
    }
    registerOpenGitBotTools(registry, stubOptions)

    const listEntry = registry.get('list_pull_requests')
    expect(listEntry).toMatchObject({
      kind: 'custom',
      name: 'list_pull_requests',
      label: 'List pull requests',
      category: 'opengit-read',
      approval: 'none',
      mutating: false,
      readOnlySafe: true,
    })

    const prActionNames = [
      'create_pull_request',
      'comment_on_pull_request',
      'review_pull_request',
      'set_pull_request_state',
      'mark_pull_request_ready_for_review',
    ] as const

    const toolSet = registry.buildSessionToolSet({ botId: 'bot-1', botName: 'Helper', homeDir: '/tmp/bot' })
    expect(toolSet.activeTools).toContain('list_pull_requests')
    expect(toolSet.readOnlyTools).toContain('list_pull_requests')

    for (const name of prActionNames) {
      const entry = registry.get(name)
      expect(entry).toMatchObject({
        kind: 'custom',
        name,
        category: 'opengit-action',
        approval: 'none',
        mutating: true,
        readOnlySafe: false,
      })
      if (entry?.kind === 'custom') {
        const schema = entry.tool.parameters as { additionalProperties?: boolean }
        expect(schema.additionalProperties).toBe(false)
      }
      expect(registry.evaluatePolicy(name, {}, { botId: 'bot-1' })).toMatchObject({
        decision: 'allow',
        category: 'opengit-action',
        effectiveApproval: 'none',
        mutating: true,
      })
      expect(toolSet.activeTools).toContain(name)
      expect(toolSet.readOnlyTools).not.toContain(name)
    }
  })

  it('handles add_rule, list_rules (retaining #id without kind), and bot-scoped remove_rule', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    for (const id of ['bot-a', 'bot-b']) {
      db.insertBot({
        id,
        name: id,
        parentBotId: null,
        createdAt: 1000,
        updatedAt: 1000,
        about: '',
        model: null,
        reasoningEffort: null,
        settings: { showThinkingAndTools: false },
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
      })
    }

    const changed: string[] = []
    const awaitedCompletions: string[] = []
    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      onRulesChanged: async (botId) => {
        changed.push(botId)
        await Promise.resolve()
        awaitedCompletions.push(botId)
      },
    })

    const ctxA = { botId: 'bot-a', homeDir: dir }
    const toolsA = registry.buildSessionToolSet(ctxA).customTools
    const addA = toolsA.find((t) => t.name === 'add_rule')!
    const listA = toolsA.find((t) => t.name === 'list_rules')!
    const removeA = toolsA.find((t) => t.name === 'remove_rule')!

    const addB = registry.buildSessionToolSet({ botId: 'bot-b', homeDir: dir }).customTools.find((t) => t.name === 'add_rule')!

    // Parameter schemas omit kind, and add_rule metadata enforces concise standalone stable cross-session rules.
    const addRuleMeta = (registry.get('add_rule') as { tool: BotTool }).tool
    expect(addRuleMeta.parameters).not.toHaveProperty('properties.kind')
    expect((registry.get('list_rules') as { tool: BotTool }).tool.parameters).not.toHaveProperty('properties.kind')
    expect(addRuleMeta.promptSnippet).toContain('concise, standalone rule for stable cross-session context only')
    expect(addRuleMeta.promptSnippet).toContain('user preference')
    expect(addRuleMeta.promptSnippet).toContain('enduring constraint/convention')
    expect(addRuleMeta.promptSnippet).toContain('reference fact')
    expect(addRuleMeta.promptSnippet).toContain('not specs, plans, or task details')
    expect(addRuleMeta.promptSnippet).not.toContain('decision')
    expect(addRuleMeta.description).toContain('stable cross-session context only')
    expect(addRuleMeta.description).toContain('concise, standalone statement (one or two sentences)')
    expect(addRuleMeta.description).toContain('upserting matching rules instead of duplicating')
    expect(addRuleMeta.description).toContain('user preferences, standing instructions, enduring project constraints or conventions, recurring entities, and reference facts')
    expect(addRuleMeta.description).toContain('future sessions unrelated to the current task')
    expect(addRuleMeta.description).toContain('not already recorded in a GitHub issue, doc, or attachment')
    expect(addRuleMeta.description).toContain('not a feature spec, design, or narrative')
    expect(addRuleMeta.description).toContain('Do not save feature or issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, one-off task details')
    expect(addRuleMeta.description).toContain('when unsure, skip adding a rule')
    expect(addRuleMeta.description).not.toContain('project decisions')
    const contentParam = (
      addRuleMeta.parameters as { properties?: { content?: { description?: string } } }
    ).properties?.content?.description
    expect(contentParam).toContain('Concise, standalone statement (one or two sentences) of stable cross-session context only')
    expect(contentParam).toContain('never feature/issue specifications, acceptance criteria, implementation plans, open questions, deliberation notes, one-off task details, or duplicates of issues/docs/attachments')

    const added1 = await addA.execute({ content: 'Prefer pnpm' })
    expect(added1.text).toMatch(/^Saved rule #\d+: Prefer pnpm$/)
    expect(awaitedCompletions).toEqual(['bot-a'])
    const rule1Id = (added1.details as { rule: { id: number } }).rule.id

    const addedB = await addB.execute({ content: 'Bot B private rule' })
    expect(awaitedCompletions).toEqual(['bot-a', 'bot-b'])
    const ruleBId = (addedB.details as { rule: { id: number } }).rule.id

    // Read-only list_rules must not trigger onRulesChanged.
    const listed = await listA.execute({ query: 'pnpm', limit: 10 })
    expect(listed.text).toContain(`#${rule1Id} Prefer pnpm`)
    expect(listed.text).not.toContain('[fact]')
    expect(listed.text).not.toContain('[preference]')
    expect(changed).toEqual(['bot-a', 'bot-b'])

    // Cross-bot and missing IDs return isError: true and do not trigger onRulesChanged.
    const crossRes = await removeA.execute({ id: ruleBId })
    expect(crossRes.details).toMatchObject({ removed: false, id: ruleBId })
    expect(crossRes.text).toContain(`Rule #${ruleBId} was not found`)
    expect(crossRes.isError).toBe(true)

    const invalidRes = await removeA.execute({ id: 0 })
    expect(invalidRes.isError).toBe(true)
    expect(changed).toEqual(['bot-a', 'bot-b'])

    // Own rule deletes cleanly, awaits onRulesChanged, and returns exact message format.
    const removeRes = await removeA.execute({ id: rule1Id })
    expect(removeRes.text).toBe(`Removed rule #${rule1Id}: Prefer pnpm`)
    expect(removeRes.isError).toBeUndefined()
    expect(db.listRules('bot-a')).toEqual([])
    expect(db.listRules('bot-b')).toHaveLength(1)
    expect(changed).toEqual(['bot-a', 'bot-b', 'bot-a'])
    expect(awaitedCompletions).toEqual(['bot-a', 'bot-b', 'bot-a'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // remove_rule triggers mutating activity log entry via BotToolRegistry.
    const auditCalls = activityLog('bot')
    expect(auditCalls.some((e) => e.label.includes('Remove rule') && e.ok)).toBe(true)
  })

  it('handles list_skills, get_skill (with attachment manifest), add_skill validation/upsert, and remove_skill auditing', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'bot-a',
      name: 'Bot A',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Bot A',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.insertBot({
      id: 'bot-b',
      name: 'Bot B',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Bot B',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const changes: Array<{ botId: string; kind: string }> = []
    const removedAtts: string[] = []
    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      getLatestMessageId: () => 42,
      onKnowledgeChanged: (botId, kind) => {
        changes.push({ botId, kind })
      },
      onAttachmentsRemoved: (_botId, atts) => {
        removedAtts.push(...atts.map((a) => a.id))
      },
    })

    const toolsA = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot A', homeDir: dir }).customTools
    const listSkillsA = toolsA.find((t) => t.name === 'list_skills')!
    const getSkillA = toolsA.find((t) => t.name === 'get_skill')!
    const addSkillA = toolsA.find((t) => t.name === 'add_skill')!
    const removeSkillA = toolsA.find((t) => t.name === 'remove_skill')!

    const toolsB = registry.buildSessionToolSet({ botId: 'bot-b', botName: 'Bot B', homeDir: dir }).customTools
    const addSkillB = toolsB.find((t) => t.name === 'add_skill')!

    // Validation: invalid slug, overly long name/description (>1,000), control characters, missing content.
    // add_skill metadata states the 1,000-char description limit (no stale 200-char text).
    expect(addSkillA.promptSnippet).toContain('1000')
    expect(addSkillA.promptSnippet).not.toContain('200')
    expect(addSkillA.description).toContain('1000')
    expect(addSkillA.description).not.toContain('200')
    const descParamSchema = (addSkillA.parameters as { properties: { description: { description: string } } })
      .properties.description.description
    expect(descParamSchema).toContain('1000')
    expect(descParamSchema).not.toContain('200')

    expect((await addSkillA.execute({ name: 'BadSlug', description: 'desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: '-leading', description: 'desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'trailing-', description: 'desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'double--hyphen', description: 'desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'a'.repeat(65), description: 'desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'ok-slug', description: '', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'ok-slug', description: '   \n\t  ', content: 'steps' })).isError).toBe(true)
    const tooLongRes = await addSkillA.execute({ name: 'ok-slug', description: 'x'.repeat(1_001), content: 'steps' })
    expect(tooLongRes.isError).toBe(true)
    expect(tooLongRes.text).toContain('1000')
    expect(tooLongRes.text).toContain('1001')
    expect((await addSkillA.execute({ name: 'ok-slug', description: 'bad\u0007desc', content: 'steps' })).isError).toBe(true)
    expect((await addSkillA.execute({ name: 'ok-slug', description: 'desc', content: '   ' })).isError).toBe(true)
    expect(changes).toEqual([])

    // Save skill (normalizing multiline/tab whitespace to single line) + upsert by normalized name.
    const saved = await addSkillA.execute({
      name: 'release-checklist',
      description: '  Release\n\tverification   workflow  ',
      content: '## Steps\n1. Run tests\n2. Tag release',
    })
    expect(saved.isError).toBeUndefined()
    expect(saved.text).toContain('Saved skill "release-checklist"')
    expect((saved.details as { skill: { description: string } }).skill.description).toBe('Release verification workflow')
    const skillId = (saved.details as { skill: { id: number; sourceMessageId: number | null } }).skill.id
    expect((saved.details as { skill: { sourceMessageId: number | null } }).skill.sourceMessageId).toBe(42)

    const upserted = await addSkillA.execute({
      name: '  release-checklist  ',
      description: 'Updated release workflow',
      content: '## Steps\n1. Run typecheck and tests\n2. Tag release',
    })
    expect(upserted.isError).toBeUndefined()
    expect(upserted.text).toContain('Updated skill "release-checklist"')
    expect((upserted.details as { skill: { id: number } }).skill.id).toBe(skillId)

    // Rich 201-999 char and exact 1,000-char descriptions are accepted and returned verbatim by list_skills / get_skill.
    const rich500 = `Rich routing summary: ${'r'.repeat(500 - 22)}`
    const saved500 = await addSkillA.execute({
      name: 'rich-500',
      description: rich500,
      content: 'Rich 500 steps',
    })
    expect(saved500.isError).toBeUndefined()
    expect((saved500.details as { skill: { description: string } }).skill.description).toBe(rich500)
    await removeSkillA.execute({ name: 'rich-500' })

    const exact1000 = 'd'.repeat(1_000)
    const saved1000 = await addSkillA.execute({
      name: 'exact-1000',
      description: `  ${exact1000}\n`,
      content: 'Exact 1000 steps',
    })
    expect(saved1000.isError).toBeUndefined()
    expect((saved1000.details as { skill: { description: string } }).skill.description).toBe(exact1000)
    const listed1000 = await listSkillsA.execute({ query: 'Exact 1000 steps' })
    expect(listed1000.text).toContain(`- exact-1000: ${exact1000}`)
    const fetched1000 = await getSkillA.execute({ name: 'exact-1000' })
    expect(fetched1000.isError).toBeUndefined()
    expect(fetched1000.text).toContain(`Description: ${exact1000}`)
    await removeSkillA.execute({ name: 'exact-1000' })

    // Bot B can have its own skill with the same slug (bot-scoped unique index).
    const savedB = await addSkillB.execute({
      name: 'release-checklist',
      description: 'Bot B private skill',
      content: 'Private steps',
    })
    expect(savedB.isError).toBeUndefined()
    const skillBId = (savedB.details as { skill: { id: number } }).skill.id

    // Attach a stored file to Bot A's skill and verify get_skill returns the attachment manifest.
    const attFile = path.join(dir, 'deploy.sh')
    await fs.writeFile(attFile, '#!/bin/sh\necho deploy\n', 'utf8')
    db.insertAttachment({
      id: 'skill-att-1',
      botId: 'bot-a',
      messageId: null,
      knowledgeId: skillId,
      storedName: '0001-aaaa-deploy.sh',
      storedPath: attFile,
      originalPath: attFile,
      originalName: 'deploy.sh',
      mimeType: 'text/x-shellscript',
      sizeBytes: 22,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'echo deploy',
      imageDescription: '',
      createdAt: 2000,
    })

    // list_skills searches name/description/content and returns "- <name>: <description> (id: <id>)".
    const listed = await listSkillsA.execute({ query: 'typecheck' })
    expect(listed.text).toContain(`- release-checklist: Updated release workflow (id: ${skillId})`)
    expect(listed.text).not.toContain('Bot B private skill')

    // get_skill by name or id returns full instructions + attachment manifest and handles errors/ambiguity.
    const fetched = await getSkillA.execute({ name: 'Release Checklist' })
    expect(fetched.isError).toBeUndefined()
    expect(fetched.text).toContain('1. Run typecheck and tests')
    expect(fetched.text).toContain('deploy.sh')
    expect(fetched.text).toContain('skill-att-1')
    expect((fetched.details as { attachments: Array<{ id: string; originalName: string; storedPath: string; mimeType: string; size: number }> }).attachments).toEqual([
      {
        id: 'skill-att-1',
        originalName: 'deploy.sh',
        storedPath: attFile,
        mimeType: 'text/x-shellscript',
        size: 22,
      },
    ])

    expect((await getSkillA.execute({})).isError).toBe(true)
    expect((await getSkillA.execute({ name: 'non-existent' })).isError).toBe(true)
    expect((await getSkillA.execute({ id: skillBId })).isError).toBe(true)
    expect((await getSkillA.execute({ id: skillId, name: 'other-skill' })).isError).toBe(true)

    // Cross-bot remove_skill fails cleanly.
    expect((await removeSkillA.execute({ id: skillBId })).isError).toBe(true)

    // Removing own skill by name cascades attachment DB/FTS rows and deletes stored file on disk.
    const removed = await removeSkillA.execute({ name: 'release-checklist' })
    expect(removed.isError).toBeUndefined()
    expect(removed.text).toContain('Removed skill "release-checklist"')
    expect(removedAtts).toEqual(['skill-att-1'])
    expect(db.getAttachment('bot-a', 'skill-att-1')).toBeNull()
    await expect(fs.stat(attFile)).rejects.toThrow()
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // Activity log audited both add_skill and remove_skill with bot attribution.
    const auditCalls = activityLog('bot')
    expect(auditCalls.some((e) => e.label.includes('Add skill') && e.ok)).toBe(true)
    expect(auditCalls.some((e) => e.label.includes('Remove skill') && e.ok)).toBe(true)
  })

  it('handles update_rule in-place updates, same-content no-ops, validation/duplicate/cross-bot errors, abort, read-only blocking, auditing, and MCP bridge exposure', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())
    for (const id of ['bot-a', 'bot-b']) {
      db.insertBot({
        id,
        name: id === 'bot-a' ? 'Bot Alpha' : 'Bot Beta',
        parentBotId: null,
        createdAt: 1000,
        updatedAt: 1000,
        about: '',
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: null,
        greeted: false,
        lastMessage: null,
        lastMessageAt: null,
        unread: 0,
      })
    }

    const knowledgeChanges: Array<{ botId: string; kind: string }> = []
    const rulesChanges: string[] = []
    const registry = new BotToolRegistry()
    registerRetrievalBotTools(registry, {
      getDb: () => db,
      onKnowledgeChanged: async (botId, kind) => {
        knowledgeChanges.push({ botId, kind })
      },
      onRulesChanged: async (botId) => {
        rulesChanges.push(botId)
      },
    })

    // Metadata, schema, and policy classification match FR-1 / FR-7 / TR-2.
    const entry = registry.get('update_rule')
    expect(entry).toMatchObject({
      category: 'retrieval',
      approval: 'none',
      mutating: true,
      readOnlySafe: false,
    })
    expect(registry.evaluatePolicy('update_rule', { id: 1, content: 'Prefer pnpm' }, { botId: 'bot-a' })).toMatchObject({
      decision: 'allow',
      category: 'retrieval',
      mutating: true,
    })
    const meta = (entry as { tool: BotTool }).tool
    expect(meta.parameters).not.toHaveProperty('properties.kind')
    expect(meta.parameters).toMatchObject({
      type: 'object',
      required: ['id', 'content'],
      additionalProperties: false,
      properties: {
        id: { type: 'integer', minimum: 1 },
        content: { type: 'string', minLength: 1 },
      },
    })
    expect(meta.description).toContain('list_rules')
    expect(meta.description).toContain('in place')
    expect(meta.description).toContain('stable cross-session rule-worthiness policy')
    expect(meta.promptSnippet).not.toContain('\n')

    const toolSetA = registry.buildSessionToolSet({ botId: 'bot-a', botName: 'Bot Alpha', homeDir: dir })
    const toolSetB = registry.buildSessionToolSet({ botId: 'bot-b', botName: 'Bot Beta', homeDir: dir })
    expect(toolSetA.activeTools).toContain('update_rule')
    expect(toolSetA.readOnlyTools).not.toContain('update_rule')
    expect(toolSetA.summarizeTool?.('update_rule', { id: 9, content: '  Prefer pnpm  ' })).toBe('#9: Prefer pnpm')

    const listA = toolSetA.customTools.find((t) => t.name === 'list_rules')!
    const updateA = toolSetA.customTools.find((t) => t.name === 'update_rule')!
    const updateB = toolSetB.customTools.find((t) => t.name === 'update_rule')!

    const ruleA1 = db.addRule('bot-a', { content: 'Use npm for scripts', sourceMessageId: 42, now: 1_000 }).rule
    const ruleA2 = db.addRule('bot-a', { content: 'Keep commits focused', sourceMessageId: 55, now: 2_000 }).rule
    const skillA = db.upsertKnowledge('bot-a', {
      kind: 'skill',
      name: 'lint-check',
      description: 'Run linters',
      content: 'Run eslint',
      now: 2_500,
    }).item
    const ruleB1 = db.addRule('bot-b', { content: 'Bot Beta rule', sourceMessageId: 99, now: 3_000 }).rule

    // 1. Validation rejections: missing/invalid/cross-bot/skill IDs and empty content.
    for (const badId of [undefined, 0, -3, 1.5, 'abc', 999999, ruleB1.id, skillA.id]) {
      const res = await updateA.execute({ id: badId, content: 'Valid replacement' })
      expect(res.isError, `bad id ${String(badId)}`).toBe(true)
      expect(res.details).toMatchObject({ updated: false })
    }
    for (const badContent of ['', '   \n\t  ', undefined, 123]) {
      const res = await updateA.execute({ id: ruleA1.id, content: badContent })
      expect(res.isError, `bad content ${String(badContent)}`).toBe(true)
      expect(res.details).toMatchObject({ updated: false })
    }
    expect(knowledgeChanges).toEqual([])
    expect(rulesChanges).toEqual([])
    expect(db.listRules('bot-b')[0].content).toBe('Bot Beta rule')
    expect(db.getKnowledge('bot-a', { id: skillA.id, kind: 'skill' })?.content).toBe('Run eslint')

    // 2. Duplicate collision with another rule on the same bot (normalized match) names conflicting #id and leaves both rows unchanged.
    const dupRes = await updateA.execute({ id: ruleA1.id, content: '  keep   commits focused!!!  ' })
    expect(dupRes.isError).toBe(true)
    expect(dupRes.text).toContain(`#${ruleA2.id}`)
    expect(dupRes.details).toMatchObject({ updated: false, id: ruleA1.id, conflictRuleId: ruleA2.id })
    expect(db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })?.content).toBe('Use npm for scripts')
    expect(db.getKnowledge('bot-a', { id: ruleA2.id, kind: 'rule' })?.content).toBe('Keep commits focused')
    expect(knowledgeChanges).toEqual([])
    expect(rulesChanges).toEqual([])

    // 3. Same normalized content is an idempotent no-op (no timestamp/content/FTS change, no callbacks).
    const beforeNoop = db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })!
    const noopRes = await updateA.execute({ id: ruleA1.id, content: '  use   npm for scripts.  ' })
    expect(noopRes.isError).toBeUndefined()
    expect(noopRes.text).toContain(`#${ruleA1.id}`)
    expect(noopRes.text.toLowerCase()).toContain('unchanged')
    expect(noopRes.details).toMatchObject({ updated: false, unchanged: true, pruned: 0, rule: { id: ruleA1.id } })
    const afterNoop = db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })!
    expect(afterNoop).toEqual(beforeNoop)
    expect(knowledgeChanges).toEqual([])
    expect(rulesChanges).toEqual([])

    // 4. Aborted signal returns Aborted without mutating SQLite.
    const aborted = new AbortController()
    aborted.abort()
    const abortRes = await updateA.execute({ id: ruleA1.id, content: 'Should not apply' }, aborted.signal)
    expect(abortRes.details).toMatchObject({ aborted: true })
    expect(db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })?.content).toBe('Use npm for scripts')
    expect(knowledgeChanges).toEqual([])

    // 5. Real update: trims content, preserves id/createdAt/sourceMessageId, updates updatedAt/lastUsedAt, updates FTS, triggers callbacks & audit.
    const updatedRes = await updateA.execute({ id: ruleA1.id, content: '   Use pnpm for all workspace scripts   ' })
    expect(updatedRes.isError).toBeUndefined()
    expect(updatedRes.text).toBe(`Updated rule #${ruleA1.id}: Use pnpm for all workspace scripts`)
    expect(updatedRes.details).toMatchObject({
      updated: true,
      pruned: 0,
      rule: {
        id: ruleA1.id,
        content: 'Use pnpm for all workspace scripts',
        sourceMessageId: 42,
        createdAt: 1_000,
      },
    })
    const updatedRule = (updatedRes.details as { rule: { updatedAt: number; lastUsedAt: number } }).rule
    expect(updatedRule.updatedAt).toBeGreaterThan(1_000)
    expect(updatedRule.lastUsedAt).toBeGreaterThan(1_000)
    expect(knowledgeChanges).toEqual([{ botId: 'bot-a', kind: 'rule' }])
    expect(rulesChanges).toEqual(['bot-a'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // FTS matches new content and no longer matches removed content; list_rules remains read-only (no callbacks).
    const listedNew = await listA.execute({ query: 'pnpm workspace' })
    expect(listedNew.text).toContain(`#${ruleA1.id} Use pnpm for all workspace scripts`)
    const listedOld = await listA.execute({ query: 'npm' })
    expect(listedOld.text).toContain('No saved rules matched')
    expect(knowledgeChanges).toHaveLength(1)
    expect(rulesChanges).toHaveLength(1)

    // Cross-bot isolation: Bot Beta can update its own rule to the exact same text as Bot Alpha's rule.
    const betaRes = await updateB.execute({ id: ruleB1.id, content: 'Use pnpm for all workspace scripts' })
    expect(betaRes.isError).toBeUndefined()
    expect(betaRes.text).toBe(`Updated rule #${ruleB1.id}: Use pnpm for all workspace scripts`)

    // Activity log audited update_rule under scope: 'bot' with bot attribution.
    const botAudits = activityLog('bot')
    expect(
      botAudits.some(
        (entry) =>
          entry.botId === 'bot-a' &&
          entry.label.includes('Bot Alpha') &&
          entry.label.includes('Update rule') &&
          entry.ok,
      ),
    ).toBe(true)

    // 6. Real piBackend read-only mode blocks update_rule even if model emits a tool call, leaving SQLite untouched.
    let readOnlyToolNames: string[] = []
    let readOnlyToolResultText = ''
    let readOnlyStep = 0
    const fakeAi = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => {
        raw += String(c)
      })
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          tools?: Array<{ function?: { name?: string } }>
          messages?: Array<{ role?: string; content?: unknown }>
        }
        if (readOnlyStep === 0) {
          readOnlyStep = 1
          readOnlyToolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-ro-update',
                          type: 'function',
                          function: {
                            name: 'update_rule',
                            arguments: JSON.stringify({ id: ruleA1.id, content: 'MUTATED IN READONLY' }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        const toolMsg = (body.messages ?? []).filter((m) => m.role === 'tool').at(-1)
        readOnlyToolResultText = typeof toolMsg?.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg?.content ?? '')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Blocked.' }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
      })
    })
    await new Promise<void>((resolve) => fakeAi.listen(0, '127.0.0.1', resolve))
    closeables.push(() => new Promise<void>((resolve) => fakeAi.close(() => resolve())))
    const aiPort = (fakeAi.address() as { port: number }).port

    const piBackend = createPiBackend({
      agentDir: () => path.join(dir, 'agent-runtime'),
      initialSettings: {
        providers: [
          {
            id: 'standin-ro',
            kind: 'custom',
            name: 'Stand-in RO',
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${aiPort}/v1`,
            apiKey: 'test-key',
            enabled: true,
            models: [{ id: 'ro-model', name: 'RO Model', images: false, reasoning: false }],
          },
        ],
        defaultModel: { provider: 'standin-ro', id: 'ro-model' },
        chatModel: { provider: 'standin-ro', id: 'ro-model' },
        chatDisabledModels: [],
      },
    })
    closeables.push(() => piBackend.shutdown())
    const roSession = await piBackend.createChatSession({
      cwd: dir,
      preferredModel: { provider: 'standin-ro', id: 'ro-model' },
      includeGitTool: false,
      toolSet: toolSetA,
      customTools: toolSetA.customTools,
      readOnly: true,
      beforeToolCall: async () => undefined,
    })
    closeables.push(() => roSession.dispose())
    await new Promise<void>((resolve, reject) => {
      const unsub = roSession.subscribe((ev) => {
        if (ev.type === 'settled') {
          unsub()
          resolve()
        }
      })
      roSession.prompt('Try to update rule').catch(reject)
    })
    expect(readOnlyToolNames).not.toContain('update_rule')
    expect(readOnlyToolNames).toContain('list_rules')
    expect(readOnlyToolResultText).toMatch(/not available in read-only mode|not found|error/i)
    expect(db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })?.content).toBe('Use pnpm for all workspace scripts')

    // 7. CLI MCP bridge exposes update_rule via tools/list and executes it through shared BotToolRegistry.
    const bridge = createBotMcpBridgeServer()
    closeables.push(() => bridge.close())
    const binding = await bridge.registerSession({
      botId: 'bot-a',
      getBotName: () => 'Bot Alpha',
      homeDir: dir,
      registry,
      getProfileIdentity: () => ({
        profileId: 'default',
        profileName: 'Default',
        authorName: 'Test User',
        email: 'test@example.com',
      }),
      emit: () => undefined,
    })
    const listResp = await fetch(binding.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${binding.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string; inputSchema: unknown }> } }
    const mcpUpdateRule = listJson.result.tools.find((t) => t.name === 'update_rule')
    expect(mcpUpdateRule).toBeDefined()
    expect(mcpUpdateRule?.inputSchema).toMatchObject({
      type: 'object',
      required: ['id', 'content'],
    })

    const callResp = await fetch(binding.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${binding.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'update_rule',
          arguments: { id: ruleA1.id, content: 'Updated through MCP bridge' },
        },
      }),
    })
    const callJson = (await callResp.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    expect(callJson.result.isError).toBeFalsy()
    expect(callJson.result.content[0]?.text).toBe(`Updated rule #${ruleA1.id}: Updated through MCP bridge`)
    expect(db.getKnowledge('bot-a', { id: ruleA1.id, kind: 'rule' })?.content).toBe('Updated through MCP bridge')
  })
})
