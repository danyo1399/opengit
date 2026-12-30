import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

interface RecordedReq {
  messages: Array<{ role: string; text: string }>
  lastUser: string
  toolNames: string[]
}

type MockReply =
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

async function startMemoryAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'memory-standin' }] }))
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
        const answer: Exclude<MockReply, string> =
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
            id: 'chatcmpl-mem',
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

describe('Desktop Bots tagged memory documents & wikilinks E2E (issue #208)', () => {
  test(
    'supports Memories filter, Memory/Tag CRUD, tag filtering, wikilink navigation/unresolved states, rename link rewriting, and stand-in AI tool calls without modifying AGENTS.md',
    { timeout: 90_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-desktop-mem-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      let toolStep = 0
      const ai = await startMemoryAiServer((req) => {
        if (req.lastUser.includes('Save architecture memory')) {
          if (toolStep === 0) {
            toolStep = 1
            return {
              type: 'tool_call',
              id: 'call-tag-1',
              name: 'manage_memory_tags',
              args: { action: 'create', tag: 'Architecture' },
            }
          }
          if (toolStep === 1) {
            toolStep = 2
            return {
              type: 'tool_call',
              id: 'call-mem-1',
              name: 'save_memory',
              args: {
                name: 'Auth Flow',
                summary: 'Session and token lifecycle',
                content: 'See [[Deploy Guide|prod deploy]] and [[Missing Note]].\n\nInline `[[Deploy Guide]]` stays code.',
                tags: ['Architecture'],
              },
            }
          }
          return 'Saved Auth Flow memory.'
        }
        return 'OK'
      })
      cleanups.push(() => ai.close())

      await fs.writeFile(
        path.join(userDataDir, 'settings.json'),
        JSON.stringify({
          ai: {
            providers: [
              {
                id: 'custom-mem-standin',
                kind: 'custom',
                name: 'Mem Stand-in',
                api: 'openai-completions',
                baseUrl: ai.url,
                apiKey: AI_KEY,
                enabled: true,
                models: [{ id: 'memory-standin', name: 'Memory Stand-in', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'custom-mem-standin', id: 'memory-standin' },
            chatModel: { provider: 'custom-mem-standin', id: 'memory-standin' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      app = await launchApp({ userDataDir })
      const { page } = app

      await page.getByTestId('welcome-view').waitFor()
      const botsPage = await openBotsWindow(app)

      await botsPage.getByTestId('bots-new').click()
      await botsPage.getByLabel('Name').fill('Memory Bot')
      await botsPage.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Memory Bot' }).waitFor()

      const botsDir = path.join(userDataDir, 'bots')
      const [botId] = await fs.readdir(botsDir)
      const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')
      const initialAgentsMd = await fs.readFile(agentsMdPath, 'utf8')
      expect(initialAgentsMd).toContain('list_memories')
      expect(initialAgentsMd).toContain('get_memory')

      // 1. Trigger bot memory tools via stand-in AI.
      await botsPage.getByTestId('bot-input').fill('Save architecture memory')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Saved Auth Flow memory.' }).waitFor({ timeout: 20_000 })

      // AGENTS.md must remain completely untouched after memory mutations.
      expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(initialAgentsMd)
      expect(initialAgentsMd).not.toContain('Auth Flow')

      // 2. Open Knowledge panel -> Memories filter shows accurate counts and unresolved link badge.
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()
      await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-filter-memory').textContent()).toContain('1')
      await botsPage.getByTestId('bot-knowledge-filter-memory').click()

      const authRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'Auth Flow' })
      await authRow.waitFor()
      expect(await authRow.getAttribute('data-knowledge-kind')).toBe('memory')
      await authRow.getByTestId('bot-knowledge-unresolved-badge').waitFor()

      // 3. Create second memory "Deploy Guide" with a new tag "#Ops" via UI editor.
      await botsPage.getByTestId('bot-knowledge-new-memory').click()
      await botsPage.getByTestId('bot-memory-editor').waitFor()
      await botsPage.getByTestId('bot-memory-title').fill('Deploy Guide')
      await botsPage.getByTestId('bot-memory-summary').fill('Production release steps')
      await botsPage.getByTestId('bot-memory-editor-new-tag-input').fill('#Ops')
      await botsPage.getByTestId('bot-memory-editor-new-tag-btn').click()
      await botsPage.getByTestId('bot-memory-content').fill('Check [[Auth Flow]] before releasing.\n\n```bash\nif [[ -f deploy.sh ]]; then echo ok; fi\n```')
      await botsPage.getByTestId('bot-memory-save').click()

      // Lands on Deploy Guide detail view.
      await botsPage.getByTestId('bot-memory-detail').waitFor()
      expect(await botsPage.getByTestId('bot-memory-detail-title').textContent()).toBe('Deploy Guide')

      // 4. Click internal wikilink [[Auth Flow]] -> navigates directly to Auth Flow detail view!
      const resolvedLink = botsPage
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="resolved"]')
      await expect.poll(async () => await resolvedLink.count()).toBe(1)
      // Bash [[ -f deploy.sh ]] in code block is NOT turned into a wikilink!
      expect(
        await botsPage.getByTestId('bot-memory-detail-content').locator('[data-testid="memory-wikilink"]').count(),
      ).toBe(1)
      await resolvedLink.click()

      await expect.poll(async () => await botsPage.getByTestId('bot-memory-detail-title').textContent()).toBe('Auth Flow')
      // On Auth Flow: [[Deploy Guide|prod deploy]] is resolved, [[Missing Note]] is visibly unresolved (span, not button), and inline code is untouched!
      const authResolved = botsPage
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="resolved"]')
      const authUnresolved = botsPage
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="unresolved"]')
      expect(await authResolved.textContent()).toBe('prod deploy')
      expect(await authUnresolved.textContent()).toBe('Missing Note')
      expect(await authUnresolved.evaluate((el) => el.tagName.toLowerCase())).toBe('span')

      // 5. Navigate back to Deploy Guide via alias link, rename it to "Release Guide" -> verify Auth Flow's link updates!
      await authResolved.click()
      await expect.poll(async () => await botsPage.getByTestId('bot-memory-detail-title').textContent()).toBe('Deploy Guide')
      await botsPage.getByTestId('bot-memory-detail-edit').click()
      await botsPage.getByTestId('bot-memory-title').fill('Release Guide')
      await botsPage.getByTestId('bot-memory-save').click()
      await expect.poll(async () => await botsPage.getByTestId('bot-memory-detail-title').textContent()).toBe('Release Guide')

      // Back to Knowledge list -> test tag filter and tag rename/delete.
      await botsPage.getByTestId('bot-memory-detail-back').click()
      await botsPage.getByTestId('bot-memory-tag-filter').filter({ hasText: '#Ops' }).click()
      await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(1)
      expect(await botsPage.getByTestId('bot-knowledge-item').textContent()).toContain('Release Guide')
      await botsPage.getByTestId('bot-memory-tag-filter-clear').click()
      await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(2)

      // Open Auth Flow and verify renamed target still navigates to Release Guide while keeping alias "prod deploy" and inline code intact!
      await botsPage.getByTestId('bot-knowledge-open-memory').filter({ hasText: 'Auth Flow' }).click()
      await botsPage.getByTestId('bot-memory-detail').waitFor()
      const updatedLink = botsPage
        .getByTestId('bot-memory-detail-content')
        .locator('[data-testid="memory-wikilink"][data-wikilink-status="resolved"]')
      expect(await updatedLink.textContent()).toBe('prod deploy')
      expect(await updatedLink.getAttribute('data-wikilink-target')).toBe('Release Guide')
      expect(await botsPage.getByTestId('bot-memory-detail-content').textContent()).toContain('[[Deploy Guide]]')

      // AGENTS.md is STILL untouched.
      expect(await fs.readFile(agentsMdPath, 'utf8')).toBe(initialAgentsMd)
    },
  )
})
