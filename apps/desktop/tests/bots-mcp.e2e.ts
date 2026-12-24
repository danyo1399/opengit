import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) {
    await cleanup().catch(() => undefined)
  }
})

interface RecordedChatRequest {
  system: string
  messages: Array<{ role: string; text: string; toolCallId?: string }>
  lastUser: string
  tools: string[]
}

type FakeAiTurnReply =
  | string
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> }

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

async function startStandInAi(reply: (req: RecordedChatRequest) => FakeAiTurnReply) {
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
        tools?: Array<{ function?: { name?: string }; name?: string }>
        stream?: boolean
      }
      const msgs = (parsed.messages ?? []).map((m) => ({
        role: m.role ?? '',
        text: extractText(m.content),
        ...(m.tool_call_id ? { toolCallId: m.tool_call_id } : {}),
      }))
      const system = msgs
        .filter((m) => m.role === 'system' || m.role === 'developer')
        .map((m) => m.text)
        .join('\n')
      const userMsgs = msgs.filter((m) => m.role === 'user')
      const tools = (parsed.tools ?? [])
        .map((t) => t.function?.name ?? t.name ?? '')
        .filter((name): name is string => Boolean(name))
      const record: RecordedChatRequest = {
        system,
        messages: msgs,
        lastUser: userMsgs.at(-1)?.text ?? '',
        tools,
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
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: answer.text }, finish_reason: null }],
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
          choices: [{ index: 0, message: { role: 'assistant', content: answer.type === 'text' ? answer.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const url = `http://127.0.0.1:${address.port}/v1`
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { url, requests }
}

/** Local mock OAuth 2.1 authorization server + Streamable HTTP MCP server on loopback. */
async function startMockOAuthMcpServer() {
  const issuedToken = 'mock-oauth-access-token-98'
  const expectedAuthCode = 'mock-oauth-code-98'
  const pendingChallenges = new Map<string, { codeChallenge: string; redirectUri: string }>()
  let pingCallCount = 0

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    const baseUrl = `${reqUrl.protocol}//${reqUrl.host}`

    if (req.method === 'GET' && reqUrl.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
        }),
      )
      return
    }

    if (req.method === 'GET' && reqUrl.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }),
      )
      return
    }

    if (req.method === 'POST' && reqUrl.pathname === '/register') {
      let body = ''
      req.on('data', (chunk) => {
        body += String(chunk)
      })
      req.on('end', () => {
        const parsed = body ? (JSON.parse(body) as { redirect_uris?: string[]; client_name?: string }) : {}
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            client_id: 'mock-dcr-client',
            client_name: parsed.client_name ?? 'pi',
            redirect_uris: parsed.redirect_uris ?? [],
            token_endpoint_auth_method: 'none',
          }),
        )
      })
      return
    }

    if (req.method === 'GET' && reqUrl.pathname === '/authorize') {
      const redirectUri = reqUrl.searchParams.get('redirect_uri') ?? ''
      const state = reqUrl.searchParams.get('state') ?? ''
      const codeChallenge = reqUrl.searchParams.get('code_challenge') ?? ''
      pendingChallenges.set(expectedAuthCode, { codeChallenge, redirectUri })
      const target = new URL(redirectUri)
      target.searchParams.set('code', expectedAuthCode)
      if (state) target.searchParams.set('state', state)
      res.writeHead(302, { Location: target.href })
      res.end()
      return
    }

    if (req.method === 'POST' && reqUrl.pathname === '/token') {
      let body = ''
      req.on('data', (chunk) => {
        body += String(chunk)
      })
      req.on('end', () => {
        const params = new URLSearchParams(body)
        const code = params.get('code') ?? ''
        const verifier = params.get('code_verifier') ?? ''
        const pending = pendingChallenges.get(code)
        if (!pending) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        const computedChallenge = createHash('sha256').update(verifier).digest('base64url')
        if (pending.codeChallenge && computedChallenge !== pending.codeChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE mismatch' }))
          return
        }
        pendingChallenges.delete(code)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: issuedToken,
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        )
      })
      return
    }

    if (reqUrl.pathname === '/mcp') {
      const auth = req.headers.authorization ?? ''
      if (auth !== `Bearer ${issuedToken}`) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
        })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (req.method === 'DELETE') {
        res.writeHead(200)
        res.end()
        return
      }
      if (req.method === 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      let body = ''
      req.on('data', (chunk) => {
        body += String(chunk)
      })
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number | string; method?: string; params?: Record<string, unknown> }
        if (msg.id === undefined || msg.id === null) {
          res.writeHead(202)
          res.end()
          return
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'mock-oauth-session' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: (msg.params?.protocolVersion as string | undefined) ?? '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'mock-oauth-mcp', version: '1.0.0' },
              },
            }),
          )
          return
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [
                  {
                    name: 'ping_oauth',
                    description: 'OAuth-protected ping tool.',
                    inputSchema: { type: 'object', properties: {} },
                    annotations: { title: 'Ping OAuth', readOnlyHint: true },
                  },
                ],
              },
            }),
          )
          return
        }
        if (msg.method === 'tools/call') {
          pingCallCount++
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: `oauth-pong-${pingCallCount}` }],
              },
            }),
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      })
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    mcpUrl: `http://127.0.0.1:${address.port}/mcp`,
    issuedToken,
    getPingCallCount: () => pingCallCount,
  }
}

async function openPreferencesSection(page: Page, sectionName: string, testId: string): Promise<void> {
  const prefVisible = await page.getByTestId('preferences').isVisible().catch(() => false)
  if (!prefVisible) {
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByTestId('preferences').waitFor()
  }
  await page.getByRole('navigation', { name: 'Preferences sections' }).getByRole('button', { name: sectionName, exact: true }).click()
  await page.getByTestId(testId).waitFor()
}

async function openBotsPane(page: Page): Promise<void> {
  if (await page.getByTestId('preferences').isVisible().catch(() => false)) {
    await page.keyboard.press('ControlOrMeta+w')
    await page.getByTestId('preferences').waitFor({ state: 'hidden' })
  }
  const panelVisible = await page.getByTestId('bots-panel').isVisible().catch(() => false)
  if (!panelVisible) {
    await page.getByTestId('welcome-bots').waitFor()
    await page.getByTestId('welcome-bots').click()
    await page.getByTestId('bots-panel').waitFor()
  }
}

describe('bots MCP server support', () => {
  test('configures stdio MCP servers in Preferences, resolves secrets, runs tools in bot chat, audits mutating calls, respects opt-out/defaultForNewBots, live-reloads, and shows failing-server errors', async () => {
    const fixtureScript = path.resolve(import.meta.dirname, 'fixtures/mockMcpStdioServer.mjs')
    let turnStep = 0
    const ai = await startStandInAi((req) => {
      const toolResults = req.messages.filter((m) => m.role === 'tool')
      if (req.lastUser.includes('Run both MCP tools')) {
        if (toolResults.length === 0) {
          turnStep = 1
          return {
            type: 'tool_call',
            id: 'call_echo_1',
            name: 'mcp__mock_stdio__echo_secret',
            args: { message: 'hello-mcp' },
          }
        }
        if (toolResults.length === 1) {
          turnStep = 2
          return {
            type: 'tool_call',
            id: 'call_mutate_2',
            name: 'mcp__mock_stdio__mutate_note',
            args: { note: 'audit-me' },
          }
        }
        return `DONE: ${toolResults.map((r) => r.text).join(' || ')}`
      }
      return `TOOLS_SEEN:${req.tools.filter((t) => t.startsWith('mcp__')).join(',') || 'none'}`
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mcp-e2e-'))
    cleanups.push(async () => {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
    })

    app = await launchApp({ userDataDir })
    const { page } = app
    await configureAi(page, ai.url, 'stand-in')

    // 1. Add a managed secret in Preferences › Secrets.
    await openPreferencesSection(page, 'Secrets', 'preferences-secrets')
    await page.getByTestId('secrets-add').click()
    const addSecretDialog = page.getByRole('dialog', { name: 'Add secret' })
    await addSecretDialog.waitFor()
    await addSecretDialog.getByLabel('Name').fill('MOCK_MCP_TOKEN')
    await addSecretDialog.getByLabel('Value').fill('secret-token-e2e-98')
    await addSecretDialog.getByRole('button', { name: 'Save secret' }).click()
    await addSecretDialog.waitFor({ state: 'hidden' })

    // 2. Configure working stdio MCP server + failing stdio MCP server in Preferences › MCP.
    await openPreferencesSection(page, 'MCP', 'preferences-mcp')
    await page.getByTestId('mcp-empty').waitFor()

    await page.getByTestId('mcp-add-server').click()
    const editor = page.getByTestId('mcp-server-editor-dialog')
    await editor.waitFor()
    await editor.getByTestId('mcp-editor-name').fill('mock-stdio')
    await editor.getByTestId('mcp-editor-command').fill(process.execPath)
    await editor.getByTestId('mcp-editor-args').fill(fixtureScript)
    await editor.getByTestId('mcp-editor-env-add').click()
    await editor.getByTestId('mcp-editor-env-key').fill('TEST_SECRET_VALUE')
    await editor.getByTestId('mcp-editor-env-value').fill('${secret:MOCK_MCP_TOKEN}')
    await editor.getByTestId('mcp-editor-save').click()
    await editor.waitFor({ state: 'hidden' })

    const goodRow = page.locator('[data-testid="mcp-server-row"][data-mcp-server="mock-stdio"]')
    await goodRow.waitFor()
    await goodRow.getByTestId('mcp-server-test').click()
    await expect
      .poll(async () => (await goodRow.getByTestId('mcp-server-status').textContent()) ?? '', { timeout: 15_000 })
      .toContain('Connected · 3 tools')

    // Add a failing stdio server and verify Test connection shows Error + stderr tail.
    await page.getByTestId('mcp-add-server').click()
    await editor.waitFor()
    await editor.getByTestId('mcp-editor-name').fill('broken-stdio')
    await editor.getByTestId('mcp-editor-command').fill(process.execPath)
    await editor.getByTestId('mcp-editor-args').fill(`${fixtureScript}\n--fail`)
    await editor.getByLabel('Include by default for new bots').uncheck()
    await editor.getByTestId('mcp-editor-save').click()
    await editor.waitFor({ state: 'hidden' })

    const brokenRow = page.locator('[data-testid="mcp-server-row"][data-mcp-server="broken-stdio"]')
    await brokenRow.waitFor()
    await brokenRow.getByTestId('mcp-server-test').click()
    await expect
      .poll(async () => (await brokenRow.getByTestId('mcp-server-status').textContent()) ?? '', { timeout: 15_000 })
      .toContain('Error')
    await expect
      .poll(async () => (await brokenRow.getByTestId('mcp-server-error').textContent()) ?? '', { timeout: 10_000 })
      .toContain('fatal: mock stdio startup failure')

    // Confirm mcp.json on disk keeps `${secret:MOCK_MCP_TOKEN}` placeholder and strips opengit metadata.
    const rawMcpDisk = await fs.readFile(path.join(userDataDir, 'agent-runtime', 'mcp.json'), 'utf8')
    expect(rawMcpDisk).toContain('${secret:MOCK_MCP_TOKEN}')
    expect(rawMcpDisk).not.toContain('secret-token-e2e-98')
    expect(rawMcpDisk).not.toContain('defaultForNewBots')

    // 3. Create a bot and verify `mock-stdio` is pre-checked while `broken-stdio` (defaultForNewBots off) is unchecked.
    await openBotsPane(page)
    await page.getByTestId('bots-new').click()
    const createDialog = page.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    expect(await createDialog.getByTestId('bot-mcp-server-mock-stdio').isChecked()).toBe(true)
    expect(await createDialog.getByTestId('bot-mcp-server-broken-stdio').isChecked()).toBe(false)
    await createDialog.getByLabel('Name').fill('MCP Bot')
    await createDialog.getByLabel('Profile').fill('Use MCP tools.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('MCP Bot').waitFor()

    // 4. Send prompt; bot invokes both read-only (with resolved secret) and mutating MCP tools without approval prompts.
    await page.getByTestId('bot-input').fill('Run both MCP tools')
    await page.getByTestId('bot-input').press('Enter')
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'DONE:' })
      .waitFor({ timeout: 20_000 })

    const assistantText = (await page.getByTestId('bot-message-assistant').last().textContent()) ?? ''
    expect(turnStep).toBe(2)
    expect(assistantText).toContain('echo:hello-mcp|secret:secret-token-e2e-98')
    expect(assistantText).toContain('mutated:audit-me')

    // Verify activity log recorded mutating `mutate_note` but NOT read-only `echo_secret`.
    const botActivity = await page.evaluate(async () => {
      const res = await window.opengit.invoke<Array<{ label: string; detail: string }>>('app.activityLog', ['bot'])
      return res.ok ? res.value : []
    })
    expect(botActivity.some((entry) => entry.label.includes('mock-stdio/mutate_note'))).toBe(true)
    expect(botActivity.some((entry) => entry.label.includes('mock-stdio/echo_secret'))).toBe(false)

    // 5. Per-bot opt-out + live reload: uncheck `mock-stdio` in Edit bot without restarting.
    await page.getByTestId('bot-edit').click()
    const editDialog = page.getByRole('dialog', { name: 'Edit bot' })
    await editDialog.waitFor()
    await editDialog.getByTestId('bot-mcp-server-mock-stdio').uncheck()
    await editDialog.getByRole('button', { name: 'Save changes' }).click()
    await editDialog.waitFor({ state: 'hidden' })

    await page.getByTestId('bot-input').fill('Check available MCP tools')
    await page.getByTestId('bot-input').press('Enter')
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'TOOLS_SEEN:none' })
      .waitFor({ timeout: 20_000 })

    // 6. Turning `defaultForNewBots` off prevents new bots from pre-selecting `mock-stdio`.
    await openPreferencesSection(page, 'MCP', 'preferences-mcp')
    const defaultCheckbox = goodRow.getByTestId('mcp-server-default-for-new-bots')
    await defaultCheckbox.uncheck()
    await expect.poll(async () => defaultCheckbox.isChecked()).toBe(false)

    await openBotsPane(page)
    await page.getByTestId('bots-panel').getByTestId('bot-back').click()
    await page.getByTestId('bots-new').click()
    const secondCreate = page.getByRole('dialog', { name: 'New bot' })
    await secondCreate.waitFor()
    expect(await secondCreate.getByTestId('bot-mcp-server-mock-stdio').isChecked()).toBe(false)
    await secondCreate.getByRole('button', { name: 'Cancel' }).click()
  })

  test('completes OAuth sign-in against a local mock authorization server, exposes tools in bot chat, and clears credentials on sign-out', async () => {
    const oauthServer = await startMockOAuthMcpServer()
    const ai = await startStandInAi((req) => {
      const toolResults = req.messages.filter((m) => m.role === 'tool')
      if (req.lastUser.includes('Ping OAuth')) {
        if (toolResults.length === 0 && req.tools.includes('mcp__mock_oauth__ping_oauth')) {
          return {
            type: 'tool_call',
            id: 'call_oauth_1',
            name: 'mcp__mock_oauth__ping_oauth',
            args: {},
          }
        }
        if (toolResults.length > 0) {
          return `OAUTH_RESULT:${toolResults[0].text}`
        }
        return `OAUTH_TOOLS_MISSING:${req.tools.join(',')}`
      }
      return 'OK'
    })

    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-mcp-oauth-e2e-'))
    cleanups.push(async () => {
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
    })

    app = await launchApp({ userDataDir })
    const { page } = app
    await configureAi(page, ai.url, 'stand-in')

    // 1. Add HTTP OAuth MCP server in Preferences › MCP.
    await openPreferencesSection(page, 'MCP', 'preferences-mcp')
    await page.getByTestId('mcp-add-server').click()
    const editor = page.getByTestId('mcp-server-editor-dialog')
    await editor.waitFor()
    await editor.getByTestId('mcp-editor-name').fill('mock-oauth')
    await editor.getByRole('radio', { name: 'HTTP (URL)' }).click()
    await editor.getByTestId('mcp-editor-url').fill(oauthServer.mcpUrl)
    await editor.getByTestId('mcp-editor-oauth-toggle').click()
    await editor.getByLabel('Client registration').selectOption('dcr')
    await editor.getByTestId('mcp-editor-save').click()
    await editor.waitFor({ state: 'hidden' })

    const row = page.locator('[data-testid="mcp-server-row"][data-mcp-server="mock-oauth"]')
    await row.waitFor()

    // 2. Test connection before sign-in reports `Needs sign-in`.
    await row.getByTestId('mcp-server-test').click()
    await expect
      .poll(async () => (await row.getByTestId('mcp-server-status').textContent()) ?? '', { timeout: 15_000 })
      .toContain('Needs sign-in')

    // 3. Click Sign in…, capture authorization URL from OPENGIT_OPENED_LINKS, drive browser redirect to loopback callback.
    const openedLinksPath = path.join(userDataDir, 'opened-links.txt')
    await row.getByTestId('mcp-server-signin').click()
    await row.getByTestId('mcp-signin-waiting').waitFor({ timeout: 10_000 })

    let authUrl = ''
    await expect
      .poll(
        async () => {
          const text = await fs.readFile(openedLinksPath, 'utf8').catch(() => '')
          const found = text
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.includes('/authorize'))
          authUrl = found ?? ''
          return Boolean(authUrl)
        },
        { timeout: 15_000 },
      )
      .toBe(true)

    const callbackResponse = await fetch(authUrl, { redirect: 'follow' })
    expect(callbackResponse.ok).toBe(true)

    // 4. Status transitions to Connected · 1 tool and tokens are stored in profile agent-runtime/mcp-auth.json.
    await expect
      .poll(async () => (await row.getByTestId('mcp-server-status').textContent()) ?? '', { timeout: 15_000 })
      .toContain('Connected · 1 tool')

    const authFile = path.join(userDataDir, 'agent-runtime', 'mcp-auth.json')
    expect(existsSync(authFile)).toBe(true)
    expect(await fs.readFile(authFile, 'utf8')).toContain(oauthServer.issuedToken)

    // 5. Create a bot (pre-selected with `mock-oauth`) and invoke `mcp__mock_oauth__ping_oauth`.
    await openBotsPane(page)
    await page.getByTestId('bots-new').click()
    const createDialog = page.getByRole('dialog', { name: 'New bot' })
    await createDialog.waitFor()
    await createDialog.getByLabel('Name').fill('OAuth Bot')
    await createDialog.getByLabel('Profile').fill('Call OAuth tools.')
    await createDialog.getByRole('button', { name: 'Create bot' }).click()
    await page.getByTestId('bot-chat-title').getByText('OAuth Bot').waitFor()

    await page.getByTestId('bot-input').fill('Ping OAuth now')
    await page.getByTestId('bot-input').press('Enter')
    await page
      .getByTestId('bot-message-assistant')
      .filter({ hasText: 'OAUTH_RESULT:oauth-pong-1' })
      .waitFor({ timeout: 20_000 })
    expect(oauthServer.getPingCallCount()).toBe(1)

    // 6. Sign out clears credentials from mcp-auth.json and moves status back to Needs sign-in.
    await openPreferencesSection(page, 'MCP', 'preferences-mcp')
    await row.getByTestId('mcp-server-signout').click()
    await expect
      .poll(async () => (await row.getByTestId('mcp-server-status').textContent()) ?? '', { timeout: 10_000 })
      .toContain('Needs sign-in')
    expect(await fs.readFile(authFile, 'utf8')).not.toContain(oauthServer.issuedToken)
  })
})
