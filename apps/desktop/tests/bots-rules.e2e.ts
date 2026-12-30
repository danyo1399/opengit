import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import { openBotsDb } from '../src/main/botsDb'
import { registerRetrievalBotTools } from '../src/main/botTools'
import { createPiBackend } from '../src/main/piBackend'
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
    const botsPage = await openBotsWindow(app)

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Knowledge Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Knowledge Bot' }).waitFor()

    // Empty state via header toggle.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage.getByText('No knowledge saved yet').waitFor()
    expect(await botsPage.getByTestId('bot-knowledge-view').textContent()).toContain('add_rule')
    expect(await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('0 items')
    await botsPage.getByTestId('bot-knowledge-back').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor({ state: 'detached' })

    // Add 7 rules via add_rule tool, then remove the 7th via list_rules + remove_rule (leaving 6).
    await botsPage.getByTestId('bot-input').fill('Add all 7 rules')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Added all 7 rules.' }).waitFor()

    await botsPage.getByTestId('bot-input').fill('Remove the temporary rule')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Removed the temporary rule.' }).waitFor()

    // Open Knowledge panel: 6 items, 5 initially visible, Show more toggle present.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(5)

    const showMoreBtn = botsPage.getByTestId('bot-knowledge-show-more')
    expect(await showMoreBtn.textContent()).toBe('Show more (1 more)')
    await showMoreBtn.click()
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(6)
    expect(await showMoreBtn.textContent()).toBe('Show less')
    const allContents = await botsPage.getByTestId('bot-knowledge-content').allTextContents()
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

    const alphaRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'Rule Alpha: prefer pnpm' })
    await alphaRow.getByTestId('bot-knowledge-menu').click()
    // Rules only expose Remove (never Edit).
    expect(await botsPage.getByRole('menuitem', { name: 'Edit' }).count()).toBe(0)
    await botsPage.getByRole('menuitem', { name: 'Remove' }).click()
    const confirmRuleDialog = botsPage.getByRole('dialog', { name: 'Remove rule?' })
    await confirmRuleDialog.waitFor()
    await confirmRuleDialog.getByRole('button', { name: 'Remove rule' }).click()

    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')
    const agentsAfterUiDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterUiDelete).not.toContain('Rule Alpha: prefer pnpm')
    expect(agentsAfterUiDelete).toContain('- Rule Zeta: never touch main directly')

    // Create a user-authored skill with an attached file via New skill form.
    await botsPage.getByTestId('bot-knowledge-new-skill').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    await botsPage.getByTestId('bot-skill-name').fill('deploy-checklist')
    await botsPage.getByTestId('bot-skill-description').fill('Safe production deployment checklist')
    await botsPage.getByTestId('bot-skill-content').fill('1. Check CI green\n2. Run canary smoke test')
    await botsPage.getByTestId('bot-skill-file-input').setInputFiles(skillAttachmentPath)
    await botsPage.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'deploy-notes.txt' }).waitFor()
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    // Skill appears in Knowledge panel (6 items total: 5 rules + 1 skill) and in AGENTS.md ## Skills catalog (without instructions or attachment list).
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    const agentsAfterSkillCreate = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterSkillCreate).toContain('## Skills\n\n- deploy-checklist: Safe production deployment checklist\n')
    expect(agentsAfterSkillCreate).not.toContain('Run canary smoke test')
    expect(agentsAfterSkillCreate).not.toContain('deploy-notes.txt')

    // Filter chips: Skills shows only deploy-checklist, Rules shows only rules.
    await botsPage.getByTestId('bot-knowledge-filter-skill').click()
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(1)
    expect(await botsPage.getByTestId('bot-knowledge-skill-name').textContent()).toBe('deploy-checklist')
    expect(await botsPage.getByTestId('bot-knowledge-att-count').textContent()).toContain('1')

    // Edit the skill description and verify saving an edit returns to the rendered detail view.
    const deployRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'deploy-checklist' })
    await deployRow.getByTestId('bot-knowledge-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Edit' }).click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    await botsPage.getByTestId('bot-skill-attachment-item').filter({ hasText: 'deploy-notes.txt' }).waitFor()
    await botsPage.getByTestId('bot-skill-description').fill('Updated production deploy checklist')
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    await expect
      .poll(async () => await botsPage.getByTestId('bot-skill-detail-description').textContent())
      .toBe('Updated production deploy checklist')
    await botsPage.getByTestId('bot-skill-detail-back').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    await expect
      .poll(async () => await botsPage.getByTestId('bot-knowledge-description').first().textContent())
      .toBe('Updated production deploy checklist')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(
      '## Skills\n\n- deploy-checklist: Updated production deploy checklist\n',
    )

    // Attachments panel labels the skill-owned attachment.
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    const skillBadge = botsPage.getByTestId('bot-attachment-skill-badge')
    await skillBadge.waitFor()
    expect(await skillBadge.textContent()).toContain('deploy-checklist')

    // Return to chat and run stand-in model list_skills -> get_skill flow, plus bot-authored add_skill.
    await botsPage.getByTestId('bot-attachments-back').click()
    await botsPage.getByTestId('bot-input').fill('Run the deploy skill')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Loaded deploy-checklist skill and found deploy-notes.txt.' })
      .waitFor()
    expect(capturedGetSkillOutput).toContain('Run canary smoke test')
    expect(capturedGetSkillOutput).toContain('deploy-notes.txt')

    // Bot creates its own skill via add_skill -> appears in Knowledge panel with source-message jump.
    await botsPage.getByTestId('bot-input').fill('Learn the triage workflow')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Saved the bug-triage skill.' }).waitFor()

    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('7 items')
    const agentsAfterBotSkill = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterBotSkill).toContain('- bug-triage: Triage incoming GitHub issues consistently')
    expect(agentsAfterBotSkill).toContain('- deploy-checklist: Updated production deploy checklist')
    expect(agentsAfterBotSkill).not.toContain('Check reproduction steps')

    // Search FTS across All / Skills.
    await botsPage.getByTestId('bot-knowledge-search').fill('triage')
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(1)
    const triageRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'bug-triage' })
    await triageRow.waitFor()

    // Jump to source message from bot-created skill returns to chat.
    await triageRow.getByTestId('bot-knowledge-jump').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor({ state: 'detached' })
    await botsPage.getByTestId('bot-transcript').waitFor()

    // Reopen Knowledge panel and delete deploy-checklist -> cascades its attachment file.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage.getByTestId('bot-knowledge-filter-skill').click()
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(2)

    const deployRowToDelete = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'deploy-checklist' })
    await deployRowToDelete.getByTestId('bot-knowledge-menu').click()
    await botsPage.getByRole('menuitem', { name: 'Remove' }).click()
    const confirmSkillDialog = botsPage.getByRole('dialog', { name: 'Remove skill?' })
    await confirmSkillDialog.waitFor()
    await confirmSkillDialog.getByRole('button', { name: 'Remove skill' }).click()

    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(1)
    const agentsAfterSkillDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterSkillDelete).not.toContain('deploy-checklist')
    expect(agentsAfterSkillDelete).toContain('- bug-triage: Triage incoming GitHub issues consistently')
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    await botsPage.getByText('No attachments yet').waitFor()
  })

  test('renders skill Markdown detail view, supports keyboard/menu navigation, preserves list state, and fills Knowledge pane height in the skill editor', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-skill-detail-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const attachmentPath = path.join(userDataDir, 'guide-notes.txt')
    await fs.writeFile(attachmentPath, 'Skill attachment body for release-guide.', 'utf8')

    const rulesToSeed = [
      'Rule 1: concise commit titles',
      'Rule 2: keep PRs focused',
      'Rule 3: document breaking changes',
      'Rule 4: run typecheck before push',
      'Rule 5: avoid force push to shared branches',
    ]
    let ruleIdx = 0

    const ai = await startKnowledgeAiServer((req) => {
      if (req.lastUser.includes('Seed 5 rules')) {
        if (ruleIdx < rulesToSeed.length) {
          return {
            type: 'tool_call',
            id: `call-seed-rule-${ruleIdx}`,
            name: 'add_rule',
            args: { content: rulesToSeed[ruleIdx++] },
          }
        }
        return 'Seeded 5 rules.'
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

    const cspErrors: string[] = []
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
        cspErrors.push(msg.text())
      }
    })

    await page.getByTestId('welcome-view').waitFor()
    const botsPage = await openBotsWindow(app)
    botsPage.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
        cspErrors.push(msg.text())
      }
    })

    // Create two bots so we can verify bot switching resets skill detail state cleanly.
    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Other Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Other Bot' }).waitFor()

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Skill Detail Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Skill Detail Bot' }).waitFor()

    // Seed 5 rules so adding 2 skills creates > 5 total items (testing Show more preservation).
    await botsPage.getByTestId('bot-input').fill('Seed 5 rules')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Seeded 5 rules.' }).waitFor()

    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')

    // --- Full-height skill editor layout checks (New skill) ---
    await botsPage.getByTestId('bot-knowledge-new-skill').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()

    // No fixed rows={8} cap on the instructions textarea.
    expect(await botsPage.getByTestId('bot-skill-content').getAttribute('rows')).toBeNull()

    const newEditorMetrics = await botsPage.evaluate(() => {
      const view = document.querySelector<HTMLElement>('[data-testid="bot-knowledge-view"]')!
      const body = document.querySelector<HTMLElement>('.og-bots__knowledge-body')!
      const editor = document.querySelector<HTMLElement>('[data-testid="bot-skill-editor"]')!
      const editorBody = document.querySelector<HTMLElement>('.og-bots__skill-editor-body')!
      const footer = document.querySelector<HTMLElement>('.og-bots__skill-editor-footer')!
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="bot-skill-content"]')!
      const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="bot-skill-save"]')!
      const cancelBtn = document.querySelector<HTMLButtonElement>('[data-testid="bot-skill-cancel"]')!
      return {
        bodyHeight: body.getBoundingClientRect().height,
        editorHeight: editor.getBoundingClientRect().height,
        editorBottom: editor.getBoundingClientRect().bottom,
        footerBottom: footer.getBoundingClientRect().bottom,
        textareaHeight: textarea.getBoundingClientRect().height,
        saveBottom: saveBtn.getBoundingClientRect().bottom,
        cancelBottom: cancelBtn.getBoundingClientRect().bottom,
        viewportHeight: window.innerHeight,
        viewOverflowX: view.scrollWidth - view.clientWidth,
        editorOverflowX: editor.scrollWidth - editor.clientWidth,
        editorBodyOverflowX: editorBody.scrollWidth - editorBody.clientWidth,
      }
    })
    // Editor fills the Knowledge body height, footer is pinned at bottom, textarea is much taller than 8 rows (~140px).
    expect(Math.abs(newEditorMetrics.editorHeight - newEditorMetrics.bodyHeight)).toBeLessThanOrEqual(2)
    expect(Math.abs(newEditorMetrics.editorBottom - newEditorMetrics.footerBottom)).toBeLessThanOrEqual(2)
    expect(newEditorMetrics.textareaHeight).toBeGreaterThan(220)
    expect(newEditorMetrics.saveBottom).toBeLessThanOrEqual(newEditorMetrics.viewportHeight)
    expect(newEditorMetrics.cancelBottom).toBeLessThanOrEqual(newEditorMetrics.viewportHeight)
    expect(newEditorMetrics.viewOverflowX).toBeLessThanOrEqual(1)
    expect(newEditorMetrics.editorOverflowX).toBeLessThanOrEqual(1)
    expect(newEditorMetrics.editorBodyOverflowX).toBeLessThanOrEqual(1)

    // Validation stays inside editor with visible error.
    await botsPage.getByTestId('bot-skill-name').fill('Invalid_Name')
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-error').waitFor()
    expect(await botsPage.getByTestId('bot-skill-editor').isVisible()).toBe(true)

    // Cancel discards unsaved new skill.
    await botsPage.getByTestId('bot-skill-cancel').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    expect(await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')

    // Create a rich, long Markdown skill with an attachment and verify scrolling/visibility in editor.
    const longFiller = Array.from({ length: 45 }, (_, i) => `- Checklist step ${i + 1}: verify artifact #${i + 1}`).join(
      '\n',
    )
    const richMarkdown = [
      '# Release Guide',
      '',
      '## Pre-flight Checklist',
      '',
      '- [x] Run automated unit tests',
      '- [ ] Publish release notes',
      '',
      '| Step | Owner |',
      '| --- | --- |',
      '| Build | CI |',
      '| Verify | Release Lead |',
      '',
      '```ts',
      'export const releaseReady = true',
      '```',
      '',
      'See [Release Docs](https://example.com/release-docs) for details.',
      '',
      '<script>window.__skillXss = true</script>',
      '',
      '## Detailed Steps',
      '',
      longFiller,
    ].join('\n')

    await botsPage.getByTestId('bot-knowledge-new-skill').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    await botsPage.getByTestId('bot-skill-name').fill('release-guide')
    await botsPage.getByTestId('bot-skill-description').fill('End-to-end release playbook with checklists')
    await botsPage.getByTestId('bot-skill-content').fill(richMarkdown)
    await botsPage.getByTestId('bot-skill-file-input').setInputFiles(attachmentPath)
    await botsPage.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'guide-notes.txt' }).waitFor()

    const longDocMetrics = await botsPage.evaluate(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="bot-skill-content"]')!
      const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="bot-skill-save"]')!
      const editor = document.querySelector<HTMLElement>('[data-testid="bot-skill-editor"]')!
      return {
        textareaScrollable: textarea.scrollHeight > textarea.clientHeight,
        saveVisible: saveBtn.getBoundingClientRect().bottom <= window.innerHeight,
        editorOverflowX: editor.scrollWidth - editor.clientWidth,
      }
    })
    expect(longDocMetrics.textareaScrollable).toBe(true)
    expect(longDocMetrics.saveVisible).toBe(true)
    expect(longDocMetrics.editorOverflowX).toBeLessThanOrEqual(1)

    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    // Create a second skill without attachments.
    await botsPage.getByTestId('bot-knowledge-new-skill').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    await botsPage.getByTestId('bot-skill-name').fill('quick-note')
    await botsPage.getByTestId('bot-skill-description').fill('Compact note skill without attachments')
    await botsPage.getByTestId('bot-skill-content').fill('## Quick Note\n\n- Keep things simple')
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('7 items')

    // --- Rule rows remain compact and non-clickable ---
    const ruleRow = botsPage.locator('[data-testid="bot-knowledge-item"][data-knowledge-kind="rule"]').first()
    expect(await ruleRow.getByTestId('bot-knowledge-open').count()).toBe(0)
    await ruleRow.getByTestId('bot-knowledge-content').click()
    expect(await botsPage.getByTestId('bot-skill-detail').count()).toBe(0)
    await ruleRow.getByTestId('bot-knowledge-menu').click()
    expect(await botsPage.getByRole('menuitem', { name: 'View' }).count()).toBe(0)
    expect(await botsPage.getByRole('menuitem', { name: 'Edit' }).count()).toBe(0)
    expect(await botsPage.getByRole('menuitem', { name: 'Remove' }).count()).toBe(1)
    await botsPage.keyboard.press('Escape')

    // --- Open skill by row click and verify rendered Markdown, metadata, attachments, and safety ---
    const releaseRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'release-guide' })
    await releaseRow.getByTestId('bot-knowledge-open').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()

    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')
    expect(await botsPage.getByTestId('bot-skill-detail-description').textContent()).toBe(
      'End-to-end release playbook with checklists',
    )
    expect(await botsPage.getByTestId('bot-skill-detail-back').textContent()).toContain('Back to Knowledge')

    // Linked attachments shown with name, size, and actions.
    const detailAttachment = botsPage.getByTestId('bot-skill-detail-attachment')
    expect(await detailAttachment.count()).toBe(1)
    expect(await detailAttachment.textContent()).toContain('guide-notes.txt')
    expect(await detailAttachment.textContent()).toContain('40 B')
    expect(await botsPage.getByTestId('bot-skill-detail-attachment-reveal').count()).toBe(1)
    expect(await botsPage.getByTestId('bot-skill-detail-attachment-open').count()).toBe(1)

    // Rendered Markdown elements (not raw syntax).
    const detailContent = botsPage.getByTestId('bot-skill-detail-content')
    await detailContent.locator('h1').filter({ hasText: 'Release Guide' }).waitFor()
    await detailContent.locator('h2').filter({ hasText: 'Pre-flight Checklist' }).waitFor()
    expect(await detailContent.locator('input[type="checkbox"]').count()).toBe(2)
    expect(await detailContent.locator('table th').allTextContents()).toEqual(['Step', 'Owner'])
    expect(await detailContent.locator('table td').allTextContents()).toEqual(['Build', 'CI', 'Verify', 'Release Lead'])
    expect(await detailContent.locator('pre code').textContent()).toContain('export const releaseReady = true')
    expect(await detailContent.getByTestId('markdown-code-copy').count()).toBe(1)
    expect(await detailContent.locator('a[href="https://example.com/release-docs"]').textContent()).toBe('Release Docs')
    // Raw HTML is rendered safely as text, never injected as a <script> tag.
    expect(await detailContent.locator('script').count()).toBe(0)
    expect(await detailContent.textContent()).toContain('<script>window.__skillXss = true</script>')
    expect(await botsPage.evaluate(() => (window as unknown as { __skillXss?: boolean }).__skillXss)).toBeUndefined()
    expect(cspErrors).toEqual([])

    const detailOverflowX = await botsPage.evaluate(() => {
      const detail = document.querySelector<HTMLElement>('[data-testid="bot-skill-detail"]')!
      return detail.scrollWidth - detail.clientWidth
    })
    expect(detailOverflowX).toBeLessThanOrEqual(1)

    // --- Back to Knowledge preserves filter, search, and expanded state ---
    await botsPage.getByTestId('bot-skill-detail-back').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })

    // Verify Show more expanded state is preserved across detail round-trip.
    await botsPage.getByTestId('bot-knowledge-show-more').click()
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(7)
    const quickRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'quick-note' })
    await quickRow.getByTestId('bot-knowledge-open').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    // Attachments section omitted when skill has no linked attachments.
    expect(await botsPage.getByTestId('bot-skill-detail-attachments').count()).toBe(0)
    await botsPage.getByTestId('bot-skill-detail-back').click()
    expect(await botsPage.getByTestId('bot-knowledge-item').count()).toBe(7)
    expect(await botsPage.getByTestId('bot-knowledge-show-more').textContent()).toBe('Show less')

    // Verify Skills filter + search query preserved when opening via `…` -> View menu.
    await botsPage.getByTestId('bot-knowledge-filter-skill').click()
    await botsPage.getByTestId('bot-knowledge-search').fill('release')
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(1)

    await botsPage.getByTestId('bot-knowledge-item').first().getByTestId('bot-knowledge-menu').click()
    await botsPage.getByRole('menuitem', { name: 'View' }).click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')

    await botsPage.getByTestId('bot-skill-detail-back').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    expect(await botsPage.getByTestId('bot-knowledge-filter-skill').getAttribute('aria-selected')).toBe('true')
    expect(await botsPage.getByTestId('bot-knowledge-search').inputValue()).toBe('release')

    // Clear search and test keyboard accessibility (Enter and Space on skill row trigger).
    await botsPage.getByTestId('bot-knowledge-search').fill('')
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-item').count()).toBe(2)

    const quickTrigger = botsPage
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'quick-note' })
      .getByTestId('bot-knowledge-open')
    await quickTrigger.focus()
    await botsPage.keyboard.press('Enter')
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    await botsPage.getByTestId('bot-skill-detail-back').click()

    await quickTrigger.focus()
    await botsPage.keyboard.press('Space')
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    await botsPage.getByTestId('bot-skill-detail-back').click()

    // --- Edit from detail: validation, cancel, and save returning to rendered detail ---
    await botsPage
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide' })
      .getByTestId('bot-knowledge-open')
      .click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    await botsPage.getByTestId('bot-skill-detail-edit').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()

    // Full-height editor check on edit mode as well.
    const editMetrics = await botsPage.evaluate(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="bot-skill-content"]')!
      const saveBtn = document.querySelector<HTMLButtonElement>('[data-testid="bot-skill-save"]')!
      return {
        textareaHeight: textarea.getBoundingClientRect().height,
        saveBottom: saveBtn.getBoundingClientRect().bottom,
        viewportHeight: window.innerHeight,
      }
    })
    expect(editMetrics.textareaHeight).toBeGreaterThan(220)
    expect(editMetrics.saveBottom).toBeLessThanOrEqual(editMetrics.viewportHeight)

    // Validation error stays in editor.
    await botsPage.getByTestId('bot-skill-content').fill('   ')
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-error').waitFor()
    expect(await botsPage.getByTestId('bot-skill-editor').isVisible()).toBe(true)

    // Cancel returns to detail without saving.
    await botsPage.getByTestId('bot-skill-cancel').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')
    await botsPage.getByTestId('bot-skill-detail-content').locator('h1').filter({ hasText: 'Release Guide' }).waitFor()

    // Edit again: rename skill, update Markdown content, remove attachment, save -> returns to updated detail.
    await botsPage.getByTestId('bot-skill-detail-edit').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    await botsPage.getByTestId('bot-skill-name').fill('release-guide-v2')
    await botsPage.getByTestId('bot-skill-description').fill('Updated v2 release playbook')
    await botsPage.getByTestId('bot-skill-content').fill('# Release Guide v2\n\n- Updated step one\n- Updated step two')
    await botsPage.getByTestId('bot-skill-attachment-remove').click()
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide-v2')
    expect(await botsPage.getByTestId('bot-skill-detail-description').textContent()).toBe('Updated v2 release playbook')
    await botsPage.getByTestId('bot-skill-detail-content').locator('h1').filter({ hasText: 'Release Guide v2' }).waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-skill-detail-attachments').count()).toBe(0)

    // --- Subview and bot switching reset detail cleanly (no stale detail) ---
    await botsPage.getByTestId('bot-attachments-toggle').click()
    await botsPage.getByTestId('bot-attachments-view').waitFor()
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail').count()).toBe(0)

    await botsPage
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide-v2' })
      .getByTestId('bot-knowledge-open')
      .click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()

    // Switch to Other Bot and confirm its Knowledge panel starts cleanly on the empty list.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Other Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Other Bot' }).waitFor()
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail').count()).toBe(0)
    expect(await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('0 items')

    // Return to Skill Detail Bot and verify Remove confirmation flow from detail view.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Skill Detail Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Skill Detail Bot' }).waitFor()
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide-v2' })
      .getByTestId('bot-knowledge-open')
      .click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()

    // Cancel confirmation stays on detail view.
    await botsPage.getByTestId('bot-skill-detail-remove').click()
    const cancelDialog = botsPage.getByRole('dialog', { name: 'Remove skill?' })
    await cancelDialog.waitFor()
    await cancelDialog.getByRole('button', { name: 'Cancel' }).click()
    expect(await botsPage.getByTestId('bot-skill-detail').isVisible()).toBe(true)

    // Confirm removal deletes skill and returns to Knowledge list.
    await botsPage.getByTestId('bot-skill-detail-remove').click()
    const confirmDialog = botsPage.getByRole('dialog', { name: 'Remove skill?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Remove skill' }).click()
    await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    expect(
      await botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'release-guide-v2' }).count(),
    ).toBe(0)
  })

  test('renders bounded ## Skills catalog in AGENTS.md and model context without list_skills, enforces 1,000-char editor counter/warnings and legacy retention, and updates on bot add_skill/remove_skill', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-skill-catalog-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let capturedCatalogSystemPrompt = ''
    const directTurnTools: string[] = []
    let directTurnStage = 0
    let botAddSkillDone = false
    let botRemoveSkillDone = false

    const ai = await startKnowledgeAiServer((req) => {
      const systemPrompt = req.messages
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')

      if (req.lastUser.includes('Use the release skill directly')) {
        if (directTurnStage === 0) {
          capturedCatalogSystemPrompt = systemPrompt
          directTurnStage = 1
          directTurnTools.push('get_skill')
          // Model sees ## Skills in AGENTS.md system prompt and calls get_skill directly without list_skills.
          return {
            type: 'tool_call',
            id: 'call-direct-get-skill',
            name: 'get_skill',
            args: { name: 'release-playbook' },
          }
        }
        const lastMsg = req.messages.at(-1)
        if (lastMsg?.role === 'tool' && lastMsg.text.includes('CANARY-PLAYBOOK-STEP')) {
          return 'Loaded release-playbook directly from AGENTS.md catalog.'
        }
        return 'Missing skill content.'
      }

      if (req.lastUser.includes('Add bot-managed skill')) {
        if (!botAddSkillDone) {
          botAddSkillDone = true
          return {
            type: 'tool_call',
            id: 'call-bot-add-skill',
            name: 'add_skill',
            args: {
              name: 'incident-triage',
              description: 'Guide severity classification and escalation for incidents',
              content: '1. Confirm impact\n2. Page on-call',
            },
          }
        }
        return 'Saved incident-triage skill.'
      }

      if (req.lastUser.includes('Remove bot-managed skill')) {
        if (!botRemoveSkillDone) {
          botRemoveSkillDone = true
          return {
            type: 'tool_call',
            id: 'call-bot-remove-skill',
            name: 'remove_skill',
            args: { name: 'incident-triage' },
          }
        }
        return 'Removed incident-triage skill.'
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
    let { page } = app

    await page.getByTestId('welcome-view').waitFor()
    let botsPage = await openBotsWindow(app)

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Catalog Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Catalog Bot' }).waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')

    // Initially no skills -> ## Skills section omitted, guidance points to ## Skills and not "never listed".
    const initialAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(initialAgents).not.toContain('\n## Skills\n')
    expect(initialAgents).not.toContain('never listed in this file')
    expect(initialAgents).toContain('listed under `## Skills`')

    // Open Knowledge -> New skill: verify live character counter & 1,000-char rejection.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage.getByTestId('bot-knowledge-new-skill').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()

    expect(await botsPage.getByTestId('bot-skill-description-count').textContent()).toBe('0 / 1000')
    expect(await botsPage.getByTestId('bot-skill-description-warning').count()).toBe(0)

    await botsPage.getByTestId('bot-skill-name').fill('release-playbook')
    const tooLongDesc = 'x'.repeat(1_005)
    await botsPage.getByTestId('bot-skill-description').fill(tooLongDesc)
    await botsPage.getByTestId('bot-skill-content').fill('CANARY-PLAYBOOK-STEP: verify release build')

    expect(await botsPage.getByTestId('bot-skill-description-count').textContent()).toBe('1005 / 1000')
    await botsPage.getByTestId('bot-skill-description-warning').waitFor()
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-error').waitFor()
    expect(await botsPage.getByTestId('bot-skill-error').textContent()).toContain('1000')
    expect(await botsPage.getByTestId('bot-skill-editor').isVisible()).toBe(true)
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('release-playbook')

    // Shorten to a rich 201-1,000 char description -> warning clears, save succeeds, AGENTS.md updates immediately.
    const conciseDesc = `Verify release builds, changelog entries, and canary rollout steps with detailed routing context: ${'v'.repeat(160)}`
    expect(conciseDesc.length).toBeGreaterThan(200)
    expect(conciseDesc.length).toBeLessThanOrEqual(1_000)
    await botsPage.getByTestId('bot-skill-description').fill(conciseDesc)
    expect(await botsPage.getByTestId('bot-skill-description-count').textContent()).toBe(`${conciseDesc.length} / 1000`)
    expect(await botsPage.getByTestId('bot-skill-description-warning').count()).toBe(0)
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    const afterCreateAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterCreateAgents).toContain(`## Skills\n\n- release-playbook: ${conciseDesc}\n`)
    expect(afterCreateAgents).not.toContain('CANARY-PLAYBOOK-STEP')

    // Return to chat: verify model request context includes ## Skills entry without calling list_skills.
    await botsPage.getByTestId('bot-knowledge-back').click()
    await botsPage.getByTestId('bot-input').fill('Use the release skill directly')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Loaded release-playbook directly from AGENTS.md catalog.' })
      .waitFor()
    expect(capturedCatalogSystemPrompt).toContain('## Skills')
    expect(capturedCatalogSystemPrompt).toContain(`- release-playbook: ${conciseDesc}`)
    expect(capturedCatalogSystemPrompt).not.toContain('CANARY-PLAYBOOK-STEP')
    expect(directTurnTools).toEqual(['get_skill'])

    // Bot add_skill updates AGENTS.md; bot remove_skill removes it from AGENTS.md.
    await botsPage.getByTestId('bot-input').fill('Add bot-managed skill')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Saved incident-triage skill.' }).waitFor()
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(
      '- incident-triage: Guide severity classification and escalation for incidents',
    )

    await botsPage.getByTestId('bot-input').fill('Remove bot-managed skill')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Removed incident-triage skill.' }).waitFor()
    const afterBotRemove = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterBotRemove).not.toContain('incident-triage')
    expect(afterBotRemove).toContain(`- release-playbook: ${conciseDesc}`)

    // Edit/rename and delete in UI update AGENTS.md.
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await botsPage
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-playbook' })
      .getByTestId('bot-knowledge-open')
      .click()
    await botsPage.getByTestId('bot-skill-detail-edit').click()
    await botsPage.getByTestId('bot-skill-name').fill('release-playbook-v2')
    await botsPage.getByTestId('bot-skill-description').fill('Updated v2 release verification steps')
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    const afterRenameAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterRenameAgents).toContain('## Skills\n\n- release-playbook-v2: Updated v2 release verification steps\n')
    expect(afterRenameAgents).not.toContain('release-playbook:')

    await botsPage.getByTestId('bot-skill-detail-remove').click()
    const confirmDelete = botsPage.getByRole('dialog', { name: 'Remove skill?' })
    await confirmDelete.waitFor()
    await confirmDelete.getByRole('button', { name: 'Remove skill' }).click()
    await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Skills\n')

    // Close app, seed a legacy >1,000-char skill + 51 additional skills in bots.sqlite (52 total -> overflow of 2),
    // then relaunch to verify startup retention, overflow note, editor legacy warning, rejection, and fix-on-save.
    await app.close()
    app = null

    const legacyDesc = `Legacy stored summary over 1000 characters: ${'L'.repeat(996)}`
    expect(legacyDesc.length).toBe(1_040)
    const db = openSqliteConnection(path.join(userDataDir, 'bots.sqlite'))
    try {
      const insertStmt = db.prepare(
        `INSERT INTO bot_knowledge (bot_id, kind, name, description, content, created_at, updated_at, last_used_at)
         VALUES (?, 'skill', ?, ?, ?, ?, ?, ?)`,
      )
      for (let i = 1; i <= 51; i++) {
        const ts = 10_000 + i
        insertStmt.run(botId, `catalog-skill-${String(i).padStart(2, '0')}`, `Summary for skill ${i}`, `Steps ${i}`, ts, ts, ts)
      }
      // Insert legacy >1,000-char skill with newest timestamp so it appears first in AGENTS.md and Knowledge list.
      insertStmt.run(botId, 'legacy-long-skill', legacyDesc, '# Legacy Skill\n\nStill readable.', 99_999, 99_999, 99_999)
      db.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    } finally {
      db.close()
    }

    app = await launchApp({ userDataDir })
    page = app.page

    await page.getByTestId('welcome-view').waitFor()
    botsPage = await openBotsWindow(app)

    // Startup refresh rendered 50 whole skills (including the full legacy >1,000-char description) + overflow of 2.
    await expect.poll(async () => await fs.readFile(agentsMdPath, 'utf8')).toContain('…and 2 more skills; use `list_skills` and `get_skill`.')
    const relaunchedAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(relaunchedAgents).toContain(`- legacy-long-skill: ${legacyDesc}`)
    const skillSectionStart = relaunchedAgents.indexOf('## Skills\n\n')
    const skillBullets = relaunchedAgents
      .slice(skillSectionStart)
      .split('\n')
      .filter((line) => line.startsWith('- '))
    expect(skillBullets).toHaveLength(50)

    // Open bot -> Knowledge -> verify legacy skill is readable in list and detail view.
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Catalog Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Catalog Bot' }).waitFor()
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    const legacyRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'legacy-long-skill' })
    await legacyRow.waitFor()
    expect(await legacyRow.getByTestId('bot-knowledge-description').textContent()).toBe(legacyDesc)

    await legacyRow.getByTestId('bot-knowledge-open').click()
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-description').textContent()).toBe(legacyDesc)

    // Opening in editor shows immediate legacy >1,000 warning and blocks save until shortened.
    await botsPage.getByTestId('bot-skill-detail-edit').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor()
    expect(await botsPage.getByTestId('bot-skill-description-count').textContent()).toBe('1040 / 1000')
    const legacyWarning = botsPage.getByTestId('bot-skill-description-warning')
    await legacyWarning.waitFor()
    expect(await legacyWarning.textContent()).toContain('1000')

    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-error').waitFor()
    expect(await botsPage.getByTestId('bot-skill-error').textContent()).toContain('1000')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(`- legacy-long-skill: ${legacyDesc}`)

    // Shortening the legacy description to <=1,000 chars (including >200 chars) clears the warning, saves cleanly, and updates AGENTS.md.
    const shortenedLegacy = `Shortened legacy skill summary: ${'s'.repeat(228)}`
    expect(shortenedLegacy.length).toBe(260)
    await botsPage.getByTestId('bot-skill-description').fill(shortenedLegacy)
    expect(await botsPage.getByTestId('bot-skill-description-count').textContent()).toBe('260 / 1000')
    expect(await botsPage.getByTestId('bot-skill-description-warning').count()).toBe(0)
    await botsPage.getByTestId('bot-skill-save').click()
    await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    await botsPage.getByTestId('bot-skill-detail').waitFor()
    expect(await botsPage.getByTestId('bot-skill-detail-description').textContent()).toBe(shortenedLegacy)
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(`- legacy-long-skill: ${shortenedLegacy}`)
  })

  test('updates saved rules in place via list_rules -> update_rule preserving #id/source_message_id, refreshes AGENTS.md and persists across restart, handles no-op/duplicate collisions, and excludes update_rule in read-only mode', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-update-rule-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let addedCount = 0
    let updateStage = 0
    let targetRuleId = 0
    let noopDone = false
    let collisionDone = false
    let capturedUpdateToolResult = ''
    let capturedNoopToolResult = ''
    let capturedCollisionToolResult = ''
    let botToolNames: string[] = []
    let readOnlyToolNames: string[] = []
    let readOnlyStep = 0

    const ai = await startKnowledgeAiServer((req) => {
      if (req.lastUser.includes('Read-only update_rule check')) {
        if (readOnlyStep === 0) {
          readOnlyStep = 1
          readOnlyToolNames = req.toolNames
          return {
            type: 'tool_call',
            id: 'call-ro-update-e2e',
            name: 'update_rule',
            args: { id: targetRuleId, content: 'MUST NOT MUTATE IN READ-ONLY' },
          }
        }
        return 'Blocked in read-only mode.'
      }
      if (botToolNames.length === 0 && req.toolNames.length > 0) {
        botToolNames = req.toolNames
      }
      if (req.lastUser.includes('Save two baseline rules')) {
        if (addedCount === 0) {
          addedCount = 1
          return {
            type: 'tool_call',
            id: 'call-add-base-1',
            name: 'add_rule',
            args: { content: 'Use npm for workspace scripts' },
          }
        }
        if (addedCount === 1) {
          addedCount = 2
          return {
            type: 'tool_call',
            id: 'call-add-base-2',
            name: 'add_rule',
            args: { content: 'Keep commits small and focused' },
          }
        }
        return 'Saved two baseline rules.'
      }

      if (req.lastUser.includes('Revise the npm rule in place')) {
        const lastMsg = req.messages.at(-1)
        if (updateStage === 0) {
          updateStage = 1
          return {
            type: 'tool_call',
            id: 'call-list-for-update',
            name: 'list_rules',
            args: { query: 'npm' },
          }
        }
        if (updateStage === 1 && lastMsg?.role === 'tool') {
          const match = /#(\d+)/.exec(lastMsg.text)
          targetRuleId = match ? Number(match[1]) : 0
          updateStage = 2
          return {
            type: 'tool_call',
            id: 'call-update-rule-1',
            name: 'update_rule',
            args: { id: targetRuleId, content: '  Use pnpm for all workspace scripts  ' },
          }
        }
        if (updateStage === 2 && lastMsg?.role === 'tool') {
          capturedUpdateToolResult = lastMsg.text
          updateStage = 3
          return `Revised rule #${targetRuleId} in place.`
        }
        return 'Updated.'
      }

      if (req.lastUser.includes('Re-apply the same normalized rule')) {
        const lastMsg = req.messages.at(-1)
        if (!noopDone) {
          noopDone = true
          return {
            type: 'tool_call',
            id: 'call-update-rule-noop',
            name: 'update_rule',
            args: { id: targetRuleId, content: 'use pnpm for all workspace scripts.' },
          }
        }
        if (lastMsg?.role === 'tool') {
          capturedNoopToolResult = lastMsg.text
        }
        return 'Confirmed rule was unchanged.'
      }

      if (req.lastUser.includes('Try colliding with the commits rule')) {
        const lastMsg = req.messages.at(-1)
        if (!collisionDone) {
          collisionDone = true
          return {
            type: 'tool_call',
            id: 'call-update-rule-collision',
            name: 'update_rule',
            args: { id: targetRuleId, content: 'KEEP COMMITS SMALL AND FOCUSED!' },
          }
        }
        if (lastMsg?.role === 'tool') {
          capturedCollisionToolResult = lastMsg.text
        }
        return 'Duplicate collision rejected.'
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
    let { page } = app

    await page.getByTestId('welcome-view').waitFor()
    let botsPage = await openBotsWindow(app)

    await botsPage.getByTestId('bots-new').click()
    await botsPage.getByLabel('Name').fill('Rule Updater Bot')
    await botsPage.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Rule Updater Bot' }).waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain('`update_rule`')

    // 1. Add two baseline rules.
    await botsPage.getByTestId('bot-input').fill('Save two baseline rules')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Saved two baseline rules.' }).waitFor()
    expect(botToolNames).toContain('update_rule')

    const readDbRules = () => {
      const db = openSqliteConnection(path.join(userDataDir, 'bots.sqlite'))
      try {
        return db
          .prepare(
            "SELECT id, content, source_message_id, created_at, updated_at, last_used_at FROM bot_knowledge WHERE bot_id = ? AND kind = 'rule' ORDER BY id ASC",
          )
          .all(botId) as Array<{
          id: number
          content: string
          source_message_id: number | null
          created_at: number
          updated_at: number
          last_used_at: number
        }>
      } finally {
        db.close()
      }
    }

    const beforeRows = readDbRules()
    expect(beforeRows).toHaveLength(2)
    const originalNpmRow = beforeRows.find((r) => r.content === 'Use npm for workspace scripts')!
    const commitsRow = beforeRows.find((r) => r.content === 'Keep commits small and focused')!
    expect(originalNpmRow).toBeDefined()
    expect(commitsRow).toBeDefined()

    // 2. Bot calls list_rules -> update_rule to revise the npm rule in place.
    await botsPage.getByTestId('bot-input').fill('Revise the npm rule in place')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: `Revised rule #${originalNpmRow.id} in place.` })
      .waitFor()

    expect(targetRuleId).toBe(originalNpmRow.id)
    expect(capturedUpdateToolResult).toBe(`Updated rule #${originalNpmRow.id}: Use pnpm for all workspace scripts`)

    const afterUpdateRows = readDbRules()
    expect(afterUpdateRows).toHaveLength(2)
    const updatedRow = afterUpdateRows.find((r) => r.id === originalNpmRow.id)!
    expect(updatedRow.content).toBe('Use pnpm for all workspace scripts')
    expect(updatedRow.source_message_id).toBe(originalNpmRow.source_message_id)
    expect(updatedRow.created_at).toBe(originalNpmRow.created_at)
    expect(updatedRow.updated_at).toBeGreaterThanOrEqual(originalNpmRow.updated_at)

    const agentsAfterUpdate = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterUpdate).toContain('- Use pnpm for all workspace scripts')
    expect(agentsAfterUpdate).not.toContain('- Use npm for workspace scripts')

    // Knowledge view shows the updated rule live (still 2 items, no duplicate).
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('2 items')
    const knowledgeTexts = await botsPage.getByTestId('bot-knowledge-content').allTextContents()
    expect(knowledgeTexts).toContain('Use pnpm for all workspace scripts')
    expect(knowledgeTexts).not.toContain('Use npm for workspace scripts')
    await botsPage.getByTestId('bot-knowledge-back').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor({ state: 'detached' })

    // 3. Same-content normalized update is an idempotent no-op (timestamps and AGENTS.md unchanged).
    const mtimeBeforeNoop = (await fs.stat(agentsMdPath)).mtimeMs
    await botsPage.getByTestId('bot-input').fill('Re-apply the same normalized rule')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Confirmed rule was unchanged.' }).waitFor()
    expect(capturedNoopToolResult.toLowerCase()).toContain('unchanged')
    const afterNoopRow = readDbRules().find((r) => r.id === originalNpmRow.id)!
    expect(afterNoopRow).toEqual(updatedRow)
    expect((await fs.stat(agentsMdPath)).mtimeMs).toBe(mtimeBeforeNoop)

    // 4. Duplicate collision names the conflicting #id and leaves both rows unchanged.
    await botsPage.getByTestId('bot-input').fill('Try colliding with the commits rule')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Duplicate collision rejected.' }).waitFor()
    expect(capturedCollisionToolResult).toContain(`#${commitsRow.id}`)
    const afterCollisionRows = readDbRules()
    expect(afterCollisionRows.find((r) => r.id === originalNpmRow.id)?.content).toBe('Use pnpm for all workspace scripts')
    expect(afterCollisionRows.find((r) => r.id === commitsRow.id)?.content).toBe('Keep commits small and focused')

    // 5. Restart Electron and verify updated rule (#id preserved) and refreshed AGENTS.md persist across restart.
    await app.close()
    app = null

    app = await launchApp({ userDataDir })
    page = app.page

    await page.getByTestId('welcome-view').waitFor()
    botsPage = await openBotsWindow(app)
    await botsPage.getByTestId('bot-row').filter({ hasText: 'Rule Updater Bot' }).click()
    await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Rule Updater Bot' }).waitFor()
    await botsPage.getByTestId('bot-knowledge-toggle').click()
    await botsPage.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await botsPage.getByTestId('bot-knowledge-count').textContent()).toBe('2 items')
    const afterRestartTexts = await botsPage.getByTestId('bot-knowledge-content').allTextContents()
    expect(afterRestartTexts).toContain('Use pnpm for all workspace scripts')
    expect(afterRestartTexts).not.toContain('Use npm for workspace scripts')

    const agentsAfterRestart = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterRestart).toContain('- Use pnpm for all workspace scripts')
    expect(agentsAfterRestart).not.toContain('- Use npm for workspace scripts')

    const persistedRows = readDbRules()
    expect(persistedRows.find((r) => r.id === originalNpmRow.id)?.source_message_id).toBe(
      originalNpmRow.source_message_id,
    )

    // 6. Read-only mode excludes and blocks update_rule against the persisted DB with zero mutation.
    await app.close()
    app = null

    const roDb = openBotsDb(path.join(userDataDir, 'bots.sqlite'))
    try {
      const roRegistry = new BotToolRegistry()
      roRegistry.registerBuiltinSandboxTools()
      registerRetrievalBotTools(roRegistry, { getDb: () => roDb })
      const roToolSet = roRegistry.buildSessionToolSet({
        botId,
        botName: 'Rule Updater Bot',
        homeDir: path.join(botsDir, botId),
      })
      expect(roToolSet.readOnlyTools).not.toContain('update_rule')
      expect(roToolSet.readOnlyTools).toContain('list_rules')

      const roBackend = createPiBackend({
        agentDir: () => path.join(userDataDir, 'agent-runtime'),
        initialSettings: {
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
      })
      try {
        const roSession = await roBackend.createChatSession({
          cwd: path.join(botsDir, botId),
          preferredModel: { provider: 'custom-standin', id: 'knowledge-standin' },
          includeGitTool: false,
          toolSet: roToolSet,
          customTools: roToolSet.customTools,
          readOnly: true,
          beforeToolCall: async () => undefined,
        })
        try {
          await new Promise<void>((resolve, reject) => {
            const unsub = roSession.subscribe((ev) => {
              if (ev.type === 'settled') {
                unsub()
                resolve()
              }
            })
            roSession.prompt('Read-only update_rule check').catch(reject)
          })
        } finally {
          roSession.dispose()
        }
      } finally {
        roBackend.shutdown()
      }
      expect(readOnlyToolNames).not.toContain('update_rule')
      expect(readOnlyToolNames).toContain('list_rules')
      expect(roDb.listRules(botId).find((r) => r.id === originalNpmRow.id)?.content).toBe(
        'Use pnpm for all workspace scripts',
      )
    } finally {
      roDb.close()
    }
  })
})
