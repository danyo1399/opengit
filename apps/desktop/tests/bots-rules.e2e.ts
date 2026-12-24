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

async function startKnowledgeAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'knowledge-standin' }] }))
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
            id: 'chatcmpl-knowledge',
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

describe('Bots unified Knowledge panel and skills E2E', () => {
  test('supports rules regression (Show more/less, remove, AGENTS.md refresh), search/filter, skill CRUD with attachments, bot-created skill source jump, and list_skills -> get_skill flow', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-knowledge-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const skillAttachmentPath = path.join(userDataDir, 'deploy-notes.txt')
    await fs.writeFile(skillAttachmentPath, 'CANARY-DEPLOY-TOKEN-7741\nRun smoke checks before promoting.', 'utf8')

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
    let addedBotSkill = false
    let skillLookupStage = 0
    let capturedGetSkillOutput = ''

    const ai = await startKnowledgeAiServer((req) => {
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
      if (req.lastUser.includes('Learn the triage workflow')) {
        if (!addedBotSkill) {
          addedBotSkill = true
          return {
            type: 'tool_call',
            id: 'call-add-skill-1',
            name: 'add_skill',
            args: {
              name: 'bug-triage',
              description: 'Triage incoming GitHub issues consistently',
              content: '1. Check reproduction steps\n2. Apply severity label',
            },
          }
        }
        return 'Saved the bug-triage skill.'
      }
      if (req.lastUser.includes('Run the deploy skill')) {
        const lastMsg = req.messages.at(-1)
        if (skillLookupStage === 0) {
          skillLookupStage = 1
          return {
            type: 'tool_call',
            id: 'call-list-skills-1',
            name: 'list_skills',
            args: { query: 'deploy' },
          }
        }
        if (skillLookupStage === 1 && lastMsg?.role === 'tool') {
          skillLookupStage = 2
          return {
            type: 'tool_call',
            id: 'call-get-skill-1',
            name: 'get_skill',
            args: { name: 'deploy-checklist' },
          }
        }
        if (skillLookupStage === 2 && lastMsg?.role === 'tool') {
          capturedGetSkillOutput = lastMsg.text
          skillLookupStage = 3
          return 'Loaded deploy-checklist skill and found deploy-notes.txt.'
        }
        return 'Done.'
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
              models: [{ id: 'knowledge-standin', name: 'Knowledge Stand-in', images: false, reasoning: false }],
            },
          ],
          defaultModel: { provider: 'custom-standin', id: 'knowledge-standin' },
          chatModel: { provider: 'custom-standin', id: 'knowledge-standin' },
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
    await page.getByLabel('Name').fill('Knowledge Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Knowledge Bot' }).waitFor()

    // Empty state via header toggle.
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await page.getByText('No knowledge saved yet').waitFor()
    expect(await page.getByTestId('bot-knowledge-view').textContent()).toContain('add_rule')
    expect(await page.getByTestId('bot-knowledge-count').textContent()).toBe('0 items')
    await page.getByTestId('bot-knowledge-back').click()
    await page.getByTestId('bot-knowledge-view').waitFor({ state: 'detached' })

    // Add 7 rules via add_rule tool, then remove the 7th via list_rules + remove_rule (leaving 6).
    await page.getByTestId('bot-input').fill('Add all 7 rules')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Added all 7 rules.' }).waitFor()

    await page.getByTestId('bot-input').fill('Remove the temporary rule')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Removed the temporary rule.' }).waitFor()

    // Open Knowledge panel: 6 items, 5 initially visible, Show more toggle present.
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(5)

    const showMoreBtn = page.getByTestId('bot-knowledge-show-more')
    expect(await showMoreBtn.textContent()).toBe('Show more (1 more)')
    await showMoreBtn.click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(6)
    expect(await showMoreBtn.textContent()).toBe('Show less')
    const allContents = await page.getByTestId('bot-knowledge-content').allTextContents()
    expect(allContents[0]).toBe('Rule Zeta: never touch main directly')
    expect(allContents[5]).toBe('Rule Alpha: prefer pnpm')

    // Verify AGENTS.md has rules and skills guidance, and removing Rule Alpha refreshes AGENTS.md.
    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')
    const agentsBeforeUiDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsBeforeUiDelete).toContain('## Rules\n\n')
    expect(agentsBeforeUiDelete).toContain('- Rule Alpha: prefer pnpm')
    expect(agentsBeforeUiDelete).toContain('list_skills')

    const alphaRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'Rule Alpha: prefer pnpm' })
    await alphaRow.getByTestId('bot-knowledge-menu').click()
    // Rules only expose Remove (never Edit).
    expect(await page.getByRole('menuitem', { name: 'Edit' }).count()).toBe(0)
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    const confirmRuleDialog = page.getByRole('dialog', { name: 'Remove rule?' })
    await confirmRuleDialog.waitFor()
    await confirmRuleDialog.getByRole('button', { name: 'Remove rule' }).click()

    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')
    const agentsAfterUiDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterUiDelete).not.toContain('Rule Alpha: prefer pnpm')
    expect(agentsAfterUiDelete).toContain('- Rule Zeta: never touch main directly')

    // Create a user-authored skill with an attached file via New skill form.
    await page.getByTestId('bot-knowledge-new-skill').click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-name').fill('deploy-checklist')
    await page.getByTestId('bot-skill-description').fill('Safe production deployment checklist')
    await page.getByTestId('bot-skill-content').fill('1. Check CI green\n2. Run canary smoke test')
    await page.getByTestId('bot-skill-file-input').setInputFiles(skillAttachmentPath)
    await page.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'deploy-notes.txt' }).waitFor()
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    // Skill appears in Knowledge panel (6 items total: 5 rules + 1 skill), never listed in AGENTS.md.
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('deploy-checklist')

    // Filter chips: Skills shows only deploy-checklist, Rules shows only rules.
    await page.getByTestId('bot-knowledge-filter-skill').click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(1)
    expect(await page.getByTestId('bot-knowledge-skill-name').textContent()).toBe('deploy-checklist')
    expect(await page.getByTestId('bot-knowledge-att-count').textContent()).toContain('1')

    // Edit the skill description and verify persistence.
    const deployRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'deploy-checklist' })
    await deployRow.getByTestId('bot-knowledge-menu').click()
    await page.getByRole('menuitem', { name: 'Edit' }).click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-attachment-item').filter({ hasText: 'deploy-notes.txt' }).waitFor()
    await page.getByTestId('bot-skill-description').fill('Updated production deploy checklist')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    await expect
      .poll(async () => await page.getByTestId('bot-knowledge-description').first().textContent())
      .toBe('Updated production deploy checklist')

    // Attachments panel labels the skill-owned attachment.
    await page.getByTestId('bot-attachments-toggle').click()
    await page.getByTestId('bot-attachments-view').waitFor()
    const skillBadge = page.getByTestId('bot-attachment-skill-badge')
    await skillBadge.waitFor()
    expect(await skillBadge.textContent()).toContain('deploy-checklist')

    // Return to chat and run stand-in model list_skills -> get_skill flow, plus bot-authored add_skill.
    await page.getByTestId('bot-attachments-back').click()
    await page.getByTestId('bot-input').fill('Run the deploy skill')
    await page.getByTestId('bot-input').press('Enter')
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Loaded deploy-checklist skill and found deploy-notes.txt.' })
      .waitFor()
    expect(capturedGetSkillOutput).toContain('Run canary smoke test')
    expect(capturedGetSkillOutput).toContain('deploy-notes.txt')

    // Bot creates its own skill via add_skill -> appears in Knowledge panel with source-message jump.
    await page.getByTestId('bot-input').fill('Learn the triage workflow')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Saved the bug-triage skill.' }).waitFor()

    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('7 items')

    // Search FTS across All / Skills.
    await page.getByTestId('bot-knowledge-search').fill('triage')
    await expect.poll(async () => await page.getByTestId('bot-knowledge-item').count()).toBe(1)
    const triageRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'bug-triage' })
    await triageRow.waitFor()

    // Jump to source message from bot-created skill returns to chat.
    await triageRow.getByTestId('bot-knowledge-jump').click()
    await page.getByTestId('bot-knowledge-view').waitFor({ state: 'detached' })
    await page.getByTestId('bot-transcript').waitFor()

    // Reopen Knowledge panel and delete deploy-checklist -> cascades its attachment file.
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await page.getByTestId('bot-knowledge-filter-skill').click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(2)

    const deployRowToDelete = page.getByTestId('bot-knowledge-item').filter({ hasText: 'deploy-checklist' })
    await deployRowToDelete.getByTestId('bot-knowledge-menu').click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    const confirmSkillDialog = page.getByRole('dialog', { name: 'Remove skill?' })
    await confirmSkillDialog.waitFor()
    await confirmSkillDialog.getByRole('button', { name: 'Remove skill' }).click()

    await expect.poll(async () => await page.getByTestId('bot-knowledge-item').count()).toBe(1)
    await page.getByTestId('bot-attachments-toggle').click()
    await page.getByTestId('bot-attachments-view').waitFor()
    await page.getByText('No attachments yet').waitFor()
  })
})
