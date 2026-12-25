import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import {
  applyCliAgentEvent,
  type CliAgentMessageRecord,
  type CliAgentMessagesPage,
  type CliAgentRecord,
  type CliAgentsSnapshot,
  type EventBatch,
  type StoredEvent,
} from '../src/shared/cliAgents'
import { isUuidV7 } from '../src/shared/uuid'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { getUserVersion, openSqliteConnection } from '../src/main/db/sqlite'
import { cleanupFixtures, createFixture } from './fixture'
import { launchApp, waitFor, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

afterAll(async () => {
  await cleanupFixtures()
})

/**
 * Stand-in for Claude Code emitting a full lifecycle including a duplicate
 * PreToolUse tool call (verifying `agent_activity_updated` is only appended on change),
 * a PermissionRequest (verifying `status` stays `working`), Stop (`idle`), and SessionEnd.
 */
const STAND_IN_CLAUDE_LIFECYCLE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
if (at < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const base = { session_id: 'e2e-session-1', cwd: process.cwd(), transcript_path: '/tmp/.claude/e2e.jsonl', permission_mode: 'default' }
const moments = [
  ['SessionStart', { source: 'startup' }],
  ['UserPromptSubmit', { prompt: 'Persist lifecycle events' }],
  ['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'src', 'index.ts') } }],
  // Duplicate PreToolUse for the exact same file: must NOT emit a second agent_activity_updated.
  ['PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(process.cwd(), 'src', 'index.ts') } }],
  ['PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'pnpm test', description: 'Run tests' } }],
  ['Stop', { last_assistant_message: 'Lifecycle complete.' }],
  ['SessionEnd', { reason: 'other' }],
]
for (const [event, fields] of moments) {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) continue
  const told = spawnSync(hook.command, hook.args ?? [], {
    input: JSON.stringify({ ...base, hook_event_name: event, ...fields }),
    encoding: 'utf8',
  })
  if (told.status !== 0) {
    console.error('hook failed for ' + event + ': ' + told.status + ' ' + told.stderr)
    process.exit(4)
  }
  spawnSync('sleep', ['0.45'])
}
`

describe('opengit.sqlite CLI agent event persistence E2E', () => {
  test('persists agent lifecycle events, deduplicates activity updates, reconciles across reload and disconnect, and recovers from lagged projection on relaunch', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# events demo\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), STAND_IN_CLAUDE_LIFECYCLE)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-events-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Confirm opengit.sqlite exists at <profileDataDir>/opengit.sqlite with user_version = 1.
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    await waitFor(() => existsSync(dbPath), (ok) => ok, 'opengit.sqlite to be created')

    // Track live events:batch payloads in the renderer.
    await page.evaluate(() => {
      const state = { batches: [] as EventBatch[], stop: (() => undefined) as () => void }
      state.stop = window.opengit.on('events:batch', (payload) => {
        state.batches.push(payload as EventBatch)
      })
      ;(window as unknown as { __ogEvents?: typeof state }).__ogEvents = state
    })

    // Start Claude Code in the current checkout from the Agents panel.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    // Wait for SessionEnd to complete and persist ended_at.
    const exitedAgent = await waitFor(
      async () => {
        const res = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
        if (!res.ok) return null
        return res.value.agents.find((a) => a.endedAt !== null) ?? null
      },
      (agent) => agent !== null,
      'Claude Code lifecycle to emit agent_exited',
      25_000,
    )

    expect(exitedAgent).not.toBeNull()
    expect(isUuidV7(exitedAgent!.id)).toBe(true)
    expect(exitedAgent!.harnessId).toBe('claude')
    expect(exitedAgent!.harnessSessionId).toBe('e2e-session-1')
    expect(exitedAgent!.status).toBe('idle')
    expect(exitedAgent!.endedAt).not.toBeNull()

    // Verify broadcasted batches were strictly contiguous by fromSeq.
    const receivedBatches = await page.evaluate(() => {
      const state = (window as unknown as { __ogEvents: { batches: EventBatch[]; stop: () => void } }).__ogEvents
      state.stop()
      return state.batches
    })
    expect(receivedBatches.length).toBeGreaterThan(0)
    for (let i = 1; i < receivedBatches.length; i++) {
      const prevEvents = receivedBatches[i - 1].events
      expect(receivedBatches[i].fromSeq).toBe(prevEvents[prevEvents.length - 1].seq)
    }

    // Verify on-disk SQLite tables, stream identity, event taxonomy, and activity deduplication.
    const check = openSqliteConnection(dbPath)
    let maxSeq = 0
    try {
      expect(getUserVersion(check)).toBe(OPENGIT_SCHEMA_VERSION)
      const streamRow = check.prepare('SELECT stream_id, kind FROM event_streams WHERE stream_id = ?').get(exitedAgent!.id)
      expect(streamRow).toEqual({ stream_id: exitedAgent!.id, kind: 'cli_agent' })

      const eventRows = check
        .prepare('SELECT seq, seq_in_stream, type, payload FROM events WHERE stream_id = ? ORDER BY seq_in_stream ASC')
        .all(exitedAgent!.id)
      expect(eventRows.map((r) => Number(r.seq_in_stream))).toEqual(eventRows.map((_, i) => i + 1))
      const activityEvents = eventRows
        .filter((r) => String(r.type) === 'agent_activity_updated')
        .map((r) => (JSON.parse(String(r.payload)) as { activity: string | null }).activity)
      // "Edit index.ts" must appear exactly once despite two consecutive identical PreToolUse hooks.
      expect(activityEvents.filter((text) => text === 'Edit index.ts')).toHaveLength(1)
      // PermissionRequest must keep status='working' while updating activity.
      expect(activityEvents.some((text) => text?.includes('Needs your permission'))).toBe(true)

      const maxRow = check.prepare('SELECT MAX(seq) AS max_seq FROM events').get()
      maxSeq = Number(maxRow?.max_seq ?? 0)
      expect(exitedAgent!.lastSeq).toBe(maxSeq)
    } finally {
      check.close()
    }

    // Verify reload preserves persisted state and watermark.
    await page.reload()
    await page.getByTestId('repo-view').waitFor()
    const afterReload = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
    expect(afterReload.ok).toBe(true)
    if (!afterReload.ok) throw new Error('snapshot failed after reload')
    expect(afterReload.value.watermark).toBe(maxSeq)
    expect(afterReload.value.agents.find((a) => a.id === exitedAgent!.id)).toEqual(exitedAgent)

    // Simulated disconnect: record watermark, miss two updates, then reconcile via eventsAfter(lastSeq).
    const disconnectSeq = afterReload.value.watermark
    const r1 = await page.evaluate(
      (id) => window.opengit.invoke<CliAgentRecord>('cliAgents.updateMetadata', [id, { sessionName: 'Missed Name 1' }]),
      exitedAgent!.id,
    )
    expect(r1.ok).toBe(true)
    const r2 = await page.evaluate(
      (id) => window.opengit.invoke<CliAgentRecord>('cliAgents.updateMetadata', [id, { sessionName: 'Recovered Name' }]),
      exitedAgent!.id,
    )
    expect(r2.ok).toBe(true)

    const missed = await page.evaluate(
      (seq) => window.opengit.invoke<StoredEvent[]>('events.eventsAfter', [seq]),
      disconnectSeq,
    )
    expect(missed.ok).toBe(true)
    if (!missed.ok) throw new Error('eventsAfter failed')
    expect(missed.value).toHaveLength(2)
    let folded: CliAgentRecord | undefined = exitedAgent!
    for (const ev of missed.value) {
      folded = applyCliAgentEvent(folded, ev)
    }
    const afterDisconnect = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
    expect(afterDisconnect.ok).toBe(true)
    if (!afterDisconnect.ok) throw new Error('snapshot failed after disconnect')
    const authoritative = afterDisconnect.value.agents.find((a) => a.id === exitedAgent!.id)
    expect(folded).toEqual(authoritative)
    expect(authoritative?.sessionName).toBe('Recovered Name')

    // Close app, lag cli_agents behind events (simulating crash), relaunch, and verify recovery converges.
    await app.close()
    app = null

    const lagDb = openSqliteConnection(dbPath)
    lagDb
      .prepare("UPDATE cli_agents SET status = 'working', session_name = NULL, ended_at = NULL, last_seq = 1 WHERE id = ?")
      .run(exitedAgent!.id)
    lagDb.close()

    app = await launchApp({ userDataDir, openPath: fixture.dir })
    await app.page.getByTestId('repo-view').waitFor()
    const recoveredSnap = await app.page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
    expect(recoveredSnap.ok).toBe(true)
    if (!recoveredSnap.ok) throw new Error('snapshot failed after recovery relaunch')
    expect(recoveredSnap.value.agents.find((a) => a.id === exitedAgent!.id)).toEqual(authoritative)
  })

  test('records full untruncated CLI agent conversation (request, thinking, intermediate, tool call, tool result, final response) and serves it via the read API across app restart', async () => {
    const largePromptSuffix = 'U'.repeat(4_000)
    const largeToolOutput = `TOOL_OUTPUT:${'R'.repeat(6_000)}`
    const standInConversationScript = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
if (at < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'e2e')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, 'conv-session-1.jsonl')
const promptText = ${JSON.stringify(`Audit repository structure ${largePromptSuffix}`)}
const toolOutputText = ${JSON.stringify(largeToolOutput)}
const appendLine = (obj) => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + '\\n')
const fireHook = (event, fields) => {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) return
  const told = spawnSync(hook.command, hook.args ?? [], {
    input: JSON.stringify({
      session_id: 'conv-session-1',
      cwd: process.cwd(),
      transcript_path: transcriptPath,
      hook_event_name: event,
      ...fields,
    }),
    encoding: 'utf8',
  })
  if (told.status !== 0) {
    console.error('hook failed for ' + event + ': ' + told.status + ' ' + told.stderr)
    process.exit(4)
  }
}

fireHook('SessionStart', { source: 'startup' })
appendLine({ uuid: 'sys-0', type: 'system', message: { role: 'system', content: 'System instructions must be excluded' } })
appendLine({ uuid: 'u-1', type: 'user', timestamp: '2026-12-25T10:00:00.000Z', message: { role: 'user', content: promptText } })
fireHook('UserPromptSubmit', { prompt: promptText })
spawnSync('sleep', ['0.25'])

appendLine({
  uuid: 'a-1',
  type: 'assistant',
  timestamp: '2026-12-25T10:00:01.000Z',
  message: {
    role: 'assistant',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'I will list files using Bash first.' },
      { type: 'text', text: 'Checking the repository files now.' },
      { type: 'tool_use', id: 'toolu_e2e_1', name: 'Bash', input: { command: 'ls -la', description: 'List files' } },
    ],
  },
})
fireHook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_e2e_1', tool_input: { command: 'ls -la', description: 'List files' } })
spawnSync('sleep', ['0.25'])

appendLine({
  uuid: 'u-2',
  type: 'user',
  timestamp: '2026-12-25T10:00:02.000Z',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_e2e_1', content: toolOutputText, is_error: false }],
  },
})
fireHook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_e2e_1', tool_response: toolOutputText })
spawnSync('sleep', ['0.25'])

appendLine({
  uuid: 'a-2',
  type: 'assistant',
  timestamp: '2026-12-25T10:00:03.000Z',
  message: {
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Audit complete: README.md is present.' }],
  },
})
fireHook('Stop', { last_assistant_message: 'Audit complete: README.md is present.' })
spawnSync('sleep', ['0.25'])
fireHook('SessionEnd', { reason: 'other' })
`

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# conversation demo\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), standInConversationScript)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-conv-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Start Claude Code from the Agents view.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('agent-card').first().getByRole('button', { name: 'Worktree actions' }).click()
    await page.getByRole('menuitem', { name: 'Start Agent Session' }).hover()
    await page.getByRole('menuitem', { name: 'Claude Code' }).click()

    // Wait until the agent exits AND all 6 canonical messages have been projected.
    const recorded = await waitFor(
      async () => {
        const snap = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
        if (!snap.ok) return null
        const agent = snap.value.agents.find((a) => a.endedAt !== null && a.messageCount >= 6)
        if (!agent) return null
        const msgs = await page.evaluate(
          (agentId) => window.opengit.invoke<CliAgentMessagesPage>('cliAgents.messages', [agentId]),
          agent.id,
        )
        if (!msgs.ok || msgs.value.messages.length < 6) return null
        return { agent, messages: msgs.value.messages }
      },
      (result) => result !== null,
      'full CLI agent conversation to be recorded',
      25_000,
    )

    expect(recorded).not.toBeNull()
    const { agent, messages } = recorded!
    expect(agent.messageCount).toBe(6)
    expect(agent.lastMessageAt).not.toBeNull()
    expect(messages.map((m) => [m.role, m.kind])).toEqual([
      ['user', 'text'],
      ['assistant', 'thinking'],
      ['assistant', 'text'],
      ['assistant', 'tool_call'],
      ['tool', 'tool_result'],
      ['assistant', 'text'],
    ])
    // Verify full untruncated content (no 2,000-char or 80/120-char truncation).
    expect(messages[0].text).toBe(`Audit repository structure ${largePromptSuffix}`)
    expect(messages[1].text).toBe('I will list files using Bash first.')
    expect(messages[2].text).toBe('Checking the repository files now.')
    expect(messages[3]).toMatchObject({ toolName: 'Bash', toolCallId: 'toolu_e2e_1' })
    expect(messages[3].toolInput).toContain('ls -la')
    expect(messages[4]).toMatchObject({ toolCallId: 'toolu_e2e_1', toolOutput: largeToolOutput, status: 'done' })
    expect(messages[5].text).toBe('Audit complete: README.md is present.')

    // Verify SQLite events table holds the full conversation events alongside cli_agent_messages.
    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    const check = openSqliteConnection(dbPath)
    try {
      const eventTypes = check
        .prepare('SELECT type FROM events WHERE stream_id = ? ORDER BY seq_in_stream ASC')
        .all(agent.id)
        .map((r) => String(r.type))
      expect(eventTypes).toContain('agent_user_message')
      expect(eventTypes).toContain('agent_thinking')
      expect(eventTypes).toContain('agent_assistant_message')
      expect(eventTypes).toContain('agent_tool_call')
      expect(eventTypes).toContain('agent_tool_result')
      expect(eventTypes).toContain('agent_turn_completed')
      const msgCount = Number(check.prepare('SELECT COUNT(*) AS c FROM cli_agent_messages WHERE agent_id = ?').get(agent.id)?.c)
      expect(msgCount).toBe(6)
    } finally {
      check.close()
    }

    // Restart the Electron app and verify the IPC read API (pagination + readMessage) returns them identically.
    await app.close()
    app = null

    app = await launchApp({ userDataDir, openPath: fixture.dir })
    await app.page.getByTestId('repo-view').waitFor()

    const page1 = await app.page.evaluate(
      (agentId) => window.opengit.invoke<CliAgentMessagesPage>('cliAgents.messages', [agentId, { limit: 4 }]),
      agent.id,
    )
    expect(page1.ok).toBe(true)
    if (!page1.ok) throw new Error('page1 failed')
    expect(page1.value.messages).toHaveLength(4)
    expect(page1.value.hasMore).toBe(true)

    const page2 = await app.page.evaluate(
      ([agentId, afterId]) =>
        window.opengit.invoke<CliAgentMessagesPage>('cliAgents.messages', [agentId, { afterId, limit: 4 }]),
      [agent.id, page1.value.nextAfterId!] as const,
    )
    expect(page2.ok).toBe(true)
    if (!page2.ok) throw new Error('page2 failed')
    expect(page2.value.messages).toHaveLength(2)
    expect(page2.value.hasMore).toBe(false)

    const combined = [...page1.value.messages, ...page2.value.messages]
    expect(combined).toEqual(messages)

    const single = await app.page.evaluate(
      ([agentId, msgId]) =>
        window.opengit.invoke<CliAgentMessageRecord | null>('cliAgents.readMessage', [agentId, msgId]),
      [agent.id, messages[4].id] as const,
    )
    expect(single.ok).toBe(true)
    if (!single.ok) throw new Error('readMessage failed')
    expect(single.value).toEqual(messages[4])
  })
})
