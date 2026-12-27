/**
 * App-shell-only Service Worker for OpenGit Remote Web.
 *
 * Security & privacy contract:
 * - Caches ONLY the static UI shell (`/index.html`, manifest, icons, and Vite `/assets/*`).
 * - NEVER intercepts, caches, or persists `/api/*`, SSE streams, attachments, uploads,
 *   non-GET requests, cross-origin requests, range requests, or non-200/opaque responses.
 * - Never stores deep-link paths (`/b/:botId`) as Cache Storage keys.
 * - Does not unconditionally force `skipWaiting()` on updates so active chats are not disrupted.
 */
import {
  SW_SHELL_CACHE_KEY,
  SW_STATIC_SHELL_PATHS,
  cacheKeyForRequest,
  classifyFetchRequest,
  isCacheableShellResponse,
  isStaleShellCache,
  makeShellCacheName,
  type SwCacheableStrategy,
} from './swPolicy'
import {
  handleNotificationClick,
  handlePushNotification,
  handlePushSubscriptionChange,
  type SwNotificationLike,
  type SwPushDataReader,
  type SwPushScopeLike,
} from './swPush'

declare const __OPENGIT_SW_CACHE_VERSION__: string
declare const __OPENGIT_SW_PRECACHE_URLS__: string[]

interface SwExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void
}

interface SwFetchEvent extends SwExtendableEvent {
  readonly request: Request
  respondWith(response: Promise<Response> | Response): void
}

interface SwMessageEvent extends Event {
  readonly data: unknown
}

interface SwPushEvent extends SwExtendableEvent {
  readonly data: SwPushDataReader | null
}

interface SwNotificationClickEvent extends SwExtendableEvent {
  readonly notification: SwNotificationLike
}

interface SwGlobalScope extends SwPushScopeLike {
  readonly location: Location
  readonly clients: SwPushScopeLike['clients'] & { claim(): Promise<void> }
  skipWaiting(): Promise<void>
  addEventListener(type: 'install', listener: (event: SwExtendableEvent) => void): void
  addEventListener(type: 'activate', listener: (event: SwExtendableEvent) => void): void
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void
  addEventListener(type: 'push', listener: (event: SwPushEvent) => void): void
  addEventListener(type: 'notificationclick', listener: (event: SwNotificationClickEvent) => void): void
  addEventListener(type: 'pushsubscriptionchange', listener: (event: SwExtendableEvent) => void): void
}

const sw = globalThis as unknown as SwGlobalScope

const CACHE_VERSION =
  typeof __OPENGIT_SW_CACHE_VERSION__ === 'string' && __OPENGIT_SW_CACHE_VERSION__
    ? __OPENGIT_SW_CACHE_VERSION__
    : 'v1'

const CACHE_NAME = makeShellCacheName(CACHE_VERSION)

const PRECACHE_URLS: readonly string[] =
  Array.isArray(__OPENGIT_SW_PRECACHE_URLS__) && __OPENGIT_SW_PRECACHE_URLS__.length > 0
    ? __OPENGIT_SW_PRECACHE_URLS__
    : [...SW_STATIC_SHELL_PATHS]

function describeResponse(response: Response) {
  return {
    status: response.status,
    type: response.type,
    contentType: response.headers.get('content-type'),
    contentDisposition: response.headers.get('content-disposition'),
  }
}

async function safeCachePut(cache: Cache, key: string, response: Response): Promise<void> {
  try {
    await cache.put(key, response)
  } catch {
    // Guard against quota errors or browser cache storage failures.
  }
}

async function precacheAppShell(): Promise<void> {
  const cache = await caches.open(CACHE_NAME)
  const seenKeys = new Set<string>()

  await Promise.all(
    PRECACHE_URLS.map(async (rawPath) => {
      const url = new URL(rawPath, sw.location.origin).href
      const strategy = classifyFetchRequest({
        url,
        method: 'GET',
        origin: sw.location.origin,
      })
      if (strategy === 'bypass') return
      const cacheKey = cacheKeyForRequest(url, strategy)
      if (seenKeys.has(cacheKey)) return
      seenKeys.add(cacheKey)

      try {
        const response = await fetch(url, { cache: 'no-cache', credentials: 'same-origin' })
        if (isCacheableShellResponse(describeResponse(response), strategy)) {
          await safeCachePut(cache, cacheKey, response)
        }
      } catch {
        // Non-fatal: individual optional precache failures should not brick the app.
      }
    }),
  )
}

async function cleanupOldCaches(): Promise<void> {
  const keys = await caches.keys()
  await Promise.all(
    keys
      .filter((key) => isStaleShellCache(key, CACHE_NAME))
      .map((key) => caches.delete(key).catch(() => false)),
  )
}

async function handleNavigationShell(request: Request): Promise<Response> {
  const cache = await caches.open(CACHE_NAME)
  try {
    const response = await fetch(request)
    if (isCacheableShellResponse(describeResponse(response), 'navigation-shell')) {
      void safeCachePut(cache, SW_SHELL_CACHE_KEY, response.clone())
    }
    return response
  } catch {
    const cached = await cache.match(SW_SHELL_CACHE_KEY)
    if (cached) return cached
    return new Response('OpenGit desktop is unreachable.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }
}

async function handleHashedAsset(request: Request, cacheKey: string): Promise<Response> {
  const cache = await caches.open(CACHE_NAME)
  const cached = await cache.match(cacheKey)
  if (cached) return cached

  const response = await fetch(request)
  if (isCacheableShellResponse(describeResponse(response), 'hashed-asset')) {
    void safeCachePut(cache, cacheKey, response.clone())
  }
  return response
}

async function handleStaticShell(request: Request, strategy: SwCacheableStrategy, cacheKey: string): Promise<Response> {
  const cache = await caches.open(CACHE_NAME)
  try {
    const response = await fetch(request)
    if (isCacheableShellResponse(describeResponse(response), strategy)) {
      void safeCachePut(cache, cacheKey, response.clone())
    }
    return response
  } catch (err) {
    const cached = await cache.match(cacheKey)
    if (cached) return cached
    throw err
  }
}

sw.addEventListener('install', (event) => {
  event.waitUntil(precacheAppShell())
})

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    cleanupOldCaches().then(() => sw.clients.claim()),
  )
})

sw.addEventListener('message', (event) => {
  if (event.data && typeof event.data === 'object' && (event.data as { type?: unknown }).type === 'SKIP_WAITING') {
    void sw.skipWaiting()
  }
})

sw.addEventListener('fetch', (event) => {
  const req = event.request
  const strategy = classifyFetchRequest({
    url: req.url,
    method: req.method,
    origin: sw.location.origin,
    mode: req.mode,
    destination: req.destination,
    cache: req.cache,
    acceptHeader: req.headers.get('accept'),
    rangeHeader: req.headers.get('range'),
  })

  if (strategy === 'bypass') {
    return
  }

  const cacheKey = cacheKeyForRequest(req.url, strategy)

  if (strategy === 'navigation-shell') {
    event.respondWith(handleNavigationShell(req))
    return
  }

  if (strategy === 'hashed-asset') {
    event.respondWith(handleHashedAsset(req, cacheKey))
    return
  }

  event.respondWith(handleStaticShell(req, strategy, cacheKey))
})

sw.addEventListener('push', (event) => {
  event.waitUntil(handlePushNotification(sw, event.data))
})

sw.addEventListener('notificationclick', (event) => {
  event.waitUntil(handleNotificationClick(sw, event.notification))
})

sw.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(handlePushSubscriptionChange(sw))
})
