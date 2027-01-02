import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  toolSummary,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentTranscript,
} from '../src/shared/agentChat'
import {
  BOT_RULE_MAX_PER_BOT,
  BOT_RULE_PROMPT_MAX_TOKENS,
  BOT_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_SKILL_PROMPT_MAX_ITEMS,
  BOT_SKILL_PROMPT_MAX_TOKENS,
  EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS,
  LIBRARY_SKILL_DESCRIPTION_MAX_CHARS,
  BOT_RESUME_COMPACTION_INSTRUCTIONS,
  botInitials,
  botMessagePreview,
  botNameError,
  DEFAULT_BOT_PROACTIVE_IDLE_COMPACT,
  DEFAULT_BOT_SHOW_THINKING_AND_TOOLS,
  DEFAULT_BOT_RESUME_COMPACT_IDLE_MS,
  DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS,
  defaultBotSettings,
  estimatePromptTokens,
  evaluateResumeCompaction,
  formatOriginPrompt,
  formatQuotedPrompt,
  isValidBotId,
  makeQuoteExcerpt,
  normalizeBotSettings,
  normalizeSkillDescription,
  parseBotAgentsMd,
  parseBotSettingsJson,
  parseMessageQuote,
  renderBotAgentsMd,
  renderBotRulesSection,
  renderBotSkillsSection,
  renderBotTurnInstructions,
  serializeBotSettingsJson,
  skillDescriptionError,
  validateSkillDescription,
  type BotCompactionResult,
  type MessageQuote,
} from '../src/shared/bots'
import { DEFAULT_BOTS_SETTINGS, DEFAULT_SETTINGS, sanitizeUserContextNameForPrompt } from '../src/shared/settings'
import type { AiSettings, AppEvents } from '../src/shared/types'
import type {
  AgentChatSessionEvent,
  AgentChatSessionHandle,
  AgentSessionContextStats,
  AiBackend,
  CreateChatSessionOptions,
} from '../src/main/aiBackend'
import { activityLog } from '../src/main/activity'
import { createBotsApi } from '../src/main/bots'
import { createAttachmentBotTools } from '../src/main/botAttachmentTools'
import { createMessageBotTool, createPostTeamMessageTool } from '../src/main/botCommunication'
import { createOpenGitBotTools, type CreateOpenGitBotToolsOptions } from '../src/main/botOpenGitTools'
import { BOTS_MIGRATIONS, BOTS_SCHEMA_VERSION, buildFtsQueries, openBotsDb } from '../src/main/botsDb'
import { createSubBotTools } from '../src/main/botSubBots'
import type { BotTool } from '../src/main/botToolRegistry'
import { createBotSessionTools, createRetrievalBotTools, parseIsoDateBound } from '../src/main/botTools'
import { migrateDatabase } from '../src/main/db/migrator'
import { configureSqliteConnection, hasColumn, openSqliteConnection } from '../src/main/db/sqlite'
import { createPiBackend, forwardAgentSessionEvent } from '../src/main/piBackend'

const require = createRequire(import.meta.url)

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = 'opengit-bots-unit-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const TEST_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in Model',
  images: false,
  reasoning: true,
  reasoningLevels: ['off', 'low', 'medium', 'high'],
}

const ALT_MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'alt-model',
  name: 'Alt Model',
  images: false,
}

function createFakeBackend(options: {
  models?: AgentModelInfo[]
  getContextStats?: (sessionOptions: CreateChatSessionOptions) => AgentSessionContextStats
  onCompact?: (
    customInstructions: string | undefined,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<BotCompactionResult> | BotCompactionResult
  onPrompt?: (
    prompt: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
  onSteer?: (
    message: string,
    emit: (event: AgentChatSessionEvent) => void,
    sessionOptions: CreateChatSessionOptions,
  ) => Promise<void> | void
} = {}) {
  const createdSessions: CreateChatSessionOptions[] = []
  const receivedPrompts: Array<{ sessionId?: string; message: string }> = []
  const steerCalls: Array<{ sessionId?: string; message: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }> = []
  const clearQueueCalls: Array<string | undefined> = []
  const compactCalls: Array<{ sessionId?: string; customInstructions?: string }> = []
  const callLog: string[] = []
  const models = options.models ?? [TEST_MODEL, ALT_MODEL]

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
    async resolveModel(preferred) {
      if (preferred) {
        return models.find((m) => m.provider === preferred.provider && m.id === preferred.id) ?? models[0] ?? null
      }
      return models[0] ?? null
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
      let currentModel =
        (sessionOptions.preferredModel
          ? models.find((m) => m.provider === sessionOptions.preferredModel!.provider && m.id === sessionOptions.preferredModel!.id)
          : undefined) ??
        models[0] ??
        null
      let currentEffort = sessionOptions.reasoningEffort ?? 'medium'
      let streaming = false
      let alreadyCompacted = false
      let hasHistory = Boolean(sessionOptions.sessionFile && existsSync(sessionOptions.sessionFile))
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of listeners) listener(event)
      }
      const sessionFile =
        sessionOptions.sessionFile ??
        (sessionOptions.sessionDir
          ? path.join(sessionOptions.sessionDir, `2026-12-20T00-00-00-000Z_${sessionOptions.sessionId ?? 'session'}.jsonl`)
          : undefined)

      if (sessionFile && !existsSync(sessionFile)) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
      }

      const handle: AgentChatSessionHandle = {
        get model() {
          return currentModel
        },
        get reasoningEffort() {
          return currentEffort
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionFile
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        async prepareAttachments() {
          return { text: '', images: [], shown: [] }
        },
        getContextStats() {
          if (options.getContextStats) return options.getContextStats(sessionOptions)
          return { estimatedTokens: hasHistory ? 1_000 : 0, alreadyCompacted, hasHistory }
        },
        async prompt(message) {
          streaming = true
          callLog.push(`prompt:${message}`)
          receivedPrompts.push({ sessionId: sessionOptions.sessionId, message })
          if (sessionFile) {
            await fs.appendFile(sessionFile, `${JSON.stringify({ type: 'message', text: message })}\n`, 'utf8')
          }
          try {
            if (options.onPrompt) {
              await options.onPrompt(message, emit, sessionOptions)
            } else {
              emit({ type: 'text', delta: `Echo: ${message}` })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
            }
          } finally {
            hasHistory = true
            alreadyCompacted = false
            streaming = false
          }
        },
        async steer(message, images) {
          callLog.push(`steer:${message}`)
          steerCalls.push({ sessionId: sessionOptions.sessionId, message, images })
          if (options.onSteer) {
            await options.onSteer(message, emit, sessionOptions)
          }
        },
        clearQueue() {
          callLog.push('clearQueue')
          clearQueueCalls.push(sessionOptions.sessionId)
        },
        async abort() {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        async compact(customInstructions) {
          callLog.push(`compact:${customInstructions ?? ''}`)
          compactCalls.push({ sessionId: sessionOptions.sessionId, customInstructions })
          if (options.onCompact) {
            const result = await options.onCompact(customInstructions, emit, sessionOptions)
            alreadyCompacted = true
            return result
          }
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~2k → ~500 tokens).' })
          alreadyCompacted = true
          return { summary: `Summary (${customInstructions ?? 'default'})`, tokensBefore: 2000, estimatedTokensAfter: 500 }
        },
        async setModel(provider, id) {
          const found = models.find((m) => m.provider === provider && m.id === id)
          if (!found) throw new Error(`Unknown model ${provider}/${id}`)
          currentModel = found
          return found
        },
        async syncModel(preferred) {
          currentModel =
            (preferred ? models.find((m) => m.provider === preferred.provider && m.id === preferred.id) : undefined) ??
            models[0] ??
            null
        },
        setReasoningEffort(effort) {
          currentEffort = effort
          return currentEffort
        },
        setReadOnly() {},
        dispose() {
          listeners.clear()
        },
      }
      return handle
    },
    shutdown() {},
  }

  return { backend, createdSessions, receivedPrompts, steerCalls, clearQueueCalls, compactCalls, callLog }
}

/** Minimal OpenAI-compatible SSE server for testing real `createPiBackend` session persistence. */
async function startFakeOpenAiServer(
  reply: (body: { messages?: Array<{ role: string; content: unknown }>; reasoning_effort?: unknown }) => string | { status: number; error: string },
) {
  const requests: Array<{ messages?: Array<{ role: string; content: unknown }>; reasoning_effort?: unknown }> = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role: string; content: unknown }>
        reasoning_effort?: unknown
      }
      requests.push(body)
      const outcome = reply(body)
      if (typeof outcome !== 'string') {
        res.writeHead(outcome.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: outcome.error, type: 'invalid_request_error' } }))
        return
      }
      const answer = outcome
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk1 = {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'stand-in',
        choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }],
      }
      const chunk2 = {
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'stand-in',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`)
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as { port: number }
  const url = `http://127.0.0.1:${address.port}/v1`
  closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { url, requests }
}

describe('AGENTS.md generation and parsing round-trip', () => {
  it('round-trips frontmatter, identity intro, home-folder note, ## About, and ## Chat history', () => {
    const homeDir = '/tmp/profile/bots/reviewer-a1b2c3'
    const rendered = renderBotAgentsMd({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      createdAt: Date.UTC(2026, 11, 20, 12, 0, 0),
      homeDir,
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      about: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })

    expect(rendered).toContain('id: reviewer-a1b2c3')
    expect(rendered).toContain('name: Reviewer')
    expect(rendered).toContain('created: 2026-12-20')
    expect(rendered).toContain('model: { provider: anthropic, id: claude-sonnet-4-5 }')
    expect(rendered).not.toContain('\nprofile:')
    expect(rendered).not.toContain('\nabout:')
    expect(rendered).not.toContain('## Profile')
    expect(rendered).toContain('You are "Reviewer", a persistent AI assistant inside opengit.')
    expect(rendered).toContain(`Your dedicated home folder is ${homeDir}.`)
    expect(rendered).not.toContain('You are not tied to a Git repository')
    expect(rendered).toContain('\n\n## About\n\n# Role\n\nReview changes carefully.')
    expect(rendered).toContain('\n\n## Chat history\n\nYour conversation history is stored in the `chat-history.jsonl` file in your home folder.')
    expect(rendered).toContain('\n\n## Conversation history and rules\n\n')
    expect(rendered).toContain('Older turns may be summarized to keep context compact')
    expect(rendered).toContain('bot_search_history')
    expect(rendered).toContain('bot_read_message')
    expect(rendered).toContain('add_rule')
    expect(rendered).toContain('list_rules')
    expect(rendered).toContain('update_rule')
    expect(rendered).toContain('remove_rule')
    expect(rendered).toContain('stable cross-session context only')
    expect(rendered).toContain('preferences, standing instructions, enduring constraints/conventions, recurring entities, reference facts')
    expect(rendered).toContain('concise, standalone statements')
    expect(rendered).toContain('future unrelated sessions')
    expect(rendered).toContain('issues/docs/attachments')
    expect(rendered).toContain('never specs, plans, acceptance criteria, open questions, deliberation, or task details (skip if unsure)')
    expect(rendered).toContain('Listed under `## Rules`; revise in place (`list_rules`/`update_rule`) or delete (`remove_rule`).')
    expect(rendered).toContain('listed under `## Skills`')
    expect(rendered).toContain('`get_skill`')
    expect(rendered).toContain('`list_skills`')
    expect(rendered).toContain('`add_skill`')
    expect(rendered).toContain('`remove_skill`')
    expect(rendered).not.toContain('never listed in this file')
    expect(rendered).not.toContain('remember durable context')
    expect(rendered).not.toContain('project decisions')

    // Resume compaction instructions align with the same rule policy.
    expect(BOT_RESUME_COMPACTION_INSTRUCTIONS).toContain('stable cross-session context')
    expect(BOT_RESUME_COMPACTION_INSTRUCTIONS).toContain('user preferences, standing instructions, enduring constraints or conventions, recurring entities, and reference facts')
    expect(BOT_RESUME_COMPACTION_INSTRUCTIONS).toContain('Do not preserve feature/issue specs, acceptance criteria, implementation plans, open questions, deliberation notes, or one-off task details as rules.')
    expect(BOT_RESUME_COMPACTION_INSTRUCTIONS).not.toContain('decisions')
    expect(BOT_RESUME_COMPACTION_INSTRUCTIONS).not.toContain('durable rules')
    expect(rendered).toContain('\n\n## Attachments\n\n')
    expect(rendered).toContain('`attachments/` in your home folder')
    expect(rendered).toContain('<attachments-manifest>')
    expect(rendered).toContain('Document text is never auto-inlined unless it is a small plain-text file')
    expect(rendered).toContain('\n\n## Bot-to-bot messaging\n\n')
    expect(rendered).toContain('respond_to_message')
    expect(rendered).toContain('noResponse')
    expect(rendered).toContain('post_team_message')
    expect(rendered).toContain('message_bot')
    expect(rendered).toContain('\n\n## Team & sub-bots\n\n')
    expect(rendered).toContain('get_bot')
    expect(rendered).toContain('bot.turn.settled')
    expect(rendered).toContain('read_team')
    expect(rendered).toContain('\n\n## OpenGit tools\n\n')
    expect(rendered).toContain('list_repositories')
    expect(rendered).toContain('\n\n## Scheduled routines\n\n')
    expect(rendered).toContain('complete_routine')

    // Per-tool usage prose lives in BotTool descriptions/snippets, not AGENTS.md.
    expect(rendered).not.toContain('bot_read_attachment')
    expect(rendered).not.toContain('bot_attachment_add')
    expect(rendered).not.toContain('bot_attachment_delete')
    expect(rendered).toContain('list_bot_templates')
    expect(rendered).toContain('create_bot')
    expect(rendered).not.toContain('list_bots')
    expect(rendered).not.toContain('bot_status')
    expect(rendered).not.toContain('stop_bot')
    expect(rendered).not.toContain("scope: 'peers'")
    expect(rendered).not.toContain('hop limit')
    expect(rendered).not.toContain('only inspect or stop your own descendants')
    expect(rendered).not.toContain('OpenGit action tools')
    expect(rendered).not.toContain('stage and commit changes')
    expect(rendered).not.toContain('Available peer bots:')
    expect(rendered).not.toContain('Your child bots:')
    expect(rendered).not.toContain('approval required')
    expect(rendered).not.toContain('approval-gated')
    expect(rendered).not.toContain('prompt for approval')
    expect(rendered.toLowerCase()).not.toContain('sqlite')
    expect(rendered.toLowerCase()).not.toContain('database')

    // Guidance sections stay concise (~200-275 words total).
    const guidanceStart = rendered.indexOf('## Conversation history and rules')
    const guidanceWords = rendered
      .slice(guidanceStart)
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)

    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'reviewer-a1b2c3',
      name: 'Reviewer',
      created: '2026-12-20',
      model: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
      about: '# Role\n\nReview changes carefully.\n\n- Check edge cases\n- Keep feedback concise',
    })
  })

  it('omits model when null, handles empty about, stops before sibling ## sections, and parses legacy ## Profile', () => {
    const rendered = renderBotAgentsMd({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      createdAt: Date.UTC(2026, 11, 20),
      model: null,
      about: 'Be direct.',
    })
    expect(rendered).not.toContain('\nmodel:')
    expect(rendered).not.toContain('\nprofile:')
    expect(rendered).not.toContain('\nabout:')
    expect(rendered).toContain('\n\n## About\n\nBe direct.\n\n## About the user\n\n')
    expect(rendered).toContain('\n\n## Chat history\n')
    const parsed = parseBotAgentsMd(rendered)
    expect(parsed).toEqual({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      created: '2026-12-20',
      model: null,
      about: 'Be direct.',
    })

    // Backward-compatible parsing of legacy `## Profile` AGENTS.md files.
    const legacyRendered = rendered.replace('\n\n## About\n\n', '\n\n## Profile\n\n')
    expect(parseBotAgentsMd(legacyRendered)).toEqual({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      created: '2026-12-20',
      model: null,
      about: 'Be direct.',
    })

    const emptyRendered = renderBotAgentsMd({
      id: 'empty-001122',
      name: 'Empty',
      createdAt: Date.UTC(2026, 11, 20),
      homeDir: '/tmp/profile/bots/empty-001122',
      model: null,
      about: '',
      userContext: { name: 'Ada', timezone: 'UTC' },
    })
    expect(emptyRendered).not.toContain('\n## About\n')
    expect(emptyRendered).not.toContain('## Profile')
    expect(emptyRendered).toContain('\n\n## About the user\n\n- Name: Ada\n- Timezone: UTC\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n')
    expect(parseBotAgentsMd(emptyRendered).about).toBe('')

    const withSibling = rendered.replace('## Chat history', '## Rules\n\n- Never commit secrets.\n\n## Chat history')
    expect(parseBotAgentsMd(withSibling).about).toBe('Be direct.')

    // Rules are appended after ## OpenGit tools when present, and omitted when empty.
    expect(rendered).not.toContain('\n## Rules\n')
    const withRules = renderBotAgentsMd({
      id: 'bot-ff00aa',
      name: 'QA: "true" #1',
      createdAt: Date.UTC(2026, 11, 20),
      model: null,
      about: 'Be direct.',
      rules: [{ content: 'Prefer pnpm over npm.' }, { content: 'Keep diffs minimal.' }],
    })
    expect(withRules).toContain('\n\n## Rules\n\n- Prefer pnpm over npm.\n- Keep diffs minimal.\n')
    expect(withRules.indexOf('\n## OpenGit tools\n')).toBeLessThan(withRules.indexOf('\n## Rules\n'))
    expect(parseBotAgentsMd(withRules).about).toBe('Be direct.')
  })

  it('renders ## About the user after ## About and before ## Chat history with optional name, required IANA timezone, optional free-form aboutMe, and sub-bot support', () => {
    const withName = renderBotAgentsMd({
      id: 'bot-aabbcc',
      name: 'Planner',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Help plan releases.',
      userContext: { name: '  Ada\nLovelace  ', timezone: 'America/New_York', aboutMe: '' },
    })
    const expectedWithName = [
      '## About the user',
      '',
      '- Name: Ada Lovelace',
      '- Timezone: America/New_York',
      '- Interpret dates and times in this timezone unless the user specifies another.',
    ].join('\n')
    expect(withName).toContain(`\n\n## About\n\nHelp plan releases.\n\n${expectedWithName}\n\n## Chat history\n`)
    expect(withName).not.toMatch(/UTC[+-]\d|GMT[+-]\d/i)
    expect(parseBotAgentsMd(withName).about).toBe('Help plan releases.')

    // Blank / whitespace-only aboutMe produces byte-for-byte identical output to omitted aboutMe.
    const withWhitespaceAbout = renderBotAgentsMd({
      id: 'bot-aabbcc',
      name: 'Planner',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Help plan releases.',
      userContext: { name: 'Ada Lovelace', timezone: 'America/New_York', aboutMe: '   \r\n\t  ' },
    })
    expect(withWhitespaceAbout).toBe(withName)

    // Non-empty aboutMe appends verbatim normalized Markdown after the timezone bullet and before ## Chat history.
    const withAboutMe = renderBotAgentsMd({
      id: 'bot-aabbcc',
      name: 'Planner',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Help plan releases.',
      userContext: {
        name: 'Ada Lovelace',
        timezone: 'America/New_York',
        aboutMe: '  Staff engineer working on distributed systems.\r\n\r\n- Prefer terse diffs\r- Avoid emojis\u0000  ',
      },
    })
    const expectedWithAboutMe = [
      '## About the user',
      '',
      '- Name: Ada Lovelace',
      '- Timezone: America/New_York',
      '- Interpret dates and times in this timezone unless the user specifies another.',
      '',
      'Staff engineer working on distributed systems.',
      '',
      '- Prefer terse diffs',
      '- Avoid emojis',
    ].join('\n')
    expect(withAboutMe).toContain(`\n\n## About\n\nHelp plan releases.\n\n${expectedWithAboutMe}\n\n## Chat history\n`)
    expect(parseBotAgentsMd(withAboutMe).about).toBe('Help plan releases.')

    // Markdown headings inside userContext.aboutMe (including ## About / ## Profile) never corrupt parseBotAgentsMd,
    // even when the bot itself has an empty ## About section.
    const emptyBotWithHeadingsInUserAbout = renderBotAgentsMd({
      id: 'bot-head01',
      name: 'Empty Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: '',
      userContext: {
        name: '',
        timezone: 'UTC',
        aboutMe: '## About\n\nUser bio heading\n\n## Profile\n\nAnother heading',
      },
    })
    expect(emptyBotWithHeadingsInUserAbout).toContain(
      '## About the user\n\n- Timezone: UTC\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## About\n\nUser bio heading\n\n## Profile\n\nAnother heading\n\n## Chat history\n',
    )
    expect(parseBotAgentsMd(emptyBotWithHeadingsInUserAbout).about).toBe('')

    // Blank name omits the Name bullet while keeping Timezone, interpretation bullet, and optional aboutMe.
    const blankName = renderBotAgentsMd({
      id: 'bot-ddeeff',
      name: 'Helper',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'General assistant.',
      userContext: { name: '   ', timezone: 'UTC' },
    })
    const expectedBlankName = [
      '## About the user',
      '',
      '- Timezone: UTC',
      '- Interpret dates and times in this timezone unless the user specifies another.',
    ].join('\n')
    expect(blankName).toContain(`\n\n## About\n\nGeneral assistant.\n\n${expectedBlankName}\n\n## Chat history\n`)
    expect(blankName).not.toContain('- Name:')
    expect(parseBotAgentsMd(blankName).about).toBe('General assistant.')

    // Sub-bots also receive ## About the user (including aboutMe) and round-trip ## About cleanly.
    const subBot = renderBotAgentsMd({
      id: 'bot-sub111',
      name: 'Child Worker',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Focused child worker.',
      parentBotId: 'bot-aabbcc',
      parentBotName: 'Planner',
      userContext: {
        name: 'Ada',
        timezone: 'Europe/London',
        aboutMe: 'Prefer strict TypeScript and small PRs.',
      },
    })
    expect(subBot).toContain(
      '\n\n## About the user\n\n- Name: Ada\n- Timezone: Europe/London\n- Interpret dates and times in this timezone unless the user specifies another.\n\nPrefer strict TypeScript and small PRs.\n\n## Chat history\n',
    )
    expect(parseBotAgentsMd(subBot)).toEqual({
      id: 'bot-sub111',
      name: 'Child Worker',
      created: '2026-12-20',
      parentBotId: 'bot-aabbcc',
      model: null,
      about: 'Focused child worker.',
    })

    // Guidance word count remains concise (<= 275 words) and unaffected by aboutMe.
    const guidanceStart = withAboutMe.indexOf('## Conversation history and rules')
    const guidanceWords = withAboutMe.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)
  })

  it('renders optional custom section in frontmatter and identity intro, inherits for sub-bots, escapes special characters, and parses legacy files without section', () => {
    // 1. Top-level bot in a custom section
    const grouped = renderBotAgentsMd({
      id: 'bot-rel001',
      name: 'Release Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Coordinates releases.',
      section: 'Release Engineering',
    })
    expect(grouped).toContain('\nsection: Release Engineering\n')
    expect(grouped).toContain(
      'You are "Release Bot", a persistent AI assistant inside opengit. You belong to the "Release Engineering" section.',
    )
    expect(parseBotAgentsMd(grouped)).toEqual({
      id: 'bot-rel001',
      name: 'Release Bot',
      created: '2026-12-20',
      section: 'Release Engineering',
      model: null,
      about: 'Coordinates releases.',
    })
    // Static guidance word budget remains within limit.
    const guidanceStart = grouped.indexOf('## Conversation history and rules')
    const guidanceWords = grouped.slice(guidanceStart).trim().split(/\s+/).filter(Boolean)
    expect(guidanceWords.length).toBeLessThanOrEqual(275)

    // 2. Ungrouped / null / blank section omits frontmatter field and intro sentence
    for (const blank of [undefined, null, '', '   ', '\n\t']) {
      const ungrouped = renderBotAgentsMd({
        id: 'bot-ung001',
        name: 'Solo Bot',
        createdAt: Date.UTC(2026, 11, 20),
        about: 'General helper.',
        section: blank,
      })
      expect(ungrouped).not.toContain('\nsection:')
      expect(ungrouped).not.toContain('You belong to the')
      expect(ungrouped).toContain('You are "Solo Bot", a persistent AI assistant inside opengit.\n')
      expect(parseBotAgentsMd(ungrouped)).toEqual({
        id: 'bot-ung001',
        name: 'Solo Bot',
        created: '2026-12-20',
        model: null,
        about: 'General helper.',
      })
    }

    // 3. Sub-bot with inherited custom section keeps parent frontmatter & identity note unchanged
    const groupedSub = renderBotAgentsMd({
      id: 'bot-sub222',
      name: 'Release Helper',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Assists with changelogs.',
      parentBotId: 'bot-rel001',
      parentBotName: 'Release Bot',
      section: 'Release Engineering',
    })
    expect(groupedSub).toContain('\nparent: bot-rel001\nsection: Release Engineering\n')
    expect(groupedSub).toContain(
      'You are "Release Helper", a persistent AI assistant inside opengit. You belong to the "Release Engineering" section.',
    )
    expect(groupedSub).toContain(
      'You are a team member (sub-bot) of team leader "Release Bot" (id: bot-rel001). Direct-message your team leader or top-level peers (`message_bot`/`respond_to_message`); use `post_team_message`/`read_team` for team communication.',
    )
    expect(parseBotAgentsMd(groupedSub)).toEqual({
      id: 'bot-sub222',
      name: 'Release Helper',
      created: '2026-12-20',
      parentBotId: 'bot-rel001',
      section: 'Release Engineering',
      model: null,
      about: 'Assists with changelogs.',
    })

    // 4. YAML/quote-safe section names round-trip cleanly without breaking YAML or intro quotes
    const trickyNames = [
      'Ops: "Prod" #1',
      'Back\\slash & "Quotes"',
      'true',
      'null',
      '42',
      '2026-12-20',
      '~',
      'x'.repeat(60),
    ]
    for (const tricky of trickyNames) {
      const rendered = renderBotAgentsMd({
        id: 'bot-tricky1',
        name: 'Tricky',
        createdAt: Date.UTC(2026, 11, 20),
        about: 'Handles edge cases.',
        section: tricky,
      })
      const parsed = parseBotAgentsMd(rendered)
      expect(parsed.section).toBe(tricky)
      expect(parsed.about).toBe('Handles edge cases.')
    }
    const quotedRendered = renderBotAgentsMd({
      id: 'bot-quote1',
      name: 'Quoter',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'About text.',
      section: 'Back\\slash & "Quotes"',
    })
    expect(quotedRendered).toContain('You belong to the "Back\\\\slash & \\"Quotes\\"" section.')

    // 5. Embedded line breaks and Markdown heading injection are collapsed to safe single-line text
    const injected = renderBotAgentsMd({
      id: 'bot-safe01',
      name: 'Safe Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Real about text.',
      section: 'Release\n## About\r\n---\n### Fake',
    })
    expect(injected).not.toContain('\n## About\r')
    expect(injected).not.toContain('\n### Fake')
    expect(injected).toContain('You belong to the "Release ## About --- ### Fake" section.')
    const parsedInjected = parseBotAgentsMd(injected)
    expect(parsedInjected.section).toBe('Release ## About --- ### Fake')
    expect(parsedInjected.about).toBe('Real about text.')

    // 6. Legacy AGENTS.md without `section` frontmatter parses cleanly
    const legacyNoSection = [
      '---',
      'id: bot-legacy1',
      'name: Legacy Bot',
      'created: 2026-12-20',
      '---',
      '',
      'You are "Legacy Bot", a persistent AI assistant inside opengit.',
      '',
      '## About',
      '',
      'Legacy instructions.',
      '',
    ].join('\n')
    const parsedLegacy = parseBotAgentsMd(legacyNoSection)
    expect(parsedLegacy).toEqual({
      id: 'bot-legacy1',
      name: 'Legacy Bot',
      created: '2026-12-20',
      model: null,
      about: 'Legacy instructions.',
    })
    expect('section' in parsedLegacy).toBe(false)
  })

  it('keeps per-turn instructions limited to active-turn origin blocks with no rules or static guidance', () => {
    const emptyPrompt = renderBotTurnInstructions()
    expect(emptyPrompt).toBe('')
    expect(emptyPrompt).not.toContain('You are "')
    expect(emptyPrompt).not.toContain('dedicated home folder')
    expect(emptyPrompt).not.toContain('chat-history.jsonl')
    expect(emptyPrompt).not.toContain('## Conversation history and rules')
    expect(emptyPrompt).not.toContain('## Attachments')
    expect(emptyPrompt).not.toContain('## Bot-to-bot messaging')
    expect(emptyPrompt).not.toContain('## Team & sub-bots')
    expect(emptyPrompt).not.toContain('## OpenGit tools')
    expect(emptyPrompt).not.toContain('## Rules')

    const dynamicPrompt = renderBotTurnInstructions({
      activeBotOrigin: { botId: 'peer-1', botName: 'Peer', hops: 1, maxHops: 5 },
    })
    expect(dynamicPrompt).toContain('## Active turn: replying to a bot-origin message')
    expect(dynamicPrompt).not.toContain('## Rules')
    expect(dynamicPrompt).not.toContain('## Conversation history and rules')
    expect(dynamicPrompt).not.toContain('## Attachments')
    expect(dynamicPrompt).not.toContain('## Bot-to-bot messaging')
    expect(dynamicPrompt).not.toContain('## Team & sub-bots')
    expect(dynamicPrompt).not.toContain('## OpenGit tools')
  })

  it('carries dropped per-tool nuances in BotTool descriptions and keeps promptSnippets one-line', () => {
    const unusedDb = () => {
      throw new Error('unused')
    }
    const openGitStub = {} as unknown as CreateOpenGitBotToolsOptions
    const allTools: BotTool[] = [
      ...createRetrievalBotTools({ getDb: unusedDb }),
      ...createAttachmentBotTools({
        getDb: unusedDb,
        getHomeDir: () => '/tmp/bot',
        activeModelSupportsImages: () => true,
      }),
      createMessageBotTool({
        dispatchMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      }),
      createPostTeamMessageTool({
        postTeamMessage: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      }),
      ...createSubBotTools({
        maxDepth: 2,
        createSubBot: async () => ({ ok: false, code: 'error', reason: 'unused' }),
        getBotStatus: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
        listBots: async () => ({ ok: true, bots: [] }),
        stopSubBot: async () => ({ ok: false, code: 'not_found', reason: 'unused' }),
      }),
      ...createOpenGitBotTools(openGitStub),
    ]

    const byName = new Map(allTools.map((tool) => [tool.name, tool]))
    const toolOf = (name: string): BotTool => {
      const tool = byName.get(name)
      expect(tool, `expected tool ${name}`).toBeDefined()
      return tool!
    }

    // Every registered tool keeps a non-empty description and a single-line promptSnippet.
    for (const tool of allTools) {
      expect(tool.description.trim().length, `${tool.name} description`).toBeGreaterThan(0)
      expect(tool.promptSnippet?.trim().length ?? 0, `${tool.name} promptSnippet`).toBeGreaterThan(0)
      expect(tool.promptSnippet ?? '', `${tool.name} promptSnippet one-line`).not.toContain('\n')
    }

    // Retrieval & rules details dropped from AGENTS.md live in tool metadata.
    const searchHistory = toolOf('bot_search_history')
    expect(searchHistory.description).toMatch(/attachment names/i)
    expect(searchHistory.description).toMatch(/extracted document text/i)
    expect(searchHistory.description).toMatch(/image descriptions/i)
    expect(searchHistory.description).toMatch(/compacted/i)

    const updateRule = toolOf('update_rule')
    expect(updateRule.description).toMatch(/in place/i)
    expect(updateRule.description).toMatch(/list_rules/i)

    const removeRule = toolOf('remove_rule')
    expect(removeRule.description).toMatch(/forget/i)

    // Attachment tool details dropped from AGENTS.md live in attachment tool metadata.
    const readAttachment = toolOf('bot_read_attachment')
    expect(readAttachment.description).toMatch(/metadata/i)
    expect(readAttachment.description).toMatch(/extracted Markdown text/i)
    expect(readAttachment.description).toMatch(/image description/i)
    expect(readAttachment.description).toMatch(/vision-capable models/i)

    const addAttachment = toolOf('bot_attachment_add')
    expect(addAttachment.description).toMatch(/reports, exports, screenshots/i)
    expect(addAttachment.description).toMatch(/durable attachment store/i)

    const deleteAttachment = toolOf('bot_attachment_delete')
    expect(deleteAttachment.description).toMatch(/hard-delete/i)
    expect(deleteAttachment.description).toMatch(/audit-logged/i)

    // Communication tool details dropped from AGENTS.md live in message_bot, post_team_message, and list_bots.
    const messageBot = toolOf('message_bot')
    expect(messageBot.description).toMatch(/list_bots.*peers.*all/i)
    expect(messageBot.description).toMatch(/hop limit/i)
    expect(messageBot.description).toMatch(/cycle detection/i)
    expect(messageBot.description).toMatch(/hourly per-bot budget/i)
    expect(messageBot.description).toMatch(/top-level peer/i)
    expect(messageBot.description).toMatch(/post_team_message/i)

    const postTeam = toolOf('post_team_message')
    expect(postTeam.description).toMatch(/flat bot team|team activity/i)
    expect(postTeam.description).toMatch(/respond_to_team_message/i)

    // Sub-bot tool details dropped from AGENTS.md live in agent-management tool metadata.
    const createBot = toolOf('create_bot')
    expect(createBot.description).toMatch(/flat team|team member/i)
    expect(createBot.description).toMatch(/team members \(sub-bots\) are rejected/i)
    expect(createBot.promptSnippet).toMatch(/sub-bots cannot|team[- ]leader/i)

    const listBots = toolOf('list_bots')
    expect(listBots.description).toMatch(/"team"/)
    expect(listBots.description).toMatch(/"children"/)
    expect(listBots.description).toMatch(/"descendants"/)
    expect(listBots.description).toMatch(/"peers"/)
    expect(listBots.description).toMatch(/"all"/)
    expect(listBots.description).toMatch(/search/i)
    expect(listBots.description).toMatch(/section/i)
    expect(listBots.description).toMatch(/botKind/)
    expect(listBots.description).toMatch(/parentBotId/)
    expect(listBots.description).toMatch(/parentBotName/)
    expect(listBots.description).toMatch(/sectionId/)
    expect(listBots.description).toMatch(/aboutTruncated/)
    expect(listBots.description).toMatch(/get_bot/)
    expect(listBots.description).toMatch(/never searched or returned/i)
    expect(listBots.promptSnippet).toMatch(/search/i)
    expect(listBots.promptSnippet).toMatch(/section/i)
    const listBotsParams = (listBots.parameters as { properties?: Record<string, { description?: string }> }).properties
    expect(listBotsParams?.search?.description).toMatch(/full stored about/i)
    expect(listBotsParams?.section?.description).toMatch(/Ungrouped/)

    const getBot = toolOf('get_bot')
    expect(getBot.category).toBe('agent-management')
    expect(getBot.approval).toBe('none')
    expect(getBot.readOnlySafe).toBe(true)
    expect(getBot.mutating).toBe(false)
    expect(getBot.workflowEligible).toBe(false)
    expect(getBot.description).toMatch(/list_bots/)
    expect(getBot.description).toMatch(/untruncated about/i)
    expect(getBot.description).toMatch(/botKind/)
    expect(getBot.description).toMatch(/parentBotId/)
    expect(getBot.description).toMatch(/parentBotName/)
    expect(getBot.description).toMatch(/relationship/)
    expect(getBot.description).toMatch(/never returns private bot content/i)
    expect(getBot.description).toMatch(/bot_status/)
    expect(getBot.promptSnippet).toMatch(/full public profile/i)

    const botStatus = toolOf('bot_status')
    expect(botStatus.description).toMatch(/running or idle/i)
    expect(botStatus.description).toMatch(/unread/i)
    expect(botStatus.description).toMatch(/caller’s team|same team/i)
    expect(botStatus.description).toMatch(/get_bot/)

    const stopBot = toolOf('stop_bot')
    expect(stopBot.description).toMatch(/live run/i)
    expect(stopBot.description).toMatch(/leader-only|team leader/i)

    // OpenGit inventory details dropped from AGENTS.md live in OpenGit tool metadata.
    const listRepos = toolOf('list_repositories')
    expect(listRepos.description).toMatch(/query/i)
    expect(listRepos.description).toMatch(/filter flags/i)

    const gitCommit = toolOf('git_commit')
    expect(gitCommit.description).toMatch(/active profile’s configured git identity/i)

    const viewIssue = toolOf('view_issue')
    expect(viewIssue.description).toMatch(/GitHub, GitLab, Azure DevOps, or Jira/i)
  })

  it('validates bot IDs, names, initials, and previews', () => {
    expect(isValidBotId('bot-3f9a2c1b7d')).toBe(true)
    expect(isValidBotId('reviewer-a1b2c3')).toBe(true)
    expect(isValidBotId('../escape')).toBe(false)
    expect(isValidBotId('-leading')).toBe(false)
    expect(botInitials('Code Reviewer')).toBe('CR')
    expect(botInitials('Reviewer')).toBe('RE')
    expect(botNameError('   ')).toBeTruthy()
    expect(botNameError('Reviewer')).toBeUndefined()
    expect(botMessagePreview('  hello\n  world  ')).toBe('hello world')
  })
})

describe('message quoting and transcript reducer reuse', () => {
  it('formats quoted excerpts as model context and validates quote payloads', () => {
    const excerpt = makeQuoteExcerpt('Line one\n\n\n\nLine two')
    expect(excerpt).toBe('Line one\n\nLine two')

    const quote: MessageQuote = { messageId: '42', author: 'bot', excerpt: 'Use WAL mode for SQLite.' }
    expect(parseMessageQuote(quote)).toEqual(quote)
    expect(parseMessageQuote({ messageId: '', author: 'bot', excerpt: 'x' })).toBeUndefined()

    const modelText = formatQuotedPrompt('Can you explain why?', quote)
    expect(modelText).toContain('you (the assistant)')
    expect(modelText).toContain('> Use WAL mode for SQLite.')
    expect(modelText).toContain('Can you explain why?')
  })

  it('reuses applyAgentChatEvent with messageId, timestamps, and quote metadata', () => {
    const quote: MessageQuote = { messageId: '1', author: 'bot', excerpt: 'Initial answer' }
    const events: AgentChatEvent[] = [
      { type: 'user', text: 'Follow up', messageId: '2', quote, at: 1000, timestamp: 1000 },
      { type: 'text', delta: 'Clarified.', at: 1100 },
      { type: 'message_end', messageId: '3', at: 1200, timestamp: 1200 },
      { type: 'settled', aborted: false, at: 1200 },
    ]
    const transcript = events.reduce<AgentTranscript>(applyAgentChatEvent, EMPTY_TRANSCRIPT)
    expect(transcript.busy).toBe(false)
    expect(transcript.items[0]).toEqual({
      kind: 'user',
      text: 'Follow up',
      id: '2',
      at: 1000,
      quote,
    })
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      text: 'Clarified.',
      id: '3',
      at: 1200,
      streaming: false,
    })
  })
})

describe('SQLite bots database schema, WAL mode, quote persistence, and cascading delete', () => {
  it('initializes WAL mode, schema version, and persists bots and quoted messages', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())

    expect(db.getJournalMode()).toBe('wal')
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)

    db.insertBot({
      id: 'helper-112233',
      name: 'Helper',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Help out.',
      model: { provider: 'standin', id: 'stand-in' },
      reasoningEffort: 'low',
      settings: defaultBotSettings(),
      piSessionFile: 'chat-history.jsonl',
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const quote: MessageQuote = { messageId: '1', author: 'user', excerpt: 'First question' }
    const m1 = db.insertMessage('helper-112233', { kind: 'user', text: 'First question', at: 1100 }, 1100)
    const m2 = db.insertMessage(
      'helper-112233',
      { kind: 'assistant', text: 'First answer', thinking: 'hmm', streaming: false, at: 1200 },
      1200,
    )
    const m3 = db.insertMessage(
      'helper-112233',
      { kind: 'user', text: 'Replying to first', quote: { ...quote, messageId: String(m1) }, at: 1300 },
      1300,
    )

    expect(m2).toBeGreaterThan(m1)
    expect(m3).toBeGreaterThan(m2)

    const { transcript } = db.hydrateTranscript('helper-112233')
    expect(transcript.items).toHaveLength(3)
    expect(transcript.items[0]).toMatchObject({ kind: 'user', id: String(m1), text: 'First question', at: 1100 })
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', id: String(m2), text: 'First answer', thinking: 'hmm', streaming: false })
    expect(transcript.items[2]).toMatchObject({
      kind: 'user',
      id: String(m3),
      text: 'Replying to first',
      quote: { messageId: String(m1), author: 'user', excerpt: 'First question' },
    })

    // Deleting the bot cascades and deletes all its messages.
    expect(db.deleteBot('helper-112233')).toBe(true)
    expect(db.getBot('helper-112233')).toBeNull()
    expect(db.listMessages('helper-112233')).toEqual([])
  })
})

describe('BotsApi lifecycle and edge cases', () => {
  it('mints unique unprefixed coolname bot IDs independent of display names', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
    })
    closeables.push(() => manager.shutdown())

    const names = ['Open Git Product Owner', 'Code Reviewer', 'Code Reviewer', 'Release Manager']
    const forbiddenSlugs = ['open', 'git', 'product', 'owner', 'reviewer', 'release', 'manager']
    const ids: string[] = []

    for (const name of names) {
      const bot = await manager.api.create({ name, about: '' })
      expect(bot.id).toMatch(/^[a-z]+-[a-z]+$/)
      expect(bot.id.startsWith('bot-')).toBe(false)
      expect(bot.id.length).toBeLessThanOrEqual(64)
      expect(isValidBotId(bot.id)).toBe(true)
      for (const word of forbiddenSlugs) {
        expect(bot.id).not.toContain(word)
      }
      ids.push(bot.id)
    }

    expect(new Set(ids).size).toBe(ids.length)
  })

  it('retries coolname bot ID collisions against DB rows and orphan home folders, rejects invalid candidates, and falls back to legacy hex after retry cap or generator error', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()

    // 1. DB collision + orphan home-folder collision + invalid candidate retry
    const orphanId = 'mottled-crab'
    await fs.mkdir(path.join(dataDir, 'bots', orphanId), { recursive: true })

    const scripted = [
      '',
      '../escape',
      'UPPER-CASE',
      'a'.repeat(65),
      orphanId, // collides with orphan folder on disk
      'prudent-armadillo', // succeeds for first bot
      'prudent-armadillo', // collides with DB row for second bot
      'beneficial-bee', // succeeds for second bot
    ]
    let cursor = 0
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
      generateBotIdSlug: () => scripted[cursor++] ?? 'fallback-unused',
    })
    closeables.push(() => manager.shutdown())

    const first = await manager.api.create({ name: 'First Bot', about: '' })
    expect(first.id).toBe('prudent-armadillo')
    expect(isValidBotId(first.id)).toBe(true)

    const second = await manager.api.create({ name: 'Second Bot', about: '' })
    expect(second.id).toBe('beneficial-bee')
    expect(isValidBotId(second.id)).toBe(true)

    // 2. Retry-cap exhaustion falls back cleanly to legacy `bot-<10 lowercase hex>`.
    const cappedDir = await makeTempDir()
    await fs.mkdir(path.join(cappedDir, 'bots', 'always-taken'), { recursive: true })
    let attempts = 0
    const cappedManager = createBotsApi({
      backend: fake.backend,
      dataDir: () => cappedDir,
      emitEvent: () => undefined,
      generateBotIdSlug: () => {
        attempts++
        return 'always-taken'
      },
    })
    closeables.push(() => cappedManager.shutdown())

    const fallbackBot = await cappedManager.api.create({ name: 'Fallback Bot', about: '' })
    expect(attempts).toBe(100)
    expect(fallbackBot.id).toMatch(/^bot-[0-9a-f]{10}$/)
    expect(isValidBotId(fallbackBot.id)).toBe(true)

    // 3. Generator error falls back immediately to legacy `bot-<10 lowercase hex>`.
    const throwingDir = await makeTempDir()
    const throwingManager = createBotsApi({
      backend: fake.backend,
      dataDir: () => throwingDir,
      emitEvent: () => undefined,
      generateBotIdSlug: () => {
        throw new Error('simulated rng failure')
      },
    })
    closeables.push(() => throwingManager.shutdown())

    const recoveredBot = await throwingManager.api.create({ name: 'Recovered Bot', about: '' })
    expect(recoveredBot.id).toMatch(/^bot-[0-9a-f]{10}$/)
    expect(isValidBotId(recoveredBot.id)).toBe(true)
  })

  it('serializes concurrent bot creation so colliding coolname draws never produce duplicate IDs', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const candidates = [
      'mottled-crab',
      'mottled-crab',
      'prudent-armadillo',
      'mottled-crab',
      'prudent-armadillo',
      'beneficial-bee',
      'clever-otter',
      'gentle-falcon',
    ]
    let cursor = 0
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: () => undefined,
      generateBotIdSlug: () => candidates[cursor++] ?? `extra-slug-${cursor}`,
    })
    closeables.push(() => manager.shutdown())

    const created = await Promise.all([
      manager.api.create({ name: 'Bot 1', about: '' }),
      manager.api.create({ name: 'Bot 2', about: '' }),
      manager.api.create({ name: 'Bot 3', about: '' }),
      manager.api.create({ name: 'Bot 4', about: '' }),
      manager.api.create({ name: 'Bot 5', about: '' }),
    ])

    const ids = created.map((b) => b.id)
    expect(new Set(ids).size).toBe(5)
    expect(ids).toEqual(['mottled-crab', 'prudent-armadillo', 'beneficial-bee', 'clever-otter', 'gentle-falcon'])
    for (const bot of created) {
      expect(existsSync(path.join(dataDir, 'bots', bot.id, 'AGENTS.md'))).toBe(true)
    }
  })

  it('preserves full backward compatibility with existing persisted legacy bot-<10 hex> IDs alongside new coolname IDs', async () => {
    const dataDir = await makeTempDir()
    const legacyId = 'bot-8af3c1d2e4'
    const legacyHome = path.join(dataDir, 'bots', legacyId)
    await fs.mkdir(legacyHome, { recursive: true })

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    db.insertBot({
      id: legacyId,
      name: 'Legacy Helper',
      createdAt: 1_000,
      updatedAt: 1_000,
      about: 'Persisted before coolname IDs.',
      model: { provider: 'standin', id: 'stand-in' },
      reasoningEffort: 'low',
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.close()

    const fake = createFakeBackend()
    const settledWaiters: Array<() => void> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const newBot = await manager.api.create({
      name: 'Fresh Helper',
      about: 'Created with coolname ID.',
      model: { provider: 'standin', id: 'stand-in' },
    })
    expect(newBot.id).toMatch(/^[a-z]+-[a-z]+$/)
    expect(newBot.id.startsWith('bot-')).toBe(false)

    const listed = await manager.api.list()
    expect(listed.bots.map((b) => b.id)).toEqual(expect.arrayContaining([legacyId, newBot.id]))

    const legacyDetail = await manager.api.open(legacyId)
    expect(legacyDetail.bot.id).toBe(legacyId)
    expect(legacyDetail.bot.name).toBe('Legacy Helper')

    const updated = await manager.api.update(legacyId, { about: 'Still editable.' })
    expect(updated.id).toBe(legacyId)
    expect(updated.about).toBe('Still editable.')

    const waitSettled = new Promise<void>((resolve) => settledWaiters.push(resolve))
    await manager.api.prompt(legacyId, 'Hello legacy bot')
    await waitSettled
    const afterPrompt = await manager.api.open(legacyId)
    expect(afterPrompt.transcript.items.some((item) => item.kind === 'assistant')).toBe(true)

    const team = await manager.api.getTeam(legacyId)
    expect(team.teamId).toBe(legacyId)

    await manager.api.delete(legacyId)
    expect((await manager.api.list()).bots.map((b) => b.id)).toEqual([newBot.id])
  })

  it('creates home folder + AGENTS.md without pi/, creates chat-history.jsonl lazily on first prompt, supports quotes, updates, and deletes', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const events: Array<{ event: string; payload: unknown }> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        events.push({ event, payload })
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // Create writes home folder + AGENTS.md, without creating a pi/ dir or session file yet.
    const bot = await manager.api.create({
      name: 'Reviewer',
      about: 'Inspect code carefully.',
      model: { provider: 'standin', id: 'stand-in' },
    })
    expect(bot.id).toMatch(/^[a-z]+-[a-z]+$/)
    expect(bot.id.startsWith('bot-')).toBe(false)
    expect(isValidBotId(bot.id)).toBe(true)
    expect(bot.piSessionFile).toBeNull()
    expect(fake.createdSessions).toHaveLength(0)

    const homeDir = path.join(dataDir, 'bots', bot.id)
    const agentsMdPath = path.join(homeDir, 'AGENTS.md')
    const chatHistoryPath = path.join(homeDir, 'chat-history.jsonl')
    expect(existsSync(agentsMdPath)).toBe(true)
    expect(existsSync(path.join(homeDir, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(false)
    const agentsMdRaw = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMdRaw).toContain('You are "Reviewer", a persistent AI assistant inside opengit.')
    expect(agentsMdRaw).toContain(homeDir)
    expect(agentsMdRaw).toContain('\n\n## About\n\nInspect code carefully.')
    expect(agentsMdRaw).toContain('\n\n## Chat history\n\nYour conversation history is stored in the `chat-history.jsonl` file in your home folder.')
    expect(agentsMdRaw).not.toContain('## Profile')
    expect(agentsMdRaw).not.toContain('\nprofile:')
    expect(agentsMdRaw).not.toContain('\nabout:')
    const parsedInitial = parseBotAgentsMd(agentsMdRaw)
    expect(parsedInitial.id).toBe(bot.id)
    expect(parsedInitial.name).toBe('Reviewer')
    expect(parsedInitial.about).toBe('Inspect code carefully.')
    expect(parsedInitial.model).toEqual({ provider: 'standin', id: 'stand-in' })

    // Opening before first message still does not create a session file.
    const openedEmpty = await manager.api.open(bot.id)
    expect(openedEmpty.transcript.items).toEqual([])
    expect(fake.createdSessions).toHaveLength(0)

    // First message lazily creates session linked by bot ID, using home-only AGENTS.md and fixed chat-history.jsonl.
    const firstSettled = waitSettled()
    await manager.api.prompt(bot.id, 'Hello Reviewer!')
    await firstSettled
    expect(fake.createdSessions).toHaveLength(1)
    expect(fake.createdSessions[0]).toMatchObject({
      cwd: homeDir,
      sessionFile: chatHistoryPath,
      sessionId: bot.id,
      includeGitTool: false,
      contextFiles: [agentsMdPath],
    })
    expect(fake.createdSessions[0].sessionDir).toBeUndefined()
    expect(fake.createdSessions[0].noContextFiles).toBeUndefined()
    expect(fake.receivedPrompts[0].message).toBe('[Message from the user:]\n\nHello Reviewer!')
    expect(agentsMdRaw).toContain('## Conversation history and rules')
    expect(agentsMdRaw).toContain('## Attachments')
    expect(agentsMdRaw).toContain('## Bot-to-bot messaging')
    expect(agentsMdRaw).toContain('## Team & sub-bots')
    expect(agentsMdRaw).toContain('## OpenGit tools')
    expect(existsSync(path.join(homeDir, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)

    const afterFirst = await manager.api.open(bot.id)
    expect(afterFirst.bot.piSessionFile).toBe('chat-history.jsonl')
    expect(afterFirst.transcript.items).toHaveLength(2)
    const assistantMsg = afterFirst.transcript.items[1]
    expect(assistantMsg.kind).toBe('assistant')
    if (assistantMsg.kind !== 'assistant') throw new Error('expected assistant')
    expect(assistantMsg.id).toBeTruthy()

    // Quote-reply persists quote in SQLite and sends quoted excerpt to the model.
    const quote: MessageQuote = {
      messageId: assistantMsg.id!,
      author: 'bot',
      excerpt: makeQuoteExcerpt(assistantMsg.text),
    }
    const quoteSettled = waitSettled()
    await manager.api.prompt(bot.id, 'Tell me more about that', { quote })
    await quoteSettled
    expect(fake.receivedPrompts.at(-1)?.message).toContain('> Hello Reviewer!')
    expect(fake.receivedPrompts.at(-1)?.message).toContain('Tell me more about that')

    const afterQuote = await manager.api.open(bot.id)
    expect(afterQuote.transcript.items[2]).toMatchObject({
      kind: 'user',
      text: 'Tell me more about that',
      quote,
    })

    // Update rewrites AGENTS.md and updates SQLite.
    const updated = await manager.api.update(bot.id, {
      name: 'Senior Reviewer',
      about: 'Focus on security and performance.',
      model: null,
    })
    expect(updated.name).toBe('Senior Reviewer')
    expect(updated.model).toBeNull()
    const updatedRaw = await fs.readFile(agentsMdPath, 'utf8')
    expect(updatedRaw).toContain('You are "Senior Reviewer", a persistent AI assistant inside opengit.')
    const parsedUpdated = parseBotAgentsMd(updatedRaw)
    expect(parsedUpdated.name).toBe('Senior Reviewer')
    expect(parsedUpdated.about).toBe('Focus on security and performance.')
    expect(parsedUpdated.model).toBeNull()

    // Delete aborts/disposes live session, removes folder recursively, and removes SQLite row.
    await manager.api.delete(bot.id)
    expect(existsSync(homeDir)).toBe(false)
    expect((await manager.api.list()).bots).toEqual([])
    expect(events.some((e) => e.event === 'bots:list')).toBe(true)
    expect(events.some((e) => e.event === 'bots:event')).toBe(true)
  })

  it('aborts update and create without modifying SQLite when writing AGENTS.md fails', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    let failWrites = false

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      writeAgentsMd: async (target, content) => {
        if (failWrites) throw new Error('disk full')
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
      },
    })
    closeables.push(() => manager.shutdown())

    failWrites = true
    await expect(manager.api.create({ name: 'Broken', about: 'nope' })).rejects.toThrow('disk full')
    expect((await manager.api.list()).bots).toEqual([])

    failWrites = false
    const created = await manager.api.create({ name: 'Stable', about: 'original' })

    failWrites = true
    await expect(
      manager.api.update(created.id, { name: 'Should Not Persist', about: 'mutated' }),
    ).rejects.toThrow('disk full')

    const reloaded = await manager.api.open(created.id)
    expect(reloaded.bot.name).toBe('Stable')
    expect(reloaded.bot.about).toBe('original')
  })

  it('always runs bots with readOnly: false, executes sandbox and default opengit-action tools without prompting, and still gates explicitly approval-required tools', async () => {
    const dataDir = await makeTempDir()
    const decisions = new Map<string, unknown>()
    let actionCallSeq = 0
    let currentTool = 'bash'

    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        const toolName = currentTool
        emit({ type: 'tool_start', id: `tc-${++actionCallSeq}`, name: toolName, summary: toolName })
        const decision = await sessionOptions.beforeToolCall({
          toolCallId: `tc-${actionCallSeq}`,
          toolName,
          input: toolName === 'bash' ? { command: 'echo hi' } : {},
        })
        decisions.set(toolName, decision)
        emit({ type: 'tool_end', id: `tc-${actionCallSeq}`, isError: Boolean(decision), output: decision ? 'denied' : 'ok' })
        emit({ type: 'text', delta: decision ? 'Blocked.' : 'Done.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const receivedEvents: Array<AppEvents['bots:event']> = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      registerTools: (registry) => {
        registry.register({
          name: 'default_action',
          label: 'Default action',
          description: 'Default unprompted opengit-action test tool.',
          parameters: { type: 'object' },
          category: 'opengit-action',
          async handler() {
            return { text: 'ok' }
          },
        })
        registry.register({
          name: 'gated_action',
          label: 'Gated action',
          description: 'Explicitly approval-required test action.',
          parameters: { type: 'object' },
          category: 'opengit-action',
          approval: 'required',
          async handler() {
            return { text: 'ok' }
          },
        })
      },
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const botEvent = payload as AppEvents['bots:event']
          receivedEvents.push(botEvent)
          if (botEvent.event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Runner', about: 'Run tools.' })

    // 1. Sandbox mutating tool (`bash`) runs without prompting and session has `readOnly: false`.
    currentTool = 'bash'
    const settled1 = waitSettled()
    await manager.api.prompt(bot.id, 'run echo')
    await settled1
    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(decisions.get('bash')).toBeUndefined()
    expect(receivedEvents.some((e) => e.event.type === 'approval')).toBe(false)

    // 1b. Default `opengit-action` tool also runs without prompting under full access mode.
    currentTool = 'default_action'
    const settled1b = waitSettled()
    await manager.api.prompt(bot.id, 'run default action')
    await settled1b
    expect(decisions.get('default_action')).toBeUndefined()
    expect(receivedEvents.some((e) => e.event.type === 'approval')).toBe(false)

    // 2. Explicitly `approval: 'required'` tool still prompts: allow once succeeds, deny blocks.
    currentTool = 'gated_action'
    const settled2 = waitSettled()
    await manager.api.prompt(bot.id, 'run action allow')
    const approval1 = await new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
      const check = () => {
        const found = [...receivedEvents].reverse().find((e) => e.event.type === 'approval')
        if (found && found.event.type === 'approval') resolve(found.event)
        else setTimeout(check, 5)
      }
      check()
    })
    await manager.api.answer(approval1.requestId, 'once')
    await settled2
    expect(decisions.get('gated_action')).toBeUndefined()

    const countBeforeDeny = receivedEvents.filter((e) => e.event.type === 'approval').length
    const settled3 = waitSettled()
    await manager.api.prompt(bot.id, 'run action deny')
    const approval2 = await new Promise<Extract<AgentChatEvent, { type: 'approval' }>>((resolve) => {
      const check = () => {
        const allApprovals = receivedEvents.filter((e) => e.event.type === 'approval')
        const latest = allApprovals[allApprovals.length - 1]
        if (allApprovals.length > countBeforeDeny && latest && latest.event.type === 'approval') resolve(latest.event)
        else setTimeout(check, 5)
      }
      check()
    })
    await manager.api.answer(approval2.requestId, 'deny')
    await settled3
    expect(decisions.get('gated_action')).toMatchObject({ block: true })
  })

  it('survives restarts with real piBackend, resumes the same .jsonl file, and recovers when the pi file is missing', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const count = body.messages?.length ?? 0
      return `Reply #${count}`
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startInstance = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const settledWaiters: Array<() => void> = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir,
        initialSettings: aiSettings,
        emitEvent: (event, payload) => {
          if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        },
      })
      const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
      return { backend, manager, waitSettled }
    }

    // Session 1: create bot and send first message.
    const run1 = startInstance()
    const bot = await run1.manager.api.create({
      name: 'Persistent Bot',
      about: 'Remember our conversation.',
    })
    const settled1 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, 'First message before restart')
    await settled1

    const homeDir = path.join(dataDir, 'bots', bot.id)
    const chatHistoryPath = path.join(homeDir, 'chat-history.jsonl')
    expect(existsSync(path.join(homeDir, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)
    const firstHeader = JSON.parse((await fs.readFile(chatHistoryPath, 'utf8')).split('\n')[0]) as { type: string; id: string }
    expect(firstHeader).toMatchObject({ type: 'session', id: bot.id })
    const firstSize = (await fs.stat(chatHistoryPath)).size
    expect(firstSize).toBeGreaterThan(0)
    run1.manager.shutdown()

    // Session 2 (restart): same chat-history.jsonl file is resumed and grown.
    const run2 = startInstance()
    const opened2 = await run2.manager.api.open(bot.id)
    expect(opened2.transcript.items.map((item) => item.kind)).toEqual(['user', 'assistant'])
    const settled2 = run2.waitSettled()
    await run2.manager.api.prompt(bot.id, 'Second message after restart')
    await settled2

    expect(existsSync(path.join(homeDir, 'pi'))).toBe(false)
    const secondSize = (await fs.stat(chatHistoryPath)).size
    expect(secondSize).toBeGreaterThan(firstSize)
    // Prior turn was replayed to the model from the resumed pi session.
    expect(JSON.stringify(server.requests.at(-1))).toContain('First message before restart')
    run2.manager.shutdown()

    // Session 3 (missing chat-history.jsonl): DB transcript survives and next message recreates chat-history.jsonl under same bot ID.
    await fs.rm(chatHistoryPath, { force: true })
    const run3 = startInstance()
    closeables.push(() => run3.manager.shutdown())
    const opened3 = await run3.manager.api.open(bot.id)
    expect(opened3.transcript.items).toHaveLength(4)
    expect(opened3.transcript.items[0]).toMatchObject({ kind: 'user', text: 'First message before restart' })

    const settled3 = run3.waitSettled()
    await run3.manager.api.prompt(bot.id, 'Fresh session message')
    await settled3

    expect(existsSync(path.join(homeDir, 'pi'))).toBe(false)
    expect(existsSync(chatHistoryPath)).toBe(true)
    const recoveredHeader = JSON.parse((await fs.readFile(chatHistoryPath, 'utf8')).split('\n')[0]) as { type: string; id: string }
    expect(recoveredHeader).toMatchObject({ type: 'session', id: bot.id })
  })
})

describe('compaction defaults, legacy settings narrowing, and compaction_end event forwarding', () => {
  it('narrows BotSettings to showThinkingAndTools and ignores legacy compaction/idle keys on read and write', () => {
    const defaults = defaultBotSettings()
    expect(defaults).toEqual({
      showThinkingAndTools: false,
    })
    expect(DEFAULT_BOT_PROACTIVE_IDLE_COMPACT).toBe(true)
    expect(DEFAULT_BOT_RESUME_COMPACT_IDLE_MS).toBe(3_600_000)
    expect(DEFAULT_BOT_RESUME_COMPACT_MIN_TOKENS).toBe(100_000)
    expect(DEFAULT_BOT_SHOW_THINKING_AND_TOOLS).toBe(false)

    // Legacy compaction and idle keys are ignored on read while showThinkingAndTools is preserved.
    const parsedLegacy = parseBotSettingsJson(
      JSON.stringify({
        compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 4_000 },
        resumeCompactIdleMs: 900_000,
        resumeCompactMinTokens: 50_000,
        proactiveIdleCompact: false,
        showThinkingAndTools: true,
      }),
    )
    expect(parsedLegacy).toEqual({ showThinkingAndTools: true })

    // Serialization omits legacy keys completely.
    expect(JSON.parse(serializeBotSettingsJson(parsedLegacy))).toEqual({ showThinkingAndTools: true })
    expect(parseBotSettingsJson('not json')).toEqual(defaultBotSettings())
  })

  it('forwards compaction_start and all compaction_end variants in piBackend', () => {
    const emitted: AgentChatEvent[] = []
    const emit = (event: AgentChatEvent) => emitted.push(event)

    forwardAgentSessionEvent({ type: 'compaction_start', reason: 'manual' } as AgentSessionEvent, emit)
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: { summary: 's', firstKeptEntryId: 'e1', tokensBefore: 12_400, estimatedTokensAfter: 3_100 },
        aborted: false,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'threshold',
        result: { summary: 's', firstKeptEntryId: 'e2', tokensBefore: 800 },
        aborted: false,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: undefined,
        aborted: true,
        willRetry: false,
      } as AgentSessionEvent,
      emit,
    )
    forwardAgentSessionEvent(
      {
        type: 'compaction_end',
        reason: 'manual',
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: 'Compaction failed: Already compacted',
      } as AgentSessionEvent,
      emit,
    )

    expect(emitted).toEqual([
      { type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true },
      { type: 'notice', tone: 'info', text: 'Compacted conversation (~12.4k → ~3.1k tokens).' },
      { type: 'notice', tone: 'info', text: 'Compacted conversation (from ~800 tokens).' },
      { type: 'notice', tone: 'info', text: 'Compaction cancelled.' },
      { type: 'notice', tone: 'error', text: 'Compaction failed: Already compacted' },
    ])
  })

  it('omits per-session compaction overrides, forwards manual compact focus instructions, and guards empty sessions', async () => {
    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'Compactor',
      about: 'Stay sharp.',
    })
    expect(bot.settings).toEqual({ showThinkingAndTools: false })

    // Compacting before any message fails cleanly.
    await expect(manager.api.compact(bot.id)).rejects.toThrow(/Nothing to compact/)

    const settled = waitSettled()
    await manager.api.prompt(bot.id, 'Hello compactor')
    await settled

    expect('compaction' in fake.createdSessions[0]).toBe(false)
    expect(fake.createdSessions[0].customTools?.map((t) => t.name)).toEqual([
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
      'run_skill_script',
      'bot_read_attachment',
      'bot_attach_files',
      'bot_attachment_add',
      'bot_attachment_delete',
      'message_bot',
      'respond_to_message',
      'post_team_message',
      'respond_to_team_message',
      'read_team',
      'get_team_event',
      'search_team',
      'notify_user',
      'list_team_boards',
      'get_team_board',
      'list_team_cards',
      'get_team_card',
      'get_team_card_history',
      'create_team_board',
      'update_team_board',
      'set_team_board_archived',
      'create_team_column',
      'update_team_column',
      'move_team_column',
      'set_team_column_archived',
      'create_team_label',
      'update_team_label',
      'delete_team_label',
      'create_team_card',
      'update_team_card',
      'move_team_card',
      'set_team_card_archived',
      'add_team_card_comment',
      'watch_team_card',
      'unwatch_team_card',
      'list_bot_templates',
      'create_bot',
      'update_bot',
      'bot_status',
      'list_bots',
      'get_bot',
      'stop_bot',
    ])

    // Manual compact forwards optional focus instructions and preserves prior transcript rows.
    const compactResult = await manager.api.compact(bot.id, 'Preserve database schema choices')
    expect(compactResult.tokensBefore).toBe(2000)
    expect(fake.compactCalls).toEqual([{ sessionId: bot.id, customInstructions: 'Preserve database schema choices' }])
  })

  it('runs real manual compaction with piBackend, emits compaction_start & compaction_end, rewrites only pi session, and keeps SQLite transcript intact', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const allText = JSON.stringify(body.messages ?? [])
      if (allText.includes('<conversation>')) {
        return '## Goal\nCompact rolling summary without repeating secret codes.\n\n## Critical Context\n- Focus preserved.'
      }
      if (allText.includes('ORION-9942')) return 'Recorded the first topic.'
      return 'Talked about a second topic.'
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = (payload as AppEvents['bots:event']).event
          events.push(ev)
          if (ev.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'LongLived', about: 'Be helpful.' })
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'The launch code is ORION-9942.')
    await s1

    const s2 = waitSettled()
    await manager.api.prompt(bot.id, 'Now let us talk about weekend gardening.')
    await s2

    const result = await manager.api.compact(bot.id, 'Preserve deployment context')
    expect(result.summary).toContain('Compact rolling summary')

    // Compaction request received our custom focus instructions.
    const summaryRequestText = JSON.stringify(server.requests.at(-1))
    expect(summaryRequestText).toContain('Preserve deployment context')

    // Both compaction_start and compaction_end notices were forwarded.
    const noticeTexts = events
      .filter((ev): ev is Extract<AgentChatEvent, { type: 'notice' }> => ev.type === 'notice')
      .map((ev) => ev.text)
    expect(noticeTexts).toContain('Compacting the conversation…')
    expect(noticeTexts.some((t) => t.startsWith('Compacted conversation'))).toBe(true)

    // chat-history.jsonl gained a compaction entry, while SQLite still holds the untouched pre-compaction messages.
    const chatHistoryPath = path.join(dataDir, 'bots', bot.id, 'chat-history.jsonl')
    expect(existsSync(path.join(dataDir, 'bots', bot.id, 'pi'))).toBe(false)
    const piJsonl = await fs.readFile(chatHistoryPath, 'utf8')
    expect(piJsonl).toContain('"type":"compaction"')

    const detail = await manager.api.open(bot.id)
    expect(detail.transcript.items.some((item) => item.kind === 'user' && item.text.includes('ORION-9942'))).toBe(true)
    expect(detail.transcript.items.some((item) => item.kind === 'notice' && item.text.startsWith('Compacted conversation'))).toBe(true)

    // SQLite bot_messages persists only the terminal compaction notice, never the transient start notice.
    const verifyDb = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    try {
      const persistedNotices = verifyDb
        .listMessages(bot.id)
        .filter((row) => row.kind === 'notice')
        .map((row) => JSON.parse(row.payload).text as string)
      expect(persistedNotices).not.toContain('Compacting the conversation…')
      expect(persistedNotices.some((t) => t.startsWith('Compacted conversation'))).toBe(true)
    } finally {
      verifyDb.close()
    }
  })

  it('does not auto-compact a ~27k-token 128k conversation mid-turn with Pi SDK defaults and supports manual compact on short sessions', async () => {
    const dataDir = await makeTempDir()
    const server = await startFakeOpenAiServer((body) => {
      const allText = JSON.stringify(body.messages ?? [])
      if (allText.includes('<conversation>')) {
        return '## Goal\nManual summary.\n\n## Critical Context\n- Preserved.'
      }
      if (allText.includes('SHORT_SESSION_STEP')) {
        return 'Short reply.'
      }
      return 'Acknowledged details. '.repeat(2_000)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [
            { id: 'large-128k', name: 'Large 128k', images: false, contextWindow: 128_000 },
            { id: 'medium-32k', name: 'Medium 32k', images: false, contextWindow: 32_768 },
          ],
        },
      ],
      defaultModel: { provider: 'standin', id: 'large-128k' },
      chatModel: null,
    }

    const backend = createPiBackend({
      agentDir: () => path.join(dataDir, 'agent-runtime'),
      initialSettings: aiSettings,
    })
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event') {
          const ev = (payload as AppEvents['bots:event']).event
          events.push(ev)
          if (ev.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    // 1. Regression: ~27k-token conversation on 128k model with Pi SDK defaults (16,384 reserve / 20,000 keep) must NOT auto-compact.
    const largeBot = await manager.api.create({
      name: 'NoMidTurnCompact',
      about: 'Stay sharp.',
    })
    const l1 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 1: ${'alpha '.repeat(4_000)}`)
    await l1
    const l2 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 2: ${'beta '.repeat(4_000)}`)
    await l2
    const l3 = waitSettled()
    await manager.api.prompt(largeBot.id, `Context part 3: ${'gamma '.repeat(3_500)}`)
    await l3

    expect(server.requests.some((r) => JSON.stringify(r).includes('<conversation>'))).toBe(false)
    expect(events.some((e) => e.type === 'notice' && e.text.includes('Compact'))).toBe(false)
    const largeChatHistory = path.join(dataDir, 'bots', largeBot.id, 'chat-history.jsonl')
    expect(await fs.readFile(largeChatHistory, 'utf8')).not.toContain('"type":"compaction"')

    // 2. Switching between 128k and 32k models and manual Compact now… on a short session (<20,000 tokens) still works.
    const shortBot = await manager.api.create({
      name: 'ShortSessionBot',
      about: 'Short answers.',
      model: { provider: 'standin', id: 'medium-32k' },
    })
    const sm1 = waitSettled()
    await manager.api.prompt(shortBot.id, 'SHORT_SESSION_STEP first turn')
    await sm1
    const sm2 = waitSettled()
    await manager.api.prompt(shortBot.id, 'SHORT_SESSION_STEP second turn')
    await sm2
    await manager.api.setModel(shortBot.id, { provider: 'standin', id: 'large-128k' })
    const manualResult = await manager.api.compact(shortBot.id, 'Keep manual summary')
    expect(manualResult.summary).toContain('Manual summary.')
  })

  it('migrates v4 legacy default compaction settings to v5 while preserving customized values', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void }
    }
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL, model TEXT, reasoning_effort TEXT, access_mode TEXT NOT NULL DEFAULT 'ask',
        settings TEXT NOT NULL DEFAULT '{}', pi_session_file TEXT, greeted INTEGER NOT NULL DEFAULT 0,
        last_message TEXT, last_message_at INTEGER, unread INTEGER NOT NULL DEFAULT 0,
        parent_bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL
      );
      CREATE INDEX idx_bots_parent_bot_id ON bots(parent_bot_id);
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
      CREATE TABLE bot_tool_approvals (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        tool_name TEXT NOT NULL, policy TEXT NOT NULL DEFAULT 'always', updated_at INTEGER NOT NULL,
        PRIMARY KEY (bot_id, tool_name)
      );
      PRAGMA user_version = 4;
    `)

    const insert = raw.prepare(
      'INSERT INTO bots (id, name, created_at, updated_at, instructions, settings) VALUES (?, ?, 100, 100, ?, ?)',
    )
    // Legacy defaults -> rewritten to new defaults.
    insert.run(
      'legacy-default',
      'Legacy Default',
      'Legacy',
      JSON.stringify({
        compaction: { enabled: true, keepRecentTokens: 8_000 },
        resumeCompactIdleMs: 1_800_000,
        resumeCompactMinTokens: 20_000,
        proactiveIdleCompact: false,
      }),
    )
    // Fully customized -> preserved untouched.
    insert.run(
      'custom-all',
      'Custom All',
      'Custom',
      JSON.stringify({
        compaction: { enabled: false, reserveTokens: 32_000, keepRecentTokens: 12_000 },
        resumeCompactIdleMs: 2_700_000,
        resumeCompactMinTokens: 50_000,
        proactiveIdleCompact: true,
      }),
    )
    // Partially customized -> only exact legacy defaults upgraded; custom values preserved.
    insert.run(
      'custom-partial',
      'Custom Partial',
      'Partial',
      JSON.stringify({
        compaction: { enabled: true, reserveTokens: 24_000, keepRecentTokens: 8_000 },
        resumeCompactIdleMs: 900_000,
        resumeCompactMinTokens: 20_000,
        proactiveIdleCompact: true,
      }),
    )
    // Empty and malformed JSON -> safely skipped without failing migration.
    insert.run('empty-json', 'Empty', 'Empty', '{}')
    insert.run('bad-json', 'Bad', 'Bad', '{not valid json')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)

    expect(db.getBot('legacy-default')?.settings).toEqual({
      showThinkingAndTools: false,
    })
    expect(db.getBot('custom-all')?.settings).toEqual({
      showThinkingAndTools: false,
    })
    expect(db.getBot('custom-partial')?.settings).toEqual({
      showThinkingAndTools: false,
    })
    expect(db.getBot('empty-json')?.settings).toEqual(defaultBotSettings())
    expect(db.getBot('bad-json')?.settings).toEqual(defaultBotSettings())

    // Verify historical migration v5 still rewrote the raw SQLite JSON inline literals correctly.
    const verify = openSqliteConnection(dbPath)
    try {
      const readRawSettings = (id: string) =>
        JSON.parse(String(verify.prepare('SELECT settings FROM bots WHERE id = ?').get(id)?.settings ?? '{}'))
      expect(readRawSettings('legacy-default')).toEqual({
        compaction: { enabled: true, keepRecentTokens: 20_000 },
        resumeCompactIdleMs: 3_600_000,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: false,
      })
      expect(readRawSettings('custom-all')).toEqual({
        compaction: { enabled: false, reserveTokens: 32_000, keepRecentTokens: 12_000 },
        resumeCompactIdleMs: 2_700_000,
        resumeCompactMinTokens: 50_000,
        proactiveIdleCompact: true,
      })
      expect(readRawSettings('custom-partial')).toEqual({
        compaction: { enabled: true, reserveTokens: 24_000, keepRecentTokens: 20_000 },
        resumeCompactIdleMs: 900_000,
        resumeCompactMinTokens: 100_000,
        proactiveIdleCompact: true,
      })
    } finally {
      verify.close()
    }
  })
})

describe('FTS5 history index synchronization, BM25 ranking, and retrieval tools', () => {
  it('migrates v1 SQLite database to v2, backfills search_text, and keeps bot_messages_fts in sync across insert/update/delete', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'bots.sqlite')

    // Build a raw v1 schema database with pre-existing bot + messages.
    const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): void }; close(): void } }
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      CREATE TABLE bots (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        instructions TEXT NOT NULL, model TEXT, reasoning_effort TEXT, access_mode TEXT NOT NULL DEFAULT 'ask',
        pi_session_file TEXT, greeted INTEGER NOT NULL DEFAULT 0, last_message TEXT, last_message_at INTEGER,
        unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        role TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `)
    raw.prepare(`INSERT INTO bots (id, name, created_at, updated_at, instructions) VALUES (?, ?, ?, ?, ?)`).run(
      'legacy-111111',
      'Legacy Bot',
      1000,
      1000,
      'Old instructions',
    )
    raw.prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, at) VALUES (?, ?, ?, ?, ?)`).run(
      'legacy-111111',
      'user',
      'text',
      JSON.stringify({ kind: 'user', text: 'Pre-migration secret token DELTA-404' }),
      1100,
    )
    raw.close()

    // Reopen through openBotsDb -> migrates v1 -> v2 cleanly and indexes existing rows.
    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(db.getBot('legacy-111111')?.settings).toEqual(defaultBotSettings())

    const migratedHits = db.searchMessages('legacy-111111', { query: 'DELTA-404' })
    expect(migratedHits).toHaveLength(1)
    expect(migratedHits[0].excerpt).toContain('DELTA-404')
    db.verifyFtsIntegrity()

    // Add a second bot to verify strict bot_id isolation.
    db.insertBot({
      id: 'other-222222',
      name: 'Other Bot',
      createdAt: 2000,
      updatedAt: 2000,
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

    // Insert assistant message with thinking -> thinking must NOT be indexed or returned by readMessage.
    const mAssistant = db.insertMessage(
      'legacy-111111',
      {
        kind: 'assistant',
        text: 'Initial draft about sqlite indexing',
        thinking: 'secret internal chain of thought XYZ-HIDDEN',
        streaming: true,
        at: 1200,
      },
      1200,
    )
    // Update the assistant message -> old words removed from FTS5, new words indexed.
    db.updateMessage(
      mAssistant,
      {
        kind: 'assistant',
        text: 'Final explanation about postgres replication and postgres vacuuming',
        thinking: 'secret internal chain of thought XYZ-HIDDEN',
        streaming: false,
        at: 1250,
      },
      1250,
    )
    const mWeak = db.insertMessage(
      'legacy-111111',
      { kind: 'user', text: 'Also mention postgres once alongside many unrelated filler words about gardening and weather and cooking', at: 1300 },
      1300,
    )
    const mTool = db.insertMessage(
      'legacy-111111',
      {
        kind: 'tool',
        id: 'tc-read',
        name: 'read',
        summary: 'config/database.toml',
        status: 'done',
        output: 'host = "db.internal"\nport = 5432',
        durationMs: 12,
        at: 1400,
      },
      1400,
    )
    db.insertMessage('legacy-111111', { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: 1450 }, 1450)
    db.insertMessage('other-222222', { kind: 'user', text: 'Other bot postgres secret', at: 1500 }, 1500)

    db.verifyFtsIntegrity()

    // Old updated text is no longer matched; raw JSON keys & thinking & notices are not indexed.
    expect(db.searchMessages('legacy-111111', { query: 'sqlite' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'XYZ-HIDDEN' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'streaming' })).toEqual([])
    expect(db.searchMessages('legacy-111111', { query: 'Compacting' })).toEqual([])

    // BM25 ranking puts denser "postgres" match ahead of weaker single mention, and isolates bot_id.
    const ranked = db.searchMessages('legacy-111111', { query: 'postgres' })
    expect(ranked.map((h) => h.id)).toEqual([mAssistant, mWeak])
    expect(ranked[0].rank).toBeLessThanOrEqual(ranked[1].rank)

    // beforeMessageId / afterMessageId bounds work accurately.
    expect(db.searchMessages('legacy-111111', { query: 'postgres', beforeMessageId: mWeak }).map((h) => h.id)).toEqual([mAssistant])
    expect(db.searchMessages('legacy-111111', { query: 'postgres', afterMessageId: mAssistant }).map((h) => h.id)).toEqual([mWeak])

    // Tool summary is searchable; bot_read_message returns full tool output and excludes thinking.
    const toolHits = db.searchMessages('legacy-111111', { query: 'database.toml' })
    expect(toolHits.map((h) => h.id)).toEqual([mTool])

    const tools = createBotSessionTools({ botId: 'legacy-111111', getDb: () => db })
    const readTool = tools.find((t) => t.name === 'bot_read_message')!
    const readAssistant = await readTool.execute({ messageId: mAssistant })
    expect(readAssistant.text).toContain('Final explanation about postgres replication')
    expect(readAssistant.text).not.toContain('XYZ-HIDDEN')

    const readToolMsg = await readTool.execute({ messageId: mTool })
    expect(readToolMsg.text).toContain('config/database.toml')
    expect(readToolMsg.text).toContain('host = "db.internal"')

    // Cross-bot read is refused.
    const otherMessages = db.listMessages('other-222222')
    const crossRead = await readTool.execute({ messageId: otherMessages[0].id })
    expect(crossRead.text).toContain('was not found')

    // Punctuation-heavy FTS queries never throw.
    expect(buildFtsQueries('??? ---')).toBeNull()
    expect(db.searchMessages('legacy-111111', { query: 'error: "unclosed -dash' })).toEqual([])

    // Deleting a bot cleans FTS5 cleanly and preserves integrity.
    expect(db.deleteBot('legacy-111111')).toBe(true)
    db.verifyFtsIntegrity()
    expect(db.searchMessages('other-222222', { query: 'postgres' })).toHaveLength(1)
  })

  it('allows history, rule, and sandbox tools without asking for approval', async () => {
    const dataDir = await makeTempDir()
    const decisions: Array<{ tool: string; decision: unknown }> = []

    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        for (const toolName of ['bot_search_history', 'bot_read_message', 'add_rule', 'list_rules', 'update_rule', 'remove_rule', 'bash']) {
          const decision = await sessionOptions.beforeToolCall({
            toolCallId: `tc-${toolName}`,
            toolName,
            input: {},
          })
          decisions.push({ tool: toolName, decision })
        }
        emit({ type: 'text', delta: 'Checked.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'FullAccessBot', about: 'Run tools.' })
    const done = waitSettled()
    await manager.api.prompt(bot.id, 'Check tools')
    await done

    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(decisions.find((d) => d.tool === 'bot_search_history')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'bot_read_message')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'add_rule')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'list_rules')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'update_rule')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'remove_rule')?.decision).toBeUndefined()
    expect(decisions.find((d) => d.tool === 'bash')?.decision).toBeUndefined()

    expect(toolSummary('bot_search_history', { query: 'ORION-9942' })).toBe('ORION-9942')
    expect(toolSummary('bot_read_message', { messageId: 42 })).toBe('#42')
    expect(toolSummary('add_rule', { content: 'Prefer pnpm' })).toBe('Prefer pnpm')
    expect(toolSummary('list_rules', {})).toBe('recent')
    expect(toolSummary('update_rule', { id: 7, content: 'Prefer pnpm' })).toBe('#7: Prefer pnpm')
    expect(toolSummary('remove_rule', { id: 7 })).toBe('#7')
  })
})

describe('rules: add_rule upsert/dedupe, list_rules FTS search, deleteRule, prompt injection, and 500-rule LRU pruning', () => {
  it('upserts duplicate rules, searches with FTS5, updates last_used_at on search, deletes bot-scoped, and prunes oldest last_used_at at 500', async () => {
    const dir = await makeTempDir()
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'rule-111111',
      name: 'Rule Bot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Save important rules.',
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
      id: 'rule-222222',
      name: 'Other Bot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'Separate rules.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })

    const first = db.addRule('rule-111111', {
      content: 'User prefers pnpm over npm.',
      sourceMessageId: 10,
      now: 1000,
    })
    expect(first.updated).toBe(false)

    // Repeated rule (different casing / trailing punctuation) updates in place rather than duplicating.
    const deduped = db.addRule('rule-111111', {
      content: '  user prefers pnpm over npm  ',
      sourceMessageId: 15,
      now: 2000,
    })
    expect(deduped.updated).toBe(true)
    expect(deduped.rule.id).toBe(first.rule.id)
    expect(deduped.rule.sourceMessageId).toBe(15)
    expect(db.listRules('rule-111111')).toHaveLength(1)

    const decision = db.addRule('rule-111111', { content: 'Architecture decision: use SQLite WAL mode', now: 3000 })
    const otherBotRule = db.addRule('rule-222222', { content: 'Other bot only rule', now: 4000 })
    db.verifyFtsIntegrity()

    // In-place updateRule preserves id, createdAt, sourceMessageId, updates content/updatedAt/lastUsedAt + FTS,
    // treats same normalized content as a no-op, and rejects collisions/cross-bot/invalid inputs.
    const sameContentNoop = db.updateRule('rule-111111', {
      id: first.rule.id,
      content: '  USER PREFERS PNPM OVER NPM!!! ',
      now: 3500,
    })
    expect(sameContentNoop).toEqual({
      rule: deduped.rule,
      updated: false,
      pruned: 0,
    })

    expect(() =>
      db.updateRule('rule-111111', {
        id: first.rule.id,
        content: 'architecture decision: use sqlite wal mode.',
        now: 3600,
      }),
    ).toThrow(new RegExp(`#${decision.rule.id}`))
    expect(() => db.updateRule('rule-111111', { id: otherBotRule.rule.id, content: 'Cross-bot', now: 3600 })).toThrow(
      /not found/i,
    )
    expect(() => db.updateRule('rule-111111', { id: first.rule.id, content: '   ', now: 3600 })).toThrow(/empty/i)

    const revised = db.updateRule('rule-111111', {
      id: first.rule.id,
      content: '  User prefers pnpm workspaces over npm  ',
      now: 3800,
    })
    expect(revised.updated).toBe(true)
    expect(revised.pruned).toBe(0)
    expect(revised.rule).toMatchObject({
      id: first.rule.id,
      content: 'User prefers pnpm workspaces over npm',
      sourceMessageId: 15,
      createdAt: 1000,
      updatedAt: 3800,
      lastUsedAt: 3800,
    })
    expect(db.searchRules('rule-111111', { query: 'workspaces', now: 3850 })).toHaveLength(1)
    expect(db.listRulesForAgentsMd('rule-111111')[0].id).toBe(first.rule.id)
    db.verifyFtsIntegrity()

    // Restore timestamp for tie-order check below by re-updating decision.
    const decisionAfter = db.updateRule('rule-111111', {
      id: decision.rule.id,
      content: 'Architecture decision: use SQLite WAL mode with foreign keys',
      now: 3900,
    })
    expect(decisionAfter.updated).toBe(true)

    // FTS search over rules + last_used_at refresh (for Rules panel recency & LRU pruning),
    // while listRulesForAgentsMd keeps stable updated_at DESC, id DESC order.
    const tiedRuleA = db.addRule('rule-111111', { content: 'Tie timestamp rule A', now: 4000 })
    const tiedRuleB = db.addRule('rule-111111', { content: 'Tie timestamp rule B', now: 4000 })
    const orderBeforeSearch = db.listRulesForAgentsMd('rule-111111').map((r) => r.id)
    expect(orderBeforeSearch).toEqual([tiedRuleB.rule.id, tiedRuleA.rule.id, decision.rule.id, first.rule.id])

    const hits = db.searchRules('rule-111111', { query: 'pnpm', now: 5000 })
    expect(hits).toHaveLength(1)
    expect(hits[0].id).toBe(first.rule.id)
    expect(hits[0].lastUsedAt).toBe(5000)

    // Rules panel listRules reflects recency (first rule touched to 5000 moves first),
    // but listRulesForAgentsMd remains strictly updated_at DESC, id DESC.
    expect(db.listRules('rule-111111')[0].id).toBe(first.rule.id)
    expect(db.listRulesForAgentsMd('rule-111111').map((r) => r.id)).toEqual(orderBeforeSearch)
    db.deleteRule('rule-111111', tiedRuleA.rule.id)
    db.deleteRule('rule-111111', tiedRuleB.rule.id)

    // Bot-scoped single delete rejects cross-bot and missing IDs and removes FTS + row in a tx.
    expect(db.deleteRule('rule-111111', otherBotRule.rule.id)).toBeNull()
    expect(db.deleteRule('rule-111111', 999999)).toBeNull()
    const removed = db.deleteRule('rule-111111', decision.rule.id)
    expect(removed?.id).toBe(decision.rule.id)
    expect(removed?.content).toContain('WAL mode')
    expect(db.searchRules('rule-111111', { query: 'WAL', now: 6000 })).toHaveLength(0)
    expect(db.listRules('rule-222222')).toHaveLength(1)
    db.verifyFtsIntegrity()

    // Prune policy: cap at 500 rules per bot, evicting oldest last_used_at while preserving recently searched entries.
    const keepOldestId = first.rule.id
    for (let i = 0; i < BOT_RULE_MAX_PER_BOT + 12; i++) {
      db.addRule('rule-111111', {
        content: `Durable item number ${i} with unique tag tok${i}`,
        now: 10_000 + i,
      })
      // Keep the very first rule fresh by searching it partway through so it survives eviction.
      if (i === 50) {
        db.searchRules('rule-111111', { query: 'pnpm', now: 900_000 })
      }
    }

    const remaining = db.listRules('rule-111111')
    expect(remaining).toHaveLength(BOT_RULE_MAX_PER_BOT)
    // The searched rule (last_used_at = 900_000) survived while older untouched items were evicted.
    expect(remaining.some((r) => r.id === keepOldestId)).toBe(true)
    expect(remaining.some((r) => r.content.includes('tok0'))).toBe(false)
    expect(remaining.some((r) => r.content.includes(`tok${BOT_RULE_MAX_PER_BOT + 11}`))).toBe(true)
    db.verifyFtsIntegrity()
  })

  it('renders capped rules into AGENTS.md with truncation note, refreshes on mutations only, survives restart, and isolates write failures', async () => {
    expect(BOT_RULE_PROMPT_MAX_TOKENS).toBe(4_000)

    // Verify 50-item cap and plural/singular truncation notes on renderBotRulesSection.
    const exact50 = Array.from({ length: 50 }, (_, i) => ({
      content: `Saved project rule #${i}`,
    }))
    const sectionExact50 = renderBotRulesSection(exact50)
    expect(sectionExact50.startsWith('## Rules\n\n')).toBe(true)
    expect(sectionExact50.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
    expect(sectionExact50).not.toContain('list_rules')

    const rules51 = Array.from({ length: 51 }, (_, i) => ({
      content: `Saved project rule #${i}`,
    }))
    const section51 = renderBotRulesSection(rules51)
    expect(section51.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
    expect(section51).toContain('\n\n…and 1 more rule; use `list_rules`')

    const manyRules = Array.from({ length: 80 }, (_, i) => ({
      content: `Saved project rule #${i}`,
    }))
    const section50 = renderBotRulesSection(manyRules)
    expect(section50.startsWith('## Rules\n\n')).toBe(true)
    const section50Bullets = section50.split('\n').filter((line) => line.startsWith('- '))
    expect(section50Bullets).toHaveLength(50)
    expect(section50Bullets[0]).toBe('- Saved project rule #0')
    expect(section50).toContain('\n\n…and 30 more rules; use `list_rules`')

    // Verify tight token cap stays within budget and appends truncation note.
    const tightTokenSection = renderBotRulesSection(manyRules, { maxItems: 50, maxTokens: 60 })
    const tightBullets = tightTokenSection.split('\n').filter((line) => line.startsWith('- '))
    expect(tightBullets.length).toBeGreaterThan(0)
    expect(tightBullets.length).toBeLessThan(10)
    expect(estimatePromptTokens(tightTokenSection)).toBeLessThanOrEqual(60)
    expect(tightTokenSection).toContain(`…and ${80 - tightBullets.length} more rules; use \`list_rules\``)

    // Verify 4,000-token cap allows >2,000 tokens without truncation and caps >4,000 tokens with note.
    const mediumRules = Array.from({ length: 12 }, (_, i) => ({
      content: `Rule ${i}: ${'detail '.repeat(140).trim()}`,
    }))
    const sectionMedium = renderBotRulesSection(mediumRules)
    expect(estimatePromptTokens(sectionMedium)).toBeGreaterThan(2_000)
    expect(estimatePromptTokens(sectionMedium)).toBeLessThanOrEqual(4_000)
    expect(sectionMedium.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(12)
    expect(sectionMedium).not.toContain('list_rules')

    const largeRules = Array.from({ length: 30 }, (_, i) => ({
      content: `Large rule ${i}: ${'detail '.repeat(140).trim()}`,
    }))
    const sectionLarge = renderBotRulesSection(largeRules)
    const largeBullets = sectionLarge.split('\n').filter((line) => line.startsWith('- '))
    expect(largeBullets.length).toBeGreaterThan(10)
    expect(largeBullets.length).toBeLessThan(30)
    expect(estimatePromptTokens(sectionLarge)).toBeLessThanOrEqual(4_000)
    expect(sectionLarge).toContain(`…and ${30 - largeBullets.length} more rules; use \`list_rules\``)

    // Per-turn instructions never contain rules.
    expect(renderBotTurnInstructions()).toBe('')

    // End-to-end manager test: add_rule refreshes AGENTS.md, list_rules does NOT rewrite it,
    // remove_rule refreshes AGENTS.md, restart keeps AGENTS.md and clean user prompts (no ## Rules in turn instructions),
    // IPC deleteRule broadcasts/audits/refreshes AGENTS.md, and write failures are best-effort.
    const dataDir = await makeTempDir()
    const ruleBroadcasts: Array<AppEvents['bots:knowledge']> = []
    let failWrites = false
    let writeCount = 0
    const writeSpy = async (target: string, content: string) => {
      writeCount++
      if (failWrites) throw new Error('simulated EACCES')
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
    }
    let turn = 0
    let firstRuleId = 0
    let secondRuleId = 0
    const fake1 = createFakeBackend({
      onPrompt: async (_msg, emit, sessionOptions) => {
        turn++
        const addRule = sessionOptions.customTools?.find((t) => t.name === 'add_rule')
        const listRules = sessionOptions.customTools?.find((t) => t.name === 'list_rules')
        const updateRule = sessionOptions.customTools?.find((t) => t.name === 'update_rule')
        const removeRule = sessionOptions.customTools?.find((t) => t.name === 'remove_rule')
        if (turn === 1) {
          const added1 = await addRule?.execute({ content: 'User timezone is Pacific/Auckland' })
          firstRuleId = (added1?.details as { rule: { id: number } }).rule.id
          const added2 = await addRule?.execute({ content: 'Temporary formatting note' })
          secondRuleId = (added2?.details as { rule: { id: number } }).rule.id
          emit({ type: 'text', delta: 'Rules saved!' })
        } else if (turn === 2) {
          await listRules?.execute({ query: 'timezone' })
          emit({ type: 'text', delta: 'Listed rules.' })
        } else if (turn === 3) {
          // Same-content update_rule is a no-op: no AGENTS.md rewrite or reorder.
          await updateRule?.execute({ id: firstRuleId, content: '  user timezone is pacific/auckland. ' })
          emit({ type: 'text', delta: 'Rule unchanged.' })
        } else if (turn === 4) {
          // Real update_rule revises in place and refreshes AGENTS.md.
          await updateRule?.execute({ id: firstRuleId, content: 'User timezone is Pacific/Auckland (NZDT)' })
          emit({ type: 'text', delta: 'Updated timezone rule.' })
        } else if (turn === 5) {
          await removeRule?.execute({ id: secondRuleId })
          emit({ type: 'text', delta: 'Removed temporary rule.' })
        } else if (turn === 6) {
          await addRule?.execute({ content: 'Saved during disk failure' })
          await updateRule?.execute({
            id: firstRuleId,
            content: 'User timezone is Pacific/Auckland (updated during disk failure)',
          })
          emit({ type: 'text', delta: 'Saved despite disk error.' })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const settled1Waiters: Array<() => void> = []
    const mgr1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dataDir,
      writeAgentsMd: writeSpy,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:knowledge') ruleBroadcasts.push(payload as AppEvents['bots:knowledge'])
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settled1Waiters.splice(0)) done()
        }
      },
    })
    const bot = await mgr1.api.create({ name: 'RulesAssistant', about: 'Be helpful.' })
    const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'AGENTS.md')
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Rules\n')

    // Turn 1: add_rule refreshes AGENTS.md with both rules in updated_at DESC, id DESC order.
    const p1 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Save my timezone and temp note')
    await p1
    expect(ruleBroadcasts.at(-1)?.botId).toBe(bot.id)
    expect(fake1.receivedPrompts[0].message).not.toContain('<turn-instructions>')
    const afterAdd = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterAdd).toContain('\n\n## Rules\n\n- Temporary formatting note\n- User timezone is Pacific/Auckland')
    expect(afterAdd.indexOf('\n## OpenGit tools\n')).toBeLessThan(afterAdd.indexOf('\n## Rules\n'))

    // Turn 2: read-only list_rules touches last_used_at but MUST NOT rewrite AGENTS.md or alter order.
    const writesBeforeList = writeCount
    const p2 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Check my timezone rule')
    await p2
    expect(writeCount).toBe(writesBeforeList)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(afterAdd)

    // Turn 3: same-content update_rule no-op MUST NOT rewrite AGENTS.md, broadcast, or reorder rules.
    const writesBeforeNoop = writeCount
    const broadcastsBeforeNoop = ruleBroadcasts.length
    const p3 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Re-save same timezone rule')
    await p3
    expect(writeCount).toBe(writesBeforeNoop)
    expect(ruleBroadcasts.length).toBe(broadcastsBeforeNoop)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(afterAdd)

    // Turn 4: real update_rule revises in place, broadcasts knowledge, and refreshes AGENTS.md.
    const p4 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Update timezone rule with NZDT')
    await p4
    expect(ruleBroadcasts.length).toBe(broadcastsBeforeNoop + 1)
    const afterUpdate = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterUpdate).toContain('## Rules\n\n- User timezone is Pacific/Auckland (NZDT)\n- Temporary formatting note')
    expect(afterUpdate).not.toContain('- User timezone is Pacific/Auckland\n')
    expect((await mgr1.api.listRules(bot.id)).find((r) => r.id === firstRuleId)?.content).toBe(
      'User timezone is Pacific/Auckland (NZDT)',
    )

    // Turn 5: remove_rule refreshes AGENTS.md without the deleted rule.
    const p5 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Remove the temporary note')
    await p5
    const afterRemove = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterRemove).toContain('## Rules\n\n- User timezone is Pacific/Auckland (NZDT)')
    expect(afterRemove).not.toContain('Temporary formatting note')

    // Turn 6: best-effort write failure on add_rule and update_rule keeps SQLite updates and leaves old AGENTS.md intact.
    failWrites = true
    const p6 = new Promise<void>((r) => settled1Waiters.push(r))
    await mgr1.api.prompt(bot.id, 'Save and update rule while disk fails')
    await p6
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(afterRemove)
    const rulesAfterFailure = await mgr1.api.listRules(bot.id)
    expect(rulesAfterFailure.some((r) => r.content === 'Saved during disk failure')).toBe(true)
    expect(
      rulesAfterFailure.some(
        (r) => r.id === firstRuleId && r.content === 'User timezone is Pacific/Auckland (updated during disk failure)',
      ),
    ).toBe(true)
    failWrites = false
    mgr1.shutdown()

    // Restart with a fresh BotsApi instance pointing to the same dataDir:
    // startup refresh reconciles the rule saved during the earlier write failure into AGENTS.md,
    // while user turns stay free of <turn-instructions> / ## Rules.
    const fake2 = createFakeBackend()
    const settled2Waiters: Array<() => void> = []
    const restartsBroadcasts: Array<AppEvents['bots:knowledge']> = []
    const mgr2 = createBotsApi({
      backend: fake2.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:knowledge') restartsBroadcasts.push(payload as AppEvents['bots:knowledge'])
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settled2Waiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr2.shutdown())
    await mgr2.ready

    const afterRestartAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterRestartAgentsMd).toContain('- Saved during disk failure')
    expect(afterRestartAgentsMd).toContain('- User timezone is Pacific/Auckland (updated during disk failure)')

    const p7 = new Promise<void>((r) => settled2Waiters.push(r))
    await mgr2.api.prompt(bot.id, 'What timezone am I in?')
    await p7

    expect(fake2.receivedPrompts[0].message).toBe('[Message from the user:]\n\nWhat timezone am I in?')
    expect(fake2.receivedPrompts[0].message).not.toContain('## Rules')

    const listed = await mgr2.api.listRules(bot.id)
    expect(listed).toHaveLength(2)
    for (const rule of listed) {
      expect(await mgr2.api.deleteRule(bot.id, rule.id)).toBe(true)
    }
    expect(await mgr2.api.deleteRule(bot.id, listed[0].id)).toBe(false)
    expect(await mgr2.api.listRules(bot.id)).toEqual([])
    expect(restartsBroadcasts.at(-1)).toEqual({ botId: bot.id, items: [], memoryTags: [] })
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Rules\n')
    const botActivity = activityLog('bot')
    expect(botActivity.some((e) => e.label === 'User: Remove bot rule' && e.detail.includes('Pacific/Auckland'))).toBe(true)
  })
})

describe('idle compact-on-resume and proactive idle compaction', () => {
  it('defaults proactive idle compaction to true and ignores legacy idle keys in per-bot SQLite settings', async () => {
    expect(DEFAULT_BOTS_SETTINGS).toEqual({
      resumeCompactIdleMs: 60 * 60 * 1_000,
      resumeCompactMinTokens: 100_000,
      proactiveIdleCompact: true,
      recordAiExchanges: true,
      recordAiMetrics: true,
      messageMaxHops: 5,
      messageCollapseMaxLines: 30,
    })
    expect(defaultBotSettings()).toEqual({ showThinkingAndTools: false })

    const legacy = parseBotSettingsJson(
      JSON.stringify({
        compaction: { enabled: true, keepRecentTokens: 6_000 },
        resumeCompactIdleMs: 15 * 60 * 1_000,
        resumeCompactMinTokens: 10_000,
        proactiveIdleCompact: false,
      }),
    )
    expect(legacy).toEqual({ showThinkingAndTools: false })

    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const mgr = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const created = await mgr.api.create({
      name: 'CleanSettingsBot',
      about: 'Stay lean.',
    })
    expect(created.settings).toEqual({ showThinkingAndTools: false })
    mgr.shutdown()

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    expect(db.getBot(created.id)?.settings).toEqual({ showThinkingAndTools: false })
  })

  it('evaluates idle threshold, token floor, disabled state, and already-compacted state deterministically', () => {
    const baseTime = 1_700_000_000_000
    const oneHour = 60 * 60 * 1_000

    // Short idle preserves prompt cache as-is.
    expect(
      evaluateResumeCompaction({
        now: baseTime + 30 * 60 * 1_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
        alreadyCompacted: false,
      }),
    ).toEqual({ shouldCompact: false, reason: 'short_idle', idleMs: 30 * 60 * 1_000 })

    // Just under threshold is still short idle.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour - 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'short_idle', idleMs: oneHour - 1 })

    // Long idle above floor compacts.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 60_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 105_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: true, reason: 'compact', idleMs: oneHour + 60_000 })

    // Long idle below token floor skips compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 60_000,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 99_999,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'below_token_floor', idleMs: oneHour + 60_000 })

    // Zero threshold disables idle compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour * 4,
        lastActivityAt: baseTime,
        idleThresholdMs: 0,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'disabled', idleMs: null })

    // Missing activity, missing history, or already compacted sessions skip compaction.
    expect(
      evaluateResumeCompaction({
        now: baseTime,
        lastActivityAt: null,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
      }),
    ).toEqual({ shouldCompact: false, reason: 'no_activity', idleMs: null })

    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: false,
      }),
    ).toEqual({ shouldCompact: false, reason: 'no_history', idleMs: oneHour + 1 })

    expect(
      evaluateResumeCompaction({
        now: baseTime + oneHour + 1,
        lastActivityAt: baseTime,
        idleThresholdMs: oneHour,
        estimatedTokens: 120_000,
        minTokens: 100_000,
        hasHistory: true,
        alreadyCompacted: true,
      }),
    ).toEqual({ shouldCompact: false, reason: 'already_compacted', idleMs: oneHour + 1 })
  })

  it('skips compaction on short idle or under token floor, and queues + compacts before resuming after long idle', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    let contextTokens = 105_000
    let alreadyCompacted = false
    let hasHistory = false

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: contextTokens, alreadyCompacted, hasHistory }),
      onPrompt: (_msg, emit) => {
        hasHistory = true
        alreadyCompacted = false
        emit({ type: 'text', delta: 'Answer' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: (customInstructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~105k → ~12k tokens).' })
        alreadyCompacted = true
        return { summary: `Compacted (${customInstructions ?? ''})`, tokensBefore: 105_000, estimatedTokensAfter: 12_000 }
      },
    })

    const observedEvents: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
      now: () => clock,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          observedEvents.push(event)
          if (event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'ResumeBot', about: 'Be helpful.' })

    // Turn 1: initial message has no prior activity -> no compaction.
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'Initial prompt')
    await s1
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 2 after short idle (45 min < 60 min) with 105k tokens -> preserves session as-is.
    clock += 45 * 60 * 1_000
    const s2 = waitSettled()
    await manager.api.prompt(bot.id, 'Short idle prompt')
    await s2
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 3 after long idle (65 min > 60 min) but under token floor (80k < 100k) -> skips compaction.
    clock += 65 * 60 * 1_000
    contextTokens = 80_000
    const s3 = waitSettled()
    await manager.api.prompt(bot.id, 'Below floor prompt')
    await s3
    expect(fake.compactCalls).toHaveLength(0)

    // Turn 4 after long idle (65 min > 60 min) AND above token floor (105k >= 100k) -> queues & compacts BEFORE prompt.
    clock += 65 * 60 * 1_000
    contextTokens = 105_000
    observedEvents.length = 0
    fake.callLog.length = 0

    const quote: MessageQuote = { messageId: '1', author: 'user', excerpt: 'Initial prompt' }
    const s4 = waitSettled()
    await manager.api.prompt(bot.id, 'Long idle prompt', { quote })
    await s4

    expect(fake.compactCalls).toEqual([
      { sessionId: bot.id, customInstructions: BOT_RESUME_COMPACTION_INSTRUCTIONS },
    ])
    expect(fake.callLog).toEqual([
      `compact:${BOT_RESUME_COMPACTION_INSTRUCTIONS}`,
      expect.stringContaining('prompt:'),
    ])
    expect(fake.receivedPrompts.at(-1)?.message).toContain('> Initial prompt')
    expect(fake.receivedPrompts.at(-1)?.message).toContain('Long idle prompt')

    // Verify exact UI event sequence: queued -> compaction notices -> queued_removed -> user -> assistant -> settled.
    const sequence = observedEvents.map((e) => (e.type === 'notice' ? `notice:${e.text}` : e.type))
    const queuedIdx = sequence.indexOf('queued')
    const startNoticeIdx = sequence.indexOf('notice:Compacting the conversation…')
    const endNoticeIdx = sequence.indexOf('notice:Compacted conversation (~105k → ~12k tokens).')
    const removedIdx = sequence.indexOf('queued_removed')
    const userIdx = sequence.indexOf('user')
    const settledIdx = sequence.indexOf('settled')
    expect(queuedIdx).toBeGreaterThanOrEqual(0)
    expect(startNoticeIdx).toBeGreaterThan(queuedIdx)
    expect(endNoticeIdx).toBeGreaterThan(startNoticeIdx)
    expect(removedIdx).toBeGreaterThan(endNoticeIdx)
    expect(userIdx).toBeGreaterThan(removedIdx)
    expect(settledIdx).toBeGreaterThan(userIdx)

    // Already compacted session does not re-compact if another long idle passes before any new turn was persisted after compaction.
    await manager.api.compact(bot.id)
    expect(alreadyCompacted).toBe(true)
    clock += 75 * 60 * 1_000
    const compactCountBefore = fake.compactCalls.length
    const s5 = waitSettled()
    await manager.api.prompt(bot.id, 'After manual compact and idle')
    await s5
    expect(fake.compactCalls.length).toBe(compactCountBefore)
  })

  it('cancels queued prompt cleanly when aborted mid-resume-compaction', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    const compactGate: { resolve: ((val: BotCompactionResult) => void) | null } = { resolve: null }
    let compactStarted: (() => void) | null = null
    const waitCompactStart = new Promise<void>((r) => {
      compactStarted = r
    })

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory: true }),
      onCompact: (_instructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        compactStarted?.()
        return new Promise<BotCompactionResult>((resolve) => {
          compactGate.resolve = resolve
        })
      },
    })

    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
      now: () => clock,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          events.push(event)
          if (event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Abortable', about: 'Test abort.' })
    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await manager.api.prompt(bot.id, 'Turn one')
    await s1

    clock += 70 * 60 * 1_000
    events.length = 0
    const promptsBefore = fake.receivedPrompts.length
    await manager.api.prompt(bot.id, 'Should be cancelled')
    await waitCompactStart

    await manager.api.abort(bot.id)
    compactGate.resolve?.({ summary: 'Late summary', tokensBefore: 110_000, estimatedTokensAfter: 12_000 })
    await new Promise((r) => setTimeout(r, 20))

    expect(events.some((e) => e.type === 'queued')).toBe(true)
    expect(events.some((e) => e.type === 'queued_removed')).toBe(true)
    expect(fake.receivedPrompts.length).toBe(promptsBefore)
    const noticeTexts = events
      .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
      .map((e) => e.text)
    expect(noticeTexts).toEqual(['Compacting the conversation…', 'Compaction cancelled.'])
  })

  it('never blocks the user prompt when resume compaction fails (fake backend and real piBackend failing summarization endpoint)', async () => {
    // 1. Fake backend throwing during compact() after emitting start notice without compaction_end.
    const dataDir1 = await makeTempDir()
    let clock1 = 1_700_000_000_000
    let hasHistory = false
    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory }),
      onPrompt: (_msg, emit) => {
        hasHistory = true
        emit({ type: 'text', delta: 'Normal reply after failed compact' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: (_instructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
        throw new Error('summarizer unavailable')
      },
    })
    const settled1: Array<() => void> = []
    const events1: AgentChatEvent[] = []
    const mgrFake = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir1,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
      now: () => clock1,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          events1.push(event)
          if (event.type === 'settled') {
            for (const done of settled1.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => mgrFake.shutdown())

    const bot1 = await mgrFake.api.create({ name: 'Resilient', about: 'Always answer.' })
    const w1 = new Promise<void>((r) => settled1.push(r))
    await mgrFake.api.prompt(bot1.id, 'First message')
    await w1

    clock1 += 75 * 60 * 1_000
    events1.length = 0
    const w2 = new Promise<void>((r) => settled1.push(r))
    await mgrFake.api.prompt(bot1.id, 'Must still be answered')
    await w2

    expect(fake.compactCalls).toHaveLength(1)
    expect(fake.receivedPrompts.at(-1)?.message).toBe('[Message from the user:]\n\nMust still be answered')
    const detail1 = await mgrFake.api.open(bot1.id)
    expect(detail1.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Normal reply after failed compact'))).toBe(true)

    // Live events included the transient start + one terminal failure notice; SQLite persisted only the terminal failure notice.
    const liveNotices1 = events1.filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
    expect(liveNotices1.map((n) => ({ tone: n.tone, text: n.text }))).toEqual([
      { tone: 'info', text: 'Compacting the conversation…' },
      { tone: 'error', text: 'Compaction failed: summarizer unavailable' },
    ])
    const db1 = openBotsDb(path.join(dataDir1, 'bots.sqlite'))
    try {
      const storedNotices1 = db1
        .listMessages(bot1.id)
        .filter((row) => row.kind === 'notice')
        .map((row) => JSON.parse(row.payload) as { text: string; tone: string })
      expect(storedNotices1).toEqual([
        expect.objectContaining({ tone: 'error', text: 'Compaction failed: summarizer unavailable' }),
      ])
    } finally {
      db1.close()
    }

    // 2. Real piBackend against a failing HTTP 400 summarization endpoint.
    const dataDir2 = await makeTempDir()
    let clock2 = 1_700_000_000_000
    let summarizationAttempts = 0
    const server = await startFakeOpenAiServer((body) => {
      const serialized = JSON.stringify(body.messages ?? [])
      if (serialized.includes('<conversation>')) {
        summarizationAttempts++
        return { status: 400, error: 'Summarization endpoint rejected request' }
      }
      if (serialized.includes('Resuming despite failure')) {
        return 'Delivered despite failed compaction!'
      }
      return 'Stored earlier context. '.repeat(20)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startReal = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir2, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const waiters: Array<() => void> = []
      const events: AgentChatEvent[] = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir2,
        initialSettings: aiSettings,
        initialBotsSettings: {
          ...DEFAULT_BOTS_SETTINGS,
          resumeCompactIdleMs: 30 * 60 * 1_000,
          resumeCompactMinTokens: 200,
          proactiveIdleCompact: false,
        },
        now: () => clock2,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event') {
            const event = (payload as AppEvents['bots:event']).event
            events.push(event)
            if (event.type === 'settled') {
              for (const done of waiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled: () => new Promise<void>((r) => waiters.push(r)) }
    }

    const run1 = startReal()
    const bot2 = await run1.manager.api.create({
      name: 'ResilientReal',
      about: 'Stay helpful.',
    })
    const r1 = run1.waitSettled()
    await run1.manager.api.prompt(bot2.id, `Context one: ${'alpha '.repeat(120)}`)
    await r1
    const r2 = run1.waitSettled()
    await run1.manager.api.prompt(bot2.id, `Context two: ${'beta '.repeat(120)}`)
    await r2
    run1.manager.shutdown()

    // Simulate app restart after >30 min idle.
    clock2 += 31 * 60 * 1_000
    const run2 = startReal()
    closeables.push(() => run2.manager.shutdown())
    const r3 = run2.waitSettled()
    await run2.manager.api.prompt(bot2.id, 'Resuming despite failure')
    await r3

    expect(summarizationAttempts).toBe(1)
    const detail2 = await run2.manager.api.open(bot2.id)
    expect(
      detail2.transcript.items.some((i) => i.kind === 'assistant' && i.text.includes('Delivered despite failed compaction!')),
    ).toBe(true)
    const realErrorNotices = run2.events.filter(
      (e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice' && e.tone === 'error',
    )
    expect(realErrorNotices).toHaveLength(1)
    const db2 = openBotsDb(path.join(dataDir2, 'bots.sqlite'))
    try {
      const persisted2 = db2
        .listMessages(bot2.id)
        .filter((row) => row.kind === 'notice')
        .map((row) => JSON.parse(row.payload) as { text: string; tone: string })
      expect(persisted2.some((n) => n.text === 'Compacting the conversation…')).toBe(false)
      expect(persisted2.filter((n) => n.tone === 'error')).toHaveLength(1)
    } finally {
      db2.close()
    }
  })

  it('does not persist stale compaction start across mid-compaction shutdown and avoids duplicate failure notices on manual compact', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    let compactStartedResolve: (() => void) | null = null
    const compactStarted = new Promise<void>((r) => {
      compactStartedResolve = r
    })
    let mode: 'hang' | 'succeed' | 'throw-no-end' | 'throw-with-end' = 'hang'
    let alreadyCompacted = false

    const makeManager = () => {
      const fake = createFakeBackend({
        getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted, hasHistory: true }),
        onPrompt: (_msg, emit) => {
          alreadyCompacted = false
          emit({ type: 'text', delta: 'Reply' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
        onCompact: (_instructions, emit) => {
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
          if (mode === 'hang') {
            compactStartedResolve?.()
            return new Promise<BotCompactionResult>(() => undefined)
          }
          if (mode === 'throw-no-end') {
            throw new Error('backend crashed')
          }
          if (mode === 'throw-with-end') {
            emit({ type: 'notice', tone: 'error', text: 'Compaction failed: Already compacted' })
            throw new Error('Already compacted')
          }
          alreadyCompacted = true
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~110k → ~10k tokens).' })
          return { summary: 'Done', tokensBefore: 110_000, estimatedTokensAfter: 10_000 }
        },
      })
      const events: AgentChatEvent[] = []
      const settledWaiters: Array<() => void> = []
      const manager = createBotsApi({
        backend: fake.backend,
        dataDir: () => dataDir,
        initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
        now: () => clock,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event') {
            const event = (payload as AppEvents['bots:event']).event
            events.push(event)
            if (event.type === 'settled') {
              for (const done of settledWaiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled: () => new Promise<void>((r) => settledWaiters.push(r)) }
    }

    // 1. Start compaction, shut down while still in flight.
    const run1 = makeManager()
    const bot = await run1.manager.api.create({ name: 'ShutdownSafe', about: 'Be concise.' })
    const s1 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, 'Initial turn')
    await s1

    clock += 70 * 60 * 1_000
    await run1.manager.api.prompt(bot.id, 'Triggers hanging resume compact')
    await compactStarted
    run1.manager.shutdown()

    // 2. Restart: hydrated transcript must have NO stale "Compacting the conversation…".
    mode = 'succeed'
    const run2 = makeManager()
    closeables.push(() => run2.manager.shutdown())
    const reopened = await run2.manager.api.open(bot.id)
    expect(
      reopened.transcript.items.some((i) => i.kind === 'notice' && i.text === 'Compacting the conversation…'),
    ).toBe(false)

    // 3. Sending after long idle emits exactly ONE live start notice and ONE terminal compacted notice; SQLite persists only the terminal notice.
    const s2 = run2.waitSettled()
    await run2.manager.api.prompt(bot.id, 'Resume cleanly after restart')
    await s2
    const run2Notices = run2.events
      .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
      .map((e) => e.text)
    expect(run2Notices).toEqual([
      'Compacting the conversation…',
      'Compacted conversation (~110k → ~10k tokens).',
    ])

    // 4. Manual compact that throws without compaction_end emits one terminal failure notice.
    run2.events.length = 0
    mode = 'throw-no-end'
    await expect(run2.manager.api.compact(bot.id)).rejects.toThrow('backend crashed')
    expect(
      run2.events
        .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
        .map((e) => ({ tone: e.tone, text: e.text })),
    ).toEqual([
      { tone: 'info', text: 'Compacting the conversation…' },
      { tone: 'error', text: 'Compaction failed: backend crashed' },
    ])

    // 5. Manual compact that already emitted compaction_end before throwing does not duplicate the terminal error notice.
    run2.events.length = 0
    mode = 'throw-with-end'
    await expect(run2.manager.api.compact(bot.id)).rejects.toThrow('Already compacted')
    expect(
      run2.events
        .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
        .map((e) => ({ tone: e.tone, text: e.text })),
    ).toEqual([
      { tone: 'info', text: 'Compacting the conversation…' },
      { tone: 'error', text: 'Compaction failed: Already compacted' },
    ])

    // SQLite contains zero transient start notices across all runs.
    const verifyDb = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    try {
      const persisted = verifyDb
        .listMessages(bot.id)
        .filter((row) => row.kind === 'notice')
        .map((row) => JSON.parse(row.payload).text as string)
      expect(persisted).toEqual([
        'Compacted conversation (~110k → ~10k tokens).',
        'Compaction failed: backend crashed',
        'Compaction failed: Already compacted',
      ])
    } finally {
      verifyDb.close()
    }
  })

  it('normalizes legacy unmatched compaction start notices on hydration, history reads, and subsequent idle resume', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000

    // Seed a bot and legacy bot_messages rows matching a pre-fix interrupted compaction.
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    const botId = 'bot-legacy1180'
    db.insertBot({
      id: botId,
      name: 'LegacyCompactor',
      createdAt: clock,
      updatedAt: clock,
      about: 'Be helpful.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: 'chat-history.jsonl',
      greeted: true,
      lastMessage: 'Earlier reply',
      lastMessageAt: clock,
      unread: 0,
    })
    db.insertMessage(botId, { kind: 'user', text: 'Earlier message', at: clock }, clock)
    db.insertMessage(botId, { kind: 'assistant', text: 'Earlier reply', thinking: '', streaming: false, at: clock + 10 }, clock + 10)
    // Historical completed pair (must remain intact).
    const pairedStartId = db.insertMessage(
      botId,
      { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: clock + 20 },
      clock + 20,
    )
    db.insertMessage(
      botId,
      { kind: 'notice', text: 'Compacted conversation (~20k → ~4k tokens).', tone: 'info', at: clock + 30 },
      clock + 30,
    )
    // Legacy unmatched trailing start notice (simulating shutdown/crash before compaction_end).
    const staleStartId = db.insertMessage(
      botId,
      { kind: 'notice', text: 'Compacting the conversation…', tone: 'info', at: clock + 3_600_000 },
      clock + 3_600_000,
    )

    // Before hydration, bot_read_message and filter-only bot_search_history must already normalize the unmatched row without touching the paired row.
    expect(db.readMessage(botId, pairedStartId)?.text).toBe('Compacting the conversation…')
    expect(db.readMessage(botId, staleStartId)?.text).toBe('Compaction interrupted.')
    const noticeHits = db.searchMessages(botId, { kind: 'notice' })
    expect(noticeHits.find((h) => h.id === staleStartId)?.excerpt).toBe('Compaction interrupted.')
    expect(noticeHits.find((h) => h.id === pairedStartId)?.excerpt).toBe('Compacting the conversation…')
    db.close()

    // Restart after idle threshold: open() normalizes the legacy unmatched row.
    clock += 2 * 3_600_000
    const makeResumeManager = () => {
      const fake = createFakeBackend({
        getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory: true }),
        onPrompt: (_msg, emit) => {
          emit({ type: 'text', delta: 'Resumed after legacy cleanup' })
          emit({ type: 'message_end' })
          emit({ type: 'settled', aborted: false })
        },
        onCompact: (_instructions, emit) => {
          emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…', transient: true })
          emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~110k → ~9k tokens).' })
          return { summary: 'Fresh summary', tokensBefore: 110_000, estimatedTokensAfter: 9_000 }
        },
      })
      const events: AgentChatEvent[] = []
      const settledWaiters: Array<() => void> = []
      const manager = createBotsApi({
        backend: fake.backend,
        dataDir: () => dataDir,
        initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
        now: () => clock,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event') {
            const event = (payload as AppEvents['bots:event']).event
            events.push(event)
            if (event.type === 'settled') {
              for (const done of settledWaiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled: () => new Promise<void>((r) => settledWaiters.push(r)) }
    }

    const run1 = makeResumeManager()
    const opened = await run1.manager.api.open(botId)
    expect(
      opened.transcript.items
        .filter((i): i is Extract<typeof i, { kind: 'notice' }> => i.kind === 'notice')
        .map((i) => i.text),
    ).toEqual([
      'Compacting the conversation…',
      'Compacted conversation (~20k → ~4k tokens).',
      'Compaction interrupted.',
    ])

    // Sending a prompt after idle triggers exactly one live start + one terminal result (never two consecutive start notices).
    const s1 = run1.waitSettled()
    await run1.manager.api.prompt(botId, 'Next message after idle')
    await s1
    const afterResume = await run1.manager.api.open(botId)
    expect(
      afterResume.transcript.items
        .filter((i): i is Extract<typeof i, { kind: 'notice' }> => i.kind === 'notice')
        .map((i) => i.text),
    ).toEqual([
      'Compacting the conversation…',
      'Compacted conversation (~20k → ~4k tokens).',
      'Compaction interrupted.',
      'Compacting the conversation…',
      'Compacted conversation (~110k → ~9k tokens).',
    ])
    run1.manager.shutdown()

    // Restarting again keeps the healed interrupted row distinct from the later successful compaction.
    const run2 = makeResumeManager()
    closeables.push(() => run2.manager.shutdown())
    const afterSecondRestart = await run2.manager.api.open(botId)
    expect(
      afterSecondRestart.transcript.items
        .filter((i): i is Extract<typeof i, { kind: 'notice' }> => i.kind === 'notice')
        .map((i) => i.text),
    ).toEqual([
      'Compacting the conversation…',
      'Compacted conversation (~20k → ~4k tokens).',
      'Compaction interrupted.',
      'Compacted conversation (~110k → ~9k tokens).',
    ])
  })

  it('compacts real piBackend session after restart + >30 min idle before sending the resuming turn, preserving SQLite history', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    const requestOrder: string[] = []
    let compactionPromptText = ''
    let resumedTurnPayload = ''

    const server = await startFakeOpenAiServer((body) => {
      const serialized = JSON.stringify(body.messages ?? [])
      if (serialized.includes('<conversation>')) {
        requestOrder.push('compaction')
        compactionPromptText = serialized
        return '## Goal\nUser prefers TypeScript strict mode.\n\n## Critical Context\n- Durable preferences preserved.'
      }
      if (serialized.includes('Resuming after 31m idle')) {
        requestOrder.push('resumed_prompt')
        resumedTurnPayload = serialized
        return 'Welcome back! Ready with compact context.'
      }
      requestOrder.push('initial_prompt')
      return 'Noted. '.repeat(30)
    })

    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const startReal = () => {
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: aiSettings,
      })
      const events: AgentChatEvent[] = []
      const waiters: Array<() => void> = []
      const manager = createBotsApi({
        backend,
        dataDir: () => dataDir,
        initialSettings: aiSettings,
        initialBotsSettings: {
          ...DEFAULT_BOTS_SETTINGS,
          resumeCompactIdleMs: 30 * 60 * 1_000,
          resumeCompactMinTokens: 300,
          proactiveIdleCompact: false,
        },
        now: () => clock,
        emitEvent: (ev, payload) => {
          if (ev === 'bots:event') {
            const event = (payload as AppEvents['bots:event']).event
            events.push(event)
            if (event.type === 'settled') {
              for (const done of waiters.splice(0)) done()
            }
          }
        },
      })
      return { manager, events, waitSettled: () => new Promise<void>((r) => waiters.push(r)) }
    }

    const run1 = startReal()
    const bot = await run1.manager.api.create({
      name: 'ColdResumeReal',
      about: 'Be concise.',
    })
    const t1 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, `Secret NEBULA-7711: ${'details '.repeat(160)}`)
    await t1
    const t2 = run1.waitSettled()
    await run1.manager.api.prompt(bot.id, `Second topic: ${'more '.repeat(60)}`)
    await t2
    run1.manager.shutdown()

    // Restart after 31 minutes idle -> hydrates pi session locally, compacts BEFORE sending Turn 3.
    clock += 31 * 60 * 1_000
    requestOrder.length = 0
    const run2 = startReal()
    closeables.push(() => run2.manager.shutdown())
    const t3 = run2.waitSettled()
    await run2.manager.api.prompt(bot.id, 'Resuming after 31m idle')
    await t3

    expect(requestOrder).toEqual(['compaction', 'resumed_prompt'])
    expect(compactionPromptText).toContain('Preserve only stable cross-session context — user preferences')
    expect(resumedTurnPayload).toContain('Durable preferences preserved.')
    expect(resumedTurnPayload).not.toContain('NEBULA-7711')

    const notices = run2.events
      .filter((e): e is Extract<AgentChatEvent, { type: 'notice' }> => e.type === 'notice')
      .map((e) => e.text)
    expect(notices).toContain('Compacting the conversation…')
    expect(notices.some((t) => t.startsWith('Compacted conversation'))).toBe(true)

    // SQLite transcript retains untouched pre-compaction Turn 1 verbatim.
    const detail = await run2.manager.api.open(bot.id)
    expect(detail.transcript.items.some((i) => i.kind === 'user' && i.text.includes('NEBULA-7711'))).toBe(true)
  })

  it('enables proactive idle compaction by default, respects syncBotsSettings live (including clearing and mid-turn deferral), and queues incoming prompts', async () => {
    const dataDir = await makeTempDir()
    let estimatedTokens = 25_000
    let alreadyCompacted = false
    let hasHistory = false
    let holdCompact = false
    let holdPrompt = false
    const proactiveGate: { release: ((result: BotCompactionResult) => void) | null } = { release: null }
    const promptGate: { release: (() => void) | null } = { release: null }
    let proactiveStartedResolve: (() => void) | null = null
    let promptStartedResolve: (() => void) | null = null

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens, alreadyCompacted, hasHistory }),
      onPrompt: (msg, emit) => {
        if (holdPrompt && msg.includes('HOLD_TURN')) {
          promptStartedResolve?.()
          return new Promise<void>((resolve) => {
            promptGate.release = () => {
              hasHistory = true
              alreadyCompacted = false
              emit({ type: 'text', delta: 'Replied.' })
              emit({ type: 'message_end' })
              emit({ type: 'settled', aborted: false })
              resolve()
            }
          })
        }
        hasHistory = true
        alreadyCompacted = false
        emit({ type: 'text', delta: 'Replied.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onCompact: (customInstructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting the conversation…' })
        if (holdCompact) {
          proactiveStartedResolve?.()
          return new Promise<BotCompactionResult>((resolve) => {
            proactiveGate.release = (res) => {
              alreadyCompacted = true
              emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~25k → ~4k tokens).' })
              resolve(res)
            }
          })
        }
        alreadyCompacted = true
        emit({ type: 'notice', tone: 'info', text: 'Compacted conversation (~25k → ~4k tokens).' })
        return { summary: `Proactive (${customInstructions ?? ''})`, tokensBefore: 25_000, estimatedTokensAfter: 4_000 }
      },
    })

    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialBotsSettings: {
        ...DEFAULT_BOTS_SETTINGS,
        resumeCompactIdleMs: 30,
        resumeCompactMinTokens: 5_000,
        proactiveIdleCompact: false,
      },
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const waitForCompacts = (count: number) =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 1_000
        const check = () => {
          if (fake.compactCalls.length >= count) resolve()
          else if (Date.now() > deadline) reject(new Error(`Expected ${count} compact calls, got ${fake.compactCalls.length}`))
          else setTimeout(check, 10)
        }
        check()
      })

    // 1. When proactiveIdleCompact is disabled, no background work runs while idle.
    const hotBot = await manager.api.create({
      name: 'HotBot',
      about: 'Stay warm.',
    })
    const sLazy = waitSettled()
    await manager.api.prompt(hotBot.id, 'Lazy turn')
    await sLazy
    await new Promise((r) => setTimeout(r, 80))
    expect(fake.compactCalls).toHaveLength(0)

    // 2. Enabling proactiveIdleCompact live via syncBotsSettings arms the timer on the already-idle session immediately.
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: 40,
      resumeCompactMinTokens: 5_000,
      proactiveIdleCompact: true,
    })
    await waitForCompacts(1)
    expect(fake.compactCalls[0]).toEqual({
      sessionId: hotBot.id,
      customInstructions: BOT_RESUME_COMPACTION_INSTRUCTIONS,
    })

    // Subsequent prompt arrives when already compacted -> does NOT trigger redundant compaction.
    const sHot2 = waitSettled()
    await manager.api.prompt(hotBot.id, 'Hot turn 2')
    await sHot2
    expect(fake.compactCalls).toHaveLength(1)

    // 3. Setting threshold to 0 live clears the pending timer on the idle session immediately.
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: 0,
      resumeCompactMinTokens: 5_000,
      proactiveIdleCompact: true,
    })
    await new Promise((r) => setTimeout(r, 80))
    expect(fake.compactCalls).toHaveLength(1)

    // 4. Updating settings mid-turn does not disturb the active turn; it takes effect when the turn settles.
    holdPrompt = true
    const promptStarted = new Promise<void>((r) => {
      promptStartedResolve = r
    })
    const sHold = waitSettled()
    await manager.api.prompt(hotBot.id, 'HOLD_TURN')
    await promptStarted
    manager.syncBotsSettings({
      ...DEFAULT_BOTS_SETTINGS,
      resumeCompactIdleMs: 30,
      resumeCompactMinTokens: 5_000,
      proactiveIdleCompact: true,
    })
    await new Promise((r) => setTimeout(r, 60))
    expect(fake.compactCalls).toHaveLength(1)
    holdPrompt = false
    promptGate.release?.()
    await sHold
    await waitForCompacts(2)

    // 5. Prompt arriving while proactive idle compaction is in flight queues behind it and dispatches right after.
    holdCompact = true
    const proactiveStarted = new Promise<void>((r) => {
      proactiveStartedResolve = r
    })
    const sHot3 = waitSettled()
    await manager.api.prompt(hotBot.id, 'Hot turn 3')
    await sHot3
    await proactiveStarted

    const sQueued = waitSettled()
    await manager.api.prompt(hotBot.id, 'Arrived mid-proactive-compaction')
    expect(fake.receivedPrompts.at(-1)?.message).toBe('[Message from the user:]\n\nHot turn 3')
    proactiveGate.release?.({ summary: 'Done', tokensBefore: 25_000, estimatedTokensAfter: 4_000 })
    await sQueued
    expect(fake.receivedPrompts.at(-1)?.message).toBe('[Message from the user:]\n\nArrived mid-proactive-compaction')
  })

  it('keeps bots with reasoningEffort: null isolated on ai.reasoningEffort instead of ai.chatReasoningEffort', async () => {
    const dataDir = await makeTempDir('opengit-bot-effort-data-')
    const agentDir = await makeTempDir('opengit-bot-effort-agent-')
    const server = await startFakeOpenAiServer(() => 'Bot reply.')
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: '',
          models: [{ id: 'thinker', name: 'Thinker', reasoning: true }],
        },
      ],
      defaultModel: { provider: 'local', id: 'thinker' },
      chatModel: null,
      reasoningEffort: 'low',
      chatReasoningEffort: 'high',
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: ai })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: ai,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'IsoBot',
      about: 'Inherit default effort.',
      reasoningEffort: null,
    })
    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'First bot turn')
    await turn1
    expect(server.requests[0]?.reasoning_effort).toBe('low')

    const updatedAi: AiSettings = { ...ai, chatReasoningEffort: 'max' }
    await backend.syncSettings(updatedAi)
    await manager.syncSettings(updatedAi)

    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Second bot turn')
    await turn2
    expect(server.requests[1]?.reasoning_effort).toBe('low')
  })

  it('uses powershell by default on win32, syncs idle bots, defers mid-stream, and respects readonly mode', async () => {
    const dataDir = await makeTempDir('opengit-bot-shell-data-')
    const agentDir = await makeTempDir('opengit-bot-shell-agent-')
    const recorded: Array<{ tools: string[]; content: string }> = []
    let holdSlow = false
    const slowGate: { release: (() => void) | null } = { release: null }
    let slowStartedResolve: (() => void) | null = null

    const server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk as Buffer))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string }; name?: string }>
        }
        const tools = (body.tools ?? [])
          .map((t) => t.function?.name ?? t.name)
          .filter((n): n is string => typeof n === 'string')
          .sort()
        const userText = JSON.stringify(body.messages?.at(-1)?.content ?? '')
        recorded.push({ tools, content: userText })

        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const finish = () => {
          res.write(`data: ${JSON.stringify({ id: 'b1', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ id: 'b2', object: 'chat.completion.chunk', created: 0, model: 'stand-in', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
          res.end('data: [DONE]\n\n')
        }
        if (holdSlow && userText.includes('SLOW_BOT_SHELL')) {
          slowStartedResolve?.()
          slowGate.release = finish
        } else {
          finish()
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closeables.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}/v1`

    const baseAi: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: baseAi, platform: 'win32' })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: baseAi,
      platform: 'win32',
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'WinShellBot', about: 'Use shell.' })

    // 1. Default win32 bot session enables powershell (never bash) alongside custom tools.
    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 1')
    await turn1
    expect(recorded[0]!.tools).toContain('powershell')
    expect(recorded[0]!.tools).not.toContain('bash')
    expect(recorded[0]!.tools).toContain('add_rule')

    // 2. Idle syncSettings switches bot session to bash immediately.
    const bashAi: AiSettings = { ...baseAi, windowsShellTool: 'bash' }
    await backend.syncSettings(bashAi)
    await manager.syncSettings(bashAi)
    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 2')
    await turn2
    expect(recorded[1]!.tools).toContain('bash')
    expect(recorded[1]!.tools).not.toContain('powershell')

    // 3. Mid-stream syncSettings defers switch back to powershell until settlement.
    holdSlow = true
    const slowStarted = new Promise<void>((resolve) => {
      slowStartedResolve = resolve
    })
    const turn3 = waitSettled()
    await manager.api.prompt(bot.id, 'SLOW_BOT_SHELL')
    await slowStarted
    expect(recorded[2]!.tools).toContain('bash')

    const psAi: AiSettings = { ...baseAi, windowsShellTool: 'powershell' }
    await backend.syncSettings(psAi)
    await manager.syncSettings(psAi)

    holdSlow = false
    slowGate.release?.()
    await turn3

    const turn4 = waitSettled()
    await manager.api.prompt(bot.id, 'Turn 4')
    await turn4
    expect(recorded[3]!.tools).toContain('powershell')
    expect(recorded[3]!.tools).not.toContain('bash')
  })

  it('exposes xhigh/max on custom models, sends them on the wire, and preserves bot reasoningEffort when clamped', async () => {
    const dataDir = await makeTempDir('opengit-bot-ext-data-')
    const agentDir = await makeTempDir('opengit-bot-ext-agent-')
    const server = await startFakeOpenAiServer(() => 'Bot extended reply.')
    const makeAi = (extEnabled: boolean): AiSettings => ({
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: '',
          models: [
            {
              id: 'ext-thinker',
              name: 'Extended Thinker',
              reasoning: true,
              ...(extEnabled ? { reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] } : {}),
            },
            { id: 'cap-high', name: 'Cap High', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'ext-thinker' },
      chatModel: null,
      reasoningEffort: 'low',
    })

    const initialAi = makeAi(true)
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: initialAi })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: initialAi,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'ExtBot',
      about: 'Think deeply.',
      reasoningEffort: 'max',
    })
    expect(bot.resolvedModel?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

    const turn1 = waitSettled()
    await manager.api.prompt(bot.id, 'First turn at max')
    await turn1
    expect(server.requests[0]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })

    // Switching to a high-capped model clamps runtime effort to high without overwriting saved bot.reasoningEffort.
    const clampedDetail = await manager.api.setModel(bot.id, { provider: 'local', id: 'cap-high' })
    expect(clampedDetail.bot.reasoningEffort).toBe('max')
    expect(clampedDetail.reasoningEffort).toBe('high')
    const turn2 = waitSettled()
    await manager.api.prompt(bot.id, 'Second turn capped')
    await turn2
    expect(server.requests[1]).toMatchObject({ model: 'cap-high', reasoning_effort: 'high' })

    // Switching back restores max.
    const restoredDetail = await manager.api.setModel(bot.id, { provider: 'local', id: 'ext-thinker' })
    expect(restoredDetail.reasoningEffort).toBe('max')
    const turn3 = waitSettled()
    await manager.api.prompt(bot.id, 'Third turn restored')
    await turn3
    expect(server.requests[2]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })

    // Disabling xhigh/max via syncSettings clamps without clobbering saved reasoningEffort; re-enabling restores it.
    const disabledAi = makeAi(false)
    await backend.syncSettings(disabledAi)
    await manager.syncSettings(disabledAi)
    const afterDisable = await manager.api.open(bot.id)
    expect(afterDisable.bot.reasoningEffort).toBe('max')
    expect(afterDisable.reasoningEffort).toBe('high')
    const turn4 = waitSettled()
    await manager.api.prompt(bot.id, 'Fourth turn disabled')
    await turn4
    expect(server.requests[3]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'high' })

    const reenabledAi = makeAi(true)
    await backend.syncSettings(reenabledAi)
    await manager.syncSettings(reenabledAi)
    const afterReenable = await manager.api.open(bot.id)
    expect(afterReenable.reasoningEffort).toBe('max')
    const turn5 = waitSettled()
    await manager.api.prompt(bot.id, 'Fifth turn reenabled')
    await turn5
    expect(server.requests[4]).toMatchObject({ model: 'ext-thinker', reasoning_effort: 'max' })
  })

  it('migrates v5 bots.sqlite destructively to v6, drops access_mode, preserves rows, and runs previously readonly bots in full access', async () => {
    const dataDir = await makeTempDir('opengit-bot-v6-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 5) })
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('ro-bot', 'Legacy ReadOnly', null, 1000, 1000, 'Previously readonly.', 'readonly')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('ask-bot', 'Legacy Ask', 'ro-bot', 1001, 1001, 'Previously ask.', 'ask')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, access_mode, greeted, unread)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    ).run('full-bot', 'Legacy Full', null, 1002, 1002, 'Previously full.', 'full')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
       VALUES (?, 'user', 'text', ?, ?, ?)`,
    ).run('ro-bot', JSON.stringify({ kind: 'user', text: 'v5 preserved message', at: 1100 }), 'v5 preserved message', 1100)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, created_at, updated_at, last_used_at)
       VALUES (?, 'fact', ?, 1200, 1200, 1200)`,
    ).run('ro-bot', 'v5 preserved memory')
    raw.prepare(
      `INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
       VALUES (?, 'create_issue', 'always', 1300)`,
    ).run('ro-bot')
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(db.listBots()).toHaveLength(3)
    expect(db.getBot('ro-bot')?.about).toBe('Previously readonly.')
    expect(db.getBot('ask-bot')?.parentBotId).toBe('ro-bot')
    expect(db.searchMessages('ro-bot', { query: 'preserved' })).toHaveLength(1)
    expect(db.listRules('ro-bot').map((r) => r.content)).toEqual(['v5 preserved memory'])
    expect([...db.getAlwaysAllowedTools('ro-bot')]).toEqual(['create_issue'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
    db.close()

    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'access_mode')).toBe(false)
    } finally {
      verify.close()
    }

    // Previously readonly bot now starts with readOnly: false and runs bash/write without prompting.
    const toolDecisions: Array<{ tool: string; decision: unknown }> = []
    const fake = createFakeBackend({
      onPrompt: async (_prompt, emit, sessionOptions) => {
        for (const toolName of ['bash', 'write']) {
          const decision = await sessionOptions.beforeToolCall({
            toolCallId: `tc-v5-${toolName}`,
            toolName,
            input: {},
          })
          toolDecisions.push({ tool: toolName, decision })
        }
        emit({ type: 'text', delta: 'Upgraded OK.' })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const done = waitSettled()
    await manager.api.prompt('ro-bot', 'run mutating tools')
    await done
    expect(fake.createdSessions[0]?.readOnly).toBe(false)
    expect(toolDecisions).toEqual([
      { tool: 'bash', decision: undefined },
      { tool: 'write', decision: undefined },
    ])
  })
})

describe('per-bot showThinkingAndTools setting', () => {
  it('defaults to false, parses legacy JSON, persists across restarts, and survives unrelated settings patches', async () => {
    expect(defaultBotSettings().showThinkingAndTools).toBe(false)
    expect(parseBotSettingsJson(JSON.stringify({ proactiveIdleCompact: true })).showThinkingAndTools).toBe(false)

    const custom = normalizeBotSettings({ showThinkingAndTools: true })
    expect(parseBotSettingsJson(serializeBotSettingsJson(custom)).showThinkingAndTools).toBe(true)
    expect(normalizeBotSettings({ showThinkingAndTools: 'yes' }, custom).showThinkingAndTools).toBe(true)

    const dataDir = await makeTempDir()
    const fake = createFakeBackend()
    const mgr1 = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const created = await mgr1.api.create({ name: 'Trace Bot', about: 'Test traces.' })
    expect(created.settings.showThinkingAndTools).toBe(false)

    const agentsPath = path.join(dataDir, 'bots', created.id, 'AGENTS.md')
    const agentsBefore = await fs.readFile(agentsPath, 'utf8')
    const statBefore = await fs.stat(agentsPath)

    const enabled = await mgr1.api.update(created.id, { settings: { showThinkingAndTools: true } })
    expect(enabled.settings.showThinkingAndTools).toBe(true)

    // Unrelated update (like Edit Bot dialog omitting settings) must preserve showThinkingAndTools: true.
    const renamed = await mgr1.api.update(created.id, {
      name: 'Trace Bot Updated',
    })
    expect(renamed.settings.showThinkingAndTools).toBe(true)
    expect(renamed.name).toBe('Trace Bot Updated')

    // Settings-only updates do not rewrite AGENTS.md.
    const updatedOnlySettings = await mgr1.api.update(created.id, { settings: { showThinkingAndTools: false } })
    expect(updatedOnlySettings.settings.showThinkingAndTools).toBe(false)
    const agentsAfterRename = await fs.readFile(agentsPath, 'utf8')
    const statAfterRename = await fs.stat(agentsPath)
    const reenabled = await mgr1.api.update(created.id, { settings: { showThinkingAndTools: true } })
    expect(reenabled.settings.showThinkingAndTools).toBe(true)
    expect(await fs.readFile(agentsPath, 'utf8')).toBe(agentsAfterRename)
    expect((await fs.stat(agentsPath)).mtimeMs).toBe(statAfterRename.mtimeMs)
    expect(agentsAfterRename).not.toBe(agentsBefore)
    expect(statAfterRename.mtimeMs).toBeGreaterThanOrEqual(statBefore.mtimeMs)
    mgr1.shutdown()

    // Persists across restart in SQLite.
    const mgr2 = createBotsApi({ backend: fake.backend, dataDir: () => dataDir })
    const list = await mgr2.api.list()
    expect(list.bots.find((b) => b.id === created.id)?.settings.showThinkingAndTools).toBe(true)

    // Per-bot scoping: another bot defaults to false.
    const other = await mgr2.api.create({ name: 'Clean Bot', about: 'Default hidden.' })
    expect(other.settings.showThinkingAndTools).toBe(false)

    const disabled = await mgr2.api.update(created.id, { settings: { showThinkingAndTools: false } })
    expect(disabled.settings.showThinkingAndTools).toBe(false)
    mgr2.shutdown()
  })
})

describe('schema v7 migration (bots.instructions -> bots.profile)', () => {
  it('migrates v6 bots.sqlite to v7, renames instructions to profile, and preserves all rows and FTS indexes', async () => {
    const dataDir = await makeTempDir('opengit-bot-v7-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 6) })
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, greeted, unread)
       VALUES (?, ?, NULL, ?, ?, ?, 0, 0)`,
    ).run('md-bot', 'Markdown Bot', 1000, 1000, '# Role\n\nFocus on clarity.\n\n- Be thorough')
    raw.prepare(
      `INSERT INTO bots (id, name, parent_bot_id, created_at, updated_at, instructions, greeted, unread)
       VALUES (?, ?, 'md-bot', ?, ?, ?, 0, 0)`,
    ).run('empty-bot', 'Empty Bot', 1001, 1001, '')
    raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at)
       VALUES (?, 'user', 'text', ?, ?, ?)`,
    ).run('md-bot', JSON.stringify({ kind: 'user', text: 'v6 preserved message', at: 1100 }), 'v6 preserved message', 1100)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, created_at, updated_at, last_used_at)
       VALUES (?, 'fact', ?, 1200, 1200, 1200)`,
    ).run('md-bot', 'v6 preserved memory')
    raw.prepare(
      `INSERT INTO bot_tool_approvals (bot_id, tool_name, policy, updated_at)
       VALUES (?, 'create_issue', 'always', 1300)`,
    ).run('md-bot')
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)
    expect(db.listBots()).toHaveLength(2)
    expect(db.getBot('md-bot')?.about).toBe('# Role\n\nFocus on clarity.\n\n- Be thorough')
    expect(db.getBot('empty-bot')?.about).toBe('')
    expect(db.getBot('empty-bot')?.parentBotId).toBe('md-bot')
    expect(db.searchMessages('md-bot', { query: 'preserved' })).toHaveLength(1)
    expect(db.listRules('md-bot').map((r) => r.content)).toEqual(['v6 preserved memory'])
    expect([...db.getAlwaysAllowedTools('md-bot')]).toEqual(['create_issue'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'about')).toBe(true)
      expect(hasColumn(verify, 'bots', 'profile')).toBe(false)
      // v32 introduces a new nullable editable `instructions` column (legacy v6 instructions migrated to `about`, leaving `instructions` NULL).
      expect(hasColumn(verify, 'bots', 'instructions')).toBe(true)
      expect(db.getBot('md-bot')?.instructions).toBeNull()
    } finally {
      verify.close()
    }
  })

  it('migrates a real v18 database to v19 renaming bots.profile -> bots.about, preserving all related tables, and staying replay-safe', async () => {
    const dir = await makeTempDir('opengit-v18-v19-')
    const dbPath = path.join(dir, 'bots.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.filter((m) => m.version <= 18) })
    raw.prepare(
      `INSERT INTO bot_groups (id, name, position, collapsed, created_at, updated_at)
       VALUES ('grp-work', 'Work', 0, 0, 1000, 1000)`,
    ).run()
    raw.prepare(
      `INSERT INTO bots (
         id, name, parent_bot_id, group_id, created_at, updated_at, profile, model, reasoning_effort,
         settings, mcp_servers, pi_session_file, greeted, last_message, last_message_at, unread, pinned,
         avatar_kind, avatar_color, avatar_emoji, avatar_image_version
       ) VALUES (?, ?, NULL, 'grp-work', 1000, 1100, ?, NULL, NULL, '{"showThinkingAndTools":true}', '["linear"]', 'chat-history.jsonl', 1, 'Hello', 1200, 2, 1, 'emoji', 'blue', '🤖', NULL)`,
    ).run('v18-parent', 'Parent Bot', '# Role\n\nCoordinate releases.')
    raw.prepare(
      `INSERT INTO bots (
         id, name, parent_bot_id, group_id, created_at, updated_at, profile, model, reasoning_effort,
         settings, mcp_servers, pi_session_file, greeted, last_message, last_message_at, unread, pinned,
         avatar_kind, avatar_color, avatar_emoji, avatar_image_version
       ) VALUES (?, ?, 'v18-parent', NULL, 1050, 1050, ?, NULL, NULL, '{}', '[]', NULL, 0, NULL, NULL, 0, 0, 'emoji', 'green', '🧭', NULL)`,
    ).run('v18-child', 'Child Bot', 'Run focused tasks.')
    const msgRes = raw.prepare(
      `INSERT INTO bot_messages (bot_id, role, kind, tool_name, payload, search_text, at)
       VALUES ('v18-parent', 'user', 'text', NULL, ?, 'v18 preserved message', 1200)`,
    ).run(JSON.stringify({ kind: 'user', text: 'v18 preserved message', at: 1200 }))
    const msgId = Number(msgRes.lastInsertRowid)
    raw.prepare(
      `INSERT INTO bot_message_pins (bot_id, message_id, pinned_at, pinned_by_kind, pinned_by_bot_id, pinned_by_name)
       VALUES ('v18-parent', ?, 1250, 'user', NULL, 'You')`,
    ).run(msgId)
    raw.prepare(
      `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
       VALUES ('v18-parent', 'rule', NULL, NULL, 'Always verify migrations.', 1300, 1300, 1300)`,
    ).run()
    raw.prepare(
      `INSERT INTO bot_attachments (
         id, bot_id, message_id, stored_name, stored_path, original_path, original_name, mime_type,
         size_bytes, kind, extraction_status, extracted_text, image_description, created_at
       ) VALUES ('att-v18', 'v18-parent', ?, '0001-a-note.txt', '/tmp/note.txt', '/tmp/orig.txt', 'note.txt', 'text/plain', 12, 'text', 'done', 'v18 attachment text', '', 1350)`,
    ).run(msgId)
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    raw.exec("INSERT INTO bot_attachments_fts(bot_attachments_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)

    const parent = db.getBot('v18-parent')
    const child = db.getBot('v18-child')
    expect(parent).toMatchObject({
      id: 'v18-parent',
      name: 'Parent Bot',
      about: '# Role\n\nCoordinate releases.',
      groupId: 'grp-work',
      pinned: true,
      unread: 2,
      mcpServers: ['linear'],
      settings: { showThinkingAndTools: true },
      avatarKind: 'emoji',
      avatarColor: 'blue',
      avatarEmoji: '🤖',
    })
    expect(child).toMatchObject({
      id: 'v18-child',
      name: 'Child Bot',
      parentBotId: 'v18-parent',
      about: 'Run focused tasks.',
      avatarColor: 'green',
      avatarEmoji: '🧭',
    })
    expect(db.listGroups().map((g) => g.id)).toEqual(['grp-work'])
    expect(db.searchMessages('v18-parent', { query: 'preserved' })).toHaveLength(1)
    expect(db.getMessagePin('v18-parent', msgId)).toMatchObject({ messageId: msgId, pinnedBy: { kind: 'user' } })
    expect(db.listRules('v18-parent').map((r) => r.content)).toEqual(['Always verify migrations.'])
    expect(db.listAttachments('v18-parent').map((a) => a.id)).toEqual(['att-v18'])
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    // Replay-safe/idempotent: running v19 up() again on the upgraded DB is a no-op.
    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'about')).toBe(true)
      expect(hasColumn(verify, 'bots', 'profile')).toBe(false)
      const m19 = BOTS_MIGRATIONS.find((m) => m.version === 19)!
      expect(() => m19.up({ db: verify, fromVersion: 18, toVersion: 19, log: () => {} })).not.toThrow()
      expect(hasColumn(verify, 'bots', 'about')).toBe(true)
      expect(hasColumn(verify, 'bots', 'profile')).toBe(false)
    } finally {
      verify.close()
    }
  })
})

describe('AGENTS.md context-file isolation and lazy per-bot migration', () => {
  it('loads only <botHome>/AGENTS.md without ancestor/global discovery or system-prompt duplication and updates live', async () => {
    const dataDir = await makeTempDir('opengit-bot-ctx-iso-')
    const agentDir = path.join(dataDir, 'agent-runtime')
    await fs.mkdir(path.join(dataDir, 'bots'), { recursive: true })
    await fs.mkdir(agentDir, { recursive: true })
    await fs.writeFile(path.join(dataDir, 'AGENTS.md'), 'DECOY_DATA_ROOT\n', 'utf8')
    await fs.writeFile(path.join(dataDir, 'bots', 'AGENTS.md'), 'DECOY_BOTS_ROOT\n', 'utf8')
    await fs.writeFile(path.join(agentDir, 'AGENTS.md'), 'DECOY_AGENT_DIR\n', 'utf8')

    const server = await startFakeOpenAiServer(() => 'Acknowledged.')
    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false, contextWindow: 128_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }

    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: aiSettings })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const manager = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({
      name: 'Iso Bot',
      about: 'Unique profile marker ISO-77.',
    })
    const homeDir = path.join(dataDir, 'bots', bot.id)

    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'First check')
    await s1

    const req1Text = (server.requests[0].messages ?? [])
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')

    const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1
    expect(req1Text).not.toContain('DECOY_DATA_ROOT')
    expect(req1Text).not.toContain('DECOY_BOTS_ROOT')
    expect(req1Text).not.toContain('DECOY_AGENT_DIR')
    expect(countOccurrences(req1Text, 'You are "Iso Bot", a persistent AI assistant inside opengit.')).toBe(1)
    expect(countOccurrences(req1Text, `Your dedicated home folder is ${homeDir}.`)).toBe(1)
    expect(countOccurrences(req1Text, 'Unique profile marker ISO-77.')).toBe(1)
    expect(countOccurrences(req1Text, 'chat-history.jsonl')).toBe(1)
    expect(countOccurrences(req1Text, '## Conversation history and rules')).toBe(1)
    expect(countOccurrences(req1Text, '## OpenGit tools')).toBe(1)

    // No dynamic rules or bot/system origin on this turn -> <bot_persona> is omitted.
    expect(/<bot_persona>([\s\S]*?)<\/bot_persona>/.exec(req1Text)).toBeNull()

    // Live update propagates updated AGENTS.md on the next turn without restarting.
    await manager.api.update(bot.id, {
      name: 'Iso Bot Renamed',
      about: 'Updated profile marker ISO-99.',
    })
    const s2 = waitSettled()
    await manager.api.prompt(bot.id, 'Second check')
    await s2

    const req2Text = (server.requests.at(-1)!.messages ?? [])
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    expect(req2Text).toContain('You are "Iso Bot Renamed", a persistent AI assistant inside opengit.')
    expect(req2Text).toContain('Updated profile marker ISO-99.')
    expect(countOccurrences(req2Text, 'Updated profile marker ISO-99.')).toBe(1)

    // System-origin wake delivers <turn-instructions> in the user message while keeping the Pi system prompt byte-for-byte identical.
    const s3 = waitSettled()
    await manager.api.prompt(bot.id, 'Background command exited 0.', {
      origin: { kind: 'system', source: 'background-job', label: 'Background job: npm test' },
    })
    await s3

    const extractTextContent = (content: unknown): string => {
      if (typeof content === 'string') return content
      if (Array.isArray(content)) {
        return content
          .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
          .join('')
      }
      return JSON.stringify(content)
    }

    const req3Messages = server.requests.at(-1)!.messages ?? []
    const req3System = req3Messages
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    const req3LastUser = [...req3Messages].reverse().find((m) => m.role === 'user')
    const req3UserText = extractTextContent(req3LastUser?.content)
    expect(req3System).toBe(req2Text)
    expect(/<bot_persona>([\s\S]*?)<\/bot_persona>/.exec(req3System)).toBeNull()
    expect(req3UserText).toContain('<turn-instructions>')
    expect(req3UserText).toContain('## Active turn: background command completion')
    expect(req3UserText).toContain('[System message (Background job: npm test):]')

    // Subsequent human turn keeps the exact same system prompt and omits <turn-instructions>.
    const s4 = waitSettled()
    await manager.api.prompt(bot.id, 'Third check')
    await s4
    const req4Messages = server.requests.at(-1)!.messages ?? []
    const req4System = req4Messages
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    const req4LastUser = [...req4Messages].reverse().find((m) => m.role === 'user')
    const req4UserText = extractTextContent(req4LastUser?.content)
    expect(req4System).toBe(req2Text)
    expect(req4UserText).toBe('[Message from the user:]\n\nThird check')
  })

  it('lazily migrates legacy bots per bot, preserves unrelated/orphan files, and falls back when migration fails', async () => {
    const dataDir = await makeTempDir('opengit-bot-migrate-')
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const db = openBotsDb(dbPath)

    const makeLegacySession = (id: string, cwd: string, marker: string) =>
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id,
          timestamp: '2026-12-20T01:02:03.000Z',
          cwd,
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-20T01:02:04.000Z',
          message: { role: 'user', content: [{ type: 'text', text: marker }], timestamp: 1000 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-20T01:02:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `Noted ${marker}` }],
            api: 'openai-completions',
            provider: 'standin',
            model: 'stand-in',
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'stop',
            timestamp: 1001,
          },
        }),
      ].join('\n') + '\n'

    const seedLegacyBot = async (id: string, name: string, about: string, marker: string, extraFile: string, withOrphan: boolean) => {
      const relLegacy = `pi/2026-12-20T01-02-03-000Z_${id}.jsonl`
      const homeDir = path.join(dataDir, 'bots', id)
      await fs.mkdir(path.join(homeDir, 'pi'), { recursive: true })
      await fs.writeFile(path.join(homeDir, 'agents.md'), `---\nid: ${id}\nname: ${name}\ncreated: 2026-12-20\n---\n\n## Profile\n\n${about}\n`, 'utf8')
      await fs.writeFile(path.join(homeDir, relLegacy), makeLegacySession(id, homeDir, marker), 'utf8')
      if (withOrphan) {
        await fs.writeFile(path.join(homeDir, 'pi', 'orphan.jsonl'), '{"type":"orphan"}\n', 'utf8')
      }
      await fs.writeFile(path.join(homeDir, extraFile), 'user data\n', 'utf8')
      db.insertBot({
        id,
        name,
        createdAt: Date.UTC(2026, 11, 20),
        updatedAt: Date.UTC(2026, 11, 20),
        about,
        model: null,
        reasoningEffort: null,
        settings: defaultBotSettings(),
        piSessionFile: relLegacy,
        greeted: true,
        lastMessage: marker,
        lastMessageAt: 1001,
        unread: 0,
      })
      return { homeDir, relLegacy }
    }

    const bot1 = await seedLegacyBot('legacy-one-112233', 'Legacy One', 'Profile one.', 'HISTORICAL_FACT_ONE', 'notes.txt', true)
    const bot2 = await seedLegacyBot('legacy-two-445566', 'Legacy Two', 'Profile two.', 'HISTORICAL_FACT_TWO', 'keep-me.txt', false)
    // Bot 3 has a missing recorded session file plus an orphan file that must NOT be moved.
    const bot3Home = path.join(dataDir, 'bots', 'legacy-three-778899')
    await fs.mkdir(path.join(bot3Home, 'pi'), { recursive: true })
    await fs.writeFile(path.join(bot3Home, 'pi', 'orphan-only.jsonl'), '{"type":"orphan"}\n', 'utf8')
    db.insertBot({
      id: 'legacy-three-778899',
      name: 'Legacy Three',
      createdAt: Date.UTC(2026, 11, 20),
      updatedAt: Date.UTC(2026, 11, 20),
      about: 'Profile three.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: 'pi/missing.jsonl',
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.close()

    const server = await startFakeOpenAiServer(() => 'Resumed reply.')
    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false, contextWindow: 128_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => path.join(dataDir, 'agent-runtime'), initialSettings: aiSettings })
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const mgr1 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })

    await mgr1.ready

    // 1. Startup refreshes AGENTS.md for stored bots, while list() must NOT eagerly migrate piSessionFile.
    const listed = await mgr1.api.list()
    expect(listed.bots.find((b) => b.id === 'legacy-one-112233')?.piSessionFile).toBe(bot1.relLegacy)
    expect(listed.bots.find((b) => b.id === 'legacy-two-445566')?.piSessionFile).toBe(bot2.relLegacy)
    expect((await fs.readdir(bot1.homeDir)).includes('AGENTS.md')).toBe(true)
    expect((await fs.readdir(bot1.homeDir)).includes('agents.md')).toBe(false)

    // 2. Opening bot 1 migrates ONLY bot 1's session file and preserves notes.txt + orphan.jsonl.
    const opened1 = await mgr1.api.open('legacy-one-112233')
    expect(opened1.bot.piSessionFile).toBe('chat-history.jsonl')
    const bot1Entries = await fs.readdir(bot1.homeDir)
    expect(bot1Entries).toContain('AGENTS.md')
    expect(bot1Entries).not.toContain('agents.md')
    expect(bot1Entries).toContain('chat-history.jsonl')
    expect(bot1Entries).toContain('notes.txt')
    expect(existsSync(path.join(bot1.homeDir, 'pi', 'orphan.jsonl'))).toBe(true)
    expect(existsSync(path.join(bot1.homeDir, bot1.relLegacy))).toBe(false)
    const bot1Agents = await fs.readFile(path.join(bot1.homeDir, 'AGENTS.md'), 'utf8')
    expect(bot1Agents).toContain('You are "Legacy One", a persistent AI assistant inside opengit.')
    expect(bot1Agents).toContain(`Your dedicated home folder is ${bot1.homeDir}.`)
    expect(bot1Agents).toContain('## Chat history')
    expect(bot1Agents).toContain('chat-history.jsonl')
    expect(bot1Agents).toContain('## OpenGit tools')
    expect(bot1Agents.toLowerCase()).not.toContain('sqlite')

    // Bot 2 session file remains unmigrated.
    const bot2AfterBot1 = (await mgr1.api.list()).bots.find((b) => b.id === 'legacy-two-445566')
    expect(bot2AfterBot1?.piSessionFile).toBe(bot2.relLegacy)
    expect(existsSync(path.join(bot2.homeDir, bot2.relLegacy))).toBe(true)

    // Prompting bot 1 resumes HISTORICAL_FACT_ONE from chat-history.jsonl.
    const s1 = waitSettled()
    await mgr1.api.prompt('legacy-one-112233', 'Continue bot 1')
    await s1
    expect(JSON.stringify(server.requests.at(-1))).toContain('HISTORICAL_FACT_ONE')

    // 3. Bot 3 with missing recorded session must NOT move orphan-only.jsonl.
    await mgr1.api.open('legacy-three-778899')
    expect(existsSync(path.join(bot3Home, 'chat-history.jsonl'))).toBe(false)
    expect(existsSync(path.join(bot3Home, 'pi', 'orphan-only.jsonl'))).toBe(true)
    mgr1.shutdown()

    // 4. Legacy fallback: restore legacy lowercase agents.md on bot 2 and simulate writeAgentsMd + moveSessionFile failure.
    await fs.rm(path.join(bot2.homeDir, 'AGENTS.md'), { force: true })
    await fs.writeFile(
      path.join(bot2.homeDir, 'agents.md'),
      `---\nid: legacy-two-445566\nname: Legacy Two\ncreated: 2026-12-20\n---\n\n## Profile\n\nProfile two.\n`,
      'utf8',
    )
    const mgr2 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      writeAgentsMd: async () => {
        throw new Error('simulated EACCES')
      },
      moveSessionFile: async () => {
        throw new Error('simulated EXDEV')
      },
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr2.shutdown())
    await mgr2.ready

    const s2 = waitSettled()
    await mgr2.api.prompt('legacy-two-445566', 'Continue bot 2 via fallback')
    await s2
    const req2 = JSON.stringify(server.requests.at(-1))
    expect(req2).toContain('HISTORICAL_FACT_TWO')
    expect(req2).toContain('Profile two.')
    expect(existsSync(path.join(bot2.homeDir, bot2.relLegacy))).toBe(true)
    expect(existsSync(path.join(bot2.homeDir, 'chat-history.jsonl'))).toBe(false)
    expect(existsSync(path.join(bot2.homeDir, 'keep-me.txt'))).toBe(true)
  })

  it('prefers chat-history.jsonl and AGENTS.md when both canonical and legacy files coexist', async () => {
    const dataDir = await makeTempDir('opengit-bot-coexist-')
    const botId = 'coexist-bot-112233'
    const homeDir = path.join(dataDir, 'bots', botId)
    const legacyRel = `pi/2026-12-20T01-02-03-000Z_${botId}.jsonl`
    await fs.mkdir(path.join(homeDir, 'pi'), { recursive: true })
    await fs.writeFile(
      path.join(homeDir, 'AGENTS.md'),
      `---\nid: ${botId}\nname: Coexist Bot\ncreated: 2026-12-20\n---\n\nYou are "Coexist Bot", a persistent AI assistant inside opengit.\n\n## Profile\n\nCANONICAL_PROFILE_MARKER\n\n## Chat history\n\nYour conversation history is stored in the \`chat-history.jsonl\` file in your home folder.\n`,
      'utf8',
    )
    const makeSession = (marker: string) =>
      [
        JSON.stringify({ type: 'session', version: 3, id: botId, timestamp: '2026-12-20T01:02:03.000Z', cwd: homeDir }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-20T01:02:04.000Z',
          message: { role: 'user', content: [{ type: 'text', text: marker }], timestamp: 1000 },
        }),
      ].join('\n') + '\n'
    await fs.writeFile(path.join(homeDir, 'chat-history.jsonl'), makeSession('CANONICAL_SESSION_MARKER'), 'utf8')
    await fs.writeFile(path.join(homeDir, legacyRel), makeSession('LEGACY_SESSION_MARKER'), 'utf8')

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    db.insertBot({
      id: botId,
      name: 'Coexist Bot',
      createdAt: Date.UTC(2026, 11, 20),
      updatedAt: Date.UTC(2026, 11, 20),
      about: 'CANONICAL_PROFILE_MARKER',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: legacyRel,
      greeted: true,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    db.close()

    const server = await startFakeOpenAiServer(() => 'OK')
    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false, contextWindow: 128_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => path.join(dataDir, 'agent-runtime'), initialSettings: aiSettings })
    const settledWaiters: Array<() => void> = []
    const mgr = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr.shutdown())

    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await mgr.api.prompt(botId, 'Which file won?')
    await s1

    const req = JSON.stringify(server.requests.at(-1))
    expect(req).toContain('CANONICAL_PROFILE_MARKER')
    expect(req).toContain('CANONICAL_SESSION_MARKER')
    expect(req).not.toContain('LEGACY_SESSION_MARKER')
    expect((await mgr.api.open(botId)).bot.piSessionFile).toBe('chat-history.jsonl')
    expect(existsSync(path.join(homeDir, legacyRel))).toBe(true)
  })

  it('re-renders stale AGENTS.md on startup and ensureBotHomeLayout, skips unchanged files, isolates write failures, and propagates to live sessions', async () => {
    const dataDir = await makeTempDir('opengit-bot-startup-refresh-')
    const agentDir = path.join(dataDir, 'agent-runtime')
    await fs.mkdir(agentDir, { recursive: true })

    const server = await startFakeOpenAiServer(() => 'OK')
    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false, contextWindow: 128_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: aiSettings })

    // 1. Create a parent bot and a child sub-bot, then shut down.
    const mgr1 = createBotsApi({ backend, dataDir: () => dataDir, initialSettings: aiSettings, emitEvent: () => undefined })
    const parent = await mgr1.api.create({ name: 'Lead Bot', about: 'Lead profile.' })
    const child = await mgr1.api.create({ name: 'Worker Bot', about: 'Worker profile.', parentBotId: parent.id })
    const parentAgentsPath = path.join(dataDir, 'bots', parent.id, 'AGENTS.md')
    const childAgentsPath = path.join(dataDir, 'bots', child.id, 'AGENTS.md')
    expect(await fs.readFile(childAgentsPath, 'utf8')).toContain(`You are a team member (sub-bot) of team leader "Lead Bot" (id: ${parent.id}).`)
    await mgr1.shutdown()

    // 2. Simulate an older app version's AGENTS.md on parent (missing static guidance), while leaving child up to date.
    const staleContent = `---\nid: ${parent.id}\nname: Lead Bot\ncreated: ${new Date(parent.createdAt).toISOString().slice(0, 10)}\n---\n\nYou are "Lead Bot", a persistent AI assistant inside opengit.\n\n## Profile\n\nLead profile.\n\n## Chat history\n\nYour conversation history is stored in the \`chat-history.jsonl\` file in your home folder.\n`
    await fs.writeFile(parentAgentsPath, staleContent, 'utf8')
    const childStatBefore = await fs.stat(childAgentsPath)

    // 3. Startup sweep rewrites ONLY the stale bot and skips the unchanged child bot.
    const writtenTargets: string[] = []
    const mgr2 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: () => undefined,
      writeAgentsMd: async (target, content) => {
        writtenTargets.push(target)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
      },
    })
    await mgr2.ready
    expect(writtenTargets).toEqual([parentAgentsPath])
    expect((await fs.stat(childAgentsPath)).mtimeMs).toBe(childStatBefore.mtimeMs)
    const refreshedParent = await fs.readFile(parentAgentsPath, 'utf8')
    expect(refreshedParent).toContain('\n\n## About\n\nLead profile.')
    expect(refreshedParent).not.toContain('## Profile')
    expect(refreshedParent).toContain('## Conversation history and rules')
    expect(refreshedParent).toContain('## Attachments')
    expect(refreshedParent).toContain('## Bot-to-bot messaging')
    expect(refreshedParent).toContain('## Team & sub-bots')
    expect(refreshedParent).toContain('## OpenGit tools')

    // Opening both bots now produces zero writes because both match rendered content.
    writtenTargets.length = 0
    await mgr2.api.open(parent.id)
    await mgr2.api.open(child.id)
    expect(writtenTargets).toEqual([])
    await mgr2.shutdown()

    // 4. Restarting when all files are already up to date produces zero writes (no startup churn).
    const churnTargets: string[] = []
    const mgr3 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: () => undefined,
      writeAgentsMd: async (target, content) => {
        churnTargets.push(target)
        await fs.writeFile(target, content, 'utf8')
      },
    })
    await mgr3.ready
    expect(churnTargets).toEqual([])
    await mgr3.shutdown()

    // 5. A failed rewrite on startup or open leaves the SQLite record and existing file intact.
    await fs.writeFile(parentAgentsPath, staleContent, 'utf8')
    const mgr4 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: () => undefined,
      writeAgentsMd: async () => {
        throw new Error('simulated EROFS')
      },
    })
    await mgr4.ready
    expect(await fs.readFile(parentAgentsPath, 'utf8')).toBe(staleContent)
    const openedOnFailure = await mgr4.api.open(parent.id)
    expect(openedOnFailure.bot.name).toBe('Lead Bot')
    expect(openedOnFailure.bot.about).toBe('Lead profile.')
    expect(await fs.readFile(parentAgentsPath, 'utf8')).toBe(staleContent)
    await mgr4.shutdown()

    // 6. Live session picks up an AGENTS.md refreshed via ensureBotHomeLayout / parent rename on the next turn without restart.
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))
    const mgr5 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      emitEvent: (event, payload) => {
        const botEvent = payload as AppEvents['bots:event']
        if (event === 'bots:event' && botEvent.botId === child.id && botEvent.event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr5.shutdown())
    await mgr5.ready

    const systemPromptForTurn = (turnPrompt: string): string => {
      const req = [...server.requests]
        .reverse()
        .find((candidate) =>
          (candidate.messages ?? []).some(
            (m) =>
              m.role === 'user' &&
              (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).includes(turnPrompt),
          ),
        )
      expect(req).toBeDefined()
      return (req!.messages ?? [])
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n')
    }

    // Start a live session for child.
    const s1 = waitSettled()
    await mgr5.api.prompt(child.id, 'Turn 1')
    await s1
    const sys1 = systemPromptForTurn('Turn 1')
    expect(sys1).toContain(`You are a team member (sub-bot) of team leader "Lead Bot" (id: ${parent.id}).`)

    // Overwrite child's AGENTS.md on disk with stale content, then trigger ensureBotHomeLayout via open().
    await fs.writeFile(childAgentsPath, 'STALE_ON_DISK_MARKER\n', 'utf8')
    await mgr5.api.open(child.id)
    expect(await fs.readFile(childAgentsPath, 'utf8')).toContain('## OpenGit tools')

    // Rename parent -> child AGENTS.md refreshes -> live child session picks up new parent name on next turn without restart.
    await mgr5.api.update(parent.id, { name: 'Renamed Lead' })
    expect(await fs.readFile(childAgentsPath, 'utf8')).toContain(`You are a team member (sub-bot) of team leader "Renamed Lead" (id: ${parent.id}).`)
    const s2 = waitSettled()
    await mgr5.api.prompt(child.id, 'Turn 2')
    await s2
    const sys2 = systemPromptForTurn('Turn 2')
    expect(sys2).toContain(`You are a team member (sub-bot) of team leader "Renamed Lead" (id: ${parent.id}).`)

    // 7. Deleting the root parent cascades deletion of its direct sub-bots (home folders, DB rows, channel).
    await mgr5.api.delete(parent.id)
    expect(existsSync(childAgentsPath)).toBe(false)
    expect((await mgr5.api.list()).bots.some((b) => b.id === child.id)).toBe(false)
  })

  it('handles immediate shutdown while startup AGENTS.md refresh is in flight with sub-bots', async () => {
    const dataDir = await makeTempDir('opengit-bot-shutdown-race-')
    const fake = createFakeBackend()
    const setup = createBotsApi({ backend: fake.backend, dataDir: () => dataDir, emitEvent: () => undefined })
    const parent = await setup.api.create({ name: 'Parent', about: 'Lead.' })
    const child = await setup.api.create({ name: 'Child', about: 'Work.', parentBotId: parent.id })
    await fs.writeFile(path.join(dataDir, 'bots', child.id, 'AGENTS.md'), 'STALE_CHILD\n', 'utf8')
    await setup.shutdown()

    // Start a fresh manager and shut it down immediately before startup refresh settles.
    const racing = createBotsApi({ backend: fake.backend, dataDir: () => dataDir, emitEvent: () => undefined })
    const shutdownDone = racing.shutdown()
    await expect(racing.ready).resolves.toBeUndefined()
    await expect(shutdownDone).resolves.toBeUndefined()
  })

  it('does not recreate deleted parent directory or leak handles when sub-bot settle notification races with delete', async () => {
    const dataDir = await makeTempDir('opengit-bot-subbot-delete-race-')
    const baseFake = createFakeBackend()
    let parentId = ''
    let parentCreateEntered!: () => void
    const onParentCreateEntered = new Promise<void>((resolve) => {
      parentCreateEntered = resolve
    })
    let releaseParentCreate!: () => void
    const parentCreateGate = new Promise<void>((resolve) => {
      releaseParentCreate = resolve
    })
    let parentDisposedCount = 0

    const racingBackend: AiBackend = {
      ...baseFake.backend,
      async createChatSession(sessionOptions) {
        if (sessionOptions.sessionId === parentId) {
          parentCreateEntered()
          await parentCreateGate
        }
        const handle = await baseFake.backend.createChatSession(sessionOptions)
        if (sessionOptions.sessionId === parentId) {
          const origDispose = handle.dispose.bind(handle)
          handle.dispose = () => {
            parentDisposedCount++
            origDispose()
          }
        }
        return handle
      },
    }

    const childSettledWaiters: Array<() => void> = []
    let childId = ''
    const mgr = createBotsApi({
      backend: racingBackend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        const botEvent = payload as AppEvents['bots:event']
        if (event === 'bots:event' && botEvent.botId === childId && botEvent.event.type === 'settled') {
          for (const done of childSettledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => mgr.shutdown())
    await mgr.ready

    const parent = await mgr.api.create({ name: 'Parent Race', about: 'Lead.' })
    const child = await mgr.api.create({ name: 'Child Race', about: 'Worker.', parentBotId: parent.id })
    parentId = parent.id
    childId = child.id

    // Channel-triggered child turn settles -> triggers background channel-settle wake -> enters createChatSession(parent).
    const childSettled = new Promise<void>((resolve) => childSettledWaiters.push(resolve))
    await mgr.api.prompt(child.id, 'Work item', {
      origin: { kind: 'bot', botId: parent.id, botName: parent.name, teamId: parent.id, teamSeq: 1 },
    })
    await childSettled
    await onParentCreateEntered

    // Delete parent while its background live-session creation is still in flight.
    let deleteResolved = false
    const deletePromise = mgr.api.delete(parent.id).then(() => {
      deleteResolved = true
    })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 15))
    expect(deleteResolved).toBe(false)

    // Attempting to prompt the deleting parent must fail cleanly without creating another session.
    await expect(mgr.api.prompt(parent.id, 'Late prompt')).rejects.toThrow(/no longer exists/i)

    // Unblock the in-flight createChatSession(parent) (which calls fs.mkdir on parent home dir).
    releaseParentCreate()
    await deletePromise

    // Parent handle must be disposed (no leak), directory removed (not recreated), and no live/pending session left.
    expect(parentDisposedCount).toBe(1)
    expect(existsSync(path.join(dataDir, 'bots', parent.id))).toBe(false)
    const stats = mgr.getLiveSessionStats()
    expect(stats.sessions.some((s) => s.botId === parent.id)).toBe(false)
    expect(stats.pendingCount).toBe(stats.activeCount)
  })

  it('awaits in-flight background sub-bot notification and live-session creation on shutdown and disposes late handles', async () => {
    const dataDir = await makeTempDir('opengit-bot-subbot-shutdown-race-')
    const baseFake = createFakeBackend()
    let parentId = ''
    let parentCreateEntered!: () => void
    const onParentCreateEntered = new Promise<void>((resolve) => {
      parentCreateEntered = resolve
    })
    let releaseParentCreate!: () => void
    const parentCreateGate = new Promise<void>((resolve) => {
      releaseParentCreate = resolve
    })
    let parentDisposedCount = 0

    const racingBackend: AiBackend = {
      ...baseFake.backend,
      async createChatSession(sessionOptions) {
        if (sessionOptions.sessionId === parentId) {
          parentCreateEntered()
          await parentCreateGate
          // Simulate piBackend.ts writing into the parent session dir right as createChatSession finishes.
          await fs.mkdir(path.join(sessionOptions.cwd, 'late-session-dir'), { recursive: true })
          await fs.writeFile(path.join(sessionOptions.cwd, 'late-session-dir', 'marker.txt'), 'late', 'utf8')
        }
        const handle = await baseFake.backend.createChatSession(sessionOptions)
        if (sessionOptions.sessionId === parentId) {
          const origDispose = handle.dispose.bind(handle)
          handle.dispose = () => {
            parentDisposedCount++
            origDispose()
          }
        }
        return handle
      },
    }

    const childSettledWaiters: Array<() => void> = []
    let childId = ''
    const mgr = createBotsApi({
      backend: racingBackend,
      dataDir: () => dataDir,
      emitEvent: (event, payload) => {
        const botEvent = payload as AppEvents['bots:event']
        if (event === 'bots:event' && botEvent.botId === childId && botEvent.event.type === 'settled') {
          for (const done of childSettledWaiters.splice(0)) done()
        }
      },
    })
    await mgr.ready

    const parent = await mgr.api.create({ name: 'Shutdown Parent', about: 'Lead.' })
    const child = await mgr.api.create({ name: 'Shutdown Child', about: 'Worker.', parentBotId: parent.id })
    parentId = parent.id
    childId = child.id

    const childSettled = new Promise<void>((resolve) => childSettledWaiters.push(resolve))
    await mgr.api.prompt(child.id, 'Finish work', {
      origin: { kind: 'bot', botId: parent.id, botName: parent.name, teamId: parent.id, teamSeq: 1 },
    })
    await childSettled
    await onParentCreateEntered

    let shutdownResolved = false
    const shutdownPromise = mgr.shutdown().then(() => {
      shutdownResolved = true
    })
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 15))
    expect(shutdownResolved).toBe(false)

    // Once the in-flight createChatSession completes, shutdown finishes draining and disposes the late handle.
    releaseParentCreate()
    await shutdownPromise
    expect(shutdownResolved).toBe(true)
    expect(parentDisposedCount).toBe(1)
    expect(mgr.getLiveSessionStats().activeCount).toBe(0)
    expect(mgr.getLiveSessionStats().pendingCount).toBe(0)

    // Removing the temp dir immediately after awaiting shutdown must succeed cleanly without retries.
    await expect(fs.rm(dataDir, { recursive: true, force: true })).resolves.toBeUndefined()
    expect(existsSync(dataDir)).toBe(false)
  })

  it('includes profile userContext on create/update/startup/open, syncs AGENTS.md content-diffed on userContext change only, isolates write failures, and updates live sessions next turn', async () => {
    const dataDir = await makeTempDir('opengit-bot-user-context-')
    const agentDir = path.join(dataDir, 'agent-runtime')
    await fs.mkdir(agentDir, { recursive: true })

    const server = await startFakeOpenAiServer(() => 'OK')
    const aiSettings: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [
        {
          id: 'standin',
          name: 'Stand-in',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: server.url,
          apiKey: 'test-key',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false, contextWindow: 128_000 }],
        },
      ],
      defaultModel: { provider: 'standin', id: 'stand-in' },
      chatModel: null,
    }
    const backend = createPiBackend({ agentDir: () => agentDir, initialSettings: aiSettings })

    const writtenTargets: string[] = []
    let failWrites = false
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((resolve) => settledWaiters.push(resolve))

    const mgr1 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      initialUserContext: { name: 'Ada', timezone: 'UTC' },
      emitEvent: (event, payload) => {
        if (event === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
      writeAgentsMd: async (target, content) => {
        if (failWrites) throw new Error('simulated EROFS')
        writtenTargets.push(target)
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
      },
    })
    await mgr1.ready

    // 1. Create top-level bot and sub-bot: both include initial userContext.
    const parent = await mgr1.api.create({ name: 'Context Lead', about: 'Lead.' })
    const child = await mgr1.api.create({ name: 'Context Child', about: 'Work.', parentBotId: parent.id })
    const parentPath = path.join(dataDir, 'bots', parent.id, 'AGENTS.md')
    const childPath = path.join(dataDir, 'bots', child.id, 'AGENTS.md')
    expect(await fs.readFile(parentPath, 'utf8')).toContain('## About the user\n\n- Name: Ada\n- Timezone: UTC\n')
    expect(await fs.readFile(childPath, 'utf8')).toContain('## About the user\n\n- Name: Ada\n- Timezone: UTC\n')

    // 2. Start a live session on parent so we can verify next-turn pickup after syncUserContext.
    const s1 = waitSettled()
    await mgr1.api.prompt(parent.id, 'Turn 1')
    await s1
    const sys1 = (server.requests.at(-1)!.messages ?? [])
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    expect(sys1).toContain('- Name: Ada')
    expect(sys1).toContain('- Timezone: UTC')

    // 3. Updating communication / idle compaction / diagnostics settings MUST NOT rewrite AGENTS.md.
    writtenTargets.length = 0
    mgr1.syncBotsSettings({
      resumeCompactIdleMs: 15 * 60_000,
      resumeCompactMinTokens: 50_000,
      proactiveIdleCompact: false,
      recordAiExchanges: false,
      recordAiMetrics: false,
      messageMaxHops: 0,
      messageCollapseMaxLines: 0,
    })
    expect(writtenTargets).toEqual([])

    // 4. Calling syncUserContext with unchanged values performs zero writes (content-diffed).
    await mgr1.syncUserContext({ name: '  Ada  ', timezone: 'utc', aboutMe: '  \n ' })
    expect(writtenTargets).toEqual([])

    // 5. Changing only aboutMe rewrites all bots' AGENTS.md (including sub-bot) and live session picks it up next turn.
    await mgr1.syncUserContext({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: 'Principal engineer.\r\n\r\n- Prefer minimal patches',
    })
    expect(writtenTargets.sort()).toEqual([childPath, parentPath].sort())
    expect(await fs.readFile(parentPath, 'utf8')).toContain(
      '## About the user\n\n- Name: Ada\n- Timezone: UTC\n- Interpret dates and times in this timezone unless the user specifies another.\n\nPrincipal engineer.\n\n- Prefer minimal patches\n\n## Chat history\n',
    )
    expect(await fs.readFile(childPath, 'utf8')).toContain(
      '## About the user\n\n- Name: Ada\n- Timezone: UTC\n- Interpret dates and times in this timezone unless the user specifies another.\n\nPrincipal engineer.\n\n- Prefer minimal patches\n\n## Chat history\n',
    )

    // Unchanged aboutMe (equivalent after normalization) performs zero writes.
    writtenTargets.length = 0
    await mgr1.syncUserContext({
      name: 'Ada',
      timezone: 'UTC',
      aboutMe: '  Principal engineer.\n\n- Prefer minimal patches  ',
    })
    expect(writtenTargets).toEqual([])

    // 5b. Changing name/timezone/aboutMe rewrites all bots' AGENTS.md (including sub-bot) and live session picks it up next turn.
    await mgr1.syncUserContext({
      name: 'Grace',
      timezone: 'America/New_York',
      aboutMe: 'Focus on compiler reliability.',
    })
    expect(writtenTargets.sort()).toEqual([childPath, parentPath].sort())
    expect(await fs.readFile(parentPath, 'utf8')).toContain(
      '## About the user\n\n- Name: Grace\n- Timezone: America/New_York\n- Interpret dates and times in this timezone unless the user specifies another.\n\nFocus on compiler reliability.\n\n## Chat history\n',
    )
    expect(await fs.readFile(childPath, 'utf8')).toContain(
      '## About the user\n\n- Name: Grace\n- Timezone: America/New_York\n- Interpret dates and times in this timezone unless the user specifies another.\n\nFocus on compiler reliability.\n\n## Chat history\n',
    )

    const s2 = waitSettled()
    await mgr1.api.prompt(parent.id, 'Turn 2')
    await s2
    const sys2 = (server.requests.at(-1)!.messages ?? [])
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n')
    expect(sys2).toContain('- Name: Grace')
    expect(sys2).toContain('- Timezone: America/New_York')
    expect(sys2).toContain('Focus on compiler reliability.')

    // 6. Update bot still includes current userContext (including aboutMe).
    await mgr1.api.update(parent.id, { about: 'Updated lead.' })
    const afterUpdate = await fs.readFile(parentPath, 'utf8')
    expect(afterUpdate).toContain(
      '## About\n\nUpdated lead.\n\n## About the user\n\n- Name: Grace\n- Timezone: America/New_York\n- Interpret dates and times in this timezone unless the user specifies another.\n\nFocus on compiler reliability.\n\n## Chat history\n',
    )

    // 7. Write failure during syncUserContext is best-effort: does not throw and leaves existing files intact.
    const parentBeforeFailure = await fs.readFile(parentPath, 'utf8')
    failWrites = true
    await expect(
      mgr1.syncUserContext({ name: 'Alan', timezone: 'Europe/London', aboutMe: 'Cryptography lead.' }),
    ).resolves.toBeUndefined()
    expect(await fs.readFile(parentPath, 'utf8')).toBe(parentBeforeFailure)
    failWrites = false

    // 8. Access refresh (open) reconciles the updated userContext into AGENTS.md.
    await mgr1.api.open(parent.id)
    expect(await fs.readFile(parentPath, 'utf8')).toContain(
      '## About the user\n\n- Name: Alan\n- Timezone: Europe/London\n- Interpret dates and times in this timezone unless the user specifies another.\n\nCryptography lead.\n\n## Chat history\n',
    )
    mgr1.shutdown()

    // 9. Startup refresh reconciles stale AGENTS.md on disk with the manager's initialUserContext (blank aboutMe removes block cleanly).
    const mgr2 = createBotsApi({
      backend,
      dataDir: () => dataDir,
      initialSettings: aiSettings,
      initialUserContext: { name: '', timezone: 'Asia/Tokyo', aboutMe: '' },
      emitEvent: () => undefined,
    })
    closeables.push(() => mgr2.shutdown())
    await mgr2.ready
    const parentAfterStartup = await fs.readFile(parentPath, 'utf8')
    const childAfterStartup = await fs.readFile(childPath, 'utf8')
    expect(parentAfterStartup).toContain(
      '## About the user\n\n- Timezone: Asia/Tokyo\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n',
    )
    expect(parentAfterStartup).not.toContain('- Name:')
    expect(parentAfterStartup).not.toContain('Cryptography lead.')
    expect(childAfterStartup).toContain(
      '## About the user\n\n- Timezone: Asia/Tokyo\n- Interpret dates and times in this timezone unless the user specifies another.\n\n## Chat history\n',
    )
    expect(childAfterStartup).not.toContain('- Name:')
    expect(childAfterStartup).not.toContain('Cryptography lead.')
  })
})

describe('BotsApi queued message steering and removal', () => {
  it('queues messages while busy, removes one, steers another with quote persistence, and drains the rest in order', async () => {
    const dataDir = await makeTempDir()
    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let emitActive: ((event: AgentChatSessionEvent) => void) | null = null
    const events: AgentChatEvent[] = []
    const settledWaiters: Array<() => void> = []

    const fake = createFakeBackend({
      onPrompt: async (message, emit) => {
        emitActive = emit
        if (message === '[Message from the user:]\n\nfirst') {
          emit({ type: 'text', delta: 'Working on first' })
          await firstHold
        } else {
          emit({ type: 'text', delta: `Done: ${message}` })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event') {
          const event = (payload as AppEvents['bots:event']).event
          events.push(event)
          if (event.type === 'settled') {
            for (const done of settledWaiters.splice(0)) done()
          }
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Steerable Bot', about: '' })
    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await manager.api.prompt(bot.id, 'first')
    await vi.waitFor(() => {
      expect(fake.receivedPrompts.some((p) => p.message === '[Message from the user:]\n\nfirst')).toBe(true)
    })

    // Queue three follow-up messages while busy.
    await manager.api.prompt(bot.id, 'q1')
    await manager.api.prompt(bot.id, 'q2', { quote: { messageId: '1', author: 'user', excerpt: 'first' } })
    await manager.api.prompt(bot.id, 'q3')
    expect(fake.steerCalls).toEqual([])
    expect(fake.receivedPrompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\nfirst'])

    const queuedState = await manager.api.open(bot.id)
    expect(queuedState.transcript.queued?.map((q) => q.text)).toEqual(['q1', 'q2', 'q3'])

    // Remove q3 before it runs.
    const q3Id = queuedState.transcript.queued![2].id
    await manager.api.removeQueued(bot.id, q3Id)
    expect((await manager.api.open(bot.id)).transcript.queued?.map((q) => q.text)).toEqual(['q1', 'q2'])

    // Promote q2 via steerQueued: emits queued_steering and forwards quoted modelMessage to handle.steer.
    const q1Id = queuedState.transcript.queued![0].id
    const q2Id = queuedState.transcript.queued![1].id
    await manager.api.steerQueued(bot.id, q2Id)
    expect(fake.steerCalls).toHaveLength(1)
    expect(fake.steerCalls[0].message).toContain('q2')
    expect(fake.steerCalls[0].message).toContain('first')
    expect((await manager.api.open(bot.id)).transcript.queued).toMatchObject([
      { id: q1Id, text: 'q1' },
      { id: q2Id, text: 'q2', steering: true },
    ])

    // Deliver steer: q2 leaves queued dock, enters transcript.items & SQLite with quote intact; q1 stays queued.
    emitActive!({ type: 'steer_delivered' })
    const afterSteer = await manager.api.open(bot.id)
    expect(afterSteer.transcript.queued?.map((q) => q.text)).toEqual(['q1'])
    const userItems = afterSteer.transcript.items.filter((i) => i.kind === 'user')
    expect(userItems.map((i) => i.text)).toEqual(['first', 'q2'])
    expect(userItems[1]).toMatchObject({ quote: { messageId: '1', author: 'user', excerpt: 'first' } })

    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    try {
      const hydrated = db.hydrateTranscript(bot.id).transcript
      const persistedUsers = hydrated.items.filter((i) => i.kind === 'user')
      expect(persistedUsers.map((i) => i.text)).toEqual(['first', 'q2'])
      expect(persistedUsers[1]).toMatchObject({ quote: { messageId: '1', author: 'user', excerpt: 'first' } })
    } finally {
      db.close()
    }

    // Release first turn: q1 drains automatically with no extra settled event in between.
    releaseFirst()
    await s1
    expect(fake.receivedPrompts.map((p) => p.message)).toEqual([
      '[Message from the user:]\n\nfirst',
      '[Message from the user:]\n\nq1',
    ])
    expect(events.filter((e) => e.type === 'settled')).toHaveLength(1)
    const finalTranscript = (await manager.api.open(bot.id)).transcript
    expect(finalTranscript.queued).toBeUndefined()
    expect(finalTranscript.items.filter((i) => i.kind === 'user').map((i) => i.text)).toEqual(['first', 'q2', 'q1'])
    expect(
      finalTranscript.items.some((i) => i.kind === 'assistant' && i.text === 'Done: [Message from the user:]\n\nq1'),
    ).toBe(true)
  })

  it('falls back to front-of-queue dispatch when the run settles before steer_delivered', async () => {
    const dataDir = await makeTempDir()
    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const settledWaiters: Array<() => void> = []

    const fake = createFakeBackend({
      onPrompt: async (message, emit) => {
        if (message === '[Message from the user:]\n\nfirst') {
          emit({ type: 'text', delta: 'First' })
          await firstHold
        } else {
          emit({ type: 'text', delta: `Handled: ${message}` })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Fallback Bot', about: '' })
    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await manager.api.prompt(bot.id, 'first')
    await vi.waitFor(() => {
      expect(fake.receivedPrompts.some((p) => p.message === '[Message from the user:]\n\nfirst')).toBe(true)
    })

    await manager.api.prompt(bot.id, 'later')
    await manager.api.prompt(bot.id, 'steer-me')
    const steerId = (await manager.api.open(bot.id)).transcript.queued![1].id
    await manager.api.steerQueued(bot.id, steerId)

    // Release first turn without ever emitting steer_delivered.
    releaseFirst()
    await s1

    expect(fake.clearQueueCalls.length).toBeGreaterThanOrEqual(1)
    expect(fake.receivedPrompts.map((p) => p.message)).toEqual([
      '[Message from the user:]\n\nfirst',
      '[Message from the user:]\n\nsteer-me',
      '[Message from the user:]\n\nlater',
    ])
  })

  it('rolls back queued item state when handle.steer throws', async () => {
    const dataDir = await makeTempDir()
    let releaseFirst!: () => void
    const firstHold = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const fake = createFakeBackend({
      onPrompt: async (message, emit) => {
        if (message === '[Message from the user:]\n\nfirst') await firstHold
        emit({ type: 'text', delta: message })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
      onSteer: async () => {
        throw new Error('steer failed')
      },
    })

    const manager = createBotsApi({ backend: fake.backend, dataDir: () => dataDir, emitEvent: () => undefined })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Rollback Bot', about: '' })
    await manager.api.prompt(bot.id, 'first')
    await vi.waitFor(() => {
      expect(fake.receivedPrompts.some((p) => p.message === '[Message from the user:]\n\nfirst')).toBe(true)
    })

    await manager.api.prompt(bot.id, 'q1')
    const q1Id = (await manager.api.open(bot.id)).transcript.queued![0].id
    await expect(manager.api.steerQueued(bot.id, q1Id)).rejects.toThrow('steer failed')

    expect((await manager.api.open(bot.id)).transcript.queued).toMatchObject([{ id: q1Id, text: 'q1' }])
    releaseFirst()
    await vi.waitFor(async () => {
      expect((await manager.api.open(bot.id)).transcript.busy).toBe(false)
    })
  })

  it('ignores steerQueued during compaction, allows removeQueued during compaction, and clears pending steers on abort', async () => {
    const dataDir = await makeTempDir()
    let clock = 1_700_000_000_000
    const compactGate: { resolve: ((val: BotCompactionResult) => void) | null } = { resolve: null }
    let compactStarted!: () => void
    const waitCompactStart = new Promise<void>((r) => {
      compactStarted = r
    })
    const settledWaiters: Array<() => void> = []

    const fake = createFakeBackend({
      getContextStats: () => ({ estimatedTokens: 110_000, alreadyCompacted: false, hasHistory: true }),
      onCompact: (_instructions, emit) => {
        emit({ type: 'notice', tone: 'info', text: 'Compacting…' })
        compactStarted()
        return new Promise<BotCompactionResult>((resolve) => {
          compactGate.resolve = resolve
        })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialBotsSettings: { ...DEFAULT_BOTS_SETTINGS, proactiveIdleCompact: false },
      now: () => clock,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Compact Queue Bot', about: '' })
    const s1 = new Promise<void>((r) => settledWaiters.push(r))
    await manager.api.prompt(bot.id, 'initial')
    await s1

    clock += 70 * 60 * 1_000
    await manager.api.prompt(bot.id, 'queued-behind-compact')
    await waitCompactStart

    const qId = (await manager.api.open(bot.id)).transcript.queued![0].id
    await manager.api.steerQueued(bot.id, qId)
    expect(fake.steerCalls).toEqual([])
    expect(fake.receivedPrompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\ninitial'])

    await manager.api.removeQueued(bot.id, qId)
    expect((await manager.api.open(bot.id)).transcript.queued).toBeUndefined()
    compactGate.resolve?.({ summary: 'Done', tokensBefore: 110_000, estimatedTokensAfter: 10_000 })
    await new Promise((r) => setTimeout(r, 20))
    expect(fake.receivedPrompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\ninitial'])

    // Verify abort clears both queuedPrompts and pendingSteers and calls clearQueue.
    const abortDataDir = await makeTempDir()
    let releaseHold!: () => void
    const hold = new Promise<void>((r) => {
      releaseHold = r
    })
    const abortFake = createFakeBackend({
      onPrompt: async (message, emit) => {
        if (message === '[Message from the user:]\n\nhold') await hold
        emit({ type: 'text', delta: message })
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })
    const abortMgr = createBotsApi({ backend: abortFake.backend, dataDir: () => abortDataDir, emitEvent: () => undefined })
    closeables.push(() => abortMgr.shutdown())

    const abortBot = await abortMgr.api.create({ name: 'Abort Steer Bot', about: '' })
    await abortMgr.api.prompt(abortBot.id, 'hold')
    await vi.waitFor(() => {
      expect(abortFake.receivedPrompts.some((p) => p.message === '[Message from the user:]\n\nhold')).toBe(true)
    })
    await abortMgr.api.prompt(abortBot.id, 's1')
    await abortMgr.api.prompt(abortBot.id, 'q2')
    const s1Id = (await abortMgr.api.open(abortBot.id)).transcript.queued![0].id
    await abortMgr.api.steerQueued(abortBot.id, s1Id)
    await abortMgr.api.abort(abortBot.id)
    releaseHold()
    await vi.waitFor(async () => {
      expect((await abortMgr.api.open(abortBot.id)).transcript.busy).toBe(false)
    })

    expect(abortFake.clearQueueCalls.length).toBeGreaterThanOrEqual(1)
    expect((await abortMgr.api.open(abortBot.id)).transcript.queued).toBeUndefined()
    expect(abortFake.receivedPrompts.map((p) => p.message)).toEqual(['[Message from the user:]\n\nhold'])
  })
})

describe('schema v9 migration (bot_memory -> bot_rules, drop kind, content-only FTS)', () => {
  it('migrates v8 bots.sqlite destructively to v9, preserves rows/linkage/timestamps, and rebuilds bot_rules_fts', async () => {
    const dataDir = await makeTempDir('opengit-bot-v9-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 8) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
    ).run('rules-bot', 'Rules Bot', 1000, 1000, 'Keep rules.')
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, source_message_id, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('rules-bot', 'fact', 'Timezone is Pacific/Auckland', 11, 1001, 1002, 2001)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, source_message_id, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('rules-bot', 'preference', 'Always use pnpm', 12, 1003, 1004, 2002)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, source_message_id, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('rules-bot', 'decision', 'Use SQLite WAL mode', 13, 1005, 1006, 2003)
    raw.prepare(
      `INSERT INTO bot_memory (bot_id, kind, content, source_message_id, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('rules-bot', 'entity', 'Lead reviewer is Alice', 14, 1007, 1008, 2004)
    raw.exec("INSERT INTO bot_memory_fts(bot_memory_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)

    const rules = db.listRules('rules-bot')
    expect(rules.map((r) => r.content)).toEqual([
      'Lead reviewer is Alice',
      'Use SQLite WAL mode',
      'Always use pnpm',
      'Timezone is Pacific/Auckland',
    ])
    expect(rules.find((r) => r.content === 'Always use pnpm')).toMatchObject({
      sourceMessageId: 12,
      createdAt: 1003,
      updatedAt: 1004,
      lastUsedAt: 2002,
    })

    // FTS search and single delete work on rebuilt bot_knowledge_fts.
    const found = db.searchRules('rules-bot', { query: 'pnpm', now: 3000 })
    expect(found).toHaveLength(1)
    expect(db.deleteRule('rules-bot', found[0].id)?.content).toBe('Always use pnpm')
    expect(db.searchRules('rules-bot', { query: 'pnpm', now: 3001 })).toHaveLength(0)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()

    const verify = openSqliteConnection(dbPath)
    try {
      const tables = (verify.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name)
      expect(tables).toContain('bot_knowledge')
      expect(tables).toContain('bot_knowledge_fts')
      expect(tables).not.toContain('bot_memory')
      expect(tables).not.toContain('bot_memory_fts')
      expect(tables).not.toContain('bot_rules')
      expect(tables).not.toContain('bot_rules_fts')
      expect(hasColumn(verify, 'bot_knowledge', 'kind')).toBe(true)
      expect(hasColumn(verify, 'bot_knowledge', 'content')).toBe(true)
    } finally {
      verify.close()
    }
  })
})

describe('schema v10 migration and top-level bot pinning', () => {
  it('migrates v9 bots.sqlite to v10+ adding pinned DEFAULT 0 and toggles pinned without bumping updated_at or SQL order', async () => {
    const dataDir = await makeTempDir('opengit-bot-v10-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 9) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
    ).run('bot-older', 'Older Bot', 1000, 1500, 'Older profile.')
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread)
       VALUES (?, ?, ?, ?, ?, 0, 0)`,
    ).run('bot-newer', 'Newer Bot', 2000, 2500, 'Newer profile.')
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)

    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bots', 'pinned')).toBe(true)
    } finally {
      verify.close()
    }

    expect(db.getBot('bot-older')?.pinned).toBe(false)
    expect(db.getBot('bot-newer')?.pinned).toBe(false)

    // Pinning updates ONLY pinned — updated_at stays untouched and raw listBots() SQL order stays recency-based.
    const pinned = db.setBotPinned('bot-older', true, 9999)
    expect(pinned?.pinned).toBe(true)
    expect(pinned?.updatedAt).toBe(1500)
    expect(db.listBots().map((b) => b.id)).toEqual(['bot-newer', 'bot-older'])

    // Unpinning toggles back to false without bumping updated_at.
    const unpinned = db.setBotPinned('bot-older', false, 12345)
    expect(unpinned?.pinned).toBe(false)
    expect(unpinned?.updatedAt).toBe(1500)

    // Unknown bot returns null.
    expect(db.setBotPinned('missing-bot', true)).toBeNull()
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })

  it('sorts pinned top-level bots first in buildListInfo, rejects sub-bots, logs activity, and skips AGENTS.md rewrites', async () => {
    const dataDir = await makeTempDir('opengit-bot-pin-api-')
    let clock = 10_000
    const broadcasts: Array<AppEvents['bots:list']> = []
    const mgr = createBotsApi({
      backend: createFakeBackend().backend,
      dataDir: () => dataDir,
      now: () => clock,
      emitEvent: (event, payload) => {
        if (event === 'bots:list') broadcasts.push(payload as AppEvents['bots:list'])
      },
    })
    closeables.push(() => mgr.shutdown())
    await mgr.ready

    clock = 10_000
    const alpha = await mgr.api.create({ name: 'Alpha', about: 'First bot.' })
    clock = 20_000
    const beta = await mgr.api.create({ name: 'Beta', about: 'Second bot.' })
    clock = 30_000
    const gamma = await mgr.api.create({ name: 'Gamma', about: 'Third bot.' })
    clock = 40_000
    const child = await mgr.api.create({ name: 'Child', about: 'Sub-bot.', parentBotId: alpha.id })

    expect(alpha.pinned).toBe(false)
    expect(child.pinned).toBe(false)

    // Initial order is strictly recency DESC (child, gamma, beta, alpha).
    expect((await mgr.api.list()).bots.map((b) => b.id)).toEqual([child.id, gamma.id, beta.id, alpha.id])

    // Snapshot AGENTS.md content and mtime before pinning Alpha.
    const agentsMdPath = path.join(alpha.homeDir, 'AGENTS.md')
    const agentsMdBefore = await fs.readFile(agentsMdPath, 'utf8')
    const statBefore = await fs.stat(agentsMdPath)

    broadcasts.length = 0
    clock = 50_000
    const pinnedAlpha = await mgr.api.setPinned(alpha.id, true)
    expect(pinnedAlpha.pinned).toBe(true)
    expect(pinnedAlpha.updatedAt).toBe(alpha.updatedAt)

    // AGENTS.md was neither modified nor rewritten.
    const agentsMdAfter = await fs.readFile(agentsMdPath, 'utf8')
    const statAfter = await fs.stat(agentsMdPath)
    expect(agentsMdAfter).toBe(agentsMdBefore)
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)

    // Pin Gamma as well: Gamma (30_000) sorts ahead of Alpha (10_000) within the pinned group.
    clock = 60_000
    await mgr.api.setPinned(gamma.id, true)
    expect((await mgr.api.list()).bots.map((b) => b.id)).toEqual([gamma.id, alpha.id, child.id, beta.id])

    // Broadcast was emitted with the sorted list.
    await new Promise((r) => setTimeout(r, 20))
    expect(broadcasts.length).toBeGreaterThanOrEqual(2)
    expect(broadcasts.at(-1)?.bots.map((b) => b.id)).toEqual([gamma.id, alpha.id, child.id, beta.id])

    // Unpin Alpha and confirm order + activity-log entries under scope: 'bot'.
    clock = 70_000
    const unpinnedAlpha = await mgr.api.setPinned(alpha.id, false)
    expect(unpinnedAlpha.pinned).toBe(false)
    expect(unpinnedAlpha.updatedAt).toBe(alpha.updatedAt)
    expect((await mgr.api.list()).bots.map((b) => b.id)).toEqual([gamma.id, child.id, beta.id, alpha.id])

    const botActivity = activityLog('bot', alpha.id)
    expect(botActivity.some((e) => e.label === 'User: Pin bot' && e.ok)).toBe(true)
    expect(botActivity.some((e) => e.label === 'User: Unpin bot' && e.ok)).toBe(true)

    // Server-side setPinned rejects sub-bots for both true and false, and rejects missing bots.
    await expect(mgr.api.setPinned(child.id, true)).rejects.toThrow('Sub-bots cannot be pinned.')
    await expect(mgr.api.setPinned(child.id, false)).rejects.toThrow('Sub-bots cannot be pinned.')
    await expect(mgr.api.setPinned('does-not-exist', true)).rejects.toThrow(/no longer exists/i)

    // Defensively, even if a sub-bot row has pinned=1 in SQLite, BotSummary reports pinned: false and buildListInfo never sorts it into the pinned group.
    const raw = openSqliteConnection(path.join(dataDir, 'bots.sqlite'))
    try {
      raw.prepare('UPDATE bots SET pinned = 1 WHERE id = ?').run(child.id)
    } finally {
      raw.close()
    }
    const listAfterTamper = await mgr.api.list()
    const childSummary = listAfterTamper.bots.find((b) => b.id === child.id)
    expect(childSummary?.pinned).toBe(false)
    expect(listAfterTamper.bots.map((b) => b.id)).toEqual([gamma.id, child.id, beta.id, alpha.id])
  })
})

describe('schema v12 migration, generalized bot_knowledge store, skills, and knowledge attachments', () => {
  it('migrates v11 bots.sqlite to v12 preserving rules, rebuilding bot_knowledge_fts, enforcing unique skill names, and adding bot_attachments.knowledge_id', async () => {
    const dataDir = await makeTempDir('opengit-bot-v12-mig-')
    const dbPath = path.join(dataDir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 11) })
    raw.prepare(
      `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread, pinned)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0)`,
    ).run('know-bot', 'Knowledge Bot', 1000, 1000, 'Be accurate.')
    raw.prepare(
      `INSERT INTO bot_rules (bot_id, content, source_message_id, created_at, updated_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('know-bot', 'Prefer Vitest over Jest', 5, 1100, 1200, 1300)
    raw.exec("INSERT INTO bot_rules_fts(bot_rules_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)

    const all = db.listKnowledge('know-bot')
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({
      botId: 'know-bot',
      kind: 'rule',
      name: null,
      description: null,
      content: 'Prefer Vitest over Jest',
      sourceMessageId: 5,
      createdAt: 1100,
      updatedAt: 1200,
      lastUsedAt: 1300,
    })

    // Rebuilt FTS finds migrated rules immediately; UI listKnowledge search must NOT touch last_used_at.
    const uiHits = db.listKnowledge('know-bot', { query: 'Vitest' })
    expect(uiHits).toHaveLength(1)
    expect(db.listKnowledge('know-bot')[0].lastUsedAt).toBe(1300)

    // Tool searchKnowledge DOES touch last_used_at.
    const toolHits = db.searchKnowledge('know-bot', { kind: 'rule', query: 'Vitest', now: 9000 })
    expect(toolHits).toHaveLength(1)
    expect(toolHits[0].lastUsedAt).toBe(9000)
    expect(db.listKnowledge('know-bot')[0].lastUsedAt).toBe(9000)

    // Unique index (bot_id, kind, name) WHERE name IS NOT NULL is enforced at SQLite level.
    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bot_knowledge', 'kind')).toBe(true)
      expect(hasColumn(verify, 'bot_knowledge', 'name')).toBe(true)
      expect(hasColumn(verify, 'bot_knowledge', 'description')).toBe(true)
      expect(hasColumn(verify, 'bot_attachments', 'knowledge_id')).toBe(true)
      const indexes = (
        verify.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(indexes).toContain('idx_bot_knowledge_bot_kind')
      expect(indexes).toContain('idx_bot_knowledge_bot_kind_name')
      expect(indexes).toContain('idx_bot_attachments_knowledge_id')

      verify
        .prepare(
          "INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at) VALUES ('know-bot', 'skill', 'dup-test', 'd1', 'c1', 1, 1)",
        )
        .run()
      expect(() =>
        verify
          .prepare(
            "INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at) VALUES ('know-bot', 'skill', 'dup-test', 'd2', 'c2', 2, 2)",
          )
          .run(),
      ).toThrow(/UNIQUE/)
      verify.prepare("DELETE FROM bot_knowledge WHERE name = 'dup-test'").run()
      verify.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    } finally {
      verify.close()
    }
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })

  it('scopes the 500-rule LRU cap strictly to kind=rule so skills neither count toward nor get evicted by pruning', async () => {
    const dataDir = await makeTempDir('opengit-bot-knowledge-cap-')
    const db = openBotsDb(path.join(dataDir, 'bots.sqlite'))
    closeables.push(() => db.close())
    db.insertBot({
      id: 'cap-bot',
      name: 'Cap Bot',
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

    // Add 3 skills with very old timestamps (would be evicted first if pruning were not scoped to rules).
    for (let i = 1; i <= 3; i++) {
      db.upsertKnowledge('cap-bot', {
        kind: 'skill',
        name: `skill-${i}`,
        description: `Skill ${i} description`,
        content: `Skill ${i} instructions`,
        now: 100 + i,
      })
    }

    // Add 5 rules with maxRules = 3 -> only 3 rules remain, all 3 skills remain intact.
    for (let i = 1; i <= 5; i++) {
      db.addRule('cap-bot', { content: `Rule number ${i}`, now: 1000 + i, maxRules: 3 })
    }
    expect(db.listKnowledge('cap-bot', { kind: 'rule' })).toHaveLength(3)
    expect(db.listKnowledge('cap-bot', { kind: 'skill' })).toHaveLength(3)
    expect(db.pruneKnowledge('cap-bot', 'skill', 1)).toBe(0)
    expect(db.listKnowledge('cap-bot', { kind: 'skill' })).toHaveLength(3)
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })

  it('renders AGENTS.md with ## Skills catalog and skills guidance bullet, supports saveSkill attachments and cascade delete, and keeps knowledge-linked attachments during unlinked cleanup', async () => {
    const dataDir = await makeTempDir('opengit-bot-skills-mgr-')
    const fixtureFile = path.join(dataDir, 'guide.txt')
    await fs.writeFile(fixtureFile, 'Deploy checklist reference content', 'utf8')

    let writeCount = 0
    const writeSpy = async (target: string, content: string) => {
      writeCount++
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
    }
    const broadcasts: Array<AppEvents['bots:knowledge']> = []
    const fake = createFakeBackend()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      writeAgentsMd: writeSpy,
      extractorBinary: null,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:knowledge') broadcasts.push(payload as AppEvents['bots:knowledge'])
      },
    })
    closeables.push(() => mgr.shutdown())
    await mgr.ready

    const bot = await mgr.api.create({ name: 'SkillsBot', about: 'Help with releases.' })
    const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'AGENTS.md')
    const initialAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(initialAgentsMd).toContain('list_skills')
    expect(initialAgentsMd).toContain('get_skill')
    expect(initialAgentsMd).toContain('add_skill')
    expect(initialAgentsMd).toContain('remove_skill')
    expect(initialAgentsMd).toContain('## Skills')
    expect(initialAgentsMd).not.toContain('never listed in this file')
    expect(initialAgentsMd).not.toContain('\n## Skills\n')

    const writesBeforeSkill = writeCount
    const saved = await mgr.api.saveSkill(bot.id, {
      name: 'deploy-runbook',
      description: 'How to deploy safely to production',
      content: '1. Verify CI\n2. Run deploy script',
      addAttachments: [{ path: fixtureFile }],
    })
    expect(saved.kind).toBe('skill')
    expect(saved.name).toBe('deploy-runbook')
    // Skill creation refreshes AGENTS.md with the ## Skills catalog entry (without full content or attachment lists).
    expect(writeCount).toBe(writesBeforeSkill + 1)
    const afterSaveAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterSaveAgentsMd).toContain('\n\n## Skills\n\n- deploy-runbook: How to deploy safely to production\n')
    expect(afterSaveAgentsMd).not.toContain('Run deploy script')
    expect(afterSaveAgentsMd).not.toContain('guide.txt')
    expect(broadcasts.at(-1)?.items.some((i) => i.id === saved.id && i.kind === 'skill')).toBe(true)

    // Attachment is stored on disk with knowledgeId set and messageId null.
    const attList = await mgr.api.listAttachments(bot.id)
    expect(attList.attachments).toHaveLength(1)
    expect(attList.attachments[0].knowledgeId).toBe(saved.id)
    expect(attList.attachments[0].messageId).toBeNull()
    const storedPath = attList.attachments[0].storedPath
    await expect(fs.stat(storedPath)).resolves.toBeDefined()

    // Duplicate name on new skill (no id) is rejected cleanly without rewriting AGENTS.md.
    const writesAfterSave = writeCount
    await expect(
      mgr.api.saveSkill(bot.id, {
        name: 'deploy-runbook',
        description: 'Duplicate',
        content: 'Duplicate',
      }),
    ).rejects.toThrow(/already exists/)
    expect(writeCount).toBe(writesAfterSave)

    // listKnowledge supports kind filter and FTS query without touching last_used_at or rewriting AGENTS.md.
    const beforeSearch = (await mgr.api.listKnowledge(bot.id, { kind: 'skill' }))[0]
    const searched = await mgr.api.listKnowledge(bot.id, { kind: 'skill', query: 'production' })
    expect(searched.map((i) => i.id)).toEqual([saved.id])
    expect((await mgr.api.listKnowledge(bot.id, { kind: 'skill' }))[0].lastUsedAt).toBe(beforeSearch.lastUsedAt)
    expect(await mgr.api.listKnowledge(bot.id, { kind: 'rule', query: 'production' })).toEqual([])
    expect(writeCount).toBe(writesAfterSave)

    // Deleting the skill cascades attachment DB/FTS rows, deletes the stored file on disk, and refreshes AGENTS.md.
    expect(await mgr.api.deleteKnowledge(bot.id, saved.id)).toBe(true)
    expect(writeCount).toBe(writesAfterSave + 1)
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Skills\n')
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('deploy-runbook')
    expect((await mgr.api.listAttachments(bot.id)).attachments).toEqual([])
    await expect(fs.stat(storedPath)).rejects.toThrow()
    const botActivity = activityLog('bot', bot.id)
    expect(botActivity.some((e) => e.label === 'User: Add bot skill' && e.ok)).toBe(true)
    expect(botActivity.some((e) => e.label === 'User: Remove bot skill' && e.ok)).toBe(true)
  })
})

describe('bounded skill catalog in AGENTS.md and concise skill description validation', () => {
  it('validates and normalizes skill descriptions at 0/1/201-1000/1001 chars, collapses multiline whitespace, and rejects control characters', () => {
    expect(BOT_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_000)
    expect(LIBRARY_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_000)
    expect(EXTERNAL_SKILL_DESCRIPTION_MAX_CHARS).toBe(1_024)
    expect(BOT_SKILL_PROMPT_MAX_ITEMS).toBe(50)
    expect(BOT_SKILL_PROMPT_MAX_TOKENS).toBe(4_000)

    // Empty and whitespace-only rejected.
    expect(validateSkillDescription('')).toEqual({ ok: false, error: 'Skill description is required.', normalized: '' })
    expect(validateSkillDescription('   \n\t\r\n  ')).toEqual({
      ok: false,
      error: 'Skill description is required.',
      normalized: '',
    })
    expect(skillDescriptionError('')).toBe('Skill description is required.')
    expect(validateSkillDescription(null as unknown as string).ok).toBe(false)

    // 1 char, 201-999 chars, and exact 1,000 chars accepted.
    expect(validateSkillDescription('x')).toEqual({ ok: true, description: 'x' })
    const mid500 = 'm'.repeat(500)
    expect(validateSkillDescription(mid500)).toEqual({ ok: true, description: mid500 })
    expect(skillDescriptionError(mid500)).toBeUndefined()
    const exact1000 = 'a'.repeat(1_000)
    expect(validateSkillDescription(exact1000)).toEqual({ ok: true, description: exact1000 })
    expect(skillDescriptionError(exact1000)).toBeUndefined()

    // 1,001 chars rejected with clear message.
    const over1001 = 'a'.repeat(1_001)
    const res1001 = validateSkillDescription(over1001)
    expect(res1001.ok).toBe(false)
    if (!res1001.ok) {
      expect(res1001.error).toContain('1000')
      expect(res1001.error).toContain('1001')
    }
    expect(skillDescriptionError(over1001)).toContain('1000')

    // Multiline, tabs, and repeated spaces collapse to single spaces before length check.
    expect(normalizeSkillDescription('  First line\n\tSecond   line\r\n  Third  ')).toBe(
      'First line Second line Third',
    )
    const padded1000 = `  \n\t${'b'.repeat(500)}\n\n   \t${'c'.repeat(499)}  \r\n`
    expect(validateSkillDescription(padded1000)).toEqual({
      ok: true,
      description: `${'b'.repeat(500)} ${'c'.repeat(499)}`,
    })
    const padded1001 = `  ${'b'.repeat(500)}\n${'c'.repeat(500)}  `
    expect(validateSkillDescription(padded1001).ok).toBe(false)

    // Remaining control characters and bidi overrides are rejected.
    for (const bad of ['bad\u0000desc', 'bad\u0007desc', 'bad\u000Bdesc', 'bad\u000Cdesc', 'bad\u001Bdesc', 'bad\u007Fdesc', 'bad\u202Edesc']) {
      const checked = validateSkillDescription(bad)
      expect(checked.ok).toBe(false)
      if (!checked.ok) {
        expect(checked.error).toMatch(/control/i)
      }
    }
  })

  it('renders ## Skills in AGENTS.md with verbatim descriptions, deterministic placement, and whole-line 50-item / 4,000-token budgets', () => {
    // Omitted when empty.
    expect(renderBotSkillsSection([])).toBe('')
    const withoutSkills = renderBotAgentsMd({
      id: 'bot-noskills',
      name: 'Plain Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Plain helper.',
      rules: [{ content: 'Prefer strict TypeScript.' }],
    })
    expect(withoutSkills).not.toContain('\n## Skills\n')

    // Verbatim rendering, placement after ## OpenGit tools / ## Scheduled routines / ## Rules, and parseBotAgentsMd compat.
    const exact1000Desc = `Use for end-to-end release checks: ${'r'.repeat(1_000 - 35)}`
    expect(exact1000Desc.length).toBe(1_000)
    const withRulesAndSkills = renderBotAgentsMd({
      id: 'bot-catalog',
      name: 'Catalog Bot',
      createdAt: Date.UTC(2026, 11, 20),
      about: 'Catalog helper.',
      rules: [{ content: 'Prefer pnpm.' }],
      skills: [
        { name: 'release-check', description: exact1000Desc },
        { name: 'bug-triage', description: 'Triage incoming bug reports and apply labels.' },
      ],
    })
    expect(withRulesAndSkills).toContain(
      `\n\n## Skills\n\n- release-check: ${exact1000Desc}\n- bug-triage: Triage incoming bug reports and apply labels.\n`,
    )
    expect(withRulesAndSkills.indexOf('\n## OpenGit tools\n')).toBeLessThan(
      withRulesAndSkills.indexOf('\n## Rules\n'),
    )
    expect(withRulesAndSkills.indexOf('\n## Rules\n')).toBeLessThan(
      withRulesAndSkills.indexOf('\n## Skills\n'),
    )
    expect(parseBotAgentsMd(withRulesAndSkills).about).toBe('Catalog helper.')

    // Exact 50 skills: all included, no overflow note.
    const exact50 = Array.from({ length: 50 }, (_, i) => ({
      name: `skill-${i}`,
      description: `Concise summary #${i}`,
    }))
    const sectionExact50 = renderBotSkillsSection(exact50)
    expect(sectionExact50.startsWith('## Skills\n\n')).toBe(true)
    expect(sectionExact50.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
    expect(sectionExact50).not.toContain('list_skills')

    // 51 skills: 50 included + singular overflow note.
    const skills51 = Array.from({ length: 51 }, (_, i) => ({
      name: `skill-${i}`,
      description: `Concise summary #${i}`,
    }))
    const section51 = renderBotSkillsSection(skills51)
    expect(section51.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
    expect(section51).toContain('\n\n…and 1 more skill; use `list_skills` and `get_skill`.')

    // 80 skills: 50 included + plural overflow note.
    const skills80 = Array.from({ length: 80 }, (_, i) => ({
      name: `skill-${i}`,
      description: `Concise summary #${i}`,
    }))
    const section80 = renderBotSkillsSection(skills80)
    expect(section80.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(50)
    expect(section80).toContain('\n\n…and 30 more skills; use `list_skills` and `get_skill`.')

    // 4,000-token budget: whole-line inclusion only (never truncates a description), stops before exceeding line, accurate overflow count.
    const legacyLongSkills = Array.from({ length: 40 }, (_, i) => ({
      name: `legacy-skill-${i}`,
      description: `Legacy summary ${i}: ${'w'.repeat(480)}`,
    }))
    const sectionBudgeted = renderBotSkillsSection(legacyLongSkills)
    const budgetedBullets = sectionBudgeted.split('\n').filter((line) => line.startsWith('- '))
    expect(budgetedBullets.length).toBeGreaterThan(20)
    expect(budgetedBullets.length).toBeLessThan(40)
    expect(estimatePromptTokens(sectionBudgeted)).toBeLessThanOrEqual(4_000)
    for (let i = 0; i < budgetedBullets.length; i++) {
      expect(budgetedBullets[i]).toBe(`- ${legacyLongSkills[i].name}: ${legacyLongSkills[i].description}`)
    }
    expect(sectionBudgeted).toContain(
      `\n\n…and ${40 - budgetedBullets.length} more skills; use \`list_skills\` and \`get_skill\`.`,
    )

    // Single oversized legacy skill exceeding token budget: never truncated, emits only overflow note counting it.
    const hugeLegacy = [{ name: 'huge-legacy', description: 'z'.repeat(17_000) }]
    const sectionHuge = renderBotSkillsSection(hugeLegacy)
    expect(sectionHuge).toBe('## Skills\n\n…and 1 more skill; use `list_skills` and `get_skill`.')
    expect(sectionHuge).not.toContain('zzz')

    // Per-turn instructions never contain ## Skills.
    expect(renderBotTurnInstructions()).not.toContain('## Skills')
  })

  it('allows editing previously-legacy 201-1000 char skills, retains legacy >1000-char skills without silent truncation, renders them in AGENTS.md when in budget, and blocks edit save until shortened', async () => {
    const dataDir = await makeTempDir('opengit-bot-legacy-skill-')
    const dbPath = path.join(dataDir, 'bots.sqlite')
    const mediumDesc = `Previously over 200 chars, now valid under 1000: ${'M'.repeat(260)}`
    expect(mediumDesc.length).toBeGreaterThan(200)
    expect(mediumDesc.length).toBeLessThanOrEqual(1_000)
    const legacyDesc = `Legacy stored summary exceeding one thousand characters: ${'L'.repeat(1_010)}`
    expect(legacyDesc.length).toBeGreaterThan(1_000)

    // Seed a bot, a 201-1000 char skill, and a legacy >1000-char skill directly in SQLite.
    const seedDb = openBotsDb(dbPath)
    seedDb.insertBot({
      id: 'legacy-skill-bot',
      name: 'Legacy Skill Bot',
      createdAt: 1_000,
      updatedAt: 1_000,
      about: 'Keep legacy data intact.',
      model: null,
      reasoningEffort: null,
      settings: defaultBotSettings(),
      piSessionFile: null,
      greeted: false,
      lastMessage: null,
      lastMessageAt: null,
      unread: 0,
    })
    seedDb.close()

    const raw = openSqliteConnection(dbPath)
    let mediumSkillId = 0
    let legacySkillId = 0
    try {
      const insertedMedium = raw
        .prepare(
          `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
           VALUES (?, 'skill', ?, ?, ?, 1400, 1400, 1400)`,
        )
        .run('legacy-skill-bot', 'rich-deploy', mediumDesc, '## Steps\n1. Run rich steps')
      mediumSkillId = Number(insertedMedium.lastInsertRowid)
      const inserted = raw
        .prepare(
          `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
           VALUES (?, 'skill', ?, ?, ?, 1500, 1500, 1500)`,
        )
        .run('legacy-skill-bot', 'legacy-deploy', legacyDesc, '## Steps\n1. Run legacy steps')
      legacySkillId = Number(inserted.lastInsertRowid)
      raw.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    } finally {
      raw.close()
    }

    // Starting the bots manager triggers startup AGENTS.md refresh: must NOT truncate SQLite or AGENTS.md.
    const fake = createFakeBackend()
    const mgr = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      extractorBinary: null,
    })
    closeables.push(() => mgr.shutdown())
    await mgr.ready

    const listed = await mgr.api.listKnowledge('legacy-skill-bot', { kind: 'skill' })
    expect(listed).toHaveLength(2)
    expect(listed.find((s) => s.id === legacySkillId)?.description).toBe(legacyDesc)
    expect(listed.find((s) => s.id === mediumSkillId)?.description).toBe(mediumDesc)

    const agentsMdPath = path.join(dataDir, 'bots', 'legacy-skill-bot', 'AGENTS.md')
    const startupAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(startupAgentsMd).toContain(`## Skills\n\n- legacy-deploy: ${legacyDesc}\n- rich-deploy: ${mediumDesc}\n`)
    expect(startupAgentsMd).not.toContain('Run legacy steps')

    // Stored 201-1000 char skill is now editable and saves cleanly without shortening.
    const savedMedium = await mgr.api.saveSkill('legacy-skill-bot', {
      id: mediumSkillId,
      name: 'rich-deploy',
      description: mediumDesc,
      content: '## Steps\n1. Updated rich steps',
    })
    expect(savedMedium.description).toBe(mediumDesc)
    expect(savedMedium.content).toBe('## Steps\n1. Updated rich steps')
    const afterMediumAgentsMd = await fs.readFile(agentsMdPath, 'utf8')

    // Attempting to save an edit while description is still >1000 chars is rejected without mutating SQLite or AGENTS.md.
    await expect(
      mgr.api.saveSkill('legacy-skill-bot', {
        id: legacySkillId,
        name: 'legacy-deploy',
        description: legacyDesc,
        content: '## Steps\n1. Modified steps that should not save',
      }),
    ).rejects.toThrow(/1000/)

    const afterRejected = (await mgr.api.listKnowledge('legacy-skill-bot', { kind: 'skill' })).find(
      (s) => s.id === legacySkillId,
    )!
    expect(afterRejected.description).toBe(legacyDesc)
    expect(afterRejected.content).toBe('## Steps\n1. Run legacy steps')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(afterMediumAgentsMd)

    // Shortening to <=1000 chars (including a rich >200-char summary) succeeds and updates AGENTS.md.
    const shortenedRaw = `  Shortened   deploy\n\tchecklist ${'s'.repeat(300)}  `
    const shortenedExpected = `Shortened deploy checklist ${'s'.repeat(300)}`
    const shortened = await mgr.api.saveSkill('legacy-skill-bot', {
      id: legacySkillId,
      name: 'legacy-deploy',
      description: shortenedRaw,
      content: '## Steps\n1. Updated steps',
    })
    expect(shortened.description).toBe(shortenedExpected)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(`- legacy-deploy: ${shortenedExpected}\n`)
  })

  it('refreshes AGENTS.md on UI and bot skill mutations in stable updated_at DESC order, skips reads/unchanged, and isolates write failures', async () => {
    const dataDir = await makeTempDir('opengit-bot-skills-refresh-')
    let failWrites = false
    let writeCount = 0
    const writeSpy = async (target: string, content: string) => {
      writeCount++
      if (failWrites) throw new Error('simulated ENOSPC')
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
    }

    let turn = 0
    const fake1 = createFakeBackend({
      onPrompt: async (_msg, emit, sessionOptions) => {
        turn++
        const addSkill = sessionOptions.customTools?.find((t) => t.name === 'add_skill')
        const listSkills = sessionOptions.customTools?.find((t) => t.name === 'list_skills')
        const getSkill = sessionOptions.customTools?.find((t) => t.name === 'get_skill')
        const removeSkill = sessionOptions.customTools?.find((t) => t.name === 'remove_skill')
        if (turn === 1) {
          await addSkill?.execute({
            name: 'triage-bugs',
            description: 'Triage\n\tincoming   issues',
            content: '1. Inspect repro\n2. Label issue',
          })
          emit({ type: 'text', delta: 'Added skill.' })
        } else if (turn === 2) {
          // Read-only list_skills + get_skill touch last_used_at, must NOT rewrite or reorder AGENTS.md.
          await listSkills?.execute({ query: 'deploy' })
          await getSkill?.execute({ name: 'deploy-app' })
          emit({ type: 'text', delta: 'Read skill.' })
        } else if (turn === 3) {
          await addSkill?.execute({
            name: 'triage-bugs',
            description: 'Updated bug triage summary',
            content: '1. Inspect repro\n2. Label issue\n3. Assign milestone',
          })
          emit({ type: 'text', delta: 'Upserted skill.' })
        } else if (turn === 4) {
          await removeSkill?.execute({ name: 'triage-bugs' })
          emit({ type: 'text', delta: 'Removed skill.' })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    let clock = 10_000
    const settledWaiters: Array<() => void> = []
    const mgr1 = createBotsApi({
      backend: fake1.backend,
      dataDir: () => dataDir,
      now: () => (clock += 100),
      writeAgentsMd: writeSpy,
      extractorBinary: null,
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })

    const bot = await mgr1.api.create({ name: 'SkillSyncBot', about: 'Sync skills.' })
    const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'AGENTS.md')

    // 1. UI create skill refreshes AGENTS.md.
    const uiSkill = await mgr1.api.saveSkill(bot.id, {
      name: 'deploy-app',
      description: 'Safe production deployment steps',
      content: 'SECRET-INSTRUCTIONS-MUST-NOT-LEAK',
    })
    let agentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMd).toContain('## Skills\n\n- deploy-app: Safe production deployment steps\n')
    expect(agentsMd).not.toContain('SECRET-INSTRUCTIONS-MUST-NOT-LEAK')

    // 2. UI edit + rename skill refreshes AGENTS.md.
    await mgr1.api.saveSkill(bot.id, {
      id: uiSkill.id,
      name: 'deploy-app-v2',
      description: 'Updated production deployment steps',
      content: 'SECRET-INSTRUCTIONS-V2',
    })
    agentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMd).toContain('## Skills\n\n- deploy-app-v2: Updated production deployment steps\n')
    expect(agentsMd).not.toContain('deploy-app:')

    // 3. Bot add_skill (normalizing multiline description) refreshes AGENTS.md in updated_at DESC order.
    const p1 = new Promise<void>((r) => settledWaiters.push(r))
    await mgr1.api.prompt(bot.id, 'Add triage skill')
    await p1
    agentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMd).toContain(
      '## Skills\n\n- triage-bugs: Triage incoming issues\n- deploy-app-v2: Updated production deployment steps\n',
    )

    // 4. Skill reads (listKnowledge, list_skills, get_skill) do NOT rewrite AGENTS.md or change order.
    const writesBeforeReads = writeCount
    await mgr1.api.listKnowledge(bot.id, { kind: 'skill', query: 'deploy' })
    const p2 = new Promise<void>((r) => settledWaiters.push(r))
    await mgr1.api.prompt(bot.id, 'Inspect deploy skill')
    await p2
    expect(writeCount).toBe(writesBeforeReads)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(agentsMd)

    // 5. Bot add_skill upsert refreshes AGENTS.md.
    const p3 = new Promise<void>((r) => settledWaiters.push(r))
    await mgr1.api.prompt(bot.id, 'Update triage skill')
    await p3
    agentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMd).toContain(
      '## Skills\n\n- triage-bugs: Updated bug triage summary\n- deploy-app-v2: Updated production deployment steps\n',
    )

    // 6. Bot remove_skill refreshes AGENTS.md.
    const p4 = new Promise<void>((r) => settledWaiters.push(r))
    await mgr1.api.prompt(bot.id, 'Remove triage skill')
    await p4
    agentsMd = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsMd).toContain('## Skills\n\n- deploy-app-v2: Updated production deployment steps\n')
    expect(agentsMd).not.toContain('triage-bugs')

    // 7. Content-diff skip: saving identical rendered content (only skill body changed) skips disk write!
    const writesBeforeNoopSave = writeCount
    await mgr1.api.saveSkill(bot.id, {
      id: uiSkill.id,
      name: 'deploy-app-v2',
      description: 'Updated production deployment steps',
      content: 'SECRET-INSTRUCTIONS-V3',
    })
    expect(writeCount).toBe(writesBeforeNoopSave)

    // 8. Refresh failure isolation: write error does NOT block saveSkill or corrupt SQLite, and keeps old AGENTS.md intact.
    failWrites = true
    const savedDuringFailure = await mgr1.api.saveSkill(bot.id, {
      name: 'rollback-guide',
      description: 'How to roll back a bad release',
      content: '1. Revert commit\n2. Redeploy',
    })
    expect(savedDuringFailure.name).toBe('rollback-guide')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(agentsMd)
    expect((await mgr1.api.listKnowledge(bot.id, { kind: 'skill' })).some((s) => s.name === 'rollback-guide')).toBe(true)
    failWrites = false
    mgr1.shutdown()

    // 9. Restart reconciles the missed skill into AGENTS.md; a second restart skips unchanged write.
    let restartWrites = 0
    const restartWriteSpy = async (target: string, content: string) => {
      restartWrites++
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, 'utf8')
    }
    const mgr2 = createBotsApi({
      backend: createFakeBackend().backend,
      dataDir: () => dataDir,
      writeAgentsMd: restartWriteSpy,
      extractorBinary: null,
    })
    await mgr2.ready
    expect(restartWrites).toBe(1)
    const afterRestart = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterRestart).toContain(
      '## Skills\n\n- rollback-guide: How to roll back a bad release\n- deploy-app-v2: Updated production deployment steps\n',
    )
    mgr2.shutdown()

    const mgr3 = createBotsApi({
      backend: createFakeBackend().backend,
      dataDir: () => dataDir,
      writeAgentsMd: restartWriteSpy,
      extractorBinary: null,
    })
    closeables.push(() => mgr3.shutdown())
    await mgr3.ready
    expect(restartWrites).toBe(1)
  })
})

describe('schema v13 migration and bot_search_history structured filters', () => {
  it('migrates v12 bots.sqlite to v13 backfilling bot_messages.tool_name for tool rows only and creating filter indexes', async () => {
    const dir = await makeTempDir('opengit-bot-v13-mig-')
    const dbPath = path.join(dir, 'bots.sqlite')

    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, { name: 'bots', migrations: BOTS_MIGRATIONS.slice(0, 12) })
    raw
      .prepare(
        `INSERT INTO bots (id, name, created_at, updated_at, profile, greeted, unread, pinned)
         VALUES (?, ?, ?, ?, ?, 0, 0, 0)`,
      )
      .run('mig-bot', 'Mig Bot', 1000, 1000, 'Filter tests.')
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('mig-bot', 'user', 'text', JSON.stringify({ kind: 'user', text: 'Run checks' }), 'Run checks', 1100)
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        'mig-bot',
        'assistant',
        'tool',
        JSON.stringify({ kind: 'tool', id: 't1', name: 'bash', summary: 'git status', status: 'done', output: 'clean' }),
        'bash: git status',
        1200,
      )
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(
        'mig-bot',
        'assistant',
        'tool',
        JSON.stringify({ kind: 'tool', id: 't2', name: '  list_issues  ', summary: 'open', status: 'done', output: '' }),
        'list_issues: open',
        1300,
      )
    // Tool row with empty/missing name and malformed payload stay NULL without throwing.
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('mig-bot', 'assistant', 'tool', JSON.stringify({ kind: 'tool', id: 't3', name: '   ' }), '', 1400)
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('mig-bot', 'assistant', 'tool', '{not-valid-json', '', 1500)
    raw
      .prepare(`INSERT INTO bot_messages (bot_id, role, kind, payload, search_text, at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('mig-bot', 'system', 'notice', JSON.stringify({ kind: 'notice', text: 'Compacted', tone: 'info' }), '', 1600)
    raw.exec("INSERT INTO bot_messages_fts(bot_messages_fts) VALUES('rebuild');")
    raw.close()

    const db = openBotsDb(dbPath)
    closeables.push(() => db.close())
    expect(db.getSchemaVersion()).toBe(BOTS_SCHEMA_VERSION)
    expect(BOTS_SCHEMA_VERSION).toBe(42)

    const rows = db.listMessages('mig-bot')
    expect(rows.map((r) => ({ kind: r.kind, toolName: r.toolName }))).toEqual([
      { kind: 'text', toolName: null },
      { kind: 'tool', toolName: 'bash' },
      { kind: 'tool', toolName: 'list_issues' },
      { kind: 'tool', toolName: null },
      { kind: 'tool', toolName: null },
      { kind: 'notice', toolName: null },
    ])

    // Verify indexes were created.
    const verify = openSqliteConnection(dbPath)
    try {
      expect(hasColumn(verify, 'bot_messages', 'tool_name')).toBe(true)
      const indexes = (
        verify.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(indexes).toContain('idx_bot_messages_bot_tool')
      expect(indexes).toContain('idx_bot_messages_bot_at')
    } finally {
      verify.close()
    }

    // insertMessage and updateMessage maintain tool_name accurately.
    const newToolId = db.insertMessage(
      'mig-bot',
      { kind: 'tool', id: 't4', name: 'read', summary: 'README.md', status: 'running', output: '', at: 1700 },
      1700,
    )
    expect(db.listMessages('mig-bot').find((r) => r.id === newToolId)?.toolName).toBe('read')

    db.updateMessage(
      newToolId,
      { kind: 'tool', id: 't4', name: 'edit', summary: 'README.md', status: 'done', output: 'ok', at: 1750 },
      1750,
    )
    expect(db.listMessages('mig-bot').find((r) => r.id === newToolId)?.toolName).toBe('edit')

    const nonToolId = db.insertMessage('mig-bot', { kind: 'user', text: 'Thanks', at: 1800 }, 1800)
    expect(db.listMessages('mig-bot').find((r) => r.id === nonToolId)?.toolName).toBeNull()
    expect(() => db.verifyFtsIntegrity()).not.toThrow()
  })

  it('parses ISO 8601 date-only local day bounds and full timestamps with or without offsets, rejecting invalid dates', () => {
    const startLocal = new Date(2026, 5, 15, 0, 0, 0, 0).getTime()
    const endLocal = new Date(2026, 5, 15, 23, 59, 59, 999).getTime()
    expect(parseIsoDateBound('2026-06-15', 'start')).toBe(startLocal)
    expect(parseIsoDateBound('2026-06-15', 'end')).toBe(endLocal)

    expect(parseIsoDateBound('2026-06-15T12:30:45Z', 'start')).toBe(Date.UTC(2026, 5, 15, 12, 30, 45, 0))
    expect(parseIsoDateBound('2026-06-15T12:30:45.25Z', 'end')).toBe(Date.UTC(2026, 5, 15, 12, 30, 45, 250))
    expect(parseIsoDateBound('2026-06-15T14:30:00+02:00', 'start')).toBe(Date.UTC(2026, 5, 15, 12, 30, 0, 0))
    expect(parseIsoDateBound('2026-06-15T07:30:00-05:00', 'end')).toBe(Date.UTC(2026, 5, 15, 12, 30, 0, 0))
    expect(parseIsoDateBound('2026-06-15T08:15:30', 'start')).toBe(new Date(2026, 5, 15, 8, 15, 30, 0).getTime())
    expect(parseIsoDateBound('2024-02-29', 'start')).toBe(new Date(2024, 1, 29, 0, 0, 0, 0).getTime())

    // Invalid inputs and rolled-over dates return null.
    expect(parseIsoDateBound('', 'start')).toBeNull()
    expect(parseIsoDateBound('   ', 'end')).toBeNull()
    expect(parseIsoDateBound(12345, 'start')).toBeNull()
    expect(parseIsoDateBound('not-a-date', 'start')).toBeNull()
    expect(parseIsoDateBound('2026/06/15', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-02-30', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-02-29', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-02-30T10:00:00Z', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-13-01', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-06-15T25:00:00Z', 'start')).toBeNull()
    expect(parseIsoDateBound('2026-06-15T12:00:00+25:00', 'start')).toBeNull()
  })

  it('filters messages by role, kind, case-insensitive exact toolName, ISO 8601 from/to, ID bounds, and combined query+filters, while excluding thinking', async () => {
    const dir = await makeTempDir('opengit-bot-search-filters-')
    const db = openBotsDb(path.join(dir, 'bots.sqlite'))
    closeables.push(() => db.close())

    db.insertBot({
      id: 'filter-bot',
      name: 'Filter Bot',
      createdAt: 1000,
      updatedAt: 1000,
      about: 'History filtering.',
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
      id: 'other-bot',
      name: 'Other Bot',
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

    const tDay1Start = new Date(2026, 5, 10, 0, 0, 0, 0).getTime()
    const tDay1Mid = new Date(2026, 5, 10, 12, 0, 0, 0).getTime()
    const tDay1End = new Date(2026, 5, 10, 23, 59, 59, 999).getTime()
    const tDay2Start = new Date(2026, 5, 11, 0, 0, 0, 0).getTime()
    const tDay2Noon = new Date(2026, 5, 11, 12, 0, 0, 0).getTime()
    const tDay3Utc = Date.UTC(2026, 5, 12, 15, 0, 0, 0)

    const mUser1 = db.insertMessage(
      'filter-bot',
      { kind: 'user', text: 'Deploy checklist with deploy keyword and deploy step', at: tDay1Start },
      tDay1Start,
    )
    const mThinking = db.insertMessage(
      'filter-bot',
      { kind: 'assistant', text: '', thinking: 'secret chain of thought', streaming: false, at: tDay1Mid },
      tDay1Mid,
    )
    const mToolBash1 = db.insertMessage(
      'filter-bot',
      {
        kind: 'tool',
        id: 'tc-1',
        name: 'bash',
        summary: 'pnpm test deploy',
        status: 'done',
        output: 'ok',
        at: tDay1Mid + 1000,
      },
      tDay1Mid + 1000,
    )
    const mToolBashExtra = db.insertMessage(
      'filter-bot',
      {
        kind: 'tool',
        id: 'tc-2',
        name: 'bash_extra',
        summary: 'unrelated helper',
        status: 'done',
        output: 'ok',
        at: tDay1End,
      },
      tDay1End,
    )
    const mAssistant = db.insertMessage(
      'filter-bot',
      { kind: 'assistant', text: 'Deploy finished successfully with deploy confirmation', thinking: '', streaming: false, at: tDay2Start },
      tDay2Start,
    )
    const mSystemText = db.insertMessage(
      'filter-bot',
      {
        kind: 'user',
        text: 'Sub-bot settled after deploy',
        origin: { kind: 'system', source: 'sub-bot-settle', label: 'Worker' },
        at: tDay2Noon,
      },
      tDay2Noon,
    )
    const mApproval = db.insertMessage(
      'filter-bot',
      { kind: 'approval', requestId: 'req-1', tool: 'bash', summary: 'rm -rf tmp', answer: 'denied', at: tDay2Noon + 500 },
      tDay2Noon + 500,
    )
    const mNotice = db.insertMessage(
      'filter-bot',
      { kind: 'notice', text: 'Compaction completed.', tone: 'info', at: tDay2Noon + 1000 },
      tDay2Noon + 1000,
    )
    const mToolIssues = db.insertMessage(
      'filter-bot',
      {
        kind: 'tool',
        id: 'tc-3',
        name: 'List_Issues',
        summary: 'deploy blockers',
        status: 'done',
        output: '[]',
        at: tDay3Utc,
      },
      tDay3Utc,
    )
    // Other bot row must never leak.
    db.insertMessage(
      'other-bot',
      { kind: 'tool', id: 'tc-other', name: 'bash', summary: 'other bot deploy', status: 'done', output: '', at: tDay1Mid },
      tDay1Mid,
    )

    // Attachments on day 1 and day 2 for attachment filtering & suppression tests.
    db.insertAttachment({
      id: 'att-day1',
      botId: 'filter-bot',
      messageId: mUser1,
      storedName: '0001-a-deploy-plan.md',
      storedPath: path.join(dir, '0001-a-deploy-plan.md'),
      originalPath: null,
      originalName: 'deploy-plan.md',
      mimeType: 'text/markdown',
      sizeBytes: 120,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'Day 1 deploy checklist details',
      imageDescription: '',
      createdAt: tDay1Mid,
    })
    db.insertAttachment({
      id: 'att-day2',
      botId: 'filter-bot',
      messageId: mAssistant,
      storedName: '0002-b-deploy-report.md',
      storedPath: path.join(dir, '0002-b-deploy-report.md'),
      originalPath: null,
      originalName: 'deploy-report.md',
      mimeType: 'text/markdown',
      sizeBytes: 140,
      kind: 'text',
      extractionStatus: 'done',
      extractionError: null,
      extractedText: 'Day 2 deploy summary',
      imageDescription: '',
      createdAt: tDay2Noon,
    })

    const tools = createBotSessionTools({ botId: 'filter-bot', getDb: () => db })
    const searchTool = tools.find((t) => t.name === 'bot_search_history')!
    const retrievalTool = createRetrievalBotTools({ getDb: () => db }).find((t) => t.name === 'bot_search_history')!

    // 1. Validation errors: empty query + no filters, invalid role/kind/toolName/dates, from > to.
    for (const badArgs of [
      {},
      { query: '' },
      { query: '   ' },
      { query: 123 },
      { role: 'admin' },
      { role: '' },
      { role: 42 },
      { kind: 'thinking' },
      { kind: 'bogus' },
      { toolName: '' },
      { toolName: '   ' },
      { toolName: 99 },
      { from: 'not-a-date' },
      { to: '2026-02-30' },
      { from: '2026-06-12', to: '2026-06-10' },
      { from: '2026-06-12T15:00:01Z', to: '2026-06-12T15:00:00Z' },
    ]) {
      const res = await searchTool.execute(badArgs)
      expect(res.isError, `expected isError for ${JSON.stringify(badArgs)}`).toBe(true)
    }

    // 2. Role filter (filters-only -> newest-first, thinking excluded, attachments suppressed).
    const assistantRes = await searchTool.execute({ role: 'assistant' })
    expect(assistantRes.isError).toBeUndefined()
    const assistantDetails = assistantRes.details as {
      hits: Array<{ id: number; toolName?: string; kind: string }>
      attachments: unknown[]
    }
    expect(assistantDetails.hits.map((h) => h.id)).toEqual([mToolIssues, mAssistant, mToolBashExtra, mToolBash1])
    expect(assistantDetails.hits.map((h) => h.id)).not.toContain(mThinking)
    expect(assistantDetails.attachments).toEqual([])

    const systemRes = await searchTool.execute({ role: 'system' })
    expect((systemRes.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id)).toEqual([
      mNotice,
      mApproval,
      mSystemText,
    ])

    // 3. Kind filters (including approval and notice excerpts).
    const noticeRes = await searchTool.execute({ kind: 'notice' })
    expect((noticeRes.details as { hits: Array<{ id: number; excerpt: string }> }).hits).toMatchObject([
      { id: mNotice, excerpt: 'Compaction completed.' },
    ])
    const approvalRes = await searchTool.execute({ kind: 'approval' })
    expect((approvalRes.details as { hits: Array<{ id: number; excerpt: string }> }).hits).toMatchObject([
      { id: mApproval, excerpt: 'bash: rm -rf tmp (denied)' },
    ])
    const toolRes = await searchTool.execute({ kind: 'tool' })
    const toolDetails = toolRes.details as { hits: Array<{ id: number; toolName?: string }> }
    expect(toolDetails.hits.map((h) => ({ id: h.id, toolName: h.toolName }))).toEqual([
      { id: mToolIssues, toolName: 'List_Issues' },
      { id: mToolBashExtra, toolName: 'bash_extra' },
      { id: mToolBash1, toolName: 'bash' },
    ])

    // 4. Case-insensitive exact toolName filter (must NOT prefix-match bash_extra).
    const bashRes = await searchTool.execute({ toolName: 'BASH' })
    const bashDetails = bashRes.details as {
      hits: Array<{ id: number; toolName?: string }>
      attachments: unknown[]
    }
    expect(bashDetails.hits).toHaveLength(1)
    expect(bashDetails.hits[0]).toMatchObject({ id: mToolBash1, toolName: 'bash' })
    expect(bashDetails.attachments).toEqual([])
    expect(bashRes.text).toContain(`- id: ${mToolBash1} | ${new Date(tDay1Mid + 1000).toISOString()} | assistant tool (bash):`)

    const issuesRes = await searchTool.execute({ toolName: 'list_issues' })
    expect((issuesRes.details as { hits: Array<{ id: number; toolName?: string }> }).hits).toMatchObject([
      { id: mToolIssues, toolName: 'List_Issues' },
    ])

    // Non-tool lines remain unchanged and omit toolName from hit details.
    const userRes = await searchTool.execute({ role: 'user' })
    const userDetails = userRes.details as { hits: Array<{ id: number; toolName?: string }> }
    expect(userDetails.hits).toHaveLength(1)
    expect('toolName' in userDetails.hits[0]).toBe(false)
    expect(userRes.text).toContain(`- id: ${mUser1} | ${new Date(tDay1Start).toISOString()} | user:`)

    // 5. Date-only local day bounds (inclusive) + attachment date filtering (no message-level filters -> attachments included!).
    const day1Res = await searchTool.execute({ from: '2026-06-10', to: '2026-06-10' })
    const day1Details = day1Res.details as {
      hits: Array<{ id: number }>
      attachments: Array<{ attachmentId: string }>
    }
    // Includes tDay1Start (00:00:00.000) and tDay1End (23:59:59.999), excludes mThinking and tDay2Start.
    expect(day1Details.hits.map((h) => h.id)).toEqual([mToolBashExtra, mToolBash1, mUser1])
    expect(day1Details.attachments.map((a) => a.attachmentId)).toEqual(['att-day1'])

    // Exact UTC timestamp inclusive boundary (at === from === to).
    const exactUtcRes = await searchTool.execute({
      from: '2026-06-12T15:00:00Z',
      to: '2026-06-12T15:00:00.000Z',
    })
    expect((exactUtcRes.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id)).toEqual([mToolIssues])
    expect((exactUtcRes.details as { attachments: unknown[] }).attachments).toEqual([])

    // 6. Combined filters AND + beforeMessageId / afterMessageId bounds.
    const combinedRes = await searchTool.execute({
      role: 'assistant',
      kind: 'tool',
      from: '2026-06-10',
      to: '2026-06-12',
      afterMessageId: mToolBash1,
      beforeMessageId: mToolIssues,
    })
    expect((combinedRes.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id)).toEqual([mToolBashExtra])

    // 7. Query + filters uses FTS5 BM25 ranking AND SQL filters; attachment suppression vs date filtering.
    const queryDay2Res = await searchTool.execute({
      query: 'deploy',
      from: '2026-06-11',
      to: '2026-06-11',
    })
    const queryDay2Details = queryDay2Res.details as {
      hits: Array<{ id: number; rank: number }>
      attachments: Array<{ attachmentId: string }>
    }
    // mAssistant mentions "deploy" twice vs mSystemText once -> BM25 puts mAssistant first.
    expect(queryDay2Details.hits.map((h) => h.id)).toEqual([mAssistant, mSystemText])
    expect(queryDay2Details.hits[0].rank).toBeLessThanOrEqual(queryDay2Details.hits[1].rank)
    expect(queryDay2Details.attachments.map((a) => a.attachmentId)).toEqual(['att-day2'])

    // Same query with role/kind/toolName suppresses attachments.
    const queryWithRole = await searchTool.execute({ query: 'deploy', role: 'user' })
    expect((queryWithRole.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id)).toEqual([mUser1])
    expect((queryWithRole.details as { attachments: unknown[] }).attachments).toEqual([])

    const queryWithKind = await searchTool.execute({ query: 'deploy', kind: 'tool' })
    expect((queryWithKind.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id).sort()).toEqual(
      [mToolBash1, mToolIssues].sort(),
    )
    expect((queryWithKind.details as { attachments: unknown[] }).attachments).toEqual([])

    const queryWithToolName = await searchTool.execute({ query: 'deploy', toolName: 'bash' })
    expect((queryWithToolName.details as { hits: Array<{ id: number }> }).hits.map((h) => h.id)).toEqual([mToolBash1])
    expect((queryWithToolName.details as { attachments: unknown[] }).attachments).toEqual([])

    // 8. No-match messages with and without query.
    const noMatchFilter = await searchTool.execute({ toolName: 'nonexistent_tool' })
    expect(noMatchFilter.isError).toBeUndefined()
    expect(noMatchFilter.text).toBe('No earlier messages or attachments matched the filters.')

    const noMatchQuery = await searchTool.execute({ query: 'totallymissingtoken999' })
    expect(noMatchQuery.isError).toBeUndefined()
    expect(noMatchQuery.text).toBe('No earlier messages or attachments matched "totallymissingtoken999".')

    // 9. Summarize / toolSummary formatting.
    expect(toolSummary('bot_search_history', { query: 'deploy', role: 'user' })).toBe('deploy')
    expect(retrievalTool.summarize?.({ query: 'deploy', role: 'user' })).toBe('deploy')
    expect(toolSummary('bot_search_history', { role: 'user', kind: 'tool' })).toBe('role=user kind=tool')
    expect(toolSummary('bot_search_history', { toolName: 'bash' })).toBe('tool=bash')
    expect(toolSummary('bot_search_history', { from: '2026-06-10', to: '2026-06-12' })).toBe('2026-06-10…2026-06-12')
    expect(toolSummary('bot_search_history', { from: '2026-06-10' })).toBe('from 2026-06-10')
    expect(toolSummary('bot_search_history', { to: '2026-06-12' })).toBe('to 2026-06-12')
    expect(toolSummary('bot_search_history', { toolName: 'bash', from: '2026-06-10', to: '2026-06-12' })).toBe(
      'tool=bash 2026-06-10…2026-06-12',
    )
    expect(toolSummary('bot_search_history', { beforeMessageId: 42, afterMessageId: 10 })).toBe('after #10 before #42')
    expect(retrievalTool.summarize?.({ toolName: 'bash', role: 'assistant' })).toBe('role=assistant tool=bash')

    // 10. Direct DB API pure-filter check with empty query and empty options.
    expect(db.searchMessages('filter-bot', {})).toEqual([])
    expect(db.searchMessages('filter-bot', { query: '' })).toEqual([])
    expect(db.searchAttachments('filter-bot', {})).toEqual([])
    expect(db.searchAttachments('filter-bot', { from: tDay2Start, to: tDay2Noon }).map((a) => a.attachmentId)).toEqual([
      'att-day2',
    ])
  })
})

describe('Direct human user prompt attribution (issue #232)', () => {
  it('sanitizes profile user names for prompt headers and formats user/quote/non-user prompts deterministically', () => {
    expect(sanitizeUserContextNameForPrompt('  Dan   Young  ')).toBe('Dan Young')
    expect(sanitizeUserContextNameForPrompt('Dan "D" [NZ]')).toBe('Dan D NZ')
    expect(sanitizeUserContextNameForPrompt('Ada\n\r\x00"Lovelace" [UK]')).toBe('Ada Lovelace UK')
    expect(sanitizeUserContextNameForPrompt('"" [] \t\n')).toBe('')
    expect(sanitizeUserContextNameForPrompt(undefined)).toBe('')
    expect(sanitizeUserContextNameForPrompt("O'Connor")).toBe("O'Connor")
    expect(sanitizeUserContextNameForPrompt('A'.repeat(140)).length).toBe(100)

    // Both origin === undefined and origin === { kind: 'user' } receive user attribution.
    expect(formatOriginPrompt('Hello', undefined, undefined, 5, { userName: 'Dan Young' })).toBe(
      '[Message from user "Dan Young":]\n\nHello',
    )
    expect(formatOriginPrompt('Hello', { kind: 'user' }, undefined, 5, { userName: 'Dan Young' })).toBe(
      '[Message from user "Dan Young":]\n\nHello',
    )
    expect(formatOriginPrompt('Hello', undefined, undefined, 5, { userName: 'Dan "D" [NZ]' })).toBe(
      '[Message from user "Dan D NZ":]\n\nHello',
    )

    // Blank/unset or punctuation-only names fall back cleanly to [Message from the user:].
    expect(formatOriginPrompt('Hello')).toBe('[Message from the user:]\n\nHello')
    expect(formatOriginPrompt('Hello', { kind: 'user' }, undefined, 5, { userName: '   ' })).toBe(
      '[Message from the user:]\n\nHello',
    )
    expect(formatOriginPrompt('Hello', undefined, undefined, 5, { userName: '"" []' })).toBe(
      '[Message from the user:]\n\nHello',
    )

    // Attachment-only empty-text user prompts emit header-only without trailing blank lines.
    expect(formatOriginPrompt('', undefined, undefined, 5, { userName: 'Dan Young' })).toBe(
      '[Message from user "Dan Young":]',
    )
    expect(formatOriginPrompt('   ', { kind: 'user' })).toBe('[Message from the user:]')

    // Quoted user messages include sanitized name when configured, fallback to "the user" when blank, and leave bot quotes unchanged.
    const userQuote: MessageQuote = { messageId: '7', author: 'user', excerpt: 'Earlier note' }
    expect(formatQuotedPrompt('Follow up', userQuote, { userName: 'Dan Young' })).toBe(
      '[Replying to earlier message from user "Dan Young" (id: 7):]\n> Earlier note\n\nFollow up',
    )
    expect(formatQuotedPrompt('Follow up', userQuote, { userName: 'Dan "D" [NZ]' })).toBe(
      '[Replying to earlier message from user "Dan D NZ" (id: 7):]\n> Earlier note\n\nFollow up',
    )
    expect(formatQuotedPrompt('Follow up', userQuote, { userName: '"" []' })).toBe(
      '[Replying to earlier message from the user (id: 7):]\n> Earlier note\n\nFollow up',
    )
    expect(
      formatQuotedPrompt('Cross-bot quote', { ...userQuote, sourceBotId: 'bot-a' }, { recipientBotId: 'bot-b', userName: 'Dan Young' }),
    ).toBe('[Replying to earlier message from user "Dan Young" (sender message #7):]\n> Earlier note\n\nCross-bot quote')

    const botQuote: MessageQuote = { messageId: '8', author: 'bot', excerpt: 'Bot reply' }
    expect(formatQuotedPrompt('Thanks', botQuote, { userName: 'Dan Young' })).toBe(
      '[Replying to earlier message from you (the assistant) (id: 8):]\n> Bot reply\n\nThanks',
    )

    // Non-user origins (bot request, bot direct reply, team message, system, routine) remain byte-identical even when userName is provided.
    const chain = { chainId: 'c1', hops: 1, path: ['bot-a', 'bot-b'] }
    expect(
      formatOriginPrompt('Ping', { kind: 'bot', botId: 'bot-a', botName: 'Lead' }, chain, 5, { messageId: '12', userName: 'Dan Young' }),
    ).toBe(
      formatOriginPrompt('Ping', { kind: 'bot', botId: 'bot-a', botName: 'Lead' }, chain, 5, { messageId: '12' }),
    )
    expect(
      formatOriginPrompt(
        'Done',
        { kind: 'bot', botId: 'bot-a', botName: 'Lead', directKind: 'reply', replyTo: { messageId: '9' } },
        chain,
        5,
        { messageId: '13', userName: 'Dan Young' },
      ),
    ).toBe(
      formatOriginPrompt(
        'Done',
        { kind: 'bot', botId: 'bot-a', botName: 'Lead', directKind: 'reply', replyTo: { messageId: '9' } },
        chain,
        5,
        { messageId: '13' },
      ),
    )
    expect(
      formatOriginPrompt('Alert', { kind: 'system', label: 'Monitor' }, undefined, 5, { userName: 'Dan Young' }),
    ).toBe(formatOriginPrompt('Alert', { kind: 'system', label: 'Monitor' }))
    expect(
      formatOriginPrompt('Routine: Daily\nRun: r1', { kind: 'system', source: 'routine' }, undefined, 5, { userName: 'Dan Young' }),
    ).toBe('Routine: Daily\nRun: r1')
  })

  it('wires live userContext.name across direct, queued, steered, quoted, and attachment-only Pi prompts while keeping transcripts clean and system prompt stable', async () => {
    const dataDir = await makeTempDir('opengit-bot-user-attr-')
    const sampleFile = path.join(dataDir, 'spec.txt')
    await fs.writeFile(sampleFile, 'Small attachment body', 'utf8')

    let releaseHold!: () => void
    const hold = new Promise<void>((r) => {
      releaseHold = r
    })
    let emitActive: ((ev: AgentChatSessionEvent) => void) | null = null
    const settledWaiters: Array<() => void> = []
    const waitSettled = () => new Promise<void>((r) => settledWaiters.push(r))

    const fake = createFakeBackend({
      onPrompt: async (message, emit) => {
        emitActive = emit
        if (message.includes('HOLD_FOR_STEER')) {
          emit({ type: 'text', delta: 'Holding...' })
          await hold
        } else {
          emit({ type: 'text', delta: 'Ack' })
        }
        emit({ type: 'message_end' })
        emit({ type: 'settled', aborted: false })
      },
    })

    const manager = createBotsApi({
      backend: fake.backend,
      dataDir: () => dataDir,
      initialUserContext: { name: 'Dan "D" [NZ]', timezone: 'UTC', aboutMe: '' },
      emitEvent: (ev, payload) => {
        if (ev === 'bots:event' && (payload as AppEvents['bots:event']).event.type === 'settled') {
          for (const done of settledWaiters.splice(0)) done()
        }
      },
    })
    closeables.push(() => manager.shutdown())

    const bot = await manager.api.create({ name: 'Attr Bot', about: '' })

    // 1. Direct user prompt with sanitized configured name; transcript stores raw text only.
    const s1 = waitSettled()
    await manager.api.prompt(bot.id, 'First direct question')
    await s1
    expect(fake.receivedPrompts[0].message).toBe('[Message from user "Dan D NZ":]\n\nFirst direct question')

    // 2. Attachment-only user prompt (empty text, no quote) emits header without trailing blank lines.
    const s2 = waitSettled()
    await manager.api.prompt(bot.id, '', { attachments: [{ path: sampleFile }] })
    await s2
    const attPrompt = fake.receivedPrompts[1].message
    expect(attPrompt).toContain('<attachments-manifest>')
    expect(attPrompt).toContain('<file name="spec.txt">')
    expect(attPrompt.endsWith('\n[Message from user "Dan D NZ":]')).toBe(true)
    expect(attPrompt.endsWith('\n\n')).toBe(false)

    // 3. Live userContext update applies immediately to subsequent quoted, queued, and steered prompts.
    await manager.syncUserContext({ name: 'Dan Young', timezone: 'UTC', aboutMe: '' })
    const s3 = waitSettled()
    await manager.api.prompt(bot.id, 'HOLD_FOR_STEER')
    await vi.waitFor(() => expect(fake.receivedPrompts).toHaveLength(3))
    expect(fake.receivedPrompts[2].message).toBe('[Message from user "Dan Young":]\n\nHOLD_FOR_STEER')

    await manager.api.prompt(bot.id, 'Queued follow-up')
    await manager.api.prompt(bot.id, 'Steered quoted follow-up', {
      quote: { messageId: '1', author: 'user', excerpt: 'First direct question' },
    })
    const queuedItems = (await manager.api.open(bot.id)).transcript.queued!
    expect(queuedItems.map((q) => q.text)).toEqual(['Queued follow-up', 'Steered quoted follow-up'])

    await manager.api.steerQueued(bot.id, queuedItems[1].id)
    expect(fake.steerCalls).toHaveLength(1)
    expect(fake.steerCalls[0].message).toBe(
      '[Message from user "Dan Young":]\n\n[Replying to earlier message from user "Dan Young" (id: 1):]\n> First direct question\n\nSteered quoted follow-up',
    )
    emitActive!({ type: 'steer_delivered' })

    // Clearing userContext.name before queued item drains switches subsequent dispatch to [Message from the user:].
    await manager.syncUserContext({ name: '', timezone: 'UTC', aboutMe: '' })
    releaseHold()
    await s3
    expect(fake.receivedPrompts[3].message).toBe('[Message from the user:]\n\nQueued follow-up')

    // Persisted SQLite transcript rows NEVER contain the model wrapper.
    const opened = await manager.api.open(bot.id)
    const userTexts = opened.transcript.items.filter((i) => i.kind === 'user').map((i) => i.text)
    expect(userTexts).toEqual([
      'First direct question',
      '',
      'HOLD_FOR_STEER',
      'Steered quoted follow-up',
      'Queued follow-up',
    ])
    for (const text of userTexts) {
      expect(text).not.toContain('[Message from ')
    }
  })
})
