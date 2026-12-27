import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openSqliteConnection } from '../src/main/db/sqlite'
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

    // Skill appears in Knowledge panel (6 items total: 5 rules + 1 skill) and in AGENTS.md ## Skills catalog (without instructions or attachment list).
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    const agentsAfterSkillCreate = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterSkillCreate).toContain('## Skills\n\n- deploy-checklist: Safe production deployment checklist\n')
    expect(agentsAfterSkillCreate).not.toContain('Run canary smoke test')
    expect(agentsAfterSkillCreate).not.toContain('deploy-notes.txt')

    // Filter chips: Skills shows only deploy-checklist, Rules shows only rules.
    await page.getByTestId('bot-knowledge-filter-skill').click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(1)
    expect(await page.getByTestId('bot-knowledge-skill-name').textContent()).toBe('deploy-checklist')
    expect(await page.getByTestId('bot-knowledge-att-count').textContent()).toContain('1')

    // Edit the skill description and verify saving an edit returns to the rendered detail view.
    const deployRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'deploy-checklist' })
    await deployRow.getByTestId('bot-knowledge-menu').click()
    await page.getByRole('menuitem', { name: 'Edit' }).click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-attachment-item').filter({ hasText: 'deploy-notes.txt' }).waitFor()
    await page.getByTestId('bot-skill-description').fill('Updated production deploy checklist')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    await page.getByTestId('bot-skill-detail').waitFor()
    await expect
      .poll(async () => await page.getByTestId('bot-skill-detail-description').textContent())
      .toBe('Updated production deploy checklist')
    await page.getByTestId('bot-skill-detail-back').click()
    await page.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    await expect
      .poll(async () => await page.getByTestId('bot-knowledge-description').first().textContent())
      .toBe('Updated production deploy checklist')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(
      '## Skills\n\n- deploy-checklist: Updated production deploy checklist\n',
    )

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
    const agentsAfterBotSkill = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterBotSkill).toContain('- bug-triage: Triage incoming GitHub issues consistently')
    expect(agentsAfterBotSkill).toContain('- deploy-checklist: Updated production deploy checklist')
    expect(agentsAfterBotSkill).not.toContain('Check reproduction steps')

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
    const agentsAfterSkillDelete = await fs.readFile(agentsMdPath, 'utf8')
    expect(agentsAfterSkillDelete).not.toContain('deploy-checklist')
    expect(agentsAfterSkillDelete).toContain('- bug-triage: Triage incoming GitHub issues consistently')
    await page.getByTestId('bot-attachments-toggle').click()
    await page.getByTestId('bot-attachments-view').waitFor()
    await page.getByText('No attachments yet').waitFor()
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
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()

    // Create two bots so we can verify bot switching resets skill detail state cleanly.
    await page.getByTestId('bots-new').click()
    await page.getByLabel('Name').fill('Other Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Other Bot' }).waitFor()
    await page.getByTestId('bot-back').click()

    await page.getByTestId('bots-new').click()
    await page.getByLabel('Name').fill('Skill Detail Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Skill Detail Bot' }).waitFor()

    // Seed 5 rules so adding 2 skills creates > 5 total items (testing Show more preservation).
    await page.getByTestId('bot-input').fill('Seed 5 rules')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Seeded 5 rules.' }).waitFor()

    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')

    // --- Full-height skill editor layout checks (New skill) ---
    await page.getByTestId('bot-knowledge-new-skill').click()
    await page.getByTestId('bot-skill-editor').waitFor()

    // No fixed rows={8} cap on the instructions textarea.
    expect(await page.getByTestId('bot-skill-content').getAttribute('rows')).toBeNull()

    const newEditorMetrics = await page.evaluate(() => {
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
    await page.getByTestId('bot-skill-name').fill('Invalid_Name')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-error').waitFor()
    expect(await page.getByTestId('bot-skill-editor').isVisible()).toBe(true)

    // Cancel discards unsaved new skill.
    await page.getByTestId('bot-skill-cancel').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    expect(await page.getByTestId('bot-knowledge-count').textContent()).toBe('5 items')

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

    await page.getByTestId('bot-knowledge-new-skill').click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-name').fill('release-guide')
    await page.getByTestId('bot-skill-description').fill('End-to-end release playbook with checklists')
    await page.getByTestId('bot-skill-content').fill(richMarkdown)
    await page.getByTestId('bot-skill-file-input').setInputFiles(attachmentPath)
    await page.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'guide-notes.txt' }).waitFor()

    const longDocMetrics = await page.evaluate(() => {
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

    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    // Create a second skill without attachments.
    await page.getByTestId('bot-knowledge-new-skill').click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-name').fill('quick-note')
    await page.getByTestId('bot-skill-description').fill('Compact note skill without attachments')
    await page.getByTestId('bot-skill-content').fill('## Quick Note\n\n- Keep things simple')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('7 items')

    // --- Rule rows remain compact and non-clickable ---
    const ruleRow = page.locator('[data-testid="bot-knowledge-item"][data-knowledge-kind="rule"]').first()
    expect(await ruleRow.getByTestId('bot-knowledge-open').count()).toBe(0)
    await ruleRow.getByTestId('bot-knowledge-content').click()
    expect(await page.getByTestId('bot-skill-detail').count()).toBe(0)
    await ruleRow.getByTestId('bot-knowledge-menu').click()
    expect(await page.getByRole('menuitem', { name: 'View' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Edit' }).count()).toBe(0)
    expect(await page.getByRole('menuitem', { name: 'Remove' }).count()).toBe(1)
    await page.keyboard.press('Escape')

    // --- Open skill by row click and verify rendered Markdown, metadata, attachments, and safety ---
    const releaseRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'release-guide' })
    await releaseRow.getByTestId('bot-knowledge-open').click()
    await page.getByTestId('bot-skill-detail').waitFor()

    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')
    expect(await page.getByTestId('bot-skill-detail-description').textContent()).toBe(
      'End-to-end release playbook with checklists',
    )
    expect(await page.getByTestId('bot-skill-detail-back').textContent()).toContain('Back to Knowledge')

    // Linked attachments shown with name, size, and actions.
    const detailAttachment = page.getByTestId('bot-skill-detail-attachment')
    expect(await detailAttachment.count()).toBe(1)
    expect(await detailAttachment.textContent()).toContain('guide-notes.txt')
    expect(await detailAttachment.textContent()).toContain('40 B')
    expect(await page.getByTestId('bot-skill-detail-attachment-reveal').count()).toBe(1)
    expect(await page.getByTestId('bot-skill-detail-attachment-open').count()).toBe(1)

    // Rendered Markdown elements (not raw syntax).
    const detailContent = page.getByTestId('bot-skill-detail-content')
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
    expect(await page.evaluate(() => (window as unknown as { __skillXss?: boolean }).__skillXss)).toBeUndefined()
    expect(cspErrors).toEqual([])

    const detailOverflowX = await page.evaluate(() => {
      const detail = document.querySelector<HTMLElement>('[data-testid="bot-skill-detail"]')!
      return detail.scrollWidth - detail.clientWidth
    })
    expect(detailOverflowX).toBeLessThanOrEqual(1)

    // --- Back to Knowledge preserves filter, search, and expanded state ---
    await page.getByTestId('bot-skill-detail-back').click()
    await page.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })

    // Verify Show more expanded state is preserved across detail round-trip.
    await page.getByTestId('bot-knowledge-show-more').click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(7)
    const quickRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'quick-note' })
    await quickRow.getByTestId('bot-knowledge-open').click()
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    // Attachments section omitted when skill has no linked attachments.
    expect(await page.getByTestId('bot-skill-detail-attachments').count()).toBe(0)
    await page.getByTestId('bot-skill-detail-back').click()
    expect(await page.getByTestId('bot-knowledge-item').count()).toBe(7)
    expect(await page.getByTestId('bot-knowledge-show-more').textContent()).toBe('Show less')

    // Verify Skills filter + search query preserved when opening via `…` -> View menu.
    await page.getByTestId('bot-knowledge-filter-skill').click()
    await page.getByTestId('bot-knowledge-search').fill('release')
    await expect.poll(async () => await page.getByTestId('bot-knowledge-item').count()).toBe(1)

    await page.getByTestId('bot-knowledge-item').first().getByTestId('bot-knowledge-menu').click()
    await page.getByRole('menuitem', { name: 'View' }).click()
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')

    await page.getByTestId('bot-skill-detail-back').click()
    await page.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    expect(await page.getByTestId('bot-knowledge-filter-skill').getAttribute('aria-selected')).toBe('true')
    expect(await page.getByTestId('bot-knowledge-search').inputValue()).toBe('release')

    // Clear search and test keyboard accessibility (Enter and Space on skill row trigger).
    await page.getByTestId('bot-knowledge-search').fill('')
    await expect.poll(async () => await page.getByTestId('bot-knowledge-item').count()).toBe(2)

    const quickTrigger = page
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'quick-note' })
      .getByTestId('bot-knowledge-open')
    await quickTrigger.focus()
    await page.keyboard.press('Enter')
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    await page.getByTestId('bot-skill-detail-back').click()

    await quickTrigger.focus()
    await page.keyboard.press('Space')
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('quick-note')
    await page.getByTestId('bot-skill-detail-back').click()

    // --- Edit from detail: validation, cancel, and save returning to rendered detail ---
    await page
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide' })
      .getByTestId('bot-knowledge-open')
      .click()
    await page.getByTestId('bot-skill-detail').waitFor()
    await page.getByTestId('bot-skill-detail-edit').click()
    await page.getByTestId('bot-skill-editor').waitFor()

    // Full-height editor check on edit mode as well.
    const editMetrics = await page.evaluate(() => {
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
    await page.getByTestId('bot-skill-content').fill('   ')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-error').waitFor()
    expect(await page.getByTestId('bot-skill-editor').isVisible()).toBe(true)

    // Cancel returns to detail without saving.
    await page.getByTestId('bot-skill-cancel').click()
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide')
    await page.getByTestId('bot-skill-detail-content').locator('h1').filter({ hasText: 'Release Guide' }).waitFor()

    // Edit again: rename skill, update Markdown content, remove attachment, save -> returns to updated detail.
    await page.getByTestId('bot-skill-detail-edit').click()
    await page.getByTestId('bot-skill-editor').waitFor()
    await page.getByTestId('bot-skill-name').fill('release-guide-v2')
    await page.getByTestId('bot-skill-description').fill('Updated v2 release playbook')
    await page.getByTestId('bot-skill-content').fill('# Release Guide v2\n\n- Updated step one\n- Updated step two')
    await page.getByTestId('bot-skill-attachment-remove').click()
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-name').textContent()).toBe('release-guide-v2')
    expect(await page.getByTestId('bot-skill-detail-description').textContent()).toBe('Updated v2 release playbook')
    await page.getByTestId('bot-skill-detail-content').locator('h1').filter({ hasText: 'Release Guide v2' }).waitFor()
    await expect.poll(async () => await page.getByTestId('bot-skill-detail-attachments').count()).toBe(0)

    // --- Subview and bot switching reset detail cleanly (no stale detail) ---
    await page.getByTestId('bot-attachments-toggle').click()
    await page.getByTestId('bot-attachments-view').waitFor()
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    expect(await page.getByTestId('bot-skill-detail').count()).toBe(0)

    await page
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide-v2' })
      .getByTestId('bot-knowledge-open')
      .click()
    await page.getByTestId('bot-skill-detail').waitFor()

    // Switch to Other Bot and confirm its Knowledge panel starts cleanly on the empty list.
    await page.getByTestId('bot-back').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Other Bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Other Bot' }).waitFor()
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    expect(await page.getByTestId('bot-skill-detail').count()).toBe(0)
    expect(await page.getByTestId('bot-knowledge-count').textContent()).toBe('0 items')

    // Return to Skill Detail Bot and verify Remove confirmation flow from detail view.
    await page.getByTestId('bot-back').click()
    await page.getByTestId('bot-row').filter({ hasText: 'Skill Detail Bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Skill Detail Bot' }).waitFor()
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await page
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-guide-v2' })
      .getByTestId('bot-knowledge-open')
      .click()
    await page.getByTestId('bot-skill-detail').waitFor()

    // Cancel confirmation stays on detail view.
    await page.getByTestId('bot-skill-detail-remove').click()
    const cancelDialog = page.getByRole('dialog', { name: 'Remove skill?' })
    await cancelDialog.waitFor()
    await cancelDialog.getByRole('button', { name: 'Cancel' }).click()
    expect(await page.getByTestId('bot-skill-detail').isVisible()).toBe(true)

    // Confirm removal deletes skill and returns to Knowledge list.
    await page.getByTestId('bot-skill-detail-remove').click()
    const confirmDialog = page.getByRole('dialog', { name: 'Remove skill?' })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Remove skill' }).click()
    await page.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    await expect.poll(async () => await page.getByTestId('bot-knowledge-count').textContent()).toBe('6 items')
    expect(
      await page.getByTestId('bot-knowledge-item').filter({ hasText: 'release-guide-v2' }).count(),
    ).toBe(0)
  })

  test('renders bounded ## Skills catalog in AGENTS.md and model context without list_skills, enforces 200-char editor counter/warnings and legacy retention, and updates on bot add_skill/remove_skill', async () => {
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
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()

    await page.getByTestId('bots-new').click()
    await page.getByLabel('Name').fill('Catalog Bot')
    await page.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Catalog Bot' }).waitFor()

    const botsDir = path.join(userDataDir, 'bots')
    const [botId] = await fs.readdir(botsDir)
    const agentsMdPath = path.join(botsDir, botId, 'AGENTS.md')

    // Initially no skills -> ## Skills section omitted, guidance points to ## Skills and not "never listed".
    const initialAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(initialAgents).not.toContain('\n## Skills\n')
    expect(initialAgents).not.toContain('never listed in this file')
    expect(initialAgents).toContain('listed under `## Skills`')

    // Open Knowledge -> New skill: verify live character counter & 200-char rejection.
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await page.getByTestId('bot-knowledge-new-skill').click()
    await page.getByTestId('bot-skill-editor').waitFor()

    expect(await page.getByTestId('bot-skill-description-count').textContent()).toBe('0 / 200')
    expect(await page.getByTestId('bot-skill-description-warning').count()).toBe(0)

    await page.getByTestId('bot-skill-name').fill('release-playbook')
    const tooLongDesc = 'x'.repeat(205)
    await page.getByTestId('bot-skill-description').fill(tooLongDesc)
    await page.getByTestId('bot-skill-content').fill('CANARY-PLAYBOOK-STEP: verify release build')

    expect(await page.getByTestId('bot-skill-description-count').textContent()).toBe('205 / 200')
    await page.getByTestId('bot-skill-description-warning').waitFor()
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-error').waitFor()
    expect(await page.getByTestId('bot-skill-error').textContent()).toContain('200')
    expect(await page.getByTestId('bot-skill-editor').isVisible()).toBe(true)
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('release-playbook')

    // Shorten to <=200 chars -> warning clears, save succeeds, AGENTS.md updates immediately.
    const conciseDesc = 'Verify release builds, changelog entries, and canary rollout steps'
    await page.getByTestId('bot-skill-description').fill(conciseDesc)
    expect(await page.getByTestId('bot-skill-description-count').textContent()).toBe(`${conciseDesc.length} / 200`)
    expect(await page.getByTestId('bot-skill-description-warning').count()).toBe(0)
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

    const afterCreateAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterCreateAgents).toContain(`## Skills\n\n- release-playbook: ${conciseDesc}\n`)
    expect(afterCreateAgents).not.toContain('CANARY-PLAYBOOK-STEP')

    // Return to chat: verify model request context includes ## Skills entry without calling list_skills.
    await page.getByTestId('bot-knowledge-back').click()
    await page.getByTestId('bot-input').fill('Use the release skill directly')
    await page.getByTestId('bot-input').press('Enter')
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Loaded release-playbook directly from AGENTS.md catalog.' })
      .waitFor()
    expect(capturedCatalogSystemPrompt).toContain('## Skills')
    expect(capturedCatalogSystemPrompt).toContain(`- release-playbook: ${conciseDesc}`)
    expect(capturedCatalogSystemPrompt).not.toContain('CANARY-PLAYBOOK-STEP')
    expect(directTurnTools).toEqual(['get_skill'])

    // Bot add_skill updates AGENTS.md; bot remove_skill removes it from AGENTS.md.
    await page.getByTestId('bot-input').fill('Add bot-managed skill')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Saved incident-triage skill.' }).waitFor()
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(
      '- incident-triage: Guide severity classification and escalation for incidents',
    )

    await page.getByTestId('bot-input').fill('Remove bot-managed skill')
    await page.getByTestId('bot-input').press('Enter')
    await page.getByTestId('bot-message-assistant').filter({ hasText: 'Removed incident-triage skill.' }).waitFor()
    const afterBotRemove = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterBotRemove).not.toContain('incident-triage')
    expect(afterBotRemove).toContain(`- release-playbook: ${conciseDesc}`)

    // Edit/rename and delete in UI update AGENTS.md.
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    await page
      .getByTestId('bot-knowledge-item')
      .filter({ hasText: 'release-playbook' })
      .getByTestId('bot-knowledge-open')
      .click()
    await page.getByTestId('bot-skill-detail-edit').click()
    await page.getByTestId('bot-skill-name').fill('release-playbook-v2')
    await page.getByTestId('bot-skill-description').fill('Updated v2 release verification steps')
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-detail').waitFor()
    const afterRenameAgents = await fs.readFile(agentsMdPath, 'utf8')
    expect(afterRenameAgents).toContain('## Skills\n\n- release-playbook-v2: Updated v2 release verification steps\n')
    expect(afterRenameAgents).not.toContain('release-playbook:')

    await page.getByTestId('bot-skill-detail-remove').click()
    const confirmDelete = page.getByRole('dialog', { name: 'Remove skill?' })
    await confirmDelete.waitFor()
    await confirmDelete.getByRole('button', { name: 'Remove skill' }).click()
    await page.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
    expect(await fs.readFile(agentsMdPath, 'utf8')).not.toContain('\n## Skills\n')

    // Close app, seed a legacy >200-char skill + 51 additional skills in bots.sqlite (52 total -> overflow of 2),
    // then relaunch to verify startup retention, overflow note, editor legacy warning, rejection, and fix-on-save.
    await app.close()
    app = null

    const legacyDesc = `Legacy stored summary over 200 characters: ${'L'.repeat(197)}`
    expect(legacyDesc.length).toBe(240)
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
      // Insert legacy >200-char skill with newest timestamp so it appears first in AGENTS.md and Knowledge list.
      insertStmt.run(botId, 'legacy-long-skill', legacyDesc, '# Legacy Skill\n\nStill readable.', 99_999, 99_999, 99_999)
      db.exec("INSERT INTO bot_knowledge_fts(bot_knowledge_fts) VALUES('rebuild');")
    } finally {
      db.close()
    }

    app = await launchApp({ userDataDir })
    page = app.page

    await page.getByTestId('welcome-view').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-pane').waitFor()

    // Startup refresh rendered 50 whole skills (including the full legacy >200-char description) + overflow of 2.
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
    await page.getByTestId('bot-row').filter({ hasText: 'Catalog Bot' }).click()
    await page.getByTestId('bot-chat-title').filter({ hasText: 'Catalog Bot' }).waitFor()
    await page.getByTestId('bot-knowledge-toggle').click()
    await page.getByTestId('bot-knowledge-view').waitFor()
    const legacyRow = page.getByTestId('bot-knowledge-item').filter({ hasText: 'legacy-long-skill' })
    await legacyRow.waitFor()
    expect(await legacyRow.getByTestId('bot-knowledge-description').textContent()).toBe(legacyDesc)

    await legacyRow.getByTestId('bot-knowledge-open').click()
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-description').textContent()).toBe(legacyDesc)

    // Opening in editor shows immediate legacy >200 warning and blocks save until shortened.
    await page.getByTestId('bot-skill-detail-edit').click()
    await page.getByTestId('bot-skill-editor').waitFor()
    expect(await page.getByTestId('bot-skill-description-count').textContent()).toBe('240 / 200')
    const legacyWarning = page.getByTestId('bot-skill-description-warning')
    await legacyWarning.waitFor()
    expect(await legacyWarning.textContent()).toContain('200')

    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-error').waitFor()
    expect(await page.getByTestId('bot-skill-error').textContent()).toContain('200')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain(`- legacy-long-skill: ${legacyDesc}`)

    // Shortening the legacy description clears the warning, saves cleanly, and updates AGENTS.md.
    await page.getByTestId('bot-skill-description').fill('Shortened legacy skill summary')
    expect(await page.getByTestId('bot-skill-description-count').textContent()).toBe('30 / 200')
    expect(await page.getByTestId('bot-skill-description-warning').count()).toBe(0)
    await page.getByTestId('bot-skill-save').click()
    await page.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })
    await page.getByTestId('bot-skill-detail').waitFor()
    expect(await page.getByTestId('bot-skill-detail-description').textContent()).toBe('Shortened legacy skill summary')
    expect(await fs.readFile(agentsMdPath, 'utf8')).toContain('- legacy-long-skill: Shortened legacy skill summary')
  })
})
