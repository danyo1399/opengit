import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { AI_KEY, configureAi, launchApp, releaseDataFolder, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const fn of cleanups.splice(0)) await fn()
})

interface RecordedChatRequest {
  messages: Array<{ role: string; text: string; toolCallId?: string }>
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
  const requests: RecordedChatRequest[] = []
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
        messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
      }))
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const record: RecordedChatRequest = {
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
      }
      requests.push(record)
      const rawReply = reply(record)
      const answer: Exclude<FakeAiTurnReply, string> =
        typeof rawReply === 'string' ? { type: 'text', text: rawReply } : rawReply

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (answer.type === 'tool_call') {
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
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }] })}\n\n`,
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
          choices: [{ message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function openBotsCommunicationTab(page: LaunchedApp['page']) {
  await page.getByRole('button', { name: 'Preferences' }).first().click()
  await page.getByTestId('preferences').waitFor()
  await page.getByRole('button', { name: 'Bots', exact: true }).click()
  await page.getByTestId('preferences-bots').waitFor()
  await page.getByTestId('bots-tab-communication').click()
  const panel = page.getByTestId('bots-tabpanel-communication')
  await panel.waitFor({ state: 'visible' })
  return panel
}

async function readStoredMaxHops(page: LaunchedApp['page']): Promise<number> {
  const res = (await page.evaluate(() => window.opengit.invoke('app.getSettings', []))) as {
    ok: boolean
    value: { bots: { messageMaxHops: number } }
  }
  expect(res.ok).toBe(true)
  return res.value.bots.messageMaxHops
}

describe('Bots Communication preferences & configurable hop limit E2E', () => {
  test('validates, labels unlimited (0), resets to default (5), and persists messageMaxHops across restart', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-comm-prefs-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    app = await launchApp({ userDataDir })
    let { page } = app
    await page.getByTestId('welcome-view').waitFor()

    // Fresh profile defaults messageMaxHops to 5.
    expect(await readStoredMaxHops(page)).toBe(5)

    let panel = await openBotsCommunicationTab(page)
    let input = page.getByTestId('bots-message-max-hops')
    let resetButton = page.getByTestId('bots-message-max-hops-reset')

    expect(await input.inputValue()).toBe('5')
    expect(await input.getAttribute('placeholder')).toBe('5')
    expect(await panel.textContent()).toContain('0 for unlimited')
    expect(await resetButton.isDisabled()).toBe(true)
    expect(await page.getByTestId('bots-message-max-hops-status').count()).toBe(0)

    // Invalid inputs (blank, negative, decimal, non-numeric, unsafe integer) show inline errors and cannot be saved.
    for (const invalid of ['', '   ', '-1', '5.5', 'abc', '9007199254740992']) {
      await input.fill(invalid)
      await input.press('Enter')
      await expect.poll(() => input.getAttribute('aria-invalid')).toBe('true')
      await panel.locator('.og-error-text').waitFor({ state: 'visible' })
      expect(await readStoredMaxHops(page)).toBe(5)
    }

    // Escape reverts draft back to saved value and clears error.
    await input.focus()
    await input.press('Escape')
    expect(await input.inputValue()).toBe('5')
    expect(await input.getAttribute('aria-invalid')).toBeNull()
    expect(await panel.locator('.og-error-text').count()).toBe(0)

    // Value above 5 saves and persists.
    await input.fill('12')
    await input.press('Enter')
    await expect.poll(() => readStoredMaxHops(page)).toBe(12)
    expect(await resetButton.isDisabled()).toBe(false)

    // Very large safe integer (MAX_SAFE_INTEGER) saves without clamping.
    await input.fill(String(Number.MAX_SAFE_INTEGER))
    await input.press('Enter')
    await expect.poll(() => readStoredMaxHops(page)).toBe(Number.MAX_SAFE_INTEGER)
    expect(await input.inputValue()).toBe(String(Number.MAX_SAFE_INTEGER))

    // Entering 0 saves unlimited and renders clear unlimited label.
    await input.fill('0')
    await input.press('Enter')
    await expect.poll(() => readStoredMaxHops(page)).toBe(0)
    await page.getByTestId('bots-message-max-hops-status').waitFor({ state: 'visible' })
    expect(await page.getByTestId('bots-message-max-hops-status').textContent()).toMatch(/unlimited/i)

    // Restart Electron app and verify 0 (unlimited) persists in settings.json, API, and UI.
    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    const storedAfterUnlimited = JSON.parse(await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8')) as {
      bots?: { messageMaxHops?: number }
    }
    expect(storedAfterUnlimited.bots?.messageMaxHops).toBe(0)

    app = await launchApp({ userDataDir })
    page = app.page
    await page.getByTestId('welcome-view').waitFor()
    expect(await readStoredMaxHops(page)).toBe(0)

    panel = await openBotsCommunicationTab(page)
    input = page.getByTestId('bots-message-max-hops')
    resetButton = page.getByTestId('bots-message-max-hops-reset')
    expect(await input.inputValue()).toBe('0')
    await page.getByTestId('bots-message-max-hops-status').waitFor({ state: 'visible' })
    expect(await resetButton.isDisabled()).toBe(false)

    // Reset returns to default 5, removes unlimited label, and persists across restart.
    await resetButton.click()
    await expect.poll(() => readStoredMaxHops(page)).toBe(5)
    expect(await input.inputValue()).toBe('5')
    expect(await page.getByTestId('bots-message-max-hops-status').count()).toBe(0)
    expect(await resetButton.isDisabled()).toBe(true)

    await app.close()
    app = null
    await releaseDataFolder(userDataDir)

    const storedAfterReset = JSON.parse(await fs.readFile(path.join(userDataDir, 'settings.json'), 'utf8')) as {
      bots?: { messageMaxHops?: number }
    }
    expect(storedAfterReset.bots?.messageMaxHops).toBe(5)
  })

  test('applies unlimited (0) and lowered hop limits live without restart and omits /0 in prompts', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-bots-comm-live-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const relayIds: string[] = []
    let hop7Prompt = ''
    let loweredRefusal = ''
    let relay3SeenInLoweredChain = false

    const endpoint = await startMultiTurnAi((req) => {
      const last = req.messages.at(-1)
      const isBotOriginTurn = req.lastUser.includes('[Message from bot')
      if (last?.role === 'tool') {
        if (last.text.toLowerCase().includes('depth')) {
          loweredRefusal = last.text
          if (isBotOriginTurn) {
            return {
              type: 'tool_call',
              id: `close-depth-${req.messages.length}`,
              name: 'respond_to_message',
              args: { noResponse: true },
            }
          }
          return 'Stopped at depth cap.'
        }
        if (last.text.toLowerCase().includes('closed direct message') || !isBotOriginTurn) {
          return 'Closed.'
        }
        return {
          type: 'tool_call',
          id: `close-ok-${req.messages.length}`,
          name: 'respond_to_message',
          args: { noResponse: true },
        }
      }

      const unlimitedMatch = /UNLIMITED:(\d+)/.exec(req.lastUser)
      if (unlimitedMatch) {
        const idx = Number(unlimitedMatch[1])
        if (idx === 7) {
          hop7Prompt = req.lastUser
          return {
            type: 'tool_call',
            id: 'close-hop7',
            name: 'respond_to_message',
            args: { noResponse: true },
          }
        }
        if (idx < 7 && relayIds[idx + 1]) {
          return {
            type: 'tool_call',
            id: `unlimited-hop-${idx}`,
            name: 'message_bot',
            args: { botId: relayIds[idx + 1], text: `UNLIMITED:${idx + 1}` },
          }
        }
      }

      const loweredMatch = /LOWERED:(\d+)/.exec(req.lastUser)
      if (loweredMatch) {
        const idx = Number(loweredMatch[1])
        if (idx === 3) relay3SeenInLoweredChain = true
        if (idx < 3 && relayIds[idx + 1]) {
          return {
            type: 'tool_call',
            id: `lowered-hop-${idx}`,
            name: 'message_bot',
            args: { botId: relayIds[idx + 1], text: `LOWERED:${idx + 1}` },
          }
        }
      }

      return 'Done.'
    })
    cleanups.push(() => endpoint.close())

    app = await launchApp({ userDataDir })
    const { page } = app
    await page.getByTestId('welcome-view').waitFor()
    await configureAi(page, endpoint.url, 'stand-in', 'openai', AI_KEY)

    for (let i = 0; i <= 7; i++) {
      const created = (await page.evaluate(
        (name: string) => window.opengit.invoke('bots.create', [{ name, about: 'Relay messages.' }]),
        `Relay ${i}`,
      )) as { ok: boolean; value: { id: string } }
      expect(created.ok).toBe(true)
      relayIds.push(created.value.id)
    }

    // 1. Set hop limit to 0 (unlimited) via Preferences › Bots › Communication without restarting.
    await openBotsCommunicationTab(page)
    const input = page.getByTestId('bots-message-max-hops')
    await input.fill('0')
    await input.press('Enter')
    await expect.poll(() => readStoredMaxHops(page)).toBe(0)

    await page.evaluate((id: string) => window.opengit.invoke('bots.prompt', [id, 'UNLIMITED:0']), relayIds[0])
    await expect.poll(() => hop7Prompt, { timeout: 25_000 }).toContain('hop 7')
    expect(hop7Prompt).not.toContain('hop 7/0')

    // 2. Lower hop limit live to 2 without restarting; hop 3 must be refused naming 2 without waking Relay 3.
    await input.fill('2')
    await input.press('Enter')
    await expect.poll(() => readStoredMaxHops(page)).toBe(2)

    await page.evaluate((id: string) => window.opengit.invoke('bots.prompt', [id, 'LOWERED:0']), relayIds[0])
    await expect.poll(() => loweredRefusal, { timeout: 20_000 }).toMatch(/depth limit \(2\)|maximum chain depth of 2 hops/i)
    expect(relay3SeenInLoweredChain).toBe(false)
  })
})
