import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import net from 'node:net'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterEach, describe, expect, test } from 'vitest'
import { configureAi, launchApp, type LaunchedApp } from './harness'

let app: LaunchedApp | null = null
let browser: Browser | null = null
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await browser?.close().catch(() => undefined)
  browser = null
  await app?.close().catch(() => undefined)
  app = null
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo
      srv.close((err) => (err ? reject(err) : resolve(addr.port)))
    })
    srv.on('error', reject)
  })
}

function makeDevicePushKeys() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    privateKey: ecdh.getPrivateKey(),
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

function decryptAes128GcmPayload(
  body: Buffer,
  recipientPrivateKey: Buffer,
  recipientAuthBase64Url: string,
): Record<string, unknown> {
  const salt = body.subarray(0, 16)
  const idLen = body[20]
  const asPublic = body.subarray(21, 21 + idLen)
  const ctWithTag = body.subarray(21 + idLen)
  const ct = ctWithTag.subarray(0, ctWithTag.byteLength - 16)
  const tag = ctWithTag.subarray(ctWithTag.byteLength - 16)

  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(recipientPrivateKey)
  const uaPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(asPublic)
  const authSecret = Buffer.from(recipientAuthBase64Url, 'base64url')

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12))

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(tag)
  const padded = Buffer.concat([decipher.update(ct), decipher.final()])
  let end = padded.byteLength - 1
  while (end >= 0 && padded[end] === 0x00) end -= 1
  return JSON.parse(padded.subarray(0, end).toString('utf8')) as Record<string, unknown>
}

interface RecordedPushRequest {
  url: string
  authorization: string
  contentEncoding: string
  ttl: string
  body: Buffer
}

async function startMockPushGateway() {
  const requests: RecordedPushRequest[] = []
  let nextStatus = 201
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    req.on('end', () => {
      requests.push({
        url: req.url ?? '/',
        authorization: String(req.headers.authorization ?? ''),
        contentEncoding: String(req.headers['content-encoding'] ?? ''),
        ttl: String(req.headers.ttl ?? ''),
        body: Buffer.concat(chunks),
      })
      res.writeHead(nextStatus, { 'Content-Type': 'text/plain' })
      res.end(nextStatus >= 200 && nextStatus < 300 ? 'ok' : 'error')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as net.AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    setStatus(status: number) {
      nextStatus = status
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : typeof (part as { text?: unknown })?.text === 'string'
            ? (part as { text: string }).text
            : '',
      )
      .join('')
  }
  return ''
}

async function startStandInAi(
  reply: (lastUser: string, toolResultCount: number) =>
    | { type: 'text'; text: string }
    | { type: 'tool_call'; id: string; name: string; args: Record<string, unknown> },
) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += String(chunk)
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'stand-in', object: 'model' }] }))
        return
      }
      const parsed = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown }>
        stream?: boolean
      }
      const msgs = parsed.messages ?? []
      const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user')
      const lastUser = lastUserIdx >= 0 ? extractText(msgs[lastUserIdx]?.content) : ''
      const afterLastUser = lastUserIdx >= 0 ? msgs.slice(lastUserIdx + 1) : msgs
      const toolResultCount = afterLastUser.filter((m) => m.role === 'tool').length
      const turn = reply(lastUser, toolResultCount)

      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        if (turn.type === 'tool_call') {
          res.end(
            [
              `data: ${JSON.stringify({
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: turn.id,
                          type: 'function',
                          function: { name: turn.name, arguments: JSON.stringify(turn.args) },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
              'data: [DONE]\n\n',
            ].join(''),
          )
          return
        }
        res.end(
          [
            `data: ${JSON.stringify({
              choices: [{ index: 0, delta: { role: 'assistant', content: turn.text }, finish_reason: null }],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
            'data: [DONE]\n\n',
          ].join(''),
        )
        return
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'stand-in',
          choices: [{ message: { role: 'assistant', content: turn.type === 'text' ? turn.text : '' }, finish_reason: 'stop' }],
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as net.AddressInfo
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function enableRemoteAccessInPreferences(desktopPage: Page, port: number): Promise<{ url: string; apiKey: string }> {
  await desktopPage.getByRole('button', { name: 'Preferences' }).click()
  await desktopPage.getByRole('button', { name: 'Remote Access', exact: true }).click()
  await desktopPage.getByTestId('preferences-remote-access').waitFor()

  const portInput = desktopPage.getByTestId('remote-web-port')
  await portInput.fill(String(port))
  await desktopPage.getByTestId('remote-web-port-apply').click()

  const toggle = desktopPage.getByTestId('remote-web-enabled')
  if ((await toggle.getAttribute('aria-checked')) !== 'true') {
    await toggle.click()
  }
  await expect.poll(() => desktopPage.getByTestId('remote-web-status').getAttribute('data-status')).toBe('running')

  await desktopPage.getByTestId('remote-web-generate-key').click()
  await desktopPage.getByTestId('remote-web-key-reveal').waitFor()
  const keyText = (await desktopPage.getByTestId('remote-web-key-value').textContent())?.trim() ?? ''
  expect(keyText).toMatch(/^ogk_/)
  await desktopPage.getByTestId('remote-web-key-dismiss').click()
  return { url: `http://127.0.0.1:${port}`, apiKey: keyText }
}

/** Inject a deterministic browser PushManager + Notification mock onto a Playwright page. */
async function installPushMockOnPage(
  page: Page,
  config: {
    endpoint: string
    p256dh: string
    auth: string
    mode?: 'available' | 'insecure' | 'ios-browser' | 'unsupported'
  },
) {
  await page.addInitScript((opts) => {
    const mode = opts.mode ?? 'available'
    if (mode === 'insecure') {
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true })
      return
    }
    if (mode === 'ios-browser') {
      Object.defineProperty(navigator, 'userAgent', {
        value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
        configurable: true,
      })
      Object.defineProperty(navigator, 'standalone', { value: false, configurable: true })
      return
    }
    if (mode === 'unsupported') {
      try {
        delete (window as unknown as Record<string, unknown>).PushManager
      } catch {
        Object.defineProperty(window, 'PushManager', { value: undefined, configurable: true })
      }
      return
    }

    let currentPermission: NotificationPermission = 'default'
    let activeSub: unknown = null
    let subscribeCalls = 0
    let unsubscribeCalls = 0
    ;(window as unknown as Record<string, unknown>).__pushMockStats = () => ({
      subscribeCalls,
      unsubscribeCalls,
      hasSub: Boolean(activeSub),
      permission: currentPermission,
    })

    const MockNotification = function () {} as unknown as typeof Notification
    Object.defineProperty(MockNotification, 'permission', {
      get: () => currentPermission,
      configurable: true,
    })
    MockNotification.requestPermission = async () => {
      currentPermission = 'granted'
      return 'granted'
    }
    Object.defineProperty(window, 'Notification', { value: MockNotification, configurable: true })
    if (!('PushManager' in window)) {
      Object.defineProperty(window, 'PushManager', { value: function PushManager() {}, configurable: true })
    }

    const makeSubscription = (appKey: ArrayBuffer | Uint8Array | null) => ({
      endpoint: opts.endpoint,
      expirationTime: null,
      options: { userVisibleOnly: true, applicationServerKey: appKey },
      toJSON() {
        return {
          endpoint: opts.endpoint,
          expirationTime: null,
          keys: { p256dh: opts.p256dh, auth: opts.auth },
        }
      },
      async unsubscribe() {
        unsubscribeCalls += 1
        activeSub = null
        return true
      },
    })

    const mockPushManager = {
      async getSubscription() {
        return activeSub
      },
      async subscribe(subOpts?: { applicationServerKey?: ArrayBuffer | Uint8Array | null }) {
        subscribeCalls += 1
        activeSub = makeSubscription(subOpts?.applicationServerKey ?? null)
        return activeSub
      },
    }

    const swListeners = new Set<(event: MessageEvent) => void>()
    ;(window as unknown as Record<string, unknown>).__dispatchSwMessage = (data: unknown) => {
      const evt = new MessageEvent('message', { data })
      for (const fn of swListeners) fn(evt)
    }

    const mockRegistration = {
      scope: `${window.location.origin}/`,
      pushManager: mockPushManager,
    }

    const mockSwContainer = {
      ready: Promise.resolve(mockRegistration),
      async register() {
        return mockRegistration
      },
      async getRegistration() {
        return mockRegistration
      },
      addEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === 'message') swListeners.add(fn)
      },
      removeEventListener(type: string, fn: (event: MessageEvent) => void) {
        if (type === 'message') swListeners.delete(fn)
      },
    }

    Object.defineProperty(navigator, 'serviceWorker', {
      value: mockSwContainer,
      configurable: true,
    })
  }, config)
}

async function signInRemoteWeb(page: Page, url: string, apiKey: string) {
  await page.goto(url)
  await page.getByTestId('remote-login-key').fill(apiKey)
  await page.getByTestId('remote-login-submit').click()
  await page.getByTestId('remote-app-shell').waitFor()
}

describe('Remote Web Web Push device subscriptions & notify_user delivery (E2E)', () => {
  test('enrolls, renames, unsubscribes, re-enables, cleans up on sign-out, syncs live with Desktop Preferences, and shows capability guidance with zero CSP violations', async () => {
    const port = await findFreeLoopbackPort()
    const pushGateway = await startMockPushGateway()
    cleanups.push(() => pushGateway.close())

    app = await launchApp({
      env: { OPENGIT_TEST_PUSH_ALLOW_LOOPBACK: '1' },
    })
    const { url, apiKey } = await enableRemoteAccessInPreferences(app.page, port)

    // Verify Preferences › Remote Access no longer renders notification device controls and links to Notifications.
    const desktopPage = app.page
    expect(await desktopPage.getByTestId('remote-web-push-devices-section').count()).toBe(0)
    expect(await desktopPage.getByTestId('remote-web-vapid-subject').count()).toBe(0)
    await desktopPage.getByTestId('remote-web-security-warning').waitFor()
    await desktopPage.getByTestId('remote-web-pwa-guidance').waitFor()
    await desktopPage.getByTestId('remote-web-notifications-link').waitFor()

    // Verify Preferences › General no longer duplicates the System notifications toggle.
    await desktopPage.getByRole('button', { name: 'General', exact: true }).click()
    await desktopPage.getByTestId('preferences-general').waitFor()
    expect(await desktopPage.getByTestId('preferences-general').getByRole('switch', { name: 'System notifications' }).count()).toBe(0)
    expect(await desktopPage.getByTestId('preferences-general').getByRole('heading', { name: 'Notifications' }).count()).toBe(0)

    // Verify Notifications nav placement (after Bots, before Remote Access) and Remote Access cross-link navigation.
    const navLabels = await desktopPage.locator('.og-pref__navitem').allTextContents()
    expect(navLabels.indexOf('Notifications')).toBe(navLabels.indexOf('Bots') + 1)
    expect(navLabels.indexOf('Remote Access')).toBe(navLabels.indexOf('Notifications') + 1)

    await desktopPage.getByRole('button', { name: 'Remote Access', exact: true }).click()
    await desktopPage.getByTestId('preferences-remote-access').waitFor()
    await desktopPage.getByTestId('remote-web-notifications-link').click()
    await desktopPage.getByTestId('preferences-notifications').waitFor()

    // Verify Desktop Preferences › Notifications shows System notifications (default off), Web Push readiness, VAPID validation, and empty enlisted devices state.
    expect(await desktopPage.getByTestId('preferences-system-notifications').getAttribute('aria-checked')).toBe('false')
    await desktopPage.getByTestId('remote-web-push-devices-section').waitFor()
    await expect.poll(() => desktopPage.getByTestId('remote-web-push-configured').textContent()).toBe('Ready')
    await desktopPage.getByTestId('remote-web-push-devices-empty').waitFor()

    // VAPID contact subject validation (rejects .local, accepts mailto:, resets to default on blank Enter).
    const vapidInput = desktopPage.getByTestId('remote-web-vapid-subject')
    await vapidInput.fill('mailto:ops@opengit.local')
    await vapidInput.press('Enter')
    await desktopPage.getByTestId('remote-web-vapid-subject-error').waitFor()
    await vapidInput.fill('mailto:alerts@example.com')
    await desktopPage.getByTestId('remote-web-vapid-subject-apply').click()
    await expect.poll(() => desktopPage.getByTestId('remote-web-vapid-subject-error').count()).toBe(0)
    await expect.poll(() => desktopPage.getByTestId('remote-web-vapid-subject-apply').isDisabled()).toBe(true)
    await vapidInput.fill('')
    await vapidInput.press('Enter')
    await expect.poll(() => desktopPage.getByTestId('remote-web-vapid-subject-apply').isDisabled()).toBe(true)

    browser = await chromium.launch()

    // 1. Mobile viewport (390x844): enroll -> rename -> unsubscribe -> re-enable -> Desktop live updates -> Desktop rename & remove
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const mobilePage = await mobileCtx.newPage()
    const cspViolations: string[] = []
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
        cspViolations.push(msg.text())
      }
    })
    await mobilePage.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        console.error(`Content Security Policy violation: ${e.violatedDirective}`)
      })
    })

    const keys = makeDevicePushKeys()
    const secretEndpoint = `${pushGateway.baseUrl}/push/secret-device-token-123`
    await installPushMockOnPage(mobilePage, {
      endpoint: secretEndpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      mode: 'available',
    })

    await signInRemoteWeb(mobilePage, url, apiKey)

    // Open Notifications on this device sheet from mobile Workspace & App menu.
    await mobilePage.getByTestId('remote-workspace-menu-toggle').click()
    await mobilePage.getByTestId('remote-workspace-menu').waitFor()
    expect(await mobilePage.getByTestId('remote-push-status').textContent()).toBe('Off')
    await mobilePage.getByTestId('remote-push-toggle').click()
    await mobilePage.getByTestId('remote-push-sheet').waitFor()
    await mobilePage.getByTestId('remote-push-disabled').waitFor()

    // Check zero horizontal overflow on mobile 390x844.
    const hasOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    expect(hasOverflow).toBe(false)

    // Enroll with custom name.
    await mobilePage.getByTestId('remote-push-name-input').fill('My Test Phone')
    await mobilePage.getByTestId('remote-push-enable').click()
    await mobilePage.getByTestId('remote-push-enrolled').waitFor()
    await expect.poll(() => mobilePage.getByTestId('remote-push-device-name').textContent()).toBe('My Test Phone')

    // Desktop Preferences updates LIVE without refresh and NEVER displays raw endpoint or keys!
    const desktopDevice = app.page.getByTestId('remote-web-push-device')
    await desktopDevice.waitFor()
    await expect.poll(() => desktopDevice.getByTestId('remote-web-push-device-name').textContent()).toBe('My Test Phone')
    await expect.poll(() => desktopDevice.getByTestId('remote-web-push-device-status').textContent()).toBe('Enabled')
    const desktopSectionText = (await app.page.getByTestId('remote-web-push-devices-section').textContent()) ?? ''
    expect(desktopSectionText).not.toContain('secret-device-token-123')
    expect(desktopSectionText).not.toContain(keys.p256dh)
    expect(desktopSectionText).not.toContain(keys.auth)

    // Rename in Remote Web -> Desktop Preferences updates live.
    await mobilePage.getByTestId('remote-push-rename-btn').click()
    await mobilePage.getByTestId('remote-push-rename-input').fill('Pocket Pixel')
    await mobilePage.getByTestId('remote-push-rename-save').click()
    await expect.poll(() => mobilePage.getByTestId('remote-push-device-name').textContent()).toBe('Pocket Pixel')
    await expect.poll(() => desktopDevice.getByTestId('remote-web-push-device-name').textContent()).toBe('Pocket Pixel')

    // Rename in Desktop Preferences -> verify updated.
    await desktopDevice.getByTestId('remote-web-push-device-rename').click()
    await desktopDevice.getByTestId('remote-web-push-device-rename-input').fill('Work Phone')
    await desktopDevice.getByTestId('remote-web-push-device-rename-save').click()
    await expect.poll(() => desktopDevice.getByTestId('remote-web-push-device-name').textContent()).toBe('Work Phone')

    // Unsubscribe from Remote Web -> removes from Desktop Preferences and calls browser unsubscribe().
    await mobilePage.getByTestId('remote-push-unsubscribe').click()
    await mobilePage.getByTestId('remote-push-disabled').waitFor()
    await app.page.getByTestId('remote-web-push-devices-empty').waitFor()
    const statsAfterUnsub = await mobilePage.evaluate(() =>
      (window as unknown as { __pushMockStats: () => { unsubscribeCalls: number; hasSub: boolean } }).__pushMockStats(),
    )
    expect(statsAfterUnsub.unsubscribeCalls).toBe(1)
    expect(statsAfterUnsub.hasSub).toBe(false)

    // Re-enable in Remote Web -> device reappears in Desktop Preferences -> confirmed remove from Desktop!
    await mobilePage.getByTestId('remote-push-name-input').fill('Re-enabled Phone')
    await mobilePage.getByTestId('remote-push-enable').click()
    await mobilePage.getByTestId('remote-push-enrolled').waitFor()
    await desktopDevice.waitFor()
    await expect.poll(() => desktopDevice.getByTestId('remote-web-push-device-name').textContent()).toBe('Re-enabled Phone')

    await desktopDevice.getByTestId('remote-web-push-device-remove').click()
    await app.page.getByRole('button', { name: 'Unsubscribe device' }).click()
    await app.page.getByTestId('remote-web-push-devices-empty').waitFor()

    // Re-enable once more, close sheet, then sign out -> server device removed & browser unsubscribed.
    await mobilePage.getByTestId('remote-push-close').click()
    await mobilePage.getByTestId('remote-workspace-menu-toggle').click()
    await mobilePage.getByTestId('remote-push-toggle').click()
    await mobilePage.getByTestId('remote-push-disabled').waitFor()
    await mobilePage.getByTestId('remote-push-name-input').fill('Logout Test Phone')
    await mobilePage.getByTestId('remote-push-enable').click()
    await mobilePage.getByTestId('remote-push-enrolled').waitFor()
    await desktopDevice.waitFor()
    await mobilePage.getByTestId('remote-push-close').click()

    await mobilePage.getByTestId('remote-workspace-menu-toggle').click()
    expect(await mobilePage.getByTestId('remote-push-status').textContent()).toBe('On')
    await mobilePage.getByTestId('remote-logout').click()
    await mobilePage.getByTestId('remote-login-screen').waitFor()
    await app.page.getByTestId('remote-web-push-devices-empty').waitFor()
    const statsAfterLogout = await mobilePage.evaluate(() =>
      (window as unknown as { __pushMockStats: () => { unsubscribeCalls: number; hasSub: boolean } }).__pushMockStats(),
    )
    expect(statsAfterLogout.unsubscribeCalls).toBeGreaterThanOrEqual(2)
    expect(statsAfterLogout.hasSub).toBe(false)
    expect(cspViolations).toEqual([])
    await mobileCtx.close()

    // 2. Capability guidance checks: insecure context, iOS non-standalone PWA, unsupported browser.
    for (const check of [
      { mode: 'insecure' as const, expectedReason: 'insecure-context', expectedText: /HTTPS/i },
      { mode: 'ios-browser' as const, expectedReason: 'ios-install-required', expectedText: /Home Screen/i },
      { mode: 'unsupported' as const, expectedReason: 'unsupported', expectedText: /does not expose/i },
    ]) {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await ctx.newPage()
      await installPushMockOnPage(page, {
        endpoint: secretEndpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        mode: check.mode,
      })
      await signInRemoteWeb(page, url, apiKey)
      await page.getByTestId('remote-workspace-menu-toggle').click()
      await page.getByTestId('remote-push-toggle').click()
      const unavailable = page.getByTestId('remote-push-unavailable')
      await unavailable.waitFor()
      expect(await unavailable.getAttribute('data-reason')).toBe(check.expectedReason)
      expect((await unavailable.textContent()) ?? '').toMatch(check.expectedText)
      expect(await page.getByTestId('remote-push-enable').count()).toBe(0)
      await ctx.close()
    }
  }, 90_000)

  test('delivers encrypted Web Push for notify_user default, skips push: false, survives push errors & 410 cleanup, and handles SW notification click navigation', async () => {
    const port = await findFreeLoopbackPort()
    const pushGateway = await startMockPushGateway()
    cleanups.push(() => pushGateway.close())

    const ai = await startStandInAi((lastUser, toolResultCount) => {
      if (toolResultCount > 0) {
        return { type: 'text', text: 'Notification handled.' }
      }
      if (lastUser.includes('SEND_DEFAULT')) {
        return {
          type: 'tool_call',
          id: 'call_default',
          name: 'notify_user',
          args: { title: 'Deploy Ready', message: 'Build #42 is live!' },
        }
      }
      if (lastUser.includes('SEND_QUIET')) {
        return {
          type: 'tool_call',
          id: 'call_quiet',
          name: 'notify_user',
          args: { title: 'Quiet Update', message: 'Chat and desktop only', push: false },
        }
      }
      if (lastUser.includes('SEND_FAIL_500')) {
        return {
          type: 'tool_call',
          id: 'call_500',
          name: 'notify_user',
          args: { title: 'Transient Error Alert', message: 'Chat must still arrive on 500' },
        }
      }
      if (lastUser.includes('SEND_EXPIRED_410')) {
        return {
          type: 'tool_call',
          id: 'call_410',
          name: 'notify_user',
          args: { title: 'Cleanup Alert', message: 'Chat must still arrive on 410' },
        }
      }
      return { type: 'text', text: 'OK' }
    })
    cleanups.push(() => ai.close())

    app = await launchApp({
      env: { OPENGIT_TEST_PUSH_ALLOW_LOOPBACK: '1' },
    })
    await configureAi(app.page, ai.url, 'stand-in')
    const { url, apiKey } = await enableRemoteAccessInPreferences(app.page, port)

    // Navigate via Remote Access cross-link to Preferences › Notifications and configure a runtime VAPID contact subject.
    const desktopPage = app.page
    await desktopPage.getByTestId('remote-web-notifications-link').click()
    await desktopPage.getByTestId('preferences-notifications').waitFor()
    await desktopPage.getByTestId('remote-web-vapid-subject').fill('mailto:e2e@example.org')
    await desktopPage.getByTestId('remote-web-vapid-subject-apply').click()
    await expect.poll(() => desktopPage.getByTestId('remote-web-vapid-subject-apply').isDisabled()).toBe(true)

    browser = await chromium.launch()
    const webCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    const webPage = await webCtx.newPage()
    const keys = makeDevicePushKeys()
    const endpoint = `${pushGateway.baseUrl}/push/e2e-device-1`
    await installPushMockOnPage(webPage, {
      endpoint,
      p256dh: keys.p256dh,
      auth: keys.auth,
      mode: 'available',
    })

    await signInRemoteWeb(webPage, url, apiKey)

    // Enroll device in Remote Web.
    await webPage.getByTestId('remote-workspace-menu-toggle').click()
    await webPage.getByTestId('remote-push-toggle').click()
    await webPage.getByTestId('remote-push-name-input').fill('Desktop Chrome')
    await webPage.getByTestId('remote-push-enable').click()
    await webPage.getByTestId('remote-push-enrolled').waitFor()
    await webPage.getByTestId('remote-push-close').click()

    // Create two bots: Bot A (will send notifications) and Bot B (for click-navigation check).
    await webPage.getByTestId('bots-new').click()
    await webPage.getByTestId('bot-dialog-name').fill('Alert Bot')
    await webPage.getByTestId('bot-dialog-about').fill('Sends alerts')
    await webPage.getByTestId('bot-dialog-submit').click()
    await webPage.getByTestId('bot-input').waitFor()
    const alertBotId = new URL(webPage.url()).pathname.replace('/b/', '')

    await webPage.getByTestId('bots-new').click()
    await webPage.getByTestId('bot-dialog-name').fill('Other Bot')
    await webPage.getByTestId('bot-dialog-about').fill('Another bot')
    await webPage.getByTestId('bot-dialog-submit').click()
    await expect.poll(() => new URL(webPage.url()).pathname).not.toBe(`/b/${alertBotId}`)

    // Navigate back to Alert Bot via SW notificationclick message (simulating user clicking OS push notification!).
    await webPage.evaluate((targetBotId) => {
      ;(window as unknown as { __dispatchSwMessage: (msg: unknown) => void }).__dispatchSwMessage({
        type: 'OPEN_BOT_CHAT',
        botId: targetBotId,
        url: `/b/${targetBotId}`,
      })
    }, alertBotId)
    await expect.poll(() => new URL(webPage.url()).pathname).toBe(`/b/${alertBotId}`)

    // A. Default push (omitted -> true): mock push gateway receives real aes128gcm encrypted payload + VAPID header!
    pushGateway.setStatus(201)
    await webPage.getByTestId('bot-input').fill('SEND_DEFAULT')
    await webPage.getByTestId('bot-send').click()
    await expect.poll(() => pushGateway.requests.length).toBe(1)

    const deliveredReq = pushGateway.requests[0]
    expect(deliveredReq.contentEncoding).toBe('aes128gcm')
    expect(deliveredReq.authorization).toMatch(/^vapid t=.+, k=.+$/)
    const jwtMatch = deliveredReq.authorization.match(/^vapid t=([^,]+), k=/)
    const jwtPayload = JSON.parse(Buffer.from(jwtMatch![1].split('.')[1], 'base64url').toString('utf8')) as {
      sub?: string
    }
    expect(jwtPayload.sub).toBe('mailto:e2e@example.org')
    const decrypted = decryptAes128GcmPayload(deliveredReq.body, keys.privateKey, keys.auth)
    expect(decrypted.botId).toBe(alertBotId)
    expect(decrypted.botName).toBe('Alert Bot')
    expect(decrypted.title).toContain('Deploy Ready')
    expect(decrypted.body).toBe('Build #42 is live!')
    expect(String(decrypted.notificationId)).toMatch(/^notif_/)
    expect(decrypted.url).toBe(`/notifications/${encodeURIComponent(String(decrypted.notificationId))}`)
    expect(decrypted.icon).toBe('/icons/icon-192.png')
    await expect
      .poll(() => webPage.getByTestId('bot-notification-body').filter({ hasText: 'Build #42 is live!' }).isVisible())
      .toBe(true)

    // B. push: false opt-out: zero additional push requests, durable card still appears!
    await webPage.getByTestId('bot-input').fill('SEND_QUIET')
    await webPage.getByTestId('bot-send').click()
    await expect
      .poll(() => webPage.getByTestId('bot-notification-body').filter({ hasText: 'Chat and desktop only' }).isVisible())
      .toBe(true)
    expect(pushGateway.requests).toHaveLength(1)

    // C. Push gateway returns 500: durable card STILL delivered, sanitized error recorded without raw URL!
    pushGateway.setStatus(500)
    await webPage.getByTestId('bot-input').fill('SEND_FAIL_500')
    await webPage.getByTestId('bot-send').click()
    await expect.poll(() => pushGateway.requests.length).toBe(2)
    await expect
      .poll(() =>
        webPage.getByTestId('bot-notification-body').filter({ hasText: 'Chat must still arrive on 500' }).isVisible(),
      )
      .toBe(true)
    await expect.poll(() => desktopPage.getByTestId('remote-web-push-device-error').textContent()).toContain('HTTP 500')
    expect((await desktopPage.getByTestId('remote-web-push-device-error').textContent()) ?? '').not.toContain('e2e-device-1')

    // D. Push gateway returns 410 Gone: durable card STILL delivered AND expired device automatically cleaned up!
    pushGateway.setStatus(410)
    await webPage.getByTestId('bot-input').fill('SEND_EXPIRED_410')
    await webPage.getByTestId('bot-send').click()
    await expect.poll(() => pushGateway.requests.length).toBe(3)
    await expect
      .poll(() =>
        webPage.getByTestId('bot-notification-body').filter({ hasText: 'Chat must still arrive on 410' }).isVisible(),
      )
      .toBe(true)
    await app.page.getByTestId('remote-web-push-devices-empty').waitFor()

    await webCtx.close()
  }, 90_000)
})
