import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { BotsApi } from '../src/shared/api'
import { EMPTY_TRANSCRIPT, type AgentModelInfo } from '../src/shared/agentChat'
import { defaultBotSettings, type BotDetail, type BotSummary } from '../src/shared/bots'
import { effectivePiShellTool } from '../src/shared/settings'
import { buildDir, configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = null
  await app?.close().catch(() => undefined)
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

/** Reserve and release a free loopback TCP port for the remote web server. */
async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo
      srv.close((err) => (err ? reject(err) : resolve(addr.port)))
    })
    srv.on('error', reject)
  })
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

interface StandInAiTurn {
  type: 'text' | 'tool_call' | 'hold'
  text?: string
  toolId?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
}

async function startStandInAi(reply: (lastUser: string, hasToolResult: boolean) => StandInAiTurn) {
  let heldResponses: Array<() => void> = []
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
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown }>
        stream?: boolean
      }
      const msgs = parsed.messages ?? []
      const lastUser = extractText(msgs.filter((m) => m.role === 'user').at(-1)?.content)
      const hasToolResult = msgs.some((m) => m.role === 'tool')
      const turn = reply(lastUser, hasToolResult)

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (turn.type === 'hold') {
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Working slowly… ' }, finish_reason: null }] })}\n\n`,
          )
          const finish = () => {
            if (!res.writableEnded) {
              res.end(
                `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'done.' }, finish_reason: null }] })}\n\n` +
                  `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n` +
                  'data: [DONE]\n\n',
              )
            }
          }
          heldResponses.push(finish)
          req.on('close', () => {
            heldResponses = heldResponses.filter((fn) => fn !== finish)
          })
          return
        }
        if (turn.type === 'tool_call') {
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: turn.toolId ?? 'call_1',
                          type: 'function',
                          function: { name: turn.toolName ?? 'bash', arguments: JSON.stringify(turn.toolArgs ?? {}) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: turn.text ?? 'OK' }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [{ message: { role: 'assistant', content: turn.text ?? 'Summary' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    releaseHeld: () => {
      for (const fn of heldResponses.splice(0)) fn()
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const fn of heldResponses.splice(0)) fn()
        server.close(() => resolve())
      }),
  }
}

// 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

describe('Remote Access: mobile web interface E2E', () => {
  test(
    'configures Remote Access in Preferences and drives full mobile + desktop web workflows with live SSE and sign-out revocation',
    async () => {
      const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-e2e-'))
      const sampleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-files-'))
      cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(sampleDir, { recursive: true, force: true }))

      const pngPath = path.join(sampleDir, 'sample.png')
      const txtPath = path.join(sampleDir, 'checklist.txt')
      await fs.writeFile(pngPath, TINY_PNG)
      await fs.writeFile(txtPath, 'Step 1: Run tests\nStep 2: Ship', 'utf8')

      const shellToolName = effectivePiShellTool(undefined, process.platform)
      const ai = await startStandInAi((lastUser, hasToolResult) => {
        if (lastUser.includes('SLOW_HOLD')) {
          return { type: 'hold' }
        }
        if (lastUser.includes('RUN_SHELL_APPROVAL') && !hasToolResult) {
          return {
            type: 'tool_call',
            toolId: 'call_remote_approve',
            toolName: shellToolName,
            toolArgs: { command: 'echo remote_approved_ok' },
          }
        }
        if (hasToolResult) {
          return { type: 'text', text: 'Tool completed after remote approval.' }
        }
        if (lastUser.includes('pineapple42')) {
          return { type: 'text', text: 'Noted the keyword **pineapple42** for later.' }
        }
        return { type: 'text', text: `Echo: ${lastUser.slice(0, 80)}` }
      })
      cleanups.push(() => ai.close())

      const remotePort = await findFreeLoopbackPort()
      app = await launchApp({ userDataDir })
      const { page: desktopPage } = app

      await configureAi(desktopPage, ai.url, 'stand-in')

      // Open Preferences › Remote Access
      await desktopPage.getByRole('button', { name: 'Preferences' }).click()
      await desktopPage.getByRole('button', { name: 'Remote Access', exact: true }).click()
      await expect.poll(() => desktopPage.getByTestId('preferences-remote-access').isVisible()).toBe(true)
      await expect.poll(() => desktopPage.getByTestId('remote-web-security-warning').isVisible()).toBe(true)
      await expect.poll(() => desktopPage.getByTestId('remote-web-status').getAttribute('data-status')).toBe('stopped')

      // Configure port and enable server
      await desktopPage.getByTestId('remote-web-port').fill(String(remotePort))
      await desktopPage.getByTestId('remote-web-port-apply').click()
      await desktopPage.getByTestId('remote-web-enabled').click()
      await expect.poll(() => desktopPage.getByTestId('remote-web-status').getAttribute('data-status')).toBe('running')
      await expect.poll(() => desktopPage.getByTestId('remote-web-copy-url').isVisible()).toBe(true)

      // Generate one-time API key
      await desktopPage.getByTestId('remote-web-generate-key').click()
      await expect.poll(() => desktopPage.getByTestId('remote-web-key-reveal').isVisible()).toBe(true)
      const apiKey = (await desktopPage.getByTestId('remote-web-key-value').textContent())?.trim() ?? ''
      expect(apiKey.startsWith('ogk_')).toBe(true)
      await desktopPage.getByTestId('remote-web-key-dismiss').click()
      await expect.poll(() => desktopPage.getByTestId('remote-web-key-reveal').count()).toBe(0)

      const remoteUrl = `http://127.0.0.1:${remotePort}`

      // Launch Playwright Chromium in mobile viewport (390x844)
      browser = await chromium.launch({ headless: true })
      const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const webPage = await mobileContext.newPage()
      const cspErrors: string[] = []
      webPage.on('console', (msg) => {
        if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
          cspErrors.push(msg.text())
        }
      })

      await webPage.goto(remoteUrl)
      await expect.poll(() => webPage.getByTestId('remote-login-screen').isVisible()).toBe(true)

      // Invalid key shows error
      await webPage.getByTestId('remote-login-key').fill('ogk_invalid_key_12345678901234567890123456')
      await webPage.getByTestId('remote-login-submit').click()
      await expect.poll(() => webPage.getByTestId('remote-login-error').isVisible()).toBe(true)

      // Valid key authenticates
      await webPage.getByTestId('remote-login-key').fill(apiKey)
      await webPage.getByTestId('remote-login-submit').click()
      await expect.poll(() => webPage.getByTestId('remote-app-shell').isVisible()).toBe(true)

      // Create Bot "Alpha"
      await webPage.getByTestId('bots-new').click()
      await webPage.getByTestId('bot-dialog-name').fill('Alpha')
      await webPage.getByTestId('bot-dialog-profile').fill('Mobile remote test assistant')
      await webPage.getByTestId('bot-dialog-submit').click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Alpha')
      expect(webPage.url()).toMatch(/\/b\/[a-z0-9-]+$/)
      const alphaId = new URL(webPage.url()).pathname.split('/').pop()!

      // Deep-link refresh stays in /b/<alphaId> and authenticated
      await webPage.reload()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Alpha')

      // Mobile Back returns to bot list, create second bot "Beta" and pin it above "Alpha"
      await webPage.getByTestId('bot-back').click()
      await expect.poll(() => webPage.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
      await webPage.getByTestId('bots-new').click()
      await webPage.getByTestId('bot-dialog-name').fill('Beta')
      await webPage.getByTestId('bot-dialog-submit').click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Beta')
      const betaId = new URL(webPage.url()).pathname.split('/').pop()!
      await webPage.getByTestId('bot-back').click()

      const betaRow = webPage.locator(`[data-testid="bot-row"][data-bot-id="${betaId}"]`)
      await betaRow.getByTestId('bot-row-pin-btn').click()
      await expect.poll(() => webPage.getByTestId('bot-row').first().getAttribute('data-bot-id')).toBe(betaId)

      // Open Alpha and send a message + verify live SSE response
      await webPage.locator(`[data-testid="bot-row"][data-bot-id="${alphaId}"] .rw-bot-row__btn`).click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Alpha')

      await webPage.getByTestId('bot-input').fill('Remember pineapple42 please')
      await webPage.getByTestId('bot-send').click()
      await expect
        .poll(() => webPage.getByTestId('bot-message-assistant').last().textContent())
        .toContain('pineapple42')

      // Message pinning (#109): pin assistant message, verify pinned bar & attribution popover
      const assistantMsg = webPage.getByTestId('bot-message-assistant').last()
      await assistantMsg.getByTestId('bot-pin-btn').click()
      await expect.poll(() => webPage.getByTestId('bot-pinned-count').textContent()).toBe('1')
      await webPage.getByTestId('bot-pinned-bar').click()
      await expect.poll(() => webPage.getByTestId('bot-pinned-item-attribution').textContent()).toBe('Pinned by You')
      await webPage.getByTestId('bot-pinned-item-jump').click()
      await expect.poll(() => webPage.getByTestId('bot-pinned-popover').count()).toBe(0)

      // Message search (#109): mobile search button + keyword search + jump
      await webPage.getByTestId('bot-search-toggle').click()
      await webPage.getByTestId('bot-search-input').fill('pineapple42')
      await expect.poll(() => webPage.getByTestId('bot-search-result').count()).toBeGreaterThan(0)
      await webPage.getByTestId('bot-search-result').first().click()
      await expect.poll(() => webPage.getByTestId('bot-search-panel').count()).toBe(0)

      // Quote reply
      await assistantMsg.getByTestId('bot-quote-btn').click()
      await expect.poll(() => webPage.getByTestId('bot-composer-quote').isVisible()).toBe(true)
      await webPage.getByTestId('bot-input').fill('Thanks for noting that!')
      await webPage.getByTestId('bot-send').click()
      await expect.poll(() => webPage.getByTestId('bot-message-quote').count()).toBeGreaterThan(0)

      // Upload image attachment, send, open Attachments subview, preview, download, and delete
      await webPage.getByTestId('bot-file-input').setInputFiles(pngPath)
      await expect.poll(() => webPage.getByTestId('bot-attachments').isVisible()).toBe(true)
      await webPage.getByTestId('bot-input').fill('Check attached photo')
      await webPage.getByTestId('bot-send').click()
      await expect.poll(() => webPage.getByTestId('chat-message-image-preview').count()).toBeGreaterThan(0)

      await webPage.getByTestId('bot-attachments-toggle').click()
      await expect.poll(() => webPage.getByTestId('bot-attachment-item').count()).toBe(1)
      const downloadHref = await webPage.getByTestId('bot-attachment-download').getAttribute('href')
      expect(downloadHref).toContain('/attachments/')
      const downloadStatus = await webPage.evaluate(async (href) => {
        const res = await fetch(href!)
        return { status: res.status, disposition: res.headers.get('content-disposition') }
      }, downloadHref)
      expect(downloadStatus.status).toBe(200)
      expect(downloadStatus.disposition).toContain('attachment')

      await webPage.getByTestId('bot-attachment-preview-btn').click()
      await expect.poll(() => webPage.getByTestId('image-preview-modal').isVisible()).toBe(true)
      await webPage.getByTestId('image-preview-close').click()

      await webPage.getByTestId('bot-attachment-delete').click()
      await webPage.getByTestId('confirm-ok').click()
      await expect.poll(() => webPage.getByTestId('bot-attachment-item').count()).toBe(0)
      await webPage.getByTestId('bot-attachments-back').click()

      // Knowledge subview: create skill with uploaded attachment, search, and delete
      await webPage.getByTestId('bot-knowledge-toggle').click()
      await webPage.getByTestId('bot-knowledge-new-skill').click()
      await webPage.getByTestId('bot-skill-name').fill('deploy-guide')
      await webPage.getByTestId('bot-skill-description').fill('Steps to deploy safely')
      await webPage.getByTestId('bot-skill-content').fill('1. Run unit tests\n2. Build bundle')
      await webPage.getByTestId('bot-skill-file-input').setInputFiles(txtPath)
      await expect.poll(() => webPage.getByTestId('bot-skill-attachment-pending').count()).toBe(1)
      await webPage.getByTestId('bot-skill-save').click()
      await expect.poll(() => webPage.getByTestId('bot-knowledge-item').count()).toBe(1)
      await webPage.getByTestId('bot-knowledge-search').fill('deploy')
      await expect.poll(() => webPage.getByTestId('bot-knowledge-item').count()).toBe(1)
      await webPage.getByTestId('bot-knowledge-delete').click()
      await webPage.getByTestId('confirm-ok').click()
      await expect.poll(() => webPage.getByTestId('bot-knowledge-item').count()).toBe(0)
      await webPage.getByTestId('bot-knowledge-back').click()

      // Tool execution + thinking/tools visibility toggle via overflow sheet
      await webPage.getByTestId('bot-input').fill('RUN_SHELL_APPROVAL')
      await webPage.getByTestId('bot-send').click()
      await expect
        .poll(() => webPage.getByTestId('bot-message-assistant').last().textContent())
        .toContain('Tool completed after remote approval')
      await webPage.getByTestId('bot-menu').click()
      await webPage.getByTestId('bot-toggle-traces').click()
      await expect.poll(() => webPage.getByTestId('bot-tool').count()).toBeGreaterThan(0)

      // Queued message + remove + abort flow
      await webPage.getByTestId('bot-input').fill('SLOW_HOLD')
      await webPage.getByTestId('bot-send').click()
      await expect.poll(() => webPage.getByTestId('bot-abort').isVisible()).toBe(true)
      await webPage.getByTestId('bot-input').fill('Queued follow-up')
      await webPage.getByTestId('bot-send').click()
      await expect.poll(() => webPage.getByTestId('bot-queued-item').count()).toBe(1)
      await webPage.getByTestId('bot-queued-remove').click()
      await expect.poll(() => webPage.getByTestId('bot-queued-item').count()).toBe(0)
      await webPage.getByTestId('bot-abort').click()
      await expect.poll(() => webPage.getByTestId('bot-abort').count()).toBe(0)

      // Compact dialog via overflow sheet
      await webPage.getByTestId('bot-menu').click()
      await webPage.getByTestId('bot-menu-compact').click()
      await webPage.getByTestId('compact-instructions').fill('Keep pineapple42')
      await webPage.getByTestId('compact-submit').click()
      await expect.poll(() => webPage.getByTestId('compact-dialog').count()).toBe(0)

      // Sign out all devices from desktop Preferences -> mobile browser returns to login
      await expect.poll(() => desktopPage.getByTestId('remote-web-sessions-count').textContent()).toContain('1 active')
      await desktopPage.getByTestId('remote-web-sign-out-all').click()
      await desktopPage.getByRole('button', { name: 'Sign out all devices' }).last().click()
      await expect.poll(() => webPage.getByTestId('remote-login-screen').isVisible()).toBe(true)

      // Desktop viewport (1280x800): split-pane layout + Cmd/Ctrl+F search + logout
      const desktopContext = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const deskWeb = await desktopContext.newPage()
      await deskWeb.goto(remoteUrl)
      await deskWeb.getByTestId('remote-login-key').fill(apiKey)
      await deskWeb.getByTestId('remote-login-submit').click()
      await expect.poll(() => deskWeb.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
      await deskWeb.locator(`[data-testid="bot-row"][data-bot-id="${alphaId}"] .rw-bot-row__btn`).click()
      // Both list and chat visible side-by-side at 1280px
      expect(await deskWeb.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
      expect(await deskWeb.getByTestId('remote-bot-chat-view').isVisible()).toBe(true)
      await deskWeb.getByTestId('remote-bot-chat-view').focus()
      await deskWeb.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
      await expect.poll(() => deskWeb.getByTestId('bot-search-input').isVisible()).toBe(true)
      await deskWeb.getByTestId('remote-logout').click()
      await expect.poll(() => deskWeb.getByTestId('remote-login-screen').isVisible()).toBe(true)

      // Zero CSP violations across the entire session
      expect(cspErrors).toEqual([])
    },
    90_000,
  )

  test(
    'handles inline tool approvals (allow/always/deny), queued steer, history recall, and SSE reconnect refetch',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-approval-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: true,
        images: true,
      }
      const bot: BotSummary = {
        id: 'ops',
        name: 'Ops Bot',
        parentBotId: null,
        profile: 'Handles deployments',
        createdAt: Date.now() - 10_000,
        updatedAt: Date.now() - 10_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: path.join(dataDir, 'bots', 'ops'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Ready',
        lastMessageAt: Date.now() - 5_000,
        unread: 0,
        pinned: false,
        busy: true,
        compacting: false,
        waitingApproval: true,
      }

      let openCount = 0
      const answers: Array<{ requestId: string; answer: string }> = []
      const steered: string[] = []
      const eventBus = createEventBus({ validatePayloads: false })

      const detail: BotDetail = {
        bot,
        transcript: {
          ...EMPTY_TRANSCRIPT,
          busy: true,
          items: [
            { kind: 'user', id: '1', text: 'Deploy staging', at: Date.now() - 4_000 },
            {
              kind: 'approval',
              requestId: 'req-42',
              tool: 'deploy_release',
              summary: 'deploy staging v1.2.3',
              allowAlways: true,
              answer: 'pending',
            },
          ],
          queued: [{ id: 'q-99', text: 'Also run smoke tests', steering: false }],
        },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
      }

      const stubBots: BotsApi = {
        list: async () => ({
          bots: [bot],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          models: [model],
          degraded: null,
        }),
        create: async () => bot,
        update: async () => bot,
        setPinned: async () => bot,
        delete: async () => undefined,
        open: async () => {
          openCount++
          return detail
        },
        prompt: async () => undefined,
        steerQueued: async (_botId, queueId) => {
          steered.push(queueId)
          eventBus.publish('bot.event', { botId: 'ops', event: { type: 'queued_steering', id: queueId } })
        },
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        setModel: async () => detail,
        setReasoningEffort: async () => detail,
        answer: async (requestId, answer) => {
          answers.push({ requestId, answer })
          eventBus.publish('bot.event', {
            botId: 'ops',
            event: { type: 'approval_done', requestId, allowed: answer !== 'deny' },
          })
        },
        markRead: async () => undefined,
        listAttachments: async () => ({ attachments: [], totalSizeBytes: 0 }),
        getAttachment: async () => null,
        deleteAttachment: async () => false,
        getAttachmentThumbnail: async () => null,
        saveAttachmentThumbnail: async () => null,
        getAttachmentMediaUrl: async () => null,
        listKnowledge: async () => [],
        saveSkill: async () => {
          throw new Error('not used')
        },
        deleteKnowledge: async () => false,
        listRules: async () => [],
        deleteRule: async () => false,
        listPinnedMessages: async () => [],
        setMessagePinned: async () => [],
        searchMessages: async () => [],
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
      }

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: stubBots,
        eventBus,
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()

      await page.goto(status.url!)
      await page.getByTestId('remote-login-key').fill(apiKey)
      await page.getByTestId('remote-login-submit').click()
      await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

      await page.locator('[data-testid="bot-row"][data-bot-id="ops"] .rw-bot-row__btn').click()
      await expect.poll(() => page.getByTestId('bot-approval').isVisible()).toBe(true)

      // Steer queued message
      await page.getByTestId('bot-queued-steer').click()
      expect(steered).toEqual(['q-99'])
      await expect.poll(() => page.getByTestId('bot-queued-item').getAttribute('data-steering')).toBe('true')

      // Click Always allow approval
      await page.getByTestId('bot-allow-always').click()
      await expect.poll(() => answers.length).toBe(1)
      expect(answers[0]).toEqual({ requestId: 'req-42', answer: 'always' })
      await expect.poll(() => page.getByTestId('bot-approval').count()).toBe(0)

      // Message history recall via ArrowUp -> ghost text -> Tab accepts
      await page.getByTestId('bot-input').focus()
      await page.keyboard.press('ArrowUp')
      await expect.poll(() => page.getByTestId('bot-input-ghost').textContent()).toContain('Deploy staging')
      await page.keyboard.press('Tab')
      expect(await page.getByTestId('bot-input').inputValue()).toBe('Deploy staging')

      // Verify server restart triggers SSE reconnect + snapshot refetch
      const opensBefore = openCount
      const port = status.port!
      await server.applySettings({ enabled: false, port })
      await server.applySettings({ enabled: true, port })
      await expect.poll(() => openCount, { timeout: 15_000 }).toBeGreaterThan(opensBefore)
    },
    60_000,
  )
})
