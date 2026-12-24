import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, launchApp, type LaunchedApp } from './harness'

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

async function startRulesAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'rules-standin' }] }))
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
            id: 'chatcmpl-rules',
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

describe('Bots rules panel E2E', () => {
  test('shows empty state, lists rules ordered newest first with Show more/less, removes via tool and UI confirmation', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-rules-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const rulesToAdd = [
      'Rule Alpha: prefer pnpm',
      'Rule Beta: keep diffs concise',
      'Rule Gamma: use TypeScript strict mode',
      'Rule Delta: run unit tests before commit',
      'Rule Epsilon: write plain bullets in rules',
      'Rule Zeta: never touch main directly',
      'Rule Eta: temporary rule to remove via tool',
    ]
    let addedIndex = 0
    let removedViaTool = false
    let listedForRemoval = false

    const ai = await startRulesAiServer((req) => {
      if (req.lastUser.includes('Add all 7 rules')) {
        if (addedIndex < rulesToAdd.length) {
          const content = rulesToAdd[addedIndex++]
          return {
            type: 'tool_call',
            id: `call-add-${addedIndex}`,
            name: 'add_rule',
            args: { content },
          }
        }
        return 'Added all 7 rules.'
      }
      if (req.lastUser.includes('Remove the temporary rule')) {
        const lastMsg = req.messages.at(-1)
        if (!listedForRemoval) {
          listedForRemoval = true
          return {
            type: 'tool_call',
            id: 'call-list-1',
            name: 'list_rules',
            args: { query: 'temporary' },
          }
        }
        if (!removedViaTool && lastMsg?.role === 'tool') {
          const match = /#(\d+)/.exec(lastMsg.text)
          const id = match ? Number(match[1]) : 0
          removedViaTool = true
          return {
            type: 'tool_call',
            id: 'call-remove-1',
            name: 'remove_rule',
            args: { id },
          }
        }
        return 'Removed the temporary rule.'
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
              id: 'custom-standin',
              kind: 'custom',
              name: 'Stand-in',
              api: 'openai-completions',
              baseUrl: ai.url,
              apiKey: AI_KEY,
              enabled: true,
              models: [{ id: 'rules-standin', name: 'Rules Stand-in', images: false, reasoning: false }],
            },
          ],
          defaultModel: { provider: 'custom-standin', id: 'rules-standin' },
          chatModel: { provider: 'custom-standin', id: 'rules-standin' },
          chatDisabledModels: [],
        },
      }),
      'utf8',
    )

    app = await launchApp({ userDataDir })
    const { page } = app

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()

    await page.getByTestId('bots-new').click()
    await page.getByLabel('Name').fill('Rules Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Rules Bot' }).waitFor()

    // Empty state via header toggle.
    await page.getByTestId('bot-rules-toggle').click()
    await page.getByTestId('bot-rules-view').waitFor()
    await page.getByText('No rules saved yet').waitFor()
    expect(await page.getByTestId('bot-rules-view').textContent()).toContain('add_rule')
    expect(await page.getByTestId('bot-rules-count').textContent()).toBe('0 rules')
    await page.getByTestId('bot-rules-back').click()
    await page.getByTestId('bot-rules-view').waitFor({ state: 'detached' })

    // Add 7 rules via add_rule tool.
    await page.getByTestId('bot-input').fill('Add all 7 rules')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Added all 7 rules.' }).waitFor()

    // Remove the 7th rule via list_rules + remove_rule tools (leaving 6).
    await page.getByTestId('bot-input').fill('Remove the temporary rule')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Removed the temporary rule.' }).waitFor()

    // Open Rules panel: 6 rules saved, 5 initially visible, Show more toggle present.
    await page.getByTestId('bot-rules-toggle').click()
    await page.getByTestId('bot-rules-view').waitFor()
    await expect.poll(async () => await page.getByTestId('bot-rules-count').textContent()).toBe('6 rules')
    expect(await page.getByTestId('bot-rule-item').count()).toBe(5)

    // Verify order: most recently updated/used first (Zeta before Alpha; Eta removed).
    const showMoreBtn = page.getByTestId('bot-rules-show-more')
    expect(await showMoreBtn.textContent()).toBe('Show more (1 more)')

    // Expand to see all 6 rules.
    await showMoreBtn.click()
    expect(await page.getByTestId('bot-rule-item').count()).toBe(6)
    expect(await showMoreBtn.textContent()).toBe('Show less')
    const allContents = await page.getByTestId('bot-rule-content').allTextContents()
    expect(allContents[0]).toBe('Rule Zeta: never touch main directly')
    expect(allContents[5]).toBe('Rule Alpha: prefer pnpm')
    expect(allContents.some((t) => t.includes('temporary rule'))).toBe(false)

    // Collapse back to 5.
    await showMoreBtn.click()
    expect(await page.getByTestId('bot-rule-item').count()).toBe(5)

    // Expand again and remove Rule Alpha via "..." menu -> Remove -> confirm.
    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')
    const agentsBeforeUiDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsBeforeUiDelete).toContain('## Rules\n\n')
    expect(agentsBeforeUiDelete).toContain('- Rule Alpha: prefer pnpm')
    expect(agentsBeforeUiDelete).not.toContain('temporary rule')

    await showMoreBtn.click()
    const alphaRow = page.getByTestId('bot-rule-item').filter({ hasText: 'Rule Alpha: prefer pnpm' })
    await alphaRow.getByTestId('bot-rule-menu').click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    const confirmDialog = page.getByRole('dialog', { name: 'Remove rule?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Remove rule' }).click()

    await expect.poll(async () => await page.getByTestId('bot-rules-count').textContent()).toBe('5 rules')
    expect(await page.getByTestId('bot-rule-item').count()).toBe(5)
    expect(await page.getByTestId('bot-rules-show-more').count()).toBe(0)
    expect(await page.getByTestId('bot-rule-item').filter({ hasText: 'Rule Alpha: prefer pnpm' }).count()).toBe(0)

    // UI removal (deleteRule IPC) refreshes AGENTS.md on disk.
    const agentsAfterUiDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterUiDelete).not.toContain('Rule Alpha: prefer pnpm')
    expect(agentsAfterUiDelete).toContain('- Rule Zeta: never touch main directly')

    // Close and reopen the panel to verify removal persisted in SQLite.
    await page.getByTestId('bot-rules-back').click()
    await page.getByTestId('bot-rules-view').waitFor({ state: 'detached' })
    await page.getByTestId('bot-rules-toggle').click()
    await page.getByTestId('bot-rules-view').waitFor()
    await expect.poll(async () => await page.getByTestId('bot-rules-count').textContent()).toBe('5 rules')
    expect(await page.getByTestId('bot-rule-item').filter({ hasText: 'Rule Alpha: prefer pnpm' }).count()).toBe(0)
  })
})
