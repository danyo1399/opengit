import { describe, expect, it, vi } from 'vitest'
import { SettingsManager, type ModelRuntime } from '@earendil-works/pi-coding-agent'
import {
  BotAiHttpCaptureRecorder,
  createSessionModelRuntime,
  isCacheWarmingExecution,
  sanitizeHttpDiagnostics,
  sanitizeHttpHeaders,
  shouldObserveHttpFetch,
  type BotAiHttpCaptureTarget,
  type CreateSessionModelRuntimeOptions,
} from '../src/main/botAiHeaders'

function target(full = true): BotAiHttpCaptureTarget {
  return { httpStatuses: [], httpHeaders: full ? { version: 1, attempts: [], unavailable: true } : null }
}

describe('bot AI HTTP header sanitization', () => {
  it('uses closed allowlists and scrubs credentials, JWTs, tracestate, controls, and long values', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(30)}.${'b'.repeat(30)}`
    const request = sanitizeHttpHeaders(
      new Headers({
        'Content-Type': 'application/json',
        'X-Session-Affinity': 'session-1',
        Authorization: 'Bearer secret',
        Cookie: 'session=secret',
        'X-Custom-Secret': 'do-not-store',
        Tracestate: `vendor=${jwt}, other=value\u0001`,
        'X-Long': 'x'.repeat(600),
      }),
      'request',
    )!
    expect(request['content-type']).toBe('application/json')
    expect(request['x-session-affinity']).toBe('session-1')
    expect(request.authorization).toBeUndefined()
    expect(request.cookie).toBeUndefined()
    expect(request['x-custom-secret']).toBeUndefined()
    expect(request.tracestate).toBe('[redacted], [redacted]')
    expect(request.tracestate).not.toContain(jwt)
    expect(request.tracestate).not.toContain('\u0001')
    expect(request['x-long']).toBeUndefined()

    const response = sanitizeHttpHeaders(
      [
        ['X-Request-Id', 'req-1'],
        ['X-RateLimit-Remaining-Tokens', '42'],
        ['Set-Cookie', 'secret=1'],
        ['X-Custom-Secret', 'do-not-store'],
      ],
      'response',
    )
    expect(response).toEqual({ 'x-request-id': 'req-1', 'x-ratelimit-remaining-tokens': '42' })

    const long = sanitizeHttpHeaders({ 'X-Request-Id': 'y'.repeat(600) }, 'response')!
    expect(long['x-request-id']).toHaveLength(512)
    expect(sanitizeHttpHeaders({ get authorization() { throw new Error('hostile') } }, 'request')).toBeNull()
  })

  it('preserves diagnostic semvers and hostnames while redacting structural JWTs', () => {
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(30)}.${'b'.repeat(30)}`
    const request = sanitizeHttpHeaders(
      {
        'User-Agent': 'pi/1.12.0',
        'X-Session-Id': 'api.openai.com',
        'X-Session-Affinity': jwt,
      },
      'request',
    )!
    const response = sanitizeHttpHeaders(
      {
        'X-Request-Id': 'pi/1.12.0',
        Server: 'api.openai.com',
      },
      'response',
    )

    expect(request['user-agent']).toBe('pi/1.12.0')
    expect(request['x-session-id']).toBe('api.openai.com')
    expect(request['x-session-affinity']).toBe('[redacted-jwt]')
    expect(request['x-session-affinity']).not.toContain(jwt)
    expect(response).toEqual({
      'x-request-id': 'pi/1.12.0',
      server: 'api.openai.com',
    })
  })

  it('redacts padded and base64url JWTs in ordinary allowlisted headers without damaging diagnostics', () => {
    const paddedJwt = `eyJhbGciOiJIUzI1NiJ9=.${'a'.repeat(16)}==.${'b'.repeat(16)}==`
    const base64urlJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0._-_-_-_-'
    const request = sanitizeHttpHeaders(
      {
        'X-Request-Id': paddedJwt,
        'Session-Id': base64urlJwt,
        'User-Agent': 'pi/1.12.0',
        'X-Session-Id': 'api.openai.com',
      },
      'request',
      )
    const response = sanitizeHttpHeaders(
      {
        'X-Request-Id': base64urlJwt,
        'Session-Id': paddedJwt,
        Server: 'api.openai.com',
      },
      'response',
    )

    expect(request).toEqual({
      'x-request-id': '[redacted-jwt]',
      'session-id': '[redacted-jwt]',
      'user-agent': 'pi/1.12.0',
      'x-session-id': 'api.openai.com',
    })
    expect(response).toEqual({
      'x-request-id': '[redacted-jwt]',
      'session-id': '[redacted-jwt]',
      server: 'api.openai.com',
    })
  })

  it('redacts short-claims and empty-signature JWTs in ordinary headers', () => {
    const shortClaimsJwt = 'eyJhbGciOiJub25lIn0.e30.cw'
    const emptySignatureJwt = 'eyJhbGciOiJub25lIn0.e30.'
    const request = sanitizeHttpHeaders(
      {
        'X-Request-Id': shortClaimsJwt,
        'Session-Id': emptySignatureJwt,
        'User-Agent': 'pi/1.12.0',
        'X-Session-Id': 'api.openai.com',
      },
      'request',
    )
    const response = sanitizeHttpHeaders(
      {
        'X-Request-Id': emptySignatureJwt,
        'Session-Id': shortClaimsJwt,
        Server: 'api.openai.com',
      },
      'response',
    )

    expect(request).toEqual({
      'x-request-id': '[redacted-jwt]',
      'session-id': '[redacted-jwt]',
      'user-agent': 'pi/1.12.0',
      'x-session-id': 'api.openai.com',
    })
    expect(response).toEqual({
      'x-request-id': '[redacted-jwt]',
      'session-id': '[redacted-jwt]',
      server: 'api.openai.com',
    })
  })

  it('distinguishes failed header reads from successful empty or allowlist-empty sets', () => {
    for (const kind of ['request', 'response'] as const) {
      expect(sanitizeHttpHeaders({}, kind)).toEqual({})
      expect(sanitizeHttpHeaders([], kind)).toEqual({})
      expect(sanitizeHttpHeaders({ Authorization: 'secret' }, kind)).toEqual({})
      expect(sanitizeHttpHeaders(null, kind)).toBeNull()
      expect(sanitizeHttpHeaders(undefined, kind)).toBeNull()
      expect(sanitizeHttpHeaders('not-a-header-set', kind)).toBeNull()

      const hostileGetter = {
        get 'X-Request-Id'() {
          throw new Error('hostile getter')
        },
      }
      expect(sanitizeHttpHeaders(hostileGetter, kind)).toBeNull()

      const hostileIterator = {
        [Symbol.iterator]() {
          throw new Error('hostile iterator')
        },
      }
      expect(sanitizeHttpHeaders(hostileIterator, kind)).toBeNull()

      const hostileForEach = {
        forEach() {
          throw new Error('hostile forEach')
        },
        get() {
          return undefined
        },
      }
      expect(sanitizeHttpHeaders(hostileForEach, kind)).toBeNull()

      const malformedIterator = {
        [Symbol.iterator]: () => [['X-Request-Id']][Symbol.iterator](),
      }
      expect(sanitizeHttpHeaders(malformedIterator, kind)).toBeNull()
    }
  })

  it('validates stored diagnostics without retaining unexpected fields', () => {
    const parsed = sanitizeHttpDiagnostics({
      version: 1,
      attempts: [
        {
          attempt: 1,
          requestHeaders: { 'X-Session-Id': 's', Authorization: 'secret' },
          responseHeaders: { 'X-Request-Id': 'r', Cookie: 'secret' },
          unexpected: 'drop',
        },
      ],
      unexpected: 'drop',
    })
    expect(parsed).toEqual({
      version: 1,
      attempts: [
        {
          attempt: 1,
          requestHeaders: { 'x-session-id': 's' },
          responseHeaders: { 'x-request-id': 'r' },
        },
      ],
    })
    expect(sanitizeHttpDiagnostics(null)).toBeNull()
  })
})

describe('bot AI HTTP attempt correlation', () => {
  it('only observes fetch for full capture and never for Bedrock', () => {
    expect(shouldObserveHttpFetch('openai-completions', true)).toBe(true)
    expect(shouldObserveHttpFetch('google-generative-ai', true)).toBe(true)
    expect(shouldObserveHttpFetch('bedrock-converse-stream', true)).toBe(false)
    expect(shouldObserveHttpFetch('openai-completions', false)).toBe(false)
  })

  it('captures fetch request/response headers once and correlates onResponse without duplication', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    const original = vi.fn(async () => new Response(null, { status: 200, headers: { 'X-Request-Id': 'resp-1' } }))
    const wrapped = recorder.wrapFetch(original as typeof fetch)
    const request = new Request('http://127.0.0.1/v1/chat', {
      headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'session-1', Authorization: 'secret' },
    })
    const response = await wrapped(request)
    const onResponse = recorder.wrapOnResponse()
    onResponse({ status: response.status, headers: response.headers })

    expect(original).toHaveBeenCalledTimes(1)
    expect(capture.httpStatuses.map((item) => item.status)).toEqual([200])
    expect(capture.httpHeaders?.attempts).toHaveLength(1)
    expect(capture.httpHeaders?.attempts[0]).toMatchObject({
      attempt: 1,
      transport: 'fetch',
      requestHeaders: { 'content-type': 'application/json', 'x-session-id': 'session-1' },
      responseHeaders: { 'x-request-id': 'resp-1' },
    })
    expect(JSON.stringify(capture)).not.toContain('secret')
  })

  it('preserves fetch-captured response headers when onResponse has empty or missing headers', async () => {
    const callbacks = [
      { status: 200 },
      { status: 200, headers: null },
      { status: 200, headers: new Headers() },
    ]
    for (const callback of callbacks) {
      const capture = target()
      const recorder = new BotAiHttpCaptureRecorder(capture, true)
      const response = new Response(null, {
        status: 200,
        headers: { 'X-Request-Id': 'fetch-response' },
      })
      const original = vi.fn(async () => response)
      const wrapped = recorder.wrapFetch(original as typeof fetch)
      await wrapped('http://127.0.0.1/v1/chat')
      recorder.wrapOnResponse()(callback)

      expect(capture.httpHeaders?.attempts).toHaveLength(1)
      expect(capture.httpHeaders?.attempts[0]?.responseHeaders).toEqual({
        'x-request-id': 'fetch-response',
      })
    }
  })

  it('preserves fetch headers when onResponse explicitly receives headers: undefined', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    const response = new Response(null, {
      status: 200,
      headers: { 'X-Request-Id': 'fetch-response' },
    })
    const wrapped = recorder.wrapFetch(vi.fn(async () => response) as typeof fetch)
    await wrapped('http://127.0.0.1/v1/chat')

    recorder.wrapOnResponse()({ status: response.status, headers: undefined })

    const responseHeaders = capture.httpHeaders?.attempts[0]?.responseHeaders
    expect(responseHeaders).toEqual({ 'x-request-id': 'fetch-response' })
    expect(responseHeaders).not.toEqual({})
    expect(responseHeaders).not.toBeNull()
  })

  it('marks failed request reads unavailable without changing the original fetch', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    const original = vi.fn(async () => new Response(null, { status: 200 }))
    const input = {
      get headers(): never {
        throw new Error('hostile request headers')
      },
    }

    await recorder.wrapFetch(original as typeof fetch)(input as never)

    expect(original).toHaveBeenCalledTimes(1)
    expect(capture.httpHeaders?.attempts[0]?.requestHeaders).toBeNull()
  })

  it('preserves fetch response headers when an onResponse header read fails', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    const response = new Response(null, {
      status: 200,
      headers: { 'X-Request-Id': 'fetch-response' },
    })
    await recorder.wrapFetch(vi.fn(async () => response) as typeof fetch)('http://127.0.0.1/v1/chat')
    const hostileHeaders = {
      get 'X-Request-Id'() {
        throw new Error('hostile response headers')
      },
    }

    recorder.wrapOnResponse()({ status: 200, headers: hostileHeaders })

    expect(capture.httpHeaders?.attempts[0]?.responseHeaders).toEqual({
      'x-request-id': 'fetch-response',
    })

    const failedOnlyCapture = target()
    new BotAiHttpCaptureRecorder(failedOnlyCapture, true).wrapOnResponse()({
      status: 503,
      headers: hostileHeaders,
    })
    expect(failedOnlyCapture.httpHeaders?.attempts[0]?.responseHeaders).toBeNull()
  })

  it('keeps missing non-fetch response headers null while preserving empty and Google error headers', () => {
    for (const headers of [undefined, null]) {
      const capture = target()
      const recorder = new BotAiHttpCaptureRecorder(capture, true)
      recorder.wrapOnResponse()({ status: 503, ...(headers === undefined ? {} : { headers }) })

      expect(capture.httpHeaders?.attempts[0]?.responseHeaders).toBeNull()
    }

    const emptyCapture = target()
    new BotAiHttpCaptureRecorder(emptyCapture, true).wrapOnResponse()({ status: 200, headers: {} })
    expect(emptyCapture.httpHeaders?.attempts[0]?.responseHeaders).toEqual({})

    const googleErrorCapture = target()
    new BotAiHttpCaptureRecorder(googleErrorCapture, true).wrapOnResponse()({
      status: 400,
      headers: { 'X-Request-Id': 'google-error' },
    })
    expect(googleErrorCapture.httpHeaders?.attempts[0]?.responseHeaders).toEqual({
      'x-request-id': 'google-error',
    })
  })

  it('preserves retry attempt order and caps retained attempts', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    let call = 0
    const original = vi.fn(async () => {
      call += 1
      return new Response(null, { status: call === 1 ? 500 : 200, headers: { 'X-Request-Id': `r${call}` } })
    })
    const wrapped = recorder.wrapFetch(original as typeof fetch)
    const onResponse = recorder.wrapOnResponse()
    for (let index = 0; index < 22; index++) {
      const response = await wrapped('http://127.0.0.1/v1/chat', { headers: { 'X-Request-Id': `req-${index}` } })
      onResponse({ status: response.status, headers: response.headers })
    }
    expect(original).toHaveBeenCalledTimes(22)
    expect(capture.httpStatuses).toHaveLength(20)
    expect(capture.httpHeaders?.attempts).toHaveLength(20)
    expect(capture.httpStatuses[0]?.status).toBe(500)
    expect(capture.httpStatuses[1]?.status).toBe(200)
  })

  it('does not wrap fetch or inspect headers in metrics-only mode', async () => {
    const capture = target(false)
    const recorder = new BotAiHttpCaptureRecorder(capture, false)
    const original = vi.fn(async (_input?: unknown) => new Response(null, { status: 200 }))
    expect(recorder.wrapFetch(original as typeof fetch)).toBe(original)
    let headerReads = 0
    const response = {
      status: 200,
      get headers() {
        headerReads += 1
        return { 'X-Request-Id': 'secret' }
      },
    }
    recorder.wrapOnResponse()(response)
    await original('http://127.0.0.1')
    expect(headerReads).toBe(0)
    expect(capture.httpHeaders).toBeNull()
    expect(capture.httpStatuses.map((item) => item.status)).toEqual([200])
  })

  it('swallows observation failures while preserving the original fetch result or error', async () => {
    const capture = target()
    const recorder = new BotAiHttpCaptureRecorder(capture, true)
    const original = vi.fn(async () => {
      throw new Error('network failed')
    })
    const wrapped = recorder.wrapFetch(original as typeof fetch)
    const input = {
      get headers(): never {
        throw new Error('hostile header getter')
      },
    }
    await expect(wrapped(input as never)).rejects.toThrow('network failed')
    expect(original).toHaveBeenCalledTimes(1)
  })

  it('represents unavailable transports explicitly', () => {
    const capture = target()
    new BotAiHttpCaptureRecorder(capture, true)
    expect(capture.httpHeaders).toEqual({ version: 1, attempts: [], unavailable: true })
  })
})

describe('session ModelRuntime Proxy', () => {
  it('keeps idle CacheWarmer calls out of bot capture and preserves their request options', async () => {
    const settingsManager = SettingsManager.inMemory({ cacheWarming: 'idle' })
    expect(settingsManager.getCacheWarmingMode()).toBe('idle')

    const message = { role: 'assistant', content: [] }
    let transformCalls = 0
    let botExchanges = 0
    let warmerHookInIsolation = false
    let observedOptions: unknown
    const completeSimple = vi.fn(async () => message)
    const runtime = {
      streamSimple(_model: unknown, _context: unknown, options: any) {
        observedOptions = options
        const hook = Promise.resolve().then(() => options?.onPayload?.({ max_tokens: 1 }, _model))
        return {
          result: async () => {
            await hook
            return message
          },
        }
      },
      completeSimple,
    } as unknown as ModelRuntime
    const proxy = createSessionModelRuntime(runtime, {
      transformRequest: (_model, _context, options) => {
        transformCalls++
        return { options: { ...options, temperature: 0 } }
      },
    })
    const model = { id: 'stand-in' } as never
    const context = {} as never
    const baseOptions = { sessionId: 'bot-session', temperature: 0.7, maxTokens: 50 }
    const warmOptions = {
      ...baseOptions,
      maxTokens: 1,
      disableContinuation: true,
      maxRetries: 0,
      signal: new AbortController().signal,
      onPayload: async () => {
        warmerHookInIsolation = isCacheWarmingExecution()
        if (!isCacheWarmingExecution()) botExchanges++
      },
    }

    await proxy.streamSimple(model, context, warmOptions as never).result()
    await proxy.completeSimple(model, context, warmOptions as never)

    expect(transformCalls).toBe(0)
    expect(botExchanges).toBe(0)
    expect(warmerHookInIsolation).toBe(true)
    expect(observedOptions).toBe(warmOptions)
    expect(observedOptions).toMatchObject({
      sessionId: 'bot-session',
      temperature: 0.7,
      maxTokens: 1,
      disableContinuation: true,
      maxRetries: 0,
    })
    expect(completeSimple).toHaveBeenCalledWith(model, context, warmOptions)

    // A normal request still passes through the session transform after the warmer.
    await proxy.streamSimple(model, context, baseOptions as never).result()
    expect(transformCalls).toBe(1)
    expect(observedOptions).toMatchObject({ temperature: 0 })
  })

  it('does not double-wrap recursive streamSimple calls and preserves callbacks', async () => {
    let transformCount = 0
    const transform: NonNullable<CreateSessionModelRuntimeOptions['transformRequest']> = (_model, _context, options) => {
      transformCount += 1
      return { options }
    }
    const stream = { result: async () => ({ role: 'assistant', content: [] }) }
    const runtime = {
      streamSimple(this: unknown, model: { id: string }, _context: unknown, options: unknown) {
        if (model.id === 'virtual') return this === runtime ? runtime.streamSimple({ id: 'real' } as never, _context as never, options as never) : stream
        return stream
      },
      completeSimple: vi.fn(async () => ({ role: 'assistant', content: [] })),
    } as unknown as ModelRuntime
    const proxy = createSessionModelRuntime(runtime, { transformRequest: transform })
    await proxy.streamSimple({ id: 'virtual' } as never, {} as never).result()
    expect(transformCount).toBe(1)
  })
})
