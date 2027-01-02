import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { openSqliteConnection } from '../src/main/db/sqlite'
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
  lastToolResult: string | null
  toolNames: string[]
  calledToolNames: string[]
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
          messages?: {
            role?: string
            content?: unknown
            tool_calls?: Array<{ function?: { name?: string } }>
          }[]
          tools?: { function?: { name?: string } }[]
        }
        const messages: AiMessage[] = (body.messages ?? []).map((m) => ({
          role: m.role ?? '',
          text: extractContentText(m.content),
        }))
        const calledToolNames = (body.messages ?? []).flatMap((m) =>
          (m.tool_calls ?? []).map((tc) => tc.function?.name ?? '').filter(Boolean),
        )
        const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.text ?? ''
        const lastMsg = messages.at(-1)
        const lastToolResult = lastMsg?.role === 'tool' ? lastMsg.text : null
        const toolNames = (body.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean)
        const reply = await handler({ messages, lastUser, lastToolResult, toolNames, calledToolNames })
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

/**
 * Fake `claude` harness supporting scripted watch transitions:
 * - FINISH_DELAYED: SessionStart(ready) -> wait -> UserPromptSubmit -> wait -> Stop(done)
 * - WAIT_PERMISSION: SessionStart(ready) -> wait -> UserPromptSubmit -> wait -> Notification(waiting)
 * - FAIL_TURN: SessionStart(ready) -> wait -> UserPromptSubmit -> wait -> StopFailure(failed)
 * - HOLD_FOREVER: SessionStart(ready) -> wait -> UserPromptSubmit -> holds open until SIGTERM
 */
const WATCH_FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const args = process.argv.slice(2)
const settingsIdx = args.indexOf('--settings')
const settings = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null
const sessionId = 'watch-sess-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'bot-watch-e2e')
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
const prompt = positionals[positionals.length - 1] || ''

// Emit boot-time SessionStart immediately so watch_cli_agent must ignore startup ready.
fireHook('SessionStart', { source: 'startup' })

setTimeout(() => {
  appendLine({
    uuid: 'u-' + (++msgSeq),
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content: prompt },
  })
  fireHook('UserPromptSubmit', { prompt })

  if (prompt.includes('FINISH_DELAYED')) {
    setTimeout(() => {
      appendLine({
        uuid: 'tc-' + (++msgSeq),
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call-1',
              name: 'Bash',
              input: { command: 'git diff HEAD~1 -- SECRET_CMD_MARKER' },
            },
          ],
        },
      })
      appendLine({
        uuid: 'tr-' + (++msgSeq),
        type: 'user',
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call-1',
              content: 'diff --git a/widget.ts b/widget.ts\\n-old\\n+DIFF_MARKER_LINE',
            },
          ],
        },
      })
      const reply = 'E2E_WATCH_DONE: ' + prompt
      appendLine({
        uuid: 'a-' + (++msgSeq),
        type: 'assistant',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }] },
      })
      fireHook('Stop', { last_assistant_message: reply })
    }, 900)
  } else if (prompt.includes('WAIT_PERMISSION')) {
    setTimeout(() => {
      fireHook('PermissionRequest', {
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/SHOULD_NOT_LEAK_CMD' },
      })
    }, 700)
  } else if (prompt.includes('FAIL_TURN')) {
    setTimeout(() => {
      fireHook('StopFailure', { error: 'Simulated turn failure' })
    }, 700)
  }
  // HOLD_FOREVER stays alive in working state until terminated.
}, 350)

// Keep process alive until SIGTERM/SIGINT.
setInterval(() => {}, 60_000)
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
`

describe('Bots CLI agent watch_cli_agent E2E', () => {
  test('bot starts CLI agent, registers one-shot watch, ends turn immediately without polling, and wakes cleanly on turn_complete, waiting, failed, and timeout', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# watch cli agent e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), WATCH_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const wakePrompts: string[] = []
    const toolResults = new Map<string, string>()
    let waitCliAgentCallCount = 0

    let finishAgentId = ''
    let finishWatchId = ''
    let waitingAgentId = ''
    let waitingWatchId = ''
    let failedAgentId = ''
    let failedWatchId = ''
    let timeoutAgentId = ''
    let timeoutWatchId = ''

    const seenTurnKeys = new Map<string, number>()
    const nextStep = (key: string): number => {
      const cur = seenTurnKeys.get(key) ?? 0
      seenTurnKeys.set(key, cur + 1)
      return cur
    }

    const ai = await startMultiTurnAi((req) => {
      // Ensure watch tools are advertised in the bot's tool set and wait_cli_agent is never invoked.
      expect(req.toolNames).toContain('watch_cli_agent')
      expect(req.toolNames).toContain('list_cli_agent_watches')
      expect(req.toolNames).toContain('cancel_cli_agent_watch')
      if (req.calledToolNames.includes('wait_cli_agent')) {
        waitCliAgentCallCount += 1
      }

      const lastTool = req.lastToolResult ?? ''

      // Track any wake turns delivered by watch_cli_agent.
      if (
        req.lastUser.includes('CLI agent') &&
        req.lastUser.includes('Watch ID:') &&
        req.lastToolResult === null
      ) {
        wakePrompts.push(req.lastUser)
      }

      // --- Scenario 1: FINISH_DELAYED (default attention watch -> completed) ---
      if (req.lastUser.includes('SCENARIO_FINISH')) {
        const s = nextStep('finish_reg')
        if (s === 0) {
          return {
            type: 'tool_call',
            id: 'f-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude Watch E2E',
              sessionName: 'Finish Watch Session',
              task: 'FINISH_DELAYED build widget',
            },
          }
        }
        if (s === 1) {
          finishAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'f-2',
            name: 'watch_cli_agent',
            args: { cliAgentId: finishAgentId, timeoutSeconds: 300 },
          }
        }
        if (s === 2) {
          toolResults.set('finish_watch', lastTool)
          finishWatchId = /watchId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          return { type: 'tool_call', id: 'f-3', name: 'list_cli_agent_watches', args: {} }
        }
        toolResults.set('finish_list_active', lastTool)
        return `SCENARIO_FINISH_WATCHING:${finishWatchId}`
      }

      // Wake handler for Scenario 1: read final messages & verify list_cli_agent_watches has 0 active.
      if (finishWatchId && req.lastUser.includes(finishWatchId)) {
        const s = nextStep('finish_wake')
        if (s === 0) {
          return { type: 'tool_call', id: 'fw-1', name: 'get_cli_agent', args: { cliAgentId: finishAgentId } }
        }
        if (s === 1) {
          toolResults.set('finish_wake_get', lastTool)
          return { type: 'tool_call', id: 'fw-2', name: 'read_cli_agent_messages', args: { cliAgentId: finishAgentId } }
        }
        if (s === 2) {
          toolResults.set('finish_wake_msgs', lastTool)
          return { type: 'tool_call', id: 'fw-3', name: 'list_cli_agent_watches', args: {} }
        }
        if (s === 3) {
          toolResults.set('finish_wake_list', lastTool)
          return { type: 'tool_call', id: 'fw-4', name: 'close_cli_agent', args: { cliAgentId: finishAgentId } }
        }
        return `WAKE_FINISH_OK:${finishWatchId}`
      }

      // --- Scenario 2: WAIT_PERMISSION (default attention watch -> waiting) ---
      if (req.lastUser.includes('SCENARIO_WAITING')) {
        const s = nextStep('waiting_reg')
        if (s === 0) {
          return {
            type: 'tool_call',
            id: 'w-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude Watch E2E',
              sessionName: 'Waiting Session',
              task: 'WAIT_PERMISSION edit file',
            },
          }
        }
        if (s === 1) {
          waitingAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'w-2',
            name: 'watch_cli_agent',
            args: { cliAgentId: waitingAgentId, timeoutSeconds: 300 },
          }
        }
        waitingWatchId = /watchId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
        return `SCENARIO_WAITING_WATCHING:${waitingWatchId}`
      }

      if (waitingWatchId && req.lastUser.includes(waitingWatchId)) {
        const s = nextStep('waiting_wake')
        if (s === 0) {
          return { type: 'tool_call', id: 'ww-1', name: 'close_cli_agent', args: { cliAgentId: waitingAgentId } }
        }
        return `WAKE_WAITING_OK:${waitingWatchId}`
      }

      // --- Scenario 3: FAIL_TURN (turn_complete on StopFailure) ---
      if (req.lastUser.includes('SCENARIO_FAILED')) {
        const s = nextStep('failed_reg')
        if (s === 0) {
          return {
            type: 'tool_call',
            id: 'fl-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude Watch E2E',
              sessionName: 'Failed Session',
              task: 'FAIL_TURN trigger error',
            },
          }
        }
        if (s === 1) {
          failedAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'fl-2',
            name: 'watch_cli_agent',
            args: { cliAgentId: failedAgentId, until: 'turn_complete', timeoutSeconds: 300 },
          }
        }
        failedWatchId = /watchId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
        return `SCENARIO_FAILED_WATCHING:${failedWatchId}`
      }

      if (failedWatchId && req.lastUser.includes(failedWatchId)) {
        const s = nextStep('failed_wake')
        if (s === 0) {
          return { type: 'tool_call', id: 'flw-1', name: 'close_cli_agent', args: { cliAgentId: failedAgentId } }
        }
        return `WAKE_FAILED_OK:${failedWatchId}`
      }

      // --- Scenario 4: Timeout wake (HOLD_FOREVER + 2s timeout) ---
      if (req.lastUser.includes('SCENARIO_TIMEOUT')) {
        const s = nextStep('timeout_reg')
        if (s === 0) {
          return {
            type: 'tool_call',
            id: 'to-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude Watch E2E',
              sessionName: 'Timeout Session',
              task: 'HOLD_FOREVER stall',
            },
          }
        }
        if (s === 1) {
          timeoutAgentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          return {
            type: 'tool_call',
            id: 'to-2',
            name: 'watch_cli_agent',
            args: { cliAgentId: timeoutAgentId, until: 'turn_complete', timeoutSeconds: 2 },
          }
        }
        timeoutWatchId = /watchId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
        return `SCENARIO_TIMEOUT_WATCHING:${timeoutWatchId}`
      }

      if (timeoutWatchId && req.lastUser.includes(timeoutWatchId)) {
        const s = nextStep('timeout_wake')
        if (s === 0) {
          return { type: 'tool_call', id: 'tow-1', name: 'close_cli_agent', args: { cliAgentId: timeoutAgentId } }
        }
        return `WAKE_TIMEOUT_OK:${timeoutWatchId}`
      }

      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-watch-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await configureAi(page, ai.url)
    await page.evaluate(async () => {
      await window.opengit.invoke('cliAgentTemplates.create', [
        {
          name: 'Claude Watch E2E',
          about: 'Assigned Claude template for watch E2E tests',
          harnessId: 'claude',
          model: 'sonnet',
          assignToAllBots: true,
        },
      ])
    })
    const botsPage = await createBot(app, 'Watch Coordinator', 'Watches CLI agents without polling.')

    // 1. Start + default attention watch -> bot finishes turn immediately, then wakes automatically when done with text-only output.
    await sendBotMessage(botsPage, 'SCENARIO_FINISH', 'SCENARIO_FINISH_WATCHING:')
    expect(finishWatchId).toBeTruthy()
    expect(toolResults.get('finish_watch')).toContain('Condition: attention')
    expect(toolResults.get('finish_list_active')).toContain(finishWatchId)

    await botsPage.getByTestId('bot-transcript').getByText(`WAKE_FINISH_OK:${finishWatchId}`).waitFor({ timeout: 30_000 })
    expect(toolResults.get('finish_wake_get')).toContain('Lifecycle: idle')
    expect(toolResults.get('finish_wake_msgs')).toContain('E2E_WATCH_DONE: FINISH_DELAYED build widget')
    expect(toolResults.get('finish_wake_msgs')).toContain('SECRET_CMD_MARKER')
    expect(toolResults.get('finish_wake_list')).toContain('No active CLI agent watches.')
    expect(wakePrompts[0]).toContain(finishWatchId)
    expect(wakePrompts[0]).toContain(finishAgentId)
    expect(wakePrompts[0]).toContain('Outcome: `completed`')
    expect(wakePrompts[0]).toContain('E2E_WATCH_DONE')
    expect(wakePrompts[0]).toContain('Final assistant response')
    expect(wakePrompts[0]).toContain('truncated: false')
    expect(wakePrompts[0]).not.toContain('SECRET_CMD_MARKER')
    expect(wakePrompts[0]).not.toContain('DIFF_MARKER_LINE')
    expect(wakePrompts[0]).not.toContain('tool_call')
    expect(wakePrompts[0]).not.toContain('tool_result')
    expect(wakePrompts[0]).not.toContain('Recent messages:')

    // 2. Default attention watch wakes on interactive waiting with waiting-specific guidance and no leaked tool/command.
    await sendBotMessage(botsPage, 'SCENARIO_WAITING', 'SCENARIO_WAITING_WATCHING:')
    await botsPage.getByTestId('bot-transcript').getByText(`WAKE_WAITING_OK:${waitingWatchId}`).waitFor({ timeout: 30_000 })
    expect(wakePrompts[1]).toContain(waitingWatchId)
    expect(wakePrompts[1]).toContain('Condition: `attention`')
    expect(wakePrompts[1]).toContain('Outcome: `waiting`')
    expect(wakePrompts[1]).toContain('send_cli_agent_message')
    expect(wakePrompts[1]).not.toContain('SHOULD_NOT_LEAK_CMD')

    // 3. Failed turn wake with failure guidance.
    await sendBotMessage(botsPage, 'SCENARIO_FAILED', 'SCENARIO_FAILED_WATCHING:')
    await botsPage.getByTestId('bot-transcript').getByText(`WAKE_FAILED_OK:${failedWatchId}`).waitFor({ timeout: 30_000 })
    expect(wakePrompts[2]).toContain(failedWatchId)
    expect(wakePrompts[2]).toContain('Outcome: `failed`')
    expect(wakePrompts[2]).toContain('Simulated turn failure')
    expect(wakePrompts[2]).toMatch(/silently retry/i)

    // 4. Timeout wake with timeout hint & non-polling guidance.
    await sendBotMessage(botsPage, 'SCENARIO_TIMEOUT', 'SCENARIO_TIMEOUT_WATCHING:')
    await botsPage.getByTestId('bot-transcript').getByText(`WAKE_TIMEOUT_OK:${timeoutWatchId}`).waitFor({ timeout: 30_000 })
    expect(wakePrompts[3]).toContain(timeoutWatchId)
    expect(wakePrompts[3]).toContain('Outcome: `timed-out`')
    expect(wakePrompts[3]).toContain('timedOut: true')
    expect(wakePrompts[3]).toContain('Timeout hint:')
    expect(wakePrompts[3]).toContain('wait_cli_agent')

    // Strictly 4 wakes (no duplicates) and zero wait_cli_agent polling!
    await new Promise((r) => setTimeout(r, 400))
    expect(wakePrompts).toHaveLength(4)
    expect(waitCliAgentCallCount).toBe(0)
  }, 120_000)

  test('persists active watch across restart, reconciles and wakes once on recovery, and never emits duplicate wake on subsequent restart', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# watch restart e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), WATCH_FAKE_CLAUDE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const realRepoPath = await fs.realpath(fixture.dir)
    const wakePrompts: string[] = []
    let agentId = ''
    let watchId = ''
    let regStep = 0
    let wakeStep = 0

    const ai = await startMultiTurnAi((req) => {
      const lastTool = req.lastToolResult ?? ''

      if (
        req.lastUser.includes('CLI agent') &&
        req.lastUser.includes('Watch ID:') &&
        req.lastToolResult === null
      ) {
        wakePrompts.push(req.lastUser)
      }

      if (req.lastUser.includes('REGISTER_RESTART_WATCH')) {
        if (regStep === 0) {
          regStep = 1
          return {
            type: 'tool_call',
            id: 'r-1',
            name: 'start_cli_agent',
            args: {
              repoPath: realRepoPath,
              worktreePath: realRepoPath,
              template: 'Claude Watch E2E',
              sessionName: 'Restart Watch Agent',
              task: 'HOLD_FOREVER across restart',
            },
          }
        }
        if (regStep === 1) {
          agentId = /cliAgentId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
          regStep = 2
          return {
            type: 'tool_call',
            id: 'r-2',
            name: 'watch_cli_agent',
            args: { cliAgentId: agentId, until: 'ended', timeoutSeconds: 3600 },
          }
        }
        watchId = /watchId:\s*(\S+)/.exec(lastTool)?.[1] ?? ''
        return `WATCH_REGISTERED_FOR_RESTART:${watchId}`
      }

      if (watchId && req.lastUser.includes(watchId)) {
        if (wakeStep === 0) {
          wakeStep = 1
          return { type: 'tool_call', id: 'rw-1', name: 'get_cli_agent', args: { cliAgentId: agentId } }
        }
        return `RESTART_RECOVERY_WAKE_OK:${watchId}`
      }

      return 'UNEXPECTED'
    })
    cleanups.push(() => ai.close())

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-watch-restart-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    // --- Launch 1: register active watch, verify DB persistence, then close cleanly ---
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()
    await configureAi(app.page, ai.url)
    await app.page.evaluate(async () => {
      await window.opengit.invoke('cliAgentTemplates.create', [
        {
          name: 'Claude Watch E2E',
          about: 'Assigned Claude template for restart recovery watch E2E test',
          harnessId: 'claude',
          model: 'sonnet',
          assignToAllBots: true,
        },
      ])
    })
    const botsPage1 = await createBot(app, 'Restart Watcher', 'Recovers watches across restarts.')
    await sendBotMessage(botsPage1, 'REGISTER_RESTART_WATCH', 'WATCH_REGISTERED_FOR_RESTART:')
    expect(agentId).toBeTruthy()
    expect(watchId).toBeTruthy()
    expect(wakePrompts).toHaveLength(0)

    // Close Launch 1: cliAgentWatches.shutdown() preserves the active watch before terminal.shutdown() ends the PTY.
    await app.close()
    app = null

    // Verify watch persisted as 'active' in opengit.sqlite while CLI agent ended on shutdown.
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const inspect = openSqliteConnection(dbPath)
    try {
      const watchRow = inspect.prepare('SELECT status FROM cli_agent_watches WHERE id = ?').get(watchId)
      expect(watchRow?.status).toBe('active')
    } finally {
      inspect.close()
    }

    // --- Launch 2: startup reconciliation fires watch ONCE and wakes the bot headlessly ---
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await waitFor(
      () => Promise.resolve(wakePrompts.length),
      (n) => n >= 1,
      'restart recovery watch wake',
      25_000,
    )
    expect(wakePrompts).toHaveLength(1)
    expect(wakePrompts[0]).toContain(watchId)
    expect(wakePrompts[0]).toContain(agentId)

    // Open Bots window and verify the bot processed the wake and replied RESTART_RECOVERY_WAKE_OK.
    const botsPage2 = await openBotsWindow(app, { trigger: 'tab-bar' })
    await botsPage2.getByText('Restart Watcher').first().click()
    await botsPage2.getByTestId('bot-transcript').getByText(`RESTART_RECOVERY_WAKE_OK:${watchId}`).waitFor({ timeout: 20_000 })

    await app.close()
    app = null

    // --- Launch 3: subsequent restart must emit STRICTLY ZERO duplicate wakes ---
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await new Promise((r) => setTimeout(r, 1_500))
    expect(wakePrompts).toHaveLength(1)
  }, 120_000)
})
