import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  RemoteApiError,
  RemoteNetworkError,
  isRemoteNetworkError,
  remoteApi,
} from '../src/remote-web/src/api'
import {
  SW_CACHE_PREFIX,
  SW_SHELL_CACHE_KEY,
  cacheKeyForRequest,
  classifyFetchRequest,
  isCacheableShellResponse,
  isStaleShellCache,
  makeShellCacheName,
} from '../src/remote-web/src/swPolicy'

const REMOTE_WEB_DIR = path.resolve(import.meta.dirname, '../src/remote-web')
const REMOTE_WEB_PUBLIC_DIR = path.join(REMOTE_WEB_DIR, 'public')
const REMOTE_WEB_OUT_DIR = path.resolve(import.meta.dirname, '../out/remote-web')

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath)
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, followed by IHDR chunk length (4), 'IHDR' (4), width (4), height (4)
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  expect(buf.subarray(12, 16).toString('ascii')).toBe('IHDR')
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

describe('Remote Web PWA manifest, icons, and HTML metadata', () => {
  test('manifest.webmanifest defines required installable PWA fields and valid icon files', () => {
    const manifestPath = path.join(REMOTE_WEB_PUBLIC_DIR, 'manifest.webmanifest')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      id?: string
      name?: string
      short_name?: string
      description?: string
      start_url?: string
      scope?: string
      display?: string
      orientation?: string
      background_color?: string
      theme_color?: string
      prefer_related_applications?: boolean
      icons?: Array<{ src: string; sizes: string; type: string; purpose?: string }>
    }

    expect(manifest.id).toBe('/')
    expect(manifest.name).toBe('OpenGit Bots')
    expect(manifest.short_name).toBeTruthy()
    expect(manifest.description).toBeTruthy()
    expect(manifest.start_url).toBe('/')
    expect(manifest.scope).toBe('/')
    expect(manifest.display).toBe('standalone')
    expect(manifest.orientation).toBe('any')
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(manifest.prefer_related_applications).toBe(false)

    const icons = manifest.icons ?? []
    const icon192 = icons.find((i) => i.sizes === '192x192' && i.purpose === 'any')
    const icon512 = icons.find((i) => i.sizes === '512x512' && i.purpose === 'any')
    const iconMaskable = icons.find((i) => i.sizes === '512x512' && i.purpose === 'maskable')
    expect(icon192).toBeDefined()
    expect(icon512).toBeDefined()
    expect(iconMaskable).toBeDefined()

    for (const icon of icons) {
      expect(icon.type).toBe('image/png')
      expect(icon.src.startsWith('/')).toBe(true)
      const fullPath = path.join(REMOTE_WEB_PUBLIC_DIR, icon.src.replace(/^\/+/, ''))
      expect(existsSync(fullPath), `icon exists: ${icon.src}`).toBe(true)
      const dims = readPngDimensions(fullPath)
      const [expectedW, expectedH] = icon.sizes.split('x').map(Number)
      expect(dims).toEqual({ width: expectedW, height: expectedH })
    }

    // Apple touch icon at 180x180
    const appleIconPath = path.join(REMOTE_WEB_PUBLIC_DIR, 'icons', 'apple-touch-icon.png')
    expect(existsSync(appleIconPath)).toBe(true)
    expect(readPngDimensions(appleIconPath)).toEqual({ width: 180, height: 180 })

    // If built output exists, verify Vite copied manifest, icons, and built sw.js
    if (existsSync(REMOTE_WEB_OUT_DIR)) {
      expect(existsSync(path.join(REMOTE_WEB_OUT_DIR, 'manifest.webmanifest'))).toBe(true)
      expect(existsSync(path.join(REMOTE_WEB_OUT_DIR, 'sw.js'))).toBe(true)
      expect(existsSync(path.join(REMOTE_WEB_OUT_DIR, 'icons', 'apple-touch-icon.png'))).toBe(true)
      for (const icon of icons) {
        expect(existsSync(path.join(REMOTE_WEB_OUT_DIR, icon.src.replace(/^\/+/, '')))).toBe(true)
      }
    }
  })

  test('index.html includes PWA links and iOS/mobile meta tags without any inline script or style', () => {
    const html = readFileSync(path.join(REMOTE_WEB_DIR, 'index.html'), 'utf8')
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon.png" />')
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="OpenGit Bots" />')
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />')
    // Strict CSP: zero inline styles or inline script bodies
    expect(html).not.toMatch(/<style\b/i)
    expect(html).not.toMatch(/\bstyle\s*=/i)
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    expect(scriptTags.length).toBeGreaterThan(0)
    for (const [, attrs, body] of scriptTags) {
      expect(attrs).toMatch(/\bsrc\s*=/i)
      expect(body.trim()).toBe('')
    }
  })
})

describe('Remote Web service worker caching policy', () => {
  const origin = 'https://bots.example.com'

  test('strictly bypasses /api/*, SSE, attachments, non-GET, cross-origin, range, and /sw.js requests', () => {
    const bypassed: Array<Parameters<typeof classifyFetchRequest>[0]> = [
      { url: `${origin}/api/session`, method: 'GET', origin },
      { url: `${origin}/api/auth/login`, method: 'POST', origin },
      { url: `${origin}/api/auth/logout`, method: 'POST', origin },
      { url: `${origin}/api/bots`, method: 'GET', origin },
      { url: `${origin}/api/bots/helper`, method: 'GET', origin },
      { url: `${origin}/api/bots/helper/attachments/att-1/content`, method: 'GET', origin },
      { url: `${origin}/api/bots/helper/attachments/upload`, method: 'POST', origin },
      { url: `${origin}/api/events`, method: 'GET', origin, acceptHeader: 'text/event-stream' },
      { url: `${origin}/api`, method: 'GET', origin },
      { url: `${origin}/sw.js`, method: 'GET', origin },
      { url: `${origin}/`, method: 'POST', origin },
      { url: `${origin}/assets/index-abc.js`, method: 'HEAD', origin },
      { url: `${origin}/assets/index-abc.js`, method: 'PUT', origin },
      { url: `${origin}/assets/index-abc.js`, method: 'DELETE', origin },
      { url: 'https://other.example.com/assets/index-abc.js', method: 'GET', origin },
      { url: 'https://other.example.com/', method: 'GET', origin, mode: 'navigate' },
      { url: `${origin}/assets/video-123.mp4`, method: 'GET', origin, rangeHeader: 'bytes=0-1023' },
      { url: `${origin}/events-stream`, method: 'GET', origin, acceptHeader: 'text/event-stream' },
      { url: `${origin}/unknown-data.json`, method: 'GET', origin },
      { url: `${origin}/b/helper.json`, method: 'GET', origin, mode: 'navigate' },
    ]

    for (const req of bypassed) {
      expect(classifyFetchRequest(req), `expected bypass for ${req.method} ${req.url}`).toBe('bypass')
    }
  })

  test('routes static shell, hashed assets, and SPA navigations cleanly and hides deep-link cache keys', () => {
    expect(classifyFetchRequest({ url: `${origin}/`, method: 'GET', origin, mode: 'navigate' })).toBe(
      'navigation-shell',
    )
    expect(classifyFetchRequest({ url: `${origin}/index.html`, method: 'GET', origin })).toBe('navigation-shell')
    expect(classifyFetchRequest({ url: `${origin}/b/my-bot`, method: 'GET', origin, mode: 'navigate' })).toBe(
      'navigation-shell',
    )
    expect(classifyFetchRequest({ url: `${origin}/assets/index-abc123.js`, method: 'GET', origin })).toBe(
      'hashed-asset',
    )
    expect(classifyFetchRequest({ url: `${origin}/assets/index-abc123.css`, method: 'GET', origin })).toBe(
      'hashed-asset',
    )
    expect(classifyFetchRequest({ url: `${origin}/manifest.webmanifest`, method: 'GET', origin })).toBe('static-shell')
    expect(classifyFetchRequest({ url: `${origin}/icons/icon-192.png`, method: 'GET', origin })).toBe('static-shell')

    // Deep links normalize to /index.html so bot IDs never appear in Cache Storage keys
    expect(cacheKeyForRequest(`${origin}/b/secret-bot-id`, 'navigation-shell')).toBe(SW_SHELL_CACHE_KEY)
    expect(cacheKeyForRequest(`${origin}/`, 'navigation-shell')).toBe(SW_SHELL_CACHE_KEY)
    expect(cacheKeyForRequest(`${origin}/assets/index-abc.js?v=1`, 'hashed-asset')).toBe('/assets/index-abc.js')
    expect(cacheKeyForRequest(`${origin}/manifest.webmanifest`, 'static-shell')).toBe('/manifest.webmanifest')
  })

  test('rejects non-200, opaque, download, SSE, and non-HTML navigation responses from caching', () => {
    expect(
      isCacheableShellResponse({ status: 200, type: 'basic', contentType: 'text/html; charset=utf-8' }, 'navigation-shell'),
    ).toBe(true)
    expect(
      isCacheableShellResponse({ status: 200, type: 'basic', contentType: 'application/json' }, 'navigation-shell'),
    ).toBe(false)
    expect(
      isCacheableShellResponse({ status: 200, type: 'basic', contentType: 'text/javascript; charset=utf-8' }, 'hashed-asset'),
    ).toBe(true)

    for (const status of [204, 206, 301, 302, 400, 401, 403, 404, 500, 502, 503]) {
      expect(isCacheableShellResponse({ status, type: 'basic', contentType: 'text/javascript' }, 'hashed-asset')).toBe(
        false,
      )
    }

    for (const type of ['opaque', 'opaqueredirect', 'error', 'cors']) {
      expect(isCacheableShellResponse({ status: 200, type, contentType: 'text/javascript' }, 'hashed-asset')).toBe(false)
    }

    expect(
      isCacheableShellResponse(
        { status: 200, type: 'basic', contentType: 'image/png', contentDisposition: 'attachment; filename="a.png"' },
        'static-shell',
      ),
    ).toBe(false)
    expect(
      isCacheableShellResponse({ status: 200, type: 'basic', contentType: 'text/event-stream' }, 'static-shell'),
    ).toBe(false)
  })

  test('versioned shell cache naming identifies only stale shell caches for deletion', () => {
    const active = makeShellCacheName('abc123')
    expect(active).toBe(`${SW_CACHE_PREFIX}abc123`)
    expect(isStaleShellCache(active, active)).toBe(false)
    expect(isStaleShellCache(`${SW_CACHE_PREFIX}old999`, active)).toBe(true)
    expect(isStaleShellCache('unrelated-cache-v1', active)).toBe(false)
  })
})

describe('Remote Web API client & store offline vs 401 handling', () => {
  const originalFetch = globalThis.fetch
  const originalWindow = (globalThis as { window?: unknown }).window
  const originalDocument = (globalThis as { document?: unknown }).document
  const originalEventSource = (globalThis as { EventSource?: unknown }).EventSource

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document
    } else {
      ;(globalThis as { document?: unknown }).document = originalDocument
    }
    if (originalEventSource === undefined) {
      delete (globalThis as { EventSource?: unknown }).EventSource
    } else {
      ;(globalThis as { EventSource?: unknown }).EventSource = originalEventSource
    }
    vi.restoreAllMocks()
  })

  test('distinguishes network/proxy errors from HTTP 401 in remoteApi', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch

    await expect(remoteApi.getSession()).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteNetworkError && isRemoteNetworkError(err),
    )

    // Reverse proxy 502 Bad Gateway (HTML error page) is also a network/unreachable error
    globalThis.fetch = vi.fn(
      async () => new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
    ) as unknown as typeof fetch

    await expect(remoteApi.getSession()).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteNetworkError && isRemoteNetworkError(err),
    )

    // HTTP 401 is an auth error, NOT a network error
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    ) as unknown as typeof fetch

    await expect(remoteApi.getSession()).rejects.toSatisfy(
      (err: unknown) => err instanceof RemoteApiError && err.status === 401 && !isRemoteNetworkError(err),
    )
  })

  test('store bootstrap transitions cleanly between offline, unauthenticated, and authenticated with deep-link preservation', async () => {
    const storage = new Map<string, string>()
    let currentPathname = '/b/helper'
    const mockWindow = {
      location: {
        get pathname() {
          return currentPathname
        },
      },
      history: {
        pushState: (_state: unknown, _title: string, url: string) => {
          currentPathname = url
        },
        replaceState: (_state: unknown, _title: string, url: string) => {
          currentPathname = url
        },
      },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v)
        },
        removeItem: (k: string) => {
          storage.delete(k)
        },
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    }
    const mockDocument = {
      documentElement: {
        dataset: {} as Record<string, string>,
        style: { setProperty: () => {} },
      },
      head: { appendChild: () => {} },
      createElement: () => ({ id: '', textContent: '' }),
      getElementById: () => null,
    }
    class MockEventSource {
      onopen: (() => void) | null = null
      onerror: (() => void) | null = null
      addEventListener() {}
      close() {}
    }

    ;(globalThis as { window?: unknown }).window = mockWindow
    ;(globalThis as { document?: unknown }).document = mockDocument
    ;(globalThis as { EventSource?: unknown }).EventSource = MockEventSource

    const { useRemoteBots } = await import('../src/remote-web/src/store')

    // 1. Offline/unreachable server during bootstrap -> authStatus === 'offline', preserves deep link
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch

    await useRemoteBots.getState().bootstrap()
    expect(useRemoteBots.getState().authStatus).toBe('offline')
    expect(currentPathname).toBe('/b/helper')

    // 2. Retry when server returns but session is unauthenticated -> transitions to login screen
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/session') {
        return new Response(
          JSON.stringify({ authenticated: false, apiKeyConfigured: true, profileName: 'Work', theme: 'dark' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    await useRemoteBots.getState().retryBootstrap()
    expect(useRemoteBots.getState().authStatus).toBe('unauthenticated')
    expect(useRemoteBots.getState().apiKeyConfigured).toBe(true)

    // 3. Offline again, then retry succeeds with authenticated session -> restores deep link /b/helper
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Network down')
    }) as unknown as typeof fetch
    await useRemoteBots.getState().bootstrap()
    expect(useRemoteBots.getState().authStatus).toBe('offline')

    const helperBot = {
      id: 'helper',
      name: 'Helper',
      parentBotId: null,
      profile: 'Helps out',
      createdAt: 1,
      updatedAt: 1,
      model: null,
      resolvedModel: null,
      reasoningEffort: 'medium',
      settings: { showThinkingAndTools: false },
      mcpServers: [],
      hasSession: false,
      greeted: true,
      lastMessage: '',
      lastMessageAt: null,
      unread: 0,
      pinned: false,
      busy: false,
      compacting: false,
      waitingApproval: false,
    }

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/session') {
        return new Response(
          JSON.stringify({ authenticated: true, apiKeyConfigured: true, profileName: 'Work', theme: 'dark' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/bots') {
        return new Response(
          JSON.stringify({
            bots: [helperBot],
            mcpServers: [],
            models: [],
            defaultModel: null,
            defaultReasoningEffort: 'medium',
            degraded: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/bots/helper') {
        return new Response(
          JSON.stringify({
            bot: helperBot,
            transcript: { items: [], busy: false, queued: [] },
            model: null,
            reasoningEffort: 'medium',
            models: [],
            attachments: [],
            knowledge: [],
            pins: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }) as unknown as typeof fetch

    await useRemoteBots.getState().retryBootstrap()
    expect(useRemoteBots.getState().authStatus).toBe('authenticated')
    expect(useRemoteBots.getState().activeBotId).toBe('helper')

    // 4. Explicit HTTP 401 on /api/session transitions to unauthenticated (not offline) with notice
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    ) as unknown as typeof fetch

    await useRemoteBots.getState().bootstrap()
    expect(useRemoteBots.getState().authStatus).toBe('unauthenticated')
    expect(useRemoteBots.getState().sessionNotice).toMatch(/session expired/i)

    // Clean up open mock SSE before ending test
    await useRemoteBots.getState().logout()
  })
})
