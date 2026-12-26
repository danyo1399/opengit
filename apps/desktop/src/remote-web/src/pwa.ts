/**
 * Client-side PWA lifecycle helpers for Remote Web:
 * - Non-fatal root-scoped service worker registration (`/sw.js`)
 * - `beforeinstallprompt` / `appinstalled` / standalone display-mode tracking
 *   for the optional "Install app" affordance.
 */
import { useSyncExternalStore } from 'react'

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[]
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform?: string }>
  prompt(): Promise<void>
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) return true
  if (typeof window.matchMedia === 'function') {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: minimal-ui)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches
    )
  }
  return false
}

let deferredPrompt: BeforeInstallPromptEvent | null = null
let appInstalled = false
let listenersAttached = false
let swRegistered = false
const subscribers = new Set<() => void>()

function emitChange(): void {
  for (const listener of subscribers) {
    listener()
  }
}

function getCanInstallSnapshot(): boolean {
  return Boolean(deferredPrompt && !appInstalled && !isStandaloneDisplayMode())
}

function subscribeInstallState(listener: () => void): () => void {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}

/** Attach global PWA install listeners once (idempotent). */
export function initPwaInstallListeners(): void {
  if (listenersAttached || typeof window === 'undefined') return
  listenersAttached = true

  window.addEventListener('beforeinstallprompt', (event) => {
    if (isStandaloneDisplayMode()) return
    const promptEvent = event as BeforeInstallPromptEvent
    if (typeof promptEvent.prompt !== 'function') return
    event.preventDefault()
    deferredPrompt = promptEvent
    appInstalled = false
    emitChange()
  })

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null
    appInstalled = true
    emitChange()
  })

  if (typeof window.matchMedia === 'function') {
    const media = window.matchMedia('(display-mode: standalone)')
    const onDisplayModeChange = () => {
      if (isStandaloneDisplayMode()) {
        deferredPrompt = null
      }
      emitChange()
    }
    media.addEventListener?.('change', onDisplayModeChange)
  }
}

/** Register `/sw.js` with scope `/`; failures are strictly non-fatal. */
export function registerServiceWorker(): void {
  if (swRegistered || typeof window === 'undefined' || typeof navigator === 'undefined') return
  if (!('serviceWorker' in navigator)) return
  swRegistered = true

  const doRegister = () => {
    void navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch(() => {
        // Non-fatal: app continues working normally as a browser tab.
      })
  }

  if (typeof document !== 'undefined' && document.readyState === 'complete') {
    doRegister()
  } else {
    window.addEventListener('load', doRegister, { once: true })
  }
}

/** Trigger the deferred browser install prompt if available. */
export async function triggerPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt || appInstalled || isStandaloneDisplayMode()) {
    return 'unavailable'
  }
  const promptEvent = deferredPrompt
  deferredPrompt = null
  emitChange()

  try {
    await promptEvent.prompt()
    const choice = await Promise.resolve(promptEvent.userChoice).catch(() => ({ outcome: 'dismissed' as const }))
    if (choice?.outcome === 'accepted') {
      appInstalled = true
      emitChange()
      return 'accepted'
    }
    return 'dismissed'
  } catch {
    return 'dismissed'
  }
}

export function usePwaInstall(): {
  canInstall: boolean
  triggerInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>
} {
  const canInstall = useSyncExternalStore(subscribeInstallState, getCanInstallSnapshot, () => false)
  return { canInstall, triggerInstall: triggerPwaInstall }
}
