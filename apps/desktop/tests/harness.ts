import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import { createServer } from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import type { AiChatReasoningEffortSetting, AiReasoningEffort, Gallery } from '../src/shared/types'
import type { BotSubView } from '../src/shared/botsWindow'
import type { NotificationSource } from '../src/shared/notifications'
import { clearAgentStatusEnv } from './agentStatusEnv'

const require = createRequire(import.meta.url)
const projectDir = path.resolve(import.meta.dirname, '..')
/** Build directory to run. Agents working in parallel each build into their own. */
export const buildDir = path.join(projectDir, process.env.OPENGIT_E2E_OUT_DIR ?? 'out')
/** The app's main script in it, and the Electron that runs it: together what tells the app's own processes apart. */
export const appCommand = `${require('electron') as string} ${path.join(buildDir, 'main/index.js')}`

export interface LaunchedApp {
  page: Page
  /** The Electron application, for inspecting the main process (menus, windows). */
  electron: ElectronApplication
  /** Scratch profile directory holding settings and recents. */
  userDataDir: string
  /** Save a screenshot under tests/.screenshots and return its path. */
  screenshot(name: string): Promise<string>
  close(): Promise<void>
}

export interface LaunchOptions {
  /** A repository (or several, separated by the path list delimiter) to open at startup. */
  openPath?: string
  /** Show one component with fixture data instead of the app. */
  gallery?: Gallery
  /** What the native folder and file pickers answer, in order, instead of opening. */
  picks?: string[]
  /** A folder of the user's own to stand in for the home folder, e.g. so that no SSH key reaches the real one. */
  home?: string
  /** A folder put first on the PATH the app and its git see, e.g. for a stand-in tool. */
  path?: string
  /** A profile folder of the test's own, to open the app again with what it kept. It is not removed on close. */
  userDataDir?: string
  /** More of the environment for the app and its git, as where a service's API is answered by a stand-in. */
  env?: Record<string, string>
  /** A link the system hands the app at launch, as clicking one in another program would. */
  link?: string
  /** The profile to run in, as a switch of profiles does: each keeps its own settings and tabs. Needs `userDataDir`. */
  profile?: string
  /** Use an in-memory clipboard in the main process instead of touching the OS clipboard. */
  mockClipboard?: boolean
}

/**
 * Launch the built app against a scratch profile, so tests never read or
 * write the developer's real opengit settings.
 */
export async function launchApp(options: LaunchOptions = {}): Promise<LaunchedApp> {
  const userDataDir = options.userDataDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-e2e-profile-')))
  // An identity of its own, so commits the app makes in tests never depend on the developer's.
  const gitconfig = path.join(userDataDir, 'gitconfig')
  await fs.writeFile(gitconfig, '[user]\n\tname = opengit test\n\temail = opengit-test@example.com\n[commit]\n\tgpgsign = false\n')
  const env: Record<string, string> = {
    ...process.env,
    OPENGIT_USER_DATA_DIR: userDataDir,
    OPENGIT_MOCK_KEYCHAIN: '1',
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENGIT_ORIGINAL_GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_PARAMETERS
  clearAgentStatusEnv(env)
  // The window is never shown, so the tests take neither the screen nor the focus. OPENGIT_E2E_SHOW=1
  // shows it, to watch a test or debug one.
  if (process.env.OPENGIT_E2E_SHOW !== '1') env.OPENGIT_HIDDEN_WINDOW = '1'
  if (options.openPath) env.OPENGIT_OPEN_PATH = options.openPath
  if (options.gallery) env.OPENGIT_GALLERY = options.gallery
  if (options.picks) env.OPENGIT_PICK_PATH = options.picks.join(path.delimiter)
  if (options.link) env.OPENGIT_OPEN_LINK = options.link
  if (options.home) {
    env.HOME = options.home
    delete env.CLAUDE_CONFIG_DIR
    delete env.CODEX_HOME
    delete env.COPILOT_HOME
    delete env.PI_CODING_AGENT_DIR
  }
  if (options.path) env.PATH = `${options.path}${path.delimiter}${env.PATH ?? ''}`
  // Nothing a test opens reaches the system: the address is written down instead, for the test to read.
  env.OPENGIT_OPENED_LINKS = path.join(userDataDir, 'opened-links.txt')
  env.OPENGIT_OPENED_PATHS = path.join(userDataDir, 'opened-paths.txt')
  // OS notifications are recorded here instead of posting desktop popups during tests.
  env.OPENGIT_NOTIFICATIONS_LOG = path.join(userDataDir, 'notifications.jsonl')
  env.OPENGIT_SAVE_DIALOG_LOG = path.join(userDataDir, 'save-dialogs.jsonl')
  if (options.mockClipboard) env.OPENGIT_MOCK_CLIPBOARD = '1'
  if (options.env) Object.assign(env, options.env)
  // Keep E2E tests hermetic/offline for Pi model catalog refreshes unless a test
  // explicitly provides a stand-in catalog server or overrides PI_OFFLINE.
  if (options.env && 'PI_OFFLINE' in options.env) {
    if (options.env.PI_OFFLINE === '') delete env.PI_OFFLINE
  } else if (options.env && 'OPENGIT_PI_CATALOG_BASE_URL' in options.env) {
    delete env.PI_OFFLINE
  } else {
    env.PI_OFFLINE = '1'
  }

  const app: ElectronApplication = await _electron.launch({
    executablePath: require('electron') as string,
    args: [path.join(buildDir, 'main/index.js'), ...(options.profile ? [`--opengit-profile=${options.profile}`] : [])],
    cwd: projectDir,
    env,
  })
  const mainPid = app.process().pid
  const screenshotDir = path.join(projectDir, 'tests/.screenshots')
  const close = makeCloser(app, mainPid, userDataDir, !options.userDataDir)
  try {
    const page = await app.firstWindow()
    if (!page) throw new Error('opengit opened no window')
    page.on('pageerror', (error) => console.error('[renderer error]', error.stack ?? error.message))
    page.on('console', (message) => {
      if (message.type() === 'error') console.error('[renderer console]', message.text())
    })
    await page.waitForLoadState('domcontentloaded')

    return {
      page,
      electron: app,
      userDataDir,
      async screenshot(name) {
        await fs.mkdir(screenshotDir, { recursive: true })
        const file = path.join(screenshotDir, `${name}.png`)
        await page.screenshot({ path: file })
        return file
      },
      close,
    }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}

const run = promisify(execFile)

/** Whether a process is still there. */
export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Collect all descendant PIDs of `rootPid` on POSIX systems. */
async function descendantPids(rootPid: number | undefined): Promise<number[]> {
  if (process.platform === 'win32' || !rootPid || rootPid <= 0) return []
  try {
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid='])
    const childrenByParent = new Map<number, number[]>()
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line)
      if (!match) continue
      const pid = Number(match[1])
      const ppid = Number(match[2])
      if (pid <= 0 || pid === process.pid) continue
      let list = childrenByParent.get(ppid)
      if (!list) {
        list = []
        childrenByParent.set(ppid, list)
      }
      list.push(pid)
    }
    const result: number[] = []
    const seen = new Set<number>([rootPid])
    const queue = [rootPid]
    while (queue.length > 0) {
      const current = queue.shift()!
      for (const child of childrenByParent.get(current) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        result.push(child)
        queue.push(child)
      }
    }
    return result
  } catch {
    return []
  }
}

function killQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal)
  } catch {
    /* already gone */
  }
}

async function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<{ timedOut: boolean; value?: T }> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function makeCloser(
  app: ElectronApplication,
  mainPid: number | undefined,
  userDataDir: string,
  removeUserDataDir: boolean,
): () => Promise<void> {
  let closed = false
  return async () => {
    if (closed) return
    closed = true
    try {
      const outcome = await raceTimeout(
        app.close().then(
          () => true,
          () => false,
        ),
        8_000,
      )
      if (outcome.timedOut || outcome.value === false) {
        for (const pid of await descendantPids(mainPid)) killQuietly(pid, 'SIGKILL')
        if (mainPid) killQuietly(mainPid, 'SIGKILL')
        await raceTimeout(app.close().catch(() => undefined), 2_000)
      }
      await releaseDataFolder(userDataDir).catch(() => undefined)
    } finally {
      if (removeUserDataDir) await fs.rm(userDataDir, { recursive: true, force: true })
    }
  }
}

/**
 * Simulate an abrupt Electron crash (`SIGKILL`) while reaping any descendants
 * (such as `node-pty` child scripts) and waiting for the profile lock to clear.
 */
export async function crashApp(launched: LaunchedApp): Promise<void> {
  const mainPid = launched.electron.process().pid
  const descendants = await descendantPids(mainPid)
  if (mainPid) killQuietly(mainPid, 'SIGKILL')
  for (const pid of descendants) killQuietly(pid, 'SIGKILL')
  if (mainPid) {
    await waitFor(() => !isAlive(mainPid), (dead) => dead, 'the crashed app process to exit', 5_000).catch(() => undefined)
  }
  await releaseDataFolder(launched.userDataDir).catch(() => undefined)
}

/**
 * Wait until nothing uses `folder` as its data folder, as the next app to run
 * there needs its lock back: a copy started while the last one's helpers are
 * still in it is refused, and quits. The helpers of an app that has quit
 * follow it within a moment; those that do not are made to.
 *
 * macOS and Linux only: it reads the processes' command lines.
 */
export async function releaseDataFolder(folder: string): Promise<void> {
  if (process.platform === 'win32') return
  const using = async (): Promise<number[]> => {
    const { stdout } = await run('ps', ['-axo', 'pid=,command='])
    return stdout
      .split('\n')
      .filter((line) => line.includes(`--user-data-dir=${folder}`))
      .map((line) => Number(line.trim().split(/\s+/)[0]))
      .filter((pid) => pid > 0 && isAlive(pid))
  }
  const free = (pids: number[]): boolean => pids.length === 0
  try {
    await waitFor(using, free, 'the helpers of the app to follow it', 4_000)
    return
  } catch {
    /* Still there after being given time: made to, below. */
  }
  for (const pid of await using()) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* gone in the meantime */
    }
  }
  await waitFor(using, free, 'the data folder to be free', 10_000)
}

/** Read the main-process stubbed clipboard (requires `mockClipboard: true`). */
export async function readStubbedClipboard(page: Page): Promise<string> {
  const result = (await page.evaluate(() => window.opengit.invoke('app.readClipboardText', []))) as {
    ok: boolean
    value?: string
    error?: { message: string }
  }
  if (!result.ok) throw new Error(result.error?.message ?? 'Failed to read stubbed clipboard')
  return result.value ?? ''
}

/** Write to the main-process stubbed clipboard (requires `mockClipboard: true`). */
export async function writeStubbedClipboard(page: Page, text: string): Promise<void> {
  const result = (await page.evaluate((value) => window.opengit.invoke('app.writeClipboardText', [value]), text)) as {
    ok: boolean
    error?: { message: string }
  }
  if (!result.ok) throw new Error(result.error?.message ?? 'Failed to write stubbed clipboard')
}

/** Read recorded save-dialog invocations from `userDataDir/save-dialogs.jsonl`. */
export async function readSaveDialogs(userDataDir: string): Promise<Array<{ title: string; defaultPath: string }>> {
  const raw = await fs.readFile(path.join(userDataDir, 'save-dialogs.jsonl'), 'utf8').catch(() => '')
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { title: string; defaultPath: string })
}

/** Wait until `predicate` returns a truthy value, failing with `message` otherwise. */
export async function waitFor<T>(
  source: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  message: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await source()
    if (predicate(value)) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const instrumentedPages = new WeakSet<Page>()

function attachPageErrorListeners(page: Page): void {
  if (instrumentedPages.has(page)) return
  instrumentedPages.add(page)
  page.on('pageerror', (error) => console.error('[renderer error]', error.stack ?? error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('[renderer console]', message.text())
  })
}

/** True when a Playwright `Page` belongs to the dedicated Bots window (`?window=bots`). */
export function isBotsWindowPage(page: Page): boolean {
  try {
    return new URL(page.url()).searchParams.get('window') === 'bots'
  } catch {
    return page.url().includes('window=bots')
  }
}

/** Find the currently open Bots window page, or null if not open. */
export function findBotsWindow(launched: LaunchedApp): Page | null {
  return launched.electron.windows().find((win) => !win.isClosed() && isBotsWindowPage(win)) ?? null
}

/** Find the currently open primary repository window page, or null if closed. */
export function findPrimaryWindow(launched: LaunchedApp): Page | null {
  return launched.electron.windows().find((win) => !win.isClosed() && !isBotsWindowPage(win)) ?? null
}

/** Wait for the primary application window to appear (e.g. after cross-window recreation). */
export async function waitForPrimaryWindow(launched: LaunchedApp, timeoutMs = 15_000): Promise<Page> {
  const win = await waitFor(
    () => findPrimaryWindow(launched),
    (candidate) => candidate !== null,
    'primary window to open',
    timeoutMs,
  )
  if (!win) throw new Error('Timed out waiting for primary window to open')
  attachPageErrorListeners(win)
  await win.waitForLoadState('domcontentloaded')
  return win
}

export interface OpenBotsWindowHelperOptions {
  /** Which UI entry point or IPC channel to use to open the Bots window. */
  trigger?: 'auto' | 'tab-bar' | 'welcome' | 'ipc'
  /** Optional bot ID to open immediately inside the Bots window. */
  botId?: string
  /** Optional bot sub-view to open immediately inside the Bots window. */
  subView?: BotSubView
  /** Optional content size to apply to the Bots window once opened. */
  size?: { width: number; height: number }
}

/**
 * Deterministically open (or focus) the singleton dedicated Bots window under
 * `OPENGIT_HIDDEN_WINDOW=1` and return its Playwright `Page`.
 */
export async function openBotsWindow(
  launched: LaunchedApp,
  options: OpenBotsWindowHelperOptions = {},
): Promise<Page> {
  const trigger = options.trigger ?? 'auto'
  const existing = findBotsWindow(launched)
  const needsInvoke = Boolean(options.botId || options.subView || trigger === 'ipc')

  if (needsInvoke) {
    const caller = findPrimaryWindow(launched) ?? existing ?? launched.page
    const res = (await caller.evaluate(
      (arg) => window.opengit.invoke('app.openBotsWindow', [arg]),
      options.botId || options.subView
        ? { ...(options.botId ? { botId: options.botId } : {}), ...(options.subView ? { subView: options.subView } : {}) }
        : undefined,
    )) as { ok: boolean; error?: { message: string } }
    if (!res.ok) throw new Error(res.error?.message ?? 'Failed to open Bots window via IPC')
  } else if (trigger === 'welcome') {
    await launched.page.getByTestId('welcome-bots').click()
  } else if (trigger === 'tab-bar') {
    await launched.page.getByTestId('tab-bots').click()
  } else if (!existing) {
    const primary = findPrimaryWindow(launched)
    if (primary && (await primary.getByTestId('tab-bots').isVisible().catch(() => false))) {
      await primary.getByTestId('tab-bots').click()
    } else if (primary && (await primary.getByTestId('welcome-bots').isVisible().catch(() => false))) {
      await primary.getByTestId('welcome-bots').click()
    } else {
      const caller = primary ?? launched.page
      await caller.evaluate(() => window.opengit.invoke('app.openBotsWindow', []))
    }
  }

  const botsPage = await waitFor(
    () => findBotsWindow(launched),
    (candidate) => candidate !== null,
    'dedicated Bots window to open',
    15_000,
  )
  if (!botsPage) throw new Error('Timed out waiting for dedicated Bots window to open')
  attachPageErrorListeners(botsPage)
  await botsPage.waitForLoadState('domcontentloaded')
  await botsPage.getByTestId('bots-pane').waitFor({ state: 'visible', timeout: 15_000 })

  if (options.size) {
    const bw = await launched.electron.browserWindow(botsPage)
    await bw.evaluate((win, sz) => win.setContentSize(sz.width, sz.height), options.size)
  }

  return botsPage
}

/** Invoke the main-process OS notification click handler for tests running with `OPENGIT_NOTIFICATIONS_LOG`. */
export async function clickSystemNotification(
  launched: LaunchedApp,
  id: string,
  source?: NotificationSource,
): Promise<void> {
  await launched.electron.evaluate(
    async (_electron, arg: { id: string; source?: NotificationSource }) => {
      const fn = (globalThis as Record<string, unknown>).__opengitClickNotification as
        | ((id: string, source?: NotificationSource) => Promise<void>)
        | undefined
      if (!fn) throw new Error('__opengitClickNotification test hook is not registered')
      await fn(arg.id, arg.source)
    },
    { id, source },
  )
}

/** The two forms of AI endpoint the app speaks: the OpenAI-compatible one, and Anthropic's Messages API. */
export type AiForm = 'openai' | 'anthropic'

/** What a stand-in for an AI endpoint was asked. */
export interface AiAsked {
  system: string
  prompt: string
  model: string | undefined
}

/** The key the tests configure, where a form takes one. */
export const AI_KEY = 'a-key'

/** Extract plain text from a string or Anthropic/OpenAI content block array. */
function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type?: string; text?: string } => Boolean(part && typeof part === 'object'))
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text!)
      .join('\n')
  }
  return ''
}

/** Format an Anthropic Messages SSE stream (with a thinking block first, then a text block). */
function anthropicSse(model: string, text: string): string {
  const event = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
  return [
    event('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_stand-in',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }),
    event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Not the answer.' } }),
    event('content_block_stop', { type: 'content_block_stop', index: 0 }),
    event('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } }),
    event('content_block_stop', { type: 'content_block_stop', index: 1 }),
    event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }),
    event('message_stop', { type: 'message_stop' }),
  ].join('')
}

/**
 * A stand-in for an AI endpoint, on the machine, in either form the app
 * speaks. It answers each request as `answers` says for its prompt, and
 * records what it was asked. In Anthropic's form it is strict: a request is
 * answered only if it is a Message as the reference has one, and anything
 * else, as a request in the other form, is refused and recorded. What is
 * checked is opengit's side of the exchange, not any model.
 */
export async function standInAi(
  answers: (prompt: string) => string | Promise<string>,
  form: AiForm = 'openai',
): Promise<{ url: string; asked: AiAsked[]; close: () => Promise<void>; violations: () => string[] }> {
  const asked: AiAsked[] = []
  const violations: string[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      void (async () => {
        const reply = (status: number, data: unknown): void => {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(data))
        }
      // The model-listing endpoint both forms share, so Preferences can fetch the model ids.
      if (request.method === 'GET' && request.url?.endsWith('/models')) {
        return reply(200, { object: 'list', data: [{ id: 'stand-in', object: 'model' }, { id: 'listed-model', object: 'model' }] })
      }
      const parsed = JSON.parse(body) as {
        model?: string
        max_tokens?: number
        system?: unknown
        messages?: { role?: string; content?: unknown }[]
        stream?: boolean
      }
      if (form === 'anthropic') {
        const key = request.headers['x-api-key']
        const bearer = /^Bearer (\S+)$/.exec(String(request.headers.authorization ?? ''))?.[1]
        const fail = (why: string): void => {
          violations.push(why)
          reply(400, { type: 'error', error: { type: 'invalid_request_error', message: why } })
        }
        if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages')) return fail(`Not a Message: ${request.method} ${request.url}`)
        if (typeof request.headers['anthropic-version'] !== 'string' || !request.headers['anthropic-version']) return fail('No anthropic-version header')
        if (key !== AI_KEY && bearer !== AI_KEY) return fail('The key is in neither x-api-key nor Authorization: Bearer')
        if (typeof parsed.model !== 'string') return fail('No model')
        if (typeof parsed.max_tokens !== 'number' || !Number.isInteger(parsed.max_tokens) || parsed.max_tokens <= 0) return fail('No max_tokens')
        const system = textFromContent(parsed.system)
        if (!system) return fail('system is missing')
        const message = parsed.messages?.[0]
        const prompt = textFromContent(message?.content)
        if (parsed.messages?.length !== 1 || message?.role !== 'user' || !prompt) return fail('Not one user message')
        if (parsed.messages.some((item) => item.role === 'system')) return fail('The system prompt is among the messages, as in the other form')
        asked.push({ system, prompt, model: parsed.model })
        const answer = await answers(prompt)
        if (parsed.stream) {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(anthropicSse(parsed.model, answer))
          return
        }
        return reply(200, {
          id: 'msg_stand-in',
          type: 'message',
          role: 'assistant',
          model: parsed.model,
          content: [
            { type: 'thinking', thinking: 'Not the answer.', signature: '' },
            { type: 'text', text: answer, citations: null },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        })
      }
      const system = textFromContent(parsed.messages?.find((message) => message.role === 'system' || message.role === 'developer')?.content)
      const prompt = textFromContent(parsed.messages?.find((message) => message.role === 'user')?.content)
      asked.push({ system, prompt, model: parsed.model })
      const answer = await answers(prompt)
      if (parsed.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          stream([
            { choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ]),
        )
        return
      }
      reply(200, { id: 'stand-in', choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  // The address the app adds each form's own path to: `/chat/completions` after a `/v1`, `/v1/messages` after the origin.
  const url = form === 'anthropic' ? `http://127.0.0.1:${port}` : `http://127.0.0.1:${port}/v1`
  return { url, asked, violations: () => violations, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

/** Tell the app of an AI endpoint, as Preferences › AI would: protocol, base URL, model, key and capabilities. */
export async function configureAi(
  page: LaunchedApp['page'],
  url: string,
  model = 'stand-in',
  form: AiForm = 'openai',
  apiKey = '',
  options: {
    providerId?: string
    images?: boolean
    reasoning?: boolean
    reasoningEffort?: AiReasoningEffort
    chatReasoningEffort?: AiChatReasoningEffortSetting
  } = {},
): Promise<void> {
  const providerId = options.providerId ?? 'standin'
  const images = options.images ?? true
  const reasoning = options.reasoning
  const reasoningEffort = options.reasoningEffort
  const chatReasoningEffort = options.chatReasoningEffort
  const saved = await page.evaluate(
    (cfg: {
      providerId: string
      url: string
      model: string
      form: AiForm
      apiKey: string
      images: boolean
      reasoning?: boolean
      reasoningEffort?: AiReasoningEffort
      chatReasoningEffort?: AiChatReasoningEffortSetting
    }) =>
      window.opengit.invoke('app.updateSettings', [
        {
          ai: {
            providers: [
              {
                id: cfg.providerId,
                name: 'Stand-in',
                kind: 'custom',
                enabled: true,
                api: cfg.form === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
                baseUrl: cfg.url,
                apiKey: cfg.apiKey,
                models: [{ id: cfg.model, name: cfg.model, images: cfg.images, ...(cfg.reasoning !== undefined ? { reasoning: cfg.reasoning } : {}) }],
              },
            ],
            defaultModel: { provider: cfg.providerId, id: cfg.model },
            chatModel: null,
            ...(cfg.reasoningEffort !== undefined ? { reasoningEffort: cfg.reasoningEffort } : {}),
            ...(cfg.chatReasoningEffort !== undefined ? { chatReasoningEffort: cfg.chatReasoningEffort } : {}),
          },
        },
      ]) as Promise<unknown>,
    { providerId, url, model, form, apiKey, images, reasoning, reasoningEffort, chatReasoningEffort },
  )
  if (!saved || typeof saved !== 'object' || (saved as { ok?: boolean }).ok !== true) throw new Error(`The AI settings were not saved: ${JSON.stringify(saved)}`)
}

/**
 * Open the right panel on the working tree's changes, as a click on the graph's WIP row does. The
 * panel is closed until a row is clicked. The WIP row is there only once git reports
 * a change, so this waits for it; an open panel is left as it is.
 */
export async function openChanges(page: Page): Promise<void> {
  const panel = page.getByTestId('commit-panel')
  if (await panel.isVisible()) return
  await page.getByTestId('graph-wip').click()
  await panel.waitFor()
}

/**
 * Open the left panel where it is folded to a strip of icons, as it is while a file or a diff is
 * open over the graph. An open panel is left as it is.
 */
export async function expandLeftPanel(page: Page): Promise<void> {
  const expand = page.getByTestId('expand-left')
  if (await expand.isVisible()) await expand.click()
  await page.locator('.og-side--left').waitFor()
}

/** Expand a left-sidebar section (matched by `data-section-id` or `data-section`) if it is currently collapsed. */
export async function ensureSectionOpen(page: Page, section: string): Promise<void> {
  const toggle = page
    .locator(`[data-section-id="${section}"] > header .og-side__toggle, [data-section="${section}"] > header .og-side__toggle`)
    .first()
  await toggle.waitFor()
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click()
    await page
      .locator(
        `[data-section-id="${section}"] > header .og-side__toggle[aria-expanded="true"], [data-section="${section}"] > header .og-side__toggle[aria-expanded="true"]`,
      )
      .first()
      .waitFor()
  }
}

/** One SSE chunk for a streamed chat completion. */
function chunkLine(chunk: unknown): string {
  return `data: ${JSON.stringify({ id: 'stand-in', object: 'chat.completion.chunk', created: 0, model: 'stand-in', ...(chunk as object) })}\n\n`
}

/** What a streamed chat completion sends, one chunk an event, then the end. */
function stream(chunks: unknown[]): string {
  return [...chunks.map(chunkLine), 'data: [DONE]\n\n'].join('')
}

export interface StandInAgentModelOptions {
  /** Emit a reasoning block on the first turn, pausing while `hold` is pending so tests can inspect active thinking. */
  thinking?: { text: string; hold?: Promise<void> }
  /** Command the model asks bash to run (defaults to `echo agent-was-here`). */
  command?: string
  /** Pause before sending the post-tool reply so tests can inspect the between-turn waiting indicator. */
  replyHold?: Promise<void>
  /** Stream custom assistant text chunks directly instead of calling a tool. */
  streamText?: (emit: (delta: string) => void, request: { index: number; messages: { role: string; content?: unknown }[] }) => Promise<void>
}

/**
 * A model behind an OpenAI-compatible endpoint that streams tool calls and text.
 * Asked first, it runs a command; told the command's output, it says what it was.
 */
export async function standInAgentModel(options: StandInAgentModelOptions = {}): Promise<{ url: string; requests: unknown[]; close: () => Promise<void> }> {
  const requests: unknown[] = []
  const command = options.command ?? 'echo agent-was-here'
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      const parsed = JSON.parse(body || '{}') as {
        messages?: { role: string; content?: unknown }[]
        tools?: Array<{ function?: { name?: string }; name?: string }>
      }
      const systemContent = parsed.messages?.[0]?.role === 'system' && typeof parsed.messages[0].content === 'string' ? parsed.messages[0].content : ''
      if (systemContent.includes('You name coding agent sessions')) {
        const userText = typeof parsed.messages?.[1]?.content === 'string' ? parsed.messages[1].content : ''
        const promptPart = userText.split('Prompt:\n')[1]?.split('\n\n')[0]?.trim() ?? ''
        const words = promptPart
          .replace(/[^a-zA-Z0-9\s]/g, ' ')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 3)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        const sessionName = words.length > 0 ? words.join(' ') : 'Agent Task'
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          stream([
            { choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify({ sessionName }) }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          ]),
        )
        return
      }
      requests.push(parsed)
      const requestIndex = requests.length - 1
      const toolResult = parsed.messages?.find((message) => message.role === 'tool')
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      void (async () => {
        if (options.streamText) {
          let sentRole = false
          await options.streamText(
            (delta) => {
              response.write(chunkLine({ choices: [{ index: 0, delta: sentRole ? { content: delta } : { role: 'assistant', content: delta }, finish_reason: null }] }))
              sentRole = true
            },
            { index: requestIndex, messages: parsed.messages ?? [] },
          )
          response.end(stream([{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]))
          return
        }
        if (!toolResult) {
          if (options.thinking) {
            response.write(chunkLine({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: options.thinking.text }, finish_reason: null }] }))
            if (options.thinking.hold) await options.thinking.hold
          }
          const advertisedTools = (parsed.tools ?? []).map((t) => t.function?.name ?? t.name).filter((n): n is string => typeof n === 'string')
          const shellToolName = advertisedTools.includes('powershell') ? 'powershell' : 'bash'
          response.end(
            stream([
              { choices: [{ index: 0, delta: { role: 'assistant', content: 'Let me look.' }, finish_reason: null }] },
              {
                choices: [
                  {
                    index: 0,
                    delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: shellToolName, arguments: JSON.stringify({ command }) } }] },
                    finish_reason: null,
                  },
                ],
              },
              { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
            ]),
          )
        } else {
          if (options.replyHold) await options.replyHold
          const said = JSON.stringify(toolResult.content)
          response.end(
            stream([
              { choices: [{ index: 0, delta: { role: 'assistant', content: said.includes('agent-was-here') ? 'The command printed **agent-was-here**.' : 'Nothing came back.' }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            ]),
          )
        }
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}
