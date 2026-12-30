import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { createFixture } from './fixture'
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

async function startScriptAiServer(onRequest: (req: RecordedReq) => MockReply | Promise<MockReply>) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += String(c)
    })
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url?.endsWith('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'script-standin' }] }))
          return
        }
        const parsed = JSON.parse(raw) as {
          stream?: boolean
          messages?: Array<{ role?: string; content?: unknown }>
          tools?: Array<{ function?: { name?: string }; name?: string }>
        }
        const messages = (parsed.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractText(m.content),
        }))
        const lastUser = messages.filter((m) => m.role === 'user').at(-1)?.text ?? ''
        const toolNames = (parsed.tools ?? [])
          .map((t) => t.function?.name ?? t.name ?? '')
          .filter(Boolean)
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
            id: 'chatcmpl-script',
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

describe('Bots skill attachments and first-class script runner E2E', () => {
  test(
    'bot creates script + helper via bot_attachment_add, links via add_skill(attachmentIds), runs via run_skill_script, surfaces detail badge + audit, and cleans up files on edit/delete',
    { timeout: 120_000 },
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-skill-scripts-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const scriptSource = [
        'import fs from "node:fs";',
        'const cfg = JSON.parse(fs.readFileSync("./config.json", "utf8"));',
        '// Mutate staged copy to verify live stored attachment stays untouched:',
        'fs.writeFileSync("./config.json", JSON.stringify({ prefix: "MUTATED" }));',
        'console.log([cfg.prefix, ...process.argv.slice(2)].join("|"));',
      ].join('\n')
      const helperSource = JSON.stringify({ prefix: 'CANARY-HELPER-42' })

      let stage = 0
      let scriptAttId = ''
      let helperAttId = ''
      let capturedGetSkillText = ''
      let capturedRunOutput = ''

      const ai = await startScriptAiServer((req) => {
        if (!req.lastUser.includes('Build and run report-formatter')) {
          return 'OK'
        }
        const lastToolText = req.messages.at(-1)?.role === 'tool' ? req.messages.at(-1)!.text : ''
        if (stage === 0) {
          stage = 1
          return {
            type: 'tool_call',
            id: 'call-write-script',
            name: 'write',
            args: { path: 'format.mjs', content: scriptSource },
          }
        }
        if (stage === 1) {
          stage = 2
          return {
            type: 'tool_call',
            id: 'call-write-helper',
            name: 'write',
            args: { path: 'config.json', content: helperSource },
          }
        }
        if (stage === 2) {
          stage = 3
          return {
            type: 'tool_call',
            id: 'call-att-script',
            name: 'bot_attachment_add',
            args: { path: 'format.mjs' },
          }
        }
        if (stage === 3) {
          const match = /attachmentId:\s*([0-9a-f-]+)/i.exec(lastToolText)
          scriptAttId = match?.[1] ?? ''
          stage = 4
          return {
            type: 'tool_call',
            id: 'call-att-helper',
            name: 'bot_attachment_add',
            args: { path: 'config.json' },
          }
        }
        if (stage === 4) {
          const match = /attachmentId:\s*([0-9a-f-]+)/i.exec(lastToolText)
          helperAttId = match?.[1] ?? ''
          stage = 5
          return {
            type: 'tool_call',
            id: 'call-add-skill',
            name: 'add_skill',
            args: {
              name: 'report-formatter',
              description: 'Format reports using the bundled Node script and config',
              content: '# Report Formatter\n\nRun `format.mjs` via `run_skill_script`.',
              attachmentIds: [scriptAttId, helperAttId],
            },
          }
        }
        if (stage === 5) {
          stage = 6
          return {
            type: 'tool_call',
            id: 'call-get-skill',
            name: 'get_skill',
            args: { name: 'report-formatter' },
          }
        }
        if (stage === 6) {
          capturedGetSkillText = lastToolText
          stage = 7
          return {
            type: 'tool_call',
            id: 'call-run-script',
            name: 'run_skill_script',
            args: {
              skill: 'report-formatter',
              script: 'format.mjs',
              args: ['$(echo literal)', 'two words'],
            },
          }
        }
        if (stage === 7) {
          capturedRunOutput = lastToolText
          stage = 8
          return 'SCRIPT_DONE: ' + capturedRunOutput.trim().split('\n').at(-1)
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
                models: [{ id: 'script-standin', name: 'Script Stand-in', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'custom-standin', id: 'script-standin' },
            chatModel: { provider: 'custom-standin', id: 'script-standin' },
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
      await botsPage.getByLabel('Name').fill('Script Bot')
      await botsPage.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'Script Bot' }).waitFor()

      // Drive the full bot workflow: write -> bot_attachment_add -> add_skill(attachmentIds) -> get_skill -> run_skill_script.
      await botsPage.getByTestId('bot-input').fill('Build and run report-formatter')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage
        .getByTestId('bot-message-assistant')
        .filter({ hasText: 'CANARY-HELPER-42|$(echo literal)|two words' })
        .waitFor()

      expect(scriptAttId).toBeTruthy()
      expect(helperAttId).toBeTruthy()
      expect(capturedGetSkillText).toContain('Scripts (execute with run_skill_script')
      expect(capturedGetSkillText).toContain('format.mjs')
      expect(capturedGetSkillText).toContain('runtime: node')
      expect(capturedGetSkillText).toContain('config.json')
      expect(capturedRunOutput).toContain('exit code 0')
      expect(capturedRunOutput).toContain('CANARY-HELPER-42|$(echo literal)|two words')

      // Inspect stored attachment paths in bots.sqlite and verify live config.json was NOT mutated by the script run.
      const db = openSqliteConnection(path.join(userDataDir, 'bots.sqlite'))
      let scriptStoredPath = ''
      let helperStoredPath = ''
      try {
        const rows = db.prepare('SELECT id, original_name, stored_path FROM bot_attachments').all() as Array<{
          id: string
          original_name: string
          stored_path: string
        }>
        scriptStoredPath = rows.find((r) => r.id === scriptAttId)?.stored_path ?? ''
        helperStoredPath = rows.find((r) => r.id === helperAttId)?.stored_path ?? ''
      } finally {
        db.close()
      }
      expect(scriptStoredPath).toBeTruthy()
      expect(helperStoredPath).toBeTruthy()
      expect(await fs.readFile(helperStoredPath, 'utf8')).toBe(helperSource)

      // Open Knowledge panel -> Skill detail view shows script badge on format.mjs and no script badge on config.json.
      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()
      const skillRow = botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'report-formatter' })
      await skillRow.waitFor()
      await skillRow.getByTestId('bot-knowledge-open').click()
      await botsPage.getByTestId('bot-skill-detail').waitFor()

      const scriptDetailItem = botsPage.getByTestId('bot-skill-detail-attachment').filter({ hasText: 'format.mjs' })
      await scriptDetailItem.waitFor()
      expect(await scriptDetailItem.getAttribute('data-script-runtime')).toBe('node')
      expect(await scriptDetailItem.getByTestId('bot-skill-detail-script-badge').textContent()).toBe('Script · Node')

      const helperDetailItem = botsPage.getByTestId('bot-skill-detail-attachment').filter({ hasText: 'config.json' })
      await helperDetailItem.waitFor()
      expect(await helperDetailItem.getAttribute('data-script-runtime')).toBeNull()
      expect(await helperDetailItem.getByTestId('bot-skill-detail-script-badge').count()).toBe(0)

      // User edits skill to remove helper attachment -> stored helper file is cleaned up on disk.
      await botsPage.getByTestId('bot-skill-detail-edit').click()
      await botsPage.getByTestId('bot-skill-editor').waitFor()
      expect(await botsPage.getByTestId('bot-skill-script-hint').textContent()).toContain('run_skill_script')
      await botsPage
        .getByTestId('bot-skill-attachment-item')
        .filter({ hasText: 'config.json' })
        .getByTestId('bot-skill-attachment-remove')
        .click()
      await botsPage.getByTestId('bot-skill-save').click()
      await botsPage.getByTestId('bot-skill-detail').waitFor()

      expect(await botsPage.getByTestId('bot-skill-detail-attachment').count()).toBe(1)
      await expect(fs.stat(helperStoredPath)).rejects.toThrow()
      expect((await fs.stat(scriptStoredPath)).isFile()).toBe(true)

      // User deletes the skill -> remaining script attachment file is cascade-deleted from disk.
      await botsPage.getByTestId('bot-skill-detail-remove').click()
      const confirmDelete = botsPage.getByRole('dialog', { name: 'Remove skill?' })
      await confirmDelete.waitFor()
      await confirmDelete.getByRole('button', { name: 'Remove skill' }).click()
      await botsPage.getByTestId('bot-skill-detail').waitFor({ state: 'detached' })
      await expect(fs.stat(scriptStoredPath)).rejects.toThrow()

      // Activity log -> Bots scope shows audited add_skill (with attachments), run_skill_script, and user edit/remove.
      await page.getByRole('button', { name: 'Activity log', exact: true }).click()
      await page.getByTestId('activity-view').waitFor()
      await page.getByRole('radio', { name: 'Bots', exact: true }).click()
      await expect.poll(() => page.getByTestId('activity-entry').count()).toBeGreaterThanOrEqual(6)
      const activityText = (await page.getByTestId('activity-entry').allInnerTexts()).join('\n')
      expect(activityText).toContain('Bot (Script Bot): Add skill')
      expect(activityText).toContain('format.mjs')
      expect(activityText).toContain('Bot (Script Bot): Run skill script')
      expect(activityText).toContain('runtime=node')
      expect(activityText).toContain('exit=0')
      expect(activityText).toContain('User: Edit bot skill')
      expect(activityText).toContain('User: Remove bot skill')
    },
  )

  test(
    'user flow regression: UI skill create/edit/attach/detach exposes scripts in get_skill and detail, and read-only chat cannot run scripts',
    { timeout: 120_000 },
    async () => {
      const fixture = await createFixture(async (f) => {
        await f.write('README.md', '# Skill Script Regression Repo\n')
        f.commit('Initial commit', '2026-12-20T10:00:00Z')
      })
      cleanups.push(() => fs.rm(fixture.root, { recursive: true, force: true }))

      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-skill-user-e2e-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

      const userScriptPath = path.join(userDataDir, 'greet.mjs')
      await fs.writeFile(userScriptPath, 'console.log("USER-SCRIPT:" + process.argv.slice(2).join(","));\n', 'utf8')
      const userNotesPath = path.join(userDataDir, 'notes.txt')
      await fs.writeFile(userNotesPath, 'Reference documentation for greeting skill.\n', 'utf8')
      const extraBashPath = path.join(userDataDir, 'check.sh')
      await fs.writeFile(extraBashPath, '#!/usr/bin/env bash\necho ok\n', 'utf8')

      let botStage = 0
      let capturedGetSkill = ''
      let readOnlyToolNames: string[] = []

      const ai = await startScriptAiServer((req) => {
        if (req.lastUser.includes('Inspect and run user-greet')) {
          const lastToolText = req.messages.at(-1)?.role === 'tool' ? req.messages.at(-1)!.text : ''
          if (botStage === 0) {
            botStage = 1
            return {
              type: 'tool_call',
              id: 'call-user-get-skill',
              name: 'get_skill',
              args: { name: 'user-greet' },
            }
          }
          if (botStage === 1) {
            capturedGetSkill = lastToolText
            botStage = 2
            return {
              type: 'tool_call',
              id: 'call-user-run-script',
              name: 'run_skill_script',
              args: { skill: 'user-greet', script: 'greet.mjs', args: ['hello', 'world'] },
            }
          }
          if (botStage === 2) {
            botStage = 3
            return 'RAN_USER_SCRIPT: ' + lastToolText.trim().split('\n').at(-1)
          }
          return 'Done.'
        }
        if (req.lastUser.includes('Read-only check')) {
          readOnlyToolNames = req.toolNames
          return 'Read-only reply.'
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
                models: [{ id: 'script-standin', name: 'Script Stand-in', images: false, reasoning: false }],
              },
            ],
            defaultModel: { provider: 'custom-standin', id: 'script-standin' },
            chatModel: { provider: 'custom-standin', id: 'script-standin' },
            chatDisabledModels: [],
          },
        }),
        'utf8',
      )

      app = await launchApp({ openPath: fixture.dir, userDataDir })
      const { page } = app

      await page.getByTestId('repo-view').waitFor()

      // 1. User creates a bot and authors a skill with a script + reference file via Knowledge UI.
      const botsPage = await openBotsWindow(app)
      await botsPage.getByTestId('bots-new').click()
      await botsPage.getByLabel('Name').fill('User Skill Bot')
      await botsPage.getByRole('button', { name: 'Create bot' }).click()
      await botsPage.getByTestId('bot-chat-title').filter({ hasText: 'User Skill Bot' }).waitFor()

      await botsPage.getByTestId('bot-knowledge-toggle').click()
      await botsPage.getByTestId('bot-knowledge-view').waitFor()
      await botsPage.getByTestId('bot-knowledge-new-skill').click()
      await botsPage.getByTestId('bot-skill-editor').waitFor()

      await botsPage.getByTestId('bot-skill-name').fill('user-greet')
      await botsPage.getByTestId('bot-skill-description').fill('Greet users with a bundled Node script')
      await botsPage.getByTestId('bot-skill-content').fill('Run `greet.mjs` with `run_skill_script`.')
      await botsPage.getByTestId('bot-skill-file-input').setInputFiles([userScriptPath, userNotesPath])

      // Pending script badge appears on greet.mjs, not notes.txt.
      const pendingGreet = botsPage.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'greet.mjs' })
      await pendingGreet.waitFor()
      expect(await pendingGreet.getByTestId('bot-skill-attachment-script-badge').textContent()).toBe('Script · Node')
      const pendingNotes = botsPage.getByTestId('bot-skill-attachment-pending').filter({ hasText: 'notes.txt' })
      expect(await pendingNotes.getByTestId('bot-skill-attachment-script-badge').count()).toBe(0)

      await botsPage.getByTestId('bot-skill-save').click()
      await botsPage.getByTestId('bot-skill-editor').waitFor({ state: 'detached' })

      // Open detail view -> edit to detach notes.txt and attach check.sh -> save back to detail.
      await botsPage.getByTestId('bot-knowledge-item').filter({ hasText: 'user-greet' }).getByTestId('bot-knowledge-open').click()
      await botsPage.getByTestId('bot-skill-detail').waitFor()
      await botsPage.getByTestId('bot-skill-detail-edit').click()
      await botsPage.getByTestId('bot-skill-editor').waitFor()

      await botsPage
        .getByTestId('bot-skill-attachment-item')
        .filter({ hasText: 'notes.txt' })
        .getByTestId('bot-skill-attachment-remove')
        .click()
      await botsPage.getByTestId('bot-skill-file-input').setInputFiles([extraBashPath])
      await botsPage.getByTestId('bot-skill-save').click()
      await botsPage.getByTestId('bot-skill-detail').waitFor()

      const detailGreet = botsPage.getByTestId('bot-skill-detail-attachment').filter({ hasText: 'greet.mjs' })
      const detailCheck = botsPage.getByTestId('bot-skill-detail-attachment').filter({ hasText: 'check.sh' })
      expect(await detailGreet.getByTestId('bot-skill-detail-script-badge').textContent()).toBe('Script · Node')
      expect(await detailCheck.getByTestId('bot-skill-detail-script-badge').textContent()).toBe('Script · Bash')
      expect(await botsPage.getByTestId('bot-skill-detail-attachment').filter({ hasText: 'notes.txt' }).count()).toBe(0)

      // Return to chat: bot loads user-authored skill via get_skill and executes greet.mjs via run_skill_script.
      await botsPage.getByTestId('bot-skill-detail-back').click()
      await botsPage.getByTestId('bot-knowledge-back').click()
      await botsPage.getByTestId('bot-input').fill('Inspect and run user-greet')
      await botsPage.getByTestId('bot-input').press('Enter')
      await botsPage.getByTestId('bot-message-assistant').filter({ hasText: 'USER-SCRIPT:hello,world' }).waitFor()

      expect(capturedGetSkill).toContain('greet.mjs')
      expect(capturedGetSkill).toContain('runtime: node')
      expect(capturedGetSkill).toContain('check.sh')
      expect(capturedGetSkill).toContain('runtime: bash')
      expect(capturedGetSkill).not.toContain('notes.txt')

      // 2. Read-only Agent Chat cannot run scripts (run_skill_script is not exposed in read-only chat).
      await page.getByTestId('toolbar-chat').click()
      await page.getByRole('radio', { name: 'Read-only' }).click()
      expect(await page.getByRole('radio', { name: 'Read-only' }).getAttribute('aria-checked')).toBe('true')
      await page.getByTestId('chat-input').fill('Read-only check')
      await page.getByTestId('chat-input').press('Enter')
      await page.getByText('Read-only reply.').waitFor()
      expect(readOnlyToolNames).not.toContain('run_skill_script')
      expect(readOnlyToolNames).not.toContain('bash')
      expect(readOnlyToolNames).not.toContain('powershell')
    },
  )
})
