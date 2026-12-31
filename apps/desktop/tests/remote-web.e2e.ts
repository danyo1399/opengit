import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { chromium, type Browser } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { createBotsApi } from '../src/main/bots'
import { openBotsDb } from '../src/main/botsDb'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer, type CreateRemoteWebServerOptions } from '../src/main/remoteWebServer'
import type { AiBackend } from '../src/main/aiBackend'
import { EMPTY_TRANSCRIPT, type AgentModelInfo, type AgentTranscriptItem } from '../src/shared/agentChat'
import { defaultBotBuiltinGroupCollapseState, defaultBotSettings, type BotDetail, type BotSummary } from '../src/shared/bots'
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
      await expect.poll(() => desktopPage.getByTestId('remote-web-pwa-guidance').isVisible()).toBe(true)
      const pwaGuidanceText = (await desktopPage.getByTestId('remote-web-pwa-guidance').textContent()) ?? ''
      expect(pwaGuidanceText).toContain('PWA')
      expect(pwaGuidanceText).toContain('Add to Home Screen')
      expect(pwaGuidanceText).toContain('HTTPS')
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
      expect(await webPage.getByLabel('About').isVisible()).toBe(true)
      await webPage.getByTestId('bot-dialog-about').fill('Mobile remote test assistant')
      await webPage.getByTestId('bot-dialog-submit').click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Alpha')
      await expect.poll(() => webPage.locator('.rw-intro__about').textContent()).toBe('Mobile remote test assistant')
      expect(webPage.url()).toMatch(/\/b\/[a-z0-9-]+$/)
      const alphaId = new URL(webPage.url()).pathname.split('/').pop()!

      // Deep-link refresh stays in /b/<alphaId> and authenticated
      await webPage.reload()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Alpha')

      // Mobile Back returns to bot list, create second bot "Beta" and pin it above "Alpha" via the bot overflow menu
      await webPage.getByTestId('bot-back').click()
      await expect.poll(() => webPage.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
      await webPage.getByTestId('bots-new').click()
      await webPage.getByTestId('bot-dialog-name').fill('Beta')
      await webPage.getByTestId('bot-dialog-submit').click()
      await expect.poll(() => webPage.getByTestId('bot-chat-title').textContent()).toBe('Beta')
      const betaId = new URL(webPage.url()).pathname.split('/').pop()!

      await webPage.getByTestId('bot-menu').click()
      await expect.poll(() => webPage.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
      await webPage.getByTestId('bot-menu-pin').click()
      await webPage.getByTestId('bot-back').click()

      // Mobile list rows omit right-side row action buttons; Beta is pinned above Alpha
      expect(await webPage.locator('.rw-bot-row__actions').count()).toBe(0)
      expect(await webPage.getByTestId('bot-row-menu-btn').count()).toBe(0)
      expect(await webPage.getByTestId('bot-row-pin-btn').count()).toBe(0)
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

      await webPage.getByTestId('bot-menu').click()
      await expect.poll(() => webPage.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
      await webPage.getByTestId('bot-menu-attachments').click()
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

      // Knowledge subview: verify 1,000-char counter/validation, create skill with uploaded attachment, search, and delete
      await webPage.getByTestId('bot-menu').click()
      await expect.poll(() => webPage.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
      await webPage.getByTestId('bot-menu-knowledge').click()
      await webPage.getByTestId('bot-knowledge-new-skill').click()
      await webPage.getByTestId('bot-skill-name').fill('deploy-guide')
      await webPage.getByTestId('bot-skill-description').fill('x'.repeat(1_005))
      await webPage.getByTestId('bot-skill-content').fill('1. Run unit tests\n2. Build bundle')
      expect(await webPage.getByTestId('bot-skill-description-count').textContent()).toBe('1005 / 1000')
      await webPage.getByTestId('bot-skill-description-warning').waitFor()
      await webPage.getByTestId('bot-skill-save').click()
      await webPage.getByTestId('bot-skill-error').waitFor()
      expect(await webPage.getByTestId('bot-skill-error').textContent()).toContain('1000')
      const rwRichDesc = `Steps to deploy safely across environments: ${'d'.repeat(216)}`
      expect(rwRichDesc.length).toBe(260)
      await webPage.getByTestId('bot-skill-description').fill(rwRichDesc)
      expect(await webPage.getByTestId('bot-skill-description-count').textContent()).toBe('260 / 1000')
      expect(await webPage.getByTestId('bot-skill-description-warning').count()).toBe(0)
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
      // Both list and chat visible side-by-side at 1280px, and desktop row uses single overflow menu button (no permanent inline row buttons)
      expect(await deskWeb.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
      expect(await deskWeb.getByTestId('remote-bot-chat-view').isVisible()).toBe(true)
      expect(
        await deskWeb.locator(`[data-testid="bot-row"][data-bot-id="${alphaId}"]`).getByTestId('bot-row-menu-btn').count(),
      ).toBe(1)
      expect(await deskWeb.locator('.rw-bot-row__actions').count()).toBe(0)
      await deskWeb.getByTestId('remote-bot-chat-view').focus()
      await deskWeb.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')
      await expect.poll(() => deskWeb.getByTestId('bot-search-input').isVisible()).toBe(true)
      await deskWeb.getByTestId('remote-workspace-menu-toggle').click()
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
        groupId: null,
        about: 'Handles deployments',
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
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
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

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [bot],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
          degraded: null,
        }),
        create: async () => bot,
        update: async () => bot,
        setAvatarImage: async () => bot,
        removeAvatarImage: async () => bot,
        setPinned: async () => bot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => bot,
        delete: async () => undefined,
        open: async () => {
          openCount++
          return detail
        },
        listMessagesPage: async () => ({
          items: detail.transcript.items,
          page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: detail.transcript.items.length },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async (_botId, queueId) => {
          steered.push(queueId)
          eventBus.publish('bot.event', { botId: 'ops', event: { type: 'queued_steering', id: queueId } })
        },
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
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

  test(
    'keeps tool calls, thinking blocks, notices, and activity rows uncollapsed in long overflowing transcripts on mobile and desktop',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-long-transcript-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: true,
        images: true,
      }
      const now = Date.now()
      const bot: BotSummary = {
        id: 'long-chat',
        name: 'Long Chat Bot',
        parentBotId: null,
        groupId: null,
        about: 'Investigates repositories with many tool calls',
        createdAt: now - 60_000,
        updatedAt: now - 1_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: { ...defaultBotSettings(), showThinkingAndTools: true },
        mcpServers: [],
        homeDir: path.join(dataDir, 'bots', 'long-chat'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Finishing final verification pass.',
        lastMessageAt: now - 1_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: true,
        compacting: false,
        waitingApproval: false,
      }

      const transcriptItems: AgentTranscriptItem[] = []
      const expectedTools: Array<{ name: string; summary: string; input: string; output: string }> = [
        {
          name: 'read_file',
          summary: 'apps/desktop/src/remote-web/src/styles.css',
          input: JSON.stringify({ path: 'apps/desktop/src/remote-web/src/styles.css', startLine: 790, endLine: 1160 }, null, 2),
          output: '.rw-transcript { display: flex; flex-direction: column; overflow-y: auto; }\n.rw-tool { flex: none; overflow: hidden; }',
        },
        {
          name: 'grep',
          summary: 'rw-tool in apps/desktop/src/remote-web',
          input: JSON.stringify({ pattern: 'rw-tool', path: 'apps/desktop/src/remote-web' }, null, 2),
          output: 'TranscriptView.tsx:387 rw-tool\nstyles.css:1021 .rw-tool',
        },
        {
          name: 'bash',
          summary: 'pnpm --filter opengit typecheck',
          input: 'pnpm --filter opengit typecheck',
          output: 'All TypeScript projects compiled cleanly with 0 errors.',
        },
        {
          name: 'bash',
          summary: 'rm -rf /tmp/staging-cache',
          input: 'rm -rf /tmp/staging-cache',
          output: 'Denied by user',
        },
        {
          name: 'run_tests',
          summary: 'vitest run tests/remote-web-server.unit.ts',
          input: JSON.stringify({ suite: 'remote-web-server.unit.ts' }, null, 2),
          output: 'Error: simulated failure checking error state styling',
        },
        {
          name: 'git_diff',
          summary: 'apps/desktop/src/remote-web/src/styles.css',
          input: 'git diff -- apps/desktop/src/remote-web/src/styles.css',
          output: '+.rw-transcript > * { flex: none; }\n+.rw-tool { flex: none; min-width: 0; }',
        },
      ]

      expectedTools.forEach((tool, idx) => {
        const turn = idx + 1
        transcriptItems.push({
          kind: 'user',
          id: String(turn * 2 - 1),
          text: `Turn ${turn}: Please inspect component ${turn} and report every detail clearly so we have a thorough audit trail across the entire conversation.`,
          at: now - (expectedTools.length - idx + 2) * 10_000,
        })
        transcriptItems.push({
          kind: 'assistant',
          id: String(turn * 2),
          text: `Completed step ${turn} analysis.\n\n- Checked layout constraints for item ${turn}\n- Verified flex container sizing and scroll behavior across long conversations\n- Recorded detailed notes for downstream review`,
          thinking: `Step ${turn} reasoning: checking flex-shrink and min-height rules for transcript entry ${turn}.`,
          streaming: false,
          at: now - (expectedTools.length - idx + 1) * 10_000,
          thinkingDurationMs: 420 + idx * 110,
        })
        transcriptItems.push({
          kind: 'tool',
          id: `tool-${turn}`,
          name: tool.name,
          summary: tool.summary,
          input: tool.input,
          status: idx === 4 ? 'error' : 'done',
          output: tool.output,
          at: now - (expectedTools.length - idx + 1) * 10_000 + 500,
          durationMs: 150 + idx * 95,
          ...(idx === 2 ? { approval: { requestId: 'req-allowed', answer: 'allowed' as const } } : {}),
          ...(idx === 3 ? { approval: { requestId: 'req-denied', answer: 'denied' as const } } : {}),
        })
        if (idx === 2) {
          transcriptItems.push({
            kind: 'notice',
            text: 'Context compacted earlier in this session.',
            tone: 'info',
            at: now - 25_000,
          })
        }
      })

      const eventBus = createEventBus({ validatePayloads: false })
      const makeDetail = (): BotDetail => ({
        bot: { ...bot, settings: { ...bot.settings } },
        transcript: {
          ...EMPTY_TRANSCRIPT,
          busy: true,
          activityStartedAt: now - 4_000,
          items: transcriptItems,
        },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
      })

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [{ ...bot, settings: { ...bot.settings } }],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
          degraded: null,
        }),
        create: async () => bot,
        update: async (_id, patch) => {
          if (typeof patch.settings?.showThinkingAndTools === 'boolean') {
            bot.settings = { ...bot.settings, showThinkingAndTools: patch.settings.showThinkingAndTools }
          }
          return { ...bot, settings: { ...bot.settings } }
        },
        setAvatarImage: async () => bot,
        removeAvatarImage: async () => bot,
        setPinned: async () => bot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => bot,
        delete: async () => undefined,
        open: async () => makeDetail(),
        listMessagesPage: async () => ({
          items: makeDetail().transcript.items,
          page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: makeDetail().transcript.items.length },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async () => makeDetail(),
        setReasoningEffort: async () => makeDetail(),
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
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

      const viewports = [
        { label: 'mobile', width: 390, height: 844 },
        { label: 'desktop', width: 1280, height: 800 },
      ]

      for (const viewport of viewports) {
        // Ensure each viewport starts with showThinkingAndTools enabled
        bot.settings = { ...bot.settings, showThinkingAndTools: true }

        const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } })
        const page = await context.newPage()
        const cspErrors: string[] = []
        page.on('console', (msg) => {
          if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
            cspErrors.push(msg.text())
          }
        })

        try {
          await page.goto(status.url!)
          await page.getByTestId('remote-login-key').fill(apiKey)
          await page.getByTestId('remote-login-submit').click()
          await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

          await page.locator('[data-testid="bot-row"][data-bot-id="long-chat"] .rw-bot-row__btn').click()
          await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(expectedTools.length)
          await expect.poll(() => page.getByTestId('bot-thinking').count()).toBe(expectedTools.length)
          await expect.poll(() => page.getByTestId('bot-notice').count()).toBe(1)
          await expect.poll(() => page.getByTestId('bot-activity').count()).toBe(1)

          // Verify transcript overflows vertically without horizontal overflow and composer stays pinned below
          const layoutMetrics = await page.evaluate(() => {
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            const composer = document.querySelector('[data-testid="bot-composer"]') as HTMLElement
            const tRect = transcript.getBoundingClientRect()
            const cRect = composer.getBoundingClientRect()
            const directChildren = Array.from(transcript.children) as HTMLElement[]
            const childFlexShrinks = directChildren.map((el) => ({
              className: el.className,
              flexShrink: getComputedStyle(el).flexShrink,
              height: el.getBoundingClientRect().height,
            }))
            return {
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              scrollHeight: transcript.scrollHeight,
              clientHeight: transcript.clientHeight,
              scrollWidth: transcript.scrollWidth,
              clientWidth: transcript.clientWidth,
              transcriptBottom: tRect.bottom,
              composerTop: cRect.top,
              composerBottom: cRect.bottom,
              viewportHeight: window.innerHeight,
              childFlexShrinks,
            }
          })

          expect(layoutMetrics.scrollHeight, `${viewport.label}: transcript should overflow vertically`).toBeGreaterThan(
            layoutMetrics.clientHeight + 100,
          )
          expect(layoutMetrics.docScrollWidth, `${viewport.label}: no page horizontal overflow`).toBeLessThanOrEqual(
            layoutMetrics.docClientWidth,
          )
          expect(layoutMetrics.scrollWidth, `${viewport.label}: no transcript horizontal overflow`).toBeLessThanOrEqual(
            layoutMetrics.clientWidth,
          )
          expect(layoutMetrics.composerTop, `${viewport.label}: composer pinned below transcript`).toBeGreaterThanOrEqual(
            layoutMetrics.transcriptBottom - 1,
          )
          expect(layoutMetrics.composerBottom, `${viewport.label}: composer stays inside viewport`).toBeLessThanOrEqual(
            layoutMetrics.viewportHeight + 1,
          )
          for (const child of layoutMetrics.childFlexShrinks) {
            expect(child.flexShrink, `${viewport.label}: ${child.className} should not shrink`).toBe('0')
            expect(child.height, `${viewport.label}: ${child.className} should keep natural height`).toBeGreaterThanOrEqual(24)
          }

          // Verify every tool row renders at full header height with name & summary, and thinking/tool order is preserved
          const toolInspection = await page.evaluate(() => {
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            const tools = Array.from(transcript.querySelectorAll('[data-testid="bot-tool"]')) as HTMLElement[]
            const toolInfo = tools.map((el) => {
              const head = el.querySelector('.rw-tool__head') as HTMLElement
              const name = el.querySelector('.rw-tool__name')?.textContent?.trim() ?? ''
              const summary = el.querySelector('.rw-tool__summary')?.textContent?.trim() ?? ''
              const style = getComputedStyle(el)
              return {
                height: el.getBoundingClientRect().height,
                headHeight: head.getBoundingClientRect().height,
                flexShrink: style.flexShrink,
                name,
                summary,
              }
            })
            const orderedKinds = Array.from(
              transcript.querySelectorAll('[data-testid="bot-thinking"], [data-testid="bot-tool"]'),
            ).map((el) => el.getAttribute('data-testid'))
            return { toolInfo, orderedKinds }
          })

          expect(toolInspection.toolInfo).toHaveLength(expectedTools.length)
          toolInspection.toolInfo.forEach((info, idx) => {
            expect(info.flexShrink, `${viewport.label} tool ${idx} flex-shrink`).toBe('0')
            expect(info.height, `${viewport.label} tool ${idx} height should not collapse`).toBeGreaterThanOrEqual(30)
            expect(info.headHeight, `${viewport.label} tool ${idx} header height`).toBeGreaterThanOrEqual(28)
            expect(info.height, `${viewport.label} tool ${idx} should not clip header`).toBeGreaterThanOrEqual(info.headHeight)
            expect(info.name).toBe(expectedTools[idx].name)
            expect(info.summary).toContain(expectedTools[idx].summary)
          })
          // Thinking block precedes its corresponding tool row on each turn
          expect(toolInspection.orderedKinds).toEqual(
            expectedTools.flatMap(() => ['bot-thinking', 'bot-tool']),
          )

          // Scroll to top -> verify jump-to-latest appears and first tool row is reachable, then expand & collapse it
          await page.evaluate(() => {
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            transcript.scrollTop = 0
            transcript.dispatchEvent(new Event('scroll'))
          })
          await expect.poll(() => page.getByTestId('bot-scroll-bottom').isVisible()).toBe(true)

          const firstTool = page.getByTestId('bot-tool').first()
          await firstTool.scrollIntoViewIfNeeded()
          await expect.poll(() => firstTool.isVisible()).toBe(true)
          const collapsedBox = await firstTool.boundingBox()
          expect(collapsedBox?.height ?? 0).toBeGreaterThanOrEqual(30)

          const firstHead = firstTool.locator('.rw-tool__head')
          await firstHead.click()
          expect(await firstHead.getAttribute('aria-expanded')).toBe('true')
          await expect.poll(() => firstTool.locator('.rw-tool__section').count()).toBe(2)
          const expandedText = await firstTool.textContent()
          expect(expandedText).toContain('styles.css')
          expect(expandedText).toContain('Output')
          expect(expandedText).toContain('flex: none')
          const expandedBox = await firstTool.boundingBox()
          expect(expandedBox?.height ?? 0).toBeGreaterThan((collapsedBox?.height ?? 0) + 20)

          // Still no horizontal overflow while expanded
          const expandedWidthCheck = await page.evaluate(() => {
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            return {
              docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
              transcriptOverflow: transcript.scrollWidth > transcript.clientWidth,
            }
          })
          expect(expandedWidthCheck.docOverflow).toBe(false)
          expect(expandedWidthCheck.transcriptOverflow).toBe(false)

          // Collapse again
          await firstHead.click()
          expect(await firstHead.getAttribute('aria-expanded')).toBe('false')
          await expect.poll(() => firstTool.locator('.rw-tool__section').count()).toBe(0)
          const recollapsedBox = await firstTool.boundingBox()
          expect(recollapsedBox?.height ?? 0).toBeGreaterThanOrEqual(30)
          expect(recollapsedBox?.height ?? 0).toBeLessThan(expandedBox?.height ?? 0)

          // Jump-to-latest scrolls back to bottom
          await page.getByTestId('bot-scroll-bottom').click()
          await expect
            .poll(() =>
              page.evaluate(() => {
                const t = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
                return t.scrollHeight - (t.scrollTop + t.clientHeight)
              }),
            )
            .toBeLessThanOrEqual(24)

          // Toggle showThinkingAndTools off: thinking blocks hide, only denied-approval tool stays visible without collapse
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('bot-toggle-traces').click()
          await expect.poll(() => page.getByTestId('bot-thinking').count()).toBe(0)
          await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(1)

          const hiddenModeTool = await page.evaluate(() => {
            const el = document.querySelector('[data-testid="bot-tool"]') as HTMLElement
            return {
              height: el.getBoundingClientRect().height,
              flexShrink: getComputedStyle(el).flexShrink,
              text: el.textContent ?? '',
            }
          })
          expect(hiddenModeTool.flexShrink).toBe('0')
          expect(hiddenModeTool.height).toBeGreaterThanOrEqual(30)
          expect(hiddenModeTool.text).toContain('denied')
          expect((await page.getByTestId('bot-notice').boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24)
          expect((await page.getByTestId('bot-activity').boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(24)

          // Toggle showThinkingAndTools back on: all tool calls & thinking blocks reappear uncollapsed
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('bot-toggle-traces').click()
          await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(expectedTools.length)
          await expect.poll(() => page.getByTestId('bot-thinking').count()).toBe(expectedTools.length)

          const reshownHeights = await page.evaluate(() =>
            Array.from(document.querySelectorAll('[data-testid="bot-tool"]')).map((el) => ({
              height: el.getBoundingClientRect().height,
              flexShrink: getComputedStyle(el).flexShrink,
            })),
          )
          for (const row of reshownHeights) {
            expect(row.flexShrink).toBe('0')
            expect(row.height).toBeGreaterThanOrEqual(30)
          }

          expect(cspErrors).toEqual([])
        } finally {
          await context.close()
        }
      }
    },
    60_000,
  )

  test(
    'styles GFM Markdown tables with desktop parity, horizontal scroll, intact labels, and strict CSP on mobile and desktop',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-tables-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: true,
        images: true,
      }
      const now = Date.now()
      const bot: BotSummary = {
        id: 'tables-bot',
        name: 'Tables Bot',
        parentBotId: null,
        groupId: null,
        about: 'Reports structured capabilities in Markdown tables',
        createdAt: now - 60_000,
        updatedAt: now - 1_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: { ...defaultBotSettings(), showThinkingAndTools: false },
        mcpServers: [],
        homeDir: path.join(dataDir, 'bots', 'tables-bot'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Here is the capability summary table.',
        lastMessageAt: now - 1_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }

      const categoryToolsMarkdown = [
        'Here is a summary of available tools:',
        '',
        '| Category | Tools |',
        '| --- | --- |',
        '| Shell/files | `read_file`, `write_file`, `edit_file`, `bash`, `grep`, `find_files`, `list_directory` |',
        '| Attachments | `list_attachments`, `read_attachment`, `extract_attachment_text`, `save_attachment` |',
        '| Workflows | `list_workflows`, `trigger_workflow`, `inspect_workflow_run`, `cancel_workflow_run` |',
        '| Knowledge | `list_rules`, `save_skill`, `search_knowledge`, `delete_knowledge` |',
        '',
        'Wide matrix with alignment, links, and long unbreakable tokens:',
        '',
        '| Service | Status | Latency | Endpoint | Owner | Documentation |',
        '| :--- | :---: | ---: | :--- | :--- | :--- |',
        '| Gateway | Healthy | `12ms` | `https://api.example.com/v2/gateway/healthcheck/status/detailed` | Platform Core | [API Docs](https://example.com/docs) |',
        '| Worker | Busy | `145ms` | `very_long_unbreakable_worker_queue_identifier_token_v2_production_cluster` | Automation Team | [Runbook](https://example.com/runbook) |',
        '| Unsafe | Ignored | `0ms` | `short_token` | Security | [Blocked](javascript:alert(1)) |',
        '',
        '```ts',
        'export const tableOk = true',
        '```',
      ].join('\n')

      const transcriptItems: AgentTranscriptItem[] = [
        {
          kind: 'user',
          id: '1',
          text: 'List your tool categories and service matrix.',
          at: now - 10_000,
        },
        {
          kind: 'assistant',
          id: '2',
          text: categoryToolsMarkdown,
          thinking: 'Organizing tool categories and service endpoints into GFM Markdown tables.',
          streaming: false,
          at: now - 5_000,
          thinkingDurationMs: 320,
        },
        {
          kind: 'tool',
          id: 'tool-1',
          name: 'list_tools',
          summary: 'inspect registered tools',
          input: '{}',
          status: 'done',
          output: 'ok',
          at: now - 6_000,
          durationMs: 90,
        },
      ]

      const eventBus = createEventBus({ validatePayloads: false })
      const makeDetail = (): BotDetail => ({
        bot: { ...bot, settings: { ...bot.settings } },
        transcript: {
          ...EMPTY_TRANSCRIPT,
          busy: false,
          items: transcriptItems,
        },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
      })

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [{ ...bot, settings: { ...bot.settings } }],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
          degraded: null,
        }),
        create: async () => bot,
        update: async (_id, patch) => {
          if (typeof patch.settings?.showThinkingAndTools === 'boolean') {
            bot.settings = { ...bot.settings, showThinkingAndTools: patch.settings.showThinkingAndTools }
          }
          return { ...bot, settings: { ...bot.settings } }
        },
        setAvatarImage: async () => bot,
        removeAvatarImage: async () => bot,
        setPinned: async () => bot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => bot,
        delete: async () => undefined,
        open: async () => makeDetail(),
        listMessagesPage: async () => ({
          items: makeDetail().transcript.items,
          page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: makeDetail().transcript.items.length },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async () => makeDetail(),
        setReasoningEffort: async () => makeDetail(),
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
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

      const viewports = [
        { label: 'mobile', width: 390, height: 844 },
        { label: 'desktop', width: 1280, height: 800 },
      ]

      for (const viewport of viewports) {
        bot.settings = { ...bot.settings, showThinkingAndTools: false }

        const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } })
        const page = await context.newPage()
        const cspErrors: string[] = []
        page.on('console', (msg) => {
          if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
            cspErrors.push(msg.text())
          }
        })

        try {
          await page.addInitScript(() => {
            const w = window as unknown as { __cspViolations?: string[] }
            w.__cspViolations = []
            document.addEventListener('securitypolicyviolation', (event) => {
              w.__cspViolations?.push(`${event.violatedDirective}: ${event.blockedURI}`)
            })
          })

          const docResponse = await page.goto(status.url!)
          const cspHeader = docResponse?.headers()['content-security-policy'] ?? ''
          expect(cspHeader, `${viewport.label}: strict CSP header`).toContain("style-src 'self'")
          expect(cspHeader, `${viewport.label}: CSP must not allow unsafe-inline`).not.toContain('unsafe-inline')

          await page.getByTestId('remote-login-key').fill(apiKey)
          await page.getByTestId('remote-login-submit').click()
          await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

          await page.locator('[data-testid="bot-row"][data-bot-id="tables-bot"] .rw-bot-row__btn').click()
          await expect.poll(() => page.locator('.rw-md table').count()).toBe(2)

          const verifyTables = async (mode: 'compact' | 'full') => {
            const tag = `${viewport.label}/${mode}`

            // Semantic table structure, styles, label integrity, horizontal scroll, alignment, and non-table Markdown
            const metrics = await page.evaluate(() => {
              const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
              const assistantBubble = document.querySelector(
                '[data-testid="bot-message-assistant"] .rw-bubble',
              ) as HTMLElement
              const wraps = Array.from(assistantBubble.querySelectorAll('.rw-md__table-wrap')) as HTMLElement[]
              const tables = wraps.map((wrap) => {
                const table = wrap.querySelector('table') as HTMLTableElement
                const thead = table.querySelector('thead')
                const tbody = table.querySelector('tbody')
                const ths = Array.from(table.querySelectorAll('thead th')) as HTMLTableCellElement[]
                const firstRowTds = Array.from(table.querySelectorAll('tbody tr:first-child td')) as HTMLTableCellElement[]
                const firstColCells = Array.from(table.querySelectorAll('tr > :first-child')) as HTMLTableCellElement[]
                const allCells = Array.from(table.querySelectorAll('th, td')) as HTMLTableCellElement[]
                const tableStyle = getComputedStyle(table)
                const thStyle = getComputedStyle(ths[0])
                const tdStyle = getComputedStyle(firstRowTds[0])
                const firstColInfo = firstColCells.map((cell) => {
                  const text = cell.textContent?.trim() ?? ''
                  const range = document.createRange()
                  range.selectNodeContents(cell)
                  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0)
                  const distinctLines = new Set(rects.map((r) => Math.round(r.top))).size
                  const box = cell.getBoundingClientRect()
                  const cs = getComputedStyle(cell)
                  return {
                    text,
                    width: box.width,
                    height: box.height,
                    distinctLines,
                    wordBreak: cs.wordBreak,
                  }
                })
                const inlineStyleCount =
                  (table.hasAttribute('style') ? 1 : 0) +
                  allCells.filter((cell) => cell.hasAttribute('style')).length

                return {
                  hasThead: Boolean(thead),
                  hasTbody: Boolean(tbody),
                  headerTexts: ths.map((th) => th.textContent?.trim() ?? ''),
                  headerAligns: ths.map((th) => getComputedStyle(th).textAlign),
                  rowCount: table.querySelectorAll('tbody tr').length,
                  borderCollapse: tableStyle.borderCollapse,
                  fontSize: tableStyle.fontSize,
                  thBg: thStyle.backgroundColor,
                  tdBg: tdStyle.backgroundColor,
                  thColor: thStyle.color,
                  thWeight: thStyle.fontWeight,
                  tdPadding: `${tdStyle.paddingTop} ${tdStyle.paddingRight} ${tdStyle.paddingBottom} ${tdStyle.paddingLeft}`,
                  tdBorderWidth: tdStyle.borderTopWidth,
                  tdBorderStyle: tdStyle.borderTopStyle,
                  wrapOverflowX: getComputedStyle(wrap).overflowX,
                  wrapScrollWidth: wrap.scrollWidth,
                  wrapClientWidth: wrap.clientWidth,
                  wrapRectRight: wrap.getBoundingClientRect().right,
                  firstColInfo,
                  inlineStyleCount,
                }
              })

              const codeInTable = assistantBubble.querySelector('.rw-md td code') as HTMLElement | null
              const codeStyle = codeInTable ? getComputedStyle(codeInTable) : null
              const safeLink = assistantBubble.querySelector('.rw-md td a[href="https://example.com/docs"]') as HTMLAnchorElement | null
              const unsafeLinkCount = assistantBubble.querySelectorAll('.rw-md td a[href^="javascript:"]').length
              const plainUnsafeLink = assistantBubble.querySelector('.rw-md td .rw-md__plain-link')?.textContent?.trim() ?? ''
              const codeCopyCount = assistantBubble.querySelectorAll('[data-testid="markdown-code-copy"]').length
              const bubbleRect = assistantBubble.getBoundingClientRect()
              const transcriptRect = transcript.getBoundingClientRect()

              return {
                docScrollWidth: document.documentElement.scrollWidth,
                docClientWidth: document.documentElement.clientWidth,
                transcriptScrollWidth: transcript.scrollWidth,
                transcriptClientWidth: transcript.clientWidth,
                transcriptRight: transcriptRect.right,
                bubbleRight: bubbleRect.right,
                viewportWidth: window.innerWidth,
                tables,
                codeFontFamily: codeStyle?.fontFamily ?? '',
                codeBg: codeStyle?.backgroundColor ?? '',
                safeLinkTarget: safeLink?.getAttribute('target') ?? '',
                safeLinkRel: safeLink?.getAttribute('rel') ?? '',
                unsafeLinkCount,
                plainUnsafeLink,
                codeCopyCount,
                cspViolations: ((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []).slice(),
              }
            })

            // No page-level or transcript-level horizontal overflow; bubble fits viewport
            expect(metrics.docScrollWidth, `${tag}: no page horizontal overflow`).toBeLessThanOrEqual(
              metrics.docClientWidth,
            )
            expect(metrics.transcriptScrollWidth, `${tag}: no transcript horizontal overflow`).toBeLessThanOrEqual(
              metrics.transcriptClientWidth,
            )
            expect(metrics.bubbleRight, `${tag}: bubble stays within viewport`).toBeLessThanOrEqual(
              metrics.viewportWidth + 1,
            )

            // Both tables have semantic markup, desktop-parity styles, and zero inline style attributes
            expect(metrics.tables).toHaveLength(2)
            for (const [idx, tbl] of metrics.tables.entries()) {
              expect(tbl.hasThead, `${tag} table[${idx}]: thead`).toBe(true)
              expect(tbl.hasTbody, `${tag} table[${idx}]: tbody`).toBe(true)
              expect(tbl.borderCollapse, `${tag} table[${idx}]: collapsed borders`).toBe('collapse')
              expect(tbl.fontSize, `${tag} table[${idx}]: --font-size-sm`).toBe('11.5px')
              expect(tbl.tdBorderWidth, `${tag} table[${idx}]: 1px border`).toBe('1px')
              expect(tbl.tdBorderStyle, `${tag} table[${idx}]: solid border`).toBe('solid')
              expect(tbl.tdPadding, `${tag} table[${idx}]: cell padding`).toBe('6px 13px 6px 13px')
              expect(tbl.thWeight, `${tag} table[${idx}]: header font-weight`).toBe('600')
              expect(tbl.thBg, `${tag} table[${idx}]: header bg differs from body`).not.toBe(tbl.tdBg)
              expect(tbl.wrapOverflowX, `${tag} table[${idx}]: wrapper horizontal scroll`).toBe('auto')
              expect(tbl.wrapRectRight, `${tag} table[${idx}]: wrapper stays in bubble/viewport`).toBeLessThanOrEqual(
                metrics.bubbleRight + 1,
              )
              expect(tbl.inlineStyleCount, `${tag} table[${idx}]: zero inline style attrs`).toBe(0)
            }

            // Table 1 (Category / Tools): labels stay intact on single lines, never stacked vertically char-by-char
            const categoryTable = metrics.tables[0]
            expect(categoryTable.headerTexts).toEqual(['Category', 'Tools'])
            expect(categoryTable.rowCount).toBe(4)
            for (const cell of categoryTable.firstColInfo) {
              expect(cell.wordBreak, `${tag} "${cell.text}" word-break`).toBe('normal')
              expect(cell.width, `${tag} "${cell.text}" width not crushed`).toBeGreaterThanOrEqual(70)
              expect(cell.distinctLines, `${tag} "${cell.text}" stays on a single line`).toBe(1)
            }

            // Table 2 (wide matrix): scrolls horizontally inside wrapper + CSP-safe GFM alignment
            const wideTable = metrics.tables[1]
            expect(wideTable.headerTexts).toEqual(['Service', 'Status', 'Latency', 'Endpoint', 'Owner', 'Documentation'])
            expect(wideTable.headerAligns.slice(0, 3), `${tag}: GFM left/center/right alignment`).toEqual([
              'left',
              'center',
              'right',
            ])
            expect(
              wideTable.wrapScrollWidth,
              `${tag}: wide table wrapper scrolls horizontally`,
            ).toBeGreaterThan(wideTable.wrapClientWidth)

            // Inline code, safe external links, blocked unsafe link, and fenced code copy button preserved
            expect(metrics.codeFontFamily.toLowerCase(), `${tag}: inline code keeps mono font`).toMatch(/mono|menlo|consolas/)
            expect(metrics.codeBg, `${tag}: inline code keeps background`).not.toBe('rgba(0, 0, 0, 0)')
            expect(metrics.safeLinkTarget).toBe('_blank')
            expect(metrics.safeLinkRel).toContain('noopener')
            expect(metrics.unsafeLinkCount).toBe(0)
            expect(metrics.plainUnsafeLink).toBe('Blocked')
            expect(metrics.codeCopyCount).toBe(1)
            expect(metrics.cspViolations, `${tag}: zero DOM CSP violations`).toEqual([])
          }

          // Verify in compact view (showThinkingAndTools: false)
          await verifyTables('compact')

          // Toggle to full thinking/tool view (showThinkingAndTools: true) and verify again
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('bot-toggle-traces').click()
          await expect.poll(() => page.getByTestId('bot-thinking').count()).toBe(1)
          await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(1)
          await verifyTables('full')

          expect(cspErrors, `${viewport.label}: zero console CSP errors`).toEqual([])
        } finally {
          await context.close()
        }
      }
    },
    60_000,
  )

  test(
    'uses 16px form-control font sizes on mobile portrait & landscape without overflow while retaining compact desktop sizing and strict CSP',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-mobile-16px-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const primaryModel: AgentModelInfo = {
        provider: 'anthropic',
        providerName: 'Anthropic',
        id: 'claude-3-7-sonnet-extended-thinking',
        name: 'Claude 3.7 Sonnet Extended Thinking Preview',
        reasoning: true,
        images: true,
      }
      const secondaryModel: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: false,
        images: true,
      }
      const now = Date.now()
      const bot: BotSummary = {
        id: 'form-bot',
        name: 'Form Ergonomics Bot',
        parentBotId: null,
        groupId: null,
        about: 'Verifies form-control typography on mobile and desktop.',
        createdAt: now - 60_000,
        updatedAt: now - 1_000,
        model: null,
        resolvedModel: primaryModel,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: ['docs-mcp'],
        homeDir: path.join(dataDir, 'bots', 'form-bot'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Previous prompt for history recall',
        lastMessageAt: now - 1_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }

      const eventBus = createEventBus({ validatePayloads: false })
      const detail: BotDetail = {
        bot,
        transcript: {
          ...EMPTY_TRANSCRIPT,
          busy: false,
          items: [
            { kind: 'user', id: '1', text: 'Previous prompt for history recall', at: now - 5_000 },
            {
              kind: 'assistant',
              id: '2',
              text: 'Ready to test form controls.',
              thinking: '',
              streaming: false,
              at: now - 4_000,
            },
          ],
        },
        model: primaryModel,
        reasoningEffort: 'medium',
        models: [primaryModel, secondaryModel],
        attachments: [],
        knowledge: [],
        pins: [],
      }

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [bot],
          defaultModel: primaryModel,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [primaryModel, secondaryModel],
          degraded: null,
        }),
        create: async () => bot,
        update: async () => bot,
        setAvatarImage: async () => bot,
        removeAvatarImage: async () => bot,
        setPinned: async () => bot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => bot,
        delete: async () => undefined,
        open: async () => detail,
        listMessagesPage: async () => ({
          items: detail.transcript.items,
          page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: detail.transcript.items.length },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async () => detail,
        setReasoningEffort: async () => detail,
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      }

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: stubBots,
        mcp: {
          list: async () => ({
            servers: [
              {
                name: 'docs-mcp',
                transport: 'stdio',
                config: { command: 'node', args: ['mcp.js'], description: 'Documentation tools' },
                enabled: true,
                defaultForNewBots: true,
                usesOAuth: false,
                status: { state: 'connected', tools: ['search_docs'], checkedAt: now },
              },
            ],
            errors: [],
            cliAvailable: true,
          }),
        },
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

      const scenarios = [
        {
          label: 'mobile-portrait',
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
          expectMobile16px: true,
        },
        {
          label: 'mobile-landscape',
          viewport: { width: 844, height: 390 },
          hasTouch: true,
          isMobile: true,
          expectMobile16px: true,
        },
        {
          label: 'desktop',
          viewport: { width: 1280, height: 800 },
          hasTouch: false,
          isMobile: false,
          expectMobile16px: false,
        },
      ] as const

      for (const scenario of scenarios) {
        const context = await browser.newContext({
          viewport: scenario.viewport,
          hasTouch: scenario.hasTouch,
          isMobile: scenario.isMobile,
        })
        const page = await context.newPage()
        const cspErrors: string[] = []
        page.on('console', (msg) => {
          if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
            cspErrors.push(msg.text())
          }
        })

        const auditControls = async (stage: string, expectedDesktopSizes: Record<string, number>) => {
          const result = await page.evaluate(() => {
            const excludedInputTypes = new Set([
              'checkbox',
              'radio',
              'file',
              'hidden',
              'range',
              'button',
              'submit',
              'reset',
              'image',
              'color',
            ])
            const root = document.querySelector('.rw-root')
            if (!root) throw new Error('Missing .rw-root')
            const controls = Array.from(root.querySelectorAll('input, textarea, select')) as Array<
              HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
            >

            const audited: Array<{
              testId: string
              tag: string
              type: string
              fontSize: number
              leftBefore: number
              rightBefore: number
              widthBefore: number
              heightBefore: number
              leftAfter: number
              rightAfter: number
              widthAfter: number
              heightAfter: number
              docOverflowAfter: boolean
              viewportWidth: number
            }> = []

            const hiddenFileInputs: Array<{ testId: string; hidden: boolean; display: string }> = []

            for (const el of controls) {
              const tag = el.tagName.toLowerCase()
              const type = tag === 'input' ? ((el as HTMLInputElement).type || 'text').toLowerCase() : tag
              const testId = el.getAttribute('data-testid') ?? `${tag}[type=${type}]`
              const style = getComputedStyle(el)

              if (tag === 'input' && type === 'file') {
                hiddenFileInputs.push({
                  testId,
                  hidden: Boolean(el.hidden),
                  display: style.display,
                })
                continue
              }
              if (tag === 'input' && excludedInputTypes.has(type)) continue

              const before = el.getBoundingClientRect()
              if (style.display === 'none' || style.visibility === 'hidden' || (before.width === 0 && before.height === 0)) {
                continue
              }

              el.focus({ preventScroll: true })
              const after = el.getBoundingClientRect()
              const fontSize = parseFloat(getComputedStyle(el).fontSize)

              audited.push({
                testId,
                tag,
                type,
                fontSize,
                leftBefore: before.left,
                rightBefore: before.right,
                widthBefore: before.width,
                heightBefore: before.height,
                leftAfter: after.left,
                rightAfter: after.right,
                widthAfter: after.width,
                heightAfter: after.height,
                docOverflowAfter: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                viewportWidth: window.innerWidth,
              })
            }

            return {
              audited,
              hiddenFileInputs,
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              coarsePointer: window.matchMedia('(pointer: coarse)').matches,
              cspViolations: ((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []).slice(),
            }
          })

          const tag = `${scenario.label}/${stage}`
          expect(result.coarsePointer, `${tag}: pointer: coarse matches scenario`).toBe(scenario.expectMobile16px)
          expect(result.docScrollWidth, `${tag}: no page horizontal overflow`).toBeLessThanOrEqual(result.docClientWidth)
          expect(result.cspViolations, `${tag}: zero DOM CSP violations`).toEqual([])

          for (const fileInput of result.hiddenFileInputs) {
            expect(fileInput.hidden || fileInput.display === 'none', `${tag}: file input ${fileInput.testId} stays hidden`).toBe(
              true,
            )
          }

          const auditedById = new Map(result.audited.map((item) => [item.testId, item]))
          for (const expectedId of Object.keys(expectedDesktopSizes)) {
            expect(auditedById.has(expectedId), `${tag}: expected visible control ${expectedId}`).toBe(true)
          }

          for (const item of result.audited) {
            if (scenario.expectMobile16px) {
              expect(item.fontSize, `${tag} ${item.testId}: mobile font-size >= 16px`).toBeGreaterThanOrEqual(16)
            } else if (expectedDesktopSizes[item.testId] !== undefined) {
              expect(item.fontSize, `${tag} ${item.testId}: desktop font-size retained`).toBe(
                expectedDesktopSizes[item.testId],
              )
            }
            expect(item.docOverflowAfter, `${tag} ${item.testId}: no horizontal overflow on focus`).toBe(false)
            expect(item.leftAfter, `${tag} ${item.testId}: left inside viewport`).toBeGreaterThanOrEqual(-1)
            expect(item.rightAfter, `${tag} ${item.testId}: right inside viewport`).toBeLessThanOrEqual(
              item.viewportWidth + 1,
            )
            expect(
              Math.abs(item.widthAfter - item.widthBefore),
              `${tag} ${item.testId}: no width layout shift on focus`,
            ).toBeLessThanOrEqual(1)
            expect(
              Math.abs(item.heightAfter - item.heightBefore),
              `${tag} ${item.testId}: no height layout shift on focus`,
            ).toBeLessThanOrEqual(1)
          }
        }

        try {
          await page.addInitScript(() => {
            const w = window as unknown as { __cspViolations?: string[] }
            w.__cspViolations = []
            document.addEventListener('securitypolicyviolation', (event) => {
              w.__cspViolations?.push(`${event.violatedDirective}: ${event.blockedURI}`)
            })
          })

          const docResponse = await page.goto(status.url!)
          const cspHeader = docResponse?.headers()['content-security-policy'] ?? ''
          expect(cspHeader, `${scenario.label}: strict CSP header`).toContain("style-src 'self'")
          expect(cspHeader, `${scenario.label}: CSP must not allow unsafe-inline`).not.toContain('unsafe-inline')

          // 1. Login screen (password + toggled text input)
          await expect.poll(() => page.getByTestId('remote-login-key').isVisible()).toBe(true)
          await auditControls('login-password', { 'remote-login-key': 14 })
          await page.getByRole('button', { name: 'Show API key' }).click()
          await auditControls('login-text', { 'remote-login-key': 14 })

          await page.getByTestId('remote-login-key').fill(apiKey)
          await page.getByTestId('remote-login-submit').click()
          await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

          // 2. Create bot dialog (text input, textarea, select, and excluded checkbox)
          await page.getByTestId('bots-new').click()
          await expect.poll(() => page.getByTestId('bot-form-dialog').isVisible()).toBe(true)
          await auditControls('create-bot-dialog', {
            'bot-avatar-custom-emoji': 14,
            'bot-dialog-name': 14,
            'bot-dialog-about': 14,
            'bot-dialog-model': 14,
          })
          const checkboxFontSize = await page.evaluate(() => {
            const cb = document.querySelector('[data-testid="bot-mcp-server-docs-mcp"]') as HTMLInputElement
            return parseFloat(getComputedStyle(cb).fontSize)
          })
          expect(checkboxFontSize, `${scenario.label}: checkbox excluded from 16px text-entry override`).toBe(13)
          await page.getByRole('button', { name: 'Cancel' }).click()
          await expect.poll(() => page.getByTestId('bot-form-dialog').count()).toBe(0)

          // 3. Chat view: model & reasoning compact selects, composer textarea, hidden file inputs
          await page.locator('[data-testid="bot-row"][data-bot-id="form-bot"] .rw-bot-row__btn').click()
          await expect.poll(() => page.getByTestId('bot-input').isVisible()).toBe(true)
          await expect.poll(() => page.getByTestId('bot-message-user').count()).toBe(1)
          await auditControls('chat-main', {
            'bot-model': 13,
            'bot-reasoning': 13,
            'bot-input': 15,
          })

          // 4. Composer ghost overlay alignment on history recall (ArrowUp)
          await page.getByTestId('bot-input').focus()
          await page.keyboard.press('ArrowUp')
          await expect.poll(() => page.getByTestId('bot-input-ghost').isVisible()).toBe(true)
          const ghostMetrics = await page.evaluate(() => {
            const input = document.querySelector('[data-testid="bot-input"]') as HTMLTextAreaElement
            const ghost = document.querySelector('[data-testid="bot-input-ghost"]') as HTMLElement
            const inputStyle = getComputedStyle(input)
            const ghostStyle = getComputedStyle(ghost)
            const inputRect = input.getBoundingClientRect()
            const ghostRect = ghost.getBoundingClientRect()
            return {
              inputFontSize: parseFloat(inputStyle.fontSize),
              ghostFontSize: parseFloat(ghostStyle.fontSize),
              inputLineHeight: inputStyle.lineHeight,
              ghostLineHeight: ghostStyle.lineHeight,
              inputPaddingTop: inputStyle.paddingTop,
              ghostPaddingTop: ghostStyle.paddingTop,
              inputPaddingLeft: inputStyle.paddingLeft,
              ghostPaddingLeft: ghostStyle.paddingLeft,
              topDelta: Math.abs(ghostRect.top - inputRect.top),
              leftDelta: Math.abs(ghostRect.left - inputRect.left),
              widthDelta: Math.abs(ghostRect.width - inputRect.width),
            }
          })
          expect(ghostMetrics.ghostFontSize, `${scenario.label}: ghost font-size matches composer`).toBe(
            ghostMetrics.inputFontSize,
          )
          expect(ghostMetrics.ghostLineHeight, `${scenario.label}: ghost line-height matches composer`).toBe(
            ghostMetrics.inputLineHeight,
          )
          expect(ghostMetrics.ghostPaddingTop, `${scenario.label}: ghost padding-top matches composer`).toBe(
            ghostMetrics.inputPaddingTop,
          )
          expect(ghostMetrics.ghostPaddingLeft, `${scenario.label}: ghost padding-left matches composer`).toBe(
            ghostMetrics.inputPaddingLeft,
          )
          expect(ghostMetrics.topDelta, `${scenario.label}: ghost top aligned with composer`).toBeLessThanOrEqual(1)
          expect(ghostMetrics.leftDelta, `${scenario.label}: ghost left aligned with composer`).toBeLessThanOrEqual(1)
          expect(ghostMetrics.widthDelta, `${scenario.label}: ghost width aligned with composer`).toBeLessThanOrEqual(1)
          await page.keyboard.press('Escape')

          // 5. Edit bot dialog (opened from bot overflow menu)
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('bot-edit').click()
          await expect.poll(() => page.getByTestId('bot-form-dialog').isVisible()).toBe(true)
          await auditControls('edit-bot-dialog', {
            'bot-avatar-custom-emoji': 14,
            'bot-dialog-name': 14,
            'bot-dialog-about': 14,
            'bot-dialog-model': 14,
          })
          await page.getByRole('button', { name: 'Cancel' }).click()
          await expect.poll(() => page.getByTestId('bot-form-dialog').count()).toBe(0)

          // 6. Compact conversation dialog
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('bot-menu-compact').click()
          await expect.poll(() => page.getByTestId('compact-dialog').isVisible()).toBe(true)
          await auditControls('compact-dialog', { 'compact-instructions': 14 })
          await page.getByRole('button', { name: 'Cancel' }).click()
          await expect.poll(() => page.getByTestId('compact-dialog').count()).toBe(0)

          // 7. In-chat message search
          await page.getByTestId('bot-search-toggle').click()
          await expect.poll(() => page.getByTestId('bot-search-input').isVisible()).toBe(true)
          await auditControls('chat-search', {
            'bot-model': 13,
            'bot-reasoning': 13,
            'bot-search-input': 14,
            'bot-input': 15,
          })
          await page.getByTestId('bot-search-close').click()

          // 8. Knowledge search + skill editor (inline sub-view icon collapsed on mobile/narrow chat pane; model/reasoning hidden off Chat)
          const knowledgeInlineVisible = await page.getByTestId('bot-knowledge-toggle').isVisible()
          if (knowledgeInlineVisible) {
            await page.getByTestId('bot-knowledge-toggle').click()
          } else {
            await page.getByTestId('bot-menu').click()
            await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
            await page.getByTestId('bot-menu-knowledge').click()
          }
          await expect.poll(() => page.getByTestId('bot-knowledge-search').isVisible()).toBe(true)
          expect(await page.getByTestId('bot-model').count(), `${scenario.label}: model bar hidden on Knowledge`).toBe(0)
          expect(await page.getByTestId('bot-reasoning').count(), `${scenario.label}: reasoning bar hidden on Knowledge`).toBe(0)
          await auditControls('knowledge-search', {
            'bot-knowledge-search': 14,
          })

          await page.getByTestId('bot-knowledge-new-skill').click()
          await expect.poll(() => page.getByTestId('bot-skill-name').isVisible()).toBe(true)
          await auditControls('skill-editor', {
            'bot-skill-name': 14,
            'bot-skill-description': 14,
            'bot-skill-content': 14,
          })

          expect(cspErrors, `${scenario.label}: zero console CSP errors`).toEqual([])
        } finally {
          await context.close()
        }
      }
    },
    60_000,
  )

  test(
    'resizes the desktop split-pane Bots sidebar with pointer drag, keyboard controls, double-click reset, clamping, persistence, mobile hiding, and strict CSP',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-sidebar-width-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: true,
        images: true,
      }
      const now = Date.now()
      const longBotName = 'Production Release Verification Bot'
      const longBot: BotSummary = {
        id: 'long-name-bot',
        name: longBotName,
        parentBotId: null,
        groupId: null,
        about: 'Handles release checklists',
        createdAt: now - 30_000,
        updatedAt: now - 5_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: path.join(dataDir, 'bots', 'long-name-bot'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'All release checks passed.',
        lastMessageAt: now - 2_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }
      const secondBot: BotSummary = {
        ...longBot,
        id: 'second-bot',
        name: 'Triage Helper',
        homeDir: path.join(dataDir, 'bots', 'second-bot'),
        lastMessage: 'Waiting for next issue.',
        lastMessageAt: now - 10_000,
      }

      const botsById = new Map<string, BotSummary>([
        [longBot.id, longBot],
        [secondBot.id, secondBot],
      ])
      const eventBus = createEventBus({ validatePayloads: false })

      const makeDetail = (bot: BotSummary): BotDetail => ({
        bot,
        transcript: {
          ...EMPTY_TRANSCRIPT,
          items: [
            { kind: 'user', id: '1', text: `Status update for ${bot.name}?`, at: now - 8_000 },
            { kind: 'assistant', id: '2', text: 'Ready to help.', thinking: '', streaming: false, at: now - 6_000 },
          ],
        },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
      })

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [longBot, secondBot],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
          degraded: null,
        }),
        create: async () => longBot,
        update: async () => longBot,
        setAvatarImage: async () => longBot,
        removeAvatarImage: async () => longBot,
        setPinned: async () => longBot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => longBot,
        delete: async () => undefined,
        open: async (id) => makeDetail(botsById.get(id) ?? longBot),
        listMessagesPage: async (id) => {
          const d = makeDetail(botsById.get(id) ?? longBot)
          return {
            items: d.transcript.items,
            page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: d.transcript.items.length },
          }
        },
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async (id) => makeDetail(botsById.get(id) ?? longBot),
        setReasoningEffort: async (id) => makeDetail(botsById.get(id) ?? longBot),
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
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
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      const page = await context.newPage()
      const cspConsoleErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
          cspConsoleErrors.push(msg.text())
        }
      })
      await page.addInitScript(() => {
        const w = window as unknown as { __cspViolations?: string[] }
        w.__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}: ${event.blockedURI}`)
        })
      })

      const STORAGE_KEY = 'opengit.remote-web.sidebar-width'
      const getSidebarMetrics = async () =>
        page.evaluate(() => {
          const sidebar = document.querySelector('[data-testid="remote-bot-list-view"]') as HTMLElement | null
          const main = document.querySelector('.rw-main') as HTMLElement | null
          const resizer = document.querySelector('[data-testid="remote-sidebar-resizer"]') as HTMLElement | null
          const longNameEl = document.querySelector(
            '[data-testid="bot-row"][data-bot-id="long-name-bot"] .rw-bot-row__name',
          ) as HTMLElement | null
          return {
            sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
            sidebarHasInlineStyleAttr: sidebar ? sidebar.hasAttribute('style') : false,
            mainWidth: main ? Math.round(main.getBoundingClientRect().width) : 0,
            docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
            stored: window.localStorage.getItem('opengit.remote-web.sidebar-width'),
            ariaValueNow: resizer?.getAttribute('aria-valuenow') ?? null,
            ariaValueMin: resizer?.getAttribute('aria-valuemin') ?? null,
            ariaValueMax: resizer?.getAttribute('aria-valuemax') ?? null,
            longNameTitle: longNameEl?.getAttribute('title') ?? null,
            longNameOverflowing: longNameEl ? longNameEl.scrollWidth > longNameEl.clientWidth + 1 : false,
            cspViolations: ((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []).slice(),
          }
        })

      const dragResizerBy = async (deltaX: number) => {
        const box = await page.getByTestId('remote-sidebar-resizer').boundingBox()
        expect(box).not.toBeNull()
        const startX = box!.x + box!.width / 2
        const startY = box!.y + box!.height / 2
        await page.mouse.move(startX, startY)
        await page.mouse.down()
        await page.mouse.move(startX + deltaX, startY, { steps: 6 })
        await page.mouse.up()
      }

      try {
        const response = await page.goto(status.url!)
        const cspHeader = response?.headers()['content-security-policy'] ?? ''
        expect(cspHeader).toContain("style-src 'self'")
        expect(cspHeader).not.toContain('unsafe-inline')

        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
        await expect.poll(() => page.getByTestId('bot-row').count()).toBe(2)

        // Default desktop state: 320px sidebar, accessible separator, tooltip on bot name, long name initially truncated.
        const resizer = page.getByTestId('remote-sidebar-resizer')
        expect(await resizer.isVisible()).toBe(true)
        expect(await resizer.getAttribute('role')).toBe('separator')
        expect(await resizer.getAttribute('aria-orientation')).toBe('vertical')
        expect(await resizer.getAttribute('aria-label')).toBe('Resize bot list')

        const initial = await getSidebarMetrics()
        expect(initial.sidebarWidth).toBe(320)
        expect(initial.sidebarHasInlineStyleAttr).toBe(false)
        expect(initial.mainWidth).toBe(960)
        expect(initial.docOverflow).toBe(false)
        expect(initial.ariaValueMin).toBe('220')
        expect(initial.ariaValueMax).toBe('560')
        expect(initial.ariaValueNow).toBe('320')
        expect(initial.longNameTitle).toBe(longBotName)
        expect(initial.longNameOverflowing).toBe(true)

        // Drag right by +240px -> widened to 560px so the long bot name becomes fully visible.
        await dragResizerBy(240)
        const widened = await getSidebarMetrics()
        expect(widened.sidebarWidth).toBe(560)
        expect(widened.mainWidth).toBe(720)
        expect(widened.docOverflow).toBe(false)
        expect(widened.stored).toBe('560')
        expect(widened.ariaValueNow).toBe('560')
        expect(widened.longNameOverflowing).toBe(false)

        // Drag slightly left to 460px and verify persistence across bot/route navigation, reload, and logout/login.
        await dragResizerBy(-100)
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(460)
        expect((await getSidebarMetrics()).stored).toBe('460')

        await page.locator('[data-testid="bot-row"][data-bot-id="long-name-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(longBotName)
        expect((await getSidebarMetrics()).sidebarWidth).toBe(460)

        await page.locator('[data-testid="bot-row"][data-bot-id="second-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Triage Helper')
        expect((await getSidebarMetrics()).sidebarWidth).toBe(460)

        await page.reload()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Triage Helper')
        const afterReload = await getSidebarMetrics()
        expect(afterReload.sidebarWidth).toBe(460)
        expect(afterReload.ariaValueNow).toBe('460')
        expect(afterReload.stored).toBe('460')

        // Survives logout and login in the same browser profile.
        await page.getByTestId('remote-workspace-menu-toggle').click()
        await page.getByTestId('remote-logout').click()
        await expect.poll(() => page.getByTestId('remote-login-screen').isVisible()).toBe(true)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
        expect((await getSidebarMetrics()).sidebarWidth).toBe(460)

        // Drag clamping: far right clamps to 560px; far left clamps to 220px.
        await dragResizerBy(400)
        expect((await getSidebarMetrics()).sidebarWidth).toBe(560)
        expect((await getSidebarMetrics()).stored).toBe('560')

        await dragResizerBy(-500)
        expect((await getSidebarMetrics()).sidebarWidth).toBe(220)
        expect((await getSidebarMetrics()).stored).toBe('220')

        // Viewport resize clamping and restoration of preferred width.
        await dragResizerBy(320) // 220 + 320 = 540px
        expect((await getSidebarMetrics()).sidebarWidth).toBe(540)
        expect((await getSidebarMetrics()).stored).toBe('540')

        await page.setViewportSize({ width: 800, height: 800 })
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(440)
        const narrowed = await getSidebarMetrics()
        expect(narrowed.mainWidth).toBeGreaterThanOrEqual(320)
        expect(narrowed.docOverflow).toBe(false)
        expect(narrowed.ariaValueMax).toBe('440')
        expect(narrowed.ariaValueNow).toBe('440')
        // Preferred width stays preserved in localStorage while clamped to narrower window.
        expect(narrowed.stored).toBe('540')

        await page.setViewportSize({ width: 1280, height: 800 })
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(540)
        const restored = await getSidebarMetrics()
        expect(restored.ariaValueMax).toBe('560')
        expect(restored.ariaValueNow).toBe('540')

        // Double-click resets to 320px and updates persisted value.
        await resizer.dblclick()
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(320)
        const afterReset = await getSidebarMetrics()
        expect(afterReset.stored).toBe('320')
        expect(afterReset.ariaValueNow).toBe('320')

        // Keyboard controls: ArrowRight (+16), Shift+ArrowRight (+48), ArrowLeft (-16), Home (min), End (max), Enter (reset).
        await resizer.focus()
        await page.keyboard.press('ArrowRight')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(336)
        expect((await getSidebarMetrics()).ariaValueNow).toBe('336')
        expect((await getSidebarMetrics()).stored).toBe('336')

        await page.keyboard.press('Shift+ArrowRight')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(384)

        await page.keyboard.press('ArrowLeft')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(368)

        await page.keyboard.press('Home')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(220)
        expect((await getSidebarMetrics()).ariaValueNow).toBe('220')

        await page.keyboard.press('End')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(560)
        expect((await getSidebarMetrics()).ariaValueNow).toBe('560')

        await page.keyboard.press('Enter')
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(320)
        expect((await getSidebarMetrics()).stored).toBe('320')

        // Invalid / out-of-range stored values fall back cleanly to 320px.
        for (const badValue of ['not-a-number', '9999', '-40']) {
          await page.evaluate(
            ({ key, value }) => window.localStorage.setItem(key, value),
            { key: STORAGE_KEY, value: badValue },
          )
          await page.reload()
          await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
          const fallback = await getSidebarMetrics()
          expect(fallback.sidebarWidth, `fallback for ${badValue}`).toBe(320)
          expect(fallback.ariaValueNow, `aria fallback for ${badValue}`).toBe('320')
        }

        // Mobile viewport (< 768px): resizer hidden in both chat and list modes; persisted desktop width does not affect mobile layout.
        await page.evaluate((key) => window.localStorage.setItem(key, '500'), STORAGE_KEY)
        await page.reload()
        await expect.poll(async () => (await getSidebarMetrics()).sidebarWidth).toBe(500)
        await page.locator('[data-testid="bot-row"][data-bot-id="long-name-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(longBotName)

        await page.setViewportSize({ width: 390, height: 844 })
        await expect.poll(() => resizer.isVisible()).toBe(false)
        expect(await page.getByTestId('remote-bot-list-view').isVisible()).toBe(false)
        expect((await getSidebarMetrics()).mainWidth).toBe(390)
        expect((await getSidebarMetrics()).docOverflow).toBe(false)

        await page.getByTestId('bot-back').click()
        await expect.poll(() => page.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
        expect(await resizer.isVisible()).toBe(false)
        expect((await getSidebarMetrics()).sidebarWidth).toBe(390)
        expect((await getSidebarMetrics()).docOverflow).toBe(false)

        // Zero CSP violations across all resize, persistence, keyboard, and viewport flows.
        expect((await getSidebarMetrics()).cspViolations).toEqual([])
        expect(cspConsoleErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    60_000,
  )

  test(
    'adjusts and persists display zoom from list and chat views across reloads, logout/login, viewports, dialogs, and strict CSP',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-zoom-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: true,
        images: true,
      }
      const now = Date.now()
      const zoomBot: BotSummary = {
        id: 'zoom-bot',
        name: 'Display Zoom Verification Bot',
        parentBotId: null,
        groupId: null,
        about: 'Verifies display zoom across mobile and desktop layouts',
        createdAt: now - 60_000,
        updatedAt: now - 1_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: { ...defaultBotSettings(), showThinkingAndTools: true },
        mcpServers: [],
        homeDir: path.join(dataDir, 'bots', 'zoom-bot'),
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'All zoom checks ready.',
        lastMessageAt: now - 1_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }
      const secondaryBot: BotSummary = {
        ...zoomBot,
        id: 'second-zoom-bot',
        name: 'Secondary Bot',
        homeDir: path.join(dataDir, 'bots', 'second-zoom-bot'),
        lastMessage: 'Standing by.',
        lastMessageAt: now - 5_000,
      }

      const transcriptItems: AgentTranscriptItem[] = []
      for (let turn = 1; turn <= 6; turn++) {
        transcriptItems.push({
          kind: 'user',
          id: String(turn * 2 - 1),
          text: `Turn ${turn}: Check transcript legibility, scrolling, and tool layout at every zoom level.`,
          at: now - (8 - turn) * 10_000,
        })
        transcriptItems.push({
          kind: 'assistant',
          id: String(turn * 2),
          text: `Turn ${turn} response: verified responsive containers, composer visibility, and zero horizontal overflow across zoom steps.`,
          thinking: `Reasoning pass ${turn} for zoom verification.`,
          streaming: false,
          at: now - (7 - turn) * 10_000,
          thinkingDurationMs: 300,
        })
        transcriptItems.push({
          kind: 'tool',
          id: `zoom-tool-${turn}`,
          name: 'inspect_layout',
          summary: `verify viewport bounds pass ${turn}`,
          input: JSON.stringify({ turn }, null, 2),
          status: 'done',
          output: 'layout ok',
          at: now - (7 - turn) * 10_000 + 400,
          durationMs: 120,
        })
      }

      const botsById = new Map<string, BotSummary>([
        [zoomBot.id, zoomBot],
        [secondaryBot.id, secondaryBot],
      ])
      const eventBus = createEventBus({ validatePayloads: false })

      const pins = [
        {
          messageId: 2,
          botId: zoomBot.id,
          role: 'assistant' as const,
          kind: 'text' as const,
          excerpt: 'Turn 1 response: verified responsive containers',
          at: now - 60_000,
          pinnedAt: now - 30_000,
          pinnedBy: { kind: 'user' as const },
        },
      ]

      const makeDetail = (bot: BotSummary): BotDetail => ({
        bot,
        transcript: {
          ...EMPTY_TRANSCRIPT,
          busy: false,
          items: transcriptItems,
        },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins,
        counts: {
          attachments: 0,
          knowledge: 0,
          pins: pins.length,
          routines: 0,
          workflows: 0,
          activeTasks: 0,
        },
        latestPin: pins[0] ?? null,
      })

      const stubBots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [zoomBot, secondaryBot],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
          degraded: null,
        }),
        create: async () => zoomBot,
        update: async () => zoomBot,
        setAvatarImage: async () => zoomBot,
        removeAvatarImage: async () => zoomBot,
        setPinned: async () => zoomBot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => zoomBot,
        delete: async () => undefined,
        open: async (id) => makeDetail(botsById.get(id) ?? zoomBot),
        listMessagesPage: async (id) => {
          const d = makeDetail(botsById.get(id) ?? zoomBot)
          return {
            items: d.transcript.items,
            page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: d.transcript.items.length },
          }
        },
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async () => undefined,
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async (id) => makeDetail(botsById.get(id) ?? zoomBot),
        setReasoningEffort: async (id) => makeDetail(botsById.get(id) ?? zoomBot),
        answer: async () => undefined,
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
        listPinnedMessages: async () => pins,
        setMessagePinned: async () => pins,
        searchMessages: async () => [],
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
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
      const ZOOM_STORAGE_KEY = 'opengit.remote-web.zoom'

      browser = await chromium.launch({ headless: true })

      const viewports = [
        { label: 'mobile', width: 390, height: 844, isMobile: true },
        { label: 'desktop', width: 1280, height: 800, isMobile: false },
      ] as const

      for (const vp of viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
        const page = await context.newPage()
        const cspConsoleErrors: string[] = []
        page.on('console', (msg) => {
          if (msg.type() === 'error' && /Content Security Policy|CSP/i.test(msg.text())) {
            cspConsoleErrors.push(msg.text())
          }
        })
        await page.addInitScript(() => {
          const w = window as unknown as { __cspViolations?: string[] }
          w.__cspViolations = []
          document.addEventListener('securitypolicyviolation', (event) => {
            w.__cspViolations?.push(`${event.violatedDirective}: ${event.blockedURI}`)
          })
        })

        const readZoomState = async () =>
          page.evaluate(() => {
            const root = document.querySelector('.rw-root') as HTMLElement | null
            const topbar = document.querySelector('.rw-topbar') as HTMLElement | null
            return {
              dataZoom: document.documentElement.dataset.zoom ?? null,
              cssVar: document.documentElement.style.getPropertyValue('--rw-zoom').trim(),
              computedZoom: root ? parseFloat(getComputedStyle(root).zoom || '1') : 1,
              stored: window.localStorage.getItem('opengit.remote-web.zoom'),
              topbarHeight: topbar ? topbar.getBoundingClientRect().height : 0,
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              theme: document.documentElement.dataset.theme ?? null,
              cspViolations: ((window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []).slice(),
            }
          })

        const assertChatLayoutUsable = async (expectedPercent: number) => {
          const tag = `${vp.label}@${expectedPercent}%`
          const metrics = await page.evaluate(() => {
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            const composer = document.querySelector('[data-testid="bot-composer"]') as HTMLElement
            const topbar = document.querySelector('.rw-topbar--chat') as HTMLElement
            const menuBtn = document.querySelector('[data-testid="bot-menu"]') as HTMLElement
            const sendBtn = document.querySelector('[data-testid="bot-send"]') as HTMLElement
            const tools = Array.from(document.querySelectorAll('[data-testid="bot-tool"]')) as HTMLElement[]
            const tRect = transcript.getBoundingClientRect()
            const cRect = composer.getBoundingClientRect()
            const topRect = topbar.getBoundingClientRect()
            const menuRect = menuBtn.getBoundingClientRect()
            const sendRect = sendBtn.getBoundingClientRect()
            return {
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
              transcriptScrollHeight: transcript.scrollHeight,
              transcriptClientHeight: transcript.clientHeight,
              transcriptScrollWidth: transcript.scrollWidth,
              transcriptClientWidth: transcript.clientWidth,
              transcriptBottom: tRect.bottom,
              composerTop: cRect.top,
              composerBottom: cRect.bottom,
              composerRight: cRect.right,
              topbarRight: topRect.right,
              menuRight: menuRect.right,
              sendRight: sendRect.right,
              sendBottom: sendRect.bottom,
              toolHeights: tools.map((el) => ({
                height: el.getBoundingClientRect().height,
                flexShrink: getComputedStyle(el).flexShrink,
              })),
            }
          })

          expect(metrics.docScrollWidth, `${tag}: no page horizontal overflow`).toBeLessThanOrEqual(
            metrics.docClientWidth,
          )
          expect(metrics.transcriptScrollWidth, `${tag}: no transcript horizontal overflow`).toBeLessThanOrEqual(
            metrics.transcriptClientWidth,
          )
          expect(metrics.transcriptScrollHeight, `${tag}: transcript remains scrollable`).toBeGreaterThan(
            metrics.transcriptClientHeight + 50,
          )
          expect(metrics.composerTop, `${tag}: composer pinned below transcript`).toBeGreaterThanOrEqual(
            metrics.transcriptBottom - 1,
          )
          expect(metrics.composerBottom, `${tag}: composer stays within viewport`).toBeLessThanOrEqual(
            metrics.viewportHeight + 1,
          )
          expect(metrics.composerRight, `${tag}: composer stays within width`).toBeLessThanOrEqual(
            metrics.viewportWidth + 1,
          )
          expect(metrics.topbarRight, `${tag}: chat topbar stays within width`).toBeLessThanOrEqual(
            metrics.viewportWidth + 1,
          )
          expect(metrics.menuRight, `${tag}: chat menu button stays inside viewport`).toBeLessThanOrEqual(
            metrics.viewportWidth + 1,
          )
          expect(metrics.sendRight, `${tag}: send button stays inside viewport`).toBeLessThanOrEqual(
            metrics.viewportWidth + 1,
          )
          expect(metrics.sendBottom, `${tag}: send button stays inside viewport height`).toBeLessThanOrEqual(
            metrics.viewportHeight + 1,
          )
          expect(metrics.toolHeights.length, `${tag}: all tool rows rendered`).toBe(6)
          for (const tool of metrics.toolHeights) {
            expect(tool.flexShrink, `${tag}: tool row flex-shrink`).toBe('0')
            expect(tool.height, `${tag}: tool row natural height`).toBeGreaterThanOrEqual(22)
          }
        }

        try {
          const docResponse = await page.goto(status.url!)
          const cspHeader = docResponse?.headers()['content-security-policy'] ?? ''
          expect(cspHeader, `${vp.label}: strict CSP header`).toContain("style-src 'self'")
          expect(cspHeader, `${vp.label}: CSP must not allow unsafe-inline`).not.toContain('unsafe-inline')

          await page.getByTestId('remote-login-key').fill(apiKey)
          await page.getByTestId('remote-login-submit').click()
          await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)

          // Default 100% zoom state
          const base = await readZoomState()
          expect(base.dataZoom).toBe('100')
          expect(base.computedZoom).toBeCloseTo(1, 2)
          expect(base.docScrollWidth).toBeLessThanOrEqual(base.docClientWidth)

          // 1. Open zoom control from Bots list Workspace & App menu (without opening a bot)
          await page.getByTestId('remote-workspace-menu-toggle').click()
          await expect.poll(() => page.getByTestId('remote-workspace-menu').isVisible()).toBe(true)
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('100%')
          expect(await page.getByTestId('remote-zoom-reset').isDisabled()).toBe(true)

          // Increase twice -> 120%; verify readout, computed scale, visible layout growth, and localStorage
          await page.getByTestId('remote-zoom-in').click()
          await page.getByTestId('remote-zoom-in').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('120%')
          expect(await page.getByTestId('remote-zoom-reset').isDisabled()).toBe(false)
          const at120 = await readZoomState()
          expect(at120.dataZoom).toBe('120')
          expect(at120.computedZoom).toBeCloseTo(1.2, 2)
          expect(at120.stored).toBe('120')
          expect(at120.topbarHeight).toBeGreaterThan(base.topbarHeight + 4)
          expect(at120.docScrollWidth).toBeLessThanOrEqual(at120.docClientWidth)

          // Close via Escape; reopen and close via backdrop click
          await page.keyboard.press('Escape')
          await expect.poll(() => page.getByTestId('remote-workspace-menu').count()).toBe(0)
          await page.getByTestId('remote-workspace-menu-toggle').click()
          await expect.poll(() => page.getByTestId('remote-workspace-menu').isVisible()).toBe(true)
          await page.getByTestId('remote-workspace-menu').click({ position: { x: 4, y: 4 } })
          await expect.poll(() => page.getByTestId('remote-workspace-menu').count()).toBe(0)

          // Theme toggle remains independent from zoom
          const themeBefore = (await readZoomState()).theme
          await page.getByTestId('remote-workspace-menu-toggle').click()
          await page.getByTestId('remote-theme-toggle').click()
          await expect.poll(() => page.getByTestId('remote-workspace-menu').count()).toBe(0)
          const afterTheme = await readZoomState()
          expect(afterTheme.theme).not.toBe(themeBefore)
          expect(afterTheme.dataZoom).toBe('120')
          expect(afterTheme.computedZoom).toBeCloseTo(1.2, 2)

          // 2. Open bot chat and control zoom directly from chat view (without returning to list)
          await page.locator('[data-testid="bot-row"][data-bot-id="zoom-bot"] .rw-bot-row__btn').click()
          await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(zoomBot.name)
          await expect.poll(() => page.getByTestId('bot-tool').count()).toBe(6)
          await assertChatLayoutUsable(120)

          // Step up from 120% -> 130% -> 140% -> 150% via chat overflow menu
          await page.getByTestId('bot-menu').click()
          await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('120%')
          await page.getByTestId('remote-zoom-in').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('130%')
          await page.keyboard.press('Escape')
          await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
          await assertChatLayoutUsable(130)

          await page.getByTestId('bot-menu').click()
          await page.getByTestId('remote-zoom-in').click()
          await page.getByTestId('remote-zoom-in').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('150%')
          expect(await page.getByTestId('remote-zoom-in').isDisabled()).toBe(true)
          expect((await readZoomState()).computedZoom).toBeCloseTo(1.5, 2)
          await page.keyboard.press('Escape')
          await assertChatLayoutUsable(150)

          // Verify dialogs & pinned sheet stay within viewport and clickable at 150%
          await page.getByTestId('bot-pinned-bar').click()
          await expect.poll(() => page.getByTestId('bot-pinned-popover').isVisible()).toBe(true)
          const pinnedSheetBox = await page.locator('[data-testid="bot-pinned-popover"] .rw-sheet').boundingBox()
          expect(pinnedSheetBox).not.toBeNull()
          expect(pinnedSheetBox!.y).toBeGreaterThanOrEqual(-1)
          expect(pinnedSheetBox!.y + pinnedSheetBox!.height).toBeLessThanOrEqual(vp.height + 1)
          expect(pinnedSheetBox!.x + pinnedSheetBox!.width).toBeLessThanOrEqual(vp.width + 1)
          await page.getByTestId('bot-pinned-popover-close').click()
          await expect.poll(() => page.getByTestId('bot-pinned-popover').count()).toBe(0)

          // Mobile list <-> chat navigation works at 150%; desktop split pane + sidebar resize works at 150%
          if (vp.isMobile) {
            await page.getByTestId('bot-back').click()
            await expect.poll(() => page.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
            const listAt150 = await readZoomState()
            expect(listAt150.docScrollWidth).toBeLessThanOrEqual(listAt150.docClientWidth)
            await page.locator('[data-testid="bot-row"][data-bot-id="zoom-bot"] .rw-bot-row__btn').click()
            await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(zoomBot.name)
          } else {
            const resizer = page.getByTestId('remote-sidebar-resizer')
            expect(await resizer.isVisible()).toBe(true)
            const box = await resizer.boundingBox()
            expect(box).not.toBeNull()
            await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
            await page.mouse.down()
            await page.mouse.move(box!.x + box!.width / 2 + 120, box!.y + box!.height / 2, { steps: 5 })
            await page.mouse.up()
            await assertChatLayoutUsable(150)
          }

          // Reset to 100% from chat overflow menu
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('remote-zoom-reset').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('100%')
          expect(await page.getByTestId('remote-zoom-reset').isDisabled()).toBe(true)
          expect((await readZoomState()).stored).toBe('100')
          await page.keyboard.press('Escape')
          await assertChatLayoutUsable(100)

          // Step down to lower bound 80% and verify disabled state + layout usability
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('remote-zoom-out').click()
          await page.getByTestId('remote-zoom-out').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('80%')
          expect(await page.getByTestId('remote-zoom-out').isDisabled()).toBe(true)
          expect((await readZoomState()).computedZoom).toBeCloseTo(0.8, 2)
          await page.keyboard.press('Escape')
          await assertChatLayoutUsable(80)

          // 3. Persistence across reload, logout/login (applied on login screen too), and new page in same context
          await page.getByTestId('bot-menu').click()
          await page.getByTestId('remote-zoom-reset').click()
          await page.getByTestId('remote-zoom-in').click()
          await page.getByTestId('remote-zoom-in').click()
          await page.getByTestId('remote-zoom-in').click()
          expect(await page.getByTestId('remote-zoom-value').textContent()).toBe('130%')
          await page.keyboard.press('Escape')

          await page.reload()
          await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(zoomBot.name)
          const afterReload = await readZoomState()
          expect(afterReload.dataZoom).toBe('130')
          expect(afterReload.computedZoom).toBeCloseTo(1.3, 2)
          expect(afterReload.stored).toBe('130')

          // Logout -> login screen renders with persisted 130% zoom
          await page.getByTestId('bot-menu').click()
          await page.locator('[data-testid="bot-overflow-sheet"]').getByRole('button', { name: 'Sign out' }).click()
          await expect.poll(() => page.getByTestId('remote-login-screen').isVisible()).toBe(true)
          const onLogin = await readZoomState()
          expect(onLogin.dataZoom).toBe('130')
          expect(onLogin.computedZoom).toBeCloseTo(1.3, 2)
          expect(onLogin.docScrollWidth).toBeLessThanOrEqual(onLogin.docClientWidth)

          // New page in same context inherits persisted zoom immediately on load
          const secondPage = await context.newPage()
          try {
            await secondPage.goto(status.url!)
            await expect.poll(() => secondPage.getByTestId('remote-login-screen').isVisible()).toBe(true)
            const secondZoom = await secondPage.evaluate(() => ({
              dataZoom: document.documentElement.dataset.zoom ?? null,
              computedZoom: parseFloat(getComputedStyle(document.querySelector('.rw-root')!).zoom || '1'),
            }))
            expect(secondZoom.dataZoom).toBe('130')
            expect(secondZoom.computedZoom).toBeCloseTo(1.3, 2)
          } finally {
            await secondPage.close()
          }

          // Sign back in -> persisted zoom still applied
          await page.getByTestId('remote-login-key').fill(apiKey)
          await page.getByTestId('remote-login-submit').click()
          await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
          expect((await readZoomState()).dataZoom).toBe('130')

          // 4. Invalid / out-of-range stored values fall back cleanly to 100%; in-range non-step snaps cleanly
          for (const badValue of ['not-a-number', '999', '50', '-10', '120%']) {
            await page.evaluate(
              ({ key, value }) => window.localStorage.setItem(key, value),
              { key: ZOOM_STORAGE_KEY, value: badValue },
            )
            await page.reload()
            await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
            const fallback = await readZoomState()
            expect(fallback.dataZoom, `${vp.label}: fallback for ${badValue}`).toBe('100')
            expect(fallback.computedZoom, `${vp.label}: computed fallback for ${badValue}`).toBeCloseTo(1, 2)
          }

          // Non-step in-range value '125' snaps to 130% cleanly
          await page.evaluate((key) => window.localStorage.setItem(key, '125'), ZOOM_STORAGE_KEY)
          await page.reload()
          await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)
          expect((await readZoomState()).dataZoom).toBe('130')
          expect((await readZoomState()).computedZoom).toBeCloseTo(1.3, 2)

          // Zero CSP violations across all zoom flows
          expect((await readZoomState()).cspViolations).toEqual([])
          expect(cspConsoleErrors).toEqual([])
        } finally {
          await context.close()
        }
      }
    },
    90_000,
  )

  test(
    'installable PWA: manifest, icons, app-shell service worker cache boundary, offline fallback/retry, and install affordance',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-pwa-'))
      const botHomeDir = path.join(dataDir, 'bots', 'pwa-bot')
      const attachmentsDir = path.join(botHomeDir, 'attachments')
      await fs.mkdir(attachmentsDir, { recursive: true })
      const storedPngPath = path.join(attachmentsDir, '0001-pwa-photo.png')
      await fs.writeFile(storedPngPath, TINY_PNG)
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'stand-in',
        name: 'Stand-in',
        reasoning: false,
        images: true,
      }

      const secretChatText = 'PWA_SECRET_CHAT_TOKEN_NEVER_IN_CACHE'
      const pwaBot: BotSummary = {
        id: 'pwa-bot',
        name: 'PWA Assistant',
        parentBotId: null,
        groupId: null,
        about: 'Tests PWA shell caching and offline recovery.',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        model: null,
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: botHomeDir,
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: secretChatText,
        lastMessageAt: 1_700_000_001_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }

      const attachments = [
        {
          id: 'att-pwa-1',
          botId: pwaBot.id,
          messageId: 1,
          knowledgeId: null,
          storedName: '0001-pwa-photo.png',
          storedPath: storedPngPath,
          originalPath: '/tmp/original-photo.png',
          originalName: 'original-photo.png',
          mimeType: 'image/png',
          sizeBytes: TINY_PNG.length,
          kind: 'image' as const,
          extractionStatus: 'done' as const,
          extractionError: null,
          extractedText: '',
          imageDescription: 'Tiny PNG',
          hasImageDescription: true,
          createdAt: 1_700_000_001_000,
        },
      ]

      const transcriptItems: AgentTranscriptItem[] = [
        {
          kind: 'user',
          id: '1',
          text: 'Hello PWA',
          at: 1_700_000_000_500,
          attachments: [
            {
              attachmentId: 'att-pwa-1',
              name: 'original-photo.png',
              path: storedPngPath,
              mimeType: 'image/png',
              sizeBytes: TINY_PNG.length,
              attachmentKind: 'image',
              detail: 'original-photo.png',
            },
          ],
        },
        {
          kind: 'assistant',
          id: '2',
          text: secretChatText,
          thinking: '',
          streaming: false,
          at: 1_700_000_001_000,
        },
      ]

      let nextId = 3
      const promptTexts: string[] = []
      const steeredQueues: string[] = []
      const approvalAnswers: Array<{ requestId: string; answer: string }> = []
      const eventBus = createEventBus({ validatePayloads: false })

      const detail = (): BotDetail => ({
        bot: pwaBot,
        transcript: { ...EMPTY_TRANSCRIPT, items: [...transcriptItems] },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments,
        knowledge: [],
        pins: [],
      })

      const bots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [pwaBot],
          defaultModel: model,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
        }),
        create: async () => pwaBot,
        update: async () => pwaBot,
        setAvatarImage: async () => pwaBot,
        removeAvatarImage: async () => pwaBot,
        setPinned: async () => pwaBot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => pwaBot,
        delete: async () => undefined,
        open: async () => detail(),
        listMessagesPage: async () => ({
          items: detail().transcript.items,
          page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: detail().transcript.items.length },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async (_botId, text) => {
          promptTexts.push(text)
          if (promptTexts.length === 1) {
            const userId = String(nextId++)
            const userMsg: AgentTranscriptItem = {
              kind: 'user',
              id: userId,
              text,
              at: Date.now(),
            }
            transcriptItems.push(userMsg)
            eventBus.publish('bot.event', {
              botId: pwaBot.id,
              event: { type: 'user', text, messageId: userId, at: userMsg.at },
            })
            eventBus.publish('bot.event', {
              botId: pwaBot.id,
              event: {
                type: 'approval',
                requestId: 'req-pwa-1',
                toolCallId: 'tc-pwa-1',
                tool: 'bash',
                summary: 'echo pwa_reconnect_ok',
                allowAlways: true,
              },
            })
            return
          }
          eventBus.publish('bot.event', {
            botId: pwaBot.id,
            event: { type: 'queued', id: 'q-pwa-1', text, at: Date.now() },
          })
        },
        steerQueued: async (_botId, queueId) => {
          steeredQueues.push(queueId)
          eventBus.publish('bot.event', {
            botId: pwaBot.id,
            event: { type: 'queued_steering', id: queueId },
          })
        },
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10, estimatedTokensAfter: 5 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async () => detail(),
        setReasoningEffort: async () => detail(),
        answer: async (requestId, answer) => {
          approvalAnswers.push({ requestId, answer })
          eventBus.publish('bot.event', {
            botId: pwaBot.id,
            event: { type: 'approval_done', requestId, allowed: answer !== 'deny' },
          })
          const replyId = String(nextId++)
          const replyMsg: AgentTranscriptItem = {
            kind: 'assistant',
            id: replyId,
            text: 'Reconnected reply OK',
            thinking: '',
            streaming: false,
            at: Date.now(),
          }
          transcriptItems.push(replyMsg)
          eventBus.publish('bot.event', { botId: pwaBot.id, event: { type: 'text', delta: replyMsg.text } })
          eventBus.publish('bot.event', { botId: pwaBot.id, event: { type: 'message_end', messageId: replyId } })
          eventBus.publish('bot.event', { botId: pwaBot.id, event: { type: 'settled', aborted: false } })
        },
        markRead: async () => undefined,
        listAttachments: async () => ({ attachments, totalSizeBytes: TINY_PNG.length }),
        getAttachment: async (_botId, id) => attachments.find((a) => a.id === id) ?? null,
        deleteAttachment: async () => true,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not implemented')
        },
        updateRoutine: async () => {
          throw new Error('not implemented')
        },
        setRoutineEnabled: async () => {
          throw new Error('not implemented')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not implemented')
        },
        getMetricsDashboard: async () => {
          throw new Error('not implemented')
        },
        listMetricsTraces: async () => {
          throw new Error('not implemented')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      }

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots,
        getBotHomeDir: (id) => (id === pwaBot.id ? botHomeDir : null),
        eventBus,
        getProfileName: () => 'PWA',
        getTheme: () => 'dark',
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
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      const cspConsoleErrors: string[] = []
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspConsoleErrors.push(msg.text())
        }
      })
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
            `${event.violatedDirective}:${event.blockedURI}`,
          )
        })
      })

      try {
        // 1. Load `/` and verify strict CSP header, manifest link/MIME/fields, icons, and sw.js
        const docRes = await page.goto(baseUrl)
        const docCsp = docRes?.headers()['content-security-policy'] ?? ''
        expect(docCsp).toContain("script-src 'self'")
        expect(docCsp).toContain("style-src 'self'")
        expect(docCsp).not.toContain('unsafe-inline')

        const pwaMeta = await page.evaluate(async () => {
          const manifestHref = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href')
          const appleIconHref = document
            .querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')
            ?.getAttribute('href')
          const manifestRes = await fetch(manifestHref!)
          const manifestJson = await manifestRes.json()
          const swRes = await fetch('/sw.js')
          const iconChecks = await Promise.all(
            [...(manifestJson.icons as Array<{ src: string }>).map((i) => i.src), appleIconHref!].map(async (src) => {
              const r = await fetch(src)
              return { src, status: r.status, contentType: r.headers.get('content-type') }
            }),
          )
          return {
            manifestHref,
            appleIconHref,
            manifestStatus: manifestRes.status,
            manifestContentType: manifestRes.headers.get('content-type'),
            manifestJson,
            swStatus: swRes.status,
            swContentType: swRes.headers.get('content-type'),
            swCacheControl: swRes.headers.get('cache-control'),
            swCsp: swRes.headers.get('content-security-policy'),
            iconChecks,
          }
        })

        expect(pwaMeta.manifestHref).toBe('/manifest.webmanifest')
        expect(pwaMeta.appleIconHref).toBe('/icons/apple-touch-icon.png')
        expect(pwaMeta.manifestStatus).toBe(200)
        expect(pwaMeta.manifestContentType).toBe('application/manifest+json; charset=utf-8')
        expect(pwaMeta.manifestJson.id).toBe('/')
        expect(pwaMeta.manifestJson.start_url).toBe('/')
        expect(pwaMeta.manifestJson.scope).toBe('/')
        expect(pwaMeta.manifestJson.display).toBe('standalone')
        expect(pwaMeta.manifestJson.icons.some((i: { sizes: string; purpose: string }) => i.sizes === '192x192' && i.purpose === 'any')).toBe(true)
        expect(pwaMeta.manifestJson.icons.some((i: { sizes: string; purpose: string }) => i.sizes === '512x512' && i.purpose === 'any')).toBe(true)
        expect(pwaMeta.manifestJson.icons.some((i: { sizes: string; purpose: string }) => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true)
        expect(pwaMeta.swStatus).toBe(200)
        expect(pwaMeta.swContentType).toBe('text/javascript; charset=utf-8')
        expect(pwaMeta.swCacheControl).toContain('no-cache')
        expect(pwaMeta.swCacheControl).toContain('no-store')
        expect(pwaMeta.swCsp).toContain("script-src 'self'")
        for (const icon of pwaMeta.iconChecks) {
          expect(icon.status, `icon ${icon.src}`).toBe(200)
          expect(icon.contentType, `icon ${icon.src}`).toBe('image/png')
        }

        // 2. Service worker registers, installs, activates, and controls the page
        await expect
          .poll(async () =>
            page.evaluate(async () => {
              const reg = await navigator.serviceWorker.ready
              return {
                activeState: reg.active?.state ?? null,
                scope: reg.scope,
                controlled: Boolean(navigator.serviceWorker.controller),
              }
            }),
          )
          .toEqual({
            activeState: 'activated',
            scope: `${baseUrl}/`,
            controlled: true,
          })

        // 3. Sign in and visit deep link /b/pwa-bot (loading transcript + attachment content)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await expect.poll(() => page.getByTestId('remote-app-shell').isVisible()).toBe(true)

        await page.goto(`${baseUrl}/b/pwa-bot`)
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('PWA Assistant')
        await expect.poll(() => page.getByTestId('bot-transcript').textContent()).toContain(secretChatText)

        // Explicitly fetch attachment content and API endpoints while SW controls the page
        const apiCheckStatus = await page.evaluate(async () => {
          const r = await fetch('/api/bots/pwa-bot/attachments/att-pwa-1/content')
          await r.arrayBuffer()
          return r.status
        })
        expect(apiCheckStatus).toBe(200)

        // 4. Inspect Cache Storage: ONLY static shell/assets; ZERO /api/*, attachment, deep-link URLs, or chat data
        const cacheAudit = await page.evaluate(
          async ({ secretToken, key }) => {
            const cacheNames = await caches.keys()
            const urls: string[] = []
            let leakedSecret = false
            for (const name of cacheNames) {
              const cache = await caches.open(name)
              const requests = await cache.keys()
              for (const req of requests) {
                urls.push(req.url)
                const res = await cache.match(req)
                if (!res) continue
                const ct = res.headers.get('content-type') ?? ''
                if (/text|javascript|json|manifest/i.test(ct)) {
                  const text = await res.text()
                  if (text.includes(secretToken) || text.includes(key) || text.includes('PWA Assistant')) {
                    leakedSecret = true
                  }
                }
              }
            }
            return { cacheNames, urls, leakedSecret }
          },
          { secretToken: secretChatText, key: apiKey },
        )

        expect(cacheAudit.cacheNames.some((n) => n.startsWith('opengit-remote-shell-'))).toBe(true)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname === '/index.html')).toBe(true)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname === '/manifest.webmanifest')).toBe(true)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname.startsWith('/assets/'))).toBe(true)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname.startsWith('/api'))).toBe(false)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname.includes('/b/pwa-bot'))).toBe(false)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname.includes('attachments'))).toBe(false)
        expect(cacheAudit.urls.some((u) => new URL(u).pathname === '/sw.js')).toBe(false)
        expect(cacheAudit.leakedSecret).toBe(false)

        // 5. Go offline: navigation to `/` and `/b/pwa-bot` renders cached shell + unreachable screen (not login/no-key)
        await context.setOffline(true)

        await page.goto(baseUrl)
        await expect.poll(() => page.getByTestId('remote-offline-screen').isVisible()).toBe(true)
        expect(await page.getByTestId('remote-offline-screen').textContent()).toContain("Can't reach OpenGit desktop")
        expect(await page.getByTestId('remote-login-screen').count()).toBe(0)
        expect(await page.getByTestId('remote-no-key-banner').count()).toBe(0)

        await page.goto(`${baseUrl}/b/pwa-bot`)
        await expect.poll(() => page.getByTestId('remote-offline-screen').isVisible()).toBe(true)
        expect(new URL(page.url()).pathname).toBe('/b/pwa-bot')
        expect(await page.getByTestId('remote-login-screen').count()).toBe(0)
        expect(await page.getByTestId('remote-no-key-banner').count()).toBe(0)

        // Restore network but block /api/** first so we explicitly verify the Retry button stays offline then recovers
        await page.route('**/api/**', (route) => route.abort('connectionrefused'))
        await context.setOffline(false)
        await page.getByTestId('remote-offline-retry').click()
        await expect.poll(() => page.getByTestId('remote-offline-screen').isVisible()).toBe(true)

        // Unblock server and click Retry -> transitions straight back into authenticated deep-linked bot
        await page.unroute('**/api/**')
        await page.getByTestId('remote-offline-retry').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('PWA Assistant')
        expect(new URL(page.url()).pathname).toBe('/b/pwa-bot')

        // 6. Verify online chat + queue + approval flow works normally after reconnect (not served from SW cache)
        await page.getByTestId('bot-input').fill('Check reconnect flow')
        await page.getByTestId('bot-send').click()
        await expect.poll(() => page.getByTestId('bot-allow').isVisible()).toBe(true)

        // Queue a follow-up while busy and steer it
        await page.getByTestId('bot-input').fill('Queued after reconnect')
        await page.getByTestId('bot-send').click()
        await expect.poll(() => page.getByTestId('bot-queued-item').count()).toBe(1)
        await page.getByTestId('bot-queued-steer').click()
        await expect.poll(() => page.getByTestId('bot-queued-item').getAttribute('data-steering')).toBe('true')
        expect(steeredQueues).toEqual(['q-pwa-1'])

        await page.getByTestId('bot-allow').click()
        await expect.poll(() => page.getByTestId('bot-transcript').textContent()).toContain('Reconnected reply OK')
        expect(promptTexts).toEqual(['Check reconnect flow', 'Queued after reconnect'])
        expect(approvalAnswers).toEqual([{ requestId: 'req-pwa-1', answer: 'once' }])

        // 7. Install affordance: hidden by default, shown on synthetic beforeinstallprompt, hidden after prompt/appinstalled
        expect(await page.getByTestId('remote-install-btn').count()).toBe(0)
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-menu-install').count()).toBe(0)
        await page.keyboard.press('Escape')

        await page.evaluate(() => {
          ;(window as unknown as { __installPromptCalled?: number }).__installPromptCalled = 0
          const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
            prompt: () => Promise<void>
            userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
          }
          evt.prompt = async () => {
            ;(window as unknown as { __installPromptCalled?: number }).__installPromptCalled =
              ((window as unknown as { __installPromptCalled?: number }).__installPromptCalled ?? 0) + 1
          }
          evt.userChoice = Promise.resolve({ outcome: 'accepted', platform: 'web' })
          window.dispatchEvent(evt)
        })

        // Available in chat overflow menu AND list Workspace & App menu
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-menu-install').isVisible()).toBe(true)
        await page.keyboard.press('Escape')
        await page.getByTestId('bot-back').click()
        await page.getByTestId('remote-workspace-menu-toggle').click()
        await expect.poll(() => page.getByTestId('remote-install-btn').isVisible()).toBe(true)

        // Clicking Install triggers prompt() and hides the item; appinstalled keeps it hidden
        await page.getByTestId('remote-install-btn').click()
        await expect.poll(() => page.getByTestId('remote-workspace-menu').count()).toBe(0)
        expect(await page.evaluate(() => (window as unknown as { __installPromptCalled?: number }).__installPromptCalled)).toBe(1)
        await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')))
        await page.getByTestId('remote-workspace-menu-toggle').click()
        expect(await page.getByTestId('remote-install-btn').count()).toBe(0)
        await page.keyboard.press('Escape')

        // 8. Sign-out-all invalidates session and reloads do not serve stale cached API responses
        await server.api.signOutAll()
        await expect.poll(() => page.getByTestId('remote-login-screen').isVisible()).toBe(true)
        await page.reload()
        await expect.poll(() => page.getByTestId('remote-login-screen').isVisible()).toBe(true)

        // 9. Standalone display mode hides install affordance even if beforeinstallprompt fires
        const standalonePage = await context.newPage()
        try {
          await standalonePage.addInitScript(() => {
            const origMatchMedia = window.matchMedia.bind(window)
            window.matchMedia = (query: string) => {
              if (query.includes('display-mode: standalone')) {
                return {
                  matches: true,
                  media: query,
                  onchange: null,
                  addListener: () => {},
                  removeListener: () => {},
                  addEventListener: () => {},
                  removeEventListener: () => {},
                  dispatchEvent: () => false,
                } as MediaQueryList
              }
              return origMatchMedia(query)
            }
          })
          await standalonePage.goto(baseUrl)
          await standalonePage.getByTestId('remote-login-key').fill(apiKey)
          await standalonePage.getByTestId('remote-login-submit').click()
          await expect.poll(() => standalonePage.getByTestId('remote-app-shell').isVisible()).toBe(true)
          await standalonePage.evaluate(() => {
            const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
              prompt: () => Promise<void>
              userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
            }
            evt.prompt = async () => {}
            evt.userChoice = Promise.resolve({ outcome: 'dismissed', platform: 'web' })
            window.dispatchEvent(evt)
          })
          await standalonePage.getByTestId('remote-workspace-menu-toggle').click()
          expect(await standalonePage.getByTestId('remote-install-btn').count()).toBe(0)
          await standalonePage.keyboard.press('Escape')
        } finally {
          await standalonePage.close()
        }

        // 10. Zero CSP violations across all PWA/SW/offline/install flows
        const cspViolations = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(cspViolations).toEqual([])
        expect(cspConsoleErrors).toEqual([])
      } finally {
        await context.close()
      }
    },
    90_000,
  )

  test(
    'bot sections: create/rename/reorder/collapse/delete, move bots, sub-bot ownership, Pinned/Ungrouped, reload persistence, live sync, and strict CSP on mobile and desktop viewports',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-web-sections-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'standin',
        providerName: 'Stand-in',
        id: 'stand-in',
        name: 'Stand-in',
        reasoning: false,
        images: false,
      }
      const fakeBackend: AiBackend = {
        async listCatalogProviders() {
          return []
        },
        async listAvailableModels() {
          return [model]
        },
        async listChatModels() {
          return [model]
        },
        async resolveModel() {
          return model
        },
        async complete() {
          throw new Error('not implemented')
        },
        async runReadOnlyTask() {
          throw new Error('not implemented')
        },
        async syncSettings() {},
        async createChatSession() {
          throw new Error('not implemented')
        },
        shutdown() {},
      }

      const dbPath = path.join(dataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      try {
        seed.insertBot({
          id: 'bot-alpha',
          name: 'Alpha Bot',
          parentBotId: null,
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_001_000,
          about: 'Alpha about',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Alpha latest',
          lastMessageAt: 1_700_000_001_000,
          unread: 2,
        })
        seed.insertBot({
          id: 'bot-beta',
          name: 'Beta Bot',
          parentBotId: null,
          createdAt: 1_700_000_002_000,
          updatedAt: 1_700_000_002_000,
          about: 'Beta about',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Beta latest',
          lastMessageAt: 1_700_000_002_000,
          unread: 0,
        })
        seed.insertBot({
          id: 'bot-child',
          name: 'Alpha Helper',
          parentBotId: 'bot-alpha',
          createdAt: 1_700_000_003_000,
          updatedAt: 1_700_000_003_000,
          about: 'Sub-bot of Alpha',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Child update',
          lastMessageAt: 1_700_000_003_000,
          unread: 1,
        })
      } finally {
        seed.close()
      }

      const eventBus = createEventBus({ validatePayloads: false })
      const botsMgr = createBotsApi({
        dataDir: () => dataDir,
        backend: fakeBackend,
        eventBus,
      })
      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsMgr.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        eventBus,
        getProfileName: () => 'SectionsProfile',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        botsMgr.shutdown()
        eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      const cspViolations: string[] = []
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
            `${event.violatedDirective}:${event.blockedURI}`,
          )
        })
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      const groupNames = async () =>
        page.getByTestId('bot-group-name').evaluateAll((els) => els.map((el) => el.textContent?.trim() ?? ''))

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-list').waitFor()

        // 1. Flat headerless list when no sections and no pinned bots exist; sub-bots are hidden and mobile list omits row action buttons
        expect(await page.getByTestId('bot-group').count()).toBe(0)
        expect(await page.getByTestId('bot-row').count()).toBe(2)
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-child"]').count()).toBe(0)
        expect(await page.locator('.rw-bot-row__actions').count()).toBe(0)
        expect(await page.getByTestId('bot-row-move-section-btn').count()).toBe(0)
        expect(await page.getByTestId('bot-row-pin-btn').count()).toBe(0)

        // 2. Create first section via Workspace & App menu New section item and inline rename on mobile viewport
        await page.getByTestId('remote-workspace-menu-toggle').click()
        await page.getByTestId('bot-new-section').click()
        const renameInput = page.getByTestId('bot-group-rename-input')
        await renameInput.waitFor()
        await renameInput.fill('Work')
        await renameInput.press('Enter')
        await expect.poll(groupNames).toEqual(['Work', 'Ungrouped'])

        // Empty custom section displays subtle placeholder
        const workGroup = page.locator('[data-testid="bot-group"]').filter({ hasText: 'Work' })
        expect(await workGroup.getByTestId('bot-group-empty').isVisible()).toBe(true)

        // 3. Create second section from desktop/main-process side -> live SSE updates remote web immediately
        const opsGroup = await botsMgr.api.createGroup('Ops')
        await expect.poll(groupNames).toEqual(['Work', 'Ops', 'Ungrouped'])

        // 4. Reorder Ops above Work using touch-friendly section action sheet (no drag-and-drop needed on mobile)
        const opsSection = page.locator(`[data-testid="bot-group"][data-group-id="${opsGroup.id}"]`)
        await opsSection.getByTestId('bot-group-menu').click()
        await page.getByTestId('bot-group-sheet').waitFor()
        await page.getByTestId('bot-group-move-up').click()
        await expect.poll(groupNames).toEqual(['Ops', 'Work', 'Ungrouped'])

        // Verify main process persisted the new order
        const listAfterReorder = await botsMgr.api.list()
        expect(listAfterReorder.groups.map((g) => g.name)).toEqual(['Ops', 'Work'])

        // 5. Move Alpha Bot to Work via bot overflow menu -> Move to section sheet on mobile; sub-bot is collapsed under Alpha and aggregates into section unread
        const ungroupedBeforeMove = page.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]')
        // Aggregated unread on Ungrouped header includes sub-bot: Alpha (2) + Child (1) = 3, while count stays top-level (2)
        expect(await ungroupedBeforeMove.getByTestId('bot-group-count').textContent()).toBe('2')
        expect(await ungroupedBeforeMove.getByTestId('bot-group-unread').textContent()).toBe('3')

        const alphaRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]')
        await alphaRow.locator('.rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Alpha Bot')
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-move-section').click()
        await page.getByTestId('bot-move-section-sheet').waitFor()
        const workGroupId = listAfterReorder.groups.find((g) => g.name === 'Work')!.id
        await page.locator(`[data-testid="bot-move-section-option"][data-target-group-id="${workGroupId}"]`).click()
        await page.getByTestId('bot-back').click()
        await expect.poll(() => page.getByTestId('remote-bot-list-view').isVisible()).toBe(true)

        const workSection = page.locator(`[data-testid="bot-group"][data-group-id="${workGroupId}"]`)
        await expect
          .poll(async () =>
            workSection.getByTestId('bot-row').evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id'))),
          )
          .toEqual(['bot-alpha'])
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-child"]').count()).toBe(0)
        // Opening Alpha cleared Alpha's unread (2 -> 0); sub-bot unread (1) still aggregates on Work section header and collapsed parent row
        expect(await workSection.getByTestId('bot-group-count').textContent()).toBe('1')
        expect(await workSection.getByTestId('bot-group-unread').textContent()).toBe('1')

        // 6. Collapse Work and Ungrouped -> rows hidden, collapse state persists across reload while Work header retains child unread (1)
        await workSection.getByTestId('bot-group-collapse').click()
        await expect.poll(() => workSection.getAttribute('data-collapsed')).toBe('true')
        expect(await workSection.getByTestId('bot-row').count()).toBe(0)
        expect(await workSection.getByTestId('bot-group-unread').textContent()).toBe('1')

        const ungroupedSection = page.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]')
        await ungroupedSection.getByTestId('bot-group-collapse').click()
        await expect.poll(() => ungroupedSection.getAttribute('data-collapsed')).toBe('true')

        // Pin Beta from desktop/main side -> Pinned section appears at top live via SSE
        await botsMgr.api.setPinned('bot-beta', true)
        await expect.poll(groupNames).toEqual(['Pinned', 'Ops', 'Work', 'Ungrouped'])

        // Reload page and switch to desktop viewport -> all section state persists from profile DB
        await page.setViewportSize({ width: 1280, height: 800 })
        await page.reload()
        await page.getByTestId('bots-list').waitFor()
        await expect.poll(groupNames).toEqual(['Pinned', 'Ops', 'Work', 'Ungrouped'])
        expect(
          await page.locator(`[data-testid="bot-group"][data-group-id="${workGroupId}"]`).getAttribute('data-collapsed'),
        ).toBe('true')
        expect(
          await page.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]').getAttribute('data-collapsed'),
        ).toBe('true')

        // Unpin Beta -> Pinned section disappears
        await botsMgr.api.setPinned('bot-beta', false)
        await expect.poll(groupNames).toEqual(['Ops', 'Work', 'Ungrouped'])

        // Desktop viewport exposes Move to section via the unified row overflow menu while keeping sub-bots hidden
        await page.locator(`[data-testid="bot-group"][data-group-id="${workGroupId}"]`).getByTestId('bot-group-collapse').click()
        await expect
          .poll(() => page.locator(`[data-testid="bot-group"][data-group-id="${workGroupId}"]`).getAttribute('data-collapsed'))
          .toBe('false')
        await page
          .locator('[data-testid="bot-row"][data-bot-id="bot-alpha"]')
          .getByTestId('bot-row-menu-btn')
          .click()
        await page.getByTestId('bot-row-context-menu').waitFor()
        expect(await page.getByTestId('bot-context-move-section').isVisible()).toBe(true)
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-row-context-menu').count()).toBe(0)
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-child"]').count()).toBe(0)

        // 7. Delete non-empty Work section -> confirms and moves Alpha to Ungrouped without deleting bots (sub-bot remains hidden)
        await page.locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]').getByTestId('bot-group-collapse').click()
        await page.locator(`[data-testid="bot-group"][data-group-id="${workGroupId}"]`).getByTestId('bot-group-menu').click()
        await page.getByTestId('bot-group-action-delete').click()
        await page.getByRole('dialog').waitFor()
        expect(await page.getByRole('dialog').textContent()).toContain('Ungrouped')
        await page.getByRole('button', { name: 'Delete section' }).click()

        await expect.poll(groupNames).toEqual(['Ops', 'Ungrouped'])
        await expect
          .poll(async () =>
            page
              .locator('[data-testid="bot-group"][data-builtin-group="ungrouped"]')
              .getByTestId('bot-row')
              .evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id'))),
          )
          .toEqual(['bot-beta', 'bot-alpha'])
        expect((await botsMgr.api.list()).bots.some((b) => b.id === 'bot-child')).toBe(true)

        // 8. Strict CSP check: zero inline style attributes inside the Bots sidebar/sections and zero CSP violations
        const sidebarInlineStyles = await page.evaluate(
          () => document.querySelector('[data-testid="remote-bot-list-view"]')?.querySelectorAll('[style]').length ?? -1,
        )
        expect(sidebarInlineStyles).toBe(0)
        const recordedCsp = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(recordedCsp).toEqual([])
        expect(cspViolations).toEqual([])
      } finally {
        await context.close()
      }
    },
    90_000,
  )

  test(
    'supports customizable bot avatars (color, curated/custom emoji, image upload/replace/remove, reload persistence, desktop↔remote sync, mobile ≥16px inputs, and strict CSP zero inline styles)',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-avatars-e2e-'))
      const filesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-avatars-files-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))
      cleanups.push(() => fs.rm(filesDir, { recursive: true, force: true }))

      const crcTable = new Uint32Array(256)
      for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        crcTable[n] = c >>> 0
      }
      const makePng = (w: number, h: number, rgba: [number, number, number, number]) => {
        const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
        const chunk = (type: string, data: Buffer) => {
          const out = Buffer.alloc(12 + data.length)
          out.writeUInt32BE(data.length, 0)
          Buffer.from(type, 'ascii').copy(out, 4)
          data.copy(out, 8)
          let c = 0xffffffff
          for (let i = 4; i < 8 + data.length; i++) c = crcTable[(c ^ out[i]) & 0xff] ^ (c >>> 8)
          out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length)
          return out
        }
        const ihdr = Buffer.alloc(13)
        ihdr.writeUInt32BE(w, 0)
        ihdr.writeUInt32BE(h, 4)
        ihdr[8] = 8
        ihdr[9] = 6
        const scan = Buffer.alloc((w * 4 + 1) * h)
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const off = y * (w * 4 + 1) + 1 + x * 4
            scan[off] = rgba[0]
            scan[off + 1] = rgba[1]
            scan[off + 2] = rgba[2]
            scan[off + 3] = rgba[3]
          }
        }
        return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(scan)), chunk('IEND', Buffer.alloc(0))])
      }

      const png1Path = path.join(filesDir, 'remote-1.png')
      const png2Path = path.join(filesDir, 'remote-2.png')
      await fs.writeFile(png1Path, makePng(32, 32, [60, 140, 230, 255]))
      await fs.writeFile(png2Path, makePng(32, 32, [230, 100, 60, 255]))

      const fakeBackend: AiBackend = {
        async listCatalogProviders() {
          return []
        },
        async listAvailableModels() {
          return []
        },
        async listChatModels() {
          return [
            {
              provider: 'openai',
              providerName: 'OpenAI',
              id: 'gpt-4o',
              name: 'GPT-4o',
              reasoning: false,
              images: true,
            },
          ]
        },
        async resolveModel() {
          return null
        },
        async complete() {
          throw new Error('not implemented')
        },
        async runReadOnlyTask() {
          throw new Error('not implemented')
        },
        async syncSettings() {},
        async createChatSession() {
          throw new Error('not implemented')
        },
        shutdown() {},
      }

      const eventBus = createEventBus({ validatePayloads: false })
      const botsMgr = createBotsApi({
        dataDir: () => dataDir,
        backend: fakeBackend,
        eventBus,
      })
      await botsMgr.ready
      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsMgr.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        eventBus,
        getProfileName: () => 'AvatarsProfile',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        botsMgr.shutdown()
        eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      const cspViolations: string[] = []
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
            `${event.violatedDirective}:${event.blockedURI}`,
          )
        })
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-new').waitFor()

        // 1. Mobile viewport: create emoji bot with custom color + custom emoji; verify custom emoji input >=16px and zero inline styles!
        await page.getByTestId('bots-new').click()
        await page.getByTestId('bot-appearance-picker').waitFor()
        const customEmojiFontSize = await page.getByTestId('bot-avatar-custom-emoji').evaluate((el) =>
          parseFloat(getComputedStyle(el).fontSize),
        )
        expect(customEmojiFontSize).toBeGreaterThanOrEqual(16)
        expect(
          await page.evaluate(
            () => document.querySelector('[data-testid="bot-form-dialog"]')?.querySelectorAll('[style]').length ?? -1,
          ),
        ).toBe(0)

        await page.getByTestId('bot-avatar-color-pink').click()
        await page.getByTestId('bot-avatar-custom-emoji').fill('too long')
        await page.getByTestId('bot-avatar-emoji-error').waitFor()
        await page.getByTestId('bot-avatar-custom-emoji').fill('🐙')
        await expect.poll(() => page.getByTestId('bot-avatar-emoji-error').count()).toBe(0)

        await page.getByTestId('bot-dialog-name').fill('Octo')
        await page.getByTestId('bot-dialog-submit').click()
        await page.getByTestId('bot-chat-title').waitFor()

        const headerAvatar = page.locator('.rw-topbar--chat [data-testid="bot-avatar"]')
        expect(await headerAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
        expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('pink')
        expect(await headerAvatar.textContent()).toContain('🐙')

        // 2. Switch to desktop viewport, edit Octo -> upload image + change color to blue -> verify image renders over authenticated /api/bots/:id/avatar?v=...
        await page.setViewportSize({ width: 1280, height: 800 })
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-edit').click()
        await page.getByTestId('bot-appearance-picker').waitFor()
        await page.getByTestId('bot-avatar-color-blue').click()
        await page.getByTestId('bot-avatar-mode-image').click()
        await page.getByTestId('bot-avatar-image-input').setInputFiles(png1Path)
        await page.getByTestId('bot-dialog-submit').click()

        await expect.poll(() => headerAvatar.getAttribute('data-avatar-kind')).toBe('image')
        expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('blue')
        const imgSrc1 = await headerAvatar.locator('img').getAttribute('src')
        expect(imgSrc1).toMatch(/^\/api\/bots\/[^/]+\/avatar\?v=/)
        await expect.poll(() => headerAvatar.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)

        // 3. Reload persistence on Remote Web.
        await page.reload()
        await page.getByTestId('bot-chat-title').waitFor()
        expect(await headerAvatar.getAttribute('data-avatar-kind')).toBe('image')
        expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('blue')
        await expect.poll(() => headerAvatar.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)

        // 4. Desktop/main-process mutation syncs live to Remote Web via SSE!
        const listed = await botsMgr.api.list()
        const octoId = listed.bots.find((b) => b.name === 'Octo')!.id
        await botsMgr.api.update(octoId, { avatarColor: 'green', avatarEmoji: '🚀' })
        await expect.poll(() => headerAvatar.getAttribute('data-avatar-color')).toBe('green')
        expect(await headerAvatar.getAttribute('data-avatar-kind')).toBe('image')

        // 5. Replace image & remove image via Edit dialog -> verify main-process persisted changes.
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-edit').click()
        await page.getByTestId('bot-appearance-picker').waitFor()
        await page.getByTestId('bot-avatar-image-input').setInputFiles(png2Path)
        await page.getByTestId('bot-dialog-submit').click()
        await expect.poll(() => headerAvatar.locator('img').getAttribute('src')).not.toBe(imgSrc1)

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-edit').click()
        await page.getByTestId('bot-appearance-picker').waitFor()
        await page.getByTestId('bot-avatar-remove-btn').click()
        await page.getByTestId('bot-dialog-submit').click()
        await expect.poll(() => headerAvatar.getAttribute('data-avatar-kind')).toBe('emoji')
        expect(await headerAvatar.getAttribute('data-avatar-color')).toBe('green')
        expect(await headerAvatar.textContent()).toContain('🚀')

        const afterRemove = (await botsMgr.api.list()).bots.find((b) => b.id === octoId)!
        expect(afterRemove.avatarKind).toBe('emoji')
        expect(afterRemove.avatarColor).toBe('green')
        expect(afterRemove.avatarEmoji).toBe('🚀')
        expect(afterRemove.avatarImageVersion).toBeNull()

        // 6. Strict CSP check: zero inline styles inside avatar/list/chat UI and zero CSP violations.
        expect(
          await page.evaluate(() => {
            const listStyles =
              document.querySelector('[data-testid="remote-bot-list-view"]')?.querySelectorAll('[style]').length ?? 0
            const mainStyles = document.querySelector('.rw-main')?.querySelectorAll('[style]').length ?? 0
            const avatarStyles = Array.from(document.querySelectorAll('[data-testid="bot-avatar"]')).filter((el) =>
              el.hasAttribute('style'),
            ).length
            return listStyles + mainStyles + avatarStyles
          }),
        ).toBe(0)
        const recordedCsp = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(recordedCsp).toEqual([])
        expect(cspViolations).toEqual([])
      } finally {
        await context.close()
      }
    },
    90_000,
  )

  test(
    'omits right-side row action buttons on mobile Bots list while exposing Pin/Move/Edit/Delete parity in bot menu and preserving desktop split-pane row actions',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-mobile-rows-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const fakeBackend: AiBackend = {
        async listCatalogProviders() {
          return []
        },
        async listAvailableModels() {
          return []
        },
        async listChatModels() {
          return [
            {
              provider: 'openai',
              providerName: 'OpenAI',
              id: 'gpt-4o',
              name: 'GPT-4o',
              reasoning: false,
              images: false,
            },
          ]
        },
        async resolveModel() {
          return null
        },
        async complete() {
          throw new Error('not implemented')
        },
        async runReadOnlyTask() {
          throw new Error('not implemented')
        },
        async syncSettings() {},
        async createChatSession() {
          throw new Error('not implemented')
        },
        shutdown() {},
      }

      const longBotName = 'Very Long Release Automation Assistant Name For Mobile Row Width'
      const dbPath = path.join(dataDir, 'bots.sqlite')
      const seed = openBotsDb(dbPath)
      try {
        seed.insertBot({
          id: 'bot-long',
          name: longBotName,
          parentBotId: null,
          createdAt: 1_700_000_001_000,
          updatedAt: 1_700_000_001_000,
          about: 'Handles release automation',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Release pipeline ready for mobile review',
          lastMessageAt: 1_700_000_003_000,
          unread: 3,
        })
        seed.insertBot({
          id: 'bot-second',
          name: 'Second Bot',
          parentBotId: null,
          createdAt: 1_700_000_002_000,
          updatedAt: 1_700_000_002_000,
          about: 'Secondary assistant',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Second bot preview text',
          lastMessageAt: 1_700_000_002_000,
          unread: 2,
        })
        seed.insertBot({
          id: 'bot-sub',
          name: 'Sub Helper',
          parentBotId: 'bot-long',
          createdAt: 1_700_000_004_000,
          updatedAt: 1_700_000_004_000,
          about: 'Sub-bot helper',
          model: null,
          reasoningEffort: null,
          settings: defaultBotSettings(),
          piSessionFile: null,
          greeted: false,
          lastMessage: 'Sub-bot preview message',
          lastMessageAt: 1_700_000_004_000,
          unread: 1,
        })
      } finally {
        seed.close()
      }

      const eventBus = createEventBus({ validatePayloads: false })
      const botsMgr = createBotsApi({
        dataDir: () => dataDir,
        backend: fakeBackend,
        eventBus,
      })
      await botsMgr.ready
      const engGroup = await botsMgr.api.createGroup('Engineering')

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots: botsMgr.api,
        getBotHomeDir: (id) => botsMgr.getBotContext(id)?.homeDir ?? null,
        eventBus,
        getProfileName: () => 'MobileRowsProfile',
        getTheme: () => 'dark',
        webDistDir: path.join(buildDir, 'remote-web'),
        initialSettings: { enabled: true, port: 0 },
        allowEphemeralPort: true,
      })
      cleanups.push(async () => {
        await server.close()
        botsMgr.shutdown()
        eventBus.dispose()
      })

      const status = await server.start()
      const { apiKey } = await server.api.generateApiKey()
      const baseUrl = status.url!

      browser = await chromium.launch({ headless: true })
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      const cspViolations: string[] = []
      await page.addInitScript(() => {
        ;(window as unknown as { __cspViolations?: string[] }).__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          ;(window as unknown as { __cspViolations?: string[] }).__cspViolations?.push(
            `${event.violatedDirective}:${event.blockedURI}`,
          )
        })
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspViolations.push(msg.text())
        }
      })

      const rowActionTestIds = [
        'bot-row-read-btn',
        'bot-row-move-section-btn',
        'bot-row-pin-btn',
        'bot-row-edit-btn',
        'bot-row-delete-btn',
      ] as const

      try {
        await page.goto(baseUrl)
        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await page.getByTestId('bots-list').waitFor()
        await expect.poll(() => page.getByTestId('bot-row').count()).toBe(2)
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-sub"]').count()).toBe(0)

        // 1. Mobile viewport (< 768px): zero right-side row action buttons in DOM
        expect(await page.locator('.rw-bot-row__actions').count()).toBe(0)
        for (const testId of rowActionTestIds) {
          expect(await page.getByTestId(testId).count(), `mobile omits ${testId}`).toBe(0)
        }

        // 2. Mobile row uses full available width (plus leading expand toggle on parent rows), preserves metadata/indicators/tooltips, starts collapsed, and has no overflow
        const mobileMetrics = await page.evaluate((expectedLongName) => {
          const longRow = document.querySelector('[data-testid="bot-row"][data-bot-id="bot-long"]') as HTMLElement
          const longExpand = longRow.querySelector('[data-testid="bot-row-expand-toggle"]') as HTMLElement | null
          const longBtn = longRow.querySelector('.rw-bot-row__btn') as HTMLElement
          const longNameEl = longRow.querySelector('.rw-bot-row__name') as HTMLElement
          const secondRow = document.querySelector('[data-testid="bot-row"][data-bot-id="bot-second"]') as HTMLElement
          const secondBtn = secondRow.querySelector('.rw-bot-row__btn') as HTMLElement
          const subRow = document.querySelector('[data-testid="bot-row"][data-bot-id="bot-sub"]')
          return {
            docScrollWidth: document.documentElement.scrollWidth,
            docClientWidth: document.documentElement.clientWidth,
            rowWidth: longRow.getBoundingClientRect().width,
            expandWidth: longExpand?.getBoundingClientRect().width ?? 0,
            btnWidth: longBtn.getBoundingClientRect().width,
            secondRowWidth: secondRow.getBoundingClientRect().width,
            secondBtnWidth: secondBtn.getBoundingClientRect().width,
            hasAvatar: Boolean(longRow.querySelector('[data-testid="bot-avatar"]')),
            titleAttr: longNameEl.getAttribute('title'),
            expectedLongName,
            hasTime: Boolean(longRow.querySelector('.rw-bot-row__time')?.textContent?.trim()),
            previewText: longRow.querySelector('.rw-bot-row__preview')?.textContent?.trim() ?? '',
            unreadText: longRow.querySelector('[data-testid="bot-unread-badge"]')?.textContent?.trim() ?? '',
            hasSubRow: Boolean(subRow),
          }
        }, longBotName)

        expect(mobileMetrics.docScrollWidth).toBeLessThanOrEqual(mobileMetrics.docClientWidth)
        expect(mobileMetrics.expandWidth).toBeGreaterThanOrEqual(28)
        expect(mobileMetrics.btnWidth + mobileMetrics.expandWidth).toBeGreaterThanOrEqual(mobileMetrics.rowWidth - 8)
        expect(mobileMetrics.secondBtnWidth).toBeGreaterThanOrEqual(mobileMetrics.secondRowWidth - 2)
        expect(mobileMetrics.hasAvatar).toBe(true)
        expect(mobileMetrics.titleAttr).toBe(longBotName)
        expect(mobileMetrics.hasTime).toBe(true)
        expect(mobileMetrics.previewText).toContain('Release pipeline ready')
        expect(mobileMetrics.unreadText).toBe('3')
        expect(mobileMetrics.hasSubRow).toBe(false)

        // Keyboard Tab from first bot row goes directly to the next top-level row (no hidden focusable row action buttons)
        const firstRowBtn = page.getByTestId('bot-row').nth(0).locator('.rw-bot-row__btn')
        await firstRowBtn.focus()
        await page.keyboard.press('Tab')
        const focusedTestId = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null
          return {
            testId: el?.getAttribute('data-testid') ?? null,
            className: el?.className ?? '',
            rowBotId: el?.closest('[data-testid="bot-row"]')?.getAttribute('data-bot-id') ?? null,
          }
        })
        expect(focusedTestId.testId).toBeNull()
        expect(focusedTestId.className).toContain('rw-bot-row__btn')
        expect(focusedTestId.rowBotId).toBe('bot-second')

        // 3. Tapping row opens bot, clears unread, and exposes Pin/Unpin, Move to section, Edit, Delete in bot menu
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-long"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe(longBotName)
        expect((await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.unread).toBe(0)

        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-menu-pin').textContent()).toContain('Pin to top')
        expect(await page.getByTestId('bot-menu-move-section').textContent()).toContain('Move to section')
        expect(await page.getByTestId('bot-edit').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-delete').isVisible()).toBe(true)
        expect(await page.getByTestId('bot-menu-mark-read').count()).toBe(0)

        // Pin to top via menu
        await page.getByTestId('bot-menu-pin').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        await expect.poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.pinned).toBe(true)

        await page.getByTestId('bot-back').click()
        await expect.poll(() => page.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
        const pinnedSection = page.locator('[data-testid="bot-group"][data-builtin-group="pinned"]')
        expect(await pinnedSection.isVisible()).toBe(true)
        const pinnedLongRow = pinnedSection.locator('[data-testid="bot-row"][data-bot-id="bot-long"]')
        expect(await pinnedLongRow.isVisible()).toBe(true)
        expect(await pinnedLongRow.getAttribute('data-pinned')).toBe('true')
        // Redundant pin icon is omitted inside the Pinned section
        expect(await pinnedLongRow.getByTestId('bot-pin-indicator').count()).toBe(0)

        // Unpin from top via menu
        await pinnedSection.locator('[data-testid="bot-row"][data-bot-id="bot-long"] .rw-bot-row__btn').click()
        await page.getByTestId('bot-menu').click()
        expect(await page.getByTestId('bot-menu-pin').textContent()).toContain('Unpin from top')
        await page.getByTestId('bot-menu-pin').click()
        await expect.poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.pinned).toBe(false)

        // Move to section via menu: verify Escape and backdrop dismissal, then move into Engineering
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-move-section').click()
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').isVisible()).toBe(true)
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').count()).toBe(0)

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-move-section').click()
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').isVisible()).toBe(true)
        await page.getByTestId('bot-move-section-sheet').click({ position: { x: 4, y: 4 } })
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').count()).toBe(0)

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-menu-move-section').click()
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').isVisible()).toBe(true)
        await page.locator(`[data-testid="bot-move-section-option"][data-target-group-id="${engGroup.id}"]`).click()
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').count()).toBe(0)
        await expect
          .poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.groupId)
          .toBe(engGroup.id)

        await page.getByTestId('bot-back').click()
        const engSection = page.locator(`[data-testid="bot-group"][data-group-id="${engGroup.id}"]`)
        await expect
          .poll(async () =>
            engSection.getByTestId('bot-row').evaluateAll((els) => els.map((el) => el.getAttribute('data-bot-id'))),
          )
          .toEqual(['bot-long'])

        // 4. Sub-bot stays hidden from the Remote Web Bots list while remaining persisted in the channel
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-sub"]').count()).toBe(0)
        expect((await botsMgr.api.list()).bots.some((b) => b.id === 'bot-sub')).toBe(true)

        // 5. Edit and confirmed Delete via mobile bot menu (with cancel check first)
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-second"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Second Bot')
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-edit').click()
        await page.getByTestId('bot-dialog-name').fill('Second Bot Edited')
        await page.getByTestId('bot-dialog-submit').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('Second Bot Edited')

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-delete').click()
        await expect.poll(() => page.getByTestId('confirm-dialog').isVisible()).toBe(true)
        await page.getByTestId('confirm-cancel').click()
        await expect.poll(() => page.getByTestId('confirm-dialog').count()).toBe(0)
        expect(await page.getByTestId('bot-chat-title').textContent()).toBe('Second Bot Edited')

        await page.getByTestId('bot-menu').click()
        await page.getByTestId('bot-delete').click()
        await page.getByTestId('confirm-ok').click()
        await expect.poll(() => page.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
        await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

        // 6. Desktop viewport (>= 768px): split-pane list uses single row menu button (no permanent inline buttons); sub-bot stays hidden
        await page.setViewportSize({ width: 1280, height: 800 })
        const longDesktopRow = page.locator('[data-testid="bot-row"][data-bot-id="bot-long"]')

        expect(await page.locator('.rw-bot-row__actions').count()).toBe(0)
        for (const testId of rowActionTestIds) {
          expect(await page.getByTestId(testId).count(), `desktop omits permanent inline ${testId}`).toBe(0)
        }
        await expect.poll(() => longDesktopRow.getByTestId('bot-row-menu-btn').count()).toBe(1)
        expect(await page.locator('[data-testid="bot-row"][data-bot-id="bot-sub"]').count()).toBe(0)

        // Root delete confirmation explicitly states cascaded sub-bot count before cancelling
        await longDesktopRow.getByTestId('bot-row-menu-btn').click()
        await page.getByTestId('bot-row-context-menu').waitFor()
        await page.getByTestId('bot-context-delete').click()
        await expect.poll(() => page.getByTestId('confirm-dialog').isVisible()).toBe(true)
        expect(await page.getByTestId('confirm-dialog').textContent()).toContain('1 team member')
        await page.getByTestId('confirm-cancel').click()
        await expect.poll(() => page.getByTestId('confirm-dialog').count()).toBe(0)

        // Exercise desktop row pin & move-to-section via unified row menu
        await longDesktopRow.getByTestId('bot-row-menu-btn').click()
        await page.getByTestId('bot-context-pin').click()
        await expect.poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.pinned).toBe(true)
        await page.locator('[data-testid="bot-row"][data-bot-id="bot-long"]').getByTestId('bot-row-menu-btn').click()
        await page.getByTestId('bot-context-pin').click()
        await expect.poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.pinned).toBe(false)

        await page.locator('[data-testid="bot-row"][data-bot-id="bot-long"]').getByTestId('bot-row-menu-btn').click()
        await page.getByTestId('bot-context-move-section').click()
        await expect.poll(() => page.getByTestId('bot-move-section-sheet').isVisible()).toBe(true)
        await page.locator('[data-testid="bot-move-section-option"][data-target-group-id="ungrouped"]').click()
        await expect.poll(async () => (await botsMgr.api.list()).bots.find((b) => b.id === 'bot-long')?.groupId).toBeNull()

        // Resizing back to mobile viewport dynamically removes per-row menu button from the DOM
        await page.setViewportSize({ width: 390, height: 844 })
        await expect.poll(() => page.getByTestId('bot-row-menu-btn').count()).toBe(0)
        expect(await page.locator('.rw-bot-row__actions').count()).toBe(0)
        for (const testId of rowActionTestIds) {
          expect(await page.getByTestId(testId).count(), `mobile resize removes ${testId}`).toBe(0)
        }

        // 7. Strict CSP check: zero inline styles in list/main and zero CSP violations
        const inlineStyleCount = await page.evaluate(() => {
          const listStyles =
            document.querySelector('[data-testid="remote-bot-list-view"]')?.querySelectorAll('[style]').length ?? 0
          const mainStyles = document.querySelector('.rw-main')?.querySelectorAll('[style]').length ?? 0
          return listStyles + mainStyles
        })
        expect(inlineStyleCount).toBe(0)
        const recordedCsp = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(recordedCsp).toEqual([])
        expect(cspViolations).toEqual([])
      } finally {
        await context.close()
      }
    },
    90_000,
  )

  test(
    'inserts newline on mobile Enter (iOS Safari/PWA & Android) while preserving Send submission, desktop Enter-to-send, IME guards, and keyboard-open safe-area fix without CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-mobile-composer-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: false,
        images: true,
      }

      const composerBot: BotSummary = {
        id: 'composer-bot',
        name: 'Composer Bot',
        parentBotId: null,
        groupId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        about: 'Tests mobile composer Enter newline, desktop Enter submission, and keyboard safe-area behavior',
        model: { provider: model.provider, id: model.id },
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: dataDir,
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Ready to chat on mobile.',
        lastMessageAt: 1_700_000_001_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '🤖',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }

      const noModelBot: BotSummary = {
        ...composerBot,
        id: 'nomodel-bot',
        name: 'No Model Bot',
        model: null,
        resolvedModel: null,
        piSessionFile: null,
        lastMessage: '',
        lastMessageAt: null,
      }

      const transcriptItems: AgentTranscriptItem[] = Array.from({ length: 12 }, (_, idx) => ({
        kind: idx % 2 === 0 ? 'user' : 'assistant',
        id: String(idx + 1),
        text: `Message turn ${idx + 1}: verifying transcript scrolling and composer pinning above the mobile keyboard.`,
        ...(idx % 2 === 1 ? { thinking: '', streaming: false } : {}),
        at: 1_700_000_000_000 + idx * 1000,
      })) as AgentTranscriptItem[]

      let nextId = transcriptItems.length + 1
      const sentPrompts: Array<{ botId: string; text: string }> = []
      const eventBus = createEventBus({ validatePayloads: false })

      const detailFor = (botId: string): BotDetail => {
        if (botId === noModelBot.id) {
          return {
            bot: noModelBot,
            transcript: { ...EMPTY_TRANSCRIPT, items: [] },
            model: null,
            reasoningEffort: 'medium',
            models: [model],
            attachments: [],
            knowledge: [],
            pins: [],
          }
        }
        return {
          bot: composerBot,
          transcript: { ...EMPTY_TRANSCRIPT, items: [...transcriptItems] },
          model,
          reasoningEffort: 'medium',
          models: [model],
          attachments: [],
          knowledge: [],
          pins: [],
        }
      }

      const bots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [composerBot, noModelBot],
          defaultModel: null,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
        }),
        create: async () => composerBot,
        update: async () => composerBot,
        setAvatarImage: async () => composerBot,
        removeAvatarImage: async () => composerBot,
        setPinned: async () => composerBot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => composerBot,
        delete: async () => undefined,
        open: async (botId) => detailFor(botId),
        listMessagesPage: async (botId) => {
          const d = detailFor(botId)
          return {
            items: d.transcript.items,
            page: { hasMore: false, hasNewer: false, oldestMessageId: null, newestMessageId: null, loadedCount: d.transcript.items.length },
          }
        },
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async (botId, text) => {
          sentPrompts.push({ botId, text })
          const userId = String(nextId++)
          const userMsg: AgentTranscriptItem = {
            kind: 'user',
            id: userId,
            text,
            at: Date.now(),
          }
          transcriptItems.push(userMsg)
          eventBus.publish('bot.event', {
            botId,
            event: { type: 'user', text, messageId: userId, at: userMsg.at },
          })
          eventBus.publish('bot.event', {
            botId,
            event: { type: 'settled', aborted: false },
          })
        },
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async () => undefined,
        compact: async () => ({ summary: 'ok', tokensBefore: 10, estimatedTokensAfter: 5 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async (botId) => detailFor(botId),
        setReasoningEffort: async (botId) => detailFor(botId),
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not used')
        },
        updateRoutine: async () => {
          throw new Error('not used')
        },
        setRoutineEnabled: async () => {
          throw new Error('not used')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not used')
        },
        getMetricsDashboard: async () => {
          throw new Error('not used')
        },
        listMetricsTraces: async () => {
          throw new Error('not used')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      }

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots,
        getBotHomeDir: () => dataDir,
        eventBus,
        getProfileName: () => 'MobileComposerProfile',
        getTheme: () => 'dark',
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
      const baseUrl = status.url!

      const IOS_SAFARI_UA =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
      const ANDROID_CHROME_UA =
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
      const DESKTOP_CHROME_UA =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

      browser = await chromium.launch({ headless: true })

      // === Context 1: iOS Safari / standalone PWA mobile viewport ===
      const iosContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        userAgent: IOS_SAFARI_UA,
      })
      const page = await iosContext.newPage()
      const cspConsoleErrors: string[] = []
      await page.addInitScript(() => {
        const w = window as unknown as {
          __cspViolations?: string[]
          __simVv?: { height: number | null; scale: number }
        }
        w.__cspViolations = []
        w.__simVv = { height: null, scale: 1 }
        Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`)
        })
        if (window.visualViewport) {
          const vv = window.visualViewport
          Object.defineProperty(vv, 'height', {
            configurable: true,
            get: () => (w.__simVv?.height !== null && w.__simVv?.height !== undefined ? w.__simVv.height : window.innerHeight),
          })
          Object.defineProperty(vv, 'scale', {
            configurable: true,
            get: () => w.__simVv?.scale ?? 1,
          })
        }
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspConsoleErrors.push(msg.text())
        }
      })

      try {
        const docResponse = await page.goto(baseUrl)
        const cspHeader = docResponse?.headers()['content-security-policy'] ?? ''
        expect(cspHeader).toContain("style-src 'self'")
        expect(cspHeader).not.toContain('unsafe-inline')

        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await expect.poll(() => page.getByTestId('bot-row').count()).toBe(2)

        await page.locator('[data-testid="bot-row"][data-bot-id="composer-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-input').isVisible()).toBe(true)

        const input = page.getByTestId('bot-input')
        const sendBtn = page.getByTestId('bot-send')

        // 1. iOS Safari/PWA must not advertise enterKeyHint="send"
        const iosHint = await input.getAttribute('enterkeyhint')
        expect(iosHint).toBe('enter')
        expect(iosHint).not.toBe('send')

        // 2. Unmodified Enter on mobile inserts a newline and does NOT submit
        await input.focus()
        await page.keyboard.type('First iOS line')
        await page.keyboard.press('Enter')
        await page.keyboard.type('Second iOS line')
        expect(sentPrompts.length).toBe(0)
        expect(await input.inputValue()).toBe('First iOS line\nSecond iOS line')

        // 3. Shift+Enter also inserts a newline without submitting
        await page.keyboard.press('Shift+Enter')
        await page.keyboard.type('Third iOS line')
        expect(sentPrompts.length).toBe(0)
        expect(await input.inputValue()).toBe('First iOS line\nSecond iOS line\nThird iOS line')

        // 4. Active IME composition and keyCode 229 never submit on mobile
        await input.evaluate((el: HTMLTextAreaElement) => {
          el.focus()
          el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'にほんご' }))
          const composingEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
            cancelable: true,
          })
          Object.defineProperty(composingEnter, 'keyCode', { value: 13 })
          el.dispatchEvent(composingEnter)
          el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }))
          const ime229Enter = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
            cancelable: true,
          })
          Object.defineProperty(ime229Enter, 'keyCode', { value: 229 })
          Object.defineProperty(ime229Enter, 'which', { value: 229 })
          el.dispatchEvent(ime229Enter)
        })
        expect(sentPrompts.length).toBe(0)

        // 5. Pressing Send submits the multiline draft exactly once and clears draft
        await sendBtn.click()
        await expect.poll(() => sentPrompts.length).toBe(1)
        expect(sentPrompts[0]).toEqual({
          botId: 'composer-bot',
          text: 'First iOS line\nSecond iOS line\nThird iOS line',
        })
        await expect.poll(() => input.inputValue()).toBe('')

        // 6. Empty draft Enter on mobile inserts a newline without submitting; Send stays disabled for whitespace-only
        await input.focus()
        await page.keyboard.press('Enter')
        expect(sentPrompts.length).toBe(1)
        expect(await input.inputValue()).toBe('\n')
        expect(await sendBtn.isDisabled()).toBe(true)
        await input.fill('')

        // 7. No-model bot: composer disabled and Enter does not submit
        await page.getByTestId('bot-back').click()
        await page.locator('[data-testid="bot-row"][data-bot-id="nomodel-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-chat-title').textContent()).toBe('No Model Bot')
        expect(await page.getByTestId('bot-input').isDisabled()).toBe(true)
        await page.getByTestId('bot-input').evaluate((el: HTMLTextAreaElement) => {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
        expect(sentPrompts.length).toBe(1)
        expect(await page.getByTestId('bot-input').inputValue()).toBe('')

        // Return to composer-bot for keyboard-open gap & first-tap Send checks
        await page.getByTestId('bot-back').click()
        await page.locator('[data-testid="bot-row"][data-bot-id="composer-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-input').isVisible()).toBe(true)

        // 8. Keyboard-open bottom gap checks with simulated standalone PWA safe-area inset (34px)
        const setSimulatedViewport = async (height: number | null, scale = 1) => {
          await page.evaluate(
            ({ nextHeight, nextScale }) => {
              const w = window as unknown as { __simVv?: { height: number | null; scale: number } }
              w.__simVv = { height: nextHeight, scale: nextScale }
              window.visualViewport?.dispatchEvent(new Event('resize'))
            },
            { nextHeight: height, nextScale: scale },
          )
        }

        const readLayout = async () =>
          page.evaluate(() => {
            const composer = document.querySelector('[data-testid="bot-composer"]') as HTMLElement
            const transcript = document.querySelector('[data-testid="bot-transcript"]') as HTMLElement
            const cRect = composer.getBoundingClientRect()
            const tRect = transcript.getBoundingClientRect()
            return {
              keyboardOpenAttr: document.documentElement.getAttribute('data-keyboard-open'),
              composerPaddingBottom: parseFloat(getComputedStyle(composer).paddingBottom),
              composerTop: cRect.top,
              composerBottom: cRect.bottom,
              transcriptBottom: tRect.bottom,
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
              vvHeight: window.visualViewport?.height ?? window.innerHeight,
            }
          })

        await page.evaluate(() => {
          document.documentElement.style.setProperty('--rw-safe-area-bottom', '34px')
        })

        // Keyboard closed: safe-area padding (8px + 34px = 42px) remains applied
        await setSimulatedViewport(844, 1)
        const closedMetrics = await readLayout()
        expect(closedMetrics.keyboardOpenAttr).toBeNull()
        expect(closedMetrics.composerPaddingBottom).toBe(42)
        expect(Math.abs(closedMetrics.composerBottom - 844)).toBeLessThanOrEqual(1)
        expect(closedMetrics.docScrollWidth).toBeLessThanOrEqual(closedMetrics.docClientWidth)

        // Keyboard open via visualViewport shrink (844 -> 500): drop safe-area extra (8px only) & sit directly above vv bottom
        await page.getByTestId('bot-input').focus()
        await setSimulatedViewport(500, 1)
        const openMetrics = await readLayout()
        expect(openMetrics.keyboardOpenAttr).toBe('true')
        expect(openMetrics.composerPaddingBottom).toBe(8)
        expect(Math.abs(openMetrics.composerBottom - 500)).toBeLessThanOrEqual(1)
        expect(openMetrics.composerTop).toBeGreaterThanOrEqual(openMetrics.transcriptBottom - 1)
        expect(openMetrics.docScrollWidth).toBeLessThanOrEqual(openMetrics.docClientWidth)

        // First-tap Send while keyboard is open submits once and clears draft
        await page.keyboard.type('Sent with keyboard open')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(2)
        expect(sentPrompts[1]).toEqual({ botId: 'composer-bot', text: 'Sent with keyboard open' })
        await expect.poll(() => input.inputValue()).toBe('')

        // Sheet/dialog safe-area padding remains intact while keyboard-open is active
        await page.getByTestId('bot-menu').click()
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').isVisible()).toBe(true)
        const sheetPaddingBottom = await page.evaluate(() => {
          const sheet = document.querySelector('[data-testid="bot-overflow-sheet"] .rw-sheet') as HTMLElement
          return parseFloat(getComputedStyle(sheet).paddingBottom)
        })
        expect(sheetPaddingBottom).toBe(34)
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)

        // Pinch-zoom (scale > 1) must not trigger keyboard-open state
        await setSimulatedViewport(520, 1.6)
        const pinchMetrics = await readLayout()
        expect(pinchMetrics.keyboardOpenAttr).toBeNull()
        expect(pinchMetrics.composerPaddingBottom).toBe(42)

        // Keyboard closed again: safe-area padding (42px) is restored
        await setSimulatedViewport(844, 1)
        const restoredMetrics = await readLayout()
        expect(restoredMetrics.keyboardOpenAttr).toBeNull()
        expect(restoredMetrics.composerPaddingBottom).toBe(42)
        expect(Math.abs(restoredMetrics.composerBottom - 844)).toBeLessThanOrEqual(1)

        // 9. Mobile landscape (844x390): keyboard shrink (125px keyboard -> 265px visible) drops safe-area extra cleanly without overflow
        await page.setViewportSize({ width: 844, height: 390 })
        await setSimulatedViewport(390, 1)
        expect((await readLayout()).keyboardOpenAttr).toBeNull()
        await page.getByTestId('bot-input').focus()
        await setSimulatedViewport(265, 1)
        const landscapeOpen = await readLayout()
        expect(landscapeOpen.keyboardOpenAttr).toBe('true')
        expect(landscapeOpen.composerPaddingBottom).toBe(8)
        expect(Math.abs(landscapeOpen.composerBottom - 265)).toBeLessThanOrEqual(1)
        expect(landscapeOpen.composerTop).toBeGreaterThanOrEqual(landscapeOpen.transcriptBottom - 1)
        expect(landscapeOpen.docScrollWidth).toBeLessThanOrEqual(landscapeOpen.docClientWidth)
        await setSimulatedViewport(390, 1)

        // 10. Display zoom (120%) + mobile portrait keyboard-open keeps composer inside viewport without overflow
        await page.setViewportSize({ width: 390, height: 844 })
        await setSimulatedViewport(844, 1)
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('remote-zoom-in').click()
        await page.getByTestId('remote-zoom-in').click()
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)
        await page.getByTestId('bot-input').focus()
        await setSimulatedViewport(500, 1)
        const zoomedOpen = await readLayout()
        expect(zoomedOpen.keyboardOpenAttr).toBe('true')
        expect(zoomedOpen.composerPaddingBottom).toBe(8)
        expect(Math.abs(zoomedOpen.composerBottom - 500)).toBeLessThanOrEqual(1)
        expect(zoomedOpen.docScrollWidth).toBeLessThanOrEqual(zoomedOpen.docClientWidth)
        await setSimulatedViewport(844, 1)
        await page.getByTestId('bot-menu').click()
        await page.getByTestId('remote-zoom-reset').click()
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByTestId('bot-overflow-sheet').count()).toBe(0)

        // 11. Strict CSP verification on iOS mobile context
        const inlineStyleCount = await page.evaluate(() => {
          const listStyles =
            document.querySelector('[data-testid="remote-bot-list-view"]')?.querySelectorAll('[style]').length ?? 0
          const mainStyles = document.querySelector('.rw-main')?.querySelectorAll('[style]').length ?? 0
          return listStyles + mainStyles
        })
        expect(inlineStyleCount).toBe(0)
        const recordedCsp = await page.evaluate(
          () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
        )
        expect(recordedCsp).toEqual([])
        expect(cspConsoleErrors).toEqual([])
      } finally {
        await iosContext.close()
      }

      // === Context 2: Android mobile viewport ===
      const androidContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        userAgent: ANDROID_CHROME_UA,
      })
      const androidPage = await androidContext.newPage()
      const androidCspErrors: string[] = []
      await androidPage.addInitScript(() => {
        const w = window as unknown as { __cspViolations?: string[] }
        w.__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`)
        })
      })
      androidPage.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          androidCspErrors.push(msg.text())
        }
      })

      try {
        await androidPage.goto(baseUrl)
        await androidPage.getByTestId('remote-login-key').fill(apiKey)
        await androidPage.getByTestId('remote-login-submit').click()
        await expect.poll(() => androidPage.getByTestId('bot-row').count()).toBe(2)

        await androidPage.locator('[data-testid="bot-row"][data-bot-id="composer-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => androidPage.getByTestId('bot-input').isVisible()).toBe(true)

        const androidInput = androidPage.getByTestId('bot-input')
        const androidHint = await androidInput.getAttribute('enterkeyhint')
        expect(androidHint).toBe('enter')
        expect(androidHint).not.toBe('send')

        await androidInput.focus()
        await androidPage.keyboard.type('Android line 1')
        await androidPage.keyboard.press('Enter')
        await androidPage.keyboard.type('Android line 2')
        expect(sentPrompts.length).toBe(2)
        expect(await androidInput.inputValue()).toBe('Android line 1\nAndroid line 2')

        await androidPage.getByTestId('bot-send').tap()
        await expect.poll(() => sentPrompts.length).toBe(3)
        expect(sentPrompts[2]).toEqual({ botId: 'composer-bot', text: 'Android line 1\nAndroid line 2' })
        await expect.poll(() => androidInput.inputValue()).toBe('')

        const androidOverflow = await androidPage.evaluate(
          () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        )
        expect(androidOverflow).toBe(true)
        expect(
          await androidPage.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []),
        ).toEqual([])
        expect(androidCspErrors).toEqual([])
      } finally {
        await androidContext.close()
      }

      // === Context 3: Desktop viewport (wide split pane + narrow desktop browser window) ===
      const desktopContext = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        hasTouch: false,
        isMobile: false,
        userAgent: DESKTOP_CHROME_UA,
      })
      const desktopPage = await desktopContext.newPage()
      const desktopCspErrors: string[] = []
      await desktopPage.addInitScript(() => {
        const w = window as unknown as { __cspViolations?: string[] }
        w.__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`)
        })
      })
      desktopPage.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          desktopCspErrors.push(msg.text())
        }
      })

      try {
        await desktopPage.goto(baseUrl)
        await desktopPage.getByTestId('remote-login-key').fill(apiKey)
        await desktopPage.getByTestId('remote-login-submit').click()
        await expect.poll(() => desktopPage.getByTestId('bot-row').count()).toBe(2)

        await desktopPage.locator('[data-testid="bot-row"][data-bot-id="composer-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => desktopPage.getByTestId('bot-input').isVisible()).toBe(true)

        const desktopInput = desktopPage.getByTestId('bot-input')

        // Desktop keeps enterKeyHint="send"
        expect(await desktopInput.getAttribute('enterkeyhint')).toBe('send')

        // Unmodified Enter submits and clears draft without inserting a newline
        await desktopInput.fill('Hello desktop enter')
        await desktopInput.press('Enter')
        await expect.poll(() => sentPrompts.length).toBe(4)
        expect(sentPrompts[3]).toEqual({ botId: 'composer-bot', text: 'Hello desktop enter' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Stuck nativeEvent.isComposing=true outside compositionstart still submits on desktop (#140 IME fix)
        await desktopInput.fill('Desktop stuck isComposing')
        await desktopInput.evaluate((el: HTMLTextAreaElement) => {
          el.focus()
          const evt = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            isComposing: true,
            bubbles: true,
            cancelable: true,
          })
          Object.defineProperty(evt, 'keyCode', { value: 13 })
          Object.defineProperty(evt, 'which', { value: 13 })
          el.dispatchEvent(evt)
        })
        await expect.poll(() => sentPrompts.length).toBe(5)
        expect(sentPrompts[4]).toEqual({ botId: 'composer-bot', text: 'Desktop stuck isComposing' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Shift+Enter inserts a newline without submitting; subsequent Enter submits multiline draft
        await desktopInput.focus()
        await desktopPage.keyboard.type('Desktop line 1')
        await desktopPage.keyboard.press('Shift+Enter')
        await desktopPage.keyboard.type('Desktop line 2')
        expect(sentPrompts.length).toBe(5)
        expect(await desktopInput.inputValue()).toBe('Desktop line 1\nDesktop line 2')
        await desktopInput.press('Enter')
        await expect.poll(() => sentPrompts.length).toBe(6)
        expect(sentPrompts[5]).toEqual({ botId: 'composer-bot', text: 'Desktop line 1\nDesktop line 2' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Empty draft Enter on desktop neither submits nor inserts a stray newline
        await desktopInput.focus()
        await desktopInput.press('Enter')
        expect(sentPrompts.length).toBe(6)
        expect(await desktopInput.inputValue()).toBe('')

        // Active IME composition and keyCode 229 do not submit on desktop; Enter after compositionend submits
        await desktopInput.fill('にほんご')
        await desktopInput.evaluate((el: HTMLTextAreaElement) => {
          el.focus()
          el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'にほんご' }))
          const composingEnter = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
            cancelable: true,
          })
          Object.defineProperty(composingEnter, 'keyCode', { value: 13 })
          el.dispatchEvent(composingEnter)
        })
        expect(sentPrompts.length).toBe(6)
        expect(await desktopInput.inputValue()).toBe('にほんご')

        await desktopInput.evaluate((el: HTMLTextAreaElement) => {
          el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }))
          const ime229Enter = new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
            cancelable: true,
          })
          Object.defineProperty(ime229Enter, 'keyCode', { value: 229 })
          Object.defineProperty(ime229Enter, 'which', { value: 229 })
          el.dispatchEvent(ime229Enter)
        })
        expect(sentPrompts.length).toBe(6)

        await desktopInput.press('Enter')
        await expect.poll(() => sentPrompts.length).toBe(7)
        expect(sentPrompts[6]).toEqual({ botId: 'composer-bot', text: 'にほんご' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Narrow responsive desktop window (390x844, non-touch desktop browser) still submits on Enter
        await desktopPage.setViewportSize({ width: 390, height: 844 })
        expect(await desktopInput.getAttribute('enterkeyhint')).toBe('send')
        await desktopInput.fill('Narrow desktop window')
        await desktopInput.press('Enter')
        await expect.poll(() => sentPrompts.length).toBe(8)
        expect(sentPrompts[7]).toEqual({ botId: 'composer-bot', text: 'Narrow desktop window' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Desktop split pane (1280x800): no-model bot neither submits nor inserts a stray newline; keyboard-open stays inactive
        await desktopPage.setViewportSize({ width: 1280, height: 800 })
        await desktopPage.locator('[data-testid="bot-row"][data-bot-id="nomodel-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => desktopPage.getByTestId('bot-chat-title').textContent()).toBe('No Model Bot')
        expect(await desktopPage.getByTestId('bot-input').isDisabled()).toBe(true)
        await desktopPage.getByTestId('bot-input').evaluate((el: HTMLTextAreaElement) => {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        })
        expect(sentPrompts.length).toBe(8)
        expect(await desktopPage.getByTestId('bot-input').inputValue()).toBe('')

        await desktopPage.locator('[data-testid="bot-row"][data-bot-id="composer-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => desktopPage.getByTestId('bot-chat-title').textContent()).toBe('Composer Bot')
        await desktopInput.focus()
        const desktopMetrics = await desktopPage.evaluate(() => ({
          keyboardOpenAttr: document.documentElement.getAttribute('data-keyboard-open'),
          docScrollWidth: document.documentElement.scrollWidth,
          docClientWidth: document.documentElement.clientWidth,
        }))
        expect(desktopMetrics.keyboardOpenAttr).toBeNull()
        expect(desktopMetrics.docScrollWidth).toBeLessThanOrEqual(desktopMetrics.docClientWidth)
        expect(await desktopPage.getByTestId('remote-bot-list-view').isVisible()).toBe(true)
        expect(
          await desktopPage.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []),
        ).toEqual([])
        expect(desktopCspErrors).toEqual([])
      } finally {
        await desktopContext.close()
      }
    },
    90_000,
  )

  test(
    'sends on first tap while mobile keyboard is open, preserves focus/layout across composer actions, and preserves desktop click and keyboard activation without CSP violations',
    async () => {
      const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-remote-first-tap-send-e2e-'))
      cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }))

      const model: AgentModelInfo = {
        provider: 'openai',
        providerName: 'OpenAI',
        id: 'gpt-4o',
        name: 'GPT-4o',
        reasoning: false,
        images: true,
      }

      const composerBot: BotSummary = {
        id: 'first-tap-bot',
        name: 'First Tap Bot',
        parentBotId: null,
        groupId: null,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        about: 'Tests first-tap mobile Send and composer controls while keyboard is open',
        model: { provider: model.provider, id: model.id },
        resolvedModel: model,
        reasoningEffort: 'medium',
        settings: defaultBotSettings(),
        mcpServers: [],
        homeDir: dataDir,
        piSessionFile: 'chat-history.jsonl',
        greeted: true,
        lastMessage: 'Ready for first-tap testing.',
        lastMessageAt: 1_700_000_001_000,
        unread: 0,
        pinned: false,
        avatarKind: 'emoji',
        avatarColor: 'blue',
        avatarEmoji: '⚡',
        avatarImageVersion: null,
        busy: false,
        compacting: false,
        waitingApproval: false,
      }

      const transcriptItems: AgentTranscriptItem[] = [
        {
          kind: 'user',
          id: '1',
          text: 'Earlier user message to quote',
          at: 1_700_000_000_000,
        },
        {
          kind: 'assistant',
          id: '2',
          text: 'Earlier assistant reply ready for quoting.',
          thinking: '',
          streaming: false,
          at: 1_700_000_001_000,
        },
      ]

      let nextId = transcriptItems.length + 1
      let stayBusyMode = false
      const sentPrompts: Array<{
        botId: string
        text: string
        hasQuote: boolean
        quoteMessageId?: string
        attachmentNames: string[]
      }> = []
      const abortCalls: string[] = []
      const eventBus = createEventBus({ validatePayloads: false })

      const detailFor = (): BotDetail => ({
        bot: { ...composerBot },
        transcript: { ...EMPTY_TRANSCRIPT, busy: composerBot.busy, items: [...transcriptItems] },
        model,
        reasoningEffort: 'medium',
        models: [model],
        attachments: [],
        knowledge: [],
        pins: [],
      })

      const bots: CreateRemoteWebServerOptions['bots'] = {
        list: async () => ({
          bots: [{ ...composerBot }],
          defaultModel: null,
          defaultReasoningEffort: 'medium',
          groups: [],
          builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
          models: [model],
        }),
        create: async () => composerBot,
        update: async () => composerBot,
        setAvatarImage: async () => composerBot,
        removeAvatarImage: async () => composerBot,
        setPinned: async () => composerBot,
        createGroup: async () => {
          throw new Error('not used')
        },
        renameGroup: async () => {
          throw new Error('not used')
        },
        deleteGroup: async () => undefined,
        reorderGroups: async () => [],
        setGroupCollapsed: async () => undefined,
        setBotGroup: async () => composerBot,
        delete: async () => undefined,
        open: async () => detailFor(),
        listMessagesPage: async () => ({
          items: [...transcriptItems],
          page: {
            hasMore: false,
            hasNewer: false,
            oldestMessageId: null,
            newestMessageId: null,
            loadedCount: transcriptItems.length,
          },
        }),
        getMessagesAround: async () => null,
        getToolOutput: async () => null,
        prompt: async (botId, text, options) => {
          sentPrompts.push({
            botId,
            text,
            hasQuote: Boolean(options?.quote),
            quoteMessageId: options?.quote?.messageId,
            attachmentNames: (options?.attachments ?? []).map((item) =>
              'name' in item && typeof item.name === 'string'
                ? item.name
                : 'path' in item && typeof item.path === 'string'
                  ? path.basename(item.path)
                  : '',
            ),
          })
          const userId = String(nextId++)
          const userMsg: AgentTranscriptItem = {
            kind: 'user',
            id: userId,
            text,
            ...(options?.quote ? { quote: options.quote } : {}),
            at: Date.now(),
          }
          transcriptItems.push(userMsg)
          eventBus.publish('bot.event', {
            botId,
            event: { type: 'user', text, messageId: userId, at: userMsg.at, ...(options?.quote ? { quote: options.quote } : {}) },
          })
          if (stayBusyMode) {
            composerBot.busy = true
            eventBus.publish('bot.event', {
              botId,
              event: { type: 'text', delta: 'Working on it…' },
            })
          } else {
            eventBus.publish('bot.event', {
              botId,
              event: { type: 'settled', aborted: false },
            })
          }
        },
        steerQueued: async () => undefined,
        removeQueued: async () => undefined,
        abort: async (botId) => {
          abortCalls.push(botId)
          stayBusyMode = false
          composerBot.busy = false
          eventBus.publish('bot.event', {
            botId,
            event: { type: 'settled', aborted: true },
          })
        },
        compact: async () => ({ summary: 'ok', tokensBefore: 10, estimatedTokensAfter: 5 }),
        attachCliTerminal: async () => {
          throw new Error('not used')
        },
        detachCliTerminal: async () => undefined,
        writeCliTerminal: async () => undefined,
        resizeCliTerminal: async () => undefined,
        newConversation: async (botId: string) => ({ botId, clearedAt: Date.now(), deletedMessages: 0, deletedPins: 0, deletedAttachments: 0, purgedQueued: 0, previousPiSessionFile: null, previousCliSessionId: null }),
        setModel: async () => detailFor(),
        setReasoningEffort: async () => detailFor(),
        answer: async () => undefined,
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
        getTeam: async (teamId) => ({
          teamId,
          leaderBotId: teamId,
          participants: [],
          events: [],
          hasMore: false,
          oldestSeq: null,
          newestSeq: null,
          latestSeq: 0,
          totalEvents: 0,
        }),
        getAiExchange: async () => null,
        listAiExchanges: async () => [],
        listRoutines: async () => [],
        createRoutine: async () => {
          throw new Error('not used')
        },
        updateRoutine: async () => {
          throw new Error('not used')
        },
        setRoutineEnabled: async () => {
          throw new Error('not used')
        },
        deleteRoutine: async () => false,
        runRoutineNow: async () => {
          throw new Error('not used')
        },
        getMetricsDashboard: async () => {
          throw new Error('not used')
        },
        listMetricsTraces: async () => {
          throw new Error('not used')
        },
        getMetricsTraceDetail: async () => null,
        getExchangeCacheDiagnosis: async () => null,
      getToolsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      getSkillsMetricsDashboard: async () => {
        throw new Error('not used')
      },
      }

      const server = createRemoteWebServer({
        dataDir: () => dataDir,
        bots,
        getBotHomeDir: () => dataDir,
        eventBus,
        getProfileName: () => 'FirstTapProfile',
        getTheme: () => 'dark',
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
      const baseUrl = status.url!

      const IOS_SAFARI_UA =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
      const DESKTOP_CHROME_UA =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

      browser = await chromium.launch({ headless: true })

      // === Context 1: iOS Safari / standalone PWA mobile viewport ===
      const iosContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        userAgent: IOS_SAFARI_UA,
      })
      const page = await iosContext.newPage()
      const cspConsoleErrors: string[] = []
      await page.addInitScript(() => {
        const w = window as unknown as {
          __cspViolations?: string[]
          __simVv?: { height: number | null; scale: number }
        }
        w.__cspViolations = []
        w.__simVv = { height: null, scale: 1 }
        Object.defineProperty(navigator, 'standalone', { value: true, configurable: true })
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`)
        })
        if (window.visualViewport) {
          const vv = window.visualViewport
          Object.defineProperty(vv, 'height', {
            configurable: true,
            get: () => (w.__simVv?.height !== null && w.__simVv?.height !== undefined ? w.__simVv.height : window.innerHeight),
          })
          Object.defineProperty(vv, 'scale', {
            configurable: true,
            get: () => w.__simVv?.scale ?? 1,
          })
        }
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          cspConsoleErrors.push(msg.text())
        }
      })

      try {
        const docResponse = await page.goto(baseUrl)
        const cspHeader = docResponse?.headers()['content-security-policy'] ?? ''
        expect(cspHeader).toContain("style-src 'self'")
        expect(cspHeader).not.toContain('unsafe-inline')

        await page.getByTestId('remote-login-key').fill(apiKey)
        await page.getByTestId('remote-login-submit').click()
        await expect.poll(() => page.getByTestId('bot-row').count()).toBe(1)

        await page.locator('[data-testid="bot-row"][data-bot-id="first-tap-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => page.getByTestId('bot-input').isVisible()).toBe(true)

        const input = page.getByTestId('bot-input')
        const sendBtn = page.getByTestId('bot-send')

        const setSimulatedViewport = async (height: number | null, scale = 1) => {
          await page.evaluate(
            ({ nextHeight, nextScale }) => {
              const w = window as unknown as { __simVv?: { height: number | null; scale: number } }
              w.__simVv = { height: nextHeight, scale: nextScale }
              window.visualViewport?.dispatchEvent(new Event('resize'))
            },
            { nextHeight: height, nextScale: scale },
          )
        }

        const readComposerState = async () =>
          page.evaluate(() => {
            const composer = document.querySelector('[data-testid="bot-composer"]') as HTMLElement
            const textarea = document.querySelector('[data-testid="bot-input"]') as HTMLTextAreaElement
            const cRect = composer.getBoundingClientRect()
            return {
              activeIsInput: document.activeElement === textarea,
              keyboardOpenAttr: document.documentElement.getAttribute('data-keyboard-open'),
              viewportHeightVar: document.documentElement.style.getPropertyValue('--rw-viewport-height'),
              composerPaddingBottom: parseFloat(getComputedStyle(composer).paddingBottom),
              composerBottom: cRect.bottom,
              docScrollWidth: document.documentElement.scrollWidth,
              docClientWidth: document.documentElement.clientWidth,
            }
          })

        await page.evaluate(() => {
          document.documentElement.style.setProperty('--rw-safe-area-bottom', '34px')
        })

        // Open software keyboard (844 -> 500) with textarea focused
        await input.focus()
        await setSimulatedViewport(500, 1)
        const openState = await readComposerState()
        expect(openState.activeIsInput).toBe(true)
        expect(openState.keyboardOpenAttr).toBe('true')
        expect(openState.viewportHeightVar).toBe('500px')
        expect(openState.composerPaddingBottom).toBe(8)
        expect(Math.abs(openState.composerBottom - 500)).toBeLessThanOrEqual(1)

        // Track textarea blur events during first-tap Send
        await page.evaluate(() => {
          const w = window as unknown as { __inputBlurCount?: number }
          w.__inputBlurCount = 0
          const textarea = document.querySelector('[data-testid="bot-input"]') as HTMLTextAreaElement
          textarea.addEventListener('blur', () => {
            w.__inputBlurCount = (w.__inputBlurCount ?? 0) + 1
          })
        })

        // 1. First tap on Send with keyboard open submits ONCE, clears draft, does not blur textarea or collapse keyboard
        await page.keyboard.type('First tap hello')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(1)
        expect(sentPrompts[0]).toMatchObject({ botId: 'first-tap-bot', text: 'First tap hello', hasQuote: false })
        await expect.poll(() => input.inputValue()).toBe('')
        expect(await sendBtn.isDisabled()).toBe(true)

        const afterFirstTap = await readComposerState()
        expect(afterFirstTap.activeIsInput).toBe(true)
        expect(afterFirstTap.keyboardOpenAttr).toBe('true')
        expect(afterFirstTap.viewportHeightVar).toBe('500px')
        expect(afterFirstTap.composerPaddingBottom).toBe(8)
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // 2. Immediately typing a second message and tapping Send works on first tap too (no duplicate, empty stays disabled)
        await page.keyboard.type('Second tap hello')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(2)
        expect(sentPrompts[1]).toMatchObject({ botId: 'first-tap-bot', text: 'Second tap hello' })
        await expect.poll(() => input.inputValue()).toBe('')
        expect(await sendBtn.isDisabled()).toBe(true)
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // 3. Forced focusout + visualViewport expansion mid-tap (between pointerdown and click) does not shift layout before click;
        //    click still sends once, and closed-keyboard safe-area padding restores cleanly afterwards.
        await page.keyboard.type('Forced blur mid-tap')
        const midTapState = await page.evaluate(async () => {
          const send = document.querySelector('[data-testid="bot-send"]') as HTMLButtonElement
          const textarea = document.querySelector('[data-testid="bot-input"]') as HTMLTextAreaElement
          const composer = document.querySelector('[data-testid="bot-composer"]') as HTMLElement
          const w = window as unknown as { __simVv?: { height: number | null; scale: number } }

          // Begin press on Send
          send.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true, button: 0 }))
          // Simulate browser forcing blur + keyboard dismiss resize before click lands
          textarea.blur()
          w.__simVv = { height: 844, scale: 1 }
          window.visualViewport?.dispatchEvent(new Event('resize'))
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))

          const beforeClick = {
            keyboardOpenAttr: document.documentElement.getAttribute('data-keyboard-open'),
            viewportHeightVar: document.documentElement.style.getPropertyValue('--rw-viewport-height'),
            composerBottom: composer.getBoundingClientRect().bottom,
            composerPaddingBottom: parseFloat(getComputedStyle(composer).paddingBottom),
          }

          // Now finish press and dispatch click
          send.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true, button: 0 }))
          send.click()

          return beforeClick
        })
        expect(midTapState.keyboardOpenAttr).toBe('true')
        expect(midTapState.viewportHeightVar).toBe('500px')
        expect(midTapState.composerPaddingBottom).toBe(8)
        expect(Math.abs(midTapState.composerBottom - 500)).toBeLessThanOrEqual(1)

        await expect.poll(() => sentPrompts.length).toBe(3)
        expect(sentPrompts[2]).toMatchObject({ botId: 'first-tap-bot', text: 'Forced blur mid-tap' })
        await expect.poll(() => input.inputValue()).toBe('')

        // After click completes, deferred keyboard-close sync restores closed safe-area layout (42px)
        await expect.poll(async () => (await readComposerState()).keyboardOpenAttr).toBeNull()
        const settledClosed = await readComposerState()
        expect(settledClosed.composerPaddingBottom).toBe(42)
        expect(Math.abs(settledClosed.composerBottom - 844)).toBeLessThanOrEqual(1)

        // 4. Adjacent composer controls while textarea is focused and keyboard is open:
        //    Quote clear + sending with quote
        await page.locator('[data-message-id="2"] [data-testid="bot-quote-btn"]').click()
        await expect.poll(() => page.getByTestId('bot-composer-quote').isVisible()).toBe(true)
        await input.focus()
        await setSimulatedViewport(500, 1)
        await page.evaluate(() => {
          ;(window as unknown as { __inputBlurCount?: number }).__inputBlurCount = 0
        })

        // First tap on quote clear removes quote without blurring textarea or collapsing keyboard
        await page.getByTestId('bot-composer-quote-clear').tap()
        await expect.poll(() => page.getByTestId('bot-composer-quote').count()).toBe(0)
        expect((await readComposerState()).activeIsInput).toBe(true)
        expect((await readComposerState()).keyboardOpenAttr).toBe('true')
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // Quote again and send with quote on first tap
        await page.locator('[data-message-id="2"] [data-testid="bot-quote-btn"]').click()
        await expect.poll(() => page.getByTestId('bot-composer-quote').isVisible()).toBe(true)
        await input.focus()
        await page.keyboard.type('Quoted first tap')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(4)
        expect(sentPrompts[3]).toMatchObject({
          botId: 'first-tap-bot',
          text: 'Quoted first tap',
          hasQuote: true,
          quoteMessageId: '2',
        })
        await expect.poll(() => page.getByTestId('bot-composer-quote').count()).toBe(0)
        expect((await readComposerState()).activeIsInput).toBe(true)

        // 5. Attach button opens file picker on first tap; remove attachment preserves focus; attachment-only Send works on first tap
        const notePath = path.join(dataDir, 'first-tap-note.txt')
        await fs.writeFile(notePath, 'hello attachment', 'utf8')

        const [fileChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          page.getByTestId('bot-attach').tap(),
        ])
        await fileChooser.setFiles(notePath)
        await expect.poll(() => page.getByTestId('bot-attachments').isVisible()).toBe(true)

        // Refocus textarea with keyboard open and remove pending attachment on first tap without blurring
        await input.focus()
        await setSimulatedViewport(500, 1)
        await page.evaluate(() => {
          ;(window as unknown as { __inputBlurCount?: number }).__inputBlurCount = 0
        })
        await page.locator('.rw-chip__remove').tap()
        await expect.poll(() => page.getByTestId('bot-attachments').count()).toBe(0)
        expect((await readComposerState()).activeIsInput).toBe(true)
        expect((await readComposerState()).keyboardOpenAttr).toBe('true')
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // Attach again and submit attachment-only prompt on first tap
        const [fileChooser2] = await Promise.all([
          page.waitForEvent('filechooser'),
          page.getByTestId('bot-attach').tap(),
        ])
        await fileChooser2.setFiles(notePath)
        await expect.poll(() => page.getByTestId('bot-attachments').isVisible()).toBe(true)
        await input.focus()
        await setSimulatedViewport(500, 1)
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(5)
        expect(sentPrompts[4]).toMatchObject({
          botId: 'first-tap-bot',
          text: '',
          attachmentNames: ['first-tap-note.txt'],
        })
        await expect.poll(() => page.getByTestId('bot-attachments').count()).toBe(0)
        expect((await readComposerState()).activeIsInput).toBe(true)

        // 6. Busy bot: Queue label + Stop button work on first tap without losing textarea focus
        stayBusyMode = true
        await page.keyboard.type('Start busy turn')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(6)
        await expect.poll(() => page.getByTestId('bot-abort').isVisible()).toBe(true)
        expect(await sendBtn.textContent()).toContain('Queue')

        await input.focus()
        await setSimulatedViewport(500, 1)
        await page.evaluate(() => {
          ;(window as unknown as { __inputBlurCount?: number }).__inputBlurCount = 0
        })
        await page.keyboard.type('Queued while busy')
        await sendBtn.tap()
        await expect.poll(() => sentPrompts.length).toBe(7)
        expect(sentPrompts[6]).toMatchObject({ botId: 'first-tap-bot', text: 'Queued while busy' })
        expect((await readComposerState()).activeIsInput).toBe(true)
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // First tap on Stop aborts without blurring textarea or collapsing keyboard state
        await page.getByTestId('bot-abort').tap()
        await expect.poll(() => abortCalls.length).toBe(1)
        expect(abortCalls[0]).toBe('first-tap-bot')
        await expect.poll(() => page.getByTestId('bot-abort').count()).toBe(0)
        expect((await readComposerState()).activeIsInput).toBe(true)
        expect((await readComposerState()).keyboardOpenAttr).toBe('true')
        expect(await page.evaluate(() => (window as unknown as { __inputBlurCount?: number }).__inputBlurCount ?? 0)).toBe(0)

        // 7. No horizontal overflow and zero CSP violations
        const finalState = await readComposerState()
        expect(finalState.docScrollWidth).toBeLessThanOrEqual(finalState.docClientWidth)
        const inlineStyleCount = await page.evaluate(() => {
          const listStyles =
            document.querySelector('[data-testid="remote-bot-list-view"]')?.querySelectorAll('[style]').length ?? 0
          const mainStyles = document.querySelector('.rw-main')?.querySelectorAll('[style]').length ?? 0
          return listStyles + mainStyles
        })
        expect(inlineStyleCount).toBe(0)
        expect(
          await page.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []),
        ).toEqual([])
        expect(cspConsoleErrors).toEqual([])
      } finally {
        await iosContext.close()
      }

      // === Context 2: Desktop mouse click + keyboard button activation (accessibility) ===
      const desktopContext = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        hasTouch: false,
        isMobile: false,
        userAgent: DESKTOP_CHROME_UA,
      })
      const desktopPage = await desktopContext.newPage()
      const desktopCspErrors: string[] = []
      await desktopPage.addInitScript(() => {
        const w = window as unknown as { __cspViolations?: string[] }
        w.__cspViolations = []
        document.addEventListener('securitypolicyviolation', (event) => {
          w.__cspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`)
        })
      })
      desktopPage.on('console', (msg) => {
        if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
          desktopCspErrors.push(msg.text())
        }
      })

      try {
        await desktopPage.goto(baseUrl)
        await desktopPage.getByTestId('remote-login-key').fill(apiKey)
        await desktopPage.getByTestId('remote-login-submit').click()
        await expect.poll(() => desktopPage.getByTestId('bot-row').count()).toBe(1)

        await desktopPage.locator('[data-testid="bot-row"][data-bot-id="first-tap-bot"] .rw-bot-row__btn').click()
        await expect.poll(() => desktopPage.getByTestId('bot-input').isVisible()).toBe(true)

        const desktopInput = desktopPage.getByTestId('bot-input')
        const desktopSend = desktopPage.getByTestId('bot-send')

        // Desktop mouse click on Send sends once and keeps textarea focused
        await desktopInput.focus()
        await desktopPage.keyboard.type('Desktop click send')
        await desktopSend.click()
        await expect.poll(() => sentPrompts.length).toBe(8)
        expect(sentPrompts[7]).toMatchObject({ botId: 'first-tap-bot', text: 'Desktop click send' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')
        expect(
          await desktopPage.evaluate(
            () => document.activeElement === document.querySelector('[data-testid="bot-input"]'),
          ),
        ).toBe(true)

        // Keyboard focus + Enter activation on Send button sends once
        await desktopInput.fill('Desktop keyboard Enter button')
        await desktopSend.focus()
        expect(
          await desktopPage.evaluate(
            () => document.activeElement === document.querySelector('[data-testid="bot-send"]'),
          ),
        ).toBe(true)
        await desktopPage.keyboard.press('Enter')
        await expect.poll(() => sentPrompts.length).toBe(9)
        expect(sentPrompts[8]).toMatchObject({ botId: 'first-tap-bot', text: 'Desktop keyboard Enter button' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        // Keyboard focus + Space activation on Send button sends once
        await desktopInput.fill('Desktop keyboard Space button')
        await desktopSend.focus()
        await desktopPage.keyboard.press('Space')
        await expect.poll(() => sentPrompts.length).toBe(10)
        expect(sentPrompts[9]).toMatchObject({ botId: 'first-tap-bot', text: 'Desktop keyboard Space button' })
        await expect.poll(() => desktopInput.inputValue()).toBe('')

        expect(
          await desktopPage.evaluate(() => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? []),
        ).toEqual([])
        expect(desktopCspErrors).toEqual([])
      } finally {
        await desktopContext.close()
      }
    },
    90_000,
  )
})
