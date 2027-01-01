import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { launchApp, type LaunchedApp } from './harness'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import type { AiProviderConfig, AiSettings } from '../src/shared/types'
import type { BotAiExchangeDetail, BotAiExchangeSummary } from '../src/shared/botAiExchanges'

let app: LaunchedApp | null = null
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  await app?.close()
  app = null
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface RecordedReq {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}

async function startAffinityStandInServer(mode: 'reject-completions-affinity' | 'accept-responses') {
  const requests: RecordedReq[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      requests.push({ url: req.url ?? '', headers: req.headers, body })

      if (mode === 'reject-completions-affinity') {
        if (body.prompt_cache_key !== undefined || req.headers['x-session-affinity']) {
          res.writeHead(400, {
            'content-type': 'application/json',
            'x-request-id': 'e2e-aff-400',
            authorization: 'must-not-appear',
          })
          res.end(JSON.stringify({ error: { message: "Unknown parameter: 'prompt_cache_key'." } }))
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'x-request-id': `e2e-aff-200-${requests.length}`,
          'set-cookie': 'forbidden=1',
        })
        res.end(
          [
            `data: ${JSON.stringify({
              id: `chatcmpl-aff-${requests.length}`,
              model: 'stand-in',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: `AFFINITY_REPLY_${requests.length}` },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: `chatcmpl-aff-${requests.length}`,
              model: 'stand-in',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 },
            })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': `e2e-resp-200-${requests.length}`,
      })
      res.end(
        [
          `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp-e2e' } })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg-e2e', role: 'assistant', content: [] },
          })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.output_text.delta',
            output_index: 0,
            content_index: 0,
            item_id: 'msg-e2e',
            delta: 'RESPONSES_OFF_OK',
          })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp-e2e',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  id: 'msg-e2e',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'RESPONSES_OFF_OK' }],
                },
              ],
              usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
            },
          })}\n\n`,
        ].join(''),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { url: `http://127.0.0.1:${port}/v1`, requests }
}

async function createBot(launched: LaunchedApp, name: string): Promise<string> {
  const created = (await launched.page.evaluate(
    (botName) => window.opengit.invoke('bots.create', [{ name: botName, about: 'Prompt cache affinity E2E' }]),
    name,
  )) as { ok: boolean; value?: { id: string } }
  expect(created.ok).toBe(true)
  return created.value!.id
}

async function waitForBotText(launched: LaunchedApp, botId: string, text: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = (await launched.page.evaluate((id) => window.opengit.invoke('bots.open', [id]), botId)) as {
          ok: boolean
          value?: { transcript: { busy: boolean; items: Array<{ text?: string }> } }
        }
        return Boolean(
          result.ok &&
            result.value &&
            !result.value.transcript.busy &&
            result.value.transcript.items.some((item) => item.text?.includes(text)),
        )
      },
      { timeout: 25_000 },
    )
    .toBe(true)
}

async function listExchanges(launched: LaunchedApp, botId: string): Promise<BotAiExchangeSummary[]> {
  const result = (await launched.page.evaluate(
    (id) => window.opengit.invoke('bots.listAiExchanges', [id]),
    botId,
  )) as { ok: boolean; value?: BotAiExchangeSummary[] }
  expect(result.ok).toBe(true)
  return result.value ?? []
}

async function getExchange(launched: LaunchedApp, exchangeId: string): Promise<BotAiExchangeDetail> {
  const result = (await launched.page.evaluate(
    (id) => window.opengit.invoke('bots.getAiExchange', [id]),
    exchangeId,
  )) as { ok: boolean; value?: BotAiExchangeDetail | null }
  expect(result.ok).toBe(true)
  return result.value!
}

describe('Prompt-cache affinity Electron E2E', () => {
  test('fallback retry, learned suppression persistence, Preferences capability gating, openai-responses off, and Inspector status with zero CSP violations', async () => {
    const completionsServer = await startAffinityStandInServer('reject-completions-affinity')
    const responsesServer = await startAffinityStandInServer('accept-responses')
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opengit-affinity-e2e-'))
    cleanups.push(() => fs.rm(userDataDir, { recursive: true, force: true }))

    const cspViolations: string[] = []
    app = await launchApp({ userDataDir })
    const { page } = app
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy|\bcsp\b/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
    })
    await page.getByTestId('welcome-view').waitFor()

    const strictProxy: AiProviderConfig = {
      id: 'strict-proxy',
      name: 'Strict Proxy',
      kind: 'custom',
      enabled: true,
      api: 'openai-completions',
      baseUrl: completionsServer.url,
      apiKey: 'e2e-key',
      models: [{ id: 'stand-in', name: 'Stand-in' }],
    }
    const responsesOffProvider: AiProviderConfig = {
      id: 'resp-off',
      name: 'Responses Off',
      kind: 'custom',
      enabled: true,
      api: 'openai-responses',
      baseUrl: responsesServer.url,
      apiKey: 'e2e-key',
      headers: {
        session_id: 'prov-s1',
        'session-id': 'prov-s2',
        'x-session-affinity': 'prov-s3',
        'x-client-request-id': 'prov-s4',
        'x-session-id': 'prov-s5',
        'X-Custom-Keep': 'e2e-kept',
      },
      promptCacheAffinity: 'off',
      models: [{ id: 'resp-model', name: 'Resp Model' }],
    }
    const anthropicProvider: AiProviderConfig = {
      id: 'anthropic',
      name: 'Anthropic',
      kind: 'builtin',
      enabled: true,
      apiKey: 'sk-ant-placeholder',
      models: [],
    }
    const openaiProvider: AiProviderConfig = {
      id: 'openai',
      name: 'OpenAI',
      kind: 'builtin',
      enabled: true,
      apiKey: 'sk-openai-placeholder',
      models: [],
    }
    const ai: AiSettings = {
      ...DEFAULT_SETTINGS.ai,
      providers: [strictProxy, responsesOffProvider, openaiProvider, anthropicProvider],
      defaultModel: { provider: 'strict-proxy', id: 'stand-in' },
      chatModel: { provider: 'strict-proxy', id: 'stand-in' },
    }
    const saved = (await page.evaluate(
      (settings) => window.opengit.invoke('app.updateSettings', [{ ai: settings }]),
      ai,
    )) as { ok: boolean }
    expect(saved.ok).toBe(true)

    // 1. Verify Preferences › AI shows affinity selector for custom OpenAI + built-in OpenAI and hides it for Anthropic.
    await page.getByRole('button', { name: 'Preferences', exact: true }).click()
    await page.getByRole('button', { name: 'AI', exact: true }).click()
    await page.getByTestId('ai-provider-strict-proxy').locator('.og-ai-card__toggle').click()
    await page.getByTestId('ai-affinity-strict-proxy').waitFor()
    await page.getByTestId('ai-provider-openai').locator('.og-ai-card__toggle').click()
    await page.getByTestId('ai-affinity-openai').waitFor()
    await page.getByTestId('ai-provider-anthropic').locator('.og-ai-card__toggle').click()
    expect(await page.getByTestId('ai-affinity-anthropic').count()).toBe(0)

    // 2. Run Turn 1 against strict-proxy -> 400 on prompt_cache_key -> single fallback retry succeeds!
    const botId = await createBot(app, 'Affinity E2E Bot')
    await page.evaluate(([id]) => window.opengit.invoke('bots.prompt', [id, 'First affinity turn']), [botId] as const)
    await waitForBotText(app, botId, 'AFFINITY_REPLY_2')

    expect(completionsServer.requests).toHaveLength(2)
    expect(completionsServer.requests[0]?.body.prompt_cache_key).toBeTruthy()
    expect(completionsServer.requests[1]?.body.prompt_cache_key).toBeUndefined()
    expect(completionsServer.requests[1]?.headers['x-session-affinity']).toBeUndefined()

    const [ex1Summary] = await listExchanges(app, botId)
    expect(ex1Summary).toBeTruthy()
    expect('httpHeaders' in ex1Summary).toBe(false)
    expect(ex1Summary.httpStatuses[0]?.error).toBeUndefined()
    expect(JSON.stringify(ex1Summary)).not.toContain('prompt_cache_key')
    expect(JSON.stringify(ex1Summary)).not.toContain('Unknown parameter')
    const ex1Detail = await getExchange(app, ex1Summary.id)
    expect(ex1Detail.httpHeaders?.affinity).toMatchObject({
      status: 'fallback_succeeded',
      matchedToken: 'prompt_cache_key',
      rejectedStatus: 400,
      retriedWithoutAffinity: true,
      learnedSuppression: true,
    })

    // Verify learned suppression persisted inside <userDataDir>/agent-runtime/affinity-suppression.json.
    const suppressionFile = path.join(userDataDir, 'agent-runtime', 'affinity-suppression.json')
    const rawSuppression = JSON.parse(await fs.readFile(suppressionFile, 'utf8')) as {
      version: number
      entries: Array<{ providerId: string; modelId: string; matchedToken: string }>
    }
    expect(rawSuppression.version).toBe(1)
    expect(rawSuppression.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'strict-proxy',
          modelId: 'stand-in',
          matchedToken: 'prompt_cache_key',
        }),
      ]),
    )

    // 3. Turn 2 skips affinity automatically (1 HTTP call, no 400!).
    await page.evaluate(([id]) => window.opengit.invoke('bots.prompt', [id, 'Second affinity turn']), [botId] as const)
    await waitForBotText(app, botId, 'AFFINITY_REPLY_3')
    expect(completionsServer.requests).toHaveLength(3)
    expect(completionsServer.requests[2]?.body.prompt_cache_key).toBeUndefined()
    expect(completionsServer.requests[2]?.headers['x-session-affinity']).toBeUndefined()

    const exchangesAfterTurn2 = await listExchanges(app, botId)
    expect(exchangesAfterTurn2).toHaveLength(2)
    const ex2Summary = exchangesAfterTurn2.find((e) => e.id !== ex1Summary.id)!
    const ex2Detail = await getExchange(app, ex2Summary.id)
    expect(ex2Detail.httpHeaders?.affinity).toMatchObject({
      status: 'suppressed',
      reason: 'learned_suppression',
      matchedToken: 'prompt_cache_key',
    })

    // 4. Open AI Request Inspector and verify affinity status on both exchanges with zero CSP violations.
    await page.getByRole('button', { name: 'Activity log', exact: true }).click()
    await page.getByTestId('activity-view').waitFor()
    await page.getByRole('radio', { name: 'Bots', exact: true }).click()

    const row1 = page.locator(`[data-testid="activity-entry"][data-ai-exchange-id="${ex1Summary.id}"]`)
    await row1.waitFor()
    await row1.click()
    await page.getByTestId('ai-exchange-inspector').waitFor()
    expect(await page.getByTestId('ai-inspector-affinity-status').getAttribute('data-affinity-status')).toBe(
      'fallback_succeeded',
    )
    const headersCard = page.getByTestId('ai-inspector-http-headers')
    const toggle = headersCard.locator('.og-ai-inspector__card-toggle')
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    const affinityBlock = page.getByTestId('ai-inspector-affinity')
    await affinityBlock.waitFor()
    expect(await affinityBlock.innerText()).toContain('Fallback retry succeeded')
    expect(await affinityBlock.innerText()).toContain('Retried once without affinity')
    expect(await headersCard.innerText()).not.toContain('must-not-appear')
    expect(await headersCard.innerText()).not.toContain('forbidden=1')
    await page.getByTestId('ai-inspector-close').click()

    // 5. Switch default model to openai-responses with promptCacheAffinity: 'off' and verify genuine suppression.
    const savedResp = (await page.evaluate(
      (settings) => window.opengit.invoke('app.updateSettings', [{ ai: settings }]),
      {
        ...ai,
        defaultModel: { provider: 'resp-off', id: 'resp-model' },
        chatModel: { provider: 'resp-off', id: 'resp-model' },
      },
    )) as { ok: boolean }
    expect(savedResp.ok).toBe(true)

    const respBotId = await createBot(app, 'Responses Off Bot')
    await page.evaluate(([id]) => window.opengit.invoke('bots.prompt', [id, 'Test responses off']), [respBotId] as const)
    await waitForBotText(app, respBotId, 'RESPONSES_OFF_OK')
    expect(responsesServer.requests).toHaveLength(1)
    expect(responsesServer.requests[0]?.body.prompt_cache_key).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['session_id']).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['session-id']).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['x-session-affinity']).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['x-client-request-id']).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['x-session-id']).toBeUndefined()
    expect(responsesServer.requests[0]?.headers['x-custom-keep']).toBe('e2e-kept')
    const [respSummary] = await listExchanges(app, respBotId)
    const respDetail = await getExchange(app, respSummary.id)
    expect(respDetail.httpHeaders?.affinity).toMatchObject({
      status: 'disabled',
      mode: 'off',
      reason: 'configured_off',
    })

    expect(cspViolations).toEqual([])
  }, 120_000)
})
