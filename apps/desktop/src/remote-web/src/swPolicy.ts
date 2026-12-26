/**
 * Pure, side-effect-free caching policy helpers for the Remote Web app-shell
 * service worker. Shared between the built `sw.js` and unit tests so the
 * security boundary (never caching `/api/*`, SSE, attachments, or user data)
 * is directly verified.
 */

export const SW_CACHE_PREFIX = 'opengit-remote-shell-'
export const SW_SHELL_CACHE_KEY = '/index.html'

export const SW_STATIC_SHELL_PATHS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
] as const

export type SwFetchStrategy = 'bypass' | 'navigation-shell' | 'hashed-asset' | 'static-shell'
export type SwCacheableStrategy = Exclude<SwFetchStrategy, 'bypass'>

export interface SwRequestDescriptor {
  url: string
  method: string
  origin: string
  mode?: string
  destination?: string
  cache?: string
  acceptHeader?: string | null
  rangeHeader?: string | null
}

export interface SwResponseDescriptor {
  status: number
  type?: string
  contentType?: string | null
  contentDisposition?: string | null
}

export function makeShellCacheName(version: string): string {
  const clean = version.trim() || 'v1'
  return `${SW_CACHE_PREFIX}${clean}`
}

export function isStaleShellCache(cacheName: string, activeCacheName: string): boolean {
  return cacheName !== activeCacheName && cacheName.startsWith(SW_CACHE_PREFIX)
}

function hasFileExtension(pathname: string): boolean {
  const lastSegment = pathname.split('/').pop() ?? ''
  return /\.[a-z0-9]{1,12}$/i.test(lastSegment)
}

/**
 * Decide how the service worker should handle a fetch request.
 *
 * Security-critical invariants:
 * - Only same-origin GET requests are ever considered.
 * - `/api`, `/api/*`, `/sw.js`, range requests, and SSE streams are ALWAYS bypassed.
 * - Only allowlisted static shell paths, `/assets/*`, and SPA document navigations
 *   are handled; all other paths bypass the service worker completely.
 */
export function classifyFetchRequest(req: SwRequestDescriptor): SwFetchStrategy {
  if (req.method.toUpperCase() !== 'GET') return 'bypass'
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return 'bypass'

  let parsed: URL
  try {
    parsed = new URL(req.url)
  } catch {
    return 'bypass'
  }

  if (parsed.origin !== req.origin) return 'bypass'

  const pathname = parsed.pathname

  // Explicit denylist: never intercept API routes, SSE, attachments, or the SW script itself.
  if (pathname === '/api' || pathname.startsWith('/api/')) return 'bypass'
  if (pathname === '/sw.js') return 'bypass'
  if (req.rangeHeader && req.rangeHeader.trim().length > 0) return 'bypass'
  if (req.acceptHeader && req.acceptHeader.toLowerCase().includes('text/event-stream')) return 'bypass'

  // Hashed immutable Vite assets under /assets/
  if (pathname.startsWith('/assets/')) return 'hashed-asset'

  // Static PWA metadata and icon files
  if (pathname === '/manifest.webmanifest' || pathname.startsWith('/icons/')) {
    return 'static-shell'
  }

  // SPA document navigations (e.g., `/`, `/index.html`, `/b/:botId`)
  const isNavigation =
    req.mode === 'navigate' || req.destination === 'document' || pathname === '/' || pathname === '/index.html'
  if (isNavigation) {
    if (pathname !== '/' && pathname !== '/index.html' && hasFileExtension(pathname)) {
      return 'bypass'
    }
    return 'navigation-shell'
  }

  return 'bypass'
}

/**
 * Verify that an HTTP response is safe to store in Cache Storage.
 * Never caches non-200 responses, opaque/cross-origin responses, downloads, or SSE streams.
 */
export function isCacheableShellResponse(res: SwResponseDescriptor, strategy: SwCacheableStrategy): boolean {
  if (res.status !== 200) return false
  if (res.type !== undefined && res.type !== 'basic') return false

  const disposition = (res.contentDisposition ?? '').trim()
  if (/^attachment\b/i.test(disposition)) return false

  const contentType = (res.contentType ?? '').toLowerCase()
  if (contentType.includes('text/event-stream')) return false

  if (strategy === 'navigation-shell') {
    return contentType.includes('text/html')
  }

  return true
}

/**
 * Map a request URL to its canonical Cache Storage key.
 * Navigation requests always share `/index.html` so deep-link URLs (such as `/b/:botId`)
 * are never recorded in Cache Storage.
 */
export function cacheKeyForRequest(url: string, strategy: SwCacheableStrategy): string {
  if (strategy === 'navigation-shell') return SW_SHELL_CACHE_KEY
  try {
    return new URL(url).pathname
  } catch {
    return url
  }
}
