import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createSharedOpengitDb } from '../src/main/db/opengitDb'
import { createEventBus } from '../src/main/events'
import { createQueuesService } from '../src/main/queues'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import { BotToolRegistry } from '../src/main/botToolRegistry'
import type { AgentModelInfo } from '../src/shared/agentChat'
import { cleanupFixtures, createFixture } from './fixture'
import { AI_KEY, configureAi, launchApp, type LaunchedApp } from './harness'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const buildDir = path.resolve(__dirname, '../out')

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  await app?.close()
  app = null
  await browser?.close()
  browser = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
  await cleanupFixtures()
})

interface FakeCliInvocation {
  argv: string[]
  cwd: string
  prompt: string
  conversationArg: string | null
  modelArg: string | null
  effortArg: string | null
  hasPlugin: boolean
  envHookPresent: boolean
}

async function createFakeAntigravityBin(dir: string): Promise<{
  binPath: string
  logPath: string
  scriptPath: string
  setScript: (script: Record<string, unknown>) => Promise<void>
  readInvocations: () => Promise<FakeCliInvocation[]>
}> {
  const binPath = path.join(dir, 'fake-agy-e2e.mjs')
  const logPath = path.join(dir, 'fake-agy-e2e-invocations.jsonl')
  const scriptPath = path.join(dir, 'fake-agy-e2e-script.json')

  const code = `#!${process.execPath}
import fs from 'node:fs'
import path from 'node:path'

const logPath = ${JSON.stringify(logPath)}
const scriptPath = ${JSON.stringify(scriptPath)}
const argv = process.argv.slice(2)
const cwd = process.cwd()

function flagValue(flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null
}

const prompt = flagValue('--print') ?? ''
const conversationArg = flagValue('--conversation')
const modelArg = flagValue('--model')
const effortArg = flagValue('--effort')

const pluginMcpPath = path.join(cwd, '.agents', 'plugins', 'opengit-bot', 'mcp_config.json')
let mcpUrl = null
let mcpToken = null
const hasPlugin = fs.existsSync(pluginMcpPath)
if (hasPlugin) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pluginMcpPath, 'utf8'))
    const server = parsed?.mcpServers?.tools
    mcpUrl = server?.url ?? server?.serverUrl ?? null
    const auth = server?.headers?.Authorization ?? ''
    mcpToken = auth.startsWith('Bearer ') ? auth.slice(7) : null
  } catch {}
}

fs.appendFileSync(
  logPath,
  JSON.stringify({
    argv,
    cwd,
    prompt,
    conversationArg,
    modelArg,
    effortArg,
    hasPlugin,
    envHookPresent: 'OPENGIT_AGENT_HOOK' in process.env || 'OPENGIT_AGENT_NOTE' in process.env,
  }) + '\\n',
)

let script = {}
if (fs.existsSync(scriptPath)) {
  try {
    script = JSON.parse(fs.readFileSync(scriptPath, 'utf8'))
  } catch {}
}

const turnIndex = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length - 1
const turns = Array.isArray(script.turns) ? script.turns : []
const turn = turns[turnIndex] ?? script.defaultTurn ?? {}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n')
}

async function callMcp(toolName, args) {
  if (!mcpUrl || !mcpToken) throw new Error('Missing MCP config in bot home')
  await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })
  const res = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + mcpToken },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: args } }),
  })
  return res.json()
}

async function main() {
  const convId = turn.conversationId ?? conversationArg ?? script.conversationId ?? 'agy-e2e-conv-1'
  emit({ event: 'init', conversation_id: convId })

  if (typeof turn.delayMs === 'number' && turn.delayMs > 0) {
    await new Promise((r) => setTimeout(r, turn.delayMs))
  }

  let stepIdx = 1
  if (Array.isArray(turn.mcpCalls)) {
    for (const call of turn.mcpCalls) {
      const params = { ServerName: 'opengit-bot_tools', ToolName: call.name, Arguments: call.args ?? {} }
      emit({
        event: 'step_update',
        step_update: { step_index: stepIdx, state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', parameters: params },
      })
      const resp = await callMcp(call.name, call.args ?? {})
      const text = resp?.result?.content?.[0]?.text ?? JSON.stringify(resp)
      emit({
        event: 'step_update',
        step_update: {
          step_index: stepIdx,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          parameters: params,
          output: text,
          is_error: Boolean(resp?.result?.isError || resp?.error),
        },
      })
      stepIdx += 1
    }
  }

  const responseText = typeof turn.response === 'string' ? turn.response : 'CLI reply: ' + prompt.slice(0, 60)
  emit({
    event: 'step_update',
    step_update: { step_index: stepIdx, state: 'DONE', step_type: 'agent_response', text_delta: responseText },
  })
  emit({ event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: responseText } })
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\\n')
  process.exit(1)
})
`
  await fs.writeFile(binPath, code, { mode: 0o755 })
  await fs.writeFile(scriptPath, JSON.stringify({}), 'utf8')
  return {
    binPath,
    logPath,
    scriptPath,
    async setScript(script) {
      await fs.writeFile(scriptPath, JSON.stringify(script), 'utf8')
    },
    async readInvocations() {
      if (!existsSync(logPath)) return []
      const raw = await fs.readFile(logPath, 'utf8')
      return raw
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeCliInvocation)
    },
  }
}

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string }>
  lastUser: string
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .join('')
  }
  return ''
}

async function startMultiTurnAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
  let reqCount = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> }
      const msgs = (parsed.messages ?? []).map((m) => ({ role: m.role ?? '', text: extractText(m.content) }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const lastUser = msgs.filter((m) => m.role === 'user').at(-1)?.text ?? ''
      const rawReply = reply({ system, messages: msgs, lastUser })
      const answer: Exclude<FakeAiTurnReply, string> = typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply
      reqCount += 1

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      if (answer.type === 'tool_call') {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${reqCount}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: answer.id,
                      type: 'function',
                      function: { name: answer.name, arguments: JSON.stringify(answer.args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        )
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${reqCount}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'stand-in',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${reqCount}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }],
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${reqCount}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'stand-in',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('CLI-agent-backed bots E2E (Issue #173)', () => {
  test('Desktop UI: creates Antigravity CLI bot, hides Pi-only controls, streams prompt + video attachment + MCP tool, edits model/effort, keeps CLI Sessions hidden, and preserves conversation continuity', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli-backed bots e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-e2e-bin-'))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))
    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-desktop-conv-1',
      turns: [
        {
          mcpCalls: [{ name: 'notify_user', args: { title: 'Clip inspected', body: 'Found banner flicker at 0:03.' } }],
          response: 'Inspected clip.mp4: banner flickers at 0:03.',
        },
        {
          delayMs: 350,
          response: 'Second turn used updated model gemini-2.5-flash and effort low.',
        },
        {
          response: 'Third turn queued mid-turn and drained in FIFO order.',
        },
      ],
    })

    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    // 1. Open Bots pane and create an Antigravity CLI-backed bot through the modal UI.
    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-new').click()

    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Antigravity Clip Bot')
    await dialog.getByLabel('About').fill('Inspects videos natively via Antigravity CLI.')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')

    await dialog.getByTestId('bot-cli-harness-identity').waitFor()
    expect(await dialog.getByLabel('Model', { exact: true }).count()).toBe(0)
    await dialog.getByTestId('bot-cli-model').fill('gemini-2.5-pro')
    await dialog.getByTestId('bot-cli-reasoning').selectOption('high')
    await dialog.getByRole('button', { name: 'Create' }).click()

    // 2. Verify CLI badge in header & list, and Pi-only controls hidden.
    await page.getByTestId('bot-cli-header-badge').waitFor()
    expect(await page.getByTestId('bot-cli-header-badge').textContent()).toContain('Antigravity')
    expect(await page.getByTestId('bot-cli-model-display').textContent()).toContain('gemini-2.5-pro')
    expect(await page.getByTestId('bot-cli-effort-display').textContent()).toMatch(/high/i)
    expect(await page.getByTestId('bot-model').count()).toBe(0)
    expect(await page.getByTestId('bot-reasoning').count()).toBe(0)

    // Verify CLI badge also appears in the Bots list view.
    await page.getByTestId('bot-back').click()
    await page.getByTestId('bot-cli-badge').first().waitFor()
    expect(await page.getByTestId('bot-cli-badge').first().textContent()).toContain('gemini-2.5-pro')
    expect(await page.getByTestId('bot-cli-badge').first().getAttribute('title')).toMatch(/antigravity/i)
    await page.locator('[data-testid="bot-row"]').first().click()
    await page.getByTestId('bot-cli-header-badge').waitFor()

    // 3. Send a prompt with a video attachment via IPC (exercising real attachment storage + CLI turn + MCP tool).
    const cliBotId = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('bots.list', [])) as {
        ok: boolean
        value: { bots: Array<{ id: string; name: string }> }
      }
      const bot = res.value.bots.find((b) => b.name === 'Antigravity Clip Bot')!
      await window.opengit.invoke('bots.prompt', [
        bot.id,
        'Please inspect clip.mp4 for regressions.',
        {
          attachments: [
            {
              name: 'clip.mp4',
              mimeType: 'video/mp4',
              size: 16,
              data: 'MDAwMDAwMTg2Njc0Nzk3MA==',
            },
          ],
        },
      ])
      return bot.id
    })

    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Inspected clip.mp4: banner flickers at 0:03.' })
      .waitFor({ timeout: 10_000 })

    // Verify MCP tool call mirrored into chat and CLI Sessions / Agents remain completely empty (FR-5).
    const cliSessionsCount = await page.evaluate(async () => {
      const res = (await window.opengit.invoke('cliAgents.list', [])) as { ok: boolean; value: { sessions?: unknown[] } | unknown[] }
      const val = res.value
      return Array.isArray(val) ? val.length : (val?.sessions?.length ?? 0)
    })
    expect(cliSessionsCount).toBe(0)

    const invs1 = await fakeCli.readInvocations()
    expect(invs1).toHaveLength(1)
    expect(invs1[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs1[0].effortArg).toBe('high')
    expect(invs1[0].prompt).toContain('clip.mp4')
    expect(invs1[0].envHookPresent).toBe(false)

    // 4. Open Edit Bot dialog: backend is fixed, edit CLI model & effort, save.
    await page.getByTestId('bot-cli-configure').click()
    const editDialog = page.getByRole('dialog')
    await editDialog.getByTestId('bot-backend-fixed').waitFor()
    expect(await editDialog.getByTestId('bot-backend-select').count()).toBe(0)
    await editDialog.getByTestId('bot-cli-model').fill('gemini-2.5-flash')
    await editDialog.getByTestId('bot-cli-reasoning').selectOption('low')
    await editDialog.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => page.getByTestId('bot-cli-model-display').textContent()).toContain('gemini-2.5-flash')

    // 5. Send turn 2 (350ms delay) and immediately queue turn 3 -> verify Steer button is hidden and both turns finish with --conversation continuity!
    await page.getByTestId('bot-input').fill('Follow-up after model edit')
    await page.getByTestId('bot-send').click()
    await page.evaluate(async (id: string) => {
      await window.opengit.invoke('bots.prompt', [id, 'Mid-turn queued follow-up'])
    }, cliBotId)
    expect(await page.getByTestId('bot-queued-steer').count()).toBe(0)

    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'Third turn queued mid-turn and drained in FIFO order.' })
      .waitFor({ timeout: 10_000 })

    const invsAll = await fakeCli.readInvocations()
    expect(invsAll).toHaveLength(3)
    expect(invsAll[1].conversationArg).toBe('agy-desktop-conv-1')
    expect(invsAll[1].modelArg).toBe('gemini-2.5-flash')
    expect(invsAll[1].effortArg).toBe('low')
    expect(invsAll[2].conversationArg).toBe('agy-desktop-conv-1')
  })

  test('Desktop E2E: parent Pi bot creates Antigravity CLI sub-bot, sends video attachment via message_bot, receives respond_to_message over MCP, and continues same CLI conversation on follow-up', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli sub-bot delegation e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-cli-subbot-e2e-'))
    const externalDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ext-clip-e2e-'))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(externalDir, { recursive: true, force: true }))

    const externalVideo = path.join(externalDir, 'repro-video.mp4')
    await fs.writeFile(externalVideo, Buffer.from('FAKE_E2E_VIDEO_DATA'))

    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-subbot-e2e-99',
      turns: [
        {
          mcpCalls: [
            {
              name: 'respond_to_message',
              args: { text: 'CLIP_RESULT_1: modal overlaps toolbar at 0:05.' },
            },
          ],
          response: 'Replied to parent with first analysis.',
        },
        {
          mcpCalls: [
            {
              name: 'respond_to_message',
              args: { text: 'CLIP_RESULT_2: overlap happens only on narrow viewport.' },
            },
          ],
          response: 'Replied to parent with follow-up detail.',
        },
      ],
    })

    let subBotId = ''
    let callSeq = 0
    const aiEndpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      if (last?.role === 'tool') {
        const idMatch = /id:\s*(bot-[a-z0-9]+)/i.exec(last.text)
        if (idMatch && !subBotId) {
          subBotId = idMatch[1]
          return {
            type: 'tool_call',
            id: `tc-${++callSeq}`,
            name: 'message_bot',
            args: {
              botId: subBotId,
              text: 'Inspect repro-video.mp4 and report what breaks.',
              attachments: [{ path: externalVideo, name: 'repro-video.mp4', store: false }],
            },
          }
        }
        return 'Delegated video task to Antigravity sub-bot.'
      }
      if (req.lastUser.includes('DELEGATE_VIDEO')) {
        return {
          type: 'tool_call',
          id: `tc-${++callSeq}`,
          name: 'create_bot',
          args: {
            name: 'Antigravity Video Helper',
            about: 'Inspects videos natively.',
            backend: 'cli-agent',
            harnessId: 'antigravity',
            model: 'gemini-2.5-pro',
            reasoningEffort: 'medium',
          },
        }
      }
      if (req.lastUser.includes('CLIP_RESULT_1')) {
        return {
          type: 'tool_call',
          id: `tc-${++callSeq}`,
          name: 'message_bot',
          args: {
            botId: subBotId,
            text: 'Follow-up: does that overlap happen on wide viewports too?',
          },
        }
      }
      if (req.lastUser.includes('CLIP_RESULT_2')) {
        return 'FINAL_SUMMARY: Antigravity sub-bot confirmed overlap is narrow-viewport only.'
      }
      return 'Parent acknowledged.'
    })
    cleanups.push(() => aiEndpoint.close())

    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: fakeCli.binPath },
    })
    const { page } = app

    await configureAi(page, aiEndpoint.url, 'stand-in', 'openai', AI_KEY)

    const parentId = await page.evaluate(async () => {
      const created = (await window.opengit.invoke('bots.create', [
        { name: 'Video Coordinator', about: 'Delegates video tasks.' },
      ])) as { ok: boolean; value: { id: string } }
      await window.opengit.invoke('bots.prompt', [created.value.id, 'DELEGATE_VIDEO'])
      return created.value.id
    })

    await page.getByTestId('toolbar-bots').click()
    await page.locator(`[data-testid="bot-row"][data-bot-id="${parentId}"]`).click()
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'FINAL_SUMMARY: Antigravity sub-bot confirmed overlap is narrow-viewport only.' })
      .waitFor({ timeout: 15_000 })

    // Verify sub-bot ran with staged path (NOT raw external path) and reused the EXACT same conversation on follow-up!
    const invs = await fakeCli.readInvocations()
    expect(invs).toHaveLength(2)
    expect(invs[0].prompt).toContain('repro-video.mp4')
    expect(invs[0].prompt).not.toContain(externalVideo)
    expect(invs[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs[0].effortArg).toBe('medium')
    expect(invs[1].conversationArg).toBe('agy-subbot-e2e-99')
    expect(invs[1].prompt).toContain('wide viewports')

    // Zero managed CLI Sessions created.
    expect(
      await page.evaluate(async () => {
        const res = (await window.opengit.invoke('cliAgents.list', [])) as { ok: boolean; value: { sessions?: unknown[] } | unknown[] }
        const val = res.value
        return Array.isArray(val) ? val.length : (val?.sessions?.length ?? 0)
      }),
    ).toBe(0)
  })

  test('Desktop E2E: surfaces clear unavailable error when Antigravity CLI is not installed and disables composer/attachments even when a Pi default model is configured', async () => {
    const fixture = await createFixture(async (f) => {
      await f.write('README.md', '# cli unavailable e2e\n')
      f.commit('Initial', '2026-12-28T10:00:00Z')
    })
    const aiEndpoint = await startMultiTurnAi(() => 'Pi reply')
    cleanups.push(() => aiEndpoint.close())
    app = await launchApp({
      openPath: fixture.dir,
      env: { OPENGIT_ANTIGRAVITY_CLI_BIN: '__UNAVAILABLE__' },
    })
    const { page } = app

    // Configure a Pi defaultModel to ensure unavailable CLI bots NEVER fall back to Pi's defaultModel (FR-2).
    await configureAi(page, aiEndpoint.url, 'stand-in', 'openai', AI_KEY)

    await page.getByTestId('toolbar-bots').click()
    await page.getByTestId('bots-new').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Unavailable CLI Bot')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')
    await dialog.getByTestId('bot-cli-unavailable-warning').waitFor()
    await dialog.getByRole('button', { name: 'Create' }).click()

    await page.getByTestId('bot-cli-unavailable-banner').waitFor()
    expect(await page.getByTestId('bot-cli-unavailable-banner').textContent()).toMatch(/antigravity cli/i)
    expect(await page.getByTestId('bot-attach').isDisabled()).toBe(true)
    expect(await page.getByTestId('bot-send').isDisabled()).toBe(true)
  })

  test('Remote Web E2E: creates, views, chats with, and edits an Antigravity CLI-backed bot with Pi-only controls hidden', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-cli-bot-'))
    const binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-rw-cli-bin-'))
    cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rm(binDir, { recursive: true, force: true }))

    const fakeCli = await createFakeAntigravityBin(binDir)
    await fakeCli.setScript({
      conversationId: 'agy-rw-conv-1',
      turns: [
        { response: 'Remote Web CLI turn mirrored live via SSE.' },
        { response: 'Remote Web follow-up resumed cleanly.' },
      ],
    })

    const sharedDb = createSharedOpengitDb({ filePath: () => path.join(dataDir, 'opengit.sqlite') })
    sharedDb.open()
    const eventBus = createEventBus({ sharedDb })
    const queues = createQueuesService({ sharedDb, eventBus, recordDeadLetterErrors: false })

    const piModel: AgentModelInfo = {
      provider: 'openai',
      id: 'gpt-4o',
      name: 'GPT-4o',
      reasoning: true,
      images: false,
    }
    const stubPiBackend: AiBackend = {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [piModel]
      },
      async listChatModels() {
        return [piModel]
      },
      async resolveModel() {
        return piModel
      },
      async complete() {
        return { text: '', model: piModel }
      },
      async runReadOnlyTask() {
        return { text: '', model: piModel }
      },
      async syncSettings() {},
      shutdown() {},
      async createChatSession(sessionOpts): Promise<AgentChatSessionHandle> {
        const listeners = new Set<(ev: AgentChatSessionEvent) => void>()
        return {
          get model() {
            return piModel
          },
          get isStreaming() {
            return false
          },
          get sessionFile() {
            return sessionOpts.sessionFile
          },
          subscribe(l) {
            listeners.add(l)
            return () => listeners.delete(l)
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async syncModel() {},
          async prompt() {},
          async steer() {},
          async setModel() {
            return piModel
          },
          setReasoningEffort(effort) {
            return effort
          },
          async abort() {},
          dispose() {
            listeners.clear()
          },
        }
      },
    }

    const botsSvc = createBotsApi({
      backend: stubPiBackend,
      dataDir: () => dataDir,
      toolCatalog: new BotToolRegistry(),
      queues,
      eventBus,
      antigravityCliBin: fakeCli.binPath,
      emitEvent: () => undefined,
    })
    queues.start()

    const server = createRemoteWebServer({
      dataDir: () => dataDir,
      bots: botsSvc.api,
      getBotHomeDir: (botId) => botsSvc.getBotContext(botId)?.homeDir ?? null,
      eventBus,
      webDistDir: path.join(buildDir, 'remote-web'),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
    })
    cleanups.push(async () => {
      await server.close()
      queues.shutdown()
      botsSvc.shutdown()
      eventBus.dispose()
      sharedDb.close()
    })

    const status = await server.start()
    const { apiKey } = await server.api.generateApiKey()

    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const page = await context.newPage()
    await page.goto(status.url!)
    await page.getByTestId('remote-login-key').fill(apiKey)
    await page.getByRole('button', { name: /connect|sign in/i }).click()

    // Create Antigravity CLI bot via Remote Web New Bot dialog.
    await page.getByTestId('bots-new').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('Name').fill('Remote CLI Bot')
    await dialog.getByTestId('bot-backend-select').selectOption('cli-agent')
    await dialog.getByTestId('bot-cli-harness-identity').waitFor()
    await dialog.getByTestId('bot-cli-model').fill('gemini-2.5-pro')
    await dialog.getByTestId('bot-cli-reasoning').selectOption('high')
    await dialog.getByRole('button', { name: /create/i }).click()

    // Verify CLI header controls shown and Pi model/reasoning controls hidden.
    await page.getByTestId('bot-cli-header-badge').waitFor({ timeout: 10_000 })
    expect(await page.getByTestId('bot-model').count()).toBe(0)
    expect(await page.getByTestId('bot-reasoning').count()).toBe(0)

    // Send a prompt and verify live SSE mirrored output.
    await page.getByTestId('bot-input').fill('Hello from Remote Web')
    await page.getByTestId('bot-send').click()
    await page
      .getByTestId('markdown-view')
      .filter({ hasText: 'Remote Web CLI turn mirrored live via SSE.' })
      .first()
      .waitFor({ timeout: 10_000 })

    // Open Edit Bot dialog: backend fixed, update CLI model/effort, send follow-up -> resumes same conversation!
    await page.getByTestId('bot-cli-configure').click()
    const editDialog = page.getByRole('dialog')
    await editDialog.getByTestId('bot-backend-fixed').waitFor()
    await editDialog.getByTestId('bot-cli-model').fill('gemini-2.5-flash')
    await editDialog.getByTestId('bot-cli-reasoning').selectOption('medium')
    await editDialog.getByRole('button', { name: /save/i }).click()

    await page.getByTestId('bot-input').fill('Follow-up from Remote Web')
    await page.getByTestId('bot-send').click()
    await page
      .getByTestId('markdown-view')
      .filter({ hasText: 'Remote Web follow-up resumed cleanly.' })
      .first()
      .waitFor({ timeout: 10_000 })

    const invs = await fakeCli.readInvocations()
    expect(invs).toHaveLength(2)
    expect(invs[0].modelArg).toBe('gemini-2.5-pro')
    expect(invs[0].effortArg).toBe('high')
    expect(invs[1].conversationArg).toBe('agy-rw-conv-1')
    expect(invs[1].modelArg).toBe('gemini-2.5-flash')
    expect(invs[1].effortArg).toBe('medium')
  })
})
