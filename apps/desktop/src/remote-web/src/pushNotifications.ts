/**
 * Browser-side Web Push capability detection, VAPID key conversion, and
 * current-device subscription lifecycle helpers for OpenGit Remote Web.
 *
 * Pure capability checks accept an injectable environment descriptor so
 * secure-context, iOS standalone PWA, unsupported browser, and revoked
 * permission states can be unit-tested deterministically.
 */
import {
  defaultPushDeviceName,
  parseUserAgentSummary,
  type RemoteWebPushDeviceSummary,
  type RemoteWebPushSubscriptionInput,
} from '@shared/remoteWeb'
import { remoteApi } from './api'
import { isStandaloneDisplayMode } from './pwa'

export type PushCapabilityStatus =
  | { kind: 'ios-install-required'; title: string; message: string }
  | { kind: 'insecure-context'; title: string; message: string }
  | { kind: 'unsupported'; title: string; message: string }
  | { kind: 'permission-denied'; title: string; message: string }
  | { kind: 'available'; permission: 'default' | 'granted' }

export interface PushCapabilityEnvironment {
  isSecureContext: boolean
  userAgent: string
  platform: string
  maxTouchPoints: number
  isStandalone: boolean
  hasNotificationApi: boolean
  hasServiceWorker: boolean
  hasPushManager: boolean
  notificationPermission: NotificationPermission | 'unsupported'
}

/** Detect iOS/iPadOS browsers (including iPadOS 13+ reporting MacIntel with touch points). */
export function isIosDevice(env: Pick<PushCapabilityEnvironment, 'userAgent' | 'platform' | 'maxTouchPoints'>): boolean {
  if (/iPhone|iPad|iPod/i.test(env.userAgent)) return true
  if (env.platform === 'MacIntel' && env.maxTouchPoints > 1) return true
  return false
}

/** Read current browser capability environment safely (SSR/test tolerant). */
export function readBrowserPushEnvironment(): PushCapabilityEnvironment {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isSecureContext: false,
      userAgent: '',
      platform: '',
      maxTouchPoints: 0,
      isStandalone: false,
      hasNotificationApi: false,
      hasServiceWorker: false,
      hasPushManager: false,
      notificationPermission: 'unsupported',
    }
  }
  const hasNotificationApi = typeof window.Notification !== 'undefined'
  const hasServiceWorker = 'serviceWorker' in navigator && Boolean(navigator.serviceWorker)
  const hasPushManager = 'PushManager' in window
  return {
    isSecureContext: Boolean(window.isSecureContext),
    userAgent: navigator.userAgent ?? '',
    platform: navigator.platform ?? '',
    maxTouchPoints: typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0,
    isStandalone: isStandaloneDisplayMode(),
    hasNotificationApi,
    hasServiceWorker,
    hasPushManager,
    notificationPermission: hasNotificationApi ? window.Notification.permission : 'unsupported',
  }
}

/**
 * Evaluate whether Web Push notifications can be enabled on this browser/device,
 * returning explicit actionable instructions whenever unavailable.
 */
export function detectPushCapabilities(
  env: PushCapabilityEnvironment = readBrowserPushEnvironment(),
): PushCapabilityStatus {
  if (!env.isSecureContext) {
    return {
      kind: 'insecure-context',
      title: 'HTTPS required for push notifications',
      message:
        'Browser push notifications require a secure context (HTTPS or localhost). Open Remote Web through your HTTPS tunnel (such as Cloudflare Tunnel) to enable notifications on this device.',
    }
  }

  if (isIosDevice(env) && !env.isStandalone) {
    return {
      kind: 'ios-install-required',
      title: 'Install to Home Screen first',
      message:
        'On iPhone and iPad, Web Push is only available for installed Home Screen apps. Tap Share › Add to Home Screen, then open OpenGit Bots from your Home Screen to enable notifications.',
    }
  }

  if (!env.hasNotificationApi || !env.hasServiceWorker || !env.hasPushManager) {
    return {
      kind: 'unsupported',
      title: 'Push notifications unavailable in this browser',
      message:
        'This browser does not expose the Notification, Service Worker, and Push APIs required for background notifications. You will still receive live in-app updates while Remote Web is open.',
    }
  }

  if (env.notificationPermission === 'denied') {
    return {
      kind: 'permission-denied',
      title: 'Notifications are blocked',
      message:
        'Notification permission is currently blocked for this site. Allow notifications in your browser or OS site settings, then return here to enable push notifications.',
    }
  }

  return {
    kind: 'available',
    permission: env.notificationPermission === 'granted' ? 'granted' : 'default',
  }
}

/** Convert a base64url VAPID public key string into a `Uint8Array` for `pushManager.subscribe`. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4)
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(base64)
  const buffer = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function bytesToBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/** Extract standard `{ endpoint, keys: { p256dh, auth }, expirationTime }` from a browser `PushSubscription`. */
export function serializePushSubscription(sub: PushSubscription): RemoteWebPushSubscriptionInput | null {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.endpoint) return null
  const json = typeof sub.toJSON === 'function' ? sub.toJSON() : null
  let p256dh = json?.keys?.p256dh ?? ''
  let auth = json?.keys?.auth ?? ''

  if ((!p256dh || !auth) && typeof sub.getKey === 'function') {
    const p256dhBuf = sub.getKey('p256dh')
    const authBuf = sub.getKey('auth')
    if (p256dhBuf && !p256dh) p256dh = bytesToBase64Url(p256dhBuf)
    if (authBuf && !auth) auth = bytesToBase64Url(authBuf)
  }

  if (!p256dh || !auth) return null
  return {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
    ...(sub.expirationTime !== undefined ? { expirationTime: sub.expirationTime } : {}),
  }
}

/** Suggest a readable default name for the current browser/device. */
export function suggestCurrentDeviceName(): string {
  const env = readBrowserPushEnvironment()
  const parsed = parseUserAgentSummary(env.userAgent, env.platform)
  return defaultPushDeviceName({
    browser: parsed.browser,
    os: parsed.os,
    standalone: env.isStandalone,
  })
}

async function getServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
    return null
  }
  try {
    const existing = await navigator.serviceWorker.getRegistration('/')
    if (existing) return existing
  } catch {
    // Fall through to register/ready.
  }
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  } catch {
    try {
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 5_000)),
      ])
    } catch {
      return null
    }
  }
}

/** Inspect whether this browser currently holds a `PushSubscription` on the registered SW. */
export async function getBrowserPushSubscription(): Promise<PushSubscription | null> {
  const reg = await getServiceWorkerRegistration()
  if (!reg || !reg.pushManager) return null
  try {
    return await reg.pushManager.getSubscription()
  } catch {
    return null
  }
}

/**
 * Subscribe this browser/device via an explicit user gesture:
 * 1. Requests `Notification.requestPermission()` if not already granted.
 * 2. Registers/loads `/sw.js` and subscribes via `pushManager.subscribe`.
 * 3. Posts the subscription + metadata to the authenticated server.
 */
export async function enrollCurrentDevicePush(input: {
  vapidPublicKey: string
  name?: string
}): Promise<RemoteWebPushDeviceSummary> {
  const capability = detectPushCapabilities()
  if (capability.kind !== 'available') {
    throw new Error(capability.message)
  }

  let permission = window.Notification.permission
  if (permission !== 'granted') {
    permission = await window.Notification.requestPermission()
  }
  if (permission !== 'granted') {
    throw new Error(
      permission === 'denied'
        ? 'Notification permission was blocked. Allow notifications in your browser settings to enable push alerts.'
        : 'Notification permission was dismissed. Grant permission to enable push alerts on this device.',
    )
  }

  const reg = await getServiceWorkerRegistration()
  if (!reg || !reg.pushManager) {
    throw new Error('Service worker push manager is unavailable in this browser.')
  }

  const applicationServerKey = urlBase64ToUint8Array(input.vapidPublicKey)
  let subscription = await reg.pushManager.getSubscription().catch(() => null)
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    })
  } else {
    // If an existing subscription uses a different VAPID key (e.g. after rotation), replace it cleanly.
    const existingKey = subscription.options?.applicationServerKey
    if (existingKey) {
      const existingEncoded = bytesToBase64Url(existingKey)
      if (existingEncoded && existingEncoded !== input.vapidPublicKey) {
        await subscription.unsubscribe().catch(() => false)
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey,
        })
      }
    }
  }

  const serialized = serializePushSubscription(subscription)
  if (!serialized) {
    throw new Error('Browser returned an incomplete push subscription.')
  }

  const env = readBrowserPushEnvironment()
  const { device } = await remoteApi.enrollPushDevice({
    subscription: serialized,
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    standalone: env.isStandalone,
    platform: env.platform || undefined,
  })
  return device
}

/** Unsubscribe this device on both the server and the local browser `PushManager`. */
export async function unsubscribeCurrentDevicePush(): Promise<void> {
  await remoteApi.removePushDevice()
  await bestEffortUnsubscribeBrowserPush()
}

/** Best-effort local `pushManager.unsubscribe()` (never throws; used on logout / sign-out-all). */
export async function bestEffortUnsubscribeBrowserPush(): Promise<void> {
  try {
    const sub = await getBrowserPushSubscription()
    if (sub) {
      await sub.unsubscribe().catch(() => false)
    }
  } catch {
    // Non-fatal cleanup.
  }
}
