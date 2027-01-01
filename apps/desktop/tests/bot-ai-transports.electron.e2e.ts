import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { launchApp, type LaunchedApp } from './harness'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AiSettings } from '../src/shared/types'
import type { BotAiExchangeDetail, BotAiExchangeSummary } from '../src/shared/botAiExchanges'
import {
  codexToken,
  seedWarmCatalog,
  settingsFor,
  startBedrockServer,
  startCodexWebSocketServer,
  startGoogleServer,
  startWarmServer,
} from './botAiTransportFixtures'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function profileDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-ai-transports-electron-'))
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }))
  return directory
}

async function launchWithAi(ai: AiSettings, userDataDir?: string, env?: Record<string, string>): Promise<LaunchedApp> {
  const directory = userDataDir ?? (await profileDirectory())
  app = await launchApp({ userDataDir: directory, env })
  await app.page.getByTestId('welcome-view').waitFor()
  const updated = (await app.page.evaluate(
    (settings) => window.opengit.invoke('ai.updateSettings', [settings]),
    ai,
  )) as { ok: boolean }
  expect(updated.ok).toBe(true)
  return app
}

async function createBot(app: LaunchedApp, name: string): Promise<string> {
  const created = (await app.page.evaluate(
    (botName) => window.opengit.invoke('bots.create', [{ name: botName, about: 'Electron transport diagnostics' }]),
    name,
  )) as { ok: boolean; value?: { id: string } }
  expect(created.ok).toBe(true)
  const id = created.value?.id
  expect(id).toBeTruthy()
  return id!
}

async function promptBot(app: LaunchedApp, botId: string, text: string): Promise<void> {
  await app.page.evaluate(
    ([id, prompt]) => window.opengit.invoke('bots.prompt', [id, prompt]),
    [botId, text] as const,
  )
}

async function waitForBotText(app: LaunchedApp, botId: string, text: string): Promise<void> {
  await expect.poll(async () => {
    const result = (await app.page.evaluate((id) => window.opengit.invoke('bots.open', [id]), botId)) as {
      ok: boolean
      value?: { transcript: { busy: boolean; items: Array<{ text?: string }> } }
    }
    return Boolean(
      result.ok &&
        result.value &&
        !result.value.transcript.busy &&
        result.value.transcript.items.some((item) => item.text?.includes(text)),
    )
  }, { timeout: 25_000 }).toBe(true)
}

async function listExchanges(app: LaunchedApp, botId: string): Promise<BotAiExchangeSummary[]> {
  const result = (await app.page.evaluate(
    (id) => window.opengit.invoke('bots.listAiExchanges', [id]),
    botId,
  )) as { ok: boolean; value?: BotAiExchangeSummary[] }
  expect(result.ok).toBe(true)
  return result.value ?? []
}

async function waitForExchangeCount(app: LaunchedApp, botId: string, count: number): Promise<BotAiExchangeSummary[]> {
  let exchanges: BotAiExchangeSummary[] = []
  await expect.poll(async () => {
    exchanges = await listExchanges(app, botId)
    return exchanges.length
  }, { timeout: 25_000 }).toBe(count)
  return exchanges
}

async function getExchange(app: LaunchedApp, exchangeId: string): Promise<BotAiExchangeDetail> {
  const result = (await app.page.evaluate(
    (id) => window.opengit.invoke('bots.getAiExchange', [id]),
    exchangeId,
  )) as { ok: boolean; value?: BotAiExchangeDetail | null }
  expect(result.ok).toBe(true)
  expect(result.value).toBeTruthy()
  return result.value!
}

async function openInspector(app: LaunchedApp, exchangeId: string): Promise<void> {
  const { page } = app
  await page.getByRole('button', { name: 'Activity log', exact: true }).click()
  await page.getByTestId('activity-view').waitFor()
  await page.getByRole('radio', { name: 'Bots', exact: true }).click()
  const row = page.locator(`[data-testid="activity-entry"][data-ai-exchange-id="${exchangeId}"]`)
  await row.waitFor()
  await row.click()
  await page.getByTestId('ai-exchange-inspector').waitFor()
}

async function openHeadersCard(app: LaunchedApp): Promise<void> {
  const card = app.page.getByTestId('ai-inspector-http-headers')
  await card.waitFor()
  const toggle = card.locator('.og-ai-inspector__card-toggle')
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
}

describe('Electron-hosted bot AI transport diagnostics', () => {
  test('captures and displays sanitized Google response headers in the Inspector', async () => {
    const google = await startGoogleServer()
    cleanups.push(() => google.close())
    const ai = settingsFor({
      id: 'google-local',
      name: 'Google local',
      kind: 'custom',
      enabled: true,
      api: 'google-generative-ai' as never,
      baseUrl: google.url,
      apiKey: 'test-google-key',
      models: [{ id: 'gemini-test', name: 'Gemini test', images: false }],
    })
    await launchWithAi(ai)
    const botId = await createBot(app!, 'Electron Google Bot')
    await promptBot(app!, botId, 'Say hello')
    await waitForBotText(app!, botId, 'Google OK')
    const [summary] = await waitForExchangeCount(app!, botId, 1)
    const detail = await getExchange(app!, summary.id)
    expect(detail.httpHeaders?.attempts[0]?.responseHeaders).toMatchObject({
      'x-request-id': 'google-response-id',
      'x-cache': 'HIT',
    })
    expect(detail.httpHeaders?.attempts[0]?.responseHeaders).not.toHaveProperty('authorization')

    await openInspector(app!, summary.id)
    await openHeadersCard(app!)
    const card = app!.page.getByTestId('ai-inspector-http-headers')
    expect(await card.getAttribute('data-state')).toBe('captured')
    expect(await card.innerText()).toContain('google-response-id')
    expect(await card.innerText()).not.toContain('must-not-be-captured')
  }, 90_000)

  test('degrades Bedrock request headers while retaining onResponse diagnostics', async () => {
    const bedrock = await startBedrockServer()
    cleanups.push(() => bedrock.close())
    const ai = settingsFor({
      id: 'bedrock-local',
      name: 'Bedrock local',
      kind: 'custom',
      enabled: true,
      api: 'bedrock-converse-stream' as never,
      baseUrl: bedrock.url,
      apiKey: '',
      models: [{ id: 'anthropic.test-model-v1:0', name: 'Bedrock test', images: false }],
    })
    await launchWithAi(ai, undefined, {
      AWS_BEDROCK_SKIP_AUTH: '1',
      AWS_BEDROCK_FORCE_HTTP1: '1',
    })
    const botId = await createBot(app!, 'Electron Bedrock Bot')
    await promptBot(app!, botId, 'Say hello')
    const [summary] = await waitForExchangeCount(app!, botId, 1)
    const detail = await getExchange(app!, summary.id)
    expect(detail.httpHeaders?.attempts[0]?.requestHeaders).toBeNull()
    expect(detail.httpHeaders?.attempts[0]?.responseHeaders).toMatchObject({
      'x-request-id': 'bedrock-response-id',
      'x-cache': 'MISS',
    })
    expect(detail.httpHeaders?.attempts[0]?.transport).toBe('onResponse')
  }, 90_000)

  test('degrades WebSocket request capture without losing the bot exchange', async () => {
    const socket = await startCodexWebSocketServer()
    cleanups.push(() => socket.close())
    const ai = settingsFor({
      id: 'codex-local',
      name: 'Codex local',
      kind: 'custom',
      enabled: true,
      api: 'openai-codex-responses' as never,
      baseUrl: socket.url,
      apiKey: codexToken(),
      models: [{ id: 'codex-test', name: 'Codex test', images: false }],
    })
    await launchWithAi(ai)
    const botId = await createBot(app!, 'Electron Codex Bot')
    await promptBot(app!, botId, 'Say hello')
    await waitForBotText(app!, botId, 'WebSocket OK')
    const [summary] = await waitForExchangeCount(app!, botId, 1)
    const detail = await getExchange(app!, summary.id)
    expect(socket.requests).toHaveLength(1)
    expect(detail.httpHeaders?.unavailable).toBe(true)
    expect(detail.httpHeaders?.attempts).toEqual([])

    await openInspector(app!, summary.id)
    await openHeadersCard(app!)
    const card = app!.page.getByTestId('ai-inspector-http-headers')
    expect(await card.getAttribute('data-state')).toBe('unavailable')
    expect(await card.innerText()).toContain('Unavailable for this transport')
  }, 90_000)

  test('keeps idle cache warming out of Electron bot exchanges', async () => {
    const warm = await startWarmServer()
    cleanups.push(() => warm.close())
    const userDataDir = await profileDirectory()
    const baseUrl = `${warm.url}/v1`
    await seedWarmCatalog(userDataDir, baseUrl)
    const ai: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [{
        id: 'groq',
        name: 'Groq',
        kind: 'builtin',
        enabled: true,
        apiKey: 'warm-test-key',
        baseUrl,
        models: [],
      }],
      defaultModel: { provider: 'groq', id: 'warm-test' },
      chatModel: null,
    }
    await launchWithAi(ai, userDataDir)
    const botId = await createBot(app!, 'Electron Warm Bot')
    await promptBot(app!, botId, 'Warm this cache')
    await waitForBotText(app!, botId, 'WARM_OK')
    await expect.poll(() => warm.requests.length >= 2, { timeout: 15_000 }).toBe(true)
    await waitForExchangeCount(app!, botId, 1)
    expect(warm.requests.some((body) => body.max_tokens === 1 || body.max_completion_tokens === 1)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(await listExchanges(app!, botId)).toHaveLength(1)
  }, 90_000)
})
