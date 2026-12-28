import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { openBotsDb } from '../src/main/botsDb'
import { createEventBus } from '../src/main/events'
import { createPiBackend } from '../src/main/piBackend'
import { createRemoteWebServer } from '../src/main/remoteWebServer'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDistDir = path.resolve(__dirname, '../out/remote-web')

const cleanups: Array<() => Promise<void>> = []
let browser: Browser | null = null

afterEach(async () => {
  await browser?.close()
  browser = null
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
})

interface MockAiRequest {
  messages: Array<{ role: string; text: string }>
  lastUser: string
  toolNames: string[]
}

type MockAiReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part as { text?: string })?.text ?? ''))
      .join('')
  }
  return ''
}

async function startStandinAiServer(onRequest: (req: MockAiRequest) => MockAiReply | Promise<MockAiReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'rw-rules-standin' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string } }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
        }))
        const toolNames = (parsed.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const rawReply = await onRequest({ messages, lastUser, toolNames })
        const answer: Exclude<MockAiReply, string> =
          typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply
        if (parsed.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (answer.type === 'tool_call') {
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
                            id: answer.id,
                            type: 'function',
                            function: { name: answer.name, arguments: JSON.stringify(answer.args) },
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
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer.text }, finish_reason: null }] })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl-rw-rules',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' },
                finish_reason: 'stop',
              },
            ],
          }),
        )
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Remote Web update_rule E2E (issue #183)', () => {
  test(
    'runs list_rules -> update_rule against stand-in AI, streams live Knowledge SSE update, refreshes AGENTS.md, persists across restart, and blocks update_rule in read-only mode',
    { timeout: 90_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-update-rule-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      let addStep = 0
      let updateStage = 0
      let updatedRuleId = 0
      let readOnlyToolNames: string[] = []
      let readOnlyStep = 0

      const ai = await startStandinAiServer((req) => {
        if (req.lastUser.includes('Read-only mutation check')) {
          if (readOnlyStep === 0) {
            readOnlyStep = 1
            readOnlyToolNames = req.toolNames
            return {
              type: 'tool_call',
              id: 'call-rw-ro-update',
              name: 'update_rule',
              args: { id: updatedRuleId, content: 'MUST NOT MUTATE IN READ-ONLY' },
            }
          }
          return 'Blocked in read-only mode.'
        }

        if (req.lastUser.includes('Add initial rule')) {
          if (addStep === 0) {
            addStep = 1
            return {
              type: 'tool_call',
              id: 'call-rw-add-1',
              name: 'add_rule',
              args: { content: 'Prefer tabs for indentation' },
            }
          }
          return 'Initial rule saved.'
        }

        if (req.lastUser.includes('Update indentation rule')) {
          const lastMsg = req.messages.at(-1)
          if (updateStage === 0) {
            updateStage = 1
            return {
              type: 'tool_call',
              id: 'call-rw-list-1',
              name: 'list_rules',
              args: { query: 'indentation' },
            }
          }
          if (updateStage === 1 && lastMsg?.role === 'tool') {
            const match = /#(\d+)/.exec(lastMsg.text)
            updatedRuleId = match ? Number(match[1]) : 0
            updateStage = 2
            return {
              type: 'tool_call',
              id: 'call-rw-update-1',
              name: 'update_rule',
              args: { id: updatedRuleId, content: 'Prefer 2-space indentation across TypeScript files' },
            }
          }
          return `Updated rule #${updatedRuleId} in place.`
        }

        return 'OK'
      })
      cleanups.push(() => ai.close())

      const makeBackend = () =>
        createPiBackend({
          agentDir: () => path.join(dataDir, 'agent-runtime'),
          initialSettings: {
            providers: [
              {
                id: 'rw-standin',
                kind: 'custom',
                name: 'Stand-in',
                api: 'openai-completions',
                baseUrl: ai.url,
                apiKey: 'test-key',
                enabled: true,
                models: [{ id: 'rw-rules-standin', name: 'RW Rules Stand-in', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'rw-standin', id: 'rw-rules-standin' },
            chatModel: { provider: 'rw-standin', id: 'rw-rules-standin' },
            chatDisabledModels: [],
          },
        })

      // Instance 1: add_rule -> list_rules -> update_rule via Remote Web UI.
      const eventBus1 = createEventBus()
      const backend1 = makeBackend()
      const catalog1 = new BotToolRegistry()
      const bots1 = createBotsApi({
        backend: backend1,
        dataDir: () => dataDir,
        toolCatalog: catalog1,
        eventBus: eventBus1,
      })

      const bot = await bots1.api.create({
        name: 'RW Rule Bot',
        about: 'Maintains durable project rules.',
        model: { provider: 'rw-standin', id: 'rw-rules-standin' },
      })
      const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'AGENTS.md')

      const server1 = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: bots1.api,
        eventBus: eventBus1,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Rules Test',
      })
      const { apiKey } = await server1.api.generateApiKey()
      const status1 = await server1.start()

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()

      const cspViolations: string[] = []
      const pageErrors: string[] = []
      page.on('pageerror', (err) => pageErrors.push(err.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      await page.goto(status1.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Rule Bot' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Rule Bot' }).waitFor({ timeout: 10_000 })

      // 1. Add initial rule.
      await page.getByTestId('bot-input').fill('Add initial rule')
      await page.getByTestId('bot-input').press('Enter')
      await page.getByTestId('bot-message-assistant').filter({ hasText: 'Initial rule saved.' }).waitFor({ timeout: 15_000 })

      const rulesBefore = await bots1.api.listRules(bot.id)
      expect(rulesBefore).toHaveLength(1)
      const originalRule = rulesBefore[0]
      expect(originalRule.content).toBe('Prefer tabs for indentation')

      // 2. Open Knowledge view in Remote Web, then trigger list_rules -> update_rule and verify live SSE update.
      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()
      await page.getByTestId('bot-knowledge-item').filter({ hasText: 'Prefer tabs for indentation' }).waitFor()

      await bots1.api.prompt(bot.id, 'Update indentation rule')

      // Remote Web Knowledge view updates live via bots:knowledge SSE without reload.
      await page
        .getByTestId('bot-knowledge-item')
        .filter({ hasText: 'Prefer 2-space indentation across TypeScript files' })
        .waitFor({ timeout: 15_000 })
      await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('1')
      expect(await page.getByTestId('bot-knowledge-view').textContent()).not.toContain('Prefer tabs for indentation')

      expect(updatedRuleId).toBe(originalRule.id)
      const rulesAfter = await bots1.api.listRules(bot.id)
      expect(rulesAfter).toHaveLength(1)
      expect(rulesAfter[0].id).toBe(originalRule.id)
      expect(rulesAfter[0].sourceMessageId).toBe(originalRule.sourceMessageId)
      expect(rulesAfter[0].content).toBe('Prefer 2-space indentation across TypeScript files')

      const agentsAfterUpdate = await fs.readFile(agentsMdPath, 'utf8')
      expect(agentsAfterUpdate).toContain('- Prefer 2-space indentation across TypeScript files')
      expect(agentsAfterUpdate).not.toContain('- Prefer tabs for indentation')

      // 3. Read-only Pi session compiled from the shared registry excludes and blocks update_rule with zero DB mutation.
      const roToolSet = catalog1.buildSessionToolSet({
        botId: bot.id,
        botName: 'RW Rule Bot',
        homeDir: path.join(dataDir, 'bots', bot.id),
      })
      expect(roToolSet.readOnlyTools).not.toContain('update_rule')
      const roSession = await backend1.createChatSession({
        cwd: path.join(dataDir, 'bots', bot.id),
        preferredModel: { provider: 'rw-standin', id: 'rw-rules-standin' },
        includeGitTool: false,
        toolSet: roToolSet,
        customTools: roToolSet.customTools,
        readOnly: true,
        beforeToolCall: async () => undefined,
      })
      await new Promise<void>((resolve, reject) => {
        const unsub = roSession.subscribe((ev) => {
          if (ev.type === 'settled') {
            unsub()
            resolve()
          }
        })
        roSession.prompt('Read-only mutation check').catch(reject)
      })
      roSession.dispose()
      expect(readOnlyToolNames).not.toContain('update_rule')
      expect(readOnlyToolNames).toContain('list_rules')
      expect((await bots1.api.listRules(bot.id))[0]?.content).toBe(
        'Prefer 2-space indentation across TypeScript files',
      )

      // 4. Restart Bots + Remote Web against the same dataDir and verify persistence.
      await server1.close()
      bots1.shutdown()
      backend1.shutdown()
      eventBus1.dispose()

      const eventBus2 = createEventBus()
      cleanups.push(async () => eventBus2.dispose())
      const backend2 = makeBackend()
      cleanups.push(async () => backend2.shutdown())
      const bots2 = createBotsApi({
        backend: backend2,
        dataDir: () => dataDir,
        toolCatalog: new BotToolRegistry(),
        eventBus: eventBus2,
      })
      cleanups.push(async () => bots2.shutdown())
      await bots2.ready

      const server2 = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: bots2.api,
        eventBus: eventBus2,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Rules Test',
      })
      const { apiKey: apiKey2 } = await server2.api.generateApiKey()
      const status2 = await server2.start()
      cleanups.push(() => server2.close())

      await page.goto(status2.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey2)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })
      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Rule Bot' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Rule Bot' }).waitFor({ timeout: 10_000 })
      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()
      await page
        .getByTestId('bot-knowledge-item')
        .filter({ hasText: 'Prefer 2-space indentation across TypeScript files' })
        .waitFor({ timeout: 10_000 })
      expect(await page.getByTestId('bot-knowledge-count').textContent()).toBe('1')

      const persistedDb = openBotsDb(path.join(dataDir, 'bots.sqlite'))
      try {
        const persisted = persistedDb.listRules(bot.id)
        expect(persisted).toHaveLength(1)
        expect(persisted[0].id).toBe(originalRule.id)
        expect(persisted[0].sourceMessageId).toBe(originalRule.sourceMessageId)
        expect(persisted[0].content).toBe('Prefer 2-space indentation across TypeScript files')
      } finally {
        persistedDb.close()
      }

      const agentsAfterRestart = await fs.readFile(agentsMdPath, 'utf8')
      expect(agentsAfterRestart).toContain('- Prefer 2-space indentation across TypeScript files')
      expect(agentsAfterRestart).not.toContain('- Prefer tabs for indentation')

      expect(cspViolations).toEqual([])
      expect(pageErrors).toEqual([])
    },
  )
})
