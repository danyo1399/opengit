import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseConflicts } from '@opengit/core'
import { createAiApi, fallbackSessionMeta, ISSUE_SUMMARY_SYSTEM, matchEndOf, modelsEndpointUrl, parseAgentSessionMeta, parseConflictProposal, sanitizeBranchName, unfence } from '../src/main/ai'
import { createPiBackend } from '../src/main/piBackend'
import { applyAiPromptOverrides, formatAiCustomInstructions, hasPromptPreset, togglePromptPreset } from '../src/shared/aiPrompts'
import { MAX_AI_SUMMARY_CHARS } from '../src/shared/issueAssign'
import {
  customModelThinkingLevelMap,
  DEFAULT_SETTINGS,
  effectiveChatReasoningEffort,
  mergeSettings,
  normalizeAiSettings,
  normalizeCustomModelReasoningLevels,
} from '../src/shared/settings'
import type { AiProviderConfig, AiSettings } from '../src/shared/types'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function sseChunks(chunks: unknown[]): string {
  return [...chunks.map((chunk) => `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 0, model: 'stand-in', ...(chunk as object) })}\n\n`), 'data: [DONE]\n\n'].join('')
}

async function startEndpoint(handler: (body: Record<string, unknown>, reqHeaders: Record<string, string | string[] | undefined>) => { status?: number; contentType?: string; body: string }) {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const result = handler(JSON.parse(raw || '{}') as Record<string, unknown>, request.headers)
      response.writeHead(result.status ?? 200, { 'content-type': result.contentType ?? 'text/event-stream' })
      response.end(result.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return `http://127.0.0.1:${port}/v1`
}

async function makeBackend(ai: AiSettings) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-unit-'))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return createPiBackend({ agentDir: () => dir, initialSettings: ai })
}

describe('a file a model resolved', () => {
  it('loses the fence a model adds around it, and keeps the line ending its last line ended with', () => {
    expect(unfence('```\nour line\ntheir line\n```')).toBe('our line\ntheir line\n')
    expect(unfence('```python\nprint(1)\n```')).toBe('print(1)\n')
    expect(unfence('```python\nprint(1)\n```\n\n')).toBe('print(1)\n')
    // Not fenced: as it is, whitespace and all, as a file's content is not a message to trim about.
    expect(unfence('\nour line\ntheir line\n')).toBe('\nour line\ntheir line\n')
    expect(unfence('no ending')).toBe('no ending')
  })

  it('ends as the file being resolved ends, where the answer does not say', () => {
    const withEnding = '<<<<<<< HEAD\nour line\n=======\ntheir line\n>>>>>>> feature\n'
    // The file ends with a line ending: so does what was made of it, fenced or not.
    expect(matchEndOf('our line\ntheir line', withEnding)).toBe('our line\ntheir line\n')
    expect(matchEndOf('our line\ntheir line\n', withEnding)).toBe('our line\ntheir line\n')
    expect(matchEndOf(unfence('```\nour line\ntheir line\n```'), withEnding)).toBe('our line\ntheir line\n')
    // The file has no final line ending: neither does what was made of it.
    const withoutEnding = '<<<<<<< HEAD\nour line\n=======\ntheir line\n>>>>>>> feature'
    expect(matchEndOf('our line\ntheir line\n', withoutEnding)).toBe('our line\ntheir line')
    expect(matchEndOf('our line\ntheir line', withoutEnding)).toBe('our line\ntheir line')
  })
})

describe('app-only AI backend and connection test', () => {
  it('ignores ambient environment API keys when no providers are configured in the app', async () => {
    const previousOpenAi = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-ambient-should-be-ignored'
    cleanups.push(async () => {
      if (previousOpenAi === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousOpenAi
    })
    const backend = await makeBackend({ providers: [], defaultModel: null, chatModel: null })
    expect(await backend.listAvailableModels()).toEqual([])
    expect(await backend.resolveModel()).toBeNull()
  })

  it('lists built-in catalog providers with API key support and connects to a custom keyless OpenAI-compatible endpoint', async () => {
    const url = await startEndpoint(() => ({
      body: sseChunks([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]),
    }))
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const catalog = await backend.listCatalogProviders()
    expect(catalog.some((p) => p.id === 'anthropic')).toBe(true)
    expect(catalog.some((p) => p.id === 'openai')).toBe(true)

    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })
    const result = await api.test()
    expect(result).toEqual({ ok: true, message: 'Connected to Stand-in: OK' })
  })

  it("says when the model reached the server's output limit while reasoning", async () => {
    const url = await startEndpoint(() => ({
      body: sseChunks([
        { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Thinking deeply...' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
      ]),
    }))
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', reasoning: true }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })
    const result = await api.test()
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/while reasoning/)
  })

  it('updates available models live when settings change', async () => {
    const backend = await makeBackend({ providers: [], defaultModel: null, chatModel: null })
    expect(await backend.listAvailableModels()).toEqual([])

    await backend.syncSettings({
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [{ id: 'custom-claude', name: 'Custom Claude' }],
        },
      ],
      defaultModel: { provider: 'anthropic', id: 'custom-claude' },
      chatModel: null,
    })
    const models = await backend.listAvailableModels()
    expect(models.length).toBeGreaterThan(1)
    expect(models.some((m) => m.provider === 'anthropic' && m.id === 'custom-claude')).toBe(true)

    await backend.syncSettings({ providers: [], defaultModel: null, chatModel: null })
    expect(await backend.listAvailableModels()).toEqual([])
  })

  it('hides models turned off for agent chat from the chat model list, not the full one', async () => {
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          models: [{ id: 'alpha' }, { id: 'beta' }],
        },
      ],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: null,
      chatDisabledModels: ['local/alpha'],
    }
    const backend = await makeBackend(ai)
    // The full list still offers both; only the chat list drops the disabled one.
    expect((await backend.listAvailableModels()).map((m) => m.id).sort()).toEqual(['alpha', 'beta'])
    expect((await backend.listChatModels()).map((m) => m.id)).toEqual(['beta'])
    // Other AI tasks are untouched by the chat setting.
    expect((await backend.resolveModel({ provider: 'local', id: 'alpha' }))?.id).toBe('alpha')

    // Turning it back on restores it in chat.
    await backend.syncSettings({ ...ai, chatDisabledModels: [] })
    expect((await backend.listChatModels()).map((m) => m.id).sort()).toEqual(['alpha', 'beta'])
  })

  it('enforces chatDisabledModels in chat sessions across creation, setModel, syncModel, and prompt', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-session-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          models: [{ id: 'alpha' }, { id: 'beta' }],
        },
      ],
      defaultModel: { provider: 'local', id: 'alpha' },
      chatModel: { provider: 'local', id: 'alpha' },
      chatDisabledModels: ['local/alpha'],
    }
    const backend = await makeBackend(ai)

    const session = await backend.createChatSession({
      cwd: repoDir,
      preferredModel: { provider: 'local', id: 'alpha' },
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => session.dispose())

    // Skips disabled chatModel/defaultModel and selects the remaining enabled model.
    expect(session.model?.id).toBe('beta')

    // Rejects switching explicitly to a disabled chat model.
    await expect(session.setModel('local', 'alpha')).rejects.toThrow(/turned off for Agent chat/)

    // Disabling the last remaining model mid-session makes handle.model null and blocks prompting.
    await backend.syncSettings({ ...ai, chatDisabledModels: ['local/alpha', 'local/beta'] })
    await session.syncModel(null)
    expect(session.model).toBeNull()
    await expect(session.prompt('hi')).rejects.toThrow(/No AI model is configured/)

    // Creating a new session when all models are disabled also exposes null model and blocks prompting.
    const emptySession = await backend.createChatSession({
      cwd: repoDir,
      preferredModel: { provider: 'local', id: 'alpha' },
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => emptySession.dispose())
    expect(emptySession.model).toBeNull()
    await expect(emptySession.prompt('hi')).rejects.toThrow(/No AI model is configured/)

    // Re-enabling a model restores it via syncModel.
    await backend.syncSettings({ ...ai, chatDisabledModels: ['local/beta'] })
    await session.syncModel(null)
    expect(session.model?.id).toBe('alpha')
  })

  it('falls back to defaultModel or first enabled chat model when chatModel is set to last', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-chat-last-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          models: [{ id: 'alpha' }, { id: 'beta' }],
        },
      ],
      defaultModel: { provider: 'local', id: 'beta' },
      chatModel: 'last',
    }
    const backend = await makeBackend(ai)

    const session = await backend.createChatSession({
      cwd: repoDir,
      preferredModel: null,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => session.dispose())
    expect(session.model?.id).toBe('beta')

    // If defaultModel is disabled for chat, syncModel falls back to the first enabled chat model.
    await backend.syncSettings({ ...ai, chatDisabledModels: ['local/beta'] })
    await session.syncModel(null)
    expect(session.model?.id).toBe('alpha')
  })
})

describe('forking a chat session into another checkout', () => {
  it('writes the history into a new session file rooted in the target, and leaves the source file as it was', async () => {
    const sourceCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-fork-src-'))
    const targetCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-fork-dst-'))
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-fork-sessions-'))
    cleanups.push(() => fs.rm(sourceCwd, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(targetCwd, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(sessionDir, { recursive: true, force: true }))

    const sourceFile = path.join(sessionDir, 'source.jsonl')
    const sourceHeader = { type: 'session', version: 3, id: 'source-id', timestamp: new Date().toISOString(), cwd: sourceCwd }
    const sourceMessage = {
      type: 'message',
      id: 'msg-1',
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'remember this detail' }], timestamp: Date.now() },
    }
    const sourceContent = `${JSON.stringify(sourceHeader)}\n${JSON.stringify(sourceMessage)}\n`
    await fs.writeFile(sourceFile, sourceContent, 'utf8')

    const backend = await makeBackend({ providers: [], defaultModel: null, chatModel: null })
    await expect(
      backend.createChatSession({
        cwd: targetCwd,
        forkFrom: sourceFile,
        beforeToolCall: async () => undefined,
      }),
    ).rejects.toThrow(/session folder/i)

    const session = await backend.createChatSession({
      cwd: targetCwd,
      sessionDir,
      sessionId: 'forked-id',
      forkFrom: sourceFile,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => session.dispose())

    expect(session.sessionFile).toBeTruthy()
    expect(session.sessionFile).not.toBe(sourceFile)
    expect(path.basename(session.sessionFile!)).toContain('forked-id')
    const forkedLines = (await fs.readFile(session.sessionFile!, 'utf8')).trim().split('\n')
    const forkedHeader = JSON.parse(forkedLines[0]) as { type: string; cwd: string; parentSession?: string }
    expect(forkedHeader).toMatchObject({ type: 'session', cwd: targetCwd, parentSession: sourceFile })
    expect(forkedLines.slice(1).map((line) => JSON.parse(line))).toContainEqual(sourceMessage)
    // The source is read, never written: it stays where it was, as it was.
    expect(await fs.readFile(sourceFile, 'utf8')).toBe(sourceContent)
  })

  it('opens fixed session files with explicit sessionDir derived from the file path and never writes under ~/.pi', async () => {
    const botHome = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-open-session-'))
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-open-home-'))
    cleanups.push(() => fs.rm(botHome, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(fakeHome, { recursive: true, force: true }))

    const prevHome = process.env.HOME
    process.env.HOME = fakeHome
    cleanups.push(async () => {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
    })

    const url = await startEndpoint(() => ({
      body: sseChunks([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'Persisted reply' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]),
    }))

    const backend = await makeBackend({
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in' }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    })

    const fixedSessionFile = path.join(botHome, 'chat-history.jsonl')
    const session = await backend.createChatSession({
      cwd: botHome,
      sessionFile: fixedSessionFile,
      sessionId: 'bot-fixed-1',
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => session.dispose())

    expect(session.sessionFile).toBe(fixedSessionFile)
    await session.prompt('Hello fixed session')

    const saved = (await fs.readFile(fixedSessionFile, 'utf8')).trim().split('\n')
    const header = JSON.parse(saved[0]) as { type: string; id: string; cwd: string }
    expect(header).toMatchObject({ type: 'session', id: 'bot-fixed-1', cwd: botHome })
    await expect(fs.access(path.join(fakeHome, '.pi'))).rejects.toThrow()
  })
})

describe('agentSessionMeta generation and sanitization', () => {
  it('sanitizes candidate branch names and falls back cleanly offline', () => {
    expect(sanitizeBranchName('Feat/Fix Login Redirect!!')).toBe('feat/fix-login-redirect')
    expect(sanitizeBranchName('../HEAD.lock')).toBe('')
    expect(sanitizeBranchName('a/b/c/d')).toBe('a/b')

    expect(fallbackSessionMeta('Fix login redirect\nMore details', [], ['fix-login-redirect'], true)).toEqual({
      sessionName: 'Fix login redirect',
      branchName: 'fix-login-redirect-2',
    })
    expect(fallbackSessionMeta('', ['shot.png', 'spec.md'], [], false)).toEqual({
      sessionName: 'Inspect shot.png +1',
    })

    const promptless = fallbackSessionMeta('', [], ['main'], true)
    expect(promptless.sessionName).toBe('')
    expect(promptless.branchName).toMatch(/^[a-z]+-[a-z]+$/)
    expect(promptless.branchName).not.toBe('main')
  })

  it('parses fenced or plain JSON from AI and deduplicates branch names', () => {
    const fb = { sessionName: 'Fallback', branchName: 'fallback' }
    expect(
      parseAgentSessionMeta('```json\n{"sessionName":"Fix OAuth redirect","branchName":"Fix/OAuth Redirect"}\n```', fb, ['fix/oauth-redirect'], true),
    ).toEqual({
      sessionName: 'Fix OAuth redirect',
      branchName: 'fix/oauth-redirect-2',
    })
    expect(parseAgentSessionMeta('not json', fb, [], true)).toEqual(fb)
    expect(parseAgentSessionMeta('{"sessionName":"Review PR","branchName":"ignored"}', { sessionName: 'Fallback' }, [], false)).toEqual({
      sessionName: 'Review PR',
    })
  })

  it('uses configured AI model for agentSessionMeta and falls back on endpoint failure', async () => {
    let fail = false
    const url = await startEndpoint(() =>
      fail
        ? { status: 500, contentType: 'application/json', body: '{"error":"boom"}' }
        : {
            body: sseChunks([
              { choices: [{ index: 0, delta: { role: 'assistant', content: '{"sessionName":"Fix dark mode contrast","branchName":"fix/dark-mode-contrast"}' }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            ]),
          },
    )
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    expect(
      await api.agentSessionMeta({
        prompt: 'Improve contrast of dark mode buttons',
        existingBranches: ['main'],
        needBranch: true,
      }),
    ).toEqual({
      sessionName: 'Fix dark mode contrast',
      branchName: 'fix/dark-mode-contrast',
    })

    fail = true
    expect(
      await api.agentSessionMeta({
        prompt: 'Improve contrast of dark mode buttons',
        existingBranches: ['main'],
        needBranch: true,
      }),
    ).toEqual({
      sessionName: 'Improve contrast of dark mode buttons',
      branchName: 'improve-contrast-of-dark-mode-buttons',
    })

    // When needSessionName is false, only branchName is requested/returned and sessionName stays empty.
    fail = false
    expect(
      await api.agentSessionMeta({
        prompt: 'Improve contrast of dark mode buttons',
        existingBranches: ['main'],
        needBranch: true,
        needSessionName: false,
      }),
    ).toEqual({
      sessionName: '',
      branchName: 'fix/dark-mode-contrast',
    })

    // When neither branch nor sessionName is needed, returns immediately without calling the endpoint.
    fail = true
    expect(
      await api.agentSessionMeta({
        prompt: 'Improve contrast of dark mode buttons',
        existingBranches: ['main'],
        needBranch: false,
        needSessionName: false,
      }),
    ).toEqual({
      sessionName: '',
    })
  })
})

describe('parseConflictProposal and analyzeConflict', () => {
  const twoConflictFile = [
    'top',
    '<<<<<<< ours',
    'const a = 1',
    '=======',
    'const a = 2',
    '>>>>>>> theirs',
    'mid',
    '<<<<<<< ours',
    'const b = 1',
    '=======',
    'const b = 2',
    '>>>>>>> theirs',
    'bot',
    '',
  ].join('\n')

  it('parses structured JSON proposals, filters by targetIndex, and falls back on plain text', () => {
    const parse = parseConflicts(twoConflictFile)

    const structured = JSON.stringify({
      summary: 'Merged both constants cleanly',
      hunks: [
        { index: 0, confidence: 'high', explanation: 'Kept newer constant a', resolution: 'const a = 2' },
        { index: 1, confidence: 'low', explanation: 'Combined b values', resolution: 'const b = 3\n' },
      ],
    })

    const full = parseConflictProposal(`\`\`\`json\n${structured}\n\`\`\``, parse, twoConflictFile)
    expect(full.summary).toBe('Merged both constants cleanly')
    expect(full.hunks).toEqual([
      { index: 0, confidence: 'high', explanation: 'Kept newer constant a', lines: ['const a = 2'] },
      { index: 1, confidence: 'low', explanation: 'Combined b values', lines: ['const b = 3'] },
    ])
    expect(full.resolvedText).toBe('top\nconst a = 2\nmid\nconst b = 3\nbot\n')

    const single = parseConflictProposal(structured, parse, twoConflictFile, 1)
    expect(single.hunks).toHaveLength(1)
    expect(single.hunks[0]!.index).toBe(1)
    expect(single.resolvedText).toContain('<<<<<<< ours\nconst a = 1\n=======')
    expect(single.resolvedText).toContain('mid\nconst b = 3\nbot\n')

    const plain = parseConflictProposal('top\nplain resolved\nbot', parse, twoConflictFile)
    expect(plain.hunks).toEqual([])
    expect(plain.resolvedText).toBe('top\nplain resolved\nbot\n')
  })

  it('calls the configured AI endpoint via analyzeConflict and includes base stage when diff3 is absent', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-conflict-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'line1\nbase\n')
    await runGit(['add', 'file.txt'])
    await runGit(['commit', '-q', '-m', 'base'])
    await runGit(['checkout', '-q', '-b', 'theirs'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'line1\ntheirs\n')
    await runGit(['commit', '-q', '-am', 'theirs'])
    await runGit(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'line1\nours\n')
    await runGit(['commit', '-q', '-am', 'ours'])
    await runGit(['merge', 'theirs']).catch(() => {})

    const askedPrompts: string[] = []
    const payload = JSON.stringify({
      summary: 'Kept both changes',
      hunks: [{ index: 0, confidence: 'high', explanation: 'Combined ours and theirs', resolution: 'ours\ntheirs' }],
    })
    const url = await startEndpoint((body) => {
      const messages = body.messages as { content?: string | Array<{ text?: string }> }[] | undefined
      const textOf = (c: string | Array<{ text?: string }> | undefined) =>
        typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : ''
      askedPrompts.push(messages?.map((m) => textOf(m.content)).join('\n') ?? '')
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: payload }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    const proposal = await api.analyzeConflict(repoDir, 'file.txt')
    expect(proposal.hunks).toEqual([
      { index: 0, confidence: 'high', explanation: 'Combined ours and theirs', lines: ['ours', 'theirs'] },
    ])
    expect(proposal.resolvedText).toBe('line1\nours\ntheirs\n')
    // The prompt carries git operation context and a per-block diff3 base.
    expect(askedPrompts[0]).toContain('Operation: merge')
    expect(askedPrompts[0]).toContain('OURS: main')
    expect(askedPrompts[0]).toContain('THEIRS: theirs')
    expect(askedPrompts[0]).toContain('Common ancestor (BASE) for conflict #0')
    expect(askedPrompts[0]).toContain('base')
  })

  it('throws on truncated responses in analyzeConflict and resolveConflict', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-truncated-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'base\n')
    await runGit(['add', 'file.txt'])
    await runGit(['commit', '-q', '-m', 'base'])
    await runGit(['checkout', '-q', '-b', 'theirs'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'theirs\n')
    await runGit(['commit', '-q', '-am', 'theirs'])
    await runGit(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'ours\n')
    await runGit(['commit', '-q', '-am', 'ours'])
    await runGit(['merge', 'theirs']).catch(() => {})

    const url = await startEndpoint(() => ({
      body: sseChunks([
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'partial output' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
      ]),
    }))
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    await expect(api.analyzeConflict(repoDir, 'file.txt')).rejects.toThrow(/cut off before finishing/)
    await expect(api.resolveConflict(repoDir, 'file.txt')).rejects.toThrow(/cut off before finishing/)
  })

  it('passes temperature: 0 for non-reasoning models and omits it for reasoning models', async () => {
    const requestTemperatures: Array<unknown> = []
    const url = await startEndpoint((body) => {
      requestTemperatures.push(body.temperature)
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [
            { id: 'standard', name: 'Standard', reasoning: false },
            { id: 'thinker', name: 'Thinker', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'standard' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)

    const standardResult = await backend.complete({
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'standard' },
      temperature: 0,
    })
    expect(standardResult.text).toBe('OK')

    const thinkerResult = await backend.complete({
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'thinker' },
      temperature: 0,
    })
    expect(thinkerResult.text).toBe('OK')

    expect(requestTemperatures).toEqual([0, undefined])
  })

  it('applies temperature in runReadOnlyTask for non-reasoning models, omits when unspecified, and skips reasoning models', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-task-temp-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

    const recordedTemperatures: Array<{ hasKey: boolean; value: unknown }> = []
    const url = await startEndpoint((body) => {
      recordedTemperatures.push({ hasKey: 'temperature' in body, value: body.temperature })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [
            { id: 'standard', name: 'Standard', reasoning: false },
            { id: 'thinker', name: 'Thinker', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'standard' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)

    await backend.runReadOnlyTask({
      cwd: repoDir,
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'standard' },
      temperature: 0,
    })
    await backend.runReadOnlyTask({
      cwd: repoDir,
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'standard' },
      temperature: 0.25,
    })
    await backend.runReadOnlyTask({
      cwd: repoDir,
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'thinker' },
      temperature: 0,
    })
    await backend.runReadOnlyTask({
      cwd: repoDir,
      system: 'sys',
      prompt: 'hi',
      model: { provider: 'local', id: 'standard' },
    })

    expect(recordedTemperatures).toEqual([
      { hasKey: true, value: 0 },
      { hasKey: true, value: 0.25 },
      { hasKey: false, value: undefined },
      { hasKey: false, value: undefined },
    ])
  })

  it('runs analyzeConflict inside a read-only pi agent session with codebase and git tools', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-agent-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'helper.ts'), 'export const MAGIC_TOKEN = "from-helper-ts"\n')
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'base\n')
    await runGit(['add', 'helper.ts', 'file.txt'])
    await runGit(['commit', '-q', '-m', 'base with helper'])
    await runGit(['checkout', '-q', '-b', 'theirs'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'theirs\n')
    await runGit(['commit', '-q', '-am', 'theirs change'])
    await runGit(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'ours\n')
    await runGit(['commit', '-q', '-am', 'ours change'])
    await runGit(['merge', 'theirs']).catch(() => {})

    const requests: Array<{ tools: string[]; messages: Array<{ role?: string; content?: unknown }>; temperature: unknown }> = []
    let turn = 0
    const url = await startEndpoint((body) => {
      turn++
      const toolNames = Array.isArray(body.tools)
        ? body.tools
            .map((t) => (t as { function?: { name?: string } })?.function?.name)
            .filter((n): n is string => typeof n === 'string')
        : []
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []
      requests.push({ tools: toolNames, messages, temperature: body.temperature })

      if (turn === 1) {
        return {
          body: sseChunks([
            {
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      { index: 0, id: 'call_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'helper.ts' }) } },
                      { index: 1, id: 'call_git', type: 'function', function: { name: 'git', arguments: JSON.stringify({ args: ['log', '--oneline'] }) } },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]),
        }
      }

      const finalJson = JSON.stringify({
        summary: 'Combined changes after checking helper.ts',
        hunks: [{ index: 0, confidence: 'high', explanation: 'Merged both sides', resolution: 'ours\ntheirs' }],
      })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: finalJson }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    const proposal = await api.analyzeConflict(repoDir, 'file.txt', { conflictIndex: 0 })
    expect(proposal.summary).toBe('Combined changes after checking helper.ts')
    expect(proposal.hunks).toEqual([{ index: 0, confidence: 'high', explanation: 'Merged both sides', lines: ['ours', 'theirs'] }])

    expect(requests).toHaveLength(2)
    expect(requests.map((r) => r.temperature)).toEqual([0, 0])
    expect(requests[0]!.tools.sort()).toEqual(['find', 'git', 'grep', 'ls', 'read'])
    expect(requests[0]!.tools).not.toContain('bash')
    expect(requests[0]!.tools).not.toContain('powershell')
    expect(requests[0]!.tools).not.toContain('edit')
    expect(requests[0]!.tools).not.toContain('write')

    const secondSerialized = JSON.stringify(requests[1]!.messages)
    expect(secondSerialized).toContain('from-helper-ts')
    expect(secondSerialized).toContain('base with helper')
  })

  it('requests temperature 0 in analyzeConflict and resolveConflict for non-reasoning models, omits for reasoning models, and leaves pullRequestDescription at default', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-conflict-temp-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'base\n')
    await runGit(['add', 'file.txt'])
    await runGit(['commit', '-q', '-m', 'base'])
    await runGit(['checkout', '-q', '-b', 'theirs'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'theirs\n')
    await runGit(['commit', '-q', '-am', 'theirs'])
    await runGit(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'ours\n')
    await runGit(['commit', '-q', '-am', 'ours'])
    await runGit(['merge', 'theirs']).catch(() => {})

    const recordedTemperatures: Array<{ hasKey: boolean; value: unknown }> = []
    let nextContent = JSON.stringify({
      summary: 'Merged',
      hunks: [{ index: 0, confidence: 'high', explanation: 'Kept both', resolution: 'ours\ntheirs' }],
    })
    const url = await startEndpoint((body) => {
      recordedTemperatures.push({ hasKey: 'temperature' in body, value: body.temperature })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: nextContent }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [
            { id: 'standard', name: 'Standard', reasoning: false },
            { id: 'thinker', name: 'Thinker', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'standard' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    await api.analyzeConflict(repoDir, 'file.txt')
    nextContent = 'ours\ntheirs\n'
    await api.resolveConflict(repoDir, 'file.txt')
    nextContent = '## Summary\n- Change\n\n## Testing\n- Tests'
    await api.pullRequestDescription(repoDir, 'main', 'theirs')

    await backend.syncSettings({ ...ai, defaultModel: { provider: 'local', id: 'thinker' } })
    nextContent = JSON.stringify({
      summary: 'Merged',
      hunks: [{ index: 0, confidence: 'high', explanation: 'Kept both', resolution: 'ours\ntheirs' }],
    })
    await api.analyzeConflict(repoDir, 'file.txt')

    expect(recordedTemperatures).toEqual([
      { hasKey: true, value: 0 },
      { hasKey: true, value: 0 },
      { hasKey: false, value: undefined },
      { hasKey: false, value: undefined },
    ])
  })

  it('enforces maxToolCalls budget in runReadOnlyTask', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-budget-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    await fs.writeFile(path.join(repoDir, 'a.txt'), 'alpha-content\n')
    await fs.writeFile(path.join(repoDir, 'b.txt'), 'beta-content\n')

    const messagesPerTurn: Array<string> = []
    let turn = 0
    const url = await startEndpoint((body) => {
      turn++
      messagesPerTurn.push(JSON.stringify(body.messages ?? []))
      if (turn === 1) {
        return {
          body: sseChunks([
            {
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'a.txt' }) } }] },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]),
        }
      }
      if (turn === 2) {
        return {
          body: sseChunks([
            {
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c2', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'b.txt' }) } }] },
                  finish_reason: null,
                },
              ],
            },
            { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          ]),
        }
      }
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'Done after limit' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const result = await backend.runReadOnlyTask({
      cwd: repoDir,
      system: 'Inspect and summarize.',
      prompt: 'Read files',
      maxToolCalls: 1,
    })

    expect(result.text).toBe('Done after limit')
    expect(messagesPerTurn).toHaveLength(3)
    expect(messagesPerTurn[1]).toContain('alpha-content')
    expect(messagesPerTurn[2]).toContain('Tool call limit (1) reached')
    expect(messagesPerTurn[2]).not.toContain('beta-content')
  })

  it('includes full base..head range diff in pullRequestDescription across multiple commits', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-pr-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })
    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'base.txt'), 'base\n')
    await runGit(['add', 'base.txt'])
    await runGit(['commit', '-q', '-m', 'base'])
    await runGit(['checkout', '-q', '-b', 'feat'])
    await fs.writeFile(path.join(repoDir, 'first.txt'), 'first-commit-marker\n')
    await runGit(['add', 'first.txt'])
    await runGit(['commit', '-q', '-m', 'first feat commit'])
    await fs.writeFile(path.join(repoDir, 'second.txt'), 'second-commit-marker\n')
    await runGit(['add', 'second.txt'])
    await runGit(['commit', '-q', '-m', 'second feat commit'])

    const prompts: string[] = []
    const url = await startEndpoint((body) => {
      prompts.push(JSON.stringify(body.messages ?? []))
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: '## Summary\n- Both commits\n\n## Testing\n- Run tests' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    const description = await api.pullRequestDescription(repoDir, 'main', 'feat')
    expect(description).toContain('## Summary')
    expect(prompts[0]).toContain('first-commit-marker')
    expect(prompts[0]).toContain('second-commit-marker')
  })
})

describe('AI prompt overrides', () => {
  it('formats global and feature instructions and toggles preset chips cleanly', () => {
    expect(formatAiCustomInstructions(undefined, 'commitMessage')).toBe('')
    expect(formatAiCustomInstructions({ global: '  ', commitMessage: '' }, 'commitMessage')).toBe('')

    const globalOnly = formatAiCustomInstructions({ global: 'Respond in Spanish' }, 'commitMessage')
    expect(globalOnly).toContain('Respond in Spanish')
    expect(globalOnly).not.toContain('Feature-specific instructions')

    const both = formatAiCustomInstructions(
      { global: 'Respond in Spanish', commitMessage: '50 character limit' },
      'commitMessage',
    )
    expect(both).toContain('Global instructions:\nRespond in Spanish')
    expect(both).toContain('Feature-specific instructions')
    expect(both).toContain('50 character limit')

    const combined = applyAiPromptOverrides('Base system.', { commitMessage: 'No body descriptions' }, 'commitMessage')
    expect(combined.startsWith('Base system.\n\n')).toBe(true)
    expect(combined).toContain('No body descriptions')
    expect(applyAiPromptOverrides('Base system.', undefined, 'commitMessage')).toBe('Base system.')

    const placeholderInsert = togglePromptPreset('', 'Respond in <language>')
    expect(placeholderInsert).toEqual({
      value: 'Respond in <language>',
      added: true,
      selection: [11, 21],
    })
    expect(hasPromptPreset('respond in <language>\nKeep concise', 'Respond in <language>')).toBe(true)

    const appended = togglePromptPreset('Keep responses concise', '50 character limit')
    expect(appended).toEqual({
      value: 'Keep responses concise\n50 character limit',
      added: true,
    })

    const removed = togglePromptPreset('Keep responses concise\n50 character limit', 'keep responses concise')
    expect(removed).toEqual({
      value: '50 character limit',
      added: false,
    })
  })

  it('appends configured global and per-feature overrides to all user-facing AI tasks and chat sessions', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-overrides-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    const runGit = (args: string[]) =>
      new Promise<void>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd: repoDir,
            env: {
              ...process.env,
              GIT_AUTHOR_NAME: 'Test',
              GIT_AUTHOR_EMAIL: 'test@example.com',
              GIT_COMMITTER_NAME: 'Test',
              GIT_COMMITTER_EMAIL: 'test@example.com',
            },
          },
          (err) => (err ? reject(err) : resolve()),
        )
      })

    await runGit(['init', '-q', '-b', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'base\n')
    await runGit(['add', 'file.txt'])
    await runGit(['commit', '-q', '-m', 'base'])
    await runGit(['checkout', '-q', '-b', 'theirs'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'theirs\n')
    await runGit(['commit', '-q', '-am', 'theirs change'])
    await runGit(['checkout', '-q', 'main'])
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'ours\n')
    await runGit(['commit', '-q', '-am', 'ours change'])

    const systemPrompts: string[] = []
    let nextContent = 'feat: commit summary'
    const url = await startEndpoint((body) => {
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []
      const sysMsg = messages.find((m) => m.role === 'system')
      const sysText =
        typeof sysMsg?.content === 'string'
          ? sysMsg.content
          : Array.isArray(sysMsg?.content)
            ? (sysMsg.content as Array<{ text?: string }>).map((p) => p.text ?? '').join('')
            : ''
      systemPrompts.push(sysText)
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: nextContent }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
      promptOverrides: {
        global: 'GLOBAL_MARKER_RULE',
        commitMessage: 'COMMIT_MARKER_RULE',
        stashMessage: 'STASH_MARKER_RULE',
        explainChanges: 'EXPLAIN_MARKER_RULE',
        pullRequest: 'PR_MARKER_RULE',
        conflictResolution: 'CONFLICT_MARKER_RULE',
        agentChat: 'CHAT_MARKER_RULE',
      },
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    // Working change for commitMessage and stashMessage
    await fs.writeFile(path.join(repoDir, 'wip.txt'), 'wip content\n')
    await api.commitMessage(repoDir)
    nextContent = 'WIP: wip content'
    await api.stashMessage(repoDir)
    await fs.rm(path.join(repoDir, 'wip.txt'))

    nextContent = 'Summary sentence.'
    await api.explainCommit(repoDir, 'HEAD')
    await api.explainBranch(repoDir, 'theirs', 'main')
    nextContent = '## Summary\n- Change\n\n## Testing\n- Run tests'
    await api.pullRequestDescription(repoDir, 'main', 'theirs')

    // Conflict for resolveConflict & analyzeConflict
    await runGit(['merge', 'theirs']).catch(() => {})
    nextContent = 'ours\ntheirs\n'
    await api.resolveConflict(repoDir, 'file.txt')
    nextContent = JSON.stringify({
      summary: 'Merged',
      hunks: [{ index: 0, confidence: 'high', explanation: 'Kept both', resolution: 'ours\ntheirs' }],
    })
    await api.analyzeConflict(repoDir, 'file.txt')

    // Connection test and session meta naming stay clean without user overrides
    nextContent = 'OK'
    await api.test()
    nextContent = '{"sessionName":"Fix bug","branchName":"fix/bug"}'
    await api.agentSessionMeta({ prompt: 'Fix the bug', needBranch: true })

    // Chat session with appendSystemPrompt
    const chatSession = await backend.createChatSession({
      cwd: repoDir,
      appendSystemPrompt: formatAiCustomInstructions(ai.promptOverrides, 'agentChat'),
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => chatSession.dispose())
    nextContent = 'Hello from chat'
    await chatSession.prompt('Hi')

    expect(systemPrompts).toHaveLength(10)
    expect(systemPrompts[0]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[0]).toContain('COMMIT_MARKER_RULE')
    expect(systemPrompts[1]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[1]).toContain('STASH_MARKER_RULE')
    expect(systemPrompts[2]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[2]).toContain('EXPLAIN_MARKER_RULE')
    expect(systemPrompts[3]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[3]).toContain('EXPLAIN_MARKER_RULE')
    expect(systemPrompts[4]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[4]).toContain('PR_MARKER_RULE')
    expect(systemPrompts[5]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[5]).toContain('CONFLICT_MARKER_RULE')
    expect(systemPrompts[6]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[6]).toContain('CONFLICT_MARKER_RULE')
    expect(systemPrompts[7]).not.toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[8]).not.toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[9]).toContain('GLOBAL_MARKER_RULE')
    expect(systemPrompts[9]).toContain('CHAT_MARKER_RULE')
  })
})

describe('reasoning effort configuration for AI tasks', () => {
  it('sends reasoning_effort matching ai.reasoningEffort for reasoning models, omits for off and non-reasoning models, and lets agentSessionMeta force off', async () => {
    const recorded: Array<{ model: unknown; reasoningEffort: unknown }> = []
    const url = await startEndpoint((body) => {
      recorded.push({ model: body.model, reasoningEffort: body.reasoning_effort })
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []
      const userText = String(messages.find((m) => m.role === 'user')?.content ?? '')
      const text = userText.includes('sessionName') ? '{"sessionName":"Quick Title"}' : 'OK'
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [
            { id: 'thinker', name: 'Thinker', reasoning: true },
            { id: 'standard', name: 'Standard', reasoning: false },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'thinker' },
      chatModel: null,
      reasoningEffort: 'high',
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    // Default configured effort ('high') is sent for reasoning models.
    await backend.complete({ system: 'sys', prompt: 'hi' })
    // agentSessionMeta forces reasoningEffort: 'off' even when default is 'high'.
    await api.agentSessionMeta({ prompt: 'Refactor auth', needBranch: false })
    // Explicit override works too.
    await backend.complete({ system: 'sys', prompt: 'hi', reasoningEffort: 'low' })
    // Non-reasoning model omits reasoning_effort even when configured effort is 'high'.
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'local', id: 'standard' } })

    // syncSettings updates subsequent complete() calls live.
    ai.reasoningEffort = 'minimal'
    await backend.syncSettings({ ...ai, reasoningEffort: 'minimal' })
    await backend.complete({ system: 'sys', prompt: 'hi' })

    // 'off' omits reasoning_effort.
    await backend.syncSettings({ ...ai, reasoningEffort: 'off' })
    await backend.complete({ system: 'sys', prompt: 'hi' })

    expect(recorded).toEqual([
      { model: 'thinker', reasoningEffort: 'high' },
      { model: 'thinker', reasoningEffort: undefined },
      { model: 'thinker', reasoningEffort: 'low' },
      { model: 'standard', reasoningEffort: undefined },
      { model: 'thinker', reasoningEffort: 'minimal' },
      { model: 'thinker', reasoningEffort: undefined },
    ])
  })

  it('applies configured reasoning effort in runReadOnlyTask and updates on syncSettings', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-task-effort-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

    const recorded: Array<{ model: unknown; reasoningEffort: unknown }> = []
    const url = await startEndpoint((body) => {
      recorded.push({ model: body.model, reasoningEffort: body.reasoning_effort })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'Explained.' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [
            { id: 'thinker', name: 'Thinker', reasoning: true },
            { id: 'standard', name: 'Standard', reasoning: false },
          ],
        },
      ],
      defaultModel: { provider: 'local', id: 'thinker' },
      chatModel: null,
      reasoningEffort: 'high',
    }
    const backend = await makeBackend(ai)

    await backend.runReadOnlyTask({ cwd: repoDir, system: 'sys', prompt: 'explain' })
    await backend.syncSettings({ ...ai, reasoningEffort: 'low' })
    await backend.runReadOnlyTask({ cwd: repoDir, system: 'sys', prompt: 'explain' })
    await backend.runReadOnlyTask({ cwd: repoDir, system: 'sys', prompt: 'explain', model: { provider: 'local', id: 'standard' } })
    await backend.syncSettings({ ...ai, reasoningEffort: 'off' })
    await backend.runReadOnlyTask({ cwd: repoDir, system: 'sys', prompt: 'explain' })

    expect(recorded).toEqual([
      { model: 'thinker', reasoningEffort: 'high' },
      { model: 'thinker', reasoningEffort: 'low' },
      { model: 'standard', reasoningEffort: undefined },
      { model: 'thinker', reasoningEffort: undefined },
    ])
  })

  it('normalizes legacy chatReasoningEffort and keeps non-chat AI tasks isolated on ai.reasoningEffort', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-chat-effort-iso-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))

    const legacy = normalizeAiSettings({
      providers: [],
      defaultModel: null,
      chatModel: null,
      reasoningEffort: 'low',
      chatReasoningEffort: 'last',
    })
    expect(legacy.chatReasoningEffort).toBeUndefined()
    expect(effectiveChatReasoningEffort(legacy)).toBe('low')

    const merged = mergeSettings(DEFAULT_SETTINGS, { ai: { reasoningEffort: 'low', chatReasoningEffort: 'xhigh' } })
    expect(merged.ai.reasoningEffort).toBe('low')
    expect(merged.ai.chatReasoningEffort).toBe('xhigh')
    expect(effectiveChatReasoningEffort(merged.ai)).toBe('xhigh')

    const recorded: Array<{ reasoningEffort: unknown }> = []
    const url = await startEndpoint((body) => {
      recorded.push({ reasoningEffort: body.reasoning_effort })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'thinker', name: 'Thinker', reasoning: true }],
        },
      ],
      defaultModel: { provider: 'local', id: 'thinker' },
      chatModel: null,
      reasoningEffort: 'low',
      chatReasoningEffort: 'high',
    }
    const backend = await makeBackend(ai)
    await backend.complete({ system: 'sys', prompt: 'commit message' })
    await backend.runReadOnlyTask({ cwd: repoDir, system: 'sys', prompt: 'explain' })

    expect(recorded).toEqual([{ reasoningEffort: 'low' }, { reasoningEffort: 'low' }])
  })

  it('exposes reasoningLevels on reasoning models and preserves thinkingLevelMap when built-in providers are customized', async () => {
    const ai: AiSettings = {
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-test',
          baseUrl: 'https://example.invalid/v1',
          models: [{ id: 'custom-thinker', name: 'Custom Thinker', reasoning: true }],
        },
      ],
      defaultModel: { provider: 'openai', id: 'gpt-6.3-astra' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const models = await backend.listAvailableModels()
    const astra = models.find((m) => m.provider === 'openai' && m.id === 'gpt-6.3-astra')
    expect(astra?.reasoning).toBe(true)
    // gpt-6.3-astra's built-in thinkingLevelMap omits 'off' and 'minimal' and supports up to 'max'
    expect(astra?.reasoningLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])

    const gpt54Pro = models.find((m) => m.provider === 'openai' && m.id === 'gpt-5.4-pro')
    expect(gpt54Pro?.reasoning).toBe(true)
    expect(gpt54Pro?.reasoningLevels).toEqual(['medium', 'high', 'xhigh'])

    const customThinker = models.find((m) => m.provider === 'openai' && m.id === 'custom-thinker')
    expect(customThinker?.reasoning).toBe(true)
    expect(customThinker?.reasoningLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
  })

  it('normalizes per-custom-model reasoningLevels and builds thinkingLevelMap cleanly', () => {
    // Backwards compatibility: reasoning: true without reasoningLevels stays omitted (default off..high).
    expect(normalizeCustomModelReasoningLevels(true, undefined)).toBeUndefined()
    expect(customModelThinkingLevelMap({ reasoning: true })).toBeUndefined()
    expect(normalizeCustomModelReasoningLevels(false, ['high', 'xhigh', 'max'])).toBeUndefined()
    expect(customModelThinkingLevelMap({ reasoning: false, reasoningLevels: ['high', 'xhigh', 'max'] })).toBeUndefined()

    // Empty/invalid or exact default off..high omit reasoningLevels cleanly.
    expect(normalizeCustomModelReasoningLevels(true, [])).toBeUndefined()
    expect(normalizeCustomModelReasoningLevels(true, ['bogus', 123, null])).toBeUndefined()
    expect(normalizeCustomModelReasoningLevels(true, ['high', 'low', 'off', 'medium', 'minimal', 'high'])).toBeUndefined()
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high'] })).toBeUndefined()

    // Deduplicate, validate, and canonicalize order.
    expect(normalizeCustomModelReasoningLevels(true, ['max', 'bogus', 'low', 'xhigh', 'max', 'off', 'minimal', 'medium', 'high'])).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])

    // Independent xhigh-only, max-only, both, and custom subsets.
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] })).toEqual({
      xhigh: 'xhigh',
    })
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'max'] })).toEqual({
      max: 'max',
    })
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] })).toEqual({
      xhigh: 'xhigh',
      max: 'max',
    })
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['low', 'high'] })).toEqual({
      off: null,
      minimal: null,
      medium: null,
    })
    expect(customModelThinkingLevelMap({ reasoning: true, reasoningLevels: ['high', 'xhigh'] })).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: null,
      xhigh: 'xhigh',
    })

    // normalizeAiSettings and mergeSettings sanitize reasoningLevels while keeping empty-id draft rows in mergeSettings.
    const normalized = normalizeAiSettings({
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          models: [
            { id: 'legacy', reasoning: true },
            { id: 'ext', reasoning: true, reasoningLevels: ['max', 'low', 'low', 'bad'] },
            { id: 'off-model', reasoning: false, reasoningLevels: ['xhigh', 'max'] },
          ],
        },
      ],
      defaultModel: null,
      chatModel: null,
    })
    expect('reasoningLevels' in normalized.providers[0]!.models[0]!).toBe(false)
    expect(normalized.providers[0]!.models[1]!.reasoningLevels).toEqual(['low', 'max'])
    expect('reasoningLevels' in normalized.providers[0]!.models[2]!).toBe(false)

    const merged = mergeSettings(DEFAULT_SETTINGS, {
      ai: {
        providers: [
          {
            id: 'local',
            name: 'Local',
            kind: 'custom',
            enabled: true,
            api: 'openai-completions',
            baseUrl: 'http://127.0.0.1:1/v1',
            apiKey: '',
            models: [
              { id: '', images: true, reasoning: true, reasoningLevels: ['max', 'high', 'xhigh', 'bad' as never] },
              { id: 'default-set', reasoning: true, reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high'] },
              { id: 'disabled', reasoning: false, reasoningLevels: ['max'] },
            ],
          },
        ],
      },
    })
    expect(merged.ai.providers[0]!.models).toHaveLength(3)
    expect(merged.ai.providers[0]!.models[0]!.reasoningLevels).toEqual(['high', 'xhigh', 'max'])
    expect('reasoningLevels' in merged.ai.providers[0]!.models[1]!).toBe(false)
    expect('reasoningLevels' in merged.ai.providers[0]!.models[2]!).toBe(false)
  })

  it('sends xhigh and max over openai-completions, openai-responses, and anthropic-messages when opted in and clamps otherwise', async () => {
    const completionsBodies: Array<Record<string, unknown>> = []
    const completionsUrl = await startEndpoint((body) => {
      completionsBodies.push(body)
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const responsesSse = (text: string): string => {
      const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
      return [
        ev('response.created', { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } }),
        ev('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] },
        }),
        ev('response.content_part.added', {
          type: 'response.content_part.added',
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: '' },
        }),
        ev('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }),
        ev('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: 0,
          item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] },
        }),
        ev('response.completed', {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        }),
      ].join('')
    }

    const responsesBodies: Array<Record<string, unknown>> = []
    const responsesUrl = await startEndpoint((body) => {
      responsesBodies.push(body)
      return { body: responsesSse('OK') }
    })

    const anthropicSse = (model: string, text: string): string => {
      const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
      return [
        ev('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        }),
        ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
        ev('content_block_stop', { type: 'content_block_stop', index: 0 }),
        ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
        ev('message_stop', { type: 'message_stop' }),
      ].join('')
    }

    const anthropicBodies: Array<Record<string, unknown>> = []
    const anthropicUrl = await startEndpoint((body) => {
      anthropicBodies.push(body)
      return { body: anthropicSse(String(body.model ?? 'claude-custom'), 'OK') }
    })

    const baseLevels = ['off', 'minimal', 'low', 'medium', 'high'] as const
    const ai: AiSettings = {
      providers: [
        {
          id: 'oai-comp',
          name: 'OpenAI Compat',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: completionsUrl,
          apiKey: '',
          models: [
            { id: 'both', reasoning: true, reasoningLevels: [...baseLevels, 'xhigh', 'max'] },
            { id: 'xhigh-only', reasoning: true, reasoningLevels: [...baseLevels, 'xhigh'] },
            { id: 'default-only', reasoning: true },
          ],
        },
        {
          id: 'oai-resp',
          name: 'OpenAI Responses',
          kind: 'custom',
          enabled: true,
          api: 'openai-responses',
          baseUrl: responsesUrl,
          apiKey: '',
          models: [
            { id: 'resp-both', reasoning: true, reasoningLevels: [...baseLevels, 'xhigh', 'max'] },
            { id: 'resp-default', reasoning: true },
          ],
        },
        {
          id: 'ant-custom',
          name: 'Anthropic Custom',
          kind: 'custom',
          enabled: true,
          api: 'anthropic-messages',
          baseUrl: anthropicUrl.replace(/\/v1$/, ''),
          apiKey: 'sk-ant-test',
          models: [
            { id: 'ant-both', reasoning: true, reasoningLevels: [...baseLevels, 'xhigh', 'max'] },
            { id: 'ant-default', reasoning: true },
          ],
        },
      ],
      defaultModel: { provider: 'oai-comp', id: 'both' },
      chatModel: null,
    }

    const backend = await makeBackend(ai)

    // openai-completions
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-comp', id: 'both' }, reasoningEffort: 'xhigh' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-comp', id: 'both' }, reasoningEffort: 'max' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-comp', id: 'xhigh-only' }, reasoningEffort: 'max' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-comp', id: 'default-only' }, reasoningEffort: 'xhigh' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-comp', id: 'default-only' }, reasoningEffort: 'max' })
    expect(completionsBodies.map((b) => [b.model, b.reasoning_effort])).toEqual([
      ['both', 'xhigh'],
      ['both', 'max'],
      ['xhigh-only', 'xhigh'],
      ['default-only', 'high'],
      ['default-only', 'high'],
    ])

    // openai-responses
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-resp', id: 'resp-both' }, reasoningEffort: 'xhigh' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-resp', id: 'resp-both' }, reasoningEffort: 'max' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'oai-resp', id: 'resp-default' }, reasoningEffort: 'xhigh' })
    expect(responsesBodies.map((b) => [b.model, (b.reasoning as { effort?: unknown } | undefined)?.effort])).toEqual([
      ['resp-both', 'xhigh'],
      ['resp-both', 'max'],
      ['resp-default', 'high'],
    ])

    // anthropic-messages: adaptive thinking + output_config.effort when xhigh/max enabled; budget-based when off..high only
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'ant-custom', id: 'ant-both' }, reasoningEffort: 'xhigh' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'ant-custom', id: 'ant-both' }, reasoningEffort: 'max' })
    await backend.complete({ system: 'sys', prompt: 'hi', model: { provider: 'ant-custom', id: 'ant-default' }, reasoningEffort: 'max' })

    expect(anthropicBodies[0]?.thinking).toMatchObject({ type: 'adaptive' })
    expect(anthropicBodies[0]?.output_config).toEqual({ effort: 'xhigh' })
    expect(anthropicBodies[1]?.thinking).toMatchObject({ type: 'adaptive' })
    expect(anthropicBodies[1]?.output_config).toEqual({ effort: 'max' })
    expect(anthropicBodies[2]?.thinking).toMatchObject({ type: 'enabled', budget_tokens: expect.any(Number) })
    expect(anthropicBodies[2]?.output_config).toBeUndefined()
  })

  it('exposes extended reasoningLevels on custom models added under built-in providers without altering catalog models', async () => {
    const ai: AiSettings = {
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-test',
          models: [
            {
              id: 'custom-ext',
              name: 'Custom Extended',
              reasoning: true,
              reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
            },
          ],
        },
        {
          id: 'anthropic',
          name: 'Anthropic',
          kind: 'builtin',
          enabled: true,
          apiKey: 'sk-ant-test',
          models: [
            {
              id: 'custom-ant-max',
              name: 'Custom Ant Max',
              reasoning: true,
              reasoningLevels: ['off', 'minimal', 'low', 'medium', 'high', 'max'],
            },
          ],
        },
      ],
      defaultModel: { provider: 'openai', id: 'gpt-6.3-astra' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const models = await backend.listAvailableModels()
    expect(models.find((m) => m.provider === 'openai' && m.id === 'gpt-6.3-astra')?.reasoningLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(models.find((m) => m.provider === 'openai' && m.id === 'custom-ext')?.reasoningLevels).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(models.find((m) => m.provider === 'anthropic' && m.id === 'custom-ant-max')?.reasoningLevels).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'max',
    ])
  })
})

describe('summarizeIssue', () => {
  it('skips silently with unconfigured when no AI provider is configured', async () => {
    let called = false
    await startEndpoint(() => {
      called = true
      return { body: '' }
    })

    const ai: AiSettings = { providers: [], defaultModel: null, chatModel: null }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    const result = await api.summarizeIssue({
      provider: 'GitHub',
      ref: '#7',
      title: 'Fix login',
      body: 'Details',
      comments: [],
    })

    expect(result).toEqual({ status: 'unconfigured' })
    expect(called).toBe(false)
  })

  it('sends issue contents with URL-forbidding system prompt, bounds output, and handles failures cleanly', async () => {
    const requests: Record<string, unknown>[] = []
    let mode: 'normal' | 'oversized' | 'fail' = 'normal'
    const url = await startEndpoint((body) => {
      requests.push(body)
      if (mode === 'fail') {
        return { status: 500, contentType: 'application/json', body: '{"error":"boom"}' }
      }
      const text =
        mode === 'oversized'
          ? 'Summary '.repeat(300)
          : '- Build theme toggle in Preferences\n- Acceptance: persists across restarts\n- Areas: settings.ts, PreferencesView.tsx'
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })

    const ai: AiSettings = {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
    }
    const backend = await makeBackend(ai)
    const api = createAiApi({
      backend,
      loadSettings: async () => ({ ...DEFAULT_SETTINGS, ai }),
      saveSettings: async () => {},
    })

    const okResult = await api.summarizeIssue({
      provider: 'GitHub',
      ref: '#42',
      title: 'Add theme toggle',
      labels: ['ui'],
      body: 'Users want a dark/light switch.',
      comments: [
        { author: 'bob', createdAt: 20, body: 'Persist in settings.' },
        { author: 'ada', createdAt: 10, body: 'Start with Preferences.' },
      ],
    })

    expect(okResult).toEqual({
      status: 'ok',
      summary: '- Build theme toggle in Preferences\n- Acceptance: persists across restarts\n- Areas: settings.ts, PreferencesView.tsx',
    })
    expect(requests).toHaveLength(1)
    const messages = requests[0].messages as { role?: string; content?: string }[]
    const systemPrompt = messages.find((m) => m.role === 'system')?.content ?? ''
    const userPrompt = messages.find((m) => m.role === 'user')?.content ?? ''
    expect(systemPrompt).toBe(ISSUE_SUMMARY_SYSTEM)
    expect(systemPrompt.toLowerCase()).toContain('do not include the issue url')
    expect(userPrompt).toContain('Add theme toggle')
    expect(userPrompt).toContain('Users want a dark/light switch.')
    expect(userPrompt.indexOf('ada:')).toBeLessThan(userPrompt.indexOf('bob:'))

    mode = 'oversized'
    const boundedResult = await api.summarizeIssue({
      provider: 'GitHub',
      ref: '#42',
      title: 'Add theme toggle',
      body: 'Long thread',
    })
    expect(boundedResult.status).toBe('ok')
    if (boundedResult.status === 'ok') {
      expect(boundedResult.summary.length).toBeLessThanOrEqual(MAX_AI_SUMMARY_CHARS)
      expect(boundedResult.summary.endsWith('…')).toBe(true)
    }

    mode = 'fail'
    const failResult = await api.summarizeIssue({
      provider: 'GitHub',
      ref: '#42',
      title: 'Add theme toggle',
      body: 'Long thread',
    })
    expect(failResult.status).toBe('failed')
    if (failResult.status === 'failed') {
      expect(failResult.reason.length).toBeGreaterThan(0)
    }
  })
})

describe('fetching the model list from an endpoint', () => {
  function modelsEndpoint(handler: (req: { url: string; headers: Record<string, string | string[] | undefined> }) => { status?: number; body: string }) {
    const seen: { url: string; headers: Record<string, string | string[] | undefined> }[] = []
    const server = createServer((request, response) => {
      const info = { url: request.url ?? '', headers: request.headers }
      seen.push(info)
      const result = handler(info)
      response.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
      response.end(result.body)
    })
    return {
      server,
      seen,
      async start() {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as { port: number }
        cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
        return `http://127.0.0.1:${port}`
      },
    }
  }

  const makeApi = () =>
    createAiApi({
      backend: {} as never,
      loadSettings: async () => DEFAULT_SETTINGS,
      saveSettings: async () => {},
    })

  const customProvider = (overrides: Partial<AiProviderConfig> = {}): AiProviderConfig => ({
    id: 'local',
    name: 'Local',
    kind: 'custom',
    enabled: true,
    api: 'openai-completions',
    baseUrl: '',
    apiKey: '',
    models: [],
    ...overrides,
  })

  it('lists OpenAI-compatible models from GET {baseUrl}/models and sends the key as a bearer token', async () => {
    const endpoint = modelsEndpoint(() => ({
      body: JSON.stringify({ object: 'list', data: [{ id: 'llama3.1', object: 'model' }, { id: 'qwen3-coder', object: 'model', owned_by: 'local' }] }),
    }))
    const baseUrl = await endpoint.start()
    const api = makeApi()
    const models = await api.fetchModels(customProvider({ baseUrl, apiKey: 'sk-test', headers: { 'x-tenant': 'dev' } }))
    expect(models).toEqual([
      { id: 'llama3.1', images: true },
      { id: 'qwen3-coder', images: true },
    ])
    expect(endpoint.seen[0].url).toBe('/models')
    expect(endpoint.seen[0].headers.authorization).toBe('Bearer sk-test')
    expect(endpoint.seen[0].headers['x-tenant']).toBe('dev')
  })

  it('lists Anthropic models from GET {baseUrl}/v1/models with the Anthropic auth headers', async () => {
    const endpoint = modelsEndpoint(() => ({
      body: JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', type: 'model' }] }),
    }))
    const baseUrl = await endpoint.start()
    const api = makeApi()
    const models = await api.fetchModels(customProvider({ baseUrl, api: 'anthropic-messages', apiKey: 'sk-ant-test' }))
    expect(models).toEqual([{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', images: true }])
    expect(endpoint.seen[0].url).toBe('/v1/models')
    expect(endpoint.seen[0].headers['x-api-key']).toBe('sk-ant-test')
    expect(endpoint.seen[0].headers['anthropic-version']).toBe('2023-06-01')
  })

  it('treats a base URL that already ends in /v1 as the versioned root', () => {
    expect(modelsEndpointUrl('http://localhost:11434/v1/', 'openai-completions')).toBe('http://localhost:11434/v1/models')
    expect(modelsEndpointUrl('http://localhost:11434', 'openai-responses')).toBe('http://localhost:11434/models')
    expect(modelsEndpointUrl('https://api.example.com', 'anthropic-messages')).toBe('https://api.example.com/v1/models')
    expect(modelsEndpointUrl('https://gateway.example.com/v1', 'anthropic-messages')).toBe('https://gateway.example.com/v1/models')
  })

  it('de-duplicates ids, drops entries without one, and reports a clean error when the endpoint fails', async () => {
    let status = 200
    const endpoint = modelsEndpoint(({ url }) => {
      if (url !== '/models') return { status: 404, body: '{}' }
      if (status !== 200) return { status, body: '{"error":"no"}' }
      return {
        body: JSON.stringify({
          data: [{ id: 'a' }, { id: 'a', display_name: 'A again' }, { id: ' b ' }, { name: 'no id' }, 'junk', { id: '  ' }],
        }),
      }
    })
    const baseUrl = await endpoint.start()
    const api = makeApi()
    expect(await api.fetchModels(customProvider({ baseUrl }))).toEqual([
      { id: 'a', images: true },
      { id: 'b', images: true },
    ])
    status = 401
    await expect(api.fetchModels(customProvider({ baseUrl }))).rejects.toThrow(/401/)
    await expect(api.fetchModels(customProvider({ baseUrl: '   ' }))).rejects.toThrow(/base URL/i)
  })

  it('lets a custom header in any casing replace the derived auth header instead of joining it', async () => {
    const endpoint = modelsEndpoint(() => ({ body: JSON.stringify({ data: [{ id: 'a' }] }) }))
    const baseUrl = await endpoint.start()
    const api = makeApi()
    // Capitalised custom headers must not duplicate the lower-cased derived ones.
    await api.fetchModels(
      customProvider({ baseUrl, apiKey: 'sk-key', headers: { Authorization: 'Bearer custom', 'Anthropic-Version': '2023-06-01' } }),
    )
    expect(endpoint.seen[0].headers.authorization).toBe('Bearer custom')
    expect(endpoint.seen[0].headers['anthropic-version']).toBe('2023-06-01')
    // With no key of its own, the custom header still goes out as written.
    await api.fetchModels(customProvider({ baseUrl, apiKey: '', headers: { Authorization: 'Bearer custom' } }))
    expect(endpoint.seen[1].headers.authorization).toBe('Bearer custom')
  })

  it('says so when the endpoint is unreachable', async () => {
    const api = makeApi()
    await expect(api.fetchModels(customProvider({ baseUrl: 'http://127.0.0.1:1/v1' }))).rejects.toThrow(/could not be reached/)
  })
})

describe('Pi SDK Windows shell tool selection and live sync', () => {
  async function startToolRecorder() {
    const requests: Array<{ tools: string[]; system: string }> = []
    const url = await startEndpoint((body) => {
      const tools = Array.isArray(body.tools)
        ? body.tools
            .map((t) => (t as { function?: { name?: string }; name?: string })?.function?.name ?? (t as { name?: string })?.name)
            .filter((n): n is string => typeof n === 'string')
            .sort()
        : []
      const messages = Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []
      const system = JSON.stringify(messages.filter((m) => m.role === 'system').map((m) => m.content))
      requests.push({ tools, system })
      return {
        body: sseChunks([
          { choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        ]),
      }
    })
    return { url, requests }
  }

  function localAi(url: string, extra: Partial<AiSettings> = {}): AiSettings {
    return {
      providers: [
        {
          id: 'local',
          name: 'Local',
          kind: 'custom',
          enabled: true,
          api: 'openai-completions',
          baseUrl: url,
          apiKey: '',
          models: [{ id: 'stand-in', name: 'Stand-in', images: false }],
        },
      ],
      defaultModel: { provider: 'local', id: 'stand-in' },
      chatModel: null,
      ...extra,
    }
  }

  it('defaults to powershell on win32, supports switching to bash, and respects readOnly mode', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-pi-shell-win32-'))
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-pi-shell-agent-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))

    const { url, requests } = await startToolRecorder()
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: localAi(url),
      platform: 'win32',
    })

    // Default win32 session exposes powershell (never bash) and adapts system prompt.
    const session = await backend.createChatSession({
      cwd: repoDir,
      includeGitTool: false,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => {
      session.dispose()
    })

    await session.prompt('First turn')
    expect(requests[0]!.tools).toEqual(['edit', 'powershell', 'read', 'write'])
    expect(requests[0]!.tools).not.toContain('bash')
    expect(requests[0]!.system).toContain('PowerShell')

    // Live sync switches mutually exclusively to bash on the next turn.
    session.syncShellTool?.('bash')
    await session.prompt('Second turn')
    expect(requests[1]!.tools).toEqual(['bash', 'edit', 'read', 'write'])
    expect(requests[1]!.tools).not.toContain('powershell')

    // Changing shell tool while readOnly is true never enables shell tools; leaving readOnly applies the new choice.
    session.setReadOnly?.(true)
    session.syncShellTool?.('powershell')
    await session.prompt('Read-only turn')
    expect(requests[2]!.tools).toEqual(['find', 'grep', 'ls', 'read'])
    expect(requests[2]!.tools).not.toContain('powershell')
    expect(requests[2]!.tools).not.toContain('bash')

    session.setReadOnly?.(false)
    await session.prompt('Back to normal turn')
    expect(requests[3]!.tools).toEqual(['edit', 'powershell', 'read', 'write'])
    expect(requests[3]!.tools).not.toContain('bash')

    // Explicit windowsShellTool: 'bash' starts new sessions with bash.
    await backend.syncSettings(localAi(url, { windowsShellTool: 'bash' }))
    const bashSession = await backend.createChatSession({
      cwd: repoDir,
      includeGitTool: false,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => {
      bashSession.dispose()
    })
    await bashSession.prompt('New bash session')
    expect(requests[4]!.tools).toEqual(['bash', 'edit', 'read', 'write'])

    // runReadOnlyTask never includes powershell or bash even on win32.
    await backend.runReadOnlyTask({ cwd: repoDir, system: 'Inspect.', prompt: 'Check files' })
    expect(requests[5]!.tools).toEqual(['find', 'git', 'grep', 'ls', 'read'])
    expect(requests[5]!.tools).not.toContain('powershell')
    expect(requests[5]!.tools).not.toContain('bash')
  })

  it('always keeps bash on non-Windows platforms even when windowsShellTool is powershell', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-pi-shell-darwin-'))
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-pi-shell-darwin-agent-'))
    cleanups.push(() => fs.rm(repoDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(agentDir, { recursive: true, force: true }))

    const { url, requests } = await startToolRecorder()
    const backend = createPiBackend({
      agentDir: () => agentDir,
      initialSettings: localAi(url, { windowsShellTool: 'powershell' }),
      platform: 'darwin',
    })

    const session = await backend.createChatSession({
      cwd: repoDir,
      includeGitTool: false,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(async () => {
      session.dispose()
    })

    await session.prompt('Turn 1')
    expect(requests[0]!.tools).toEqual(['bash', 'edit', 'read', 'write'])

    session.syncShellTool?.('powershell')
    await session.prompt('Turn 2')
    expect(requests[1]!.tools).toEqual(['bash', 'edit', 'read', 'write'])
  })
})
