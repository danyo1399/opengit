import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, describe, expect, test } from 'vitest'
import { CLI_AGENT_STREAM_KIND, type CliAgentsSnapshot } from '../src/shared/cliAgents'
import { MISSING_CONFIG_NOTICE } from '../src/shared/cliSessions'
import { generateUuidV7 } from '../src/shared/uuid'
import { OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { openSqliteConnection } from '../src/main/db/sqlite'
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

async function openCliSessionsFromMenu(launched: LaunchedApp): Promise<void> {
  await launched.electron.evaluate(({ BrowserWindow, Menu }) => {
    const viewMenu = Menu.getApplicationMenu()!.getMenuItemById('view')!
    const item = viewMenu.submenu!.items.find((entry) => entry.label === 'CLI Sessions')!
    const win = BrowserWindow.getAllWindows()[0]
    item.click(undefined as never, win, win.webContents)
  })
  await launched.page.getByTestId('cli-sessions-view').waitFor()
}

describe('Global CLI Sessions view E2E', () => {
  test('captures full frozen launch config (with secret redaction), renders live transcript updates and final exit state, supports filters/search, displays legacy missing-config fallback, and persists across restart', async () => {
    const largeToolOutput = `E2E_UNTRUNCATED_RESULT:${'Z'.repeat(3_500)}`
    const releaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-sessions-gate-'))
    cleanups.push(() => fs.rm(releaseDir, { recursive: true, force: true }))
    const releaseFile = path.join(releaseDir, 'release.flag')
    const attachFile = path.join(releaseDir, 'notes.txt')
    await fs.writeFile(attachFile, 'Attachment content for E2E\n')

    const standInClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const at = args.indexOf('--settings')
if (at < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[at + 1], 'utf8'))
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'cli-sessions-e2e')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, 'sess-live-1.jsonl')
const toolOutputText = ${JSON.stringify(largeToolOutput)}
const releasePath = ${JSON.stringify(releaseFile)}
const appendLine = (obj) => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + '\\n')
const fireHook = (event, fields) => {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) return
  const told = spawnSync(hook.command, hook.args ?? [], {
    input: JSON.stringify({
      session_id: 'sess-live-1',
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
appendLine({ uuid: 'u-1', type: 'user', timestamp: '2026-12-26T10:00:00.000Z', message: { role: 'user', content: 'Review architecture and run checks' } })
fireHook('UserPromptSubmit', { prompt: 'Review architecture and run checks' })
spawnSync('sleep', ['0.25'])

appendLine({
  uuid: 'a-1',
  type: 'assistant',
  timestamp: '2026-12-26T10:00:01.000Z',
  message: {
    role: 'assistant',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 'Let me inspect files first before concluding.' },
      { type: 'text', text: 'Running directory check now.' },
      { type: 'tool_use', id: 'toolu_live_1', name: 'Bash', input: { command: 'ls -la', description: 'List files' } },
    ],
  },
})
fireHook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_live_1', tool_input: { command: 'ls -la', description: 'List files' } })
spawnSync('sleep', ['0.25'])

appendLine({
  uuid: 'u-2',
  type: 'user',
  timestamp: '2026-12-26T10:00:02.000Z',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: 'toolu_live_1', content: toolOutputText, is_error: false }],
  },
})
fireHook('PostToolUse', { tool_name: 'Bash', tool_use_id: 'toolu_live_1', tool_response: toolOutputText })

// Pause while live so the E2E test can inspect the active session and verify live append!
const deadline = Date.now() + 20000
while (!fs.existsSync(releasePath) && Date.now() < deadline) {
  spawnSync('sleep', ['0.15'])
}

appendLine({
  uuid: 'a-2',
  type: 'assistant',
  timestamp: '2026-12-26T10:00:05.000Z',
  message: {
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'LIVE_FINAL_RESPONSE: All checks passed.' }],
  },
})
fireHook('Stop', { last_assistant_message: 'LIVE_FINAL_RESPONSE: All checks passed.' })
spawnSync('sleep', ['0.25'])
fireHook('SessionEnd', { reason: 'completed' })
`

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli sessions demo\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), standInClaude)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-sessions-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    // Configure model override, allow-all-tools, and setup commands (including a secret token to test redaction).
    const secretToken = 'sk-proj-supersecret1234567890abcdef'
    const realRepoPath = await fs.realpath(fixture.dir)
    await page.evaluate(
      async ({ repoPath, secret }) => {
        await window.opengit.invoke('app.updateSettings', [
          {
            agents: {
              defaultAgent: 'claude',
              setupCommands: {
                [repoPath]: `echo setup-ready\nOPENAI_API_KEY=${secret} true`,
              },
              configs: {
                claude: {
                  allowAllTools: true,
                  defaultModel: 'claude-sonnet-4-5',
                },
              },
            },
          },
        ])
      },
      { repoPath: realRepoPath, secret: secretToken },
    )

    // Launch a fully configured session in a new worktree via the Start an Agent Session dialog.
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('start-agent-session').click()
    await page.getByTestId('session-prompt').waitFor()
    await page.getByTestId('session-prompt').fill('Review architecture and run checks')
    await page.getByTestId('session-file-input').setInputFiles(attachFile)
    await page.getByTestId('session-attachment-chip').waitFor()
    await page.getByRole('button', { name: 'Start an Agent Session' }).click()

    // Wait until the live session has recorded its initial tool_call + tool_result while still running!
    await waitFor(
      async () => {
        const snap = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
        if (!snap.ok) return false
        return snap.value.agents.some((a) => a.endedAt === null && a.messageCount >= 4)
      },
      (ok) => ok,
      'live session to record initial multi-step messages',
      25_000,
    )

    // Open CLI Sessions from the real Electron View menu.
    await openCliSessionsFromMenu(app)
    await page.getByTestId('cli-session-row').first().waitFor()
    await page.getByTestId('cli-session-row').first().click()
    await page.getByTestId('cli-session-header').waitFor()

    // Verify live status badge, frozen launch configuration, secret redaction, and initial transcript.
    await expect.poll(async () => page.getByTestId('cli-session-detail-status').innerText()).toBe('Working')
    expect(await page.getByTestId('cli-session-config-model').innerText()).toContain('claude-sonnet-4-5')
    expect(await page.getByTestId('cli-session-config-allow-all').innerText()).toBe('Enabled')
    const setupText = await page.getByTestId('cli-session-config-setup').innerText()
    expect(setupText).toContain('echo setup-ready')
    expect(setupText).toContain('OPENAI_API_KEY=[redacted]')
    expect(setupText).not.toContain(secretToken)
    expect(await page.getByTestId('cli-session-config-attachments').innerText()).toContain('notes.txt')
    expect(await page.getByTestId('cli-session-config-trust-paths').innerText()).toContain('.worktrees')
    const launchCmd = await page.getByTestId('cli-session-launch-command').innerText()
    expect(launchCmd).toContain('--dangerously-skip-permissions')
    expect(launchCmd).toContain("--model 'claude-sonnet-4-5'")
    expect(launchCmd).not.toContain(secretToken)

    // Verify thinking block (collapsed by default -> expandable) & full untruncated paired tool output.
    const thinking = page.getByTestId('cli-session-thinking').first()
    await thinking.waitFor()
    expect(await thinking.getAttribute('open')).toBeNull()
    await thinking.locator('summary').click()
    expect(await page.getByTestId('cli-session-thinking-body').first().innerText()).toContain(
      'Let me inspect files first before concluding.',
    )
    expect(await page.getByTestId('cli-session-tool-output').first().innerText()).toBe(largeToolOutput)

    // Release the stand-in agent so it emits its final response, turn completion, and SessionEnd live!
    await fs.writeFile(releaseFile, 'go\n')

    // Verify live append of final assistant message, turn completion marker, and final ended/exit info!
    await page
      .getByTestId('cli-session-transcript')
      .getByText('LIVE_FINAL_RESPONSE: All checks passed.')
      .waitFor({ timeout: 20_000 })
    await page.getByTestId('cli-session-turn-marker').first().waitFor()
    await expect.poll(async () => page.getByTestId('cli-session-detail-status').innerText()).toBe('Ended')
    await page.getByTestId('cli-session-detail-exit').waitFor()
    expect(await page.getByTestId('cli-session-detail-exit').innerText()).toContain('completed')

    // Close app, seed a legacy session without config_json (with recorded messages), and relaunch to verify
    // persistence across restart + legacy "Configuration not recorded" fallback + filters/search.
    await app.close()
    app = null

    const dbPath = path.join(userDataDir, 'opengit.sqlite')
    expect(existsSync(dbPath)).toBe(true)
    const legacyId = generateUuidV7(Date.now() - 10_000)
    const seed = openSqliteConnection(dbPath)
    try {
      seed.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run(
        legacyId,
        CLI_AGENT_STREAM_KIND,
        1_700_000_000_000,
      )
      const insertEv = seed.prepare(
        'INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, ?, ?, ?, ?)',
      )
      const r1 = insertEv.run(
        legacyId,
        1,
        'agent_created',
        JSON.stringify({
          harnessId: 'codex',
          repoPath: '/repos/legacy-repo',
          worktreePath: null,
          cwd: '/repos/legacy-repo',
          branch: 'legacy-branch',
          task: 'Legacy recorded task',
          sessionName: 'Legacy Historical Session',
          harnessSessionId: 'legacy-codex-1',
          status: 'idle',
          activity: null,
        }),
        1_700_000_000_000,
      )
      const r2 = insertEv.run(
        legacyId,
        2,
        'agent_user_message',
        JSON.stringify({ text: 'Legacy prompt text', turnId: 't-leg', sourceKey: 'leg-1' }),
        1_700_000_001_000,
      )
      seed
        .prepare(
          `INSERT INTO cli_agents (
            id, harness_id, repo_path, worktree_path, cwd, branch, task, session_name,
            harness_session_id, status, activity, config_json, exit_code, exit_reason,
            message_count, last_message_at, last_seq, created_at, updated_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          legacyId,
          'codex',
          '/repos/legacy-repo',
          null,
          '/repos/legacy-repo',
          'legacy-branch',
          'Legacy recorded task',
          'Legacy Historical Session',
          'legacy-codex-1',
          'idle',
          null,
          1_700_000_001_000,
          Number(r2.lastInsertRowid),
          1_700_000_000_000,
          1_700_000_002_000,
          1_700_000_002_000,
        )
      seed
        .prepare(
          `INSERT INTO cli_agent_messages (
            agent_id, event_seq, role, kind, text, status, turn_id, source_key, at
          ) VALUES (?, ?, 'user', 'text', ?, 'done', 't-leg', 'leg-1', ?)`,
        )
        .run(legacyId, Number(r2.lastInsertRowid), 'Legacy prompt text', 1_700_000_001_000)
      void r1
    } finally {
      seed.close()
    }

    // Relaunch and verify both sessions persist, filters work, and legacy row shows "Configuration not recorded".
    app = await launchApp({ userDataDir, openPath: fixture.dir })
    await app.page.getByTestId('repo-view').waitFor()
    await openCliSessionsFromMenu(app)

    await expect.poll(async () => app!.page.getByTestId('cli-session-row').count()).toBe(2)

    // Filter by harness = codex -> only legacy session shown.
    await app.page.getByTestId('cli-sessions-harness-filter').selectOption('codex')
    await expect.poll(async () => app!.page.getByTestId('cli-session-row').count()).toBe(1)
    await app.page.getByTestId('cli-session-row').first().click()
    await app.page.getByTestId('cli-session-config-missing').waitFor()
    expect(await app.page.getByTestId('cli-session-config-missing').innerText()).toContain(MISSING_CONFIG_NOTICE)
    await app.page.getByText('Legacy prompt text').waitFor()

    // Clear filter and search for the configured session.
    await app.page.getByTestId('cli-sessions-clear-filters').click()
    await expect.poll(async () => app!.page.getByTestId('cli-session-row').count()).toBe(2)
    await app.page.getByTestId('cli-sessions-search').fill('Review architecture')
    await expect.poll(async () => app!.page.getByTestId('cli-session-row').count()).toBe(1)
    await app.page.getByTestId('cli-session-row').first().click()
    await app.page
      .getByTestId('cli-session-transcript')
      .getByText('LIVE_FINAL_RESPONSE: All checks passed.')
      .waitFor()
    expect(await app.page.getByTestId('cli-session-config-model').innerText()).toContain('claude-sonnet-4-5')
  })

  test('renders degraded database banner cleanly when opengit.sqlite is from a newer schema version', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-sessions-degraded-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    const dbPath = path.join(userDataDir, 'opengit.sqlite')

    // Seed an opengit.sqlite with a future user_version so recovery latches degraded mode cleanly.
    const futureDb = openSqliteConnection(dbPath)
    futureDb.exec(`PRAGMA user_version = ${OPENGIT_SCHEMA_VERSION + 10};`)
    futureDb.close()

    app = await launchApp({ userDataDir })
    await app.page.getByTestId('welcome-view').waitFor()
    await openCliSessionsFromMenu(app)

    await app.page.getByTestId('cli-sessions-degraded-banner').waitFor()
    expect(await app.page.getByTestId('cli-sessions-degraded-banner').innerText()).toContain('newer-version')
    await app.page.getByText('CLI sessions unavailable').waitFor()
  })

  test('resuming a paused/ended session after restart reuses the same CLI Sessions entry, continues its transcript timeline, and updates saved-session visibility across lifecycle', async () => {
    const gateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-resume-e2e-gate-'))
    cleanups.push(() => fs.rm(gateDir, { recursive: true, force: true }))
    const releaseResumeExit = path.join(gateDir, 'release-resume-exit.flag')

    const resumableClaude = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const settingsAt = args.indexOf('--settings')
if (settingsAt < 0) { console.error('started without settings'); process.exit(2) }
const settings = JSON.parse(fs.readFileSync(args[settingsAt + 1], 'utf8'))
const resumeAt = args.indexOf('--resume')
const isResume = resumeAt >= 0
const sessionId = isResume ? args[resumeAt + 1] : 'sess-e2e-resume-1'
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', 'cli-resume-e2e')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, sessionId + '.jsonl')
const releaseFile = ${JSON.stringify(releaseResumeExit)}
const appendLine = (obj) => fs.appendFileSync(transcriptPath, JSON.stringify(obj) + '\\n')
const fireHook = (event, fields) => {
  const hook = settings.hooks[event]?.[0]?.hooks?.[0]
  if (!hook) return
  const told = spawnSync(hook.command, hook.args ?? [], {
    input: JSON.stringify({
      session_id: sessionId,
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

if (!isResume) {
  fireHook('SessionStart', { source: 'startup' })
  appendLine({ uuid: 'u-1', type: 'user', timestamp: '2026-12-26T11:00:00.000Z', message: { role: 'user', content: 'Initial task before restart' } })
  fireHook('UserPromptSubmit', { prompt: 'Initial task before restart' })
  spawnSync('sleep', ['0.2'])
  appendLine({
    uuid: 'a-1',
    type: 'assistant',
    timestamp: '2026-12-26T11:00:01.000Z',
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'FIRST_RUN_REPLY: Initial pass done.' }] },
  })
  fireHook('Stop', { last_assistant_message: 'FIRST_RUN_REPLY: Initial pass done.' })
  spawnSync('sleep', ['0.2'])
  fireHook('SessionEnd', { reason: 'completed' })
} else {
  fireHook('SessionStart', { source: 'resume' })
  // Wait until E2E inspects the reopened live/Idle state and saved-session disappearance.
  const deadline = Date.now() + 25000
  while (!fs.existsSync(releaseFile) && Date.now() < deadline) {
    spawnSync('sleep', ['0.15'])
  }
  appendLine({ uuid: 'u-2', type: 'user', timestamp: '2026-12-26T11:05:00.000Z', message: { role: 'user', content: 'Continue after restart' } })
  fireHook('UserPromptSubmit', { prompt: 'Continue after restart' })
  spawnSync('sleep', ['0.2'])
  appendLine({
    uuid: 'a-2',
    type: 'assistant',
    timestamp: '2026-12-26T11:05:01.000Z',
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'RESUMED_RUN_REPLY: Continued cleanly.' }] },
  })
  fireHook('Stop', { last_assistant_message: 'RESUMED_RUN_REPLY: Continued cleanly.' })
  spawnSync('sleep', ['0.2'])
  fireHook('SessionEnd', { reason: 'completed' })
}
`

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli sessions resume e2e\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'claude'), resumableClaude)
      await fs.chmod(path.join(f.path('bin'), 'claude'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-resume-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    await app.page.getByTestId('repo-view').waitFor()
    await app.page.getByTestId('graph-row').first().waitFor()

    // Launch initial session in a worktree and let it complete (becoming ended + persisted as a paused saved session).
    await app.page.getByRole('radio', { name: 'Agents' }).click()
    await app.page.getByTestId('agents-view').waitFor()
    await app.page.getByTestId('start-agent-session').click()
    await app.page.getByTestId('session-prompt').waitFor()
    await app.page.getByTestId('session-prompt').fill('Initial task before restart')
    await app.page.getByRole('button', { name: 'Start an Agent Session' }).click()

    let originalAgentId = ''
    await waitFor(
      async () => {
        const snap = await app!.page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
        if (!snap.ok) return false
        const ended = snap.value.agents.find((a) => a.endedAt !== null && a.messageCount >= 2 && a.harnessSessionId === 'sess-e2e-resume-1')
        if (ended) originalAgentId = ended.id
        return Boolean(ended)
      },
      (ok) => ok,
      'initial session to finish and persist transcript',
      25_000,
    )

    // Ensure saved paused session is persisted on disk before restarting.
    const savedPath = path.join(userDataDir, 'saved-agent-sessions.json')
    await waitFor(
      async () => {
        try {
          const parsed = JSON.parse(await fs.readFile(savedPath, 'utf8')) as Array<{ sessionId: string }>
          return parsed.some((s) => s.sessionId === 'sess-e2e-resume-1')
        } catch {
          return false
        }
      },
      (ok) => ok,
      'saved paused session to be persisted',
      10_000,
    )

    // Restart app cleanly.
    await app.close()
    app = null

    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()

    // Paused session appears in Agents panel -> click it to resume!
    const pausedRow = page.getByTestId('agent-session-paused').first()
    await pausedRow.waitFor({ timeout: 15_000 })
    await pausedRow.click()

    // Saved paused session disappears and the resumed live terminal is adopted.
    await expect.poll(async () => page.getByTestId('agent-session-paused').count(), { timeout: 15_000 }).toBe(0)
    await expect
      .poll(
        async () =>
          page.evaluate(async (id) => {
            const res = (await window.opengit.invoke('cliAgents.listLive', [])) as {
              ok: boolean
              value?: Array<{ cliAgentId: string }>
            }
            return res.ok && Array.isArray(res.value) && res.value.some((item) => item.cliAgentId === id)
          }, originalAgentId),
        { timeout: 15_000 },
      )
      .toBe(true)

    // Open CLI Sessions view: must contain EXACTLY ONE session entry (same id), now live/Idle, with prior transcript intact!
    await openCliSessionsFromMenu(app)
    await expect.poll(async () => page.getByTestId('cli-session-row').count(), { timeout: 10_000 }).toBe(1)
    await page.getByTestId('cli-session-row').first().click()
    await page.getByTestId('cli-session-header').waitFor()
    await expect.poll(async () => page.getByTestId('cli-session-detail-status').innerText(), { timeout: 10_000 }).toBe('Idle')
    await page.getByTestId('cli-session-transcript').getByText('FIRST_RUN_REPLY: Initial pass done.').waitFor({ timeout: 10_000 })

    // Verify DB snapshot still has exactly one record with the original id.
    const liveSnap = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
    expect(liveSnap.ok).toBe(true)
    if (liveSnap.ok) {
      expect(liveSnap.value.agents.map((a) => a.id)).toEqual([originalAgentId])
      expect(liveSnap.value.agents[0].endedAt).toBeNull()
      expect(liveSnap.value.agents[0].config?.resumed).toBe(true)
    }

    // Release the resumed stand-in claude so it appends follow-up turn messages and exits.
    await fs.writeFile(releaseResumeExit, 'go\n')

    // Transcript continues seamlessly on the same timeline and transitions back to Ended with full message count!
    await page.getByTestId('cli-session-transcript').getByText('RESUMED_RUN_REPLY: Continued cleanly.').waitFor({ timeout: 20_000 })
    await expect.poll(async () => page.getByTestId('cli-session-detail-status').innerText(), { timeout: 15_000 }).toBe('Ended')
    await expect.poll(async () => page.getByTestId('cli-session-row').count()).toBe(1)

    const finalSnap = await page.evaluate(() => window.opengit.invoke<CliAgentsSnapshot>('cliAgents.snapshot', []))
    expect(finalSnap.ok).toBe(true)
    if (finalSnap.ok) {
      expect(finalSnap.value.agents).toHaveLength(1)
      expect(finalSnap.value.agents[0].id).toBe(originalAgentId)
      expect(finalSnap.value.agents[0].endedAt).not.toBeNull()
      expect(finalSnap.value.agents[0].messageCount).toBe(4)
    }

    // Saved paused session returns on exit because the session is still resumable!
    await waitFor(
      async () => {
        try {
          const parsed = JSON.parse(await fs.readFile(savedPath, 'utf8')) as Array<{ sessionId: string }>
          return parsed.some((s) => s.sessionId === 'sess-e2e-resume-1')
        } catch {
          return false
        }
      },
      (ok) => ok,
      'saved paused session to return after resumed session exited',
      10_000,
    )
  }, 120_000)

  test('records merged Antigravity --settings with artifactReviewPolicy: always-proceed in CLI Sessions launch command when Turbo mode is enabled without modifying global Antigravity settings', async () => {
    const argsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-sessions-agy-'))
    cleanups.push(() => fs.rm(argsDir, { recursive: true, force: true }))
    const argsFile = path.join(argsDir, 'agy-invocations.jsonl')

    const standInAgy = `#!/usr/bin/env node
const fs = require('node:fs')
if (process.argv.includes('--version')) {
  process.stdout.write('1.6.7\\n')
  process.exit(0)
}
fs.appendFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null }) + '\\n')
process.exit(0)
`

    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# antigravity turbo cli sessions demo\n')
      f.commit('Initial', '2026-12-01T10:00:00Z')
      await fs.mkdir(f.path('bin'), { recursive: true })
      await fs.writeFile(path.join(f.path('bin'), 'agy'), standInAgy)
      await fs.chmod(path.join(f.path('bin'), 'agy'), 0o755)
      await fs.mkdir(f.path('home'), { recursive: true })
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-sessions-agy-data-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
    app = await launchApp({ userDataDir, openPath: fixture.dir, path: fixture.path('bin'), home: fixture.path('home') })
    const { page } = app
    await page.getByTestId('repo-view').waitFor()
    await page.getByTestId('graph-row').first().waitFor()

    await page.evaluate(async () => {
      await window.opengit.invoke('app.updateSettings', [
        {
          agents: {
            defaultAgent: 'antigravity',
            configs: {
              antigravity: { allowAllTools: true, defaultModel: 'gemini-2.5-pro' },
            },
          },
        },
      ])
    })

    await page.getByRole('radio', { name: 'Agents' }).click()
    await page.getByTestId('agents-view').waitFor()
    await page.getByTestId('start-agent-session').click()
    await page.getByTestId('session-prompt').waitFor()
    await page.getByTestId('session-prompt').fill('Verify Turbo launch command')
    await page.getByRole('button', { name: 'Start an Agent Session' }).click()

    await waitFor(
      async () => {
        try {
          const text = await fs.readFile(argsFile, 'utf8')
          return text.trim().split('\n').filter(Boolean).length >= 1
        } catch {
          return false
        }
      },
      (ok) => ok,
      'stand-in agy to be invoked',
      20_000,
    )

    const invocations = (await fs.readFile(argsFile, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { argv: string[]; disableAutoUpdate: string | null })
    const agyArgs = invocations[0].argv
    expect(invocations[0].disableAutoUpdate).toBe('1')
    expect(agyArgs.filter((a) => a === '--settings')).toHaveLength(1)
    const settingsIdx = agyArgs.indexOf('--settings')
    const settingsVal = agyArgs[settingsIdx + 1]
    const parsedSettings =
      process.platform === 'win32'
        ? JSON.parse(await fs.readFile(settingsVal, 'utf8'))
        : JSON.parse(settingsVal)
    expect(parsedSettings).toEqual({
      trustedWorkspaces: expect.arrayContaining([expect.stringContaining('.worktrees')]),
      artifactReviewPolicy: 'always-proceed',
    })
    expect(agyArgs).toContain('--dangerously-skip-permissions')

    // Wait for launch() -> adoptLaunchedResult() to finish opening the launched checkout tab
    // before opening CLI Sessions, so openRepo(worktreePath) cannot race and close CLI Sessions.
    await page.getByTestId('terminal-tab').first().waitFor({ timeout: 20_000 })

    // Open CLI Sessions view and verify frozen launch command reflects the actual launch.
    await openCliSessionsFromMenu(app)
    await page.getByTestId('cli-session-row').first().waitFor()
    await page.getByTestId('cli-session-row').first().click()
    await page.getByTestId('cli-session-header').waitFor()

    expect(await page.getByTestId('cli-session-config-allow-all').innerText()).toBe('Enabled')
    const launchCmd = await page.getByTestId('cli-session-launch-command').innerText()
    expect(launchCmd).toContain('--dangerously-skip-permissions')
    expect(launchCmd).toContain('--settings')
    if (process.platform === 'win32') {
      expect(launchCmd).toContain('antigravity-settings.json')
    } else {
      expect(launchCmd).toContain('"artifactReviewPolicy":"always-proceed"')
      expect(launchCmd).toContain('"trustedWorkspaces"')
    }

    // Global ~/.gemini/antigravity-cli/settings.json must never be mutated with artifactReviewPolicy.
    const globalSettingsPath = path.join(fixture.path('home'), '.gemini', 'antigravity-cli', 'settings.json')
    if (existsSync(globalSettingsPath)) {
      const globalSettings = JSON.parse(await fs.readFile(globalSettingsPath, 'utf8')) as Record<string, unknown>
      expect(globalSettings.artifactReviewPolicy).toBeUndefined()
    }
  }, 120_000)
})
