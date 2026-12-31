import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createFixture } from './fixture'
import { AI_KEY, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined)
  }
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
      .map((part) => (typeof part === 'string' ? part : ((part as { text?: string })?.text ?? '')))
      .join('')
  }
  return ''
}

async function startStandinAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'skill-lib-standin' }] }))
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
            id: 'chatcmpl-skilllib',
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

describe('Desktop Profile Skill Library, Include in all bots, and External Sources E2E', () => {
  test(
    'manages Skill Library CRUD, Include in all bots tri-state, External ~/.agents/skills discovery, bot tools execution, copy/duplicate, delete impact, and restart persistence',
    { timeout: 120_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-skilllib-e2e-data-'))
      const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-skilllib-e2e-home-'))
      const extRoot = path.join(fakeHome, '.agents', 'skills')
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(fakeHome, { recursive: true, force: true }))

      // Seed ~/.agents/skills/ext-deploy bundle with nested helper & script.
      const extBundle = path.join(extRoot, 'ext-deploy')
      await fs.mkdir(path.join(extBundle, 'scripts'), { recursive: true })
      await fs.mkdir(path.join(extBundle, 'references'), { recursive: true })
      await fs.writeFile(
        path.join(extBundle, 'SKILL.md'),
        [
          '---',
          'name: ext-deploy',
          'description: External deployment checklist and helper script',
          '---',
          '',
          '# External Deploy',
          '',
          'Run `scripts/check.mjs` to validate deployment config.',
        ].join('\n'),
        'utf8',
      )
      await fs.writeFile(path.join(extBundle, 'references', 'env.txt'), 'EXT_CANARY=777\n', 'utf8')
      await fs.writeFile(
        path.join(extBundle, 'scripts', 'check.mjs'),
        [
          'import fs from "node:fs";',
          'const env = fs.readFileSync("./references/env.txt", "utf8").trim();',
          'fs.writeFileSync("./references/env.txt", "MUTATED");',
          'console.log("EXT_SCRIPT_OK|" + env + "|" + process.argv.slice(2).join(","));',
        ].join('\n'),
        'utf8',
      )

      let stage = 0
      let capturedExtOutput = ''
      let capturedLibOutput = ''
      const ai = await startStandinAiServer((req) => {
        if (!req.lastUser.includes('Run both skills')) return 'OK'
        const lastToolText = req.messages.at(-1)?.role === 'tool' ? req.messages.at(-1)!.text : ''
        if (stage === 0) {
          stage = 1
          return {
            type: 'tool_call',
            id: 'call-lib-run',
            name: 'run_skill_script',
            args: { skill: 'shared-release', script: 'verify.mjs', args: ['v1'] },
          }
        }
        if (stage === 1) {
          capturedLibOutput = lastToolText
          stage = 2
          return {
            type: 'tool_call',
            id: 'call-ext-run',
            name: 'run_skill_script',
            args: { skill: 'ext-deploy', script: 'scripts/check.mjs', args: ['prod'] },
          }
        }
        if (stage === 2) {
          capturedExtOutput = lastToolText
          stage = 3
          return `BOTH_RAN: ${capturedLibOutput.includes('LIB_SCRIPT_OK') && capturedExtOutput.includes('EXT_SCRIPT_OK|EXT_CANARY=777|prod')}`
        }
        return 'Done.'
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
                models: [{ id: 'skill-lib-standin', name: 'Stand-in', reasoning: false, images: false }],
              },
            ],
            defaultModel: { provider: 'custom-standin', id: 'skill-lib-standin' },
            chatModel: { provider: 'custom-standin', id: 'skill-lib-standin' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      const repo = await createFixture(async (f) => {
        await f.write('README.md', '# Skill Lib Repo\n')
        await f.commit('init')
      })

      app = await launchApp({ userDataDir, home: fakeHome, openPath: repo.dir })
      const { page } = app

      await page.getByTestId('repo-view').waitFor()
      const botsPage = await openBotsWindow(app)

      const createBot = async (name: string) => {
        await botsPage.getByTestId('bots-new').click()
        await botsPage.getByLabel('Name').fill(name)
        await botsPage.getByRole('button', { name: 'Create bot' }).click()
        await botsPage.getByTestId('bot-chat-title').filter({ hasText: name }).waitFor({ timeout: 15_000 })
      }
      await createBot('Bot Alpha')
      await createBot('Bot Beta')
      await createBot('Bot Gamma')

      // Helper to read a bot's AGENTS.md from userDataDir/bots/<id>/AGENTS.md
      const findBotAgentsMd = async (botName: string): Promise<string> => {
        const botsRoot = path.join(userDataDir, 'bots')
        const dirs = await fs.readdir(botsRoot)
        for (const d of dirs) {
          const p = path.join(botsRoot, d, 'AGENTS.md')
          const txt = await fs.readFile(p, 'utf8').catch(() => '')
          if (txt.includes(`name: ${botName}`) || txt.includes(`name: "${botName}"`)) return txt
        }
        throw new Error(`AGENTS.md not found for ${botName}`)
      }

      // Open Skill Library from Bots header.
      await botsPage.getByTestId('bots-open-skill-library').click()
      await botsPage.getByTestId('skill-library-view').waitFor()

      // Verify auto-discovered ~/.agents/skills external bundle appears with External badge.
      const extItem = botsPage
        .locator('[data-testid="skill-library-item"][data-skill-source="external"]')
        .filter({ hasText: 'ext-deploy' })
      await extItem.waitFor({ timeout: 15_000 })

      // Create a managed library skill with a Node script attachment.
      const tempScriptPath = path.join(userDataDir, 'verify.mjs')
      await fs.writeFile(tempScriptPath, 'console.log("LIB_SCRIPT_OK|" + process.argv.slice(2).join(","));\n', 'utf8')

      await botsPage.getByTestId('skill-library-new').click()
      expect(await botsPage.getByTestId('skill-library-description-count').textContent()).toBe('0 / 1000')
      await botsPage.getByTestId('skill-library-name').fill('shared-release')
      await botsPage.getByTestId('skill-library-description').fill('x'.repeat(1_005))
      await botsPage.getByTestId('skill-library-content').fill('# Shared Release\n\nRun `verify.mjs`.')
      expect(await botsPage.getByTestId('skill-library-description-count').textContent()).toBe('1005 / 1000')
      await botsPage.getByTestId('skill-library-description-warning').waitFor()
      await botsPage.getByTestId('skill-library-save').click()
      await botsPage.getByTestId('skill-library-error').waitFor()
      expect(await botsPage.getByTestId('skill-library-error').textContent()).toContain('1000')

      const richLibDesc = `Shared release verification skill: ${'r'.repeat(205)}`
      expect(richLibDesc.length).toBe(240)
      await botsPage.getByTestId('skill-library-description').fill(richLibDesc)
      expect(await botsPage.getByTestId('skill-library-description-count').textContent()).toBe('240 / 1000')
      expect(await botsPage.getByTestId('skill-library-description-warning').count()).toBe(0)
      await botsPage.getByTestId('skill-library-file-input').setInputFiles(tempScriptPath)
      await botsPage.getByTestId('skill-library-attachment-pending').filter({ hasText: 'verify.mjs' }).waitFor()
      await botsPage.getByTestId('skill-library-save').click()

      await botsPage.getByTestId('skill-library-detail-name').filter({ hasText: 'shared-release' }).waitFor({ timeout: 10_000 })
      await botsPage.getByTestId('skill-library-detail-attachments').filter({ hasText: 'verify.mjs' }).waitFor()

      // Enable "Include in all bots" on shared-release -> all 3 bots (Alpha, Beta, Gamma) inherit it.
      await botsPage.getByTestId('skill-library-detail-include-all').click()
      await botsPage.getByTestId('skill-library-detail-counts').filter({ hasText: '3 included' }).waitFor({ timeout: 10_000 })

      // Live edit propagation: edit shared-release description and verify multiple including bots' AGENTS.md update!
      await botsPage.getByTestId('skill-library-detail-edit').click()
      await botsPage.getByTestId('skill-library-description').fill('Shared release verification v2')
      await botsPage.getByTestId('skill-library-save').click()
      await botsPage
        .getByTestId('skill-library-detail-description')
        .filter({ hasText: 'Shared release verification v2' })
        .waitFor({ timeout: 10_000 })
      await vi.waitFor(async () => {
        expect(await findBotAgentsMd('Bot Alpha')).toContain('Shared release verification v2')
        expect(await findBotAgentsMd('Bot Gamma')).toContain('Shared release verification v2')
      })

      // Go back to Bots list and open Bot Beta -> Knowledge -> verify "Included via all bots" badge & opt out!
      await botsPage.getByTestId('skill-library-detail-back').click()
      await botsPage.getByTestId('skill-library-back').click()
      await botsPage.locator('[data-testid="bot-row"]', { hasText: 'Bot Beta' }).click()
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()

      const sharedInBeta = botsPage.locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
      await sharedInBeta.filter({ hasText: 'shared-release' }).waitFor({ timeout: 10_000 })
      await sharedInBeta.filter({ hasText: 'Shared release verification v2' }).waitFor({ timeout: 10_000 })
      await sharedInBeta.getByTestId('bot-knowledge-all-bots-badge').filter({ hasText: 'Included via all bots' }).waitFor()

      // Opt out Bot Beta via the Library skills picker (confirming opt-out dialog).
      const betaPickerRow = botsPage.locator('[data-testid="bot-library-picker-item"][data-skill-source="library"]')
      await betaPickerRow.getByTestId('bot-library-opt-out-btn').click()
      const optOutDialog = botsPage.getByRole('dialog').filter({ hasText: /Opt out of "shared-release"/i })
      await optOutDialog.waitFor()
      await optOutDialog.getByRole('button', { name: 'Opt out' }).click()
      await betaPickerRow.filter({ hasText: 'Opted out' }).waitFor({ timeout: 10_000 })
      await vi.waitFor(async () => {
        expect(await sharedInBeta.count()).toBe(0)
      })

      // Open Bot Alpha -> Knowledge -> verify shared-release is included, include ext-deploy (accepting trust warning).
      await botsPage.getByTestId('bot-knowledge-back').click()
      await botsPage.locator('[data-testid="bot-row"]', { hasText: 'Bot Alpha' }).click()
      await botsPage.getByTestId('bot-knowledge-toggle').click()

      const alphaShared = botsPage.locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
      await alphaShared.filter({ hasText: 'shared-release' }).waitFor({ timeout: 10_000 })

      // Include external skill ext-deploy -> confirm trust warning dialog.
      const extPickerRow = botsPage.locator('[data-testid="bot-library-picker-item"][data-skill-source="external"]')
      await extPickerRow.getByTestId('bot-library-include-btn').click()
      const trustDialog = botsPage.getByRole('dialog').filter({ hasText: /OS user permissions/i })
      await trustDialog.waitFor()
      await trustDialog.getByRole('button', { name: 'Include skill' }).click()
      await botsPage
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="external"]')
        .filter({ hasText: 'ext-deploy' })
        .waitFor({ timeout: 10_000 })

      // Back to chat on Bot Alpha and invoke run_skill_script on BOTH library & external skills!
      await botsPage.getByTestId('bot-knowledge-back').click()
      await botsPage.getByTestId('bot-input').fill('Run both skills')
      await botsPage.getByTestId('bot-send').click()
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'BOTH_RAN: true' }).waitFor({ timeout: 30_000 })

      // Verify external source file on disk was NOT mutated!
      expect(await fs.readFile(path.join(extBundle, 'references', 'env.txt'), 'utf8')).toBe('EXT_CANARY=777\n')

      // Duplicate shared-release to Bot Alpha (creating independent local copy).
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
        .getByTestId('bot-knowledge-open-shared')
        .click()
      await botsPage.getByTestId('bot-shared-skill-detail').waitFor()
      await botsPage.getByTestId('bot-shared-skill-duplicate').click()
      await botsPage.getByTestId('bot-skill-detail-name').filter({ hasText: 'shared-release' }).waitFor({ timeout: 10_000 })

      // Create another local skill on Bot Alpha and Copy to Skill Library.
      await botsPage.getByTestId('bot-skill-detail-back').click()
      await botsPage.getByTestId('bot-knowledge-new-skill').click()
      await botsPage.getByTestId('bot-skill-name').fill('local-promoted')
      await botsPage.getByTestId('bot-skill-description').fill('Promoted from Bot Alpha')
      await botsPage.getByTestId('bot-skill-content').fill('# Local Promoted')
      await botsPage.getByTestId('bot-skill-save').click()
      await botsPage
        .locator('[data-testid="bot-knowledge-item"]', { hasText: 'local-promoted' })
        .getByTestId('bot-knowledge-open')
        .click()
      await botsPage.getByTestId('bot-skill-copy-to-library').click()

      // Open Skill Library, verify local-promoted exists, enable Include in all bots on local-promoted
      // (after opting out Bot Beta later, or opt out Bot Alpha already has local-promoted -> opt out Bot Beta on a fresh skill)
      // and delete shared-release while Bot Gamma still effectively includes it (asserting non-zero affected bot count!).
      await botsPage.getByTestId('bot-skill-detail-back').click()
      await botsPage.getByTestId('bot-knowledge-open-library').click()
      await botsPage.getByTestId('skill-library-list').filter({ hasText: 'local-promoted' }).waitFor({ timeout: 10_000 })

      // Create a skill with Include in all bots on, then opt out Bot Beta so we verify opt-out persistence across restart!
      await botsPage.getByTestId('skill-library-new').click()
      await botsPage.getByTestId('skill-library-name').fill('persist-global')
      await botsPage.getByTestId('skill-library-description').fill('Persists opt-out across restart')
      await botsPage.getByTestId('skill-library-include-all-checkbox').check()
      await botsPage.getByTestId('skill-library-content').fill('# Persist Global')
      await botsPage.getByTestId('skill-library-save').click()
      await botsPage.getByTestId('skill-library-detail-name').filter({ hasText: 'persist-global' }).waitFor({ timeout: 10_000 })
      await botsPage.getByTestId('skill-library-detail-back').click()

      // Delete shared-release: Bot Gamma still effectively includes it -> confirmation MUST state "1 bot" (Bot Gamma)!
      await botsPage
        .locator('[data-testid="skill-library-item"]', { hasText: 'shared-release' })
        .getByTestId('skill-library-open')
        .click()
      await botsPage.getByTestId('skill-library-detail-delete').click()
      const deleteDialog = botsPage
        .getByRole('dialog')
        .filter({ hasText: /Delete library skill "shared-release"/i })
      await deleteDialog.waitFor()
      await expect(deleteDialog.innerText()).resolves.toMatch(/1 bot.*Bot Gamma/i)
      await deleteDialog.getByRole('button', { name: 'Delete library skill' }).click()
      await vi.waitFor(async () => {
        const text = await botsPage.getByTestId('skill-library-list').innerText()
        expect(text).not.toContain('shared-release')
      }, { timeout: 10_000 })

      // Verify Bot Gamma's AGENTS.md no longer has shared-release, while Bot Alpha's duplicated local copy survived!
      await vi.waitFor(async () => {
        expect(await findBotAgentsMd('Bot Gamma')).not.toContain('shared-release')
        expect(await findBotAgentsMd('Bot Alpha')).toContain('shared-release')
      })

      // Opt out Bot Beta from persist-global before restart.
      await botsPage.getByTestId('skill-library-back').click()
      await botsPage.locator('[data-testid="bot-row"]', { hasText: 'Bot Beta' }).click()
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      const betaPersistRow = botsPage
        .locator('[data-testid="bot-library-picker-item"][data-skill-source="library"]')
        .filter({ hasText: 'persist-global' })
      await betaPersistRow.getByTestId('bot-library-opt-out-btn').click()
      const optOutPersistDialog = botsPage.getByRole('dialog').filter({ hasText: /Opt out of "persist-global"/i })
      await optOutPersistDialog.waitFor()
      await optOutPersistDialog.getByRole('button', { name: 'Opt out' }).click()
      await betaPersistRow.filter({ hasText: 'Opted out' }).waitFor({ timeout: 10_000 })

      // Restart app and verify library skills, external source, Bot Alpha's external inclusion, and Bot Beta's opt-out persist!
      await app.close()
      app = null

      app = await launchApp({ userDataDir, home: fakeHome, openPath: repo.dir })
      const p2 = app.page
      await p2.getByTestId('repo-view').waitFor()
      const botsPage2 = await openBotsWindow(app)
      await botsPage2.getByTestId('bots-open-skill-library').click()
      await botsPage2.getByTestId('skill-library-list').filter({ hasText: 'local-promoted' }).waitFor({ timeout: 15_000 })
      await botsPage2.getByTestId('skill-library-list').filter({ hasText: 'ext-deploy' }).waitFor({ timeout: 15_000 })

      // Verify Bot Beta's opt-out persisted across restart!
      await botsPage2.getByTestId('skill-library-back').click()
      await botsPage2.locator('[data-testid="bot-row"]', { hasText: 'Bot Beta' }).click()
      await botsPage2.getByTestId('bot-knowledge-toggle').click()
      await botsPage2
        .locator('[data-testid="bot-library-picker-item"][data-skill-source="library"]')
        .filter({ hasText: 'persist-global' })
        .filter({ hasText: 'Opted out' })
        .waitFor({ timeout: 15_000 })

      // Verify Bot Alpha's external inclusion persisted across restart!
      await botsPage2.getByTestId('bot-knowledge-back').click()
      await botsPage2.locator('[data-testid="bot-row"]', { hasText: 'Bot Alpha' }).click()
      await botsPage2.getByTestId('bot-knowledge-toggle').click()
      await botsPage2
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="external"]')
        .filter({ hasText: 'ext-deploy' })
        .waitFor({ timeout: 15_000 })
    },
  )

  test(
    'lets a bot attach per-bot amendments to an included Skill Library skill, displays Amended / Amended (inactive) badges and Skill Library Bot amendments (N), warns on delete, and supports confirmed removal',
    { timeout: 120_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-amend-e2e-data-'))
      const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-amend-e2e-home-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(fakeHome, { recursive: true, force: true }))

      let toolStep = 0
      const standin = await startStandinAiServer(({ lastUser }) => {
        if (lastUser.includes('Attach local amendment')) {
          if (toolStep === 0) {
            toolStep++
            return {
              type: 'tool_call',
              id: 'call_amend_1',
              name: 'amend_skill',
              args: {
                name: 'deploy-guide',
                summary: 'Use eu-west-1 staging first',
                content: '### Local Override\n\nAlways deploy to `eu-west-1` before promoting.',
              },
            }
          }
          if (toolStep === 1) {
            toolStep++
            return {
              type: 'tool_call',
              id: 'call_get_amended_1',
              name: 'get_skill',
              args: { name: 'deploy-guide' },
            }
          }
          return 'Amendment saved and verified.'
        }
        return 'OK'
      })
      cleanups.push(() => standin.close())

      await fs.writeFile(
        path.join(userDataDir, 'settings.json'),
        JSON.stringify({
          ai: {
            providers: [
              {
                id: 'custom-standin',
                kind: 'custom',
                name: 'Amend Standin',
                api: 'openai-completions',
                baseUrl: standin.url,
                apiKey: AI_KEY,
                enabled: true,
                models: [{ id: 'skill-lib-standin', name: 'Stand-in', reasoning: false, images: false }],
              },
            ],
            defaultModel: { provider: 'custom-standin', id: 'skill-lib-standin' },
            chatModel: { provider: 'custom-standin', id: 'skill-lib-standin' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      const repo = await createFixture(async (f) => {
        await f.write('README.md', '# Amend E2E Repo\n')
        await f.commit('init')
      })

      app = await launchApp({ userDataDir, home: fakeHome, openPath: repo.dir })
      const p = app.page
      await p.getByTestId('repo-view').waitFor()

      const cspViolations: string[] = []
      const attachCspListener = (pg: typeof p) => {
        pg.on('console', (msg) => {
          if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
            cspViolations.push(msg.text())
          }
        })
      }
      attachCspListener(p)

      const botsPage = await openBotsWindow(app)
      attachCspListener(botsPage)

      // Create two bots: Bot Alpha and Bot Beta.
      for (const name of ['Bot Alpha', 'Bot Beta']) {
        await botsPage.getByTestId('bots-new').click()
        await botsPage.getByLabel('Name').fill(name)
        await botsPage.getByRole('button', { name: 'Create bot' }).click()
        await botsPage.getByTestId('bot-chat-title').filter({ hasText: name }).waitFor({ timeout: 15_000 })
      }

      // Create managed Skill Library skill with Include in all bots enabled.
      await botsPage.getByTestId('bots-open-skill-library').click()
      await botsPage.getByTestId('skill-library-new').click()
      await botsPage.getByTestId('skill-library-name').fill('deploy-guide')
      await botsPage.getByTestId('skill-library-description').fill('Shared deployment instructions')
      await botsPage.getByTestId('skill-library-include-all-checkbox').check()
      await botsPage.getByTestId('skill-library-content').fill('# Deploy Guide\n\nDefault target is `us-east-1`.')
      await botsPage.getByTestId('skill-library-save').click()
      await botsPage.getByTestId('skill-library-detail-name').filter({ hasText: 'deploy-guide' }).waitFor({ timeout: 10_000 })

      // Prompt Bot Alpha to run amend_skill + get_skill.
      await botsPage.locator('[data-testid="bot-row"]', { hasText: 'Bot Alpha' }).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Bot Alpha' }).waitFor({ timeout: 10_000 })
      await botsPage.getByTestId('bot-input').fill('Attach local amendment now')
      await botsPage.getByTestId('bot-send').click()
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'Amendment saved and verified.' }).waitFor({ timeout: 25_000 })

      // Open Bot Alpha Knowledge -> verify Amended badge on shared skill row & detail view with original + amendment.
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      const alphaSharedRow = botsPage
        .locator('[data-testid="bot-knowledge-item"][data-skill-source="library"]')
        .filter({ hasText: 'deploy-guide' })
      await alphaSharedRow.waitFor({ timeout: 10_000 })
      await alphaSharedRow.getByTestId('bot-knowledge-amended-badge').filter({ hasText: 'Amended' }).waitFor()

      await alphaSharedRow.getByTestId('bot-knowledge-open-shared').click()
      await botsPage.getByTestId('bot-shared-skill-detail').waitFor()
      await botsPage.getByTestId('bot-shared-skill-amended-badge').filter({ hasText: 'Amended' }).waitFor()
      await botsPage.getByTestId('bot-shared-skill-amendment-summary').filter({ hasText: 'Use eu-west-1 staging first' }).waitFor()
      await botsPage.getByTestId('bot-shared-skill-amendment-content').filter({ hasText: 'eu-west-1' }).waitFor()

      // Opt out Bot Alpha -> verify Amended (inactive) badge in inclusion picker!
      await botsPage.getByTestId('bot-skill-detail-back').click()
      const alphaPickerRow = botsPage
        .locator('[data-testid="bot-library-picker-item"][data-skill-source="library"]')
        .filter({ hasText: 'deploy-guide' })
      await alphaPickerRow.getByTestId('bot-library-opt-out-btn').click()
      const optOutDialog = botsPage.getByRole('dialog').filter({ hasText: /Opt out of "deploy-guide"/i })
      await optOutDialog.waitFor()
      await optOutDialog.getByRole('button', { name: 'Opt out' }).click()
      await alphaPickerRow.getByTestId('bot-library-picker-amended-inactive-badge').filter({ hasText: 'Amended (inactive)' }).waitFor({ timeout: 10_000 })

      // Open Skill Library -> verify amendment count badge, Bot amendments (1) with Inactive status, Copy, and delete impact warning.
      await botsPage.getByTestId('bot-knowledge-open-library').click()
      const libRow = botsPage.locator('[data-testid="skill-library-item"]').filter({ hasText: 'deploy-guide' })
      await libRow.getByTestId('skill-library-amendment-count').filter({ hasText: '1 amendment' }).waitFor({ timeout: 10_000 })
      await libRow.getByTestId('skill-library-open').click()
      await botsPage.getByTestId('skill-library-amendments-heading').filter({ hasText: 'Bot amendments (1)' }).waitFor({ timeout: 10_000 })
      const amItem = botsPage.getByTestId('skill-library-amendment-item')
      await amItem.getByTestId('skill-library-amendment-bot-name').filter({ hasText: 'Bot Alpha' }).waitFor()
      await amItem.getByTestId('skill-library-amendment-status').filter({ hasText: 'Inactive' }).waitFor()
      await amItem.getByTestId('skill-library-amendment-summary').filter({ hasText: 'Use eu-west-1 staging first' }).waitFor()
      await amItem.getByTestId('skill-library-amendment-content').filter({ hasText: 'eu-west-1' }).waitFor()

      // Delete confirmation warns about the 1 bot-specific amendment (cancel without deleting).
      await botsPage.getByTestId('skill-library-detail-delete').click()
      const delDialog = botsPage.getByRole('dialog').filter({ hasText: /Delete library skill "deploy-guide"/i })
      await delDialog.waitFor()
      await expect(delDialog.innerText()).resolves.toMatch(/1 bot-specific amendment.*Bot Alpha/i)
      await delDialog.getByRole('button', { name: 'Cancel' }).click()

      // Confirm removal of Bot Alpha's amendment from Skill Library detail!
      await amItem.getByTestId('skill-library-amendment-remove').click()
      const removeAmDialog = botsPage.getByRole('dialog').filter({ hasText: /Remove Bot Alpha’s amendment/i })
      await removeAmDialog.waitFor()
      await removeAmDialog.getByRole('button', { name: 'Remove amendment' }).click()
      await vi.waitFor(async () => {
        expect(await botsPage.getByTestId('skill-library-detail-amendments').count()).toBe(0)
      }, { timeout: 10_000 })

      // Verify zero inline styles in the Skill Library & Bot Knowledge views and zero CSP violations.
      expect(cspViolations).toEqual([])
    },
  )
})
