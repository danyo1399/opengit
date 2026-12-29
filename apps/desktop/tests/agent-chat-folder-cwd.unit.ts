import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentChatApi, validateChatFolderTarget } from '../src/main/agentChat'
import { createPiBackend } from '../src/main/piBackend'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, CreateChatSessionOptions } from '../src/main/aiBackend'
import {
  describeChatCheckout,
  filterChatSessions,
  isFolderSession,
  sessionCheckoutPath,
  sessionRelativeFolder,
  validateChatFolderRelativePath,
  type AgentChatEvent,
  type AgentModelInfo,
  type AgentSessionSummary,
} from '../src/shared/agentChat'
import type { AppSettings } from '../src/shared/types'

const TEST_MODEL: AgentModelInfo = {
  provider: 'openai',
  providerName: 'OpenAI',
  id: 'gpt-4o',
  name: 'GPT-4o',
  images: true,
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
}

function createMockBackend(opts: {
  onCreate?: (sessionOpts: CreateChatSessionOptions) => void
  onPrompt?: (sessionOpts: CreateChatSessionOptions, message: string) => void
  replyText?: (message: string, sessionOpts: CreateChatSessionOptions) => string
} = {}) {
  const created: CreateChatSessionOptions[] = []
  let seq = 0

  const backend: AiBackend = {
    listCatalogProviders: async () => [],
    listAvailableModels: async () => [TEST_MODEL],
    listChatModels: async () => [TEST_MODEL],
    resolveModel: async () => TEST_MODEL,
    complete: async () => ({ text: JSON.stringify({ sessionName: 'Folder Task' }), model: TEST_MODEL }),
    runReadOnlyTask: async () => ({ text: 'ok', model: TEST_MODEL }),
    syncSettings: async () => undefined,
    shutdown: () => undefined,
    createChatSession: async (sessionOpts) => {
      created.push(sessionOpts)
      opts.onCreate?.(sessionOpts)
      const listeners = new Set<(event: AgentChatSessionEvent) => void>()
      let streaming = false
      let model: AgentModelInfo | null = TEST_MODEL
      const sessionFile = sessionOpts.sessionDir
        ? path.join(sessionOpts.sessionDir, `${sessionOpts.sessionId ?? `s-${++seq}`}.jsonl`)
        : undefined
      if (sessionFile) {
        await fs.mkdir(path.dirname(sessionFile), { recursive: true })
        await fs.writeFile(sessionFile, '{"type":"session"}\n', 'utf8')
      }
      const emit = (event: AgentChatSessionEvent) => {
        for (const listener of [...listeners]) listener(event)
      }
      const handle: AgentChatSessionHandle = {
        get model() {
          return model
        },
        get isStreaming() {
          return streaming
        },
        get sessionFile() {
          return sessionFile
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        prepareAttachments: async (attachments) => ({
          text: attachments.map((a) => `[att:${JSON.stringify(a)}]\n`).join(''),
          images: [],
          shown: attachments.map((a) => ({ name: 'kind' in a ? a.kind : 'path' in a ? path.basename(a.path) : a.name })),
        }),
        prompt: async (message) => {
          opts.onPrompt?.(sessionOpts, message)
          streaming = true
          emit({ type: 'text', delta: opts.replyText ? opts.replyText(message, sessionOpts) : `Reply in ${sessionOpts.cwd}` })
          emit({ type: 'message_end' })
          streaming = false
          emit({ type: 'settled', aborted: false })
        },
        steer: async () => undefined,
        abort: async () => {
          streaming = false
          emit({ type: 'settled', aborted: true })
        },
        setModel: async (provider, id) => {
          model = { ...TEST_MODEL, provider, id, name: `${provider}/${id}` }
          return model
        },
        syncModel: async () => undefined,
        dispose: () => {
          listeners.clear()
        },
      }
      return handle
    },
  }

  return { backend, created }
}

async function waitForCondition<T>(check: () => Promise<T | undefined> | T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const val = await check()
    if (val !== undefined) return val
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

describe('folder Agent Chat path validation (FR-6)', () => {
  it('validates repository-relative paths lexically for the renderer action', () => {
    expect(validateChatFolderRelativePath('packages/app')).toEqual({ ok: true, relative: 'packages/app' })
    expect(validateChatFolderRelativePath('packages\\app/')).toEqual({ ok: true, relative: 'packages/app' })
    expect(validateChatFolderRelativePath('dist')).toEqual({ ok: true, relative: 'dist' })

    expect(validateChatFolderRelativePath('')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('   ')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('.git')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('.git/hooks')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('packages/.git')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('packages/.GIT/objects')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('../sibling')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('packages/../outside')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('./packages')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('/etc/passwd')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('C:\\Windows')).toMatchObject({ ok: false })
    expect(validateChatFolderRelativePath('packages/\0bad')).toMatchObject({ ok: false })
  })

  it('allows normal, ignored, and in-repo symlinked directories while rejecting .git, missing/non-directory, outside-checkout, and symlink escapes', async () => {
    const root = await makeTempDir('opengit-folder-val-')
    const repo = path.join(root, 'repo')
    const sibling = path.join(root, 'repo-sibling')
    const outside = path.join(root, 'outside')
    await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true })
    await fs.mkdir(path.join(repo, 'packages', 'app'), { recursive: true })
    await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
    await fs.mkdir(sibling, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(repo, '.gitignore'), 'dist/\n', 'utf8')
    await fs.writeFile(path.join(repo, 'README.md'), '# hello\n', 'utf8')

    // Valid in-repo symlinked directory (relative symlink inside checkout)
    await fs.symlink(path.join('..', 'packages', 'app'), path.join(repo, 'packages', 'app-link'))
    // Escaping symlink pointing outside checkout
    await fs.symlink(outside, path.join(repo, 'escape-link'))
    // Symlink pointing into .git
    await fs.symlink(path.join(repo, '.git'), path.join(repo, 'git-link'))
    // Symlink to a file
    await fs.symlink(path.join(repo, 'README.md'), path.join(repo, 'file-link'))
    // Broken symlink
    await fs.symlink(path.join(repo, 'does-not-exist'), path.join(repo, 'broken-link'))

    // Allowed targets
    expect(await validateChatFolderTarget(repo, path.join(repo, 'packages', 'app'))).toEqual({
      valid: true,
      cwd: path.resolve(repo, 'packages', 'app'),
      relativeFolder: 'packages/app',
    })
    expect(await validateChatFolderTarget(repo, path.join(repo, 'dist'))).toEqual({
      valid: true,
      cwd: path.resolve(repo, 'dist'),
      relativeFolder: 'dist',
    })
    expect(await validateChatFolderTarget(repo, path.join(repo, 'packages', 'app-link'))).toEqual({
      valid: true,
      cwd: path.resolve(repo, 'packages', 'app-link'),
      relativeFolder: 'packages/app-link',
    })

    // Rejected targets
    expect((await validateChatFolderTarget(repo, path.join(repo, '.git'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, '.git', 'hooks'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'git-link'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'missing-dir'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'README.md'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'file-link'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'broken-link'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, outside)).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, sibling)).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'escape-link'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, path.join(repo, 'packages', '..', '..', 'outside'))).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, repo)).valid).toBe(false)
    expect((await validateChatFolderTarget(repo, repo, { allowRoot: true })).valid).toBe(true)
  })
})

describe('folder Agent Chat main-process lifecycle, ownership, isolation, and missing-folder handling', () => {
  it('defaults legacy index records checkoutPath to cwd and persists checkoutPath for folder sessions (TR-1)', async () => {
    const root = await makeTempDir('opengit-chat-legacy-')
    const repo = path.join(root, 'repo')
    const sub = path.join(repo, 'packages', 'web')
    const storageDir = path.join(root, 'storage')
    await fs.mkdir(sub, { recursive: true })
    await fs.mkdir(storageDir, { recursive: true })

    // Seed a legacy index.json with no checkoutPath field.
    const legacyRecord = {
      id: 'legacy-1',
      cwd: repo,
      title: 'Legacy root session',
      titleManual: true,
      createdAt: 1000,
      updatedAt: 2000,
      archived: false,
      unread: false,
      model: TEST_MODEL,
      messageCount: 1,
    }
    await fs.writeFile(path.join(storageDir, 'index.json'), JSON.stringify([legacyRecord], null, 2))

    const { backend, created } = createMockBackend()
    const chat = createAgentChatApi({ backend, storageDir: () => storageDir, emitEvent: () => undefined })
    cleanups.push(async () => {
      chat.shutdown()
      await chat.flush()
    })

    // Legacy record loads with checkoutPath defaulting to cwd.
    const initialList = await chat.api.list(repo)
    expect(initialList.checkoutPath).toBe(repo)
    expect(initialList.sessions).toHaveLength(1)
    expect(initialList.sessions[0].checkoutPath).toBe(repo)
    expect(sessionCheckoutPath(initialList.sessions[0])).toBe(repo)
    expect(sessionRelativeFolder(initialList.sessions[0])).toBeNull()
    expect(isFolderSession(initialList.sessions[0])).toBe(false)

    // Create an uncommitted folder draft -> NOT listed until first message is sent (FR-2).
    const draft = await chat.api.create(repo, null, { cwd: sub })
    expect(draft.cwd).toBe(sub)
    expect(draft.checkoutPath).toBe(repo)
    expect(created.at(-1)?.cwd).toBe(sub)
    expect(created.at(-1)?.checkoutPath).toBe(repo)
    expect((await chat.api.list(repo)).sessions).toHaveLength(1)

    // First message commits it under owning checkoutPath while executing in sub.
    await chat.api.prompt(repo, 'Inspect web package', [], draft.id)
    const listAfter = await chat.api.list(repo)
    expect(listAfter.sessions).toHaveLength(2)
    const folderSummary = listAfter.sessions.find((s) => s.id === draft.id)!
    expect(folderSummary.cwd).toBe(sub)
    expect(folderSummary.checkoutPath).toBe(repo)
    expect(sessionRelativeFolder(folderSummary)).toBe('packages/web')
    expect(isFolderSession(folderSummary)).toBe(true)

    // Reload from disk and confirm persistence of checkoutPath & cwd.
    chat.shutdown()
    await chat.flush()
    const { backend: b2 } = createMockBackend()
    const chat2 = createAgentChatApi({ backend: b2, storageDir: () => storageDir, emitEvent: () => undefined })
    cleanups.push(async () => {
      chat2.shutdown()
      await chat2.flush()
    })
    const reloaded = await chat2.api.list(repo)
    expect(reloaded.sessions.map((s) => s.id).sort()).toEqual([draft.id, 'legacy-1'].sort())
    const reloadedFolder = reloaded.sessions.find((s) => s.id === draft.id)!
    expect(reloadedFolder.cwd).toBe(sub)
    expect(reloadedFolder.checkoutPath).toBe(repo)
    expect(sessionRelativeFolder(reloadedFolder)).toBe('packages/web')
  })

  it('rejects invalid folder targets in api.chat.create without spawning the backend (FR-6)', async () => {
    const root = await makeTempDir('opengit-chat-reject-')
    const repo = path.join(root, 'repo')
    const outside = path.join(root, 'outside')
    await fs.mkdir(path.join(repo, '.git'), { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(repo, 'file.txt'), 'hi', 'utf8')
    await fs.symlink(outside, path.join(repo, 'escape'))

    const { backend, created } = createMockBackend()
    const chat = createAgentChatApi({ backend, emitEvent: () => undefined })
    cleanups.push(() => chat.shutdown())

    await expect(chat.api.create(repo, null, { cwd: path.join(repo, '.git') })).rejects.toThrow(/\.git/i)
    await expect(chat.api.create(repo, null, { cwd: path.join(repo, 'missing') })).rejects.toThrow(/does not exist/i)
    await expect(chat.api.create(repo, null, { cwd: path.join(repo, 'file.txt') })).rejects.toThrow(/not a directory/i)
    await expect(chat.api.create(repo, null, { cwd: outside })).rejects.toThrow(/outside/i)
    await expect(chat.api.create(repo, null, { cwd: path.join(repo, 'escape') })).rejects.toThrow(/outside/i)
    expect(created).toHaveLength(0)
  })

  it('synchronizes broadcasts with owning checkout without leaking nested submodule or nested worktree sessions (TR-2)', async () => {
    const root = await makeTempDir('opengit-chat-isolate-')
    const repo = path.join(root, 'repo')
    const subFolder = path.join(repo, 'packages', 'api')
    const nestedSubmodule = path.join(repo, 'vendor', 'submod')
    const nestedWorktree = path.join(repo, '.worktrees', 'feat')
    const storageDir = path.join(root, 'storage')
    await fs.mkdir(subFolder, { recursive: true })
    await fs.mkdir(nestedSubmodule, { recursive: true })
    await fs.mkdir(nestedWorktree, { recursive: true })

    const chatEvents: Array<{ cwd: string; checkoutPath?: string; sessionId: string; event: AgentChatEvent }> = []
    const sessionBroadcasts: Array<{ cwd: string; checkoutPath?: string; ids: string[] }> = []

    const { backend } = createMockBackend()
    const chat = createAgentChatApi({
      backend,
      storageDir: () => storageDir,
      emitEvent: (name, payload) => {
        if (name === 'chat:event') {
          chatEvents.push(payload as { cwd: string; checkoutPath?: string; sessionId: string; event: AgentChatEvent })
        } else if (name === 'chat:sessions') {
          const p = payload as { cwd: string; checkoutPath?: string; sessions: AgentSessionSummary[] }
          sessionBroadcasts.push({ cwd: p.cwd, checkoutPath: p.checkoutPath, ids: p.sessions.map((s) => s.id) })
        }
      },
    })
    cleanups.push(async () => {
      chat.shutdown()
      await chat.flush()
    })

    // Root session in repo
    const rootSession = await chat.api.create(repo)
    await chat.api.prompt(repo, 'root task', [], rootSession.id)

    // Folder session owned by repo
    const folderSession = await chat.api.create(repo, null, { cwd: subFolder })
    await chat.api.prompt(repo, 'api folder task', [], folderSession.id)

    // Nested submodule session owned by nestedSubmodule
    const submodSession = await chat.api.create(nestedSubmodule)
    await chat.api.prompt(nestedSubmodule, 'submod task', [], submodSession.id)

    // Nested linked worktree session owned by nestedWorktree
    const wtSession = await chat.api.create(nestedWorktree)
    await chat.api.prompt(nestedWorktree, 'worktree task', [], wtSession.id)

    // Wait for all runs to settle
    await waitForCondition(async () => {
      const l = await chat.api.list(repo)
      return l.sessions.every((s) => !s.busy) ? l : undefined
    })

    // Parent repo lists ONLY rootSession + folderSession (never leaks submodule or nested worktree sessions!)
    const repoList = await chat.api.list(repo)
    expect(repoList.sessions.map((s) => s.id).sort()).toEqual([rootSession.id, folderSession.id].sort())

    // Submodule and nested worktree each see only their own session.
    expect((await chat.api.list(nestedSubmodule)).sessions.map((s) => s.id)).toEqual([submodSession.id])
    expect((await chat.api.list(nestedWorktree)).sessions.map((s) => s.id)).toEqual([wtSession.id])

    // Folder session events carry execution cwd AND owning checkoutPath.
    const folderUserEvent = chatEvents.find((e) => e.sessionId === folderSession.id && e.event.type === 'user')
    expect(folderUserEvent?.cwd).toBe(subFolder)
    expect(folderUserEvent?.checkoutPath).toBe(repo)

    // Operations (rename, archive, delete) on folder session broadcast to owning checkoutPath (repo).
    sessionBroadcasts.length = 0
    await chat.api.rename(repo, folderSession.id, 'API Refactor')
    expect(sessionBroadcasts.at(-1)?.checkoutPath).toBe(repo)
    expect(sessionBroadcasts.at(-1)?.cwd).toBe(repo)

    sessionBroadcasts.length = 0
    await chat.api.setArchived(repo, folderSession.id, true)
    expect(sessionBroadcasts.at(-1)?.checkoutPath).toBe(repo)

    sessionBroadcasts.length = 0
    await chat.api.delete(repo, folderSession.id)
    expect(sessionBroadcasts.at(-1)?.checkoutPath).toBe(repo)
    expect(sessionBroadcasts.at(-1)?.ids).toEqual([rootSession.id])
  })

  it('opens missing-folder sessions read-only with persisted transcript, blocks prompt/setModel without spawning Pi, and allows Fork (FR-5, TR-5)', async () => {
    const root = await makeTempDir('opengit-chat-missing-')
    const repo = path.join(root, 'repo')
    const sub = path.join(repo, 'packages', 'ephemeral')
    const storageDir = path.join(root, 'storage')
    await fs.mkdir(sub, { recursive: true })

    const { backend: b1 } = createMockBackend()
    const chat1 = createAgentChatApi({ backend: b1, storageDir: () => storageDir, emitEvent: () => undefined })
    cleanups.push(async () => {
      chat1.shutdown()
      await chat1.flush()
    })

    const created = await chat1.api.create(repo, null, { cwd: sub })
    await chat1.api.prompt(repo, 'Document ephemeral package', [], created.id)
    await waitForCondition(async () => {
      const opened = await chat1.api.open(repo, created.id)
      return !opened.transcript.busy ? opened : undefined
    })
    chat1.shutdown()
    await chat1.flush()

    // Remove the folder from disk before reopening.
    await fs.rm(sub, { recursive: true, force: true })

    const { backend: b2, created: spawnedAfterDelete } = createMockBackend()
    const chat2 = createAgentChatApi({ backend: b2, storageDir: () => storageDir, emitEvent: () => undefined })
    cleanups.push(async () => {
      chat2.shutdown()
      await chat2.flush()
    })

    // Opening returns persisted transcript + unavailableFolder without calling createChatSession.
    const opened = await chat2.api.open(repo, created.id)
    expect(opened.unavailableFolder).toBeDefined()
    expect(opened.unavailableFolder?.cwd).toBe(sub)
    expect(opened.unavailableFolder?.folder).toBe('packages/ephemeral')
    expect(opened.transcript.items.some((item) => item.kind === 'user' && item.text === 'Document ephemeral package')).toBe(true)
    expect(opened.transcript.items.some((item) => item.kind === 'assistant' && item.text.includes(sub))).toBe(true)
    expect(spawnedAfterDelete).toHaveLength(0)

    // Prompt and setModel are rejected without spawning Pi.
    await expect(chat2.api.prompt(repo, 'Try again', [], created.id)).rejects.toThrow(/no longer available/i)
    await expect(chat2.api.setModel(repo, 'openai', 'gpt-4o', created.id)).rejects.toThrow(/no longer available/i)
    expect(spawnedAfterDelete).toHaveLength(0)

    // Forking into the live repo checkout succeeds with full transcript intact.
    const forked = await chat2.api.fork(repo, created.id, { cwd: repo, title: 'Forked from missing folder' })
    expect(forked.cwd).toBe(repo)
    expect(forked.checkoutPath).toBe(repo)
    expect(forked.title).toBe('Forked from missing folder')
    expect(spawnedAfterDelete).toHaveLength(1)
    expect(spawnedAfterDelete[0].cwd).toBe(repo)
    const forkedInfo = await chat2.api.open(repo, forked.id)
    expect(forkedInfo.unavailableFolder).toBeUndefined()
    expect(forkedInfo.transcript.items.some((item) => item.kind === 'user' && item.text === 'Document ephemeral package')).toBe(true)
  })

  it('relocates folder sessions on worktree removal, updating both checkoutPath and cwd and recording original folder in detached metadata (TR-5)', async () => {
    const root = await makeTempDir('opengit-chat-wt-relocate-')
    const mainDir = path.join(root, 'main')
    const wtDir = path.join(root, 'wt-feature')
    const wtSub = path.join(wtDir, 'packages', 'ui')
    const storageDir = path.join(root, 'storage')
    await fs.mkdir(mainDir, { recursive: true })
    await fs.mkdir(wtSub, { recursive: true })

    const { backend } = createMockBackend()
    const chat = createAgentChatApi({ backend, storageDir: () => storageDir, emitEvent: () => undefined })
    cleanups.push(async () => {
      chat.shutdown()
      await chat.flush()
    })

    const session = await chat.api.create(wtDir, null, { cwd: wtSub })
    await chat.api.prompt(wtDir, 'Audit UI components', [], session.id)
    await waitForCondition(async () => {
      const opened = await chat.api.open(wtDir, session.id)
      return !opened.transcript.busy ? opened : undefined
    })

    await chat.api.deleteForCwd(wtDir, { mainCwd: mainDir, branch: 'feat/ui-refresh', worktreeName: 'wt-feature' })

    expect((await chat.api.list(wtDir)).sessions).toHaveLength(0)
    const mainSessions = (await chat.api.list(mainDir)).sessions
    expect(mainSessions).toHaveLength(1)
    const relocated = mainSessions[0]
    expect(relocated.cwd).toBe(mainDir)
    expect(relocated.checkoutPath).toBe(mainDir)
    expect(relocated.archived).toBe(true)
    expect(relocated.detached).toMatchObject({
      cwd: wtSub,
      checkoutPath: wtDir,
      folder: 'packages/ui',
      branch: 'feat/ui-refresh',
      worktreeName: 'wt-feature',
    })

    // Filter matches relocated session by original folder as well as branch/worktree.
    expect(filterChatSessions(mainSessions, { filter: 'archived', query: 'packages/ui' }).map((s) => s.id)).toEqual([session.id])
  })
})

describe('folder Agent Chat attachment resolution without double-prefixing (TR-4)', () => {
  it('resolves repo-relative file, folder, and diff attachments against checkoutPath when session cwd is a subfolder', async () => {
    const root = await makeTempDir('opengit-chat-attach-')
    const repo = path.join(root, 'repo')
    const sub = path.join(repo, 'packages', 'app')
    const agentDir = path.join(root, 'agent-runtime')
    await fs.mkdir(path.join(sub, 'src'), { recursive: true })
    await fs.writeFile(path.join(repo, 'README.md'), '# Monorepo Root\n', 'utf8')
    await fs.writeFile(path.join(sub, 'src', 'index.ts'), 'export const answer = 42\n', 'utf8')
    initGitRepo(repo)
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })

    const backend = createPiBackend({ agentDir: () => agentDir })
    cleanups.push(() => backend.shutdown())

    const handle = await backend.createChatSession({
      cwd: sub,
      checkoutPath: repo,
      beforeToolCall: async () => undefined,
    })
    cleanups.push(() => handle.dispose())

    const prepared = await handle.prepareAttachments([
      { kind: 'file', path: 'packages/app/src/index.ts' },
      { kind: 'file', path: 'README.md' },
      { kind: 'folder', path: 'packages/app' },
      {
        kind: 'diff',
        path: 'packages/app/src/index.ts',
        source: { kind: 'worktree' },
        newStartLine: 1,
        newEndLine: 1,
        selectedText: 'export const answer = 42',
      },
    ])

    expect(prepared.text).toContain('export const answer = 42')
    expect(prepared.text).toContain('# Monorepo Root')
    expect(prepared.text).toContain('Folder: packages/app/')
    expect(prepared.text).toContain('src/index.ts')
    // Ensure paths were never double-prefixed with packages/app/packages/app.
    expect(prepared.text).not.toContain('packages/app/packages/app')
  })
})

describe('folder Agent Chat header formatting and Markdown relative link resolution (FR-4, TR-4)', () => {
  it('formats header context with folder and full absolute path while preserving repo-root format', () => {
    const rootCtx = describeChatCheckout({
      path: '/repo',
      isLinkedWorktree: false,
      head: { type: 'branch', name: 'main' },
    })
    expect(rootCtx.folder).toBeUndefined()
    expect(rootCtx.tooltip).toBe('Main checkout · main\n/repo')

    const folderMainCtx = describeChatCheckout({
      path: '/repo',
      isLinkedWorktree: false,
      head: { type: 'branch', name: 'main' },
      folder: 'packages/app',
      folderPath: '/repo/packages/app',
    })
    expect(folderMainCtx.folder).toBe('packages/app')
    expect(folderMainCtx.cwd).toBe('/repo/packages/app')
    expect(folderMainCtx.tooltip).toContain('/repo/packages/app')
    expect(folderMainCtx.tooltip).toContain('/repo')

    const folderWtCtx = describeChatCheckout({
      path: '/repo-wt',
      isLinkedWorktree: true,
      head: { type: 'branch', name: 'feat/monorepo' },
      folder: 'packages/app',
      folderPath: '/repo-wt/packages/app',
    })
    expect(folderWtCtx.kind).toBe('worktree')
    expect(folderWtCtx.folder).toBe('packages/app')
    expect(folderWtCtx.tooltip).toContain('Linked worktree · feat/monorepo · packages/app')
    expect(folderWtCtx.tooltip).toContain('/repo-wt/packages/app')
  })

  it('resolves relative Markdown links against session cwd first, then repository root', async () => {
    const { openMarkdownLink, resolveMarkdownLink } = await import('@renderer/util/markdownLinks')

    // Link present in both subfolder and repo root -> resolves against subfolder cwd first!
    const bothTarget = resolveMarkdownLink('config.json', '', '/repo', {
      baseDir: 'packages/app',
      fallbackToRepoRoot: true,
    })
    expect(bothTarget).toEqual({
      kind: 'repo-file',
      file: 'packages/app/config.json',
      absolutePath: '/repo/packages/app/config.json',
      fallbackFile: 'config.json',
      fallbackAbsolutePath: '/repo/config.json',
    })

    const opened: string[] = []
    await openMarkdownLink(bothTarget!, {
      openExternal: async () => undefined,
      openPath: async () => undefined,
      onOpenFile: (f) => {
        opened.push(f)
      },
      fileExists: async (abs) => abs === '/repo/packages/app/config.json' || abs === '/repo/config.json',
      onError: () => undefined,
    })
    expect(opened).toEqual(['packages/app/config.json'])

    // Link only present at repo root (e.g. README.md or already repo-relative packages/app/src/index.ts) -> falls back to repo root!
    const rootOnlyTarget = resolveMarkdownLink('README.md', '', '/repo', {
      baseDir: 'packages/app',
      fallbackToRepoRoot: true,
    })
    opened.length = 0
    await openMarkdownLink(rootOnlyTarget!, {
      openExternal: async () => undefined,
      openPath: async () => undefined,
      onOpenFile: (f) => {
        opened.push(f)
      },
      fileExists: async (abs) => abs === '/repo/README.md',
      onError: () => undefined,
    })
    expect(opened).toEqual(['README.md'])

    const repoPrefixedTarget = resolveMarkdownLink('packages/app/src/index.ts', '', '/repo', {
      baseDir: 'packages/app',
      fallbackToRepoRoot: true,
    })
    opened.length = 0
    await openMarkdownLink(repoPrefixedTarget!, {
      openExternal: async () => undefined,
      openPath: async () => undefined,
      onOpenFile: (f) => {
        opened.push(f)
      },
      fileExists: async (abs) => abs === '/repo/packages/app/src/index.ts',
      onError: () => undefined,
    })
    expect(opened).toEqual(['packages/app/src/index.ts'])

    // Upward relative traversal resolves directly from session cwd without bogus fallback.
    const upward = resolveMarkdownLink('../../README.md', '', '/repo', {
      baseDir: 'packages/app',
      fallbackToRepoRoot: true,
    })
    expect(upward).toEqual({
      kind: 'repo-file',
      file: 'README.md',
      absolutePath: '/repo/README.md',
    })
  })
})

describe('renderer folder draft lifecycle, routing, and notifications (FR-2, FR-7, TR-2, TR-3)', () => {
  it('tracks uncommitted draft folder separately, resets on repeat, and keeps Add to chat independent', async () => {
    const validateFolder = vi.fn(async (_repoPath: string, folderCwd: string) => ({
      valid: !folderCwd.endsWith('escape'),
      cwd: folderCwd,
      relativeFolder: 'packages/app',
      ...(!folderCwd.endsWith('escape') ? {} : { error: 'Selected folder resolves outside the repository checkout.' }),
    }))
    const toastFn = vi.fn()

    vi.resetModules()
    vi.doMock('@renderer/api/client', () => ({
      api: { chat: { validateFolder }, app: {} },
      errorMessage: (e: Error) => e.message,
    }))
    vi.doMock('@renderer/state/appStore', () => ({
      useApp: { getState: () => ({ workspaces: [], repoStores: {}, tabs: [], settings: { graph: { pageSize: 100 }, systemNotifications: false } }) },
    }))
    vi.doMock('@renderer/state/uiStore', () => ({
      toast: toastFn,
    }))

    const { createRepoStore } = await import('@renderer/state/repoStore')
    const { addFolderToChat, startAgentChatInFolder } = await import('@renderer/state/actions/chatContext')
    const { sendManualChatMessage } = await import('@renderer/components/chat/chatContextDelivery')

    const store = createRepoStore('/repo', () => ({ graph: { pageSize: 100 } }) as AppSettings)

    // Invalid lexical target (.git) is rejected before IPC and does not open chat.
    expect(await startAgentChatInFolder(store, '.git')).toBe(false)
    expect(validateFolder).not.toHaveBeenCalled()
    expect(store.getState().chatOpen).toBe(false)
    expect(store.getState().chatDraftFolder).toBeNull()
    expect(toastFn).toHaveBeenCalledWith('error', 'Could not start agent chat', expect.stringMatching(/\.git/i))

    // Main-process rejection (escaping symlink) is rejected and does not open chat.
    expect(await startAgentChatInFolder(store, 'escape')).toBe(false)
    expect(store.getState().chatOpen).toBe(false)
    expect(store.getState().chatDraftFolder).toBeNull()

    // Valid folder starts a fresh empty draft rooted at packages/app with no auto folder attachment.
    store.getState().setActiveChatSession('existing-session')
    expect(await startAgentChatInFolder(store, 'packages/app')).toBe(true)
    expect(store.getState().chatOpen).toBe(true)
    expect(store.getState().activeChatSessionId).toBeNull()
    expect(store.getState().chatDraftFolder).toBe('packages/app')
    expect(store.getState().chatContext).toEqual([])
    const nonce1 = store.getState().chatDraftResetNonce
    expect(nonce1).toBe(1)

    // Add to chat attaches { kind: 'folder' } independently without clearing chatDraftFolder.
    addFolderToChat(store, 'packages/shared')
    expect(store.getState().chatContext).toEqual([{ kind: 'folder', path: 'packages/shared' }])
    expect(store.getState().chatDraftFolder).toBe('packages/app')

    // Repeating startAgentChatInFolder starts another fresh empty draft (increments reset nonce & clears context).
    expect(await startAgentChatInFolder(store, 'packages/app')).toBe(true)
    expect(store.getState().chatDraftResetNonce).toBe(2)
    expect(store.getState().chatContext).toEqual([])
    expect(store.getState().activeChatSessionId).toBeNull()

    // Sending first message routes repoPath as checkoutPath and targetCwd as execution cwd.
    const createSpy = vi.fn(async () => ({
      id: 'new-folder-session',
      cwd: '/repo/packages/app',
      checkoutPath: '/repo',
      title: 'New session',
      titleManual: false,
      createdAt: 1,
      updatedAt: 1,
      archived: false,
      unread: false,
      transcript: { items: [], busy: false },
      model: TEST_MODEL,
      models: [TEST_MODEL],
    }))
    const promptSpy = vi.fn(async () => undefined)
    await sendManualChatMessage({
      store,
      chatApi: { create: createSpy, prompt: promptSpy },
      repoPath: '/repo',
      targetCwd: '/repo/packages/app',
      text: 'Hello subfolder',
      fileAttachments: [],
      targetSessionId: null,
      model: { provider: TEST_MODEL.provider, id: TEST_MODEL.id },
      onBeforeSend: () => undefined,
      onSessionCreated: (created) => store.getState().promoteDraftChatContext(created.id),
      onRestore: () => undefined,
      onError: () => undefined,
    })
    expect(createSpy).toHaveBeenCalledWith('/repo', { provider: TEST_MODEL.provider, id: TEST_MODEL.id }, { cwd: '/repo/packages/app' })
    expect(promptSpy).toHaveBeenCalledWith('/repo', 'Hello subfolder', [], 'new-folder-session')
    expect(store.getState().activeChatSessionId).toBe('new-folder-session')
    expect(store.getState().chatDraftFolder).toBeNull()
  })

  it('routes running-chat and completion notifications by checkoutPath while preserving folder cwd (TR-2)', async () => {
    vi.resetModules()
    vi.doMock('@renderer/api/client', () => ({
      api: { app: { showNotification: vi.fn() } },
      errorMessage: (e: Error) => e.message,
    }))
    vi.doMock('@renderer/state/appStore', () => ({
      useApp: {
        getState: () => ({
          tabs: [],
          activeTabId: null,
          repoStores: {},
          workspaces: [],
          settings: { systemNotifications: false },
        }),
        subscribe: () => () => undefined,
      },
    }))
    vi.doMock('@renderer/state/botStore', () => ({
      useBots: { getState: () => ({ paneOpen: false, activeBotId: null, bots: [] }) },
    }))

    const { useRunningChats } = await import('@renderer/state/runningAgentsStore')
    const { notifyAgentChatEvent, useNotifications } = await import('@renderer/state/notificationsStore')

    useRunningChats.getState().clear()
    useNotifications.getState().clear()

    useRunningChats.getState().observeEvent('/repo', 's-folder', { type: 'user', text: 'Check tests', at: 100 }, '/repo/packages/app')
    expect(useRunningChats.getState().sessions['s-folder']).toMatchObject({
      id: 's-folder',
      checkoutPath: '/repo',
      cwd: '/repo/packages/app',
    })

    // Syncing sessions for owning checkoutPath clears non-busy folder session cleanly.
    useRunningChats.getState().syncSessions('/repo', [
      {
        id: 's-folder',
        cwd: '/repo/packages/app',
        checkoutPath: '/repo',
        title: 'Check tests',
        titleManual: false,
        createdAt: 100,
        updatedAt: 200,
        archived: false,
        unread: false,
        busy: false,
        waitingApproval: false,
        model: TEST_MODEL,
        messageCount: 1,
      },
    ])
    expect(useRunningChats.getState().sessions['s-folder']).toBeUndefined()

    // Completion notifications route source.repoPath to owning checkoutPath and include folder context.
    notifyAgentChatEvent('/repo', 's-folder', { type: 'user', text: 'Check tests', at: 100 }, '/repo/packages/app')
    notifyAgentChatEvent('/repo', 's-folder', { type: 'text', delta: 'All tests passed.', at: 150 }, '/repo/packages/app')
    notifyAgentChatEvent('/repo', 's-folder', { type: 'message_end', at: 180 }, '/repo/packages/app')
    notifyAgentChatEvent('/repo', 's-folder', { type: 'settled', aborted: false, at: 200 }, '/repo/packages/app')

    const note = useNotifications.getState().items[0]
    expect(note).toBeDefined()
    expect(note.source).toEqual({ kind: 'agent-chat', repoPath: '/repo', sessionId: 's-folder' })
    expect(note.context).toBe('repo · app')
  })
})
