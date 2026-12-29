import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createBotsApi } from '../src/main/bots'
import { BotToolRegistry } from '../src/main/botToolRegistry'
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
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'rw-mem-standin' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
        }))
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const rawReply = await onRequest({ messages, lastUser })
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
            id: 'chatcmpl-rw-mem',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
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

describe('Remote Web tagged memory documents & wikilinks E2E (issue #208)', () => {
  test(
    'supports Memories filter, Memory/Tag CRUD, tag filtering, wikilink navigation, unresolved links, rename rewriting, and live SSE sync',
    { timeout: 90_000 },
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-mem-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      let toolStep = 0
      const ai = await startStandinAiServer((req) => {
        if (req.lastUser.includes('Save incident memory')) {
          if (toolStep === 0) {
            toolStep = 1
            return {
              type: 'tool_call',
              id: 'call-rw-tag-1',
              name: 'manage_memory_tags',
              args: { action: 'create', tag: 'Incidents' },
            }
          }
          if (toolStep === 1) {
            toolStep = 2
            return {
              type: 'tool_call',
              id: 'call-rw-mem-1',
              name: 'save_memory',
              args: {
                name: 'Incident Playbook',
                summary: 'On-call escalation steps',
                content: 'Consult [[Runbook Index|index]] and [[Ghost Doc]].',
                tags: ['Incidents'],
              },
            }
          }
          return 'Saved Incident Playbook.'
        }
        return 'OK'
      })
      cleanups.push(() => ai.close())

      const eventBus = createEventBus()
      const backend = createPiBackend({
        agentDir: () => path.join(dataDir, 'agent-runtime'),
        initialSettings: {
          providers: [
            {
              id: 'rw-mem-standin',
              kind: 'custom',
              name: 'RW Mem Stand-in',
              api: 'openai-completions',
              baseUrl: ai.url,
              apiKey: 'test-key',
              enabled: true,
              models: [{ id: 'rw-mem-standin', name: 'RW Mem Stand-in', images: false, reasoning: false }],
            },
          ],
          defaultModel: { provider: 'rw-mem-standin', id: 'rw-mem-standin' },
          chatModel: { provider: 'rw-mem-standin', id: 'rw-mem-standin' },
          chatDisabledModels: [],
        },
      })
      const botsMgr = createBotsApi({
        backend,
        dataDir: () => dataDir,
        toolCatalog: new BotToolRegistry(),
        eventBus,
      })
      cleanups.push(() => botsMgr.shutdown())

      const bot = await botsMgr.api.create({
        name: 'RW Memory Bot',
        about: 'Maintains incident notes.',
        model: { provider: 'rw-mem-standin', id: 'rw-mem-standin' },
      })
      const agentsMdPath = path.join(dataDir, 'bots', bot.id, 'AGENTS.md')
      const initialAgentsMd = await fs.readFile(agentsMdPath, 'utf8')

      const rw = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsMgr.api,
        eventBus,
        webDistDir,
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
        getTheme: () => 'dark',
        getProfileName: () => 'Remote Memory Test',
      })
      cleanups.push(() => rw.close())
      const { apiKey } = await rw.api.generateApiKey()
      const status = await rw.start()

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

      await page.goto(status.url!, { waitUntil: 'networkidle' })
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await page.getByTestId('remote-app-shell').waitFor({ timeout: 15_000 })

      await page.locator('[data-testid="bot-row"]', { hasText: 'RW Memory Bot' }).locator('.rw-bot-row__btn').click()
      await page.getByTestId('bot-chat-title').filter({ hasText: 'RW Memory Bot' }).waitFor({ timeout: 10_000 })

      // Open Knowledge panel -> Memories tab, then trigger AI tool call and verify live SSE sync!
      await page.getByTestId('bot-knowledge-toggle').click()
      await page.getByTestId('bot-knowledge-view').waitFor()
      await page.getByTestId('bot-knowledge-filter-memory').click()

      await botsMgr.api.prompt(bot.id, 'Save incident memory')

      const playbookRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'Incident Playbook' })
      await playbookRow.waitFor({ timeout: 20_000 })
      expect(await playbookRow.getAttribute('data-knowledge-kind')).toBe('memory')
      await page.getByTestId('bot-memory-tag-filter').filter({ hasText: '#Incidents' }).waitFor()

      // Create "Runbook Index" via Remote Web Memory editor with inline tag "#Core".
      await page.getByTestId('bot-knowledge-new-memory').click()
      await page.getByTestId('bot-memory-editor').waitFor()
      await page.getByTestId('bot-memory-title').fill('Runbook Index')
      await page.getByTestId('bot-memory-summary').fill('Master index')
      await page.getByTestId('bot-memory-editor-new-tag-input').fill('#Core')
      await page.getByTestId('bot-memory-editor-new-tag-btn').click()
      await page.getByTestId('bot-memory-content').fill('Primary: [[Incident Playbook]].\n\nCode `[[Incident Playbook]]` stays literal.')
      await page.getByTestId('bot-memory-save').click()

      await page.getByTestId('bot-memory-detail').waitFor()
      expect(await page.getByTestId('bot-memory-detail-title').textContent()).toBe('Runbook Index')

      // Click internal wikilink [[Incident Playbook]] -> navigates to Incident Playbook!
      const linkToPlaybook = page
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="resolved"]')
      expect(await linkToPlaybook.count()).toBe(1)
      await linkToPlaybook.click()

      await expect.poll(async () => await page.getByTestId('bot-memory-detail-title').textContent()).toBe('Incident Playbook')
      const resolvedIndexLink = page
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="resolved"]')
      const unresolvedGhostLink = page
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="unresolved"]')
      expect(await resolvedIndexLink.textContent()).toBe('index')
      expect(await unresolvedGhostLink.textContent()).toBe('Ghost Doc')
      expect(await unresolvedGhostLink.evaluate((el) => el.tagName.toLowerCase())).toBe('span')

      // Tag management: open tag manager, rename #Core -> #Platform, filter by #Platform!
      await page.getByTestId('bot-memory-detail-back').click()
      await page.getByTestId('bot-memory-manage-tags-toggle').click()
      await page.getByTestId('bot-memory-tags-manager').waitFor()
      const coreTagRow = page.getByTestId('bot-memory-tag-row').filter({ hasText: '#Core' })
      await coreTagRow.getByTestId('bot-memory-tag-rename-btn').click()
      await page.getByTestId('bot-memory-tag-rename-input').fill('Platform')
      await page.getByTestId('bot-memory-tag-rename-save').click()
      await page.getByTestId('bot-memory-tag-filter').filter({ hasText: '#Platform' }).waitFor()

      await page.getByTestId('bot-memory-tag-filter').filter({ hasText: '#Platform' }).click()
      await expect.poll(async () => await page.getByTestId('bot-knowledge-item').count()).toBe(1)
      expect(await page.getByTestId('bot-knowledge-item').textContent()).toContain('Runbook Index')

      // AGENTS.md untouched, zero page errors or CSP violations.
      expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(initialAgentsMd)
      expect(pageErrors).toEqual([])
      expect(cspViolations).toEqual([])
    },
  )
})
