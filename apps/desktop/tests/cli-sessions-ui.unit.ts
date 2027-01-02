import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCliAgentLaunchConfig, type CliAgentMessageRecord, type CliAgentRecord } from '@shared/cliAgents'
import { MISSING_CONFIG_NOTICE } from '@shared/cliSessions'

vi.mock('@renderer/api/client', () => ({
  api: {
    app: {
      openExternal: vi.fn(),
      openPath: vi.fn(),
      readImage: vi.fn(),
      showItemInFolder: vi.fn(),
      writeClipboardText: vi.fn(),
    },
    cliAgents: {
      snapshot: vi.fn(async () => ({ watermark: 0, agents: [], degraded: null })),
      get: vi.fn(async () => null),
      messages: vi.fn(async () => ({ messages: [], hasMore: false, nextAfterId: null, nextBeforeId: null, turnCompletions: [] })),
    },
    events: {
      eventsAfter: vi.fn(async () => []),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  useAppEvent: vi.fn(),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
  openDropup: vi.fn(),
}))

const { useCliAgents } = await import('@renderer/state/cliAgentsStore')
const {
  CliSessionsWorkspace,
  CliSessionDetailPane,
  CliSessionListRow,
  CliSessionConfigSection,
  CliSessionTranscriptTurn,
} = await import('@renderer/views/CliSessionsView')
const { BotBackendSection } = await import('@renderer/components/bots/BotBackendSection')
const { useApp } = await import('@renderer/state/appStore')
const { defaultAgent } = await import('@renderer/state/actions/agents')

const REACT_MEMO_SYMBOL = Symbol.for('react.memo')

function makeAgent(overrides: Partial<CliAgentRecord> = {}): CliAgentRecord {
  return {
    id: '01950000-0000-7000-8000-000000000100',
    harnessId: 'claude',
    repoPath: '/repos/opengit',
    worktreePath: '/repos/opengit.worktrees/feat-ui',
    cwd: '/repos/opengit.worktrees/feat-ui',
    branch: 'feat/ui',
    task: 'Build CLI Sessions view',
    sessionName: 'CLI Sessions UI',
    harnessSessionId: 'claude-sess-1',
    status: 'working',
    activity: 'Editing CliSessionsView.tsx',
    config: buildCliAgentLaunchConfig({
      harnessId: 'claude',
      agentName: 'Claude Code',
      launchCommand: "claude --settings '/tmp/s.json' --dangerously-skip-permissions --model 'sonnet' 'Build CLI Sessions view'",
      model: 'sonnet',
      allowAllTools: true,
      setupCommands: ['pnpm install'],
      trustPaths: ['/repos/opengit.worktrees/feat-ui'],
      attachments: [{ name: 'design.md', path: '/tmp/design.md', image: false }],
      task: 'Build CLI Sessions view',
      sessionName: 'CLI Sessions UI',
      hooksKind: 'claude',
      hookSettingsCreated: true,
    }),
    exitCode: null,
    exitReason: null,
    messageCount: 5,
    lastMessageAt: 1_766_327_500_000,
    lastSeq: 12,
    createdAt: 1_766_327_400_000,
    updatedAt: 1_766_327_500_000,
    endedAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  useCliAgents.getState().reset()
})

describe('CliSessionsView renderer components', () => {
  it('memoizes list rows, config section, and transcript turns to prevent re-render storms on long transcripts', () => {
    expect((CliSessionListRow as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
    expect((CliSessionConfigSection as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
    expect((CliSessionTranscriptTurn as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_SYMBOL)
  })

  it('renders filter controls, list rows, empty state, and degraded SQLite banner cleanly', () => {
    const emptyDetail = {
      agentId: null,
      agent: null,
      loading: false,
      loadingOlder: false,
      error: null,
      messages: [],
      turnCompletions: [],
      hasOlder: false,
    }
    const baseProps = {
      hydrated: true,
      degraded: null,
      detail: emptyDetail,
      repoAliases: {},
      repoCommonDirs: {},
      onRefresh: () => undefined,
      onSelectAgent: () => undefined,
      onLoadOlder: () => undefined,
      onOpenRepo: () => undefined,
    }

    // Empty hydrated state.
    const emptyHtml = renderToStaticMarkup(createElement(CliSessionsWorkspace, { ...baseProps, agentsMap: {} }))
    expect(emptyHtml).toContain('data-testid="cli-sessions-view"')
    expect(emptyHtml).toContain('data-testid="cli-sessions-search"')
    expect(emptyHtml).toContain('data-testid="cli-sessions-repo-filter"')
    expect(emptyHtml).toContain('data-testid="cli-sessions-worktree-filter"')
    expect(emptyHtml).toContain('data-testid="cli-sessions-harness-filter"')
    expect(emptyHtml).toContain('data-testid="cli-sessions-date-filter"')
    expect(emptyHtml).toContain('No CLI sessions recorded yet')

    // Degraded SQLite state.
    const degradedHtml = renderToStaticMarkup(
      createElement(CliSessionsWorkspace, {
        ...baseProps,
        agentsMap: {},
        degraded: { reason: 'corrupt', message: 'file is not a database' },
      }),
    )
    expect(degradedHtml).toContain('data-testid="cli-sessions-degraded-banner"')
    expect(degradedHtml).toContain('file is not a database')
    expect(degradedHtml).toContain('CLI sessions unavailable')

    // Populated list with working & ended rows + filter/search matching.
    const live = makeAgent()
    const ended = makeAgent({
      id: '01950000-0000-7000-8000-000000000101',
      sessionName: 'Ended run',
      status: 'idle',
      endedAt: 1_766_327_450_000,
      exitCode: 2,
      exitReason: 'error',
    })
    const listHtml = renderToStaticMarkup(
      createElement(CliSessionsWorkspace, {
        ...baseProps,
        agentsMap: { [live.id]: live, [ended.id]: ended },
      }),
    )
    expect(listHtml).toContain('CLI Sessions UI')
    expect(listHtml).toContain('Working')
    expect(listHtml).toContain('Ended run')
    expect(listHtml).toContain('Exited (2)')

    const filteredHtml = renderToStaticMarkup(
      createElement(CliSessionsWorkspace, {
        ...baseProps,
        agentsMap: { [live.id]: live, [ended.id]: ended },
        initialStatus: 'ended',
      }),
    )
    expect(filteredHtml).toContain('Ended run')
    expect(filteredHtml).not.toContain('CLI Sessions UI')
  })

  it('renders detail lifecycle header, frozen config, untruncated transcript with thinking collapse, paired tools, load-older, copy actions, and live append', () => {
    const agent = makeAgent({
      endedAt: 1_766_327_560_000,
      status: 'idle',
      exitCode: 0,
      exitReason: 'completed',
    })
    const largeToolOutput = `FULL_OUTPUT_${'X'.repeat(2_000)}`
    const messages: CliAgentMessageRecord[] = [
      {
        id: 10,
        agentId: agent.id,
        eventSeq: 2,
        role: 'user',
        kind: 'text',
        text: 'Build CLI Sessions view',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k1',
        at: 1_766_327_401_000,
      },
      {
        id: 11,
        agentId: agent.id,
        eventSeq: 3,
        role: 'assistant',
        kind: 'thinking',
        text: 'Analyzing schema v7 requirements',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k2',
        at: 1_766_327_402_000,
      },
      {
        id: 12,
        agentId: agent.id,
        eventSeq: 4,
        role: 'assistant',
        kind: 'tool_call',
        text: '',
        toolName: 'Read',
        toolCallId: 'tc-42',
        toolInput: '{"file":"opengitDb.ts"}',
        toolOutput: null,
        status: 'running',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k3',
        at: 1_766_327_403_000,
      },
      {
        id: 13,
        agentId: agent.id,
        eventSeq: 5,
        role: 'tool',
        kind: 'tool_result',
        text: '',
        toolName: 'Read',
        toolCallId: 'tc-42',
        toolInput: null,
        toolOutput: largeToolOutput,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k4',
        at: 1_766_327_404_000,
      },
      {
        id: 14,
        agentId: agent.id,
        eventSeq: 6,
        role: 'assistant',
        kind: 'text',
        text: 'Done implementing the view.',
        toolName: null,
        toolCallId: null,
        toolInput: null,
        toolOutput: null,
        status: 'done',
        error: null,
        turnId: 'turn-1',
        sourceKey: 'k5',
        at: 1_766_327_405_000,
      },
    ]

    const html = renderToStaticMarkup(
      createElement(CliSessionDetailPane, {
        agent,
        messages,
        turnCompletions: [{ eventSeq: 7, turnId: 'turn-1', status: 'done', error: null, at: 1_766_327_406_000 }],
        loading: false,
        loadingOlder: false,
        hasOlder: true,
        error: null,
        degraded: null,
        now: 1_766_327_600_000,
        onLoadOlder: () => undefined,
        onOpenRepo: () => undefined,
      }),
    )

    // Header & exit metadata
    expect(html).toContain('CLI Sessions UI')
    expect(html).toContain('code 0 · completed')
    // Frozen launch config
    expect(html).toContain('data-testid="cli-session-config-model"')
    expect(html).toContain('sonnet')
    expect(html).toContain('pnpm install')
    expect(html).toContain('design.md')
    expect(html).toContain('data-testid="cli-session-launch-command"')
    // Load older + copy actions
    expect(html).toContain('data-testid="cli-session-load-older"')
    expect(html).toContain('data-testid="cli-session-copy-transcript"')
    expect(html).toContain('data-testid="cli-session-copy-config"')
    expect(html).toContain('data-testid="cli-session-msg-copy"')
    // Transcript blocks: thinking collapse, paired tool call/result (untruncated), assistant text, turn marker
    expect(html).toContain('<details class="og-cli-sessions__thinking"')
    expect(html).toContain('Analyzing schema v7 requirements')
    expect(html).toContain('data-tool-call-id="tc-42"')
    expect(html).toContain(largeToolOutput)
    expect(html).toContain('Done implementing the view.')
    expect(html).toContain('data-testid="cli-session-turn-marker"')
    expect(html).toContain('Turn done')
  })

  it('renders normalized and legacy persisted OpenCode #variant configs cleanly without duplicating #variant', () => {
    const legacyOpenCodeAgent = makeAgent({
      harnessId: 'opencode',
      config: {
        ...makeAgent().config!,
        harnessId: 'opencode',
        agentName: 'OpenCode',
        model: 'openai/gpt-6.1-sol#xhigh',
        reasoningEffort: undefined,
      },
    })
    const legacyHtml = renderToStaticMarkup(
      createElement(CliSessionConfigSection, { agent: legacyOpenCodeAgent }),
    )
    expect(legacyHtml).toContain('data-testid="cli-session-config-model">openai/gpt-6.1-sol<')
    expect(legacyHtml).toContain('data-testid="cli-session-config-effort">xhigh<')
    expect(legacyHtml).not.toContain('openai/gpt-6.1-sol#xhigh</span>')

    const normalizedOpenCodeAgent = makeAgent({
      harnessId: 'opencode',
      config: buildCliAgentLaunchConfig({
        harnessId: 'opencode',
        agentName: 'OpenCode',
        model: 'openai/gpt-6.1-sol#low',
        reasoningEffort: 'custom_tier-2.5:deep',
      }),
    })
    const normalizedHtml = renderToStaticMarkup(
      createElement(CliSessionConfigSection, { agent: normalizedOpenCodeAgent }),
    )
    expect(normalizedHtml).toContain('data-testid="cli-session-config-model">openai/gpt-6.1-sol<')
    expect(normalizedHtml).toContain('data-testid="cli-session-config-effort">custom_tier-2.5:deep<')
  })

  it('renders missing-config fallback and empty-transcript notice for legacy sessions without config or messages', () => {
    const legacy = makeAgent({ config: null, messageCount: 0, lastMessageAt: null })
    const html = renderToStaticMarkup(
      createElement(CliSessionDetailPane, {
        agent: legacy,
        messages: [],
        turnCompletions: [],
        loading: false,
        loadingOlder: false,
        hasOlder: false,
        error: null,
        degraded: null,
        now: 1_766_327_600_000,
        onLoadOlder: () => undefined,
      }),
    )

    expect(html).toContain('data-testid="cli-session-config-missing"')
    expect(html).toContain(MISSING_CONFIG_NOTICE)
    expect(html).toContain('data-testid="cli-session-transcript-empty"')
    expect(html).toContain('No transcript recorded')
  })

  it('renders BotBackendSection version badge and untested/blocked warnings without misreporting blocked as not installed (issue #237)', () => {
    const baseProps = {
      mode: 'create' as const,
      backend: 'cli-agent' as const,
      harnessId: 'antigravity',
      cliModel: '',
      cliReasoningEffort: '',
      piModelValue: '',
      piModelOptions: [],
      mcpServers: [],
      selectedMcpServers: [],
      onCliModelChange: () => undefined,
      onCliReasoningEffortChange: () => undefined,
      onPiModelChange: () => undefined,
      onMcpServersChange: () => undefined,
    }

    const untestedHtml = renderToStaticMarkup(
      createElement(BotBackendSection, {
        ...baseProps,
        cliHarnesses: [
          {
            id: 'antigravity',
            name: 'Antigravity CLI',
            command: 'agy',
            available: true,
            version: '1.6.8',
            versionStatus: 'untested',
            versionWarning: 'Antigravity CLI v1.6.8 is outside OpenGit tested range.',
            modelPlaceholder: 'e.g. gemini-2.5-pro',
            reasoningEfforts: ['low', 'medium', 'high'],
          },
        ],
      }),
    )
    expect(untestedHtml).toContain('v1.6.8')
    expect(untestedHtml).toContain('data-testid="bot-cli-version-warning"')
    expect(untestedHtml).toContain('data-version-status="untested"')
    expect(untestedHtml).not.toContain('data-testid="bot-cli-unavailable-warning"')

    const blockedHtml = renderToStaticMarkup(
      createElement(BotBackendSection, {
        ...baseProps,
        cliHarnesses: [
          {
            id: 'antigravity',
            name: 'Antigravity CLI',
            command: 'agy',
            available: true,
            version: '1.6.9',
            versionStatus: 'blocked',
            versionWarning: 'Antigravity CLI v1.6.9 is blocked.',
            modelPlaceholder: 'e.g. gemini-2.5-pro',
            reasoningEfforts: ['low', 'medium', 'high'],
          },
        ],
      }),
    )
    expect(blockedHtml).toContain('v1.6.9')
    expect(blockedHtml).toContain('data-testid="bot-cli-version-warning"')
    expect(blockedHtml).toContain('data-version-status="blocked"')
    expect(blockedHtml).not.toContain('data-testid="bot-cli-unavailable-warning"')
    expect(blockedHtml).not.toContain('not installed')
  })

  it('skips blocked agent versions in defaultAgent selection while allowing untested versions (Review finding #3)', () => {
    const prevDefault = useApp.getState().settings.agents.defaultAgent
    try {
      useApp.setState((s) => ({
        settings: { ...s.settings, agents: { ...s.settings.agents, defaultAgent: 'antigravity' } },
      }))
      const withBlockedChosen = defaultAgent([
        { id: 'antigravity', name: 'Antigravity CLI', available: true, version: '1.6.9', versionStatus: 'blocked' },
        { id: 'claude', name: 'Claude Code', available: true },
      ])
      expect(withBlockedChosen?.id).toBe('claude')

      const onlyBlocked = defaultAgent([
        { id: 'antigravity', name: 'Antigravity CLI', available: true, version: '1.6.9', versionStatus: 'blocked' },
      ])
      expect(onlyBlocked).toBeUndefined()

      const withUntestedChosen = defaultAgent([
        { id: 'antigravity', name: 'Antigravity CLI', available: true, version: '1.6.8', versionStatus: 'untested' },
        { id: 'claude', name: 'Claude Code', available: true },
      ])
      expect(withUntestedChosen?.id).toBe('antigravity')
    } finally {
      useApp.setState((s) => ({
        settings: { ...s.settings, agents: { ...s.settings.agents, defaultAgent: prevDefault } },
      }))
    }
  })
})
