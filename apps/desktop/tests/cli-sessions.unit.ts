import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyCliAgentEvent,
  buildCliAgentLaunchConfig,
  CLI_AGENT_STREAM_KIND,
  parseCustomAgentCommand,
  redactCliConfigText,
  type CliAgentMessageRecord,
  type CliAgentMessagesPage,
  type CliAgentRecord,
  type CliAgentsSnapshot,
  type EventBatch,
  type StoredEvent,
} from '../src/shared/cliAgents'
import {
  filterCliAgents,
  formatLaunchConfigText,
  formatTranscriptText,
  groupCliAgentTranscript,
  MISSING_CONFIG_NOTICE,
} from '../src/shared/cliSessions'
import { generateUuidV7 } from '../src/shared/uuid'
import { clearActivity } from '../src/main/activity'
import { createCliAgentsService } from '../src/main/cliAgents'
import { clearDatabaseAlerts } from '../src/main/db/alerts'
import { migrateDatabase } from '../src/main/db/migrator'
import { OPENGIT_MIGRATIONS, OPENGIT_SCHEMA_VERSION, openOpengitDb } from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { captureLaunchConfigForTerminal } from '../src/main/terminal'

vi.mock('@renderer/api/client', () => ({
  api: {
    cliAgents: {
      snapshot: vi.fn(),
      get: vi.fn(),
      messages: vi.fn(),
    },
    events: {
      eventsAfter: vi.fn(),
    },
  },
}))

const { createCliAgentsStore, selectCliAgentsList, selectSelectedCliAgent } = await import(
  '@renderer/state/cliAgentsStore'
)

const tempDirs: string[] = []
const closeables: Array<() => void> = []

async function makeTempDir(prefix = 'opengit-cli-sessions-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    try {
      close()
    } catch {
      // Ignore cleanup errors.
    }
  }
  clearActivity('application')
  clearDatabaseAlerts()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('opengit.sqlite migration v6 -> v7 & config/exit projection', () => {
  it('migrates a real v6 database to v7 preserving legacy rows with null config/exit, projects new create/exit, and rebuilds deterministically from events', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    // Seed a real v6 database with a legacy cli_agents row (no config_json/exit_code/exit_reason).
    const legacyId = generateUuidV7(1_700_000_001_000)
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 6),
      maxKnownVersion: 6,
    })
    raw.prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)').run(
      legacyId,
      CLI_AGENT_STREAM_KIND,
      1_000,
    )
    raw
      .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, ?, ?, ?, ?)')
      .run(
        legacyId,
        1,
        'agent_created',
        JSON.stringify({
          harnessId: 'claude',
          repoPath: '/repos/legacy',
          worktreePath: null,
          cwd: '/repos/legacy',
          branch: 'main',
          task: 'Legacy task',
          sessionName: 'Legacy session',
          harnessSessionId: 'legacy-sess-1',
          status: 'idle',
          activity: null,
        }),
        1_000,
      )
    raw
      .prepare('INSERT INTO events (stream_id, seq_in_stream, type, payload, at) VALUES (?, ?, ?, ?, ?)')
      .run(legacyId, 2, 'agent_exited', JSON.stringify({ exitCode: 0, reason: 'legacy-done' }), 2_000)
    raw
      .prepare(
        `INSERT INTO cli_agents (
          id, harness_id, repo_path, worktree_path, cwd, branch, task, session_name,
          harness_session_id, status, activity, message_count, last_message_at,
          last_seq, created_at, updated_at, ended_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 2, 1000, 2000, 2000)`,
      )
      .run(
        legacyId,
        'claude',
        '/repos/legacy',
        null,
        '/repos/legacy',
        'main',
        'Legacy task',
        'Legacy session',
        'legacy-sess-1',
        'idle',
        null,
      )
    raw.close()

    // Upgrade v6 -> current (>= v7).
    const db = openOpengitDb(dbPath)
    closeables.push(() => db.close())
    expect(OPENGIT_SCHEMA_VERSION).toBeGreaterThanOrEqual(7)
    expect(db.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)

    // Existing row is preserved with null config_json / exit_code / exit_reason.
    const legacyBeforeRebuild = db.getCliAgent(legacyId)!
    expect(legacyBeforeRebuild.config).toBeNull()
    expect(legacyBeforeRebuild.exitCode).toBeNull()
    expect(legacyBeforeRebuild.exitReason).toBeNull()
    expect(legacyBeforeRebuild.sessionName).toBe('Legacy session')

    // Append a new v7 session with launch config and exit code/reason.
    const newId = generateUuidV7(1_700_000_005_000)
    const config = buildCliAgentLaunchConfig({
      harnessId: 'claude',
      agentName: 'Claude Code',
      launchCommand: "claude --settings '/tmp/s.json' --dangerously-skip-permissions --model 'sonnet' 'Audit'",
      model: 'sonnet',
      allowAllTools: true,
      setupCommands: ['pnpm install'],
      trustPaths: ['/repos/app.worktrees/feat'],
      attachments: [{ name: 'spec.md', path: '/tmp/spec.md', image: false }],
      task: 'Audit',
      sessionName: 'Audit session',
      hooksKind: 'claude',
      hookSettingsCreated: true,
    })

    db.appendEvents({
      streamId: newId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repos/app',
            worktreePath: '/repos/app.worktrees/feat',
            cwd: '/repos/app.worktrees/feat',
            branch: 'feat',
            task: 'Audit',
            sessionName: 'Audit session',
            harnessSessionId: null,
            status: 'idle',
            activity: null,
            config,
          },
          at: 5_000,
        },
        { type: 'agent_started', payload: {}, at: 5_001 },
        { type: 'agent_exited', payload: { exitCode: 137, reason: 'killed' }, at: 9_000 },
      ],
    })

    const liveNew = db.getCliAgent(newId)!
    expect(liveNew.config).toEqual(config)
    expect(liveNew.exitCode).toBe(137)
    expect(liveNew.exitReason).toBe('killed')
    expect(liveNew.endedAt).toBe(9_000)

    // Verify applyCliAgentEvent matches SQLite 1:1.
    let folded: CliAgentRecord | undefined
    for (const ev of db.streamEvents(newId)) {
      folded = applyCliAgentEvent(folded, ev)
    }
    expect(folded).toEqual(liveNew)

    // Deterministic rebuild from events preserves config on new row, null config on legacy row,
    // and projects exit_code/exit_reason from agent_exited events.
    const { replayed } = db.rebuildCliAgentProjections()
    expect(replayed).toBe(5)
    expect(db.getCliAgent(newId)).toEqual(liveNew)
    const legacyAfterRebuild = db.getCliAgent(legacyId)!
    expect(legacyAfterRebuild.config).toBeNull()
    expect(legacyAfterRebuild.exitCode).toBe(0)
    expect(legacyAfterRebuild.exitReason).toBe('legacy-done')
  })
})

describe('launch config snapshot capture & secret redaction', () => {
  it('redacts URL credentials, bearer/basic auth, secret env vars, secret CLI flags, and provider tokens', () => {
    const raw = [
      'OPENAI_API_KEY=sk-proj-1234567890abcdefghij',
      "GH_TOKEN='ghp_123456789012345678901234567890'",
      'my-agent --api-key "sk-ant-secretvalue1234567890"',
      '--token=glpat-abcdefghijklmnopqrst',
      'https://alice:supersecret@github.com/org/repo.git',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9',
      'Basic dXNlcjpwYXNzMTIzNDU2',
      'OPENGIT_AGENT_NOTE=/tmp/note.json',
      'OPENCODE_CONFIG_CONTENT={"model":"anthropic/claude-sonnet-4-5"}',
    ].join(' ')

    const redacted = redactCliConfigText(raw)
    expect(redacted).not.toContain('sk-proj-1234567890abcdefghij')
    expect(redacted).not.toContain('ghp_123456789012345678901234567890')
    expect(redacted).not.toContain('sk-ant-secretvalue1234567890')
    expect(redacted).not.toContain('glpat-abcdefghijklmnopqrst')
    expect(redacted).not.toContain('supersecret')
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(redacted).not.toContain('dXNlcjpwYXNzMTIzNDU2')
    // Non-secret opengit/opencode env vars must stay intact.
    expect(redacted).toContain('OPENGIT_AGENT_NOTE=/tmp/note.json')
    expect(redacted).toContain('OPENCODE_CONFIG_CONTENT={"model":"anthropic/claude-sonnet-4-5"}')
  })

  it('captures full launch config for known agents including model override/default, allowAllTools, setup commands, trustPaths, attachments, and hooks', () => {
    const withOverride = captureLaunchConfigForTerminal(
      '/repos/demo.worktrees/feat',
      {
        harnessId: 'claude',
        hooks: 'claude',
        repoPath: '/repos/demo',
        worktreePath: '/repos/demo.worktrees/feat',
        branch: 'feat',
        task: 'Fix auth bug',
        sessionName: 'Fix auth',
        launch: {
          agentName: 'Claude Code',
          setupCommands: ['pnpm install', 'export API_KEY=sk-1234567890123456789012345 && npm run build'],
          allowAllTools: true,
          model: 'claude-sonnet-4-5',
          trustPaths: ['/repos/demo.worktrees/feat'],
          attachments: [{ path: '/tmp/notes/trace.log', image: false }],
        },
      },
      '/tmp/agent-status/t1.settings.json',
      'darwin',
    )

    expect(withOverride.harnessId).toBe('claude')
    expect(withOverride.agentName).toBe('Claude Code')
    expect(withOverride.model).toBe('claude-sonnet-4-5')
    expect(withOverride.usesDefaultModel).toBe(false)
    expect(withOverride.allowAllTools).toBe(true)
    expect(withOverride.setupCommands).toEqual(['pnpm install', 'export API_KEY=[redacted] && npm run build'])
    expect(withOverride.trustPaths).toEqual(['/repos/demo.worktrees/feat'])
    expect(withOverride.attachments).toEqual([{ name: 'trace.log', path: '/tmp/notes/trace.log', image: false }])
    expect(withOverride.hooksKind).toBe('claude')
    expect(withOverride.hookSettingsCreated).toBe(true)
    expect(withOverride.customCommand).toBeNull()
    expect(withOverride.customArgs).toEqual([])
    expect(withOverride.launchCommand).toContain("claude --settings '/tmp/agent-status/t1.settings.json'")
    expect(withOverride.launchCommand).toContain('--dangerously-skip-permissions')
    expect(withOverride.launchCommand).toContain("--model 'claude-sonnet-4-5'")
    expect(withOverride.launchCommand).not.toContain('sk-1234567890123456789012345')

    const withDefaultModel = captureLaunchConfigForTerminal(
      '/repos/demo',
      {
        harnessId: 'codex',
        repoPath: '/repos/demo',
        task: 'Check tests',
        launch: {
          agentName: 'Codex',
          allowAllTools: false,
          model: null,
          trustPaths: ['/repos/demo'],
        },
      },
      undefined,
      'darwin',
    )
    expect(withDefaultModel.model).toBeNull()
    expect(withDefaultModel.usesDefaultModel).toBe(true)
    expect(withDefaultModel.allowAllTools).toBe(false)
    expect(withDefaultModel.hooksKind).toBeNull()
    expect(withDefaultModel.hookSettingsCreated).toBe(false)

    // Antigravity Turbo mode merges artifactReviewPolicy: always-proceed on POSIX, omits it when disabled,
    // and reflects staged antigravitySettingsFile on Windows for start and resume.
    const agyTurboPosix = captureLaunchConfigForTerminal(
      '/repos/demo',
      {
        harnessId: 'antigravity',
        repoPath: '/repos/demo',
        task: 'Audit',
        launch: {
          agentName: 'Antigravity CLI',
          allowAllTools: true,
          trustPaths: ['/repos/demo'],
        },
      },
      undefined,
      'darwin',
    )
    expect(agyTurboPosix.launchCommand).toContain(
      `--settings '${JSON.stringify({ trustedWorkspaces: ['/repos/demo'], artifactReviewPolicy: 'always-proceed' })}'`,
    )

    const agyNormalPosix = captureLaunchConfigForTerminal(
      '/repos/demo',
      {
        harnessId: 'antigravity',
        repoPath: '/repos/demo',
        task: 'Audit',
        launch: {
          agentName: 'Antigravity CLI',
          allowAllTools: false,
          trustPaths: ['/repos/demo'],
        },
      },
      undefined,
      'darwin',
    )
    expect(agyNormalPosix.launchCommand).toContain(`--settings '${JSON.stringify({ trustedWorkspaces: ['/repos/demo'] })}'`)
    expect(agyNormalPosix.launchCommand).not.toContain('artifactReviewPolicy')

    const agyWinResume = captureLaunchConfigForTerminal(
      'C:\\repos\\demo',
      {
        harnessId: 'antigravity',
        repoPath: 'C:\\repos\\demo',
        harnessSessionId: 'conv-win-1',
        launch: {
          agentName: 'Antigravity CLI',
          allowAllTools: true,
          resumed: true,
          trustPaths: ['C:\\repos\\demo'],
          antigravitySettingsFile: 'C:\\profile\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json',
        },
      },
      undefined,
      'win32',
    )
    expect(agyWinResume.launchCommand).toContain(
      "--settings 'C:\\profile\\cli-agent-runtime\\sessions\\s1\\antigravity-settings.json'",
    )
    expect(agyWinResume.launchCommand).toContain("--conversation 'conv-win-1'")
  })

  it('parses custom agent command & arguments without duplicating {task} and redacts secrets', () => {
    const parsed = parseCustomAgentCommand('my-runner --fast --api-key secretvalue123 {task} --verbose')
    expect(parsed).toEqual({
      customCommand: 'my-runner',
      customArgs: ['--fast', '--api-key', '[redacted]', '--verbose'],
    })

    const cfg = captureLaunchConfigForTerminal(
      '/repos/demo',
      {
        harnessId: 'custom',
        repoPath: '/repos/demo',
        task: 'Refactor parser',
        sessionName: 'Custom run',
        launch: {
          agentName: 'my-runner',
          customCommand: 'my-runner --fast --token ghp_123456789012345678901234567890 {task}',
          setupCommands: ['echo ready'],
        },
      },
      undefined,
      'darwin',
    )

    expect(cfg.harnessId).toBe('custom')
    expect(cfg.customCommand).toBe('my-runner')
    expect(cfg.customArgs).toEqual(['--fast', '--token', '[redacted]'])
    expect(cfg.launchCommand).toContain("my-runner --fast --token [redacted] 'Refactor parser'")
    expect(cfg.launchCommand).not.toContain('ghp_123456789012345678901234567890')
  })
})

describe('CliAgentsApi filters, search, and backward/tail message pagination', () => {
  it('supports repo, worktree, harness, lifecycle, date range, and text query filters while preserving repoPath/status/liveOnly semantics', async () => {
    const dir = await makeTempDir()
    let clock = 10_000
    const service = createCliAgentsService({
      dataDir: () => dir,
      emitEvent: () => undefined,
      now: () => clock,
    })
    closeables.push(() => service.shutdown())
    service.open()

    // 1. Live working Claude in repoA linked worktree (at t=10_000)
    const a1 = service.terminalHooks.createFromTerminal('term-1', {
      harnessId: 'claude',
      repoPath: '/repos/alpha',
      worktreePath: '/repos/alpha.worktrees/feat-login',
      cwd: '/repos/alpha.worktrees/feat-login',
      branch: 'feat/login',
      task: 'Implement OAuth login',
      sessionName: 'OAuth Login',
      harnessSessionId: 'hs-oauth-1',
      initialStatus: 'working',
    })!

    // 2. Live idle Codex in repoA main checkout (at t=20_000)
    clock = 20_000
    const a2 = service.terminalHooks.createFromTerminal('term-2', {
      harnessId: 'codex',
      repoPath: '/repos/alpha',
      worktreePath: null,
      cwd: '/repos/alpha',
      branch: 'main',
      task: 'Review database queries',
      sessionName: 'DB Review',
      harnessSessionId: 'hs-db-2',
      initialStatus: 'idle',
    })!

    // 3. Ended OpenCode in repoB (at t=30_000 -> exited at t=35_000 with exitCode 1)
    clock = 30_000
    const a3 = service.terminalHooks.createFromTerminal('term-3', {
      harnessId: 'opencode',
      repoPath: '/repos/beta',
      worktreePath: '/repos/beta.worktrees/fix-crash',
      cwd: '/repos/beta.worktrees/fix-crash',
      branch: 'fix/crash',
      task: 'Investigate startup crash',
      sessionName: 'Crash Triage',
      harnessSessionId: 'hs-crash-3',
      initialStatus: 'idle',
    })!
    clock = 35_000
    service.terminalHooks.handleTerminalClosed('term-3', 1)

    // Sorted by most recent activity descending: a3 (35k), a2 (20k), a1 (10k).
    const all = await service.cliAgentsApi.list()
    expect(all.map((a) => a.id)).toEqual([a3.id, a2.id, a1.id])

    // Preserved legacy semantics: status='idle' matches both live idle (a2) and ended (a3), liveOnly filters ended.
    expect((await service.cliAgentsApi.list({ status: 'idle' })).map((a) => a.id)).toEqual([a3.id, a2.id])
    expect((await service.cliAgentsApi.list({ status: 'idle', liveOnly: true })).map((a) => a.id)).toEqual([a2.id])
    expect((await service.cliAgentsApi.list({ repoPath: '/repos/alpha' })).map((a) => a.id)).toEqual([a2.id, a1.id])

    // New lifecycle filters.
    expect((await service.cliAgentsApi.list({ lifecycle: 'working' })).map((a) => a.id)).toEqual([a1.id])
    expect((await service.cliAgentsApi.list({ lifecycle: 'idle' })).map((a) => a.id)).toEqual([a2.id])
    expect((await service.cliAgentsApi.list({ lifecycle: 'ended' })).map((a) => a.id)).toEqual([a3.id])

    // Worktree & harness filters.
    expect(
      (await service.cliAgentsApi.list({ worktreePath: '/repos/alpha.worktrees/feat-login' })).map((a) => a.id),
    ).toEqual([a1.id])
    expect((await service.cliAgentsApi.list({ worktreePath: '/repos/alpha' })).map((a) => a.id)).toEqual([a2.id])
    expect((await service.cliAgentsApi.list({ harnessId: 'codex' })).map((a) => a.id)).toEqual([a2.id])

    // Date bounds on activity vs createdAt.
    expect((await service.cliAgentsApi.list({ fromAt: 15_000, toAt: 25_000 })).map((a) => a.id)).toEqual([a2.id])
    expect(
      (await service.cliAgentsApi.list({ fromAt: 31_000, dateField: 'activity' })).map((a) => a.id),
    ).toEqual([a3.id])
    expect(
      (await service.cliAgentsApi.list({ fromAt: 31_000, dateField: 'createdAt' })).map((a) => a.id),
    ).toEqual([])

    // Text search across sessionName, task, branch, repo name/path, harness id, display name, harnessSessionId.
    expect((await service.cliAgentsApi.list({ query: 'oauth' })).map((a) => a.id)).toEqual([a1.id])
    expect((await service.cliAgentsApi.list({ query: 'hs-db-2' })).map((a) => a.id)).toEqual([a2.id])
    expect((await service.cliAgentsApi.list({ query: 'fix/crash' })).map((a) => a.id)).toEqual([a3.id])
    expect((await service.cliAgentsApi.list({ query: 'Claude Code' })).map((a) => a.id)).toEqual([a1.id])
    expect((await service.cliAgentsApi.list({ query: 'beta' })).map((a) => a.id)).toEqual([a3.id])

    // Snapshot supports the same filter.
    const snap = await service.cliAgentsApi.snapshot({ lifecycle: 'ended', query: 'crash' })
    expect(snap.agents.map((a) => a.id)).toEqual([a3.id])
    expect(snap.agents[0].exitCode).toBe(1)

    // Client-side filterCliAgents matches SQLite results identically.
    expect(filterCliAgents(all, { lifecycle: 'working', query: 'Claude Code' }).map((a) => a.id)).toEqual([a1.id])
    expect(filterCliAgents(all, { fromAt: 15_000, toAt: 25_000 }).map((a) => a.id)).toEqual([a2.id])
  })

  it('supports backward/tail pagination (beforeId and order) while preserving forward afterId pagination and returning turnCompletions', async () => {
    const dir = await makeTempDir()
    const db = openOpengitDb(path.join(dir, 'opengit.sqlite'))
    closeables.push(() => db.close())

    const agentId = generateUuidV7(1_000)
    db.appendEvents({
      streamId: agentId,
      kind: CLI_AGENT_STREAM_KIND,
      events: [
        {
          type: 'agent_created',
          payload: {
            harnessId: 'claude',
            repoPath: '/repos/demo',
            worktreePath: null,
            cwd: '/repos/demo',
            branch: 'main',
            task: null,
            sessionName: 'Long session',
            harnessSessionId: null,
            status: 'working',
            activity: null,
          },
          at: 1_000,
        },
        ...Array.from({ length: 7 }, (_, i) => ({
          type: i % 2 === 0 ? 'agent_user_message' : 'agent_assistant_message',
          payload: { text: `msg-${i + 1}`, turnId: `turn-${Math.floor(i / 2) + 1}`, sourceKey: `k-${i + 1}` },
          at: 1_001 + i,
        })),
        {
          type: 'agent_turn_completed',
          payload: { turnId: 'turn-1', status: 'done' },
          at: 1_009,
        },
      ],
    })

    // Existing forward pagination (afterId + asc).
    const fwd1 = db.listCliAgentMessages(agentId, { limit: 3 })
    expect(fwd1.messages.map((m) => m.text)).toEqual(['msg-1', 'msg-2', 'msg-3'])
    expect(fwd1.hasMore).toBe(true)
    const fwd2 = db.listCliAgentMessages(agentId, { afterId: fwd1.nextAfterId!, limit: 3 })
    expect(fwd2.messages.map((m) => m.text)).toEqual(['msg-4', 'msg-5', 'msg-6'])
    expect(fwd2.hasMore).toBe(true)
    const fwd3 = db.listCliAgentMessages(agentId, { afterId: fwd2.nextAfterId!, limit: 3 })
    expect(fwd3.messages.map((m) => m.text)).toEqual(['msg-7'])
    expect(fwd3.hasMore).toBe(false)

    // Tail-first pagination (order: 'desc') + loading older via beforeId.
    const tail1 = db.listCliAgentMessages(agentId, { order: 'desc', limit: 3 })
    expect(tail1.messages.map((m) => m.text)).toEqual(['msg-7', 'msg-6', 'msg-5'])
    expect(tail1.hasMore).toBe(true)
    expect(tail1.nextBeforeId).toBe(tail1.messages[2].id)
    expect(tail1.nextAfterId).toBe(tail1.messages[0].id)
    expect(tail1.turnCompletions).toEqual([{ eventSeq: 9, turnId: 'turn-1', status: 'done', error: null, at: 1_009 }])

    const tail2 = db.listCliAgentMessages(agentId, { beforeId: tail1.nextBeforeId!, order: 'desc', limit: 3 })
    expect(tail2.messages.map((m) => m.text)).toEqual(['msg-4', 'msg-3', 'msg-2'])
    expect(tail2.hasMore).toBe(true)

    const tail3 = db.listCliAgentMessages(agentId, { beforeId: tail2.nextBeforeId!, order: 'desc', limit: 3 })
    expect(tail3.messages.map((m) => m.text)).toEqual(['msg-1'])
    expect(tail3.hasMore).toBe(false)

    // Backward pagination with ascending output (`beforeId`, `order: 'asc'`).
    const backAsc = db.listCliAgentMessages(agentId, { beforeId: tail1.nextBeforeId!, order: 'asc', limit: 3 })
    expect(backAsc.messages.map((m) => m.text)).toEqual(['msg-2', 'msg-3', 'msg-4'])
    expect(backAsc.hasMore).toBe(true)
    expect(backAsc.nextBeforeId).toBe(backAsc.messages[0].id)
    expect(backAsc.nextAfterId).toBe(backAsc.messages[2].id)
  })
})

describe('detail config formatting & transcript grouping', () => {
  it('formats config text, redacts secrets, and falls back to missing-config notice for legacy sessions', () => {
    const legacy: CliAgentRecord = {
      id: '01950000-0000-7000-8000-000000000001',
      harnessId: 'claude',
      repoPath: '/repos/demo',
      worktreePath: null,
      cwd: '/repos/demo',
      branch: 'main',
      task: 'Inspect with token=ghp_123456789012345678901234567890',
      sessionName: 'Old session',
      harnessSessionId: 'old-1',
      status: 'idle',
      activity: null,
      config: null,
      exitCode: null,
      exitReason: null,
      messageCount: 0,
      lastMessageAt: null,
      lastSeq: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
      endedAt: 2_000,
    }
    const legacyText = formatLaunchConfigText(legacy)
    expect(legacyText).toContain(MISSING_CONFIG_NOTICE)
    expect(legacyText).not.toContain('ghp_123456789012345678901234567890')

    const configured: CliAgentRecord = {
      ...legacy,
      config: buildCliAgentLaunchConfig({
        harnessId: 'custom',
        agentName: 'my-agent',
        customCommand: 'my-agent --fast {task}',
        launchCommand: "my-agent --fast 'Inspect'",
        model: null,
        allowAllTools: true,
        setupCommands: ['pnpm install'],
        trustPaths: ['/repos/demo'],
        attachments: [{ name: 'a.txt', path: '/tmp/a.txt' }],
        task: 'Inspect',
        sessionName: 'New session',
        hooksKind: null,
        hookSettingsCreated: false,
      }),
    }
    const cfgText = formatLaunchConfigText(configured)
    expect(cfgText).not.toContain(MISSING_CONFIG_NOTICE)
    expect(cfgText).toContain('Model: Agent default')
    expect(cfgText).toContain('Allow all tools: Yes')
    expect(cfgText).toContain('Custom command: my-agent')
    expect(cfgText).toContain('Custom args: --fast')
    expect(cfgText).toContain('Launch command: my-agent --fast')

    const withReasoning: CliAgentRecord = {
      ...configured,
      config: { ...configured.config!, reasoningEffort: 'high' },
    }
    expect(formatLaunchConfigText(withReasoning)).toContain('Reasoning effort: high')

    // OpenCode launch config normalization prevents duplicating #variant across model and reasoningEffort.
    const capturedOpenCode = captureLaunchConfigForTerminal(
      '/repos/demo',
      {
        harnessId: 'opencode',
        hooks: 'opencode',
        task: 'Review diff',
        launch: {
          agentName: 'OpenCode',
          model: 'openai/gpt-6.1-sol#high',
        },
      },
      '/profile/opencode-status',
    )
    expect(capturedOpenCode.model).toBe('openai/gpt-6.1-sol')
    expect(capturedOpenCode.reasoningEffort).toBe('high')
    expect(capturedOpenCode.launchCommand).toContain('"agents":{"build":{"model":"openai/gpt-6.1-sol#high"}}')

    // Legacy persisted OpenCode record with `#variant` embedded in `model` formats cleanly without duplicating `#variant`.
    const legacyOpenCode: CliAgentRecord = {
      ...configured,
      harnessId: 'opencode',
      config: {
        ...configured.config!,
        harnessId: 'opencode',
        agentName: 'OpenCode',
        model: 'openai/gpt-6.1-sol#xhigh',
        reasoningEffort: undefined,
      },
    }
    const legacyOpenCodeText = formatLaunchConfigText(legacyOpenCode)
    expect(legacyOpenCodeText).toContain('  Model: openai/gpt-6.1-sol\n')
    expect(legacyOpenCodeText).toContain('  Reasoning effort: xhigh\n')
    expect(legacyOpenCodeText).not.toContain('Model: openai/gpt-6.1-sol#xhigh')
  })

  it('groups turns, merges initial-task into turn 1, pairs tool calls/results by toolCallId, computes thinking metadata, and attaches turn completion markers', () => {
    const messages: CliAgentMessageRecord[] = [
      {
        id: 1,
        agentId: 'a1',
        eventSeq: 2,
        role: 'user',
        kind: 'text',
        text: 'Audit repo',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'initial-task',
        sourceKey: 'initial-task',
        at: 1_000,
      },
      {
        id: 2,
        agentId: 'a1',
        eventSeq: 3,
        role: 'assistant',
        kind: 'thinking',
        text: 'Line 1 thought\nLine 2 thought',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k-think',
        at: 1_001,
      },
      {
        id: 3,
        agentId: 'a1',
        eventSeq: 4,
        role: 'assistant',
        kind: 'tool_call',
        text: '',
        toolName: 'Bash',
        toolCallId: 'call-1',
        toolInput: '{"command":"ls -la"}',
        toolOutput: null,
        status: 'running',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k-call-1',
        at: 1_002,
      },
      {
        id: 4,
        agentId: 'a1',
        eventSeq: 5,
        role: 'tool',
        kind: 'tool_result',
        text: '',
        toolName: 'Bash',
        toolCallId: 'call-1',
        toolInput: null,
        toolOutput: 'README.md\npackage.json',
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k-res-1',
        at: 1_003,
      },
      {
        id: 5,
        agentId: 'a1',
        eventSeq: 6,
        role: 'assistant',
        kind: 'text',
        text: 'Audit complete.',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k-final-1',
        at: 1_004,
      },
      // Turn 2 with an orphan tool_result (e.g. hook-only harness) and failed completion marker.
      {
        id: 6,
        agentId: 'a1',
        eventSeq: 8,
        role: 'user',
        kind: 'text',
        text: 'Run tests',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-2',
        sourceKey: 'k-user-2',
        at: 2_000,
      },
      {
        id: 7,
        agentId: 'a1',
        eventSeq: 9,
        role: 'tool',
        kind: 'tool_result',
        text: '',
        toolName: 'Bash',
        toolCallId: 'orphan-2',
        toolInput: null,
        toolOutput: 'exit 1',
        status: 'error',
        error: 'exit 1',
        turnId: 'turn-2',
        sourceKey: 'k-res-2',
        at: 2_001,
      },
    ]

    const turns = groupCliAgentTranscript(messages, [
      { eventSeq: 7, turnId: 'turn-1', status: 'done', error: null, at: 1_005 },
      { eventSeq: 10, turnId: 'turn-2', status: 'failed', error: 'Test failure', at: 2_005 },
    ])

    expect(turns).toHaveLength(2)
    expect(turns[0].turnId).toBe('turn-1')
    expect(turns[0].blocks.map((b) => b.kind)).toEqual(['user', 'thinking', 'tool', 'assistant'])
    const thinking = turns[0].blocks[1]
    expect(thinking.kind).toBe('thinking')
    if (thinking.kind === 'thinking') {
      expect(thinking.preview).toBe('Line 1 thought')
      expect(thinking.lineCount).toBe(2)
      expect(thinking.charCount).toBe('Line 1 thought\nLine 2 thought'.length)
    }
    const pairedTool = turns[0].blocks[2]
    expect(pairedTool.kind).toBe('tool')
    if (pairedTool.kind === 'tool') {
      expect(pairedTool.toolCallId).toBe('call-1')
      expect(pairedTool.input).toBe('{"command":"ls -la"}')
      expect(pairedTool.output).toBe('README.md\npackage.json')
      expect(pairedTool.status).toBe('done')
    }
    expect(turns[0].completion?.status).toBe('done')

    expect(turns[1].turnId).toBe('turn-2')
    expect(turns[1].blocks.map((b) => b.kind)).toEqual(['user', 'tool'])
    expect(turns[1].completion?.status).toBe('failed')
    expect(turns[1].completion?.error).toBe('Test failure')

    const plainText = formatTranscriptText(
      {
        id: 'a1',
        harnessId: 'claude',
        repoPath: '/repos/demo',
        worktreePath: null,
        cwd: '/repos/demo',
        branch: 'main',
        task: 'Audit repo',
        sessionName: 'Audit',
        harnessSessionId: null,
        status: 'idle',
        activity: null,
        config: null,
        exitCode: 0,
        exitReason: 'done',
        messageCount: 7,
        lastMessageAt: 2_001,
        lastSeq: 10,
        createdAt: 1_000,
        updatedAt: 2_005,
        endedAt: 2_005,
      },
      turns,
    )
    expect(plainText).toContain('Line 1 thought\nLine 2 thought')
    expect(plainText).toContain('README.md\npackage.json')
    expect(plainText).toContain('[Turn failed: Test failure]')
  })
})

describe('renderer cliAgentsStore list/detail selectors, pagination, live append, and degraded mode', () => {
  it('loads tail messages, prepends older pages, appends live batch messages without reloading, and exposes degraded state', async () => {
    const baseAgent: CliAgentRecord = {
      id: '01950000-0000-7000-8000-000000000010',
      harnessId: 'claude',
      repoPath: '/repos/app',
      worktreePath: null,
      cwd: '/repos/app',
      branch: 'main',
      task: 'Live task',
      sessionName: 'Live session',
      harnessSessionId: 's-live',
      status: 'working',
      activity: 'Running',
      config: null,
      exitCode: null,
      exitReason: null,
      messageCount: 4,
      lastMessageAt: 4_000,
      lastSeq: 10,
      createdAt: 1_000,
      updatedAt: 4_000,
      endedAt: null,
    }

    const allMsgs: CliAgentMessageRecord[] = [
      { id: 1, agentId: baseAgent.id, eventSeq: 2, role: 'user', kind: 'text', text: 'First', toolName: null, toolCallId: null, toolInput: null, toolOutput: null, status: 'done', error: null, turnId: 't1', sourceKey: 'k1', at: 1_000 },
      { id: 2, agentId: baseAgent.id, eventSeq: 3, role: 'assistant', kind: 'text', text: 'Second', toolName: null, toolCallId: null, toolInput: null, toolOutput: null, status: 'done', error: null, turnId: 't1', sourceKey: 'k2', at: 2_000 },
      { id: 3, agentId: baseAgent.id, eventSeq: 4, role: 'user', kind: 'text', text: 'Third', toolName: null, toolCallId: null, toolInput: null, toolOutput: null, status: 'done', error: null, turnId: 't2', sourceKey: 'k3', at: 3_000 },
      { id: 4, agentId: baseAgent.id, eventSeq: 5, role: 'assistant', kind: 'text', text: 'Fourth', toolName: null, toolCallId: null, toolInput: null, toolOutput: null, status: 'done', error: null, turnId: 't2', sourceKey: 'k4', at: 4_000 },
    ]

    const messagesMock = vi.fn(async (_agentId: string, opts?: { beforeId?: number; order?: 'asc' | 'desc'; limit?: number }): Promise<CliAgentMessagesPage> => {
      if (opts?.beforeId !== undefined) {
        const older = allMsgs.filter((m) => m.id < opts.beforeId!).reverse().slice(0, opts.limit ?? 2)
        return {
          messages: older,
          hasMore: false,
          nextAfterId: older[0]?.id ?? null,
          nextBeforeId: older[older.length - 1]?.id ?? null,
          turnCompletions: [],
        }
      }
      const tail = [...allMsgs].reverse().slice(0, opts?.limit ?? 2)
      return {
        messages: tail,
        hasMore: true,
        nextAfterId: tail[0]?.id ?? null,
        nextBeforeId: tail[tail.length - 1]?.id ?? null,
        turnCompletions: [],
      }
    })

    const store = createCliAgentsStore({
      snapshot: async (): Promise<CliAgentsSnapshot> => ({ watermark: 10, agents: [baseAgent], degraded: null }),
      eventsAfter: async (): Promise<StoredEvent[]> => [],
      get: async () => baseAgent,
      messages: messagesMock,
    })

    await store.getState().hydrate()
    expect(selectCliAgentsList(store.getState(), { lifecycle: 'working' })).toHaveLength(1)

    await store.getState().selectAgent(baseAgent.id, { pageSize: 2 })
    expect(messagesMock).toHaveBeenCalledTimes(1)
    expect(store.getState().detail.messages.map((m) => m.text)).toEqual(['Third', 'Fourth'])
    expect(store.getState().detail.hasOlder).toBe(true)
    expect(store.getState().detail.oldestMessageId).toBe(3)
    expect(selectSelectedCliAgent(store.getState())?.id).toBe(baseAgent.id)

    // Live batch appends a new message, turn completion, and agent exit without re-fetching messages.
    const batch: EventBatch = {
      fromSeq: 10,
      events: [
        {
          seq: 11,
          streamId: baseAgent.id,
          seqInStream: 6,
          type: 'agent_assistant_message',
          payload: { text: 'Fifth live', turnId: 't2', sourceKey: 'k5' },
          at: 5_000,
        },
        {
          seq: 12,
          streamId: baseAgent.id,
          seqInStream: 7,
          type: 'agent_turn_completed',
          payload: { turnId: 't2', status: 'done' },
          at: 5_001,
        },
        {
          seq: 13,
          streamId: baseAgent.id,
          seqInStream: 8,
          type: 'agent_exited',
          payload: { exitCode: 0, reason: 'done' },
          at: 5_002,
        },
      ],
    }
    store.getState().receiveBatch(batch)
    expect(messagesMock).toHaveBeenCalledTimes(1)
    expect(store.getState().detail.messages.map((m) => m.text)).toEqual(['Third', 'Fourth', 'Fifth live'])
    expect(store.getState().detail.turnCompletions).toHaveLength(1)
    expect(selectSelectedCliAgent(store.getState())?.exitCode).toBe(0)
    expect(selectSelectedCliAgent(store.getState())?.exitReason).toBe('done')

    // Live agent_resumed batch reopens the SAME session in place (clears exit/ended fields, preserves messages, appends new ones).
    store.getState().receiveBatch({
      fromSeq: 13,
      events: [
        {
          seq: 14,
          streamId: baseAgent.id,
          seqInStream: 9,
          type: 'agent_resumed',
          payload: {
            status: 'idle',
            activity: 'Resumed — ready',
          },
          at: 6_000,
        },
        {
          seq: 15,
          streamId: baseAgent.id,
          seqInStream: 10,
          type: 'agent_user_message',
          payload: { text: 'Sixth resumed', turnId: 't3', sourceKey: 'k6' },
          at: 6_001,
        },
      ],
    })
    expect(messagesMock).toHaveBeenCalledTimes(1)
    expect(Object.keys(store.getState().agents)).toEqual([baseAgent.id])
    const reopenedInStore = selectSelectedCliAgent(store.getState())!
    expect(reopenedInStore.endedAt).toBeNull()
    expect(reopenedInStore.exitCode).toBeNull()
    expect(reopenedInStore.exitReason).toBeNull()
    expect(reopenedInStore.status).toBe('idle')
    expect(reopenedInStore.activity).toBe('Resumed — ready')
    expect(store.getState().detail.messages.map((m) => m.text)).toEqual([
      'Third',
      'Fourth',
      'Fifth live',
      'Sixth resumed',
    ])

    // Load older messages prepends without dropping live appended message.
    await store.getState().loadOlderMessages({ pageSize: 2 })
    expect(messagesMock).toHaveBeenCalledTimes(2)
    expect(store.getState().detail.messages.map((m) => m.text)).toEqual([
      'First',
      'Second',
      'Third',
      'Fourth',
      'Fifth live',
      'Sixth resumed',
    ])
    expect(store.getState().detail.hasOlder).toBe(false)

    // Degraded state handling.
    const degradedStore = createCliAgentsStore({
      snapshot: async () => ({
        watermark: 0,
        agents: [],
        degraded: { reason: 'corrupt', message: 'database disk image is malformed' },
      }),
      eventsAfter: async () => [],
    })
    await degradedStore.getState().hydrate()
    expect(degradedStore.getState().degraded?.reason).toBe('corrupt')
    expect(selectCliAgentsList(degradedStore.getState())).toEqual([])
  })
})
