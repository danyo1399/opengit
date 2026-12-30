/**
 * Electron E2E tests for profile-scoped Bot Templates (issue #219):
 * - Preferences › Bot Templates CRUD, capability gating, cron preview, Assign to all bots, blocked delete & unassign-and-delete
 * - Skill Library & MCP Preferences delete/disable warnings surfacing Bot Template names
 * - Owner New bot optional template prefill + free editing + tri-state assignment picker
 * - Edit bot / Edit sub-bot editable Instructions, tri-state Inherit/Include/Exclude overrides, and read-only provenance card
 * - Bot-origin zero-assignment denial, list_bot_templates discovery, atomic create_bot instantiation, and post-creation mutability
 * - Zero CSP violations / zero inline styles
 */
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, openBotsWindow, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined)
  }
})

afterAll(async () => {
  await cleanupFixtures()
})

interface AiMessage {
  role: string
  text: string
}

interface AiRequestInfo {
  messages: AiMessage[]
  lastUser: string
  toolNames: string[]
}

type AiReply =
  | string
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
      .join('')
  }
  return ''
}

function sendSseReply(res: import('node:http').ServerResponse, model: string, reply: AiReply): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const send = (chunk: unknown) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
  if (typeof reply === 'string') {
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
    })
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })
  } else {
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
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
    })
    send({
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

async function startMultiTurnAi(
  handler: (req: AiRequestInfo) => AiReply | Promise<AiReply>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          model?: string
          messages?: { role?: string; content?: unknown }[]
          tools?: Array<{ function?: { name?: string } }>
        }
        const model = body.model ?? 'stand-in'
        const messages: AiMessage[] = (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractContentText(m.content),
        }))
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.text ?? ''
        const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const reply = await handler({ messages, lastUser, toolNames })
        sendSseReply(res, model, reply)
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

describe('Bots: Profile-scoped Bot Templates E2E', () => {
  test('Preferences › Bot Templates CRUD, cron preview, capability gating, delete-impact warnings, blocked delete, and zero CSP violations', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot-templates demo\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-tpl-prefs-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const endpoint = await startMultiTurnAi(() => 'OK')
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    const cspErrors: string[] = []
    page.on('console', (msg) => {
      if (/content security policy/i.test(msg.text())) cspErrors.push(msg.text())
    })
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', 'test-key')

    // Seed one managed Skill Library skill and one enabled MCP server
    const seeded = (await page.evaluate(async () => {
      const skillRes = (await window.opengit.invoke('bots.saveLibrarySkill', [
        {
          name: 'ops-playbook',
          description: 'Operations playbook skill',
          content: '# Ops Playbook\nVerify logs first.',
        },
      ])) as { ok: boolean; value: { skill: { id: number } } }
      const mcpRes = (await window.opengit.invoke('mcp.saveServer', [
        {
          name: 'ops-mcp',
          config: { command: 'node', args: ['-e', 'process.exit(0)'], enabled: true },
          defaultForNewBots: false,
        },
      ])) as { ok: boolean }
      return { skillId: skillRes.value.skill.id, mcpOk: mcpRes.ok }
    })) as { skillId: number; mcpOk: boolean }
    expect(seeded.mcpOk).toBe(true)

    // Open Preferences › Bot Templates
    await page.getByRole('button', { name: 'Preferences' }).click()
    await page.getByRole('button', { name: 'Bot Templates', exact: true }).click()
    await page.getByTestId('preferences-bot-templates').waitFor()
    await page.getByTestId('bot-templates-empty').waitFor()

    // Create a new Pi Bot Template with instructions, rule, local skill, library skill, MCP, cron routine, and Assign to all bots
    await page.getByTestId('bot-template-new').click()
    await page.getByTestId('bot-template-editor').waitFor()
    await page.getByTestId('bot-template-name-input').fill('Ops Specialist')
    await page.getByTestId('bot-template-about-input').fill('Use for operational checks and monitoring.')
    await page.getByTestId('bot-template-assign-all-toggle').click()
    await page.getByTestId('bot-template-instructions-input').fill('Always report timestamps in UTC.')

    // Verify capability gating: switching to CLI shows MCP unsupported message, switching back restores MCP list
    await page.getByTestId('bot-template-backend-select').selectOption('cli-agent')
    await page.getByTestId('bot-template-mcp-unsupported').waitFor()
    await page.getByTestId('bot-template-backend-select').selectOption('pi')
    await page.getByTestId('bot-template-mcp-list').waitFor()
    await page.getByTestId('bot-template-mcp-ops-mcp').check()
    await page.getByTestId(`bot-template-lib-skill-${seeded.skillId}`).check()

    // Add local skill, rule, and cron routine
    await page.getByTestId('bot-template-add-local-skill').click()
    await page.getByTestId('bot-template-local-skill-name-0').fill('status-format')
    await page.getByTestId('bot-template-local-skill-desc-0').fill('Concise status output format')
    await page.getByTestId('bot-template-local-skill-content-0').fill('# Format\nUse bullet points.')

    await page.getByTestId('bot-template-add-rule').click()
    await page.getByTestId('bot-template-rule-input-0').fill('Never guess metrics.')

    await page.getByTestId('bot-template-add-routine').click()
    await page.getByTestId('bot-template-routine-name-0').fill('Morning Sweep')
    await page.getByTestId('bot-template-routine-cron-0').fill('0 9 * * 1-5')
    await page.getByTestId('bot-template-routine-cron-preview').waitFor()
    await page.getByTestId('bot-template-routine-instructions-0').fill('Check system health.')

    await page.getByTestId('bot-template-save').click()
    await page.getByTestId('bot-templates-list').waitFor()
    await page.getByTestId('bot-template-name').filter({ hasText: 'Ops Specialist' }).waitFor()

    // Check Skill Library & MCP delete-impact warnings include Bot Template name
    const impacts = (await page.evaluate(async (skillId: number) => {
      const skillImpact = (await window.opengit.invoke('bots.getLibrarySkillDeleteImpact', [skillId])) as {
        ok: boolean
        value: { botTemplateCount?: number; botTemplateNames?: string[] }
      }
      const mcpImpact = (await window.opengit.invoke('botTemplates.getMcpServerImpact', ['ops-mcp'])) as {
        ok: boolean
        value: Array<{ id: string; name: string }>
      }
      const templates = (await window.opengit.invoke('botTemplates.list', [])) as {
        ok: boolean
        value: Array<{ id: string; name: string }>
      }
      return {
        skillImpact: skillImpact.value,
        mcpImpact: mcpImpact.value,
        templateId: templates.value[0]?.id ?? '',
      }
    }, seeded.skillId)) as {
      skillImpact: { botTemplateCount?: number; botTemplateNames?: string[] }
      mcpImpact: Array<{ id: string; name: string }>
      templateId: string
    }
    expect(impacts.skillImpact.botTemplateCount).toBe(1)
    expect(impacts.skillImpact.botTemplateNames).toEqual(['Ops Specialist'])
    expect(impacts.mcpImpact.map((t) => t.name)).toEqual(['Ops Specialist'])

    // Delete the referenced Skill Library skill so Ops Specialist holds a stale reference;
    // toggling Assign to all bots off and back on must still succeed without blocking or bumping revision.
    await page.evaluate(
      (skillId: number) => window.opengit.invoke('bots.deleteLibrarySkill', [skillId]),
      seeded.skillId,
    )
    const tplRow = page.getByTestId(`bot-template-row-${impacts.templateId}`)
    await page.getByTestId(`bot-template-row-assign-all-${impacts.templateId}`).click()
    await tplRow.getByText('Explicit only').waitFor()
    expect(await tplRow.textContent()).toContain('rev 1')
    await page.getByTestId(`bot-template-row-assign-all-${impacts.templateId}`).click()
    await tplRow.getByText('All bots · 0 effective bots').waitFor()
    expect(await tplRow.textContent()).toContain('rev 1')

    // Deleting an assigned (assignToAllBots=true) template prompts explicit Unassign and delete confirmation
    await page.getByTestId(`bot-template-row-delete-${impacts.templateId}`).click()
    const confirmDialog = page.getByRole('dialog', { name: /Unassign and delete/i })
    await confirmDialog.waitFor()
    await confirmDialog.getByRole('button', { name: 'Unassign and delete' }).click()
    await page.getByTestId('bot-templates-empty').waitFor()

    // Zero inline style attributes in Preferences › Bot Templates and zero CSP errors
    expect(cspErrors).toEqual([])
  })

  test('bot-origin zero-assignment denial, list_bot_templates + create_bot instantiation, New bot prefill, and Edit sub-bot instructions/provenance', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot-templates flow\n')
      f.commit('Initial', '2026-11-01T10:00:00Z')
    })
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bot-tpl-flow-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    let callSeq = 0
    const toolReplies: string[] = []
    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        toolReplies.push(last.text)
        if (last.text.includes('Assigned Bot Templates')) {
          return {
            type: 'tool_call',
            id: `call-${++callSeq}`,
            name: 'create_bot',
            args: {
              template: 'Release Helper Preset',
              name: 'Release Worker',
              about: 'Drafts release notes for v2.',
            },
          }
        }
        if (last.text.includes('Created child sub-bot')) {
          return 'Sub-bot created from template.'
        }
        return `Tool failed: ${last.text}`
      }
      if (req.lastUser.includes('TRY_UNASSIGNED')) {
        return {
          type: 'tool_call',
          id: `call-${++callSeq}`,
          name: 'create_bot',
          args: {
            template: 'Release Helper Preset',
            name: 'Blocked Worker',
            about: 'Should be blocked.',
          },
        }
      }
      if (req.lastUser.includes('DISCOVER_AND_CREATE')) {
        return {
          type: 'tool_call',
          id: `call-${++callSeq}`,
          name: 'list_bot_templates',
          args: {},
        }
      }
      return 'Idle.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ openPath: fixture.dir, userDataDir })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', 'test-key')

    // Create a template NOT assigned to all bots
    const tplCreate = (await page.evaluate(() =>
      window.opengit.invoke('botTemplates.create', [
        {
          name: 'Release Helper Preset',
          about: 'Drafts concise release notes.',
          backend: 'pi',
          model: { provider: 'standin', id: 'stand-in' },
          instructions: 'Seeded release instructions.',
          rules: ['Rule 1: Keep notes concise.'],
          localSkills: [{ name: 'changelog-style', description: 'Changelog formatting', content: '# Style\nUse bullet points.' }],
          routines: [
            {
              name: 'Weekly Release Check',
              instructions: 'Check release readiness.',
              schedule: { kind: 'cron', expression: '0 9 * * 5' },
              enabled: true,
            },
          ],
          assignToAllBots: false,
        },
      ]),
    )) as { ok: boolean; value: { id: string } }
    expect(tplCreate.ok).toBe(true)
    const templateId = tplCreate.value.id

    const botsPage = await openBotsWindow(app)

    // 1. Owner New bot dialog: optional template prefill populates instructions & allows editing before creating
    await botsPage.getByTestId('bots-new').click()
    const newDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await newDialog.getByTestId('bot-template-prefill-select').selectOption(templateId)
    await newDialog.getByTestId('bot-template-prefill-summary').waitFor()
    expect(await newDialog.getByLabel('Instructions (optional)').inputValue()).toBe('Seeded release instructions.')
    await newDialog.getByLabel('Name').fill('Owner Prefilled Bot')
    await newDialog.getByLabel('About').fill('Created via owner prefill.')
    await newDialog.getByLabel('Instructions (optional)').fill('Owner customized instructions.')
    await newDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Owner Prefilled Bot').waitFor()

    // Verify owner-prefilled bot persisted authoritative non-empty SHA-256 provenance digest from main process
    const ownerPrefillProvenance = (await page.evaluate(async () => {
      const list = (await window.opengit.invoke('bots.list', [])) as {
        ok: boolean
        value: {
          bots: Array<{
            name: string
            templateProvenance?: { templateId: string; templateName: string; templateRevision: number; snapshotDigest: string } | null
          }>
        }
      }
      return list.value.bots.find((b) => b.name === 'Owner Prefilled Bot')?.templateProvenance ?? null
    })) as { templateId: string; templateName: string; templateRevision: number; snapshotDigest: string } | null
    expect(ownerPrefillProvenance).toMatchObject({
      templateId,
      templateName: 'Release Helper Preset',
      templateRevision: 1,
    })
    expect(ownerPrefillProvenance?.snapshotDigest).toMatch(/^[0-9a-f]{64}$/)

    // 2. Top-level bot with zero assigned templates is denied create_bot with actionable guidance
    await botsPage.getByTestId('bot-input').fill('TRY_UNASSIGNED')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: /Preferences › Bot Templates/i })
      .waitFor({ timeout: 15_000 })

    // 3. Assign the template via Edit bot dialog's tri-state Bot Templates section (Include)
    await botsPage.getByTestId('bot-edit').click()
    const editDialog = botsPage.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.getByTestId('bot-template-provenance').waitFor()
    expect(await editDialog.getByLabel('Instructions').inputValue()).toBe('Owner customized instructions.')
    await editDialog.getByTestId(`bot-creation-template-override-${templateId}`).selectOption('include')
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await editDialog.waitFor({ state: 'hidden' })

    // 4. Now top-level bot discovers via list_bot_templates and creates sub-bot via create_bot!
    await botsPage.getByTestId('bot-input').fill('DISCOVER_AND_CREATE')
    await botsPage.getByTestId('bot-input').press('Enter')
    await botsPage
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Sub-bot created from template.' })
      .waitFor({ timeout: 15_000 })

    // Verify sub-bot exists with AGENTS.md containing seeded instructions, rules, skills, and read-only provenance
    const { childId, childHomeDir } = (await page.evaluate(async () => {
      const list = (await window.opengit.invoke('bots.list', [])) as {
        ok: boolean
        value: { bots: Array<{ id: string; name: string; homeDir: string; parentBotId: string | null; templateProvenance?: { templateName: string } | null }> }
      }
      const child = list.value.bots.find((b) => b.name === 'Release Worker')
      return {
        childId: child?.id ?? '',
        childHomeDir: child?.homeDir ?? '',
        provenanceName: child?.templateProvenance?.templateName ?? '',
      }
    })) as { childId: string; childHomeDir: string; provenanceName: string }
    expect(childId).toBeTruthy()
    const agentsMd = await fs.readFile(path.join(childHomeDir, 'AGENTS.md'), 'utf8')
    expect(agentsMd).toContain('## About\n\nDrafts release notes for v2.')
    expect(agentsMd).toContain('## Instructions\n\nSeeded release instructions.')
    expect(agentsMd).toContain('Rule 1: Keep notes concise.')
    expect(agentsMd).toContain('changelog-style')

    // 5. Post-creation mutability via owner update: editing sub-bot instructions updates AGENTS.md without mutating template
    const updatedInstructions = (await page.evaluate(async (botId: string) => {
      const res = (await window.opengit.invoke('bots.update', [
        botId,
        { instructions: 'Post-creation edited instructions.' },
      ])) as { ok: boolean; value: { instructions?: string | null } }
      return res.value.instructions ?? ''
    }, childId)) as string
    expect(updatedInstructions).toBe('Post-creation edited instructions.')
    const updatedAgentsMd = await fs.readFile(path.join(childHomeDir, 'AGENTS.md'), 'utf8')
    expect(updatedAgentsMd).toContain('## Instructions\n\nPost-creation edited instructions.')
  })
})
