/**
 * Electron E2E tests for profile-scoped CLI Agent Templates, tri-state bot
 * assignments ("Assign to all bots" + Inherit/Include/Exclude), Preferences UI,
 * Skill Library / MCP delete-impact warnings, bot launch allowlist enforcement,
 * zero-assignment guidance, CLI Sessions provenance redaction, and zero CSP violations.
 */
import { existsSync, promises as fs } from 'node:fs'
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
          tools?: { function?: { name?: string } }[]
        }
        const messages: AiMessage[] = (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractContentText(m.content),
        }))
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.text ?? ''
        const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const reply = await handler({ messages, lastUser, toolNames })
        sendSseReply(res, body.model ?? 'stand-in', reply)
      })().catch((error: unknown) => {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Fake `claude` CLI that verifies template flags (prompt file, plugin dir, strict MCP config) and emits hooks. */
const TEMPLATE_AWARE_FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const args = process.argv.slice(2)
const argVal = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : null
}

const settingsPath = argVal('--settings')
const settings = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : null
const promptFile = argVal('--append-system-prompt-file')
const pluginDir = argVal('--plugin-dir')
const mcpConfigPath = argVal('--mcp-config')
const hasStrictMcp = args.includes('--strict-mcp-config')
const model = argVal('--model')
const effort = argVal('--effort')

const probe = {
  model,
  effort,
  hasStrictMcp,
  hasPromptFile: Boolean(promptFile && fs.existsSync(promptFile)),
  promptHasMarker: Boolean(promptFile && fs.readFileSync(promptFile, 'utf8').includes('SECRET_PROMPT_BODY_DO_NOT_LEAK')),
  hasPluginDir: Boolean(pluginDir && fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))),
  hasSkillMd: Boolean(pluginDir && fs.existsSync(path.join(pluginDir, 'skills', 'review-checklist', 'SKILL.md'))),
  hasMcpConfig: Boolean(mcpConfigPath && fs.existsSync(mcpConfigPath)),
  mcpHasSecret: Boolean(mcpConfigPath && fs.readFileSync(mcpConfigPath, 'utf8').includes('e2e-secret-value-9999')),
}
if (process.env.HOME) {
  fs.writeFileSync(path.join(process.env.HOME, 'claude-template-probe.json'), JSON.stringify(probe))
}

const sessionId = 'e2e-tpl-sess-' + Date.now()
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'bot-tpl-e2e')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, sessionId + '.jsonl')

const skipNext = new Set([
  '--settings',
  '--model',
  '--effort',
  '--name',
  '--add-dir',
  '--resume',
  '--append-system-prompt-file',
  '--plugin-dir',
  '--mcp-config',
])
const positionals = []
for (let i = 0; i < args.length; i++) {
  if (skipNext.has(args[i])) { i++; continue }
  if (args[i] === '--') { positionals.push(...args.slice(i + 1)); break }
  if (args[i].startsWith('-')) continue
  positionals.push(args[i])
}
const initialPrompt = positionals[positionals.length - 1] || ''

const fireHook = (event, fields = {}) => {
  const hook = settings?.hooks?.[event]?.[0]?.hooks?.[0]
  if (!hook) return
  spawnSync(hook.command, hook.args ?? [], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: process.cwd(),
      transcript_path: transcriptPath,
      hook_event_name: event,
      ...fields,
    }),
    encoding: 'utf8',
  })
}

fireHook('SessionStart', { source: 'startup' })
if (initialPrompt) {
  setTimeout(() => {
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ uuid: 'u1', type: 'user', message: { role: 'user', content: initialPrompt } }) + '\\n',
    )
    fireHook('UserPromptSubmit', { prompt: initialPrompt })
    setTimeout(() => {
      const reply = 'TEMPLATE_E2E_OK: ' + initialPrompt
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({
          uuid: 'a1',
          type: 'assistant',
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
        }) + '\\n',
      )
      fireHook('Stop', { last_assistant_message: reply })
    }, 150)
  }, 150)
}
setInterval(() => {}, 10_000)
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
`

async function sendBotMessage(botsPage: LaunchedApp['page'], text: string, expectReplyText: string): Promise<void> {
  const input = botsPage.getByTestId('bot-input')
  await input.fill(text)
  await input.press('Enter')
  await botsPage.getByTestId('bot-transcript').getByText(expectReplyText).waitFor({ timeout: 30_000 })
}

describe('CLI Agent Templates E2E (issue #218 + Addendum)', () => {
  test('owner manages templates in Preferences, assigns via tri-state bot picker, enforces bot allowlist with redacted provenance, surfaces delete-impact warnings, and preserves zero CSP violations', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli agent templates e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), TEMPLATE_AWARE_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const toolResults = new Map<string, string>()
    let launchedAgentId = ''
    let step = 0

    const ai = await startMultiTurnAi((req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool')
      const lastTool = toolMsgs.at(-1)?.text ?? ''

      // Phase 1: Bot has ZERO assigned templates -> list_cli_agent_templates empty & start_cli_agent denied with actionable guidance
      if (req.lastUser.includes('PHASE_ZERO_ASSIGNED')) {
        if (step === 0) {
          step = 1
          return { type: 'tool_call', id: 'z-1', name: 'list_cli_agent_templates', args: {} }
        }
        if (step === 1) {
          toolResults.set('zero_list', lastTool)
          step = 2
          return {
            type: 'tool_call',
            id: 'z-2',
            name: 'start_cli_agent',
            args: { repoPath: realRepoPath, template: 'Local Claude Reviewer', task: 'Should fail' },
          }
        }
        toolResults.set('zero_start', lastTool)
        return 'PHASE_ZERO_DONE'
      }

      // Phase 2: Bot has Local Claude Reviewer explicitly included -> discovers sanitized template, raw override rejected, template launch succeeds!
      if (req.lastUser.includes('PHASE_ASSIGNED_LAUNCH')) {
        if (step === 2) {
          step = 3
          return { type: 'tool_call', id: 'a-1', name: 'list_cli_agent_templates', args: {} }
        }
        if (step === 3) {
          toolResults.set('assigned_list', lastTool)
          step = 4
          return {
            type: 'tool_call',
            id: 'a-2',
            name: 'start_cli_agent',
            args: { repoPath: realRepoPath, template: 'Local Claude Reviewer', model: 'opus', task: 'Override attempt' },
          }
        }
        if (step === 4) {
          toolResults.set('override_err', lastTool)
          step = 5
          return {
            type: 'tool_call',
            id: 'a-3',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Local Claude Reviewer',
              task: 'Run template review',
            },
          }
        }
        if (step === 5) {
          toolResults.set('template_start', lastTool)
          launchedAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          step = 6
          return {
            type: 'tool_call',
            id: 'a-4',
            name: 'wait_cli_agent',
            args: { cliAgentId: launchedAgentId, timeoutSeconds: 20 },
          }
        }
        if (step === 6) {
          toolResults.set('template_wait', lastTool)
          step = 7
          return { type: 'tool_call', id: 'a-5', name: 'get_cli_agent', args: { cliAgentId: launchedAgentId } }
        }
        if (step === 7) {
          toolResults.set('template_get', lastTool)
          step = 8
          return { type: 'tool_call', id: 'a-6', name: 'close_cli_agent', args: { cliAgentId: launchedAgentId } }
        }
        toolResults.set('template_stop', lastTool)
        return `PHASE_ASSIGNED_DONE:${launchedAgentId}`
      }

      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-tpl-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Track any CSP violations on the main window.
    await page.evaluate(() => {
      ;(window as unknown as { __cspViolations: string[] }).__cspViolations = []
      window.addEventListener('securitypolicyviolation', (e) => {
        ;(window as unknown as { __cspViolations: string[] }).__cspViolations.push(`${e.violatedDirective}:${e.blockedURI}`)
      })
    })

    await configureAi(page, ai.url)

    // Seed a managed Skill Library skill, a secret, and a profile MCP server.
    const seeded = await page.evaluate(async () => {
      await window.opengit.invoke('secrets.set', [{ name: 'e2e-tpl-token', value: 'e2e-secret-value-9999' }])
      await window.opengit.invoke('mcp.saveServer', [
        {
          name: 'local-echo',
          config: { command: 'node', args: ['-e', 'process.exit(0)'], env: { TOKEN: '${secret:e2e-tpl-token}' } },
        },
      ])
      const skillRes = (await window.opengit.invoke('bots.saveLibrarySkill', [
        {
          name: 'review-checklist',
          description: 'Managed checklist skill for E2E',
          content: 'Check tests and security boundaries.',
        },
      ])) as { ok: boolean; value?: { skill?: { id: number } } }
      return { skillId: skillRes.value?.skill?.id ?? 0 }
    })
    expect(seeded.skillId).toBeGreaterThan(0)

    // 1. Open Preferences › CLI Agent Templates and exercise UI creation + capability gating!
    await page.getByRole('button', { name: 'Preferences' }).click()
    await page.getByTestId('preferences').waitFor()
    await page.getByRole('button', { name: 'CLI Agent Templates' }).click()
    await page.getByTestId('preferences-cli-agent-templates').waitFor()
    await page.getByTestId('cli-agent-templates-empty').waitFor()

    await page.getByTestId('cli-agent-template-new').click()
    await page.getByTestId('cli-agent-template-editor').waitFor()

    // Capability gating check: switching to Codex disables system prompt / skills / MCP.
    await page.getByTestId('template-harness-select').selectOption('codex')
    expect(await page.getByTestId('template-system-prompt-input').isDisabled()).toBe(true)

    // OpenCode capability check: supports free-form reasoning variant text input with datalist suggestions.
    await page.getByTestId('template-harness-select').selectOption('opencode')
    await page.getByTestId('template-harness-capabilities').getByText('Reasoning effort: Supported').waitFor()
    const ocEffortInput = page.getByTestId('template-effort-input')
    await ocEffortInput.waitFor()
    const ocSuggestions = await ocEffortInput.evaluate((el) => {
      const listId = el.getAttribute('list')
      if (!listId) return []
      return Array.from(document.getElementById(listId)?.querySelectorAll('option') ?? []).map((opt) =>
        opt.getAttribute('value'),
      )
    })
    expect(ocSuggestions).toEqual(['low', 'medium', 'high', 'minimal', 'xhigh', 'max', 'none', 'thinking'])
    await page.getByTestId('template-name-input').fill('OpenCode Variant Reviewer')
    await page.getByTestId('template-about-input').fill('OpenCode with custom variant')
    await page.getByTestId('template-model-input').fill('openai/gpt-6.1-sol#low')
    await ocEffortInput.fill('custom_tier-2.5:deep')
    await page.getByTestId('template-editor-save').click()
    await page.getByTestId('cli-agent-templates-list').waitFor()
    await page.getByTestId('cli-agent-template-name').getByText('OpenCode Variant Reviewer').waitFor()
    const savedOcTemplate = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('cliAgentTemplates.list', [])) as {
        ok: boolean
        value?: Array<{ name: string; model: string; reasoningEffort: string | null }>
      }
      return res.value?.find((t) => t.name === 'OpenCode Variant Reviewer') ?? null
    })
    expect(savedOcTemplate).toMatchObject({
      model: 'openai/gpt-6.1-sol',
      reasoningEffort: 'custom_tier-2.5:deep',
    })

    // Open a fresh template editor for the Claude template flow below.
    await page.getByTestId('cli-agent-template-new').click()
    await page.getByTestId('cli-agent-template-editor').waitFor()

    // If any harness is currently unavailable in this environment, verify the unavailable warning callout appears.
    const unavailableHarnessId = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('app.listAgents', [])) as {
        ok: boolean
        value?: Array<{ id: string; available: boolean }>
      }
      return res.value?.find((a) => !a.available)?.id ?? null
    })
    if (unavailableHarnessId) {
      await page.getByTestId('template-harness-select').selectOption(unavailableHarnessId)
      await page.getByTestId('template-harness-unavailable-warning').waitFor()
    }

    // Switch back to Claude (installed in fixture bin): prompt, skills, MCP enabled!
    await page.getByTestId('template-harness-select').selectOption('claude')
    expect(await page.getByTestId('template-system-prompt-input').isDisabled()).toBe(false)

    // Validation check: empty model is rejected inline.
    await page.getByTestId('template-name-input').fill('Local Claude Reviewer')
    await page.getByTestId('template-about-input').fill('Use for safe code review')
    await page.getByTestId('template-editor-save').click()
    await page.getByTestId('template-editor-error').waitFor()

    // Fill valid model, effort, system prompt, skill, MCP server and save!
    await page.getByTestId('template-model-input').fill('sonnet')
    await page.getByTestId('template-effort-select').selectOption('medium')
    await page.getByTestId('template-system-prompt-input').fill('SECRET_PROMPT_BODY_DO_NOT_LEAK')
    await page.getByTestId(`template-skill-${seeded.skillId}`).check()
    await page.getByTestId('template-mcp-local-echo').check()
    await page.getByTestId('template-editor-save').click()

    await page.getByTestId('cli-agent-templates-list').waitFor()
    await page.getByTestId('cli-agent-template-name').getByText('Local Claude Reviewer').waitFor()

    // Verify Skill Library delete impact API reports this template!
    const skillImpact = await page.evaluate(async (skillId) => {
      const res = (await window.opengit.invoke('bots.getLibrarySkillDeleteImpact', [skillId])) as {
        ok: boolean
        value?: { cliAgentTemplateCount?: number; cliAgentTemplateNames?: string[] }
      }
      return res.value ?? null
    }, seeded.skillId)
    expect(skillImpact?.cliAgentTemplateCount).toBe(1)
    expect(skillImpact?.cliAgentTemplateNames).toEqual(['Local Claude Reviewer'])

    // 2. Create Restricted Bot (starts with zero effective assignments because assignToAllBots is false).
    const botsPage = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage.getByTestId('bots-new').click()
    const newDialog = botsPage.getByRole('dialog', { name: 'New bot' })
    await newDialog.waitFor()
    await newDialog.getByTestId('bot-cli-agent-templates-section').waitFor()
    await newDialog.getByLabel('Name').fill('Restricted Bot')
    await newDialog.getByLabel('About').fill('Tests template allowlist enforcement.')
    await newDialog.getByRole('button', { name: 'Create bot' }).click()
    await botsPage.getByTestId('bot-chat-title').getByText('Restricted Bot').waitFor()

    // Phase 1: zero assigned templates -> actionable error pointing owner to Preferences + Edit bot!
    await sendBotMessage(botsPage, 'PHASE_ZERO_ASSIGNED', 'PHASE_ZERO_DONE')
    expect(toolResults.get('zero_list')).toContain('No CLI Agent Templates are currently assigned')
    expect(toolResults.get('zero_start')).toContain('Preferences')
    expect(toolResults.get('zero_start')).toContain('Edit bot')

    // 3. Edit Restricted Bot -> assign Local Claude Reviewer via tri-state Include override!
    const tplId = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('cliAgentTemplates.list', [])) as {
        ok: boolean
        value?: Array<{ id: string; name: string }>
      }
      return res.value?.find((t) => t.name === 'Local Claude Reviewer')?.id ?? ''
    })
    expect(tplId).toBeTruthy()

    await botsPage.getByTestId('bot-edit').click()
    const editDialog = botsPage.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.waitFor()
    await editDialog.getByTestId(`bot-template-override-${tplId}`).selectOption('include')
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await editDialog.waitFor({ state: 'hidden' })

    // Phase 2: bot discovers assigned template (sanitized!), raw override rejected, template launch succeeds!
    await sendBotMessage(botsPage, 'PHASE_ASSIGNED_LAUNCH', 'PHASE_ASSIGNED_DONE:')
    expect(launchedAgentId).toBeTruthy()

    const assignedList = toolResults.get('assigned_list') ?? ''
    expect(assignedList).toContain('Local Claude Reviewer')
    expect(assignedList).not.toContain('SECRET_PROMPT_BODY_DO_NOT_LEAK')
    expect(assignedList).not.toContain('e2e-secret-value-9999')

    expect(toolResults.get('override_err')).toMatch(/override|not allowed|invalid/i)
    expect(toolResults.get('template_wait')).toContain('TEMPLATE_E2E_OK: Run template review')
    expect(toolResults.get('template_get')).toContain('Local Claude Reviewer')
    expect(toolResults.get('template_get')).not.toContain('SECRET_PROMPT_BODY_DO_NOT_LEAK')
    expect(toolResults.get('template_get')).not.toContain('e2e-secret-value-9999')

    // Verify fake Claude actually received materialized prompt file, plugin skill, and strict MCP config with secret!
    const probePath = path.join(fixture.path('home'), 'claude-template-probe.json')
    expect(existsSync(probePath)).toBe(true)
    const probe = JSON.parse(await fs.readFile(probePath, 'utf8')) as Record<string, unknown>
    expect(probe).toEqual({
      model: 'sonnet',
      effort: 'medium',
      hasStrictMcp: true,
      hasPromptFile: true,
      promptHasMarker: true,
      hasPluginDir: true,
      hasSkillMd: true,
      hasMcpConfig: true,
      mcpHasSecret: true,
    })

    // 4. Verify delete is blocked while assigned, then explicit unassignFirst deletes while retaining session provenance!
    const blockedDelete = await page.evaluate(async (id) => {
      const res = (await window.opengit.invoke('cliAgentTemplates.delete', [id])) as {
        ok: boolean
        value?: { deleted: boolean; blocked?: boolean; assignedBots?: Array<{ name: string }> }
      }
      return res.value ?? null
    }, tplId)
    expect(blockedDelete?.deleted).toBe(false)
    expect(blockedDelete?.blocked).toBe(true)
    expect(blockedDelete?.assignedBots?.map((b) => b.name)).toContain('Restricted Bot')

    const unassignDeleted = await page.evaluate(async (id) => {
      const res = (await window.opengit.invoke('cliAgentTemplates.delete', [id, { unassignFirst: true }])) as {
        ok: boolean
        value?: { deleted: boolean }
      }
      return res.value ?? null
    }, tplId)
    expect(unassignDeleted?.deleted).toBe(true)

    // Historical CLI agent record & provenance survive template deletion without leaking secrets/prompt!
    const hist = await page.evaluate(async (agentId) => {
      const res = (await window.opengit.invoke('cliAgents.get', [agentId])) as {
        ok: boolean
        value?: {
          id: string
          config?: {
            template?: { templateName: string; revision: number; mcpServerNames: string[]; skills: Array<{ name: string }> }
            launchCommand?: string | null
          }
        }
      }
      return res.value ?? null
    }, launchedAgentId)
    expect(hist?.config?.template?.templateName).toBe('Local Claude Reviewer')
    expect(hist?.config?.template?.revision).toBe(1)
    expect(hist?.config?.template?.mcpServerNames).toEqual(['local-echo'])
    expect(hist?.config?.template?.skills.map((s) => s.name)).toEqual(['review-checklist'])
    expect(JSON.stringify(hist)).not.toContain('SECRET_PROMPT_BODY_DO_NOT_LEAK')
    expect(JSON.stringify(hist)).not.toContain('e2e-secret-value-9999')

    // 5. Verify owner raw desktop launch remains unblocked!
    const ownerLaunch = await page.evaluate(async (repoPath) => {
      const res = (await window.opengit.invoke('cliAgents.start', [
        { repoPath, worktreePath: repoPath, agent: 'claude', task: 'Owner raw launch check' },
      ])) as { ok: boolean; value?: { cliAgentId: string; origin: string } }
      if (res.ok && res.value?.cliAgentId) {
        await window.opengit.invoke('cliAgents.close', [res.value.cliAgentId])
      }
      return res
    }, realRepoPath)
    expect(ownerLaunch.ok).toBe(true)
    expect(ownerLaunch.value?.origin).toBe('user')

    // 6. Confirm zero CSP violations across the entire session!
    const cspViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    )
    expect(cspViolations).toEqual([])
  }, 150_000)
})
