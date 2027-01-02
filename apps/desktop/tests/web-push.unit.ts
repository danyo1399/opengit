import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify as cryptoVerify } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OPENGIT_GITHUB_URL } from '../src/shared/aboutInfo'
import {
  DEFAULT_VAPID_SUBJECT,
  REMOTE_WEB_CSRF_HEADER,
  VAPID_SUBJECT_ENV_VAR,
  defaultPushDeviceName,
  normalizeRemoteWebSettings,
  parseUserAgentSummary,
  redactPushEndpoint,
  validatePushDeviceName,
  validatePushSubscriptionInput,
  validateVapidSubject,
  vapidSubjectError,
} from '../src/shared/remoteWeb'
import { DEFAULT_SETTINGS, mergeSettings } from '../src/shared/settings'
import type { AgentModelInfo, BotNotificationPushSummary } from '../src/shared/agentChat'
import type { BotsApi } from '../src/shared/api'
import { defaultBotBuiltinGroupCollapseState } from '../src/shared/bots'
import type { AgentChatSessionEvent, AgentChatSessionHandle, AiBackend, CreateChatSessionOptions } from '../src/main/aiBackend'
import { createBotsApi } from '../src/main/bots'
import { createSharedOpengitDb, OPENGIT_MIGRATIONS, OPENGIT_SCHEMA_VERSION } from '../src/main/db/opengitDb'
import { migrateDatabase } from '../src/main/db/migrator'
import { openSqliteConnection } from '../src/main/db/sqlite'
import { formatLine, redact, summarize } from '../src/main/logFile'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import type { SecretCrypto } from '../src/main/secrets'
import {
  buildNotificationPushPayload,
  createVapidAuthorizationHeader,
  createWebPushService,
  encryptWebPushPayload,
  generateVapidKeyPair,
  VAPID_STORE_FILENAME,
  vapidPublicKeyToKeyObject,
  type WebPushTransportRequest,
} from '../src/main/webPush'
import { detectPushCapabilities, urlBase64ToUint8Array } from '../src/remote-web/src/pushNotifications'
import {
  handleNotificationClick,
  handlePushNotification,
  handlePushSubscriptionChange,
  normalizeNotificationTargetUrl,
  parsePushEventPayload,
  SW_OPEN_BOT_CHAT_MESSAGE,
  SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE,
  type SwPushScopeLike,
  type SwWindowClientLike,
} from '../src/remote-web/src/swPush'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

async function makeTempDir(prefix = 'opengit-webpush-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

function createFakeSecretCrypto(available = true): SecretCrypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plaintext) => Buffer.from(`enc:${Buffer.from(plaintext, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (ciphertext) => {
      const str = ciphertext.toString('utf8')
      if (!str.startsWith('enc:')) throw new Error('Invalid mock ciphertext')
      return Buffer.from(str.slice(4), 'base64').toString('utf8')
    },
  }
}

function makeBrowserPushKeys(): {
  privateKey: Buffer
  p256dh: string
  auth: string
} {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    privateKey: ecdh.getPrivateKey(),
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  }
}

/** Decrypt an RFC 8291 `aes128gcm` payload using the recipient's P-256 private key and auth secret. */
function decryptAes128GcmPayload(
  body: Buffer,
  recipientPrivateKey: Buffer,
  recipientAuthSecretBase64Url: string,
): Buffer {
  const salt = body.subarray(0, 16)
  const rs = body.readUInt32BE(16)
  expect(rs).toBe(4096)
  const idLen = body[20]
  expect(idLen).toBe(65)
  const asPublic = body.subarray(21, 21 + idLen)
  const ciphertextWithTag = body.subarray(21 + idLen)
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.byteLength - 16)
  const tag = ciphertextWithTag.subarray(ciphertextWithTag.byteLength - 16)

  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(recipientPrivateKey)
  const uaPublic = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(asPublic)
  const authSecret = Buffer.from(recipientAuthSecretBase64Url, 'base64url')

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12))

  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(tag)
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  // Trim trailing zero padding and final 0x02 delimiter.
  let end = padded.byteLength - 1
  while (end >= 0 && padded[end] === 0x00) end -= 1
  expect(padded[end]).toBe(0x02)
  return padded.subarray(0, end)
}

function makeStubBotsApi(): BotsApi {
  return {
    async list() {
      return {
        bots: [],
        groups: [],
        builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
        defaultModel: null,
        defaultReasoningEffort: 'off',
        models: [],
        degraded: null,
      }
    },
  } as unknown as BotsApi
}

describe('RFC 8291 aes128gcm encryption & RFC 8292 VAPID signing', () => {
  it('matches the official RFC 8291 Section 5 encryption test vector byte-for-byte', () => {
    // Official RFC 8291 Section 5 test vector values:
    const plaintext = Buffer.from('When I grow up, I want to be a watermelon', 'utf8')
    const uaPublic = Buffer.from(
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      'base64url',
    )
    const asPrivate = Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url')
    const authSecret = Buffer.from('BTBZMqHH6r4Tts7J_aSIgg', 'base64url')
    const salt = Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')

    const encrypted = encryptWebPushPayload({
      plaintext,
      p256dh: uaPublic.toString('base64url'),
      auth: authSecret.toString('base64url'),
      salt,
      asPrivateKey: asPrivate,
    })

    const expectedBody = Buffer.from(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
      'base64url',
    )

    expect(encrypted.body.toString('hex')).toBe(expectedBody.toString('hex'))
  })

  it('round-trip encrypts and decrypts a notification payload and verifies ES256 VAPID JWT signature', () => {
    const vapid = generateVapidKeyPair(1_700_000_000_000)
    const keys = makeBrowserPushKeys()
    const payload = buildNotificationPushPayload({
      notificationId: 'notif_abc123',
      botId: 'bot-1234567890',
      botName: 'Release Bot',
      title: 'Deploy complete',
      message: 'Production build v1.2.3 is live.',
      at: 1_700_000_000_000,
    })

    const encrypted = encryptWebPushPayload({
      plaintext: JSON.stringify(payload),
      p256dh: keys.p256dh,
      auth: keys.auth,
    })
    const decrypted = decryptAes128GcmPayload(encrypted.body, keys.privateKey, keys.auth)
    expect(JSON.parse(decrypted.toString('utf8'))).toEqual(payload)

    const { authorization, jwt, audience } = createVapidAuthorizationHeader({
      endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token-xyz',
      vapid,
      nowMs: 1_700_000_000_000,
    })
    expect(audience).toBe('https://fcm.googleapis.com')
    expect(authorization).toBe(`vapid t=${jwt}, k=${vapid.publicKey}`)

    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString('utf8'))).toEqual({ typ: 'JWT', alg: 'ES256' })
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>
    expect(claims.aud).toBe('https://fcm.googleapis.com')
    expect(claims.sub).toBe(DEFAULT_VAPID_SUBJECT)
    expect(claims.sub).toBe(OPENGIT_GITHUB_URL)
    expect(String(claims.sub)).not.toContain('.local')
    expect(typeof claims.exp).toBe('number')

    const verified = cryptoVerify(
      'sha256',
      Buffer.from(`${h}.${p}`, 'utf8'),
      { key: vapidPublicKeyToKeyObject(vapid.publicKey), dsaEncoding: 'ieee-p1363' },
      Buffer.from(s, 'base64url'),
    )
    expect(verified).toBe(true)
  })

  it('validates VAPID contact subjects, supports custom mailto:/https: JWT overrides, and rejects .local placeholders', () => {
    const vapid = generateVapidKeyPair(1_700_000_000_000)

    expect(DEFAULT_VAPID_SUBJECT).toBe(OPENGIT_GITHUB_URL)
    expect(validateVapidSubject(DEFAULT_VAPID_SUBJECT)).toEqual({ ok: true, subject: OPENGIT_GITHUB_URL })

    // Valid mailto: and https: overrides
    expect(validateVapidSubject('  MAILTO:Alerts@Example.COM  ')).toEqual({
      ok: true,
      subject: 'mailto:Alerts@example.com',
    })
    expect(validateVapidSubject('HTTPS://push.example.com/contact')).toEqual({
      ok: true,
      subject: 'https://push.example.com/contact',
    })
    expect(vapidSubjectError('')).toBeUndefined()
    expect(vapidSubjectError('   ')).toBeUndefined()
    expect(vapidSubjectError('mailto:ops@example.com')).toBeUndefined()

    // Invalid / Apple-rejected subjects
    const invalidSubjects = [
      'mailto:notifications@opengit.local',
      'https://opengit.local/contact',
      'mailto:admin@localhost',
      'https://localhost/contact',
      'https://127.0.0.1/contact',
      'https://[::1]/contact',
      'http://example.com/contact',
      'mailto:not-an-email',
      'mailto:user@example.com?subject=hi',
      'https://user:pass@example.com/contact',
      'mailto:user@host.internal',
      'mailto:user@host.invalid',
      'javascript:alert(1)',
      'mailto:ops@example.com\nX-Inject: 1',
      '',
    ]
    for (const bad of invalidSubjects) {
      expect(validateVapidSubject(bad).ok).toBe(false)
      if (bad.trim() !== '') {
        expect(vapidSubjectError(bad)).toBeTruthy()
      }
    }

    // JWT header override with valid mailto: and https: subjects
    const mailtoAuth = createVapidAuthorizationHeader({
      endpoint: 'https://web.push.apple.com/QSomeAppleToken',
      vapid,
      subject: 'mailto:ops@example.com',
      nowMs: 1_700_000_000_000,
    })
    const mailtoClaims = JSON.parse(Buffer.from(mailtoAuth.jwt.split('.')[1]!, 'base64url').toString('utf8')) as {
      aud: string
      sub: string
    }
    expect(mailtoClaims.aud).toBe('https://web.push.apple.com')
    expect(mailtoClaims.sub).toBe('mailto:ops@example.com')

    const httpsAuth = createVapidAuthorizationHeader({
      endpoint: 'https://web.push.apple.com/QSomeAppleToken',
      vapid,
      subject: 'https://example.org/push-contact',
      nowMs: 1_700_000_000_000,
    })
    const httpsClaims = JSON.parse(Buffer.from(httpsAuth.jwt.split('.')[1]!, 'base64url').toString('utf8')) as {
      sub: string
    }
    expect(httpsClaims.sub).toBe('https://example.org/push-contact')

    // Reject .local placeholder in createVapidAuthorizationHeader
    expect(() =>
      createVapidAuthorizationHeader({
        endpoint: 'https://web.push.apple.com/QSomeAppleToken',
        vapid,
        subject: 'mailto:notifications@opengit.local',
      }),
    ).toThrow(/public domain/i)
  })

  it('normalizes and preserves remoteWeb.vapidSubject in settings patches', () => {
    expect(DEFAULT_SETTINGS.remoteWeb.vapidSubject).toBeUndefined()

    const withOverride = mergeSettings(DEFAULT_SETTINGS, {
      remoteWeb: { vapidSubject: 'mailto:ops@example.com' },
    })
    expect(withOverride.remoteWeb.vapidSubject).toBe('mailto:ops@example.com')

    // Unrelated remoteWeb patches preserve vapidSubject.
    const toggled = mergeSettings(withOverride, { remoteWeb: { enabled: true, port: 9090 } })
    expect(toggled.remoteWeb).toEqual({
      enabled: true,
      port: 9090,
      vapidSubject: 'mailto:ops@example.com',
    })

    // Invalid value leaves existing valid setting intact.
    const invalidPatch = normalizeRemoteWebSettings(
      { vapidSubject: 'mailto:notifications@opengit.local' },
      toggled.remoteWeb,
    )
    expect(invalidPatch.vapidSubject).toBe('mailto:ops@example.com')

    // Blank/empty string clears back to default (undefined).
    const cleared = mergeSettings(toggled, { remoteWeb: { vapidSubject: '' } })
    expect(cleared.remoteWeb.vapidSubject).toBeUndefined()
  })

  it('applies VAPID subject precedence across service option, OPENGIT_VAPID_SUBJECT env var, profile settings, and default', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    sharedDb.open()

    const origEnv = process.env[VAPID_SUBJECT_ENV_VAR]
    cleanups.push(async () => {
      if (origEnv === undefined) delete process.env[VAPID_SUBJECT_ENV_VAR]
      else process.env[VAPID_SUBJECT_ENV_VAR] = origEnv
    })

    const decodeDispatchedSub = (req: WebPushTransportRequest): string => {
      const auth = req.headers.Authorization ?? ''
      const match = /^vapid t=([^,]+),\s*k=/.exec(auth)
      expect(match).toBeTruthy()
      const payload = JSON.parse(Buffer.from(match![1]!.split('.')[1]!, 'base64url').toString('utf8')) as {
        sub: string
      }
      return payload.sub
    }

    const deviceKeys = makeBrowserPushKeys()
    const sent: WebPushTransportRequest[] = []
    const transport = async (req: WebPushTransportRequest) => {
      sent.push(req)
      return { status: 201 }
    }

    // 1. Default subject (no env, no settings, no explicit option)
    delete process.env[VAPID_SUBJECT_ENV_VAR]
    const defaultSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
    })
    expect(defaultSvc.getVapidSubject()).toBe(DEFAULT_VAPID_SUBJECT)
    defaultSvc.enrollDevice({
      sessionId: 'sess-vapid-sub',
      subscription: {
        endpoint: 'https://web.push.apple.com/QDeviceToken123456',
        keys: { p256dh: deviceKeys.p256dh, auth: deviceKeys.auth },
      },
      name: 'iPhone PWA',
      standalone: true,
    })
    await defaultSvc.dispatchNotification({
      notificationId: 'notif_sub_default',
      botId: 'bot-1',
      botName: 'Bot',
      message: 'Default subject check',
      at: 1_700_000_000_000,
    })
    expect(decodeDispatchedSub(sent.at(-1)!)).toBe(DEFAULT_VAPID_SUBJECT)

    // 2. Persisted initialSettings.vapidSubject + live applySettings updates and reset
    const settingsSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
      initialSettings: { vapidSubject: 'mailto:profile@example.com' },
    })
    expect(settingsSvc.getVapidSubject()).toBe('mailto:profile@example.com')
    await settingsSvc.dispatchNotification({
      notificationId: 'notif_sub_settings',
      botId: 'bot-1',
      botName: 'Bot',
      message: 'Settings subject check',
      at: 1_700_000_001_000,
    })
    expect(decodeDispatchedSub(sent.at(-1)!)).toBe('mailto:profile@example.com')

    settingsSvc.applySettings({ vapidSubject: 'https://notify.example.org/contact' })
    expect(settingsSvc.getVapidSubject()).toBe('https://notify.example.org/contact')
    await settingsSvc.dispatchNotification({
      notificationId: 'notif_sub_updated',
      botId: 'bot-1',
      botName: 'Bot',
      message: 'Updated settings subject check',
      at: 1_700_000_002_000,
    })
    expect(decodeDispatchedSub(sent.at(-1)!)).toBe('https://notify.example.org/contact')

    settingsSvc.applySettings({ vapidSubject: undefined })
    expect(settingsSvc.getVapidSubject()).toBe(DEFAULT_VAPID_SUBJECT)

    // 3. OPENGIT_VAPID_SUBJECT env var overrides initialSettings, while explicit options.subject wins over env
    process.env[VAPID_SUBJECT_ENV_VAR] = 'mailto:env-override@example.com'
    const envSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
      initialSettings: { vapidSubject: 'mailto:profile@example.com' },
    })
    expect(envSvc.getVapidSubject()).toBe('mailto:env-override@example.com')
    await envSvc.dispatchNotification({
      notificationId: 'notif_sub_env',
      botId: 'bot-1',
      botName: 'Bot',
      message: 'Env subject check',
      at: 1_700_000_003_000,
    })
    expect(decodeDispatchedSub(sent.at(-1)!)).toBe('mailto:env-override@example.com')

    const explicitSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
      subject: 'https://explicit.example.net/push',
      initialSettings: { vapidSubject: 'mailto:profile@example.com' },
    })
    expect(explicitSvc.getVapidSubject()).toBe('https://explicit.example.net/push')
    await explicitSvc.dispatchNotification({
      notificationId: 'notif_sub_explicit',
      botId: 'bot-1',
      botName: 'Bot',
      message: 'Explicit subject check',
      at: 1_700_000_004_000,
    })
    expect(decodeDispatchedSub(sent.at(-1)!)).toBe('https://explicit.example.net/push')

    // 4. Invalid OPENGIT_VAPID_SUBJECT falls back cleanly to initialSettings / default
    process.env[VAPID_SUBJECT_ENV_VAR] = 'mailto:notifications@opengit.local'
    const fallbackSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
      initialSettings: { vapidSubject: 'mailto:fallback@example.com' },
    })
    expect(fallbackSvc.getVapidSubject()).toBe('mailto:fallback@example.com')

    const fallbackDefaultSvc = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport,
    })
    expect(fallbackDefaultSvc.getVapidSubject()).toBe(DEFAULT_VAPID_SUBJECT)

    // 5. Explicit invalid options.subject throws immediately
    expect(() =>
      createWebPushService({
        dataDir: () => dir,
        sharedDb,
        crypto: createFakeSecretCrypto(true),
        subject: 'mailto:notifications@opengit.local',
      }),
    ).toThrow(/public domain/i)
  })
})

describe('VAPID persistence, rotation, redaction, and v10 -> v11 DB migration', () => {
  it('migrates v10 opengit.sqlite to v11 (replay-safe) preserving existing rows and creating push_devices', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')

    const raw = openSqliteConnection(dbPath)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 10),
      maxKnownVersion: 10,
      backup: { mode: 'destructive-only' },
    })
    raw
      .prepare("INSERT INTO event_streams (stream_id, kind, created_at) VALUES ('s1', 'cli_agent', 100)")
      .run()
    raw.close()

    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    const handle = sharedDb.open()
    expect(handle?.getSchemaVersion()).toBe(OPENGIT_SCHEMA_VERSION)

    const conn = sharedDb.getRawDb()!
    expect(conn.prepare("SELECT stream_id FROM event_streams WHERE stream_id = 's1'").get()).toEqual({
      stream_id: 's1',
    })
    const cols = conn
      .prepare('PRAGMA table_info(push_devices)')
      .all()
      .map((c) => String(c.name))
    expect(cols).toEqual(
      expect.arrayContaining([
        'id',
        'session_id',
        'name',
        'user_agent',
        'browser',
        'os',
        'platform',
        'standalone',
        'endpoint',
        'endpoint_hash',
        'p256dh',
        'auth',
        'subscription_json',
        'enabled',
        'revoked_at',
        'created_at',
        'last_seen_at',
        'last_pushed_at',
        'last_error',
      ]),
    )

    // Replay-safe check
    const v11 = OPENGIT_MIGRATIONS.find((m) => m.version === 11)!
    expect(() => v11.up({ db: conn, fromVersion: 10, toVersion: 11, log: () => undefined })).not.toThrow()
  })

  it('generates and persists encrypted VAPID keys with 0600 mode, reuses them across restarts, and clears devices on rotation', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    sharedDb.open()

    const fakeCrypto = createFakeSecretCrypto(true)
    const service1 = createWebPushService({ dataDir: () => dir, sharedDb, crypto: fakeCrypto })
    const pub1 = await service1.getVapidPublicKey()
    expect(pub1).toBeTruthy()
    expect(Buffer.from(pub1!, 'base64url').byteLength).toBe(65)

    const vapidPath = path.join(dir, VAPID_STORE_FILENAME)
    const storedRaw = JSON.parse(await fs.readFile(vapidPath, 'utf8')) as Record<string, unknown>
    expect(storedRaw.encrypted).toBe(true)
    expect(typeof storedRaw.privateJwkEncrypted).toBe('string')
    expect(storedRaw.privateJwkPlaintext).toBeUndefined()
    if (process.platform !== 'win32') {
      const stat = await fs.stat(vapidPath)
      expect(stat.mode & 0o777).toBe(0o600)
    }

    // Enroll a device then restart a fresh service instance — VAPID key must stay identical.
    const keys = makeBrowserPushKeys()
    service1.enrollDevice({
      sessionId: 'sess-1',
      subscription: {
        endpoint: 'https://fcm.googleapis.com/fcm/send/token-alpha-123456',
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      },
      name: 'My Phone',
      standalone: true,
    })

    const service2 = createWebPushService({ dataDir: () => dir, sharedDb, crypto: fakeCrypto })
    const pub2 = await service2.getVapidPublicKey()
    expect(pub2).toBe(pub1)
    expect(service2.countActiveDevices()).toBe(1)

    // Rotating VAPID keys generates a new public key and removes subscriptions bound to the old key.
    const pub3 = await service2.rotateVapidKeys()
    expect(pub3).not.toBe(pub1)
    expect(service2.countActiveDevices()).toBe(0)
  })

  it('redacts push endpoints, VAPID auth headers, and key fields from diagnostic logs', () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/super-secret-subscription-token-999'
    expect(redactPushEndpoint(endpoint)).toBe('https://fcm.googleapis.com/[redacted-push-endpoint]')
    expect(redact(`Failed sending to ${endpoint}`)).not.toContain('super-secret-subscription-token-999')
    expect(redact('Authorization: vapid t=eyJabc.def.ghi, k=BPubKey123')).not.toContain('eyJabc')
    expect(redact('vapid t=eyJabc.def.ghi, k=BPubKey123')).not.toContain('eyJabc')

    const line = formatLine(new Date(1_700_000_000_000), 'warn', 'webPush', 'push failed', {
      p256dh: 'BSecretP256dhKeyValue',
      auth: 'SecretAuthValue123',
      pushEndpoint: endpoint,
      vapidPrivateKey: 'SuperSecretD',
      deviceName: 'Pixel',
    })
    expect(line).not.toContain('BSecretP256dhKeyValue')
    expect(line).not.toContain('SecretAuthValue123')
    expect(line).not.toContain('super-secret-subscription-token-999')
    expect(line).not.toContain('SuperSecretD')
    expect(line).toContain('Pixel')
    expect(summarize({ p256dh: 'abc', auth: 'def' })).toEqual({ p256dh: '[redacted]', auth: '[redacted]' })
  })
})

describe('Multi-device fan-out, 404/410 cleanup, and transient error isolation', () => {
  it('fans out to multiple devices, removes 404/410 expired subscriptions, isolates 503/network failures, and bounds payload length', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    sharedDb.open()

    const sentRequests: WebPushTransportRequest[] = []
    const deviceKeys = {
      d1: makeBrowserPushKeys(),
      d2: makeBrowserPushKeys(),
      d3: makeBrowserPushKeys(),
      d4: makeBrowserPushKeys(),
    }

    const service = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
      transport: async (req) => {
        sentRequests.push(req)
        if (req.endpoint.includes('/ok-device')) return { status: 201 }
        if (req.endpoint.includes('/gone-device')) return { status: 410 }
        if (req.endpoint.includes('/notfound-device')) return { status: 404 }
        throw new Error(`Network failure for ${req.endpoint}`)
      },
    })

    const d1 = service.enrollDevice({
      sessionId: 's1',
      subscription: { endpoint: 'https://push.example.test/ok-device', keys: { p256dh: deviceKeys.d1.p256dh, auth: deviceKeys.d1.auth } },
      name: 'Work Laptop',
    })
    service.enrollDevice({
      sessionId: 's2',
      subscription: { endpoint: 'https://push.example.test/gone-device', keys: { p256dh: deviceKeys.d2.p256dh, auth: deviceKeys.d2.auth } },
      name: 'Old Phone',
    })
    service.enrollDevice({
      sessionId: 's3',
      subscription: { endpoint: 'https://push.example.test/notfound-device', keys: { p256dh: deviceKeys.d3.p256dh, auth: deviceKeys.d3.auth } },
      name: 'Removed Tablet',
    })
    const d4 = service.enrollDevice({
      sessionId: 's4',
      subscription: { endpoint: 'https://push.example.test/flaky-device', keys: { p256dh: deviceKeys.d4.p256dh, auth: deviceKeys.d4.auth } },
      name: 'Flaky Phone',
    })

    const longMessage = 'A'.repeat(2000)
    const summary = await service.dispatchNotification({
      notificationId: 'notif_multi',
      botId: 'bot-a1b2c3d4e5',
      botName: 'Ops Bot',
      title: 'Alert '.repeat(40),
      message: longMessage,
      at: 1_700_000_000_000,
    })

    expect(summary).toEqual({
      attempted: 4,
      delivered: 1,
      failed: 1,
      removed: 2,
    })
    expect(sentRequests).toHaveLength(4)

    // Verify encrypted payload delivered to d1 decrypts cleanly and is bounded.
    const okReq = sentRequests.find((r) => r.endpoint.includes('/ok-device'))!
    expect(okReq.headers['Content-Encoding']).toBe('aes128gcm')
    expect(okReq.headers.Authorization).toMatch(/^vapid t=.+, k=.+$/)
    const decoded = JSON.parse(
      decryptAes128GcmPayload(okReq.body, deviceKeys.d1.privateKey, deviceKeys.d1.auth).toString('utf8'),
    ) as Record<string, unknown>
    expect(decoded.botId).toBe('bot-a1b2c3d4e5')
    expect(decoded.url).toBe('/notifications/notif_multi')
    expect(decoded.tag).toBe('opengit-bot-notif:notif_multi')
    expect(String(decoded.title).length).toBeLessThanOrEqual(120)
    expect(String(decoded.body).length).toBeLessThanOrEqual(500)

    // 410 and 404 devices were removed; d1 and d4 remain, with d1 recording lastPushedAt and d4 recording a sanitized lastError.
    const list = await service.listDevices()
    expect(list.devices.map((d) => d.id).sort()).toEqual([d1.id, d4.id].sort())
    const d1After = list.devices.find((d) => d.id === d1.id)!
    const d4After = list.devices.find((d) => d.id === d4.id)!
    expect(d1After.lastPushedAt).toBeTruthy()
    expect(d1After.lastError).toBeNull()
    expect(d4After.lastError).toBeTruthy()
    expect(d4After.lastError).not.toContain('push.example.test/flaky-device')
  })

  it('no-ops cleanly with zero subscribed devices', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    sharedDb.open()

    const service = createWebPushService({ dataDir: () => dir, sharedDb, crypto: createFakeSecretCrypto(true) })
    const summary = await service.dispatchNotification({
      notificationId: 'notif_zero',
      botId: 'bot-1111111111',
      botName: 'Helper',
      message: 'Hello',
      at: 1_700_000_000_000,
    })
    expect(summary).toEqual({
      attempted: 0,
      delivered: 0,
      failed: 0,
      removed: 0,
      skippedReason: 'no_devices',
    })
  })
})

describe('Remote Web /api/push/device auth, CSRF, session isolation, and sign-out revocation', () => {
  async function startTestServer() {
    const dir = await makeTempDir('opengit-rweb-push-')
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath, backup: { mode: 'destructive-only' } })
    cleanups.push(async () => sharedDb.close())
    sharedDb.open()

    const webPush = createWebPushService({
      dataDir: () => dir,
      sharedDb,
      crypto: createFakeSecretCrypto(true),
    })

    const srv = createRemoteWebServer({
      dataDir: () => dir,
      bots: makeStubBotsApi(),
      initialSettings: { enabled: true, port: 0 },
      allowEphemeralPort: true,
      webPush,
    })
    cleanups.push(async () => srv.close())
    const status = await srv.start()
    const { apiKey } = await srv.api.generateApiKey()
    const baseUrl = status.url!

    async function signIn(ua: string): Promise<string> {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': ua,
          [REMOTE_WEB_CSRF_HEADER]: '1',
        },
        body: JSON.stringify({ apiKey }),
      })
      expect(res.status).toBe(200)
      const setCookie = res.headers.get('set-cookie') ?? ''
      return setCookie.split(';')[0]
    }

    return { baseUrl, srv, webPush, signIn }
  }

  it('enforces auth + CSRF, isolates sessions, strips secrets from responses, and cleans up on logout / sign-out-all', async () => {
    const { baseUrl, srv, webPush, signIn } = await startTestServer()

    // Unauthenticated requests are rejected (never expose VAPID public key unauthenticated).
    const unauthGet = await fetch(`${baseUrl}/api/push/device`)
    expect(unauthGet.status).toBe(401)
    expect(await unauthGet.text()).not.toContain('vapidPublicKey')

    const cookieA = await signIn('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36')
    const cookieB = await signIn('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')

    // Cross-origin CSRF rejected.
    const csrfRes = await fetch(`${baseUrl}/api/push/device`, {
      method: 'POST',
      headers: {
        Cookie: cookieA,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    expect(csrfRes.status).toBe(403)

    // Session A fetches config & enrolls its device.
    const stateA = await fetch(`${baseUrl}/api/push/device`, { headers: { Cookie: cookieA } })
    expect(stateA.status).toBe(200)
    const stateAJson = (await stateA.json()) as { supported: boolean; vapidPublicKey: string | null; device: unknown }
    expect(stateAJson.supported).toBe(true)
    expect(stateAJson.vapidPublicKey).toBeTruthy()
    expect(stateAJson.device).toBeNull()

    const keysA = makeBrowserPushKeys()
    const endpointA = 'https://fcm.googleapis.com/fcm/send/session-a-secret-endpoint'
    const enrollA = await fetch(`${baseUrl}/api/push/device`, {
      method: 'POST',
      headers: {
        Cookie: cookieA,
        'Content-Type': 'application/json',
        [REMOTE_WEB_CSRF_HEADER]: '1',
      },
      body: JSON.stringify({
        subscription: { endpoint: endpointA, keys: { p256dh: keysA.p256dh, auth: keysA.auth } },
        name: 'Mac Chrome',
        standalone: false,
      }),
    })
    expect(enrollA.status).toBe(201)
    const enrollAText = await enrollA.text()
    expect(enrollAText).not.toContain(endpointA)
    expect(enrollAText).not.toContain(keysA.p256dh)
    expect(enrollAText).not.toContain(keysA.auth)
    const enrolledA = (JSON.parse(enrollAText) as { device: { id: string; name: string } }).device
    expect(enrolledA.name).toBe('Mac Chrome')

    // Session B cannot see Session A's device, rename it, or delete it.
    const stateB = await fetch(`${baseUrl}/api/push/device`, { headers: { Cookie: cookieB } })
    expect((await stateB.json()).device).toBeNull()

    const patchB = await fetch(`${baseUrl}/api/push/device`, {
      method: 'PATCH',
      headers: { Cookie: cookieB, 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ name: 'Hijacked' }),
    })
    expect(patchB.status).toBe(404)

    const deleteB = await fetch(`${baseUrl}/api/push/device`, {
      method: 'DELETE',
      headers: { Cookie: cookieB, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(deleteB.status).toBe(200)
    expect(await deleteB.json()).toEqual({ ok: true, removed: false })
    expect(webPush.countActiveDevices()).toBe(1)

    // Session B enrolls its own device; Desktop IPC lists both devices without raw endpoints/keys.
    const keysB = makeBrowserPushKeys()
    const endpointB = 'https://web.push.apple.com/session-b-secret-endpoint'
    const enrollB = await fetch(`${baseUrl}/api/push/device`, {
      method: 'POST',
      headers: { Cookie: cookieB, 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({
        subscription: { endpoint: endpointB, keys: { p256dh: keysB.p256dh, auth: keysB.auth } },
        standalone: true,
      }),
    })
    expect(enrollB.status).toBe(201)

    const adminList = await srv.api.listPushDevices()
    expect(adminList.configured).toBe(true)
    expect(adminList.devices).toHaveLength(2)
    const adminJson = JSON.stringify(adminList)
    expect(adminJson).not.toContain(endpointA)
    expect(adminJson).not.toContain(endpointB)
    expect(adminJson).not.toContain(keysA.p256dh)
    expect(adminJson).not.toContain(keysB.auth)

    // Session A renames its own device.
    const renameA = await fetch(`${baseUrl}/api/push/device`, {
      method: 'PATCH',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ name: 'Work MacBook' }),
    })
    expect(renameA.status).toBe(200)
    expect((await renameA.json()).device.name).toBe('Work MacBook')

    // Logging out Session A removes Session A's push device while preserving Session B's device.
    const logoutA = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookieA, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(logoutA.status).toBe(200)
    expect((await srv.api.listPushDevices()).devices).toHaveLength(1)

    // Sign out all devices removes Session B's device too.
    await srv.api.signOutAll()
    expect((await srv.api.listPushDevices()).devices).toHaveLength(0)
  })
})

describe('notify_user push default, opt-out, and failure resilience', () => {
  const TEST_MODEL: AgentModelInfo = { provider: 'test', id: 'fake-1', name: 'Fake 1', images: false }

  function createMockBackend(
    toolArgs: Record<string, unknown>,
    onResult: (res: { text: string; details?: Record<string, unknown>; isError?: boolean }) => void,
  ): AiBackend {
    return {
      async listCatalogProviders() {
        return []
      },
      async listAvailableModels() {
        return [TEST_MODEL]
      },
      async listChatModels() {
        return [TEST_MODEL]
      },
      async resolveModel() {
        return TEST_MODEL
      },
      async complete() {
        return { text: '', model: TEST_MODEL }
      },
      async runReadOnlyTask() {
        return { text: '', model: TEST_MODEL }
      },
      async syncSettings() {},
      shutdown() {},
      async createChatSession(opts: CreateChatSessionOptions): Promise<AgentChatSessionHandle> {
        let listener: ((event: AgentChatSessionEvent) => void) | null = null
        const customTools = new Map((opts.customTools ?? []).map((t) => [t.name, t]))
        return {
          model: TEST_MODEL,
          reasoningEffort: 'off',
          isStreaming: false,
          sessionFile: opts.sessionFile ?? path.join(opts.cwd, 'chat-history.jsonl'),
          subscribe(fn) {
            listener = fn
            return () => {
              if (listener === fn) listener = null
            }
          },
          async prepareAttachments() {
            return { text: '', images: [], shown: [] }
          },
          async prompt() {
            const tool = customTools.get('notify_user')!
            const result = await tool.execute(toolArgs)
            onResult({
              text: result.text,
              details: result.details as Record<string, unknown> | undefined,
              isError: result.isError,
            })
            listener?.({ type: 'text', delta: 'Done.' })
            listener?.({ type: 'message_end' })
            listener?.({ type: 'settled', aborted: false })
          },
          async steer() {},
          async abort() {},
          async compact() {
            return { summary: '', tokensBefore: 0 }
          },
          async setModel() {
            return TEST_MODEL
          },
          async syncModel() {},
          dispose() {},
        }
      },
    }
  }

  it('dispatches push by default, skips push when push: false, and never fails durable chat notification when push throws', async () => {
    const dir = await makeTempDir('opengit-notify-push-')
    const dispatchMock = vi.fn<
      (input: { notificationId: string; botId: string; botName: string; title?: string; message: string; at: number }) => Promise<BotNotificationPushSummary>
    >()

    // 1. Default push (omitted -> true)
    let lastResult: { text: string; details?: Record<string, unknown>; isError?: boolean } | null = null
    dispatchMock.mockResolvedValueOnce({ attempted: 2, delivered: 2, failed: 0, removed: 0 })
    const bots1 = createBotsApi({
      backend: createMockBackend({ title: 'Build Ready', message: 'Check artifacts' }, (r) => {
        lastResult = r
      }),
      dataDir: () => dir,
      emitEvent: () => undefined,
      dispatchPushNotification: dispatchMock,
    })
    cleanups.push(async () => bots1.shutdown())
    await bots1.ready
    const bot = await bots1.api.create({ name: 'CI Bot', about: 'Builds' })
    await bots1.api.prompt(bot.id, 'Notify me')
    await vi.waitFor(() => expect(lastResult).not.toBeNull())
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(lastResult!.isError).toBeFalsy()
    expect(lastResult!.text).toContain('pushed to 2/2 devices')
    expect(lastResult!.details?.pushRequested).toBe(true)
    expect(lastResult!.details?.pushSummary).toEqual({ attempted: 2, delivered: 2, failed: 0, removed: 0 })
    const detail1 = await bots1.api.open(bot.id)
    expect(detail1.transcript.items.some((i) => i.kind === 'notification' && i.message === 'Check artifacts')).toBe(true)
    bots1.shutdown()

    // 2. Explicit push: false skips push completely while still persisting durable notification.
    dispatchMock.mockClear()
    lastResult = null
    const bots2 = createBotsApi({
      backend: createMockBackend({ message: 'Quiet log note', push: false }, (r) => {
        lastResult = r
      }),
      dataDir: () => dir,
      emitEvent: () => undefined,
      dispatchPushNotification: dispatchMock,
    })
    cleanups.push(async () => bots2.shutdown())
    await bots2.ready
    await bots2.api.prompt(bot.id, 'Quiet notify')
    await vi.waitFor(() => expect(lastResult).not.toBeNull())
    expect(dispatchMock).not.toHaveBeenCalled()
    expect(lastResult!.isError).toBeFalsy()
    expect(lastResult!.text).toContain('device push skipped (push=false)')
    expect(lastResult!.details?.pushRequested).toBe(false)
    const detail2 = await bots2.api.open(bot.id)
    expect(detail2.transcript.items.some((i) => i.kind === 'notification' && i.message === 'Quiet log note')).toBe(true)
    bots2.shutdown()

    // 3. Push throws unexpectedly -> durable notification STILL persists and tool call succeeds!
    dispatchMock.mockRejectedValueOnce(new Error('Push gateway exploded'))
    lastResult = null
    const bots3 = createBotsApi({
      backend: createMockBackend({ message: 'Must still arrive in chat' }, (r) => {
        lastResult = r
      }),
      dataDir: () => dir,
      emitEvent: () => undefined,
      dispatchPushNotification: dispatchMock,
    })
    cleanups.push(async () => bots3.shutdown())
    await bots3.ready
    await bots3.api.prompt(bot.id, 'Notify even if push fails')
    await vi.waitFor(() => expect(lastResult).not.toBeNull())
    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(lastResult!.isError).toBeFalsy()
    expect(lastResult!.details?.notified).toBe(true)
    const detail3 = await bots3.api.open(bot.id)
    expect(detail3.transcript.items.some((i) => i.kind === 'notification' && i.message === 'Must still arrive in chat')).toBe(true)
  })
})

describe('Browser push capability detection & validation helpers', () => {
  it('detects insecure context, iOS non-standalone PWA, iOS standalone PWA, unsupported browser, permission denied, and available states', () => {
    const base = {
      isSecureContext: true,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      isStandalone: false,
      hasNotificationApi: true,
      hasServiceWorker: true,
      hasPushManager: true,
      notificationPermission: 'default' as NotificationPermission,
    }

    expect(detectPushCapabilities({ ...base, isSecureContext: false }).kind).toBe('insecure-context')
    expect(
      detectPushCapabilities({
        ...base,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
        isStandalone: false,
      }).kind,
    ).toBe('ios-install-required')
    // iPadOS reporting MacIntel with touch points
    expect(
      detectPushCapabilities({
        ...base,
        platform: 'MacIntel',
        maxTouchPoints: 5,
        isStandalone: false,
      }).kind,
    ).toBe('ios-install-required')
    // iOS standalone PWA is available!
    expect(
      detectPushCapabilities({
        ...base,
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
        isStandalone: true,
      }),
    ).toEqual({ kind: 'available', permission: 'default' })

    expect(detectPushCapabilities({ ...base, hasPushManager: false }).kind).toBe('unsupported')
    expect(detectPushCapabilities({ ...base, notificationPermission: 'denied' }).kind).toBe('permission-denied')
    expect(detectPushCapabilities({ ...base, notificationPermission: 'granted' })).toEqual({
      kind: 'available',
      permission: 'granted',
    })
  })

  it('validates device names, UA defaults, subscription inputs, and base64url VAPID conversion', () => {
    expect(validatePushDeviceName('  Work   iPhone  ')).toEqual({ ok: true, name: 'Work iPhone' })
    expect(validatePushDeviceName('   ').ok).toBe(false)
    expect(validatePushDeviceName('A'.repeat(81)).ok).toBe(false)
    expect(validatePushDeviceName('bad\u0007name').ok).toBe(false)

    const ua = parseUserAgentSummary('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1')
    expect(defaultPushDeviceName({ ...ua, standalone: true })).toBe('Safari on iPhone (App)')

    const keys = makeBrowserPushKeys()
    expect(
      validatePushSubscriptionInput({
        endpoint: 'http://insecure.example/push',
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      }).ok,
    ).toBe(false)
    expect(
      validatePushSubscriptionInput({
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        keys: { p256dh: keys.p256dh, auth: keys.auth },
      }).ok,
    ).toBe(true)

    const pair = generateVapidKeyPair()
    const bytes = urlBase64ToUint8Array(pair.publicKey)
    expect(bytes.byteLength).toBe(65)
    expect(bytes[0]).toBe(0x04)
  })
})

describe('Service Worker push & notificationclick handlers (swPush.ts)', () => {
  function createMockSwScope(initialClients: SwWindowClientLike[] = []) {
    const shown: Array<{ title: string; options: Record<string, unknown> }> = []
    const openedUrls: string[] = []
    const scope: SwPushScopeLike = {
      location: { origin: 'https://bots.example.test' },
      registration: {
        async showNotification(title, options) {
          shown.push({ title, options: (options ?? {}) as Record<string, unknown> })
        },
      },
      clients: {
        async matchAll() {
          return initialClients
        },
        async openWindow(url) {
          openedUrls.push(url)
          return null
        },
      },
    }
    return { scope, shown, openedUrls }
  }

  it('shows notification with tag dedupe when no page is open or viewing a different bot, and suppresses duplicate when focused on the same bot chat', async () => {
    const payload = {
      notificationId: 'notif_42',
      botId: 'bot-a1b2c3d4e5',
      botName: 'Deploy Bot',
      title: 'Deploy Bot · Release ready',
      body: 'All checks passed.',
      url: '/b/bot-a1b2c3d4e5',
      tag: 'opengit-bot-notif:notif_42',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
    }

    // 1. No open clients -> always shows notification
    const closedSw = createMockSwScope([])
    const res1 = await handlePushNotification(closedSw.scope, { json: () => payload })
    expect(res1.shown).toBe(true)
    expect(closedSw.shown).toHaveLength(1)
    expect(closedSw.shown[0].title).toBe('Deploy Bot · Release ready')
    expect(closedSw.shown[0].options.tag).toBe('opengit-bot-notif:notif_42')
    expect(closedSw.shown[0].options.data).toEqual({
      url: '/b/bot-a1b2c3d4e5',
      botId: 'bot-a1b2c3d4e5',
      notificationId: 'notif_42',
    })

    // 2. Focused client already viewing the exact same bot chat -> suppresses duplicate OS banner
    const focusedSame = createMockSwScope([
      {
        url: 'https://bots.example.test/b/bot-a1b2c3d4e5',
        focused: true,
        visibilityState: 'visible',
        focus: async () => undefined,
      },
    ])
    const res2 = await handlePushNotification(focusedSame.scope, { json: () => payload })
    expect(res2.shown).toBe(false)
    expect(res2.suppressedReason).toBe('focused-same-chat')
    expect(focusedSame.shown).toHaveLength(0)

    // 3. Focused client viewing a DIFFERENT bot -> still shows notification
    const focusedOther = createMockSwScope([
      {
        url: 'https://bots.example.test/b/bot-other99999',
        focused: true,
        visibilityState: 'visible',
        focus: async () => undefined,
      },
    ])
    const res3 = await handlePushNotification(focusedOther.scope, { json: () => payload })
    expect(res3.shown).toBe(true)
    expect(focusedOther.shown).toHaveLength(1)
  })

  it('normalizes unsafe deep-link URLs, focuses/navigates existing window or opens a new window on notificationclick, and forwards pushsubscriptionchange', async () => {
    expect(normalizeNotificationTargetUrl('https://evil.test/phish', 'bot-1234567890', 'https://bots.example.test')).toBe(
      '/b/bot-1234567890',
    )
    expect(normalizeNotificationTargetUrl('javascript:alert(1)', null, 'https://bots.example.test')).toBe('/')
    expect(parsePushEventPayload('Plain fallback alert', 'https://bots.example.test').body).toBe('Plain fallback alert')

    // Existing client on different route -> posts OPEN_BOT_CHAT, navigates, and focuses
    const posted: unknown[] = []
    const navigated: string[] = []
    let focusedCount = 0
    const existingSw = createMockSwScope([
      {
        url: 'https://bots.example.test/',
        focused: false,
        focus: async () => {
          focusedCount += 1
        },
        navigate: async (url) => {
          navigated.push(url)
        },
        postMessage: (msg) => posted.push(msg),
      },
    ])

    let closedNotif = false
    const clickRes = await handleNotificationClick(existingSw.scope, {
      data: { url: '/b/bot-a1b2c3d4e5', botId: 'bot-a1b2c3d4e5' },
      close: () => {
        closedNotif = true
      },
    })
    expect(closedNotif).toBe(true)
    expect(clickRes).toEqual({ action: 'focused', targetUrl: 'https://bots.example.test/b/bot-a1b2c3d4e5' })
    expect(posted).toEqual([{ type: SW_OPEN_BOT_CHAT_MESSAGE, botId: 'bot-a1b2c3d4e5', url: '/b/bot-a1b2c3d4e5' }])
    expect(navigated).toEqual(['https://bots.example.test/b/bot-a1b2c3d4e5'])
    expect(focusedCount).toBe(1)

    // No open windows -> calls openWindow
    const noWindowSw = createMockSwScope([])
    const openRes = await handleNotificationClick(noWindowSw.scope, {
      data: { url: '/b/bot-a1b2c3d4e5', botId: 'bot-a1b2c3d4e5' },
      close: () => undefined,
    })
    expect(openRes).toEqual({ action: 'opened', targetUrl: 'https://bots.example.test/b/bot-a1b2c3d4e5' })
    expect(noWindowSw.openedUrls).toEqual(['https://bots.example.test/b/bot-a1b2c3d4e5'])

    // pushsubscriptionchange notifies open clients
    const subCount = await handlePushSubscriptionChange(existingSw.scope)
    expect(subCount).toBe(1)
    expect(posted.at(-1)).toEqual({ type: SW_PUSH_SUBSCRIPTION_CHANGED_MESSAGE })
  })
})
