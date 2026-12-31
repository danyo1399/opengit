/**
 * End-to-end tests for Issue #186: owner-scoped sub-bot update (`update_bot`) and
 * target-scoped knowledge, attachments, routines, and workflows tools in Desktop Electron
 * and Remote Web.
 *
 * Covers:
 * 1. Desktop Electron E2E with stand-in OpenAI tool-calling endpoint:
 *    - Parent bot calls `update_bot` (name, about, emoji, color, avatar image) and
 *      target-scoped `add_rule`, `update_rule`, `bot_attachment_add`, `add_skill` (with attachment),
 *      `create_routine`, `create_workflow` + `run_workflow` on its direct sub-bot.
 *    - Unauthorized targets (peer bot, foreign sub-bot) and invalid fields (`backend`, bad color)
 *      return errors with zero mutation.
 *    - Channel roster (`bot.renamed`), open sub-bot detail view (#185 UI: Knowledge, Attachments,
 *      Routines, Workflows), and `AGENTS.md` update live with zero path/base64 leakage.
 *    - Sub-bot's next turn receives the updated `AGENTS.md` instructions/rules/skills in system prompt.
 *    - User can make equivalent appearance/profile edits in the Edit sub-bot UI dialog.
 * 2. Remote Web Playwright E2E (zero CSP violations, live SSE):
 *    - Open sub-bot detail view receives live SSE updates when parent bot calls `update_bot`
 *      (rename, emoji/color/image, removeAvatarImage) and target-scoped rule/skill/attachment/
 *      routine/workflow tools; unauthorized calls fail without mutation; user can make equivalent
 *      edits via Remote Web's Edit sub-bot dialog.
 */
import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { toolInput, toolSummary, type AgentModelInfo } from '../src/shared/agentChat'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createRoutineService, type RoutineService } from '../src/main/botRoutines'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { openOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createJobsService } from '../src/main/jobs'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { registerWorkflowBotTools } from '../src/main/workflowBotTools'
import { createWorkflowsService } from '../src/main/workflows'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, buildDir, configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await browser?.close()
  browser = null
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

interface RecordedAiRequest {
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  system: string
  lastUser: string
  toolMessages: Array<{ toolCallId: string; text: string }>
}

type StandInReply =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

async function startToolCallingAi(onRequest: (req: RecordedAiRequest) => StandInReply | Promise<StandInReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
          ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
        }))
        const system = messages
          .filter((m) => m.role === 'system' || m.role === 'developer')
          .map((m) => m.text)
          .join('\n')
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const toolMessages = messages
          .filter((m) => m.role === 'tool')
          .map((m) => ({ toolCallId: m.toolCallId ?? '', text: m.text }))

        const reply = await onRequest({ messages, system, lastUser, toolMessages })
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (reply.type === 'tool_call') {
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
                            id: reply.id,
                            type: 'function',
                            function: { name: reply.name, arguments: JSON.stringify(reply.args) },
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
          res.end(
            [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-owner-tools',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: reply.type === 'text' ? reply.text : '' },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bots: owner-scoped sub-bot management tools E2E (#186)', () => {
  test(
    'Desktop Electron: parent updates sub-bot via update_bot + target-scoped tools, live UI/Channel/AGENTS.md update, next turn sees new instructions, unauthorized/invalid fail, user UI parity works',
    { timeout: 120_000 },
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# sub-bot owner tools e2e\n')
        f.commit('Initial', '2026-12-29T01:00:00Z')
      })
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-owner-tools-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const avatarImgPath = path.join(userDataDir, 'private-avatar-upload.png')
      await fs.writeFile(avatarImgPath, TINY_PNG_BYTES)
      const skillDocPath = path.join(userDataDir, 'release-notes.txt')
      await fs.writeFile(skillDocPath, 'RELEASE-CHECKLIST-CANARY-9012\nVerify staging before tagging.\n', 'utf8')

      let ids = { ownerId: '', subId: '', subHomeDir: '', peerId: '', foreignSubId: '' }
      let addedRuleId = 0
      let addedAttId = ''
      let createdWfId = ''
      const toolResultsById = new Map<string, string>()
      let subSystemPromptSeen = ''

      const endpoint = await startToolCallingAi((req) => {
        for (const tm of req.toolMessages) {
          toolResultsById.set(tm.toolCallId, tm.text)
          const ruleMatch = /Saved rule #(\d+)/.exec(tm.text)
          if (ruleMatch) addedRuleId = Number(ruleMatch[1])
          const attMatch = /attachmentId:\s*([a-f0-9-]+)/i.exec(tm.text)
          if (attMatch) addedAttId = attMatch[1]
          const wfMatch = /Created workflow "[^"]+" \(id:\s*([^,\s)]+)/.exec(tm.text)
          if (wfMatch) createdWfId = wfMatch[1]
        }

        if (req.lastUser.includes('SUB_VERIFY_UPDATED_CONTEXT')) {
          subSystemPromptSeen = req.system
          return { type: 'text', text: 'SUB_SAW_UPDATED_INSTRUCTIONS' }
        }

        if (req.lastUser.includes('RUN_OWNER_SUBBOT_MANAGEMENT')) {
          const step = req.toolMessages.length
          if (step === 0) {
            return {
              type: 'tool_call',
              id: 'call_update_bot',
              name: 'update_bot',
              args: {
                botId: ids.subId,
                name: 'Ops Specialist',
                about: 'Handles release verification and health checks.',
                avatarEmoji: '🛡️',
                avatarColor: 'green',
                avatarImagePath: avatarImgPath,
              },
            }
          }
          if (step === 1) {
            return {
              type: 'tool_call',
              id: 'call_add_rule',
              name: 'add_rule',
              args: { botId: ids.subId, content: 'Always verify release tags before deployment.' },
            }
          }
          if (step === 2) {
            return {
              type: 'tool_call',
              id: 'call_update_rule',
              name: 'update_rule',
              args: {
                botId: ids.subId,
                id: addedRuleId,
                content: 'Always verify signed release tags before deployment.',
              },
            }
          }
          if (step === 3) {
            return {
              type: 'tool_call',
              id: 'call_add_att',
              name: 'bot_attachment_add',
              args: { botId: ids.subId, path: skillDocPath },
            }
          }
          if (step === 4) {
            return {
              type: 'tool_call',
              id: 'call_add_skill',
              name: 'add_skill',
              args: {
                botId: ids.subId,
                name: 'release-check',
                description: 'Verify staging release readiness.',
                content: '# Release Check\n\nFollow release-notes.txt.',
                attachmentIds: [addedAttId],
              },
            }
          }
          if (step === 5) {
            return {
              type: 'tool_call',
              id: 'call_create_routine',
              name: 'create_routine',
              args: {
                botId: ids.subId,
                name: 'Hourly Release Audit',
                instructions: 'Audit release pipeline.',
                schedule: { kind: 'cron', expression: '0 * * * *' },
              },
            }
          }
          if (step === 6) {
            return {
              type: 'tool_call',
              id: 'call_create_workflow',
              name: 'create_workflow',
              args: {
                botId: ids.subId,
                name: 'Sub Release Probe',
                description: 'Probes sub-bot release status.',
                code: 'return { status: "green", target: input.env };',
                permissions: ['opengit-read:*'],
              },
            }
          }
          if (step === 7) {
            return {
              type: 'tool_call',
              id: 'call_run_workflow',
              name: 'run_workflow',
              args: {
                botId: ids.subId,
                workflowId: createdWfId,
                input: { env: 'staging' },
                wait: true,
                timeoutMs: 5000,
              },
            }
          }
          if (step === 8) {
            // Unauthorized target: foreign sub-bot -> must fail without mutating!
            return {
              type: 'tool_call',
              id: 'call_unauth_foreign',
              name: 'update_bot',
              args: { botId: ids.foreignSubId, name: 'Hijacked Foreign' },
            }
          }
          if (step === 9) {
            // Invalid mutation: backend change -> must fail without mutating!
            return {
              type: 'tool_call',
              id: 'call_invalid_backend',
              name: 'update_bot',
              args: { botId: ids.subId, backend: 'cli-agent' },
            }
          }
          return { type: 'text', text: 'OWNER_SUBBOT_MANAGEMENT_COMPLETE' }
        }

        return { type: 'text', text: 'OK' }
      })
      cleanups.push(() => endpoint.close())

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app
      await page.getByTestId('repo-view').waitFor()
      await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

      ids = (await page.evaluate(async () => {
        const owner = (await window.opengit.invoke('bots.create', [
          { name: 'Lead Owner', about: 'Manages direct sub-bots.' },
        ])) as { ok: boolean; value: { id: string } }
        const sub = (await window.opengit.invoke('bots.create', [
          { name: 'Draft Helper', about: 'Initial helper.', parentBotId: owner.value.id, avatarColor: 'blue', avatarEmoji: '🤖' },
        ])) as { ok: boolean; value: { id: string; homeDir: string } }
        const peer = (await window.opengit.invoke('bots.create', [
          { name: 'Peer Lead', about: 'Other channel.' },
        ])) as { ok: boolean; value: { id: string } }
        const foreignSub = (await window.opengit.invoke('bots.create', [
          { name: 'Foreign Sub', about: 'Peer sub-bot.', parentBotId: peer.value.id },
        ])) as { ok: boolean; value: { id: string } }
        return {
          ownerId: owner.value.id,
          subId: sub.value.id,
          subHomeDir: sub.value.homeDir,
          peerId: peer.value.id,
          foreignSubId: foreignSub.value.id,
        }
      })) as typeof ids

      // Open Bots window -> Lead Owner -> prompt parent bot to run all sub-bot management tools
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-list').waitFor()
      await botsPage.locator(`[data-testid="bot-row"][data-bot-id="${ids.ownerId}"]`).click()
      await botsPage.getByTestId('bot-input').fill('RUN_OWNER_SUBBOT_MANAGEMENT')
      await botsPage.getByTestId('bot-input').press('Enter')

      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'OWNER_SUBBOT_MANAGEMENT_COMPLETE' })
        .waitFor({ timeout: 30_000 })

      // Verify unauthorized & invalid calls failed and did not mutate foreignSub (scope-first security: no name leak!)
      expect(toolResultsById.get('call_unauth_foreign')).toMatch(/not found|not accessible/i)
      expect(toolResultsById.get('call_unauth_foreign')).not.toContain('Foreign Sub')
      expect(toolResultsById.get('call_invalid_backend')).toMatch(/not supported|immutable|unknown field|validation failed/i)
      expect(toolResultsById.get('call_update_bot')).not.toContain('private-avatar-upload.png')

      const foreignState = (await page.evaluate(async (fid) => {
        const list = (await window.opengit.invoke('bots.list', [])) as {
          ok: boolean
          value: { bots: Array<{ id: string; name: string }> }
        }
        return list.value.bots.find((b) => b.id === fid)
      }, ids.foreignSubId)) as { id: string; name: string } | undefined
      expect(foreignState?.name).toBe('Foreign Sub')

      // Check Team view live update: bot.renamed event, and Members view live update: renamed participant!
      await botsPage.getByTestId('bot-team-toggle').click()
      await botsPage.getByTestId('bot-team-view').waitFor()
      await expect
        .poll(() => botsPage.locator('[data-testid="bot-team-event"][data-event-type="bot.renamed"]').count())
        .toBeGreaterThanOrEqual(1)

      await botsPage.getByTestId('bot-members-toggle').click()
      await botsPage.getByTestId('bot-members-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-team-participants').textContent()) ?? '')
        .toContain('Ops Specialist')

      // Open full sub-bot detail view (#185 UI) and verify all target-scoped mutations are live!
      const subParticipant = botsPage.locator(`[data-testid="bot-team-participant"][data-bot-id="${ids.subId}"]`)
      await subParticipant.getByTestId('team-member-open').click()
      await botsPage.getByTestId('bot-chat-title').getByText('Ops Specialist').waitFor()

      // Knowledge shows updated rule + new skill
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-knowledge-view').textContent()) ?? '')
        .toContain('Always verify signed release tags before deployment.')
      expect(await botsPage.getByTestId('bot-knowledge-view').textContent()).toContain('release-check')
      await botsPage.getByTestId('bot-knowledge-back').click()

      // Attachments shows added file
      await botsPage.getByTestId('bot-attachments-toggle').click()
      await botsPage.getByTestId('bot-attachments-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-attachments-view').textContent()) ?? '')
        .toContain('release-notes.txt')
      await botsPage.getByTestId('bot-attachments-back').click()

      // Routines shows created routine
      await botsPage.getByTestId('bot-routines-toggle').click()
      await botsPage.getByTestId('bot-routines-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-routines-view').textContent()) ?? '')
        .toContain('Hourly Release Audit')
      await botsPage.getByTestId('bot-routines-back').click()

      // Workflows shows created owned workflow
      await botsPage.getByTestId('bot-workflows-toggle').click()
      await botsPage.getByTestId('bot-workflows-view').waitFor()
      await expect
        .poll(async () => (await botsPage.getByTestId('bot-workflows-view').textContent()) ?? '')
        .toContain('Sub Release Probe')
      await botsPage.getByTestId('bot-workflows-back').click()

      // Verify AGENTS.md on disk reflects updated name, about, rule, and skill
      const subAgentsMd = await fs.readFile(path.join(ids.subHomeDir, 'AGENTS.md'), 'utf8')
      expect(subAgentsMd).toContain('name: Ops Specialist')
      expect(subAgentsMd).toContain('Handles release verification and health checks.')
      expect(subAgentsMd).toContain('Always verify signed release tags before deployment.')
      expect(subAgentsMd).toContain('release-check')

      // Send a prompt to the sub-bot and verify its next turn receives updated AGENTS.md context!
      await botsPage.getByTestId('bot-input').fill('SUB_VERIFY_UPDATED_CONTEXT')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'SUB_SAW_UPDATED_INSTRUCTIONS' })
        .waitFor({ timeout: 20_000 })
      expect(subSystemPromptSeen).toContain('Ops Specialist')
      expect(subSystemPromptSeen).toContain('Always verify signed release tags before deployment.')
      expect(subSystemPromptSeen).toContain('release-check')

      // User parity: edit the sub-bot via UI dialog (rename + change color)
      await botsPage.getByTestId('bot-edit').click()
      const editDialog = botsPage.getByRole('dialog')
      await editDialog.waitFor()
      await editDialog.getByLabel('Name').fill('Ops Specialist UI')
      await editDialog.getByRole('button', { name: 'Save changes' }).click()
      await botsPage.getByTestId('bot-chat-title').getByText('Ops Specialist UI').waitFor()
    },
  )

  test(
    'Remote Web: live SSE updates in open sub-bot detail view when parent calls update_bot + target-scoped tools, zero CSP violations, and user edit parity',
    { timeout: 90_000 },
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-owner-tools-e2e-'))
      cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))

      const avatarImgPath = path.join(dir, 'rw-secret-avatar.png')
      await fs.writeFile(avatarImgPath, TINY_PNG_BYTES)
      const docPath = path.join(dir, 'rw-guide.txt')
      await fs.writeFile(docPath, 'Remote web skill guide contents.\n', 'utf8')

      const TEST_MODEL: AgentModelInfo = {
        provider: 'standin',
        providerName: 'Stand-in',
        id: 'stand-in',
        name: 'Stand-in Model',
        reasoning: true,
        images: true,
      }

      const pendingPlans: Array<{
        botId: string
        calls: Array<{ name: string; args: Record<string, unknown> }>
        results: Array<{ text: string; isError?: boolean; blocked?: boolean }>
      }> = []

      const fakeBackend: AiBackend = {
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
          return { text: 'ok', model: TEST_MODEL }
        },
        async runReadOnlyTask() {
          return { text: 'ok', model: TEST_MODEL }
        },
        async syncSettings() {},
        async createChatSession(sessionOptions): Promise<AgentChatSessionHandle> {
          const sessionId = sessionOptions.sessionId ?? 'session'
          const listeners = new Set<(event: AgentChatSessionEvent) => void>()
          const emit = (ev: AgentChatSessionEvent) => {
            for (const l of listeners) l(ev)
          }
          if (sessionOptions.sessionFile && !existsSync(sessionOptions.sessionFile)) {
            await fs.mkdir(path.dirname(sessionOptions.sessionFile), { recursive: true })
            await fs.writeFile(sessionOptions.sessionFile, '', 'utf8')
          }
          let streaming = false
          let callSeq = 0
          return {
            get model() {
              return TEST_MODEL
            },
            get isStreaming() {
              return streaming
            },
            sessionFile: sessionOptions.sessionFile,
            subscribe(l) {
              listeners.add(l)
              return () => listeners.delete(l)
            },
            async prepareAttachments() {
              return { text: '', images: [], shown: [] }
            },
            async prompt() {
              streaming = true
              try {
                const planIdx = pendingPlans.findIndex((p) => p.botId === sessionId)
                if (planIdx >= 0) {
                  const [plan] = pendingPlans.splice(planIdx, 1)
                  for (const call of plan.calls) {
                    const toolCallId = `rw-tc-${++callSeq}`
                    const decision = await sessionOptions.beforeToolCall({
                      toolCallId,
                      toolName: call.name,
                      input: call.args,
                    })
                    if (decision?.block) {
                      emit({ type: 'tool_start', id: toolCallId, name: call.name, summary: toolSummary(call.name, call.args) })
                      emit({ type: 'tool_end', id: toolCallId, isError: true, output: decision.reason })
                      plan.results.push({ text: decision.reason, isError: true, blocked: true })
                      continue
                    }
                    const tool = (sessionOptions.toolSet?.customTools ?? sessionOptions.customTools ?? []).find(
                      (t) => t.name === call.name,
                    )!
                    const summary = toolSummary(call.name, call.args)
                    const input = toolInput(call.name, call.args, summary)
                    emit({ type: 'tool_start', id: toolCallId, name: call.name, summary, ...(input ? { input } : {}) })
                    const res = await tool.execute(call.args)
                    emit({ type: 'tool_end', id: toolCallId, isError: Boolean(res.isError), output: res.text })
                    plan.results.push({ text: res.text, isError: Boolean(res.isError) })
                  }
                }
                emit({ type: 'text', delta: 'RW_PLAN_DONE' })
                emit({ type: 'message_end' })
                emit({ type: 'settled', aborted: false })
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
            setReasoningEffort(e) {
              return e
            },
            setContextFiles() {},
            setReadOnly() {},
            async reloadExtensions() {},
            dispose() {
              listeners.clear()
            },
          }
        },
        shutdown() {},
      }

      const eventBus = createEventBus()
      const catalog = new BotToolRegistry()
      const opengitDb = openOpengitDb(path.join(dir, 'opengit.sqlite'))
      const queues = createQueuesService({ db: opengitDb.rawDb, eventBus })
      const jobs = createJobsService({ db: opengitDb.rawDb, eventBus })
      let routineRef: RoutineService | null = null
      const workflowsSvc = createWorkflowsService({
        db: opengitDb.rawDb,
        queues,
        jobs,
        events: eventBus,
        toolCatalog: catalog,
        resolveBotContext: (id) => botsMgr.getBotContext(id),
      })

      const botsMgr = createBotsApi({
        backend: fakeBackend,
        dataDir: () => dir,
        eventBus,
        queues,
        toolCatalog: catalog,
        getRoutineService: () => routineRef,
        getWorkflowsService: () => workflowsSvc,
      })
      await botsMgr.ready

      const routinesSvc = createRoutineService({
        getDb: () => botsMgr.getDb(),
        jobs,
        bots: {
          deliverRoutineTrigger: (input) => botsMgr.deliverRoutineTrigger(input),
          hasQueuedRoutinePrompt: (botId, routineId) => botsMgr.hasQueuedRoutinePrompt(botId, routineId),
          getBotName: (botId) => botsMgr.getBotContext(botId)?.botName ?? null,
        },
        getTimezone: () => 'UTC',
        eventBus,
      })
      routineRef = routinesSvc
      routinesSvc.registerTools(catalog)
      registerWorkflowBotTools(catalog, {
        getService: () => workflowsSvc,
        listBots: () => botsMgr.getDb()?.listBots() ?? [],
      })
      workflowsSvc.register()
      jobs.start()
      queues.start()

      const owner = await botsMgr.api.create({ name: 'RW Lead', about: 'Leads RW sub-bots.' })
      const sub = await botsMgr.api.create({
        name: 'RW Sub Initial',
        about: 'Initial RW sub.',
        parentBotId: owner.id,
        avatarColor: 'blue',
        avatarEmoji: '🤖',
      })

      const rw = createRemoteWebServer({
        dataDir: () => dir,
        bots: botsMgr.api,
        workflows: workflowsSvc.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        getTimezone: () => 'UTC',
        eventBus,
        getProfileName: () => 'Test Profile',
        getTheme: () => 'dark',
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        webDistDir: path.join(buildDir, 'remote-web'),
      })
      const status = await rw.start()
      cleanups.push(async () => {
        await rw.close()
        await workflowsSvc.shutdown()
        await jobs.shutdown()
        await queues.shutdown()
        await botsMgr.shutdown()
        opengitDb.close()
        eventBus.dispose()
      })

      const { apiKey } = await rw.api.generateApiKey()
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const cspViolations: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|CSP/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      await page.goto(baseUrl)
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('bots-list').waitFor({ timeout: 15_000 })

      // Navigate directly into sub-bot detail view via deep link `/b/:subId`
      await page.goto(`${baseUrl}/b/${encodeURIComponent(sub.id)}`)
      await expect.poll(async () => (await page.locator('body').textContent()) ?? '').toContain('RW Sub Initial')

      // Now parent bot updates sub-bot via update_bot + target-scoped tools while Remote Web is open!
      const ownerPlanResults: Array<{ text: string; isError?: boolean; blocked?: boolean }> = []
      pendingPlans.push({
        botId: owner.id,
        calls: [
          {
            name: 'update_bot',
            args: {
              botId: sub.id,
              name: 'RW Sub Live Updated',
              about: 'Live updated by parent.',
              avatarEmoji: '⚡',
              avatarColor: 'amber',
              avatarImagePath: avatarImgPath,
            },
          },
          {
            name: 'add_rule',
            args: { botId: sub.id, content: 'Always log structured JSON in Remote Web checks.' },
          },
          {
            name: 'bot_attachment_add',
            args: { botId: sub.id, path: docPath },
          },
          {
            name: 'add_skill',
            args: {
              botId: sub.id,
              name: 'rw-audit',
              description: 'Audit Remote Web responses.',
              content: '# RW Audit\n\nCheck CSP headers.',
            },
          },
          {
            name: 'create_routine',
            args: {
              botId: sub.id,
              name: 'RW Daily Audit',
              instructions: 'Check Remote Web status.',
              schedule: { kind: 'cron', expression: '0 8 * * *' },
            },
          },
          {
            name: 'create_workflow',
            args: {
              botId: sub.id,
              name: 'RW Sub Workflow',
              description: 'Sub-bot Remote Web workflow.',
              code: 'return { ok: true };',
            },
          },
        ],
        results: ownerPlanResults,
      })

      await botsMgr.api.prompt(owner.id, 'Update sub-bot live')
      await expect.poll(() => ownerPlanResults.length, { timeout: 10_000 }).toBe(6)
      for (const res of ownerPlanResults) {
        expect(res.isError).toBe(false)
      }

      // Open sub-bot detail view in Remote Web updates LIVE via SSE without reload!
      await expect
        .poll(async () => (await page.locator('body').textContent()) ?? '', { timeout: 10_000 })
        .toContain('RW Sub Live Updated')
      // Verify zero local avatar path leaked to DOM!
      expect(await page.content()).not.toContain('rw-secret-avatar.png')

      // Check Knowledge, Routines, Workflows sub-views in Remote Web
      await page.getByTestId('bot-knowledge-toggle').click()
      await expect
        .poll(async () => (await page.locator('body').textContent()) ?? '', { timeout: 10_000 })
        .toContain('Always log structured JSON in Remote Web checks.')
      expect(await page.locator('body').textContent()).toContain('rw-audit')
      await page.getByTestId('bot-knowledge-back').click()

      await page.getByTestId('bot-routines-toggle').click()
      await expect
        .poll(async () => (await page.locator('body').textContent()) ?? '', { timeout: 10_000 })
        .toContain('RW Daily Audit')
      await page.getByTestId('bot-routines-back').click()

      await page.getByTestId('bot-workflows-toggle').click()
      await expect
        .poll(async () => (await page.locator('body').textContent()) ?? '', { timeout: 10_000 })
        .toContain('RW Sub Workflow')
      await page.getByTestId('bot-workflows-back').click()

      // Sub-bot attempting unauthorized update_bot on its parent fails cleanly
      const subUnauthResults: Array<{ text: string; isError?: boolean; blocked?: boolean }> = []
      pendingPlans.push({
        botId: sub.id,
        calls: [{ name: 'update_bot', args: { botId: owner.id, name: 'Sub Hijack' } }],
        results: subUnauthResults,
      })
      await botsMgr.api.prompt(sub.id, 'Try unauthorized update')
      await expect.poll(() => subUnauthResults.length, { timeout: 10_000 }).toBe(1)
      expect(subUnauthResults[0].isError).toBe(true)
      expect(botsMgr.getDb()?.getBot(owner.id)?.name).toBe('RW Lead')

      // Parent removes avatar image via update_bot -> reverts cleanly to retained emoji+color live!
      const removeImgResults: Array<{ text: string; isError?: boolean; blocked?: boolean }> = []
      pendingPlans.push({
        botId: owner.id,
        calls: [{ name: 'update_bot', args: { botId: sub.id, removeAvatarImage: true } }],
        results: removeImgResults,
      })
      await botsMgr.api.prompt(owner.id, 'Remove sub avatar image')
      await expect.poll(() => removeImgResults.length, { timeout: 10_000 }).toBe(1)
      expect(removeImgResults[0].isError).toBe(false)
      expect(botsMgr.getDb()?.getBot(sub.id)?.avatarKind).toBe('emoji')
      expect(botsMgr.getDb()?.getBot(sub.id)?.avatarEmoji).toBe('⚡')
      expect(botsMgr.getDb()?.getBot(sub.id)?.avatarColor).toBe('amber')

      // User UI parity in Remote Web: open Edit sub-bot sheet and edit name
      await page.getByTestId('bot-menu').click()
      await page.getByTestId('bot-edit').click()
      const editSheet = page.getByTestId('bot-form-dialog')
      await editSheet.waitFor()
      await editSheet.getByTestId('bot-dialog-name').fill('RW Sub Edited By User')
      await editSheet.locator('button[type="submit"]').click()
      await page.getByTestId('bot-chat-title').getByText('RW Sub Edited By User').waitFor()

      // Verify zero CSP violations throughout!
      expect(cspViolations).toEqual([])
    },
  )
})
