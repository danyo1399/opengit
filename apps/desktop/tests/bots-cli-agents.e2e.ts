import { execFileSync } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { cleanupFixtures, createFixture } from './fixture'
import { configureAi, launchApp, openBotsWindow, waitFor, type LaunchedApp } from './harness'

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

async function createBot(launched: LaunchedApp, name: string, profile: string): Promise<LaunchedApp['page']> {
  const botsPage = await openBotsWindow(launched, { trigger: 'tab-bar' })
  await botsPage.getByTestId('bots-new').click()
  const dialog = botsPage.getByRole('dialog', { name: 'New bot' })
  await dialog.waitFor()
  await dialog.getByLabel('Name').fill(name)
  await dialog.getByLabel('About').fill(profile)
  await dialog.getByRole('button', { name: 'Create bot' }).click()
  await botsPage.getByTestId('bot-chat-title').getByText(name).waitFor()
  return botsPage
}

async function sendBotMessage(botsPage: LaunchedApp['page'], text: string, expectReplyText: string): Promise<void> {
  const input = botsPage.getByTestId('bot-input')
  await input.fill(text)
  await input.press('Enter')
  await botsPage.getByTestId('bot-transcript').getByText(expectReplyText).waitFor({ timeout: 30_000 })
}

/** Interactive fake `claude` CLI supporting `--settings`, `--resume`, hook notes, JSONL transcripts, and stdin follow-up prompts. */
const INTERACTIVE_FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { spawnSync } = require('node:child_process')

const args = process.argv.slice(2)
const settingsIdx = args.indexOf('--settings')
const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null
const resumeIdx = args.indexOf('--resume')
const isResume = resumeIdx >= 0
const sessionId = isResume ? args[resumeIdx + 1] : 'e2e-sess-' + Date.now()
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'bot-cli-e2e')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, sessionId + '.jsonl')

let msgSeq = 0
const appendLine = (obj) => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + '\\n')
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

// Determine initial prompt (last positional argument not owned by a flag).
let initialPrompt = ''
if (!isResume) {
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
  initialPrompt = positionals[positionals.length - 1] || ''
}

fireHook('SessionStart', { source: isResume ? 'resume' : 'startup' })

if (!isResume && initialPrompt) {
  // Realistic startup pause between SessionStart(ready) and UserPromptSubmit(working)
  // so wait_cli_agent must ignore boot-time ready and wait for the initial task turn.
  setTimeout(() => {
    appendLine({
      uuid: 'u-' + (++msgSeq),
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: initialPrompt },
    })
    fireHook('UserPromptSubmit', { prompt: initialPrompt })
    if (!initialPrompt.includes('HOLD_UNTIL_STOP')) {
      setTimeout(() => {
        const reply = 'E2E_INITIAL_DONE: ' + initialPrompt
        appendLine({
          uuid: 'a-' + (++msgSeq),
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
        })
        fireHook('Stop', { last_assistant_message: reply })
      }, 120)
    }
  }, 200)
} else {
  fireHook('Stop', { last_assistant_message: isResume ? 'E2E_RESUMED_READY' : 'E2E_INTERACTIVE_READY' })
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on('line', (raw) => {
  const cleaned = raw.replace(/\\x1b\\[20[01]~/g, '').trim()
  if (!cleaned) return
  appendLine({
    uuid: 'u-' + (++msgSeq),
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: cleaned },
  })
  fireHook('UserPromptSubmit', { prompt: cleaned })
  const reply = 'E2E_FOLLOWUP_ACK: ' + cleaned
  appendLine({
    uuid: 'a-' + (++msgSeq),
    type: 'assistant',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
  })
  fireHook('Stop', { last_assistant_message: reply })
})

process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
`

describe('Bots managed CLI agent lifecycle E2E', () => {
  test('bot starts CLI agent in new worktree and main checkout, UI adopts session, bot waits/sends follow-up/reads/stops/resumes and cleans up worktree with force guards', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot cli-agents e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), INTERACTIVE_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const worktreePath = path.join(path.dirname(realRepoPath), `${path.basename(realRepoPath)}.worktrees`, 'feat-bot-cli')

    // Track captured tool results returned to the stand-in AI across multi-step tool calls.
    const toolResults: Array<{ step: string; text: string }> = []
    let worktreeAgentId = ''
    let resumedAgentId = ''
    let mainAgentId = ''
    let turnStep = 0

    const ai = await startMultiTurnAi((req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool')
      const lastTool = toolMsgs.at(-1)?.text ?? ''

      // Turn 1: list_cli_agents -> start_cli_agent (new worktree) -> wait_cli_agent -> get_cli_agent -> read_cli_agent_messages -> send_cli_agent_message -> wait_cli_agent -> read_cli_agent_messages
      if (req.lastUser.includes('PHASE_1_WORKTREE_FLOW')) {
        if (turnStep === 0) {
          turnStep = 1
          return { type: 'tool_call', id: 'tc-1', name: 'list_cli_agents', args: {} }
        }
        if (turnStep === 1) {
          toolResults.push({ step: 'list_initial', text: lastTool })
          turnStep = 2
          return {
            type: 'tool_call',
            id: 'tc-2',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              template: 'Claude E2E Template',
              newBranch: 'feat-bot-cli',
              sessionName: '  Bot\nWidget Build  ',
              task: 'Build initial widget',
            },
          }
        }
        if (turnStep === 2) {
          toolResults.push({ step: 'start_worktree', text: lastTool })
          const match = /cliAgentId:\s*(\S+)/.exec(lastTool)
          worktreeAgentId = match?.[1] ?? ''
          turnStep = 3
          return {
            type: 'tool_call',
            id: 'tc-3',
            name: 'wait_cli_agent',
            args: { cliAgentId: worktreeAgentId, timeoutSeconds: 20 },
          }
        }
        if (turnStep === 3) {
          // Issue #152: the very first wait_cli_agent must wait through SessionStart(ready) -> UserPromptSubmit -> Stop
          // and return the completed initial turn without false-resolving early!
          toolResults.push({ step: 'wait_initial', text: lastTool })
          turnStep = 4
          return { type: 'tool_call', id: 'tc-4', name: 'get_cli_agent', args: { cliAgentId: worktreeAgentId } }
        }
        if (turnStep === 4) {
          toolResults.push({ step: 'get_agent', text: lastTool })
          turnStep = 5
          return {
            type: 'tool_call',
            id: 'tc-5',
            name: 'send_cli_agent_message',
            args: { cliAgentId: worktreeAgentId, text: 'Commit your changes and summarize' },
          }
        }
        if (turnStep === 5) {
          toolResults.push({ step: 'send_followup', text: lastTool })
          turnStep = 6
          return {
            type: 'tool_call',
            id: 'tc-6',
            name: 'wait_cli_agent',
            args: { cliAgentId: worktreeAgentId, until: 'idle_or_ended', timeoutSeconds: 15 },
          }
        }
        if (turnStep === 6) {
          toolResults.push({ step: 'wait_followup', text: lastTool })
          turnStep = 7
          return {
            type: 'tool_call',
            id: 'tc-7',
            name: 'read_cli_agent_messages',
            args: { cliAgentId: worktreeAgentId, limit: 20 },
          }
        }
        toolResults.push({ step: 'read_after_followup', text: lastTool })
        return `PHASE_1_COMPLETE:${worktreeAgentId}`
      }

      // Turn 2: stop_cli_agent -> resume_cli_agent -> wait_cli_agent -> stop resumed -> remove_cli_worktree (guard refused -> force:true) -> start in main checkout -> reject main removal
      if (req.lastUser.includes('PHASE_2_LIFECYCLE_AND_CLEANUP')) {
        if (turnStep === 7) {
          turnStep = 8
          return { type: 'tool_call', id: 'tc-8', name: 'stop_cli_agent', args: { cliAgentId: worktreeAgentId } }
        }
        if (turnStep === 8) {
          toolResults.push({ step: 'stop_first', text: lastTool })
          turnStep = 9
          return {
            type: 'tool_call',
            id: 'tc-9',
            name: 'resume_cli_agent',
            args: { cliAgentId: worktreeAgentId, message: 'Continue after pause' },
          }
        }
        if (turnStep === 9) {
          toolResults.push({ step: 'resume_agent', text: lastTool })
          const match = /cliAgentId:\s*(\S+)/.exec(lastTool)
          resumedAgentId = match?.[1] ?? ''
          turnStep = 10
          return {
            type: 'tool_call',
            id: 'tc-10',
            name: 'wait_cli_agent',
            args: { cliAgentId: resumedAgentId, timeoutSeconds: 15 },
          }
        }
        if (turnStep === 10) {
          toolResults.push({ step: 'wait_resumed', text: lastTool })
          turnStep = 11
          // Remove without force while resumed agent is still live (and dirty file exists) -> must refuse!
          return {
            type: 'tool_call',
            id: 'tc-11',
            name: 'remove_cli_worktree',
            args: { repoPath: realRepoPath, worktreePath, deleteBranch: true },
          }
        }
        if (turnStep === 11) {
          toolResults.push({ step: 'remove_refused', text: lastTool })
          turnStep = 12
          return {
            type: 'tool_call',
            id: 'tc-12',
            name: 'remove_cli_worktree',
            args: { repoPath: realRepoPath, worktreePath, deleteBranch: true, force: true },
          }
        }
        if (turnStep === 12) {
          toolResults.push({ step: 'remove_forced', text: lastTool })
          turnStep = 13
          return {
            type: 'tool_call',
            id: 'tc-13',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude E2E Template',
              task: 'Quick main checkout check',
            },
          }
        }
        if (turnStep === 13) {
          toolResults.push({ step: 'start_main', text: lastTool })
          const match = /cliAgentId:\s*(\S+)/.exec(lastTool)
          mainAgentId = match?.[1] ?? ''
          turnStep = 14
          return {
            type: 'tool_call',
            id: 'tc-14',
            name: 'remove_cli_worktree',
            args: { repoPath: realRepoPath, worktreePath: realRepoPath, force: true },
          }
        }
        if (turnStep === 14) {
          toolResults.push({ step: 'remove_main_rejected', text: lastTool })
          turnStep = 15
          return { type: 'tool_call', id: 'tc-15', name: 'stop_cli_agent', args: { cliAgentId: mainAgentId } }
        }
        toolResults.push({ step: 'stop_main', text: lastTool })
        return `PHASE_2_COMPLETE:${resumedAgentId}:${mainAgentId}`
      }

      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-cli-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await configureAi(page, ai.url)

    // Configure agent Preferences with a secret in setupCommands to verify redaction + inheritance.
    const secretToken = 'sk-proj-e2e-bot-secret-999999999999'
    await page.evaluate(
      async ({ repoPath, secret }) => {
        await window.opengit.invoke('app.updateSettings', [
          {
            agents: {
              defaultAgent: 'claude',
              setupCommands: { [repoPath]: `OPENAI_API_KEY=${secret} true` },
              configs: { claude: { allowAllTools: true, defaultModel: 'sonnet' } },
            },
          },
        ])
        await window.opengit.invoke('cliAgentTemplates.create', [
          {
            name: 'Claude E2E Template',
            about: 'Assigned Claude template for E2E lifecycle tests',
            harnessId: 'claude',
            model: 'sonnet',
            assignToAllBots: true,
          },
        ])
      },
      { repoPath: realRepoPath, secret: secretToken },
    )

    const botsPage = await createBot(app, 'CLI Orchestrator', 'Manages CLI coding agents end-to-end.')

    // Phase 1: list, start in new worktree, wait idle, inspect, send follow-up prompt, wait, read transcript.
    await sendBotMessage(botsPage, 'PHASE_1_WORKTREE_FLOW', 'PHASE_1_COMPLETE:')
    expect(worktreeAgentId).toBeTruthy()
    expect(existsSync(worktreePath)).toBe(true)

    const byStep = new Map(toolResults.map((r) => [r.step, r.text]))
    expect(byStep.get('list_initial')).toContain('claude (Claude Code)')
    expect(byStep.get('start_worktree')).toContain('Session name: Bot Widget Build')
    expect(byStep.get('start_worktree')).toContain("--name 'Bot Widget Build'")
    expect(byStep.get('wait_initial')).toContain('timedOut=false')
    expect(byStep.get('wait_initial')).toContain('E2E_INITIAL_DONE: Build initial widget')
    expect(byStep.get('get_agent')).toContain('Session name: Bot Widget Build')
    expect(byStep.get('get_agent')).toContain('Origin: bot')
    expect(byStep.get('get_agent')).toContain('model: sonnet')
    expect(byStep.get('get_agent')).toContain('allowAllTools: true')
    expect(byStep.get('get_agent')).not.toContain(secretToken)
    expect(byStep.get('send_followup')).toContain('Sent follow-up prompt')
    expect(byStep.get('wait_followup')).toContain('timedOut=false')
    expect(byStep.get('read_after_followup')).toContain('E2E_INITIAL_DONE: Build initial widget')
    expect(byStep.get('read_after_followup')).toContain('E2E_FOLLOWUP_ACK: Commit your changes and summarize')

    // Verify UI adopted the bot-launched session into live runtime & Agents panel!
    await waitFor(
      () =>
        page.evaluate(async () => {
          const res = (await window.opengit.invoke('cliAgents.listLive', [])) as {
            ok: boolean
            value?: Array<{ cliAgentId: string }>
          }
          return res.ok && Array.isArray(res.value) ? res.value.length : 0
        }),
      (count) => count >= 1,
      'live bot CLI agent in runtime',
      10_000,
    )
    // Open left-panel Agents tab and confirm the bot-created worktree card & named session appear in UI.
    const agentsTab = page.getByTestId('left-tab-agents')
    if (await agentsTab.isVisible()) {
      await agentsTab.click()
      await page.getByText('feat-bot-cli').first().waitFor({ timeout: 10_000 })
      await page.getByText('Bot Widget Build').first().waitFor({ timeout: 10_000 })
    }

    // Make the worktree dirty so remove_cli_worktree without force triggers both dirty & live-agent guards.
    await fs.writeFile(path.join(worktreePath, 'uncommitted.txt'), 'dirty\n')

    // Phase 2: stop, resume with message, remove_cli_worktree refused -> forced, start in main checkout, reject main removal.
    await sendBotMessage(botsPage, 'PHASE_2_LIFECYCLE_AND_CLEANUP', 'PHASE_2_COMPLETE:')
    expect(resumedAgentId).toBeTruthy()
    expect(resumedAgentId).toBe(worktreeAgentId)
    expect(mainAgentId).toBeTruthy()

    const byStep2 = new Map(toolResults.map((r) => [r.step, r.text]))
    expect(byStep2.get('stop_first')).toContain('Stopped CLI agent')
    expect(byStep2.get('stop_first')).toContain('resumable: yes')
    expect(byStep2.get('resume_agent')).toContain('Resumed Claude Code')
    expect(byStep2.get('resume_agent')).toContain('Session name: Bot Widget Build')
    expect(byStep2.get('remove_refused')).toContain('Refused to remove worktree')
    expect(byStep2.get('remove_refused')).toContain('uncommitted or untracked')
    expect(byStep2.get('remove_forced')).toContain('Removed worktree')
    expect(byStep2.get('remove_forced')).toContain('Deleted local branch: feat-bot-cli')
    expect(byStep2.get('start_main')).toContain('(main checkout)')
    expect(byStep2.get('start_main')).toContain('Session name: Quick main checkout check')
    expect(byStep2.get('remove_main_rejected')).toContain('Cannot remove the main repository checkout')

    // Confirm worktree folder was removed while historical cli_agents records remain persisted,
    // and verify resume_cli_agent reused worktreeAgentId without creating an extra CLI Session row!
    expect(existsSync(worktreePath)).toBe(false)
    const preserved = await page.evaluate(
      async ({ id1, id2 }) => {
        const a1 = (await window.opengit.invoke('cliAgents.get', [id1])) as {
          ok: boolean
          value?: { id: string; sessionName: string | null; endedAt: number | null; config?: { resumed?: boolean; sessionName?: string | null } | null }
        }
        const a2 = (await window.opengit.invoke('cliAgents.get', [id2])) as {
          ok: boolean
          value?: { id: string; sessionName: string | null; endedAt: number | null }
        }
        const all = (await window.opengit.invoke('cliAgents.list', [])) as { ok: boolean; value?: Array<{ id: string }> }
        return { a1: a1.value ?? null, a2: a2.value ?? null, allIds: (all.value ?? []).map((item) => item.id) }
      },
      { id1: worktreeAgentId, id2: mainAgentId },
    )
    expect(preserved.a1?.id).toBe(worktreeAgentId)
    expect(preserved.a1?.sessionName).toBe('Bot Widget Build')
    expect(preserved.a1?.endedAt).not.toBeNull()
    expect(preserved.a1?.config?.resumed).toBe(true)
    expect(preserved.a1?.config?.sessionName).toBe('Bot Widget Build')
    expect(preserved.a2?.id).toBe(mainAgentId)
    expect(preserved.a2?.sessionName).toBe('Quick main checkout check')
    expect(preserved.a2?.endedAt).not.toBeNull()
    expect(preserved.allIds.sort()).toEqual([worktreeAgentId, mainAgentId].sort())
  }, 120_000)

  test('wait_cli_agent, get_cli_agent, and list_cli_agents report ended/idle (never working) when a working CLI agent is stopped during wait', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot cli-agents wait-stop e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), INTERACTIVE_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const toolResults: Array<{ step: string; text: string }> = []
    let stoppedAgentId = ''
    let step = 0
    let stopTriggered: Promise<void> | null = null

    const ai = await startMultiTurnAi(async (req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool')
      const lastTool = toolMsgs.at(-1)?.text ?? ''

      if (req.lastUser.includes('STOP_DURING_WAIT')) {
        if (step === 0) {
          step = 1
          return {
            type: 'tool_call',
            id: 'sw-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude E2E Template',
              task: 'HOLD_UNTIL_STOP',
            },
          }
        }
        if (step === 1) {
          toolResults.push({ step: 'start', text: lastTool })
          const match = /cliAgentId:\s*(\S+)/.exec(lastTool)
          stoppedAgentId = match?.[1] ?? ''
          step = 2
          // Wait until the fake claude process has passed SessionStart and entered live working state
          // (UserPromptSubmit) BEFORE invoking wait_cli_agent, then stop it while wait_cli_agent blocks.
          await waitFor(
            () =>
              app!.page.evaluate(async (id) => {
                const res = (await window.opengit.invoke('cliAgents.listLive', [])) as {
                  ok: boolean
                  value?: Array<{ cliAgentId: string; status?: { activity?: string } }>
                }
                const item = res.ok && Array.isArray(res.value) ? res.value.find((x) => x.cliAgentId === id) : null
                return item?.status?.activity ?? null
              }, stoppedAgentId),
            (activity) => activity === 'working',
            'fake claude to enter live working state',
            15_000,
          )
          stopTriggered = new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              void app!.page
                .evaluate(async (id) => {
                  await window.opengit.invoke('cliAgents.stop', [id, { reason: 'stopped' }])
                }, stoppedAgentId)
                .then(resolve, reject)
            }, 300)
          })
          return {
            type: 'tool_call',
            id: 'sw-2',
            name: 'wait_cli_agent',
            args: { cliAgentId: stoppedAgentId, until: 'idle_or_ended', timeoutSeconds: 20 },
          }
        }
        if (step === 2) {
          toolResults.push({ step: 'wait', text: lastTool })
          step = 3
          return {
            type: 'tool_call',
            id: 'sw-3',
            name: 'get_cli_agent',
            args: { cliAgentId: stoppedAgentId },
          }
        }
        if (step === 3) {
          toolResults.push({ step: 'get', text: lastTool })
          step = 4
          return {
            type: 'tool_call',
            id: 'sw-4',
            name: 'list_cli_agents',
            args: { status: 'working' },
          }
        }
        if (step === 4) {
          toolResults.push({ step: 'list_working', text: lastTool })
          step = 5
          return {
            type: 'tool_call',
            id: 'sw-5',
            name: 'list_cli_agents',
            args: {},
          }
        }
        toolResults.push({ step: 'list_all', text: lastTool })
        return `STOP_DURING_WAIT_DONE:${stoppedAgentId}`
      }
      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-cli-stop-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await configureAi(page, ai.url)
    await page.evaluate(async () => {
      await window.opengit.invoke('cliAgentTemplates.create', [
        {
          name: 'Claude E2E Template',
          about: 'Assigned Claude template for wait/stop E2E test',
          harnessId: 'claude',
          model: 'sonnet',
          assignToAllBots: true,
        },
      ])
    })
    const botsPage = await createBot(app, 'Wait Watcher', 'Verifies wait_cli_agent coherent ended status.')
    await sendBotMessage(botsPage, 'STOP_DURING_WAIT', 'STOP_DURING_WAIT_DONE:')
    await stopTriggered

    expect(stoppedAgentId).toBeTruthy()
    const byStep = new Map(toolResults.map((r) => [r.step, r.text]))
    expect(byStep.get('wait')).toContain(`CLI agent ${stoppedAgentId}: ended`)
    expect(byStep.get('wait')).toContain('timedOut=false')
    expect(byStep.get('wait')).toContain('changed=true')
    expect(byStep.get('wait')).not.toMatch(/\bworking\b/i)

    expect(byStep.get('get')).toContain('Lifecycle: ended | Live terminal: no')
    expect(byStep.get('get')).not.toContain('(working)')

    expect(byStep.get('list_working')).toContain('No matching CLI agent sessions found.')
    expect(byStep.get('list_all')).toContain(`${stoppedAgentId} | Claude Code | ended`)

    const persisted = await page.evaluate(async (id) => {
      const res = (await window.opengit.invoke('cliAgents.get', [id])) as {
        ok: boolean
        value?: { id: string; status: string; endedAt: number | null }
      }
      return res.value ?? null
    }, stoppedAgentId)
    expect(persisted?.id).toBe(stoppedAgentId)
    expect(persisted?.endedAt).not.toBeNull()
    expect(persisted?.status).toBe('idle')
  }, 120_000)

  test('stop_cli_agent preserves worktree by default, refuses unsafe cleanup without force (agent stays running), and cleans up merged worktree + local branch while preserving history', async () => {
    const gitIn = (cwd: string, args: string[]): string =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim()

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# bot cli-agents stop cleanup e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), INTERACTIVE_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const repoBase = path.basename(realRepoPath)
    const stopOnlyWtPath = path.join(path.dirname(realRepoPath), `${repoBase}.worktrees`, 'feat-stop-only')
    const cleanupWtPath = path.join(path.dirname(realRepoPath), `${repoBase}.worktrees`, 'feat-stop-cleanup')

    const toolResults: Array<{ step: string; text: string }> = []
    let stopOnlyAgentId = ''
    let cleanupAgentId = ''
    let step = 0

    const ai = await startMultiTurnAi(async (req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool')
      const lastTool = toolMsgs.at(-1)?.text ?? ''

      // Turn 1: Start session in worktree -> wait idle -> stop_cli_agent (stop-only default) -> worktree preserved.
      if (req.lastUser.includes('PHASE_1_STOP_ONLY')) {
        if (step === 0) {
          step = 1
          return {
            type: 'tool_call',
            id: 'sc-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              template: 'Claude E2E Template',
              newBranch: 'feat-stop-only',
              task: 'Stop only work',
            },
          }
        }
        if (step === 1) {
          toolResults.push({ step: 'start_stop_only', text: lastTool })
          stopOnlyAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          step = 2
          return {
            type: 'tool_call',
            id: 'sc-2',
            name: 'wait_cli_agent',
            args: { cliAgentId: stopOnlyAgentId, timeoutSeconds: 20 },
          }
        }
        if (step === 2) {
          toolResults.push({ step: 'wait_stop_only', text: lastTool })
          step = 3
          return {
            type: 'tool_call',
            id: 'sc-3',
            name: 'stop_cli_agent',
            args: { cliAgentId: stopOnlyAgentId },
          }
        }
        toolResults.push({ step: 'stop_only', text: lastTool })
        return `PHASE_1_DONE:${stopOnlyAgentId}`
      }

      // Turn 2: Start session in worktree -> wait idle -> unsafe cleanup refused (dirty; agent stays running) ->
      // merge work cleanly -> stop_cli_agent with removeWorktree: true removes worktree + local branch.
      if (req.lastUser.includes('PHASE_2_STOP_CLEANUP')) {
        if (step === 3) {
          step = 4
          return {
            type: 'tool_call',
            id: 'sc-4',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              template: 'Claude E2E Template',
              newBranch: 'feat-stop-cleanup',
              task: 'Build merged feature',
            },
          }
        }
        if (step === 4) {
          toolResults.push({ step: 'start_cleanup', text: lastTool })
          cleanupAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          step = 5
          return {
            type: 'tool_call',
            id: 'sc-5',
            name: 'wait_cli_agent',
            args: { cliAgentId: cleanupAgentId, timeoutSeconds: 20 },
          }
        }
        if (step === 5) {
          toolResults.push({ step: 'wait_cleanup', text: lastTool })
          // Make the worktree dirty so stop_cli_agent({ removeWorktree: true }) without force MUST refuse!
          await fs.writeFile(path.join(cleanupWtPath, 'dirty-wip.txt'), 'uncommitted work\n')
          step = 6
          return {
            type: 'tool_call',
            id: 'sc-6',
            name: 'stop_cli_agent',
            args: { cliAgentId: cleanupAgentId, removeWorktree: true },
          }
        }
        if (step === 6) {
          toolResults.push({ step: 'stop_cleanup_refused', text: lastTool })
          // Verify agent stayed live in runtime after refusal, then commit and merge cleanly!
          const liveIds = await app!.page.evaluate(async () => {
            const res = (await window.opengit.invoke('cliAgents.listLive', [])) as {
              ok: boolean
              value?: Array<{ cliAgentId: string }>
            }
            return res.ok && Array.isArray(res.value) ? res.value.map((x) => x.cliAgentId) : []
          })
          expect(liveIds).toContain(cleanupAgentId)

          await fs.rm(path.join(cleanupWtPath, 'dirty-wip.txt'))
          await fs.writeFile(path.join(cleanupWtPath, 'merged-feature.txt'), 'completed feature\n')
          gitIn(cleanupWtPath, ['add', 'merged-feature.txt'])
          gitIn(cleanupWtPath, ['commit', '-m', 'Complete feature'])
          gitIn(realRepoPath, ['merge', '--ff-only', 'feat-stop-cleanup'])

          step = 7
          return {
            type: 'tool_call',
            id: 'sc-7',
            name: 'stop_cli_agent',
            args: { cliAgentId: cleanupAgentId, removeWorktree: true },
          }
        }
        toolResults.push({ step: 'stop_cleanup_success', text: lastTool })
        return `PHASE_2_DONE:${cleanupAgentId}`
      }

      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-cli-cleanup-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await configureAi(page, ai.url)
    await page.evaluate(async () => {
      await window.opengit.invoke('cliAgentTemplates.create', [
        {
          name: 'Claude E2E Template',
          about: 'Assigned Claude template for cleanup E2E test',
          harnessId: 'claude',
          model: 'sonnet',
          assignToAllBots: true,
        },
      ])
    })
    const botsPage = await createBot(app, 'Cleanup Orchestrator', 'Tests stop_cli_agent with optional managed worktree cleanup.')

    // Phase 1: stop-only preserves worktree and local branch.
    await sendBotMessage(botsPage, 'PHASE_1_STOP_ONLY', 'PHASE_1_DONE:')
    expect(stopOnlyAgentId).toBeTruthy()
    expect(existsSync(stopOnlyWtPath)).toBe(true)
    expect(gitIn(realRepoPath, ['branch', '--list', 'feat-stop-only'])).toContain('feat-stop-only')

    // Phase 2: unsafe cleanup refused (agent stays running), then merged worktree + branch removed cleanly.
    await sendBotMessage(botsPage, 'PHASE_2_STOP_CLEANUP', 'PHASE_2_DONE:')
    expect(cleanupAgentId).toBeTruthy()

    const byStep = new Map(toolResults.map((r) => [r.step, r.text]))
    expect(byStep.get('stop_only')).toContain('Stopped CLI agent')
    expect(byStep.get('stop_only')).toContain('resumable: yes')
    expect(byStep.get('stop_cleanup_refused')).toContain('agent left running')
    expect(byStep.get('stop_cleanup_refused')).toContain('uncommitted or untracked')
    expect(byStep.get('stop_cleanup_success')).toContain('removed its managed worktree')
    expect(byStep.get('stop_cleanup_success')).toContain('Deleted local branch: feat-stop-cleanup')

    // Worktree directory and local branch are gone, while merged file is in main and CLI history is preserved!
    expect(existsSync(cleanupWtPath)).toBe(false)
    expect(gitIn(realRepoPath, ['branch', '--list', 'feat-stop-cleanup'])).toBe('')
    expect(existsSync(path.join(realRepoPath, 'merged-feature.txt'))).toBe(true)

    const history = await page.evaluate(async (id) => {
      const rec = (await window.opengit.invoke('cliAgents.get', [id])) as {
        ok: boolean
        value?: { id: string; endedAt: number | null; exitReason: string | null }
      }
      const msgs = (await window.opengit.invoke('cliAgents.messages', [id, { limit: 20 }])) as {
        ok: boolean
        value?: { messages: Array<{ text: string }> }
      }
      const live = (await window.opengit.invoke('cliAgents.listLive', [])) as {
        ok: boolean
        value?: Array<{ cliAgentId: string }>
      }
      return {
        rec: rec.value ?? null,
        texts: (msgs.value?.messages ?? []).map((m) => m.text),
        liveIds: (live.value ?? []).map((x) => x.cliAgentId),
      }
    }, cleanupAgentId)

    expect(history.rec?.id).toBe(cleanupAgentId)
    expect(history.rec?.endedAt).not.toBeNull()
    expect(history.rec?.exitReason).toBe('stopped')
    expect(history.texts.some((t) => t.includes('E2E_INITIAL_DONE: Build merged feature'))).toBe(true)
    expect(history.liveIds).not.toContain(cleanupAgentId)
  }, 120_000)
})
