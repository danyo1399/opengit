/**
 * Pure, unit-testable Service Worker Web Push & notification-click helpers for
 * OpenGit Remote Web.
 *
 * Security & UX contract:
 * - Never trusts arbitrary external URLs from push payloads (normalizes strictly
 *   to same-origin `/b/:botId` or `/`).
 * - Always calls `registration.showNotification(...)` when the target bot chat
 *   is not actively focused in a visible same-origin window (works even when all
 *   tabs/PWA windows are closed).
 * - Suppresses duplicate OS banners when a focused, visible Remote Web window is
 *   already viewing the exact same bot chat (SSE still delivers the durable card).
 * - Deduplicates notifications via stable `tag` (`opengit-bot-notif:<id>`).
 * - Clicking a notification focuses/navigates an existing Remote Web window or
 *   opens a new window at the bot chat deep-link URL.
 */

export const SW_DEFAULT_NOTIFICATION_ICON = '/icons/icon-192.png'
export const SW_DEFAULT_NOTIFICATION_BADGE = '/icons/icon-192.png'
export const SW_OPEN_BOT_CHAT_MESSAGE = 'OPEN_BOT_CHAT'
export const SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE = 'PUSH_SUBSCRIPTION_CHANGED'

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

/**
 * Normalize a notification deep-link target strictly to a safe same-origin
 * pathname (`/` or `/b/<botId>`), rejecting external origins or non-http schemes.
 */
export function normalizeNotificationTargetUrl(
  rawUrl: unknown,
  botId: string | null,
  origin: string,
): string {
  if (typeof rawUrl === 'string' && rawUrl.trim()) {
    const candidate = rawUrl.trim()
    if (candidate.startsWith('/') && !candidate.startsWith('//')) {
      try {
        const parsed = new URL(candidate, origin)
        if (parsed.origin === origin) {
          return normalizePathname(parsed.pathname)
        }
      } catch {
        // Fall through to botId fallback.
      }
    }
  }
  if (botId && /^[a-z0-9_-]{1,80}$/i.test(botId)) {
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
  const botId = botIdRaw && /^[a-z0-9_-]{1,80}$/i.test(botIdRaw) ? botIdRaw : null
  const teamIdRaw = typeof obj?.teamId === 'string' ? obj.teamId.trim() : ''
  const teamId = teamIdRaw && /^[a-z0-9_-]{1,80}$/i.test(teamIdRaw) ? teamIdRaw : null
  const boardId = typeof obj?.boardId === 'string' && obj.boardId.trim() ? obj.boardId.trim().slice(0, 80) : null
  const cardId = typeof obj?.cardId === 'string' && obj.cardId.trim() ? obj.cardId.trim().slice(0, 80) : null
  const dueAt = typeof obj?.dueAt === 'number' && Number.isFinite(obj.dueAt) ? obj.dueAt : null
  const missed = obj?.missed === true
  const botName = clampString(obj?.botName, 80) || 'OpenGit Bot'
  const notificationId = clampString(obj?.notificationId, 120) || `notif-${Date.now()}`
  const rawTag = clampString(obj?.tag, 160)
  const tag =
    rawTag ||
    (type === 'team_card_reminder'
      ? `opengit-card-rem:${notificationId}`
      : `opengit-bot-notif:${notificationId}`)
  const title = clampString(obj?.title, MAX_TITLE_CHARS) || botName
  const body = clampString(obj?.body ?? obj?.message ?? fallbackBody, MAX_BODY_CHARS) || 'New notification'
  const url = normalizeNotificationTargetUrl(obj?.url, botId, origin)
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
 * viewing the exact bot chat referenced by `targetPath` (`/b/:botId`).
 */
export function isFocusedOnTargetChat(
  clients: readonly SwWindowClientLike[],
  targetPath: string,
  origin: string,
): boolean {
  const normalizedTarget = normalizePathname(targetPath)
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

  if (payload.type === 'bot_notification' && isFocusedOnTargetChat(clients, payload.url, origin)) {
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

/** Handle a service-worker `notificationclick` event by focusing/navigating or opening the bot chat. */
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
  const botId = typeof rawData.botId === 'string' && rawData.botId.trim() ? rawData.botId.trim() : null
  const targetPath = normalizeNotificationTargetUrl(rawData.url, botId, origin)
  const targetFullUrl = new URL(targetPath, origin).href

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
      chosen.postMessage?.({
        type: SW_OPEN_BOT_CHAT_MESSAGE,
        botId,
        url: targetPath,
      })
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
