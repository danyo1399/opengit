/**
 * Pure, unit-testable Service Worker Web Push & notification-click helpers for
 * OpenGit Remote Web.
 *
 * Security & UX contract:
 * - Never trusts arbitrary external URLs from push payloads (normalizes strictly
 *   to same-origin `/notifications/:notificationId`, `/notifications`, legacy
 *   `/b/:botId`, or `/`).
 * - Always calls `registration.showNotification(...)` when the target bot chat
 *   is not actively focused in a visible same-origin window (works even when all
 *   tabs/PWA windows are closed).
 * - Suppresses duplicate OS banners for `bot_notification` when a focused,
 *   visible Remote Web window is already viewing the target `botId`'s chat
 *   (checked via `payload.botId`, independent of `payload.url`).
 * - Deduplicates notifications via stable `tag` (`opengit-bot-notif:<id>` or
 *   `opengit-card-rem:<id>`).
 * - Clicking a notification focuses/navigates an existing Remote Web window
 *   (posting `OPEN_NOTIFICATION` or legacy `OPEN_BOT_CHAT`) or opens a new
 *   window at the canonical deep-link URL.
 */

export const SW_DEFAULT_NOTIFICATION_ICON = '/icons/icon-192.png'
export const SW_DEFAULT_NOTIFICATION_BADGE = '/icons/icon-192.png'
export const SW_OPEN_NOTIFICATION_MESSAGE = 'OPEN_NOTIFICATION'
export const SW_OPEN_BOT_CHAT_MESSAGE = 'OPEN_BOT_CHAT'
export const SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE = 'PUSH_SUBSCRIPTION_CHANGED'

/** Colon-safe notification ID validation supporting UUIDs, `notif_<hex>`, and `card-rem:...` IDs without dots/slashes. */
export const SW_SAFE_NOTIFICATION_ID_RE = /^[A-Za-z0-9_:-]{1,120}$/
const SAFE_BOT_ID_RE = /^[a-z0-9_-]{1,80}$/i

const MAX_TITLE_CHARS = 120
const MAX_BODY_CHARS = 500

export interface SwPushDataReader {
  json?(): unknown
  text?(): string
}

export interface SwParsedPushPayload {
  type: 'bot_notification' | 'team_card_reminder'
  notificationId: string
  tag: string
  botId: string | null
  botName: string
  title: string
  body: string
  url: string
  icon: string
  badge: string
  at: number | null
  teamId?: string | null
  boardId?: string | null
  cardId?: string | null
  dueAt?: number | null
  missed?: boolean
}

export interface SwWindowClientLike {
  readonly url: string
  readonly focused?: boolean
  readonly visibilityState?: string
  focus(): Promise<unknown>
  navigate?(url: string): Promise<unknown>
  postMessage?(message: unknown): void
}

export interface SwNotificationLike {
  readonly tag?: string
  readonly data?: unknown
  close(): void
}

export interface SwPushScopeLike {
  readonly location: { readonly origin: string }
  readonly registration: {
    showNotification(
      title: string,
      options?: {
        body?: string
        tag?: string
        icon?: string
        badge?: string
        renotify?: boolean
        data?: Record<string, unknown>
      },
    ): Promise<void>
  }
  readonly clients: {
    matchAll(options?: { type?: 'window' | 'worker' | 'sharedworker' | 'all'; includeUncontrolled?: boolean }): Promise<
      readonly SwWindowClientLike[]
    >
    openWindow(url: string): Promise<unknown>
  }
}

function clampString(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.replace(/\r\n?/g, '\n').trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  return pathname.replace(/\/+$/, '') || '/'
}

export function isValidSwNotificationId(value: unknown): value is string {
  return typeof value === 'string' && SW_SAFE_NOTIFICATION_ID_RE.test(value)
}

function isValidSwBotId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_BOT_ID_RE.test(value)
}

/** Extract and validate a notification ID from a `/notifications/<id>` pathname, or return `null`. */
export function extractNotificationIdFromPathname(pathname: string): string | null {
  const normalized = normalizePathname(pathname)
  const match = /^\/notifications\/([^/]+)$/.exec(normalized)
  if (!match) return null
  try {
    const decoded = decodeURIComponent(match[1]!)
    return isValidSwNotificationId(decoded) ? decoded : null
  } catch {
    return null
  }
}

/**
 * Normalize a notification deep-link target strictly to a safe same-origin
 * pathname (`/notifications/:notificationId`, `/notifications`, legacy `/b/:botId`,
 * or `/`), rejecting external origins, non-http(s) schemes, `..` traversal,
 * control chars, or dot-extension paths.
 */
export function normalizeNotificationTargetUrl(
  rawUrl: unknown,
  botId: string | null,
  origin: string,
  notificationId?: string | null,
): string {
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    const candidate = rawUrl.trim()
    const hasControlOrBackslash = /[\u0000-\u001F\u007F\\]/.test(candidate)
    if (!hasControlOrBackslash && candidate.startsWith('/') && !candidate.startsWith('//')) {
      const pathOnly = candidate.split(/[?#]/, 1)[0] ?? ''
      const rawSegments = pathOnly.split('/')
      const hasTraversal = rawSegments.some((seg) => seg === '..' || seg === '.')
      if (!hasTraversal) {
        try {
          const parsed = new URL(candidate, origin)
          if (parsed.origin === origin && (parsed.protocol === 'https:' || parsed.protocol === 'http:')) {
            const pathname = normalizePathname(parsed.pathname)
            if (pathname === '/' || pathname === '/notifications') {
              return pathname
            }
            const notifMatch = /^\/notifications\/([^/]+)$/.exec(pathname)
            if (notifMatch) {
              try {
                const decoded = decodeURIComponent(notifMatch[1]!)
                if (isValidSwNotificationId(decoded)) {
                  return `/notifications/${encodeURIComponent(decoded)}`
                }
              } catch {
                // Reject malformed URI encoding.
              }
            }
            const botMatch = /^\/b\/([^/]+)$/.exec(pathname)
            if (botMatch) {
              try {
                const decoded = decodeURIComponent(botMatch[1]!)
                if (isValidSwBotId(decoded)) {
                  return `/b/${encodeURIComponent(decoded)}`
                }
              } catch {
                // Reject malformed URI encoding.
              }
            }
          }
        } catch {
          // Fall through to safe fallback.
        }
      }
    }
  }
  if (isValidSwNotificationId(notificationId)) {
    return `/notifications/${encodeURIComponent(notificationId)}`
  }
  if (isValidSwBotId(botId)) {
    return `/b/${encodeURIComponent(botId)}`
  }
  return '/'
}

function sanitizeIconPath(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && raw.startsWith('/icons/') && !raw.includes('..') && !raw.includes('//')) {
    return raw
  }
  return fallback
}

/** Parse and sanitize an incoming Web Push event payload into display fields. */
export function parsePushEventPayload(
  rawData: SwPushDataReader | string | Record<string, unknown> | null | undefined,
  origin: string,
): SwParsedPushPayload {
  let obj: Record<string, unknown> | null = null
  let fallbackBody = ''

  if (typeof rawData === 'string') {
    try {
      const parsed = JSON.parse(rawData) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      } else {
        fallbackBody = rawData
      }
    } catch {
      fallbackBody = rawData
    }
  } else if (rawData && typeof rawData === 'object') {
    const reader = rawData as SwPushDataReader
    if (typeof reader.json === 'function' || typeof reader.text === 'function') {
      try {
        const parsed = typeof reader.json === 'function' ? reader.json() : JSON.parse(reader.text?.() ?? '')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>
        }
      } catch {
        try {
          fallbackBody = typeof reader.text === 'function' ? reader.text() : ''
        } catch {
          fallbackBody = ''
        }
      }
    } else if (!Array.isArray(rawData)) {
      obj = rawData as Record<string, unknown>
    }
  }

  const type: 'bot_notification' | 'team_card_reminder' =
    obj?.type === 'team_card_reminder' ? 'team_card_reminder' : 'bot_notification'
  const botIdRaw =
    typeof obj?.botId === 'string'
      ? obj.botId.trim()
      : typeof obj?.teamId === 'string'
        ? obj.teamId.trim()
        : ''
  const botId = isValidSwBotId(botIdRaw) ? botIdRaw : null
  const teamIdRaw = typeof obj?.teamId === 'string' ? obj.teamId.trim() : ''
  const teamId = isValidSwBotId(teamIdRaw) ? teamIdRaw : null
  const boardId = typeof obj?.boardId === 'string' && obj.boardId.trim() ? obj.boardId.trim().slice(0, 80) : null
  const cardId = typeof obj?.cardId === 'string' && obj.cardId.trim() ? obj.cardId.trim().slice(0, 80) : null
  const dueAt = typeof obj?.dueAt === 'number' && Number.isFinite(obj.dueAt) ? obj.dueAt : null
  const missed = obj?.missed === true
  const botName = clampString(obj?.botName, 80) || 'OpenGit Bot'
  const rawNotificationId = typeof obj?.notificationId === 'string' ? obj.notificationId.trim() : ''
  const explicitValidNotificationId = isValidSwNotificationId(rawNotificationId) ? rawNotificationId : null
  const notificationId = explicitValidNotificationId || `notif-${Date.now()}`
  const rawTag = clampString(obj?.tag, 160)
  const tag =
    rawTag ||
    (type === 'team_card_reminder'
      ? `opengit-card-rem:${notificationId}`
      : `opengit-bot-notif:${notificationId}`)
  const title = clampString(obj?.title, MAX_TITLE_CHARS) || botName
  const body = clampString(obj?.body ?? obj?.message ?? fallbackBody, MAX_BODY_CHARS) || 'New notification'
  const url = normalizeNotificationTargetUrl(obj?.url, botId, origin, explicitValidNotificationId)
  const icon = sanitizeIconPath(obj?.icon, SW_DEFAULT_NOTIFICATION_ICON)
  const badge = sanitizeIconPath(obj?.badge, SW_DEFAULT_NOTIFICATION_BADGE)
  const at = typeof obj?.at === 'number' && Number.isFinite(obj.at) ? obj.at : null

  return {
    type,
    notificationId,
    tag,
    botId,
    botName,
    title,
    body,
    url,
    icon,
    badge,
    at,
    ...(type === 'team_card_reminder'
      ? {
          teamId: teamId ?? botId,
          boardId,
          cardId,
          dueAt,
          missed,
        }
      : {}),
  }
}

/**
 * Return true when an already-focused, visible same-origin Remote Web window is
 * viewing the exact bot chat referenced by `botIdOrTargetPath` (either a `botId`
 * or a `/b/:botId` pathname).
 */
export function isFocusedOnTargetChat(
  clients: readonly SwWindowClientLike[],
  botIdOrTargetPath: string | null,
  origin: string,
): boolean {
  if (!botIdOrTargetPath) return false
  const normalizedTarget = botIdOrTargetPath.startsWith('/')
    ? normalizePathname(botIdOrTargetPath)
    : isValidSwBotId(botIdOrTargetPath)
      ? `/b/${encodeURIComponent(botIdOrTargetPath)}`
      : ''
  if (!normalizedTarget.startsWith('/b/')) return false
  for (const client of clients) {
    if (!client.focused) continue
    if (client.visibilityState !== undefined && client.visibilityState !== 'visible') continue
    try {
      const parsed = new URL(client.url, origin)
      if (parsed.origin !== origin) continue
      if (normalizePathname(parsed.pathname) === normalizedTarget) {
        return true
      }
    } catch {
      continue
    }
  }
  return false
}

/** Handle a service-worker `push` event without relying on a live page. */
export async function handlePushNotification(
  scope: SwPushScopeLike,
  rawData: SwPushDataReader | string | Record<string, unknown> | null | undefined,
): Promise<{ shown: boolean; suppressedReason?: 'focused-same-chat'; payload: SwParsedPushPayload }> {
  const origin = scope.location.origin
  const payload = parsePushEventPayload(rawData, origin)

  let clients: readonly SwWindowClientLike[] = []
  try {
    clients = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  } catch {
    clients = []
  }

  // Check focused-chat suppression by `payload.botId` so it continues working even when `payload.url` is `/notifications/<id>`.
  if (payload.type === 'bot_notification' && isFocusedOnTargetChat(clients, payload.botId, origin)) {
    return { shown: false, suppressedReason: 'focused-same-chat', payload }
  }

  await scope.registration.showNotification(payload.title, {
    body: payload.body,
    tag: payload.tag,
    icon: payload.icon,
    badge: payload.badge,
    renotify: false,
    data: {
      url: payload.url,
      botId: payload.botId,
      notificationId: payload.notificationId,
      ...(payload.type === 'team_card_reminder' ? { type: payload.type } : {}),
      ...(payload.teamId ? { teamId: payload.teamId } : {}),
      ...(payload.boardId ? { boardId: payload.boardId } : {}),
      ...(payload.cardId ? { cardId: payload.cardId } : {}),
    },
  })

  return { shown: true, payload }
}

/**
 * Handle a service-worker `notificationclick` event by focusing/navigating an
 * existing Remote Web window (posting `OPEN_NOTIFICATION` or legacy `OPEN_BOT_CHAT`)
 * or opening a new window at the canonical target URL on cold start.
 */
export async function handleNotificationClick(
  scope: SwPushScopeLike,
  notification: SwNotificationLike,
): Promise<{ action: 'focused' | 'opened'; targetUrl: string }> {
  notification.close()
  const origin = scope.location.origin
  const rawData =
    notification.data && typeof notification.data === 'object' && !Array.isArray(notification.data)
      ? (notification.data as Record<string, unknown>)
      : {}
  const botIdRaw = typeof rawData.botId === 'string' ? rawData.botId.trim() : ''
  const botId = isValidSwBotId(botIdRaw) ? botIdRaw : null
  const notifIdRaw = typeof rawData.notificationId === 'string' ? rawData.notificationId.trim() : ''
  const dataNotificationId = isValidSwNotificationId(notifIdRaw) ? notifIdRaw : null
  const type = rawData.type === 'team_card_reminder' ? 'team_card_reminder' : undefined
  const teamIdRaw = typeof rawData.teamId === 'string' ? rawData.teamId.trim() : ''
  const teamId = isValidSwBotId(teamIdRaw) ? teamIdRaw : undefined
  const boardId = typeof rawData.boardId === 'string' && rawData.boardId.trim() ? rawData.boardId.trim().slice(0, 80) : undefined
  const cardId = typeof rawData.cardId === 'string' && rawData.cardId.trim() ? rawData.cardId.trim().slice(0, 80) : undefined

  const targetPath = normalizeNotificationTargetUrl(rawData.url, botId, origin, dataNotificationId)
  const targetFullUrl = new URL(targetPath, origin).href
  const isNotificationRoute = targetPath === '/notifications' || targetPath.startsWith('/notifications/')
  const targetNotificationId = extractNotificationIdFromPathname(targetPath) ?? (isNotificationRoute ? dataNotificationId : null)

  let clients: readonly SwWindowClientLike[] = []
  try {
    clients = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  } catch {
    clients = []
  }

  const sameOriginClients = clients.filter((client) => {
    try {
      return new URL(client.url, origin).origin === origin
    } catch {
      return false
    }
  })

  const exactMatch = sameOriginClients.find((client) => {
    try {
      return normalizePathname(new URL(client.url, origin).pathname) === targetPath
    } catch {
      return false
    }
  })

  const chosen = exactMatch ?? sameOriginClients[0]
  if (chosen) {
    try {
      if (isNotificationRoute) {
        chosen.postMessage?.({
          type: SW_OPEN_NOTIFICATION_MESSAGE,
          notificationId: targetNotificationId,
          url: targetPath,
          ...(botId ? { botId } : {}),
          ...(type ? { notificationType: type } : {}),
          ...(teamId ? { teamId } : {}),
          ...(boardId ? { boardId } : {}),
          ...(cardId ? { cardId } : {}),
        })
      } else {
        chosen.postMessage?.({
          type: SW_OPEN_BOT_CHAT_MESSAGE,
          botId,
          url: targetPath,
        })
      }
    } catch {
      // Ignore postMessage failure; fall back to navigate + focus.
    }
    if (!exactMatch && typeof chosen.navigate === 'function') {
      try {
        await chosen.navigate(targetFullUrl)
      } catch {
        // Some mobile PWAs restrict navigate() on controlled windows; postMessage already updates the route.
      }
    }
    try {
      await chosen.focus()
    } catch {
      // Ignore focus errors if OS denied focus steal.
    }
    return { action: 'focused', targetUrl: targetFullUrl }
  }

  await scope.clients.openWindow(targetFullUrl)
  return { action: 'opened', targetUrl: targetFullUrl }
}

/** Notify open Remote Web windows that the browser's push subscription rotated or expired. */
export async function handlePushSubscriptionChange(scope: SwPushScopeLike): Promise<number> {
  let clients: readonly SwWindowClientLike[] = []
  try {
    clients = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
  } catch {
    return 0
  }
  let notified = 0
  for (const client of clients) {
    try {
      client.postMessage?.({ type: SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE })
      notified += 1
    } catch {
      // Ignore individual client postMessage failures.
    }
  }
  return notified
}
