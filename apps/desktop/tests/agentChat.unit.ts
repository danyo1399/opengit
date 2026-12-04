import { describe, expect, it } from 'vitest'
import {
  applyAgentChatEvent,
  EMPTY_TRANSCRIPT,
  fileBlock,
  formatElapsed,
  gitContextBlock,
  gitContextDetail,
  gitContextKey,
  gitContextLabel,
  isGitContextAttachment,
  looksBinary,
  needsApproval,
  requiresApproval,
  toolOutput,
  toolSummary,
  validAgentAccess,
  visibleTranscriptItems,
  type AgentChatEvent,
  type AgentGitContext,
  type AgentTranscript,
} from '../src/shared/agentChat'
import { DEFAULT_SETTINGS, isAiConfigured, isChatModelDisabled, isProviderUsable, mergeSettings, normalizeAiSettings, slugifyProviderId } from '../src/shared/settings'

const fold = (events: AgentChatEvent[], start: AgentTranscript = EMPTY_TRANSCRIPT) => events.reduce(applyAgentChatEvent, start)

describe('agent chat transcript', () => {
  it('joins the pieces of a message as they stream in', () => {
    const transcript = fold([
      { type: 'user', text: 'hi' },
      { type: 'thinking', delta: 'hm' },
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'message_end' },
      { type: 'settled', aborted: false },
    ])
    expect(transcript).toEqual({
      busy: false,
      items: [
        { kind: 'user', text: 'hi' },
        { kind: 'assistant', text: 'Hello', thinking: 'hm', streaming: false, error: undefined },
      ],
    })
  })

  it('starts a new message after a tool call', () => {
    const transcript = fold([
      { type: 'user', text: 'status?' },
      { type: 'text', delta: 'Looking.' },
      { type: 'message_end' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'git status' },
      { type: 'tool_end', id: 't1', isError: false, output: 'clean' },
      { type: 'text', delta: 'Clean.' },
    ])
    expect(transcript.busy).toBe(true)
    expect(transcript.items.map((item) => item.kind)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(transcript.items[2]).toMatchObject({ status: 'done', output: 'clean' })
  })

  it('shows why a message failed, even one that said nothing', () => {
    const transcript = fold([{ type: 'user', text: 'x' }, { type: 'message_end', error: 'No API key' }])
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', text: '', error: 'No API key' })
  })

  it('asks about a tool call where the call is shown, and records the answer', () => {
    const transcript = fold([
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'rm -rf build' },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'bash', summary: 'rm -rf build' },
      { type: 'approval_done', requestId: 'r1', allowed: false },
    ])
    expect(transcript.items).toHaveLength(1)
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', approval: { requestId: 'r1', answer: 'denied' } })
  })

  it('asks on its own line about a call not shown yet', () => {
    const transcript = fold([
      { type: 'approval', requestId: 'r1', toolCallId: 't9', tool: 'write', summary: 'a.txt' },
      { type: 'approval_done', requestId: 'r1', allowed: true },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'approval', tool: 'write', answer: 'allowed' })
  })

  it('closes whatever was still going when a run is stopped', () => {
    const transcript = fold([
      { type: 'user', text: 'go' },
      { type: 'text', delta: 'Running' },
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'sleep 100' },
      { type: 'settled', aborted: true },
    ])
    expect(transcript.busy).toBe(false)
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', streaming: false })
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'error', output: 'Stopped.' })
    expect(transcript.items.at(-1)).toEqual({ kind: 'notice', text: 'Stopped.', tone: 'info' })
  })

  it('never changes the transcript it is given', () => {
    const before = fold([{ type: 'user', text: 'a' }, { type: 'text', delta: 'b' }])
    const copy = structuredClone(before)
    applyAgentChatEvent(before, { type: 'text', delta: 'c' })
    expect(before).toEqual(copy)
  })

  it('tracks thinking and tool execution timers across a multi-step turn', () => {
    // Waiting for the model after a user prompt starts the activity timer.
    let transcript = fold([{ type: 'user', text: 'check git', at: 1_000 }])
    expect(transcript).toMatchObject({ busy: true, activityStartedAt: 1_000 })

    // Thinking carries the pre-token wait time seamlessly into the thinking block.
    transcript = fold(
      [
        { type: 'thinking_start', at: 1_500 },
        { type: 'thinking', delta: 'checking status', at: 2_000 },
      ],
      transcript,
    )
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      thinking: 'checking status',
      thinkingActive: true,
      thinkingStartedAt: 1_000,
    })

    // Ending thinking records its duration and starts the next phase timer.
    transcript = fold([{ type: 'thinking_end', at: 3_400 }, { type: 'toolcall_start', at: 3_500 }], transcript)
    expect(transcript.items[1]).toMatchObject({
      kind: 'assistant',
      thinkingDurationMs: 2_400,
      preparingTool: true,
    })
    expect((transcript.items[1] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()
    expect(transcript.activityStartedAt).toBe(3_500)

    // Executing a tool tracks its own start time and records its final duration.
    transcript = fold(
      [
        { type: 'message_end', at: 3_800 },
        { type: 'tool_start', id: 't1', name: 'bash', summary: 'git status', at: 4_000 },
      ],
      transcript,
    )
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'running', startedAt: 4_000 })

    transcript = fold([{ type: 'tool_end', id: 't1', isError: false, output: 'clean', durationMs: 1_234, at: 5_300 }], transcript)
    expect(transcript.items[2]).toMatchObject({ kind: 'tool', status: 'done', durationMs: 1_234 })
    expect((transcript.items[2] as Extract<AgentTranscript['items'][number], { kind: 'tool' }>).startedAt).toBeUndefined()
    // After the tool finishes, the post-tool waiting timer starts from tool_end.
    expect(transcript.activityStartedAt).toBe(5_300)

    // Settling clears busy and the activity timer.
    transcript = fold([{ type: 'text', delta: 'All clean.', at: 6_000 }, { type: 'message_end', at: 6_500 }, { type: 'settled', aborted: false, at: 6_500 }], transcript)
    expect(transcript.busy).toBe(false)
    expect(transcript.activityStartedAt).toBeUndefined()
  })

  it('starts a tool execution timer when approved and omits duration when denied', () => {
    // Allowed after 10s of waiting: timer starts at approval, not when first prompted.
    let transcript = fold([
      { type: 'tool_start', id: 't1', name: 'bash', summary: 'echo hi', at: 1_000 },
      { type: 'approval', requestId: 'r1', toolCallId: 't1', tool: 'bash', summary: 'echo hi', at: 1_010 },
      { type: 'approval_done', requestId: 'r1', allowed: true, at: 11_000 },
    ])
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', status: 'running', startedAt: 11_000 })
    transcript = fold([{ type: 'tool_end', id: 't1', isError: false, output: 'hi', at: 11_600 }], transcript)
    expect(transcript.items[0]).toMatchObject({ kind: 'tool', status: 'done', durationMs: 600 })

    // Denied: never ran, so no execution duration is recorded.
    const denied = fold([
      { type: 'tool_start', id: 't2', name: 'bash', summary: 'rm -rf /', at: 2_000 },
      { type: 'approval', requestId: 'r2', toolCallId: 't2', tool: 'bash', summary: 'rm -rf /', at: 2_010 },
      { type: 'approval_done', requestId: 'r2', allowed: false, at: 5_000 },
      { type: 'tool_end', id: 't2', isError: true, output: 'The user did not allow this.', at: 5_005 },
    ])
    expect(denied.items[0]).toMatchObject({ kind: 'tool', status: 'error' })
    expect((denied.items[0] as Extract<AgentTranscript['items'][number], { kind: 'tool' }>).durationMs).toBeUndefined()
  })

  it('closes active thinking and running tool timers when aborted', () => {
    const transcript = fold([
      { type: 'user', text: 'go', at: 1_000 },
      { type: 'thinking', delta: 'still thinking', at: 1_200 },
      { type: 'settled', aborted: true, at: 4_200 },
    ])
    expect(transcript.busy).toBe(false)
    expect(transcript.items[1]).toMatchObject({ kind: 'assistant', streaming: false, thinkingDurationMs: 3_200 })
    expect((transcript.items[1] as Extract<AgentTranscript['items'][number], { kind: 'assistant' }>).thinkingActive).toBeUndefined()
  })

  it('formats elapsed durations cleanly across seconds, minutes and hours', () => {
    expect(formatElapsed(-50)).toBe('0.0s')
    expect(formatElapsed(0)).toBe('0.0s')
    expect(formatElapsed(99)).toBe('0.0s')
    expect(formatElapsed(150)).toBe('0.1s')
    expect(formatElapsed(4_280)).toBe('4.2s')
    expect(formatElapsed(59_999)).toBe('59.9s')
    expect(formatElapsed(60_000)).toBe('1m 00s')
    expect(formatElapsed(65_400)).toBe('1m 05s')
    expect(formatElapsed(3_661_000)).toBe('1h 01m 01s')
  })

  it('filters completed thinking and tool items in minimal view while keeping active work', () => {
    const transcript: AgentTranscript = {
      busy: true,
      items: [
        { kind: 'user', text: 'check repo' },
        { kind: 'assistant', text: '', thinking: 'first thought', streaming: false, thinkingDurationMs: 500 },
        { kind: 'tool', id: 't1', name: 'bash', summary: 'git status', status: 'done', output: 'clean', durationMs: 100 },
        { kind: 'tool', id: 't2', name: 'bash', summary: 'rm -rf bad', status: 'error', output: 'The user did not allow this.', approval: { requestId: 'r1', answer: 'denied' } },
        { kind: 'approval', requestId: 'r2', tool: 'write', summary: 'old.txt', answer: 'allowed' },
        { kind: 'assistant', text: 'Working on it.', thinking: 'second thought', streaming: false, thinkingDurationMs: 300 },
        { kind: 'assistant', text: '', thinking: '', error: 'rate limit', streaming: false },
        { kind: 'notice', text: 'Stopped.', tone: 'info' },
        { kind: 'approval', requestId: 'r3', tool: 'write', summary: 'new.txt', answer: 'pending' },
        { kind: 'tool', id: 't3', name: 'bash', summary: 'pnpm test', status: 'running', output: '', startedAt: 1_000 },
        { kind: 'assistant', text: '', thinking: 'still reasoning', streaming: true, thinkingActive: true, thinkingStartedAt: 2_000 },
      ],
    }

    const full = visibleTranscriptItems(transcript.items, false)
    expect(full).toHaveLength(transcript.items.length)
    expect(full.map((entry) => entry.index)).toEqual(transcript.items.map((_, index) => index))
    expect(full[1].showThinking).toBe(true)
    expect(full[5].showThinking).toBe(true)
    expect(full[6].showThinking).toBe(false)
    expect(full[10].showThinking).toBe(true)

    const minimal = visibleTranscriptItems(transcript.items, true)
    expect(minimal.map((entry) => [entry.index, entry.item.kind, entry.showThinking])).toEqual([
      [0, 'user', false],
      [5, 'assistant', false],
      [6, 'assistant', false],
      [7, 'notice', false],
      [8, 'approval', false],
      [9, 'tool', false],
      [10, 'assistant', true],
    ])
  })
})

describe('tool calls of agent chat', () => {
  it('runs the tools that only look without asking', () => {
    expect(['read', 'grep', 'find', 'ls'].map(needsApproval)).toEqual([false, false, false, false])
    expect(['bash', 'edit', 'write', 'mcp__github__merge'].map(needsApproval)).toEqual([true, true, true, true])
  })

  it('runs every tool without asking in full access mode', () => {
    for (const tool of ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', 'mcp__github__merge']) {
      expect(requiresApproval(tool, 'full')).toBe(false)
    }
    expect(requiresApproval('read', 'ask')).toBe(false)
    expect(requiresApproval('bash', 'ask')).toBe(true)
    expect(requiresApproval('edit', 'ask')).toBe(true)
    expect(validAgentAccess('full')).toBe('full')
    expect(validAgentAccess('ask')).toBe('ask')
    expect(validAgentAccess(undefined)).toBe('ask')
    expect(validAgentAccess('other')).toBe('ask')
  })

  it('says in a line what a call does', () => {
    expect(toolSummary('bash', { command: 'git log -1' })).toBe('git log -1')
    expect(toolSummary('edit', { path: 'src/a.ts', oldText: 'x', newText: 'y' })).toBe('src/a.ts')
    expect(toolSummary('grep', { pattern: 'TODO', path: 'src' })).toBe('TODO in src')
    expect(toolSummary('ls', {})).toBe('.')
    expect(toolSummary('custom', { a: 1 })).toBe('{"a":1}')
  })

  it('reads the text of a result and cuts a long one short', () => {
    expect(toolOutput({ content: [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }] })).toBe('one\ntwo')
    const long = toolOutput({ content: [{ type: 'text', text: 'x'.repeat(5000) }] })
    expect(long).toMatch(/^x{4000}\n… \(1000 more characters\)$/)
    expect(toolOutput(undefined)).toBe('')
  })

  it('keeps the files and images a message went with', () => {
    const attachments = [{ name: 'notes.md', path: '/tmp/notes.md' }, { name: 'shot.png', image: 'data:image/png;base64,AA==' }]
    const transcript = fold([{ type: 'user', text: 'look', attachments }])
    expect(transcript.items).toEqual([{ kind: 'user', text: 'look', attachments }])
    // A message with none has none.
    expect(fold([{ type: 'user', text: 'x', attachments: [] }]).items).toEqual([{ kind: 'user', text: 'x' }])
  })

  it('wraps attached files in <file> blocks', () => {
    expect(fileBlock('/a/b.txt', 'hello')).toBe('<file name="/a/b.txt">\nhello\n</file>\n')
    expect(fileBlock('shot.png', '')).toBe('<file name="shot.png"></file>\n')
    expect(fileBlock('a"b', 'x')).toContain('name="a&quot;b"')
  })

  it('tells text from what is not', () => {
    expect(looksBinary(new TextEncoder().encode('plain text\n'))).toBe(false)
    expect(looksBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1]))).toBe(true)
  })

  it('formats, keys, and preserves git context attachments (commit, branch, worktree, and file)', () => {
    const commit: AgentGitContext = { kind: 'commit', sha: '1234567890abcdef', summary: 'Fix login' }
    const branch: AgentGitContext = { kind: 'branch', name: 'feature/auth', sha: 'abcdef1234567890' }
    const worktree: AgentGitContext = { kind: 'worktree', path: '/repo-wt', name: 'repo-wt', branch: 'feature/auth', isMain: false }
    const file: AgentGitContext = { kind: 'file', path: 'apps/web/src/pages/[[...slug]].ts' }
    const renamedFile: AgentGitContext = { kind: 'file', path: 'src/new.ts', originalPath: 'src/old.ts' }

    expect(isGitContextAttachment(commit)).toBe(true)
    expect(isGitContextAttachment(file)).toBe(true)
    expect(isGitContextAttachment({ path: '/tmp/a.txt' })).toBe(false)
    expect(gitContextKey(commit)).toBe('commit:1234567890abcdef')
    expect(gitContextKey(branch)).toBe('branch:feature/auth')
    expect(gitContextKey(worktree)).toBe('worktree:/repo-wt')
    expect(gitContextKey(file)).toBe('file:apps/web/src/pages/[[...slug]].ts')

    expect(gitContextLabel(commit)).toBe('1234567 Fix login')
    expect(gitContextLabel(branch)).toBe('feature/auth')
    expect(gitContextLabel(worktree)).toBe('repo-wt (feature/auth)')
    expect(gitContextLabel(file)).toBe('[[...slug]].ts')
    expect(gitContextDetail(commit)).toContain('1234567890abcdef')
    expect(gitContextDetail(branch)).toContain('Branch feature/auth (abcdef1)')
    expect(gitContextDetail(worktree)).toContain('/repo-wt')
    expect(gitContextDetail(file)).toBe('Changed file apps/web/src/pages/[[...slug]].ts')
    expect(gitContextDetail(renamedFile)).toBe('Changed file src/new.ts\nRenamed from: src/old.ts')

    expect(gitContextBlock('commit', { sha: 'abc123', empty: undefined }, 'body')).toBe('<git-context kind="commit" sha="abc123">\nbody\n</git-context>\n')
    expect(gitContextBlock('branch', { name: 'a"b' }, '')).toBe('<git-context kind="branch" name="a&quot;b"></git-context>\n')
    expect(gitContextBlock('file', { path: 'src/app.ts' }, 'diff')).toBe('<git-context kind="file" path="src/app.ts">\ndiff\n</git-context>\n')

    const attachments = [
      { name: '1234567 Fix login', kind: 'commit' as const, detail: 'Commit 1234567890abcdef' },
      { name: 'feature/auth', kind: 'branch' as const, detail: 'Branch feature/auth' },
      { name: 'repo-wt (feature/auth)', path: '/repo-wt', kind: 'worktree' as const, detail: 'Worktree repo-wt' },
      { name: '[[...slug]].ts', path: '/repo/apps/web/src/pages/[[...slug]].ts', kind: 'file' as const, detail: 'Changed file apps/web/src/pages/[[...slug]].ts' },
    ]
    const transcript = fold([{ type: 'user', text: 'review these', attachments }])
    expect(transcript.items).toEqual([{ kind: 'user', text: 'review these', attachments }])
  })
})

describe('AI settings normalization and migration', () => {
  it('migrates legacy single-provider settings to the providers list', () => {
    const migrated = normalizeAiSettings(
      { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', apiKey: '' },
      { legacyApiKey: 'sk-ant-secret' },
    )
    expect(migrated.defaultModel).toEqual({ provider: 'custom', id: 'claude-sonnet-4-5' })
    expect(migrated.providers).toHaveLength(1)
    expect(migrated.providers[0]).toMatchObject({
      id: 'custom',
      kind: 'custom',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-secret',
      models: [{ id: 'claude-sonnet-4-5', name: 'claude-sonnet-4-5', images: true }],
    })
    expect(isAiConfigured(migrated)).toBe(true)
  })

  it('migrates legacy disabled provider to an empty list', () => {
    const migrated = normalizeAiSettings({ provider: 'none', baseUrl: 'https://api.openai.com/v1', model: '', apiKey: '' })
    expect(migrated).toEqual({ providers: [], defaultModel: null, chatModel: null })
    expect(isAiConfigured(migrated)).toBe(false)
  })

  it('overlays decrypted provider keys onto stored providers', () => {
    const normalized = normalizeAiSettings(
      {
        providers: [{ id: 'anthropic', name: 'Anthropic', kind: 'builtin', enabled: true, apiKey: '', models: [] }],
        defaultModel: { provider: 'anthropic', id: 'claude-sonnet-4-5' },
        chatModel: null,
      },
      { decryptedKeys: { anthropic: 'sk-live' } },
    )
    expect(normalized.providers[0].apiKey).toBe('sk-live')
    expect(isProviderUsable(normalized.providers[0])).toBe(true)
  })

  it('generates unique slugs for custom provider names', () => {
    const existing = new Set(['ollama', 'ollama-2'])
    expect(slugifyProviderId('Ollama', existing)).toBe('ollama-3')
    expect(slugifyProviderId('LM Studio (Local)', existing)).toBe('lm-studio-local')
  })

  it('keeps only valid model keys among the chat-disabled models', () => {
    const normalized = normalizeAiSettings({
      providers: [{ id: 'local', name: 'Local', kind: 'custom', enabled: true, api: 'openai-completions', baseUrl: 'http://localhost:1/v1', apiKey: '', models: [{ id: 'alpha' }] }],
      defaultModel: null,
      chatModel: null,
      chatDisabledModels: [' local/alpha ', 'no-slash', '/', 'local/', '/alpha', 'local/ ', ' local / alpha ', 'local/alpha', '', 42],
    })
    expect(normalized.chatDisabledModels).toEqual(['local/alpha'])
    expect(isChatModelDisabled(normalized, { provider: 'local', id: 'alpha' })).toBe(true)
    expect(isChatModelDisabled(normalized, { provider: 'local', id: 'beta' })).toBe(false)

    // With none, the key is left off and nothing is disabled.
    const empty = normalizeAiSettings({ providers: [], defaultModel: null, chatModel: null, chatDisabledModels: [] })
    expect(empty.chatDisabledModels).toBeUndefined()
    expect(isChatModelDisabled(empty, { provider: 'local', id: 'alpha' })).toBe(false)
  })

  it('drops empty chatDisabledModels when merging settings and preserves existing ones on unrelated patches', () => {
    const withDisabled = mergeSettings(DEFAULT_SETTINGS, {
      ai: { chatDisabledModels: ['local/alpha'] },
    })
    expect(withDisabled.ai.chatDisabledModels).toEqual(['local/alpha'])

    const unrelatedPatch = mergeSettings(withDisabled, {
      ai: { chatModel: { provider: 'local', id: 'beta' } },
    })
    expect(unrelatedPatch.ai.chatDisabledModels).toEqual(['local/alpha'])

    const cleared = mergeSettings(unrelatedPatch, {
      ai: { chatDisabledModels: [] },
    })
    expect(cleared.ai.chatDisabledModels).toBeUndefined()
    expect('chatDisabledModels' in cleared.ai).toBe(false)

    const clearedUndefined = mergeSettings(unrelatedPatch, {
      ai: { chatDisabledModels: undefined },
    })
    expect(clearedUndefined.ai.chatDisabledModels).toBeUndefined()
    expect('chatDisabledModels' in clearedUndefined.ai).toBe(false)
  })
})
