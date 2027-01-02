/**
 * Profile-scoped Web Push notification device storage, VAPID key management,
 * RFC 8291 (`aes128gcm`) payload encryption, RFC 8292 VAPID ES256 signing,
 * and multi-device fan-out delivery for `notify_user`.
 *
 * Security invariants:
 * - Zero third-party or native dependencies (uses Node.js built-in `node:crypto` + `fetch`).
 * - Profile VAPID private key is stored encrypted via OS keychain (`safeStorage`) in
 *   `<profileDataDir>/remote-push-vapid.json` (`0600`, atomic write), with plaintext fallback
 *   only when OS keychain encryption is unavailable.
 * - Push endpoints, `p256dh`, `auth`, and VAPID private keys are never returned to bots,
 *   tool results, activity logs, Desktop renderer IPC, or unauthenticated endpoints.
 * - Push dispatch errors are sanitized, isolated per device, bounded by timeout, and never
 *   fail or roll back the durable `notify_user` chat notification.
 */
import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { BotNotificationPushSummary } from '../shared/agentChat'
import {
  formatCardReminderOffsetLabel,
  type TeamCardOwnerReminderNotification,
} from '../shared/botCards'
import {
  DEFAULT_VAPID_SUBJECT,
  PUSH_UA_MAX_CHARS,
  VAPID_SUBJECT_ENV_VAR,
  defaultPushDeviceName,
  parseUserAgentSummary,
  redactPushEndpoint,
  validatePushDeviceName,
  validatePushSubscriptionInput,
  validateVapidSubject,
  type RemoteWebPushDeviceSummary,
  type RemoteWebPushDevicesListResult,
  type RemoteWebPushSubscriptionInput,
  type RemoteWebSettings,
} from '../shared/remoteWeb'
import { recordActivity } from './activity'
import type { SharedOpengitDb } from './db/opengitDb'
import { logger } from './log'
import { redact } from './logFile'
import { createElectronSecretCrypto, type SecretCrypto } from './secrets'

const log = logger('webPush')

export { DEFAULT_VAPID_SUBJECT, VAPID_SUBJECT_ENV_VAR }

export const VAPID_STORE_FILENAME = 'remote-push-vapid.json'
const VAPID_STORE_VERSION = 1
const DEFAULT_PUSH_TTL_SECONDS = 24 * 60 * 60
const DEFAULT_VAPID_JWT_EXP_SECONDS = 12 * 60 * 60
const DEFAULT_PUSH_DISPATCH_TIMEOUT_MS = 8_000
const AES128GCM_RECORD_SIZE = 4096
const PUSH_TITLE_MAX_CHARS = 120
const PUSH_BODY_MAX_CHARS = 500
const PUSH_BOT_NAME_MAX_CHARS = 80
const MAX_DEVICES_PER_PROFILE = 50

export interface VapidPrivateJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
  d: string
}

export interface VapidKeyPair {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (`applicationServerKey`). */
  publicKey: string
  /** Private JWK (`kty: 'EC', crv: 'P-256', x, y, d`). */
  privateJwk: VapidPrivateJwk
  createdAt: number
}

interface StoredVapidDocument {
  version: number
  publicKey: string
  createdAt: number
  encrypted: boolean
  privateJwkEncrypted?: string
  privateJwkPlaintext?: string
}

export interface StoredPushDeviceRow {
  id: string
  sessionId: string
  name: string
  userAgent: string | null
  browser: string | null
  os: string | null
  platform: string | null
  standalone: boolean
  endpoint: string
  endpointHash: string
  p256dh: string
  auth: string
  subscriptionJson: string
  enabled: boolean
  revokedAt: number | null
  createdAt: number
  lastSeenAt: number
  lastPushedAt: number | null
  lastError: string | null
}

export interface WebPushNotificationPayload {
  type: 'bot_notification' | 'team_card_reminder'
  notificationId: string
  tag: string
  botId: string
  botName: string
  title: string
  body: string
  url: string
  icon: string
  badge: string
  at: number
  teamId?: string
  boardId?: string
  cardId?: string
  dueAt?: number
  missed?: boolean
}

export interface DispatchPushNotificationInput {
  notificationId: string
  botId: string
  botName: string
  title?: string
  message: string
  messageId?: string
  at: number
}

export interface WebPushTransportRequest {
  endpoint: string
  headers: Record<string, string>
  body: Buffer
  timeoutMs: number
}

export interface WebPushTransportResponse {
  status: number
  statusText?: string
}

export type WebPushTransport = (req: WebPushTransportRequest) => Promise<WebPushTransportResponse>

export interface CreateWebPushServiceOptions {
  dataDir: () => string
  sharedDb: SharedOpengitDb
  crypto?: SecretCrypto
  transport?: WebPushTransport
  now?: () => number
  /**
   * Explicit RFC 8292 VAPID `sub` contact URI (`mailto:` or `https:`) override.
   * Configuration precedence:
   * 1. Explicit `options.subject` (throws if invalid)
   * 2. `OPENGIT_VAPID_SUBJECT` environment variable (falls back with warning if invalid)
   * 3. Profile persisted setting `initialSettings.vapidSubject` / `applySettings(...)`
   * 4. `DEFAULT_VAPID_SUBJECT` (`https://github.com/danyo1399/opengit`)
   */
  subject?: string
  /** Optional profile-level Remote Web settings (`vapidSubject` override). */
  initialSettings?: Pick<RemoteWebSettings, 'vapidSubject'>
  timeoutMs?: number
  allowLoopbackHttp?: boolean
  onDevicesChanged?: (result: RemoteWebPushDevicesListResult) => void
}

export interface WebPushService {
  /** Return the currently effective RFC 8292 VAPID `sub` contact URI. */
  getVapidSubject(): string
  /** Apply updated profile Remote Web settings (updates persisted `vapidSubject` override at runtime). */
  applySettings(settings: Pick<RemoteWebSettings, 'vapidSubject'>): void
  /** Ensure the profile's VAPID key pair exists and return its base64url public key. */
  getVapidPublicKey(): Promise<string | null>
  /** Return whether VAPID keys can be loaded/generated and DB is available. */
  isConfigured(): Promise<boolean>
  /** Rotate the profile's VAPID key pair and revoke existing subscriptions bound to the old key. */
  rotateVapidKeys(): Promise<string>
  /** Count active (enabled, non-revoked) devices in this profile. */
  countActiveDevices(): number
  /** Return non-secret metadata for all active devices in this profile (for Desktop Preferences). */
  listDevices(): Promise<RemoteWebPushDevicesListResult>
  /** Return non-secret metadata for the device bound to a specific Remote Web session (if any). */
  getDeviceForSession(sessionId: string): RemoteWebPushDeviceSummary | null
  /** Update `last_seen_at` for a session's active device (best-effort). */
  touchSessionDevice(sessionId: string): void
  /** Enroll or update the push subscription for a specific Remote Web session. */
  enrollDevice(input: {
    sessionId: string
    subscription: unknown
    name?: unknown
    userAgent?: string
    platform?: unknown
    standalone?: unknown
  }): RemoteWebPushDeviceSummary
  /** Rename the device belonging to a specific Remote Web session. */
  renameSessionDevice(sessionId: string, name: unknown): RemoteWebPushDeviceSummary | null
  /** Rename any device by ID (Desktop Preferences admin). */
  renameDeviceById(deviceId: string, name: unknown): RemoteWebPushDeviceSummary
  /** Unsubscribe/remove the device(s) bound to a specific Remote Web session. */
  removeDevicesForSession(sessionId: string): number
  /** Unsubscribe/remove one device by ID (Desktop Preferences admin). */
  removeDeviceById(deviceId: string): Promise<RemoteWebPushDevicesListResult>
  /** Remove all devices in this profile (e.g. sign-out-all, API key rotation/revocation). */
  removeAllDevices(): number
  /** Dispatch a `notify_user` notification to all active devices (non-throwing, bounded timeout). */
  dispatchNotification(input: DispatchPushNotificationInput): Promise<BotNotificationPushSummary>
  /** Dispatch a Team Card due reminder notification to all active devices (non-throwing, bounded timeout). */
  dispatchTeamCardReminder(input: TeamCardOwnerReminderNotification): Promise<BotNotificationPushSummary>
}

// ---------------------------------------------------------------------------
// Cryptographic primitives (RFC 8291 aes128gcm & RFC 8292 VAPID ES256)
// ---------------------------------------------------------------------------

function base64UrlEncode(input: Buffer | Uint8Array | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)
  return buf.toString('base64url')
}

function base64UrlDecode(input: string): Buffer {
  return Buffer.from(input, 'base64url')
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Generate a fresh P-256 VAPID key pair. */
export function generateVapidKeyPair(createdAt = Date.now()): VapidKeyPair {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privateJwk = privateKey.export({ format: 'jwk' }) as Partial<VapidPrivateJwk>
  const x = base64UrlDecode(privateJwk.x ?? '')
  const y = base64UrlDecode(privateJwk.y ?? '')
  if (x.byteLength !== 32 || y.byteLength !== 32 || !privateJwk.x || !privateJwk.y || !privateJwk.d) {
    throw new Error('Failed to generate valid P-256 VAPID key pair.')
  }
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y])
  return {
    publicKey: uncompressed.toString('base64url'),
    privateJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: privateJwk.x,
      y: privateJwk.y,
      d: privateJwk.d,
    },
    createdAt,
  }
}

/** Convert an uncompressed 65-byte P-256 public key (base64url) into a Node `KeyObject` for signature verification. */
export function vapidPublicKeyToKeyObject(publicKeyBase64Url: string): KeyObject {
  const raw = base64UrlDecode(publicKeyBase64Url)
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid VAPID public key format.')
  }
  const x = raw.subarray(1, 33).toString('base64url')
  const y = raw.subarray(33, 65).toString('base64url')
  return createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x, y },
    format: 'jwk',
  })
}

/** Create an RFC 8292 VAPID ES256 JWT and `Authorization` header value for a push endpoint. */
export function createVapidAuthorizationHeader(input: {
  endpoint: string
  vapid: VapidKeyPair
  subject?: string
  nowMs?: number
  expSeconds?: number
}): { authorization: string; jwt: string; audience: string } {
  const audience = new URL(input.endpoint).origin
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const exp = nowSec + (input.expSeconds ?? DEFAULT_VAPID_JWT_EXP_SECONDS)
  let resolvedSubject = DEFAULT_VAPID_SUBJECT
  if (input.subject !== undefined) {
    const check = validateVapidSubject(input.subject)
    if (!check.ok) {
      throw new Error(check.error)
    }
    resolvedSubject = check.subject
  }
  const header = base64UrlEncode(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const payload = base64UrlEncode(
    JSON.stringify({
      aud: audience,
      exp,
      sub: resolvedSubject,
    }),
  )
  const signingInput = `${header}.${payload}`
  const privateKeyObj = createPrivateKey({ key: input.vapid.privateJwk, format: 'jwk' })
  const signature = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363',
  })
  const jwt = `${signingInput}.${base64UrlEncode(signature)}`
  return {
    authorization: `vapid t=${jwt}, k=${input.vapid.publicKey}`,
    jwt,
    audience,
  }
}

/**
 * Encrypt a Web Push payload according to RFC 8291 (`aes128gcm` content encoding).
 * Optional `salt` and `asPrivateKey` parameters allow deterministic verification
 * against the RFC 8291 Section 5 test vector.
 */
export function encryptWebPushPayload(input: {
  plaintext: Buffer | string
  p256dh: string
  auth: string
  salt?: Buffer
  asPrivateKey?: Buffer
  recordSize?: number
}): {
  body: Buffer
  salt: Buffer
  asPublicKey: Buffer
} {
  const plaintextBuf =
    typeof input.plaintext === 'string' ? Buffer.from(input.plaintext, 'utf8') : Buffer.from(input.plaintext)
  const uaPublic = base64UrlDecode(input.p256dh)
  if (uaPublic.byteLength !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid recipient p256dh public key (expected 65-byte uncompressed P-256 point).')
  }
  const authSecret = base64UrlDecode(input.auth)
  if (authSecret.byteLength !== 16) {
    throw new Error('Invalid recipient auth secret (expected 16 bytes).')
  }

  const ecdh = createECDH('prime256v1')
  if (input.asPrivateKey) {
    ecdh.setPrivateKey(input.asPrivateKey)
  } else {
    ecdh.generateKeys()
  }
  const asPublicKey = ecdh.getPublicKey()
  const ecdhSecret = ecdh.computeSecret(uaPublic)

  const salt = input.salt ? Buffer.from(input.salt) : randomBytes(16)
  if (salt.byteLength !== 16) {
    throw new Error('Salt must be 16 bytes.')
  }

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublicKey])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))

  const cekInfo = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8')
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, cekInfo, 16))

  const nonceInfo = Buffer.from('Content-Encoding: nonce\0', 'utf8')
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, nonceInfo, 12))

  // RFC 8188 / 8291 single final record with delimiter 0x02.
  const paddedRecord = Buffer.concat([plaintextBuf, Buffer.from([0x02])])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const encrypted = Buffer.concat([cipher.update(paddedRecord), cipher.final(), cipher.getAuthTag()])

  const rs = input.recordSize ?? AES128GCM_RECORD_SIZE
  const rsBuf = Buffer.alloc(4)
  rsBuf.writeUInt32BE(rs, 0)
  const idLenBuf = Buffer.from([asPublicKey.byteLength])
  const header = Buffer.concat([salt, rsBuf, idLenBuf, asPublicKey])

  return {
    body: Buffer.concat([header, encrypted]),
    salt,
    asPublicKey,
  }
}

// ---------------------------------------------------------------------------
// Payload construction & sanitization
// ---------------------------------------------------------------------------

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n?/g, '\n').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/** Build a bounded, safe JSON payload for Web Push delivery of a `notify_user` notification. */
export function buildNotificationPushPayload(input: DispatchPushNotificationInput): WebPushNotificationPayload {
  const botName = truncateText(input.botName || 'Bot', PUSH_BOT_NAME_MAX_CHARS)
  const rawTitle = input.title?.trim()
  const title = truncateText(rawTitle ? `${botName} · ${rawTitle}` : botName, PUSH_TITLE_MAX_CHARS)
  const body = truncateText(input.message || 'New notification', PUSH_BODY_MAX_CHARS)
  const url = `/notifications/${encodeURIComponent(input.notificationId)}`
  return {
    type: 'bot_notification',
    notificationId: input.notificationId,
    tag: `opengit-bot-notif:${input.notificationId}`,
    botId: input.botId,
    botName,
    title,
    body,
    url,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    at: input.at,
  }
}

/** Build a bounded, safe JSON payload for Web Push delivery of a Team Card due reminder. */
export function buildTeamCardReminderPushPayload(
  input: TeamCardOwnerReminderNotification,
): WebPushNotificationPayload {
  const teamName = truncateText(input.teamName || 'Team', PUSH_BOT_NAME_MAX_CHARS)
  const cardTitle = truncateText(input.cardTitle || 'Card reminder', PUSH_TITLE_MAX_CHARS)
  const prefix = input.missed ? 'Missed reminder' : 'Card reminder'
  const title = truncateText(`${prefix} · ${cardTitle}`, PUSH_TITLE_MAX_CHARS)
  const offsetLabel = formatCardReminderOffsetLabel(input.offsetMinutes)
  const body = truncateText(
    `${input.boardName} › ${input.columnName} — ${offsetLabel} (due ${input.dueFormatted})`,
    PUSH_BODY_MAX_CHARS,
  )
  const url = `/notifications/${encodeURIComponent(input.notificationId)}`
  return {
    type: 'team_card_reminder',
    notificationId: input.notificationId,
    tag: `opengit-card-rem:${input.notificationId}`,
    botId: input.teamId,
    botName: teamName,
    title,
    body,
    url,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    at: input.firedAt,
    teamId: input.teamId,
    boardId: input.boardId,
    cardId: input.cardId,
    dueAt: input.occurrenceDueAt,
    missed: input.missed,
  }
}

function sanitizePushErrorMessage(error: unknown, endpoint?: string): string {
  let msg =
    error instanceof Error
      ? error.name === 'TimeoutError' || error.name === 'AbortError'
        ? 'Push request timed out.'
        : error.message
      : typeof error === 'string'
        ? error
        : 'Push delivery failed.'
  if (endpoint && msg.includes(endpoint)) {
    msg = msg.split(endpoint).join(redactPushEndpoint(endpoint))
  }
  msg = redact(msg).replace(/https?:\/\/[^\s"'<>)]+/gi, '[redacted-url]')
  const firstLine = msg.split('\n')[0]?.trim() || 'Push delivery failed.'
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine
}

async function defaultWebPushTransport(req: WebPushTransportRequest): Promise<WebPushTransportResponse> {
  const res = await fetch(req.endpoint, {
    method: 'POST',
    headers: req.headers,
    body: new Uint8Array(req.body),
    signal: AbortSignal.timeout(req.timeoutMs),
  })
  return { status: res.status, statusText: res.statusText }
}

// ---------------------------------------------------------------------------
// Row conversion
// ---------------------------------------------------------------------------

function rowToStoredDevice(row: Record<string, unknown>): StoredPushDeviceRow {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    name: String(row.name),
    userAgent: typeof row.user_agent === 'string' ? row.user_agent : null,
    browser: typeof row.browser === 'string' ? row.browser : null,
    os: typeof row.os === 'string' ? row.os : null,
    platform: typeof row.platform === 'string' ? row.platform : null,
    standalone: Number(row.standalone ?? 0) !== 0,
    endpoint: String(row.endpoint),
    endpointHash: String(row.endpoint_hash),
    p256dh: String(row.p256dh),
    auth: String(row.auth),
    subscriptionJson: String(row.subscription_json),
    enabled: Number(row.enabled ?? 1) !== 0,
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    createdAt: Number(row.created_at),
    lastSeenAt: Number(row.last_seen_at),
    lastPushedAt: row.last_pushed_at === null || row.last_pushed_at === undefined ? null : Number(row.last_pushed_at),
    lastError: typeof row.last_error === 'string' ? row.last_error : null,
  }
}

/** Strip sensitive fields (`endpoint`, `p256dh`, `auth`, `subscriptionJson`, `sessionId`) for UI/IPC summaries. */
export function toPushDeviceSummary(row: StoredPushDeviceRow): RemoteWebPushDeviceSummary {
  return {
    id: row.id,
    name: row.name,
    browser: row.browser,
    os: row.os,
    platform: row.platform,
    standalone: row.standalone,
    enabled: row.enabled && row.revokedAt === null,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    lastPushedAt: row.lastPushedAt,
    lastError: row.lastError,
  }
}

// ---------------------------------------------------------------------------
// VAPID persistence & WebPushService
// ---------------------------------------------------------------------------

function isValidVapidJwk(raw: unknown): raw is VapidPrivateJwk {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const jwk = raw as Partial<VapidPrivateJwk>
  return (
    jwk.kty === 'EC' &&
    jwk.crv === 'P-256' &&
    typeof jwk.x === 'string' &&
    typeof jwk.y === 'string' &&
    typeof jwk.d === 'string' &&
    base64UrlDecode(jwk.x).byteLength === 32 &&
    base64UrlDecode(jwk.y).byteLength === 32 &&
    base64UrlDecode(jwk.d).byteLength === 32
  )
}

export function createWebPushService(options: CreateWebPushServiceOptions): WebPushService {
  const cryptoAdapter = options.crypto ?? createElectronSecretCrypto()
  const transport = options.transport ?? defaultWebPushTransport
  const now = options.now ?? Date.now

  let explicitSubject: string | undefined
  if (options.subject !== undefined) {
    const check = validateVapidSubject(options.subject)
    if (!check.ok) {
      throw new Error(check.error)
    }
    explicitSubject = check.subject
  }

  let envSubject: string | undefined
  const rawEnvSubject = process.env[VAPID_SUBJECT_ENV_VAR]?.trim()
  if (rawEnvSubject) {
    const check = validateVapidSubject(rawEnvSubject)
    if (check.ok) {
      envSubject = check.subject
    } else {
      log.warn(`Ignoring invalid ${VAPID_SUBJECT_ENV_VAR} environment variable; falling back`, {
        reason: check.error,
      })
    }
  }

  const normalizeOptionalSettingSubject = (raw: string | undefined): string | undefined => {
    const trimmed = raw?.trim()
    if (!trimmed) return undefined
    const check = validateVapidSubject(trimmed)
    if (check.ok) return check.subject
    log.warn('Ignoring invalid configured VAPID subject; falling back', { reason: check.error })
    return undefined
  }

  let settingsSubject = normalizeOptionalSettingSubject(options.initialSettings?.vapidSubject)

  const resolveEffectiveSubject = (): string =>
    explicitSubject ?? envSubject ?? settingsSubject ?? DEFAULT_VAPID_SUBJECT

  let subject = resolveEffectiveSubject()
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_PUSH_DISPATCH_TIMEOUT_MS)
  const allowLoopbackHttp =
    options.allowLoopbackHttp ?? process.env.OPENGIT_TEST_PUSH_ALLOW_LOOPBACK === '1'

  let cachedVapid: VapidKeyPair | null = null
  let vapidLoadPromise: Promise<VapidKeyPair> | null = null

  const vapidFilePath = (): string => path.join(options.dataDir(), VAPID_STORE_FILENAME)

  const canEncrypt = (): boolean => {
    try {
      return cryptoAdapter.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  const writeVapidFile = async (pair: VapidKeyPair): Promise<void> => {
    const file = vapidFilePath()
    const dir = path.dirname(file)
    await fs.mkdir(dir, { recursive: true })
    const serializedJwk = JSON.stringify(pair.privateJwk)
    let doc: StoredVapidDocument
    if (canEncrypt()) {
      try {
        const cipher = cryptoAdapter.encryptString(serializedJwk).toString('base64')
        doc = {
          version: VAPID_STORE_VERSION,
          publicKey: pair.publicKey,
          createdAt: pair.createdAt,
          encrypted: true,
          privateJwkEncrypted: cipher,
        }
      } catch (error) {
        log.warn('OS keychain encryption failed for VAPID key; falling back to 0600 profile file', { error })
        doc = {
          version: VAPID_STORE_VERSION,
          publicKey: pair.publicKey,
          createdAt: pair.createdAt,
          encrypted: false,
          privateJwkPlaintext: serializedJwk,
        }
      }
    } else {
      doc = {
        version: VAPID_STORE_VERSION,
        publicKey: pair.publicKey,
        createdAt: pair.createdAt,
        encrypted: false,
        privateJwkPlaintext: serializedJwk,
      }
    }

    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    await fs.writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await fs.chmod(tmp, 0o600).catch(() => undefined)
    }
    await fs.rename(tmp, file)
    if (process.platform !== 'win32') {
      await fs.chmod(file, 0o600).catch(() => undefined)
    }
  }

  const readVapidFile = async (): Promise<VapidKeyPair | null> => {
    const file = vapidFilePath()
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.warn('VAPID key file unreadable', { error })
      }
      return null
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredVapidDocument>
      if (typeof parsed.publicKey !== 'string' || base64UrlDecode(parsed.publicKey).byteLength !== 65) {
        return null
      }
      let jwkJson: string | null = null
      if (parsed.encrypted) {
        if (typeof parsed.privateJwkEncrypted !== 'string' || !parsed.privateJwkEncrypted) return null
        jwkJson = cryptoAdapter.decryptString(Buffer.from(parsed.privateJwkEncrypted, 'base64'))
      } else if (typeof parsed.privateJwkPlaintext === 'string' && parsed.privateJwkPlaintext) {
        jwkJson = parsed.privateJwkPlaintext
      }
      if (!jwkJson) return null
      const privateJwk = JSON.parse(jwkJson) as unknown
      if (!isValidVapidJwk(privateJwk)) return null
      // Verify the public key matches x/y in the private JWK.
      const expectedPub = Buffer.concat([
        Buffer.from([0x04]),
        base64UrlDecode(privateJwk.x!),
        base64UrlDecode(privateJwk.y!),
      ]).toString('base64url')
      if (expectedPub !== parsed.publicKey) return null
      return {
        publicKey: parsed.publicKey,
        privateJwk,
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : now(),
      }
    } catch (error) {
      log.warn('stored VAPID key could not be decoded; regenerating key pair', { error })
      return null
    }
  }

  const ensureVapidKeys = async (): Promise<VapidKeyPair> => {
    if (cachedVapid) return cachedVapid
    if (!vapidLoadPromise) {
      vapidLoadPromise = (async () => {
        const existing = await readVapidFile()
        if (existing) {
          cachedVapid = existing
          return existing
        }
        const created = generateVapidKeyPair(now())
        await writeVapidFile(created)
        cachedVapid = created
        return created
      })().finally(() => {
        vapidLoadPromise = null
      })
    }
    return vapidLoadPromise
  }

  const tryOpenDb = () => {
    if (options.sharedDb.getDegraded() || options.sharedDb.isClosed()) return null
    try {
      return options.sharedDb.getRawDb()
    } catch {
      return null
    }
  }

  const listActiveRows = (): StoredPushDeviceRow[] => {
    const db = tryOpenDb()
    if (!db) return []
    const rows = db
      .prepare(
        `SELECT * FROM push_devices
         WHERE revoked_at IS NULL
         ORDER BY created_at DESC, id DESC`,
      )
      .all()
    return rows.map(rowToStoredDevice)
  }

  const emitDevicesChanged = (configured = true): RemoteWebPushDevicesListResult => {
    const devices = listActiveRows().map(toPushDeviceSummary)
    const result: RemoteWebPushDevicesListResult = { configured, devices }
    options.onDevicesChanged?.(result)
    return result
  }

  const getVapidPublicKey = async (): Promise<string | null> => {
    if (options.sharedDb.getDegraded() || options.sharedDb.isClosed()) return null
    try {
      const pair = await ensureVapidKeys()
      return pair.publicKey
    } catch (error) {
      log.warn('could not initialize VAPID keys', { error })
      return null
    }
  }

  const isConfigured = async (): Promise<boolean> => {
    const pub = await getVapidPublicKey()
    return Boolean(pub)
  }

  const rotateVapidKeys = async (): Promise<string> => {
    const next = generateVapidKeyPair(now())
    await writeVapidFile(next)
    cachedVapid = next
    const removed = removeAllDevices()
    recordActivity({
      scope: 'application',
      repoPath: null,
      at: now(),
      label: 'Remote Access: Rotated Web Push keys',
      detail:
        removed > 0
          ? `Cleared ${removed} existing push ${removed === 1 ? 'subscription' : 'subscriptions'} for re-enrollment`
          : 'Generated new VAPID key pair',
      durationMs: 0,
      ok: true,
      error: '',
    })
    return next.publicKey
  }

  const countActiveDevices = (): number => {
    const db = tryOpenDb()
    if (!db) return 0
    const row = db
      .prepare('SELECT COUNT(*) AS cnt FROM push_devices WHERE enabled = 1 AND revoked_at IS NULL')
      .get()
    return Number(row?.cnt ?? 0)
  }

  const listDevices = async (): Promise<RemoteWebPushDevicesListResult> => {
    const configured = await isConfigured()
    const devices = listActiveRows().map(toPushDeviceSummary)
    return { configured, devices }
  }

  const getDeviceForSession = (sessionId: string): RemoteWebPushDeviceSummary | null => {
    const db = tryOpenDb()
    if (!db || !sessionId) return null
    const row = db
      .prepare(
        `SELECT * FROM push_devices
         WHERE session_id = ? AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(sessionId)
    return row ? toPushDeviceSummary(rowToStoredDevice(row)) : null
  }

  const touchSessionDevice = (sessionId: string): void => {
    const db = tryOpenDb()
    if (!db || !sessionId) return
    try {
      db.prepare(
        'UPDATE push_devices SET last_seen_at = ? WHERE session_id = ? AND revoked_at IS NULL',
      ).run(now(), sessionId)
    } catch {
      // Non-fatal.
    }
  }

  const enrollDevice: WebPushService['enrollDevice'] = (input) => {
    const db = tryOpenDb()
    if (!db) {
      throw new Error('Notification device storage is unavailable while the database is in degraded mode.')
    }
    const sessionId = input.sessionId.trim()
    if (!sessionId) {
      throw new Error('Authenticated session is required to enroll a device.')
    }

    const validatedSub = validatePushSubscriptionInput(input.subscription, { allowLoopbackHttp })
    if (!validatedSub.ok) {
      throw new Error(validatedSub.error)
    }
    const sub: RemoteWebPushSubscriptionInput = validatedSub.subscription

    // Validate cryptographic key byte lengths before persisting.
    const p256dhBytes = base64UrlDecode(sub.keys.p256dh)
    if (p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04) {
      throw new Error('Invalid push subscription p256dh public key.')
    }
    const authBytes = base64UrlDecode(sub.keys.auth)
    if (authBytes.byteLength !== 16) {
      throw new Error('Invalid push subscription auth key.')
    }

    const standalone = Boolean(input.standalone)
    const explicitPlatform = typeof input.platform === 'string' ? input.platform : null
    const ua = typeof input.userAgent === 'string' ? input.userAgent.trim().slice(0, PUSH_UA_MAX_CHARS) || null : null
    const uaInfo = parseUserAgentSummary(ua ?? undefined, explicitPlatform)

    let resolvedName: string
    if (input.name !== undefined && input.name !== null && String(input.name).trim() !== '') {
      const nameCheck = validatePushDeviceName(input.name)
      if (!nameCheck.ok) throw new Error(nameCheck.error)
      resolvedName = nameCheck.name
    } else {
      resolvedName = defaultPushDeviceName({
        browser: uaInfo.browser,
        os: uaInfo.os,
        standalone,
      })
    }

    const t = now()
    const endpointHash = sha256Hex(sub.endpoint)
    const subscriptionJson = JSON.stringify(sub)

    // Check whether this endpoint or this session already has an enrolled row.
    const existingByEndpoint = db
      .prepare('SELECT * FROM push_devices WHERE endpoint = ?')
      .get(sub.endpoint)
    const existingBySession = db
      .prepare('SELECT * FROM push_devices WHERE session_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC LIMIT 1')
      .get(sessionId)

    let savedId: string

    if (existingByEndpoint) {
      const existing = rowToStoredDevice(existingByEndpoint)
      savedId = existing.id
      const keepName =
        input.name === undefined && existing.sessionId === sessionId && existing.revokedAt === null
          ? existing.name
          : resolvedName
      // If this session had a different stale device row, clean it up so one session owns one active device.
      if (existingBySession && String(existingBySession.id) !== savedId) {
        db.prepare('DELETE FROM push_devices WHERE id = ?').run(String(existingBySession.id))
      }
      db.prepare(
        `UPDATE push_devices
         SET session_id = ?, name = ?, user_agent = ?, browser = ?, os = ?, platform = ?,
             standalone = ?, endpoint_hash = ?, p256dh = ?, auth = ?, subscription_json = ?,
             enabled = 1, revoked_at = NULL, last_seen_at = ?, last_error = NULL
         WHERE id = ?`,
      ).run(
        sessionId,
        keepName,
        ua,
        uaInfo.browser,
        uaInfo.os,
        uaInfo.platform,
        standalone ? 1 : 0,
        endpointHash,
        sub.keys.p256dh,
        sub.keys.auth,
        subscriptionJson,
        t,
        savedId,
      )
    } else if (existingBySession) {
      // Browser rotated its push endpoint for this session — update in place preserving id and custom name.
      const existing = rowToStoredDevice(existingBySession)
      savedId = existing.id
      const keepName = input.name === undefined ? existing.name : resolvedName
      db.prepare(
        `UPDATE push_devices
         SET name = ?, user_agent = ?, browser = ?, os = ?, platform = ?, standalone = ?,
             endpoint = ?, endpoint_hash = ?, p256dh = ?, auth = ?, subscription_json = ?,
             enabled = 1, revoked_at = NULL, last_seen_at = ?, last_error = NULL
         WHERE id = ?`,
      ).run(
        keepName,
        ua,
        uaInfo.browser,
        uaInfo.os,
        uaInfo.platform,
        standalone ? 1 : 0,
        sub.endpoint,
        endpointHash,
        sub.keys.p256dh,
        sub.keys.auth,
        subscriptionJson,
        t,
        savedId,
      )
    } else {
      const activeCount = countActiveDevices()
      if (activeCount >= MAX_DEVICES_PER_PROFILE) {
        throw new Error(`Maximum of ${MAX_DEVICES_PER_PROFILE} notification devices reached. Remove an unused device first.`)
      }
      savedId = `pdev_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      db.prepare(
        `INSERT INTO push_devices (
          id, session_id, name, user_agent, browser, os, platform, standalone,
          endpoint, endpoint_hash, p256dh, auth, subscription_json,
          enabled, revoked_at, created_at, last_seen_at, last_pushed_at, last_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?, NULL, NULL)`,
      ).run(
        savedId,
        sessionId,
        resolvedName,
        ua,
        uaInfo.browser,
        uaInfo.os,
        uaInfo.platform,
        standalone ? 1 : 0,
        sub.endpoint,
        endpointHash,
        sub.keys.p256dh,
        sub.keys.auth,
        subscriptionJson,
        t,
        t,
      )
    }

    const row = db.prepare('SELECT * FROM push_devices WHERE id = ?').get(savedId)
    const summary = toPushDeviceSummary(rowToStoredDevice(row!))
    recordActivity({
      scope: 'application',
      repoPath: null,
      at: t,
      label: 'Remote Access: Notification device enrolled',
      detail: `${summary.name}${summary.standalone ? ' (App)' : ''}`,
      durationMs: 0,
      ok: true,
      error: '',
    })
    emitDevicesChanged(true)
    return summary
  }

  const renameSessionDevice = (sessionId: string, name: unknown): RemoteWebPushDeviceSummary | null => {
    const db = tryOpenDb()
    if (!db) {
      throw new Error('Notification device storage is unavailable while the database is in degraded mode.')
    }
    const check = validatePushDeviceName(name)
    if (!check.ok) throw new Error(check.error)

    const existing = db
      .prepare('SELECT * FROM push_devices WHERE session_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC LIMIT 1')
      .get(sessionId)
    if (!existing) return null

    const id = String(existing.id)
    const t = now()
    db.prepare('UPDATE push_devices SET name = ?, last_seen_at = ? WHERE id = ?').run(check.name, t, id)
    const updated = db.prepare('SELECT * FROM push_devices WHERE id = ?').get(id)
    const summary = toPushDeviceSummary(rowToStoredDevice(updated!))
    emitDevicesChanged(true)
    return summary
  }

  const renameDeviceById = (deviceId: string, name: unknown): RemoteWebPushDeviceSummary => {
    const db = tryOpenDb()
    if (!db) {
      throw new Error('Notification device storage is unavailable while the database is in degraded mode.')
    }
    const cleanId = deviceId.trim()
    if (!cleanId) throw new Error('Device ID is required.')
    const check = validatePushDeviceName(name)
    if (!check.ok) throw new Error(check.error)

    const existing = db.prepare('SELECT * FROM push_devices WHERE id = ? AND revoked_at IS NULL').get(cleanId)
    if (!existing) {
      throw new Error('Notification device not found.')
    }
    db.prepare('UPDATE push_devices SET name = ? WHERE id = ?').run(check.name, cleanId)
    const updated = db.prepare('SELECT * FROM push_devices WHERE id = ?').get(cleanId)
    const summary = toPushDeviceSummary(rowToStoredDevice(updated!))
    recordActivity({
      scope: 'application',
      repoPath: null,
      at: now(),
      label: 'Remote Access: Renamed notification device',
      detail: summary.name,
      durationMs: 0,
      ok: true,
      error: '',
    })
    emitDevicesChanged(true)
    return summary
  }

  const removeDevicesForSession = (sessionId: string): number => {
    const db = tryOpenDb()
    if (!db || !sessionId) return 0
    const res = db.prepare('DELETE FROM push_devices WHERE session_id = ?').run(sessionId)
    const removed = Number(res.changes ?? 0)
    if (removed > 0) {
      emitDevicesChanged(true)
    }
    return removed
  }

  const removeDeviceById = async (deviceId: string): Promise<RemoteWebPushDevicesListResult> => {
    const db = tryOpenDb()
    if (!db) {
      throw new Error('Notification device storage is unavailable while the database is in degraded mode.')
    }
    const cleanId = deviceId.trim()
    if (!cleanId) throw new Error('Device ID is required.')
    const existing = db.prepare('SELECT * FROM push_devices WHERE id = ?').get(cleanId)
    if (existing) {
      const name = String(existing.name)
      db.prepare('DELETE FROM push_devices WHERE id = ?').run(cleanId)
      recordActivity({
        scope: 'application',
        repoPath: null,
        at: now(),
        label: 'Remote Access: Unsubscribed notification device',
        detail: name,
        durationMs: 0,
        ok: true,
        error: '',
      })
    }
    const configured = await isConfigured()
    return emitDevicesChanged(configured)
  }

  const removeAllDevices = (): number => {
    const db = tryOpenDb()
    if (!db) return 0
    const res = db.prepare('DELETE FROM push_devices').run()
    const removed = Number(res.changes ?? 0)
    if (removed > 0) {
      emitDevicesChanged(true)
    }
    return removed
  }

  const dispatchPayload = async (
    payload: WebPushNotificationPayload,
  ): Promise<BotNotificationPushSummary> => {
    try {
      const db = tryOpenDb()
      if (!db) {
        return { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'unconfigured' }
      }
      const activeRows = db
        .prepare('SELECT * FROM push_devices WHERE enabled = 1 AND revoked_at IS NULL ORDER BY last_seen_at DESC')
        .all()
        .map(rowToStoredDevice)
      if (activeRows.length === 0) {
        return { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'no_devices' }
      }

      let vapid: VapidKeyPair
      try {
        vapid = await ensureVapidKeys()
      } catch (error) {
        log.warn('Web Push skipped because VAPID keys are unavailable', { error })
        return { attempted: 0, delivered: 0, failed: 0, removed: 0, skippedReason: 'unconfigured' }
      }

      const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')

      let delivered = 0
      let failed = 0
      let removed = 0
      let listChanged = false

      await Promise.all(
        activeRows.map(async (device) => {
          try {
            const encrypted = encryptWebPushPayload({
              plaintext,
              p256dh: device.p256dh,
              auth: device.auth,
            })
            const { authorization } = createVapidAuthorizationHeader({
              endpoint: device.endpoint,
              vapid,
              subject,
              nowMs: now(),
            })
            const response = await transport({
              endpoint: device.endpoint,
              headers: {
                Authorization: authorization,
                'Content-Encoding': 'aes128gcm',
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(encrypted.body.byteLength),
                TTL: String(DEFAULT_PUSH_TTL_SECONDS),
                Urgency: 'normal',
              },
              body: encrypted.body,
              timeoutMs,
            })

            if (response.status >= 200 && response.status < 300) {
              delivered += 1
              try {
                db.prepare('UPDATE push_devices SET last_pushed_at = ?, last_error = NULL WHERE id = ?').run(
                  now(),
                  device.id,
                )
              } catch {
                // Non-fatal metadata update.
              }
              listChanged = true
              return
            }

            if (response.status === 404 || response.status === 410) {
              removed += 1
              listChanged = true
              try {
                db.prepare('DELETE FROM push_devices WHERE id = ?').run(device.id)
              } catch {
                // Non-fatal cleanup error.
              }
              log.info('removed expired Web Push subscription', {
                deviceId: device.id,
                deviceName: device.name,
                status: response.status,
              })
              return
            }

            failed += 1
            const errText = `Push service returned HTTP ${response.status}.`
            try {
              db.prepare('UPDATE push_devices SET last_error = ? WHERE id = ?').run(errText, device.id)
            } catch {
              // Non-fatal metadata update.
            }
            listChanged = true
            log.warn('Web Push delivery failed for device', {
              deviceId: device.id,
              deviceName: device.name,
              endpointOrigin: redactPushEndpoint(device.endpoint),
              status: response.status,
            })
          } catch (error) {
            failed += 1
            const safeErr = sanitizePushErrorMessage(error, device.endpoint)
            try {
              db.prepare('UPDATE push_devices SET last_error = ? WHERE id = ?').run(safeErr, device.id)
            } catch {
              // Non-fatal metadata update.
            }
            listChanged = true
            log.warn('Web Push delivery threw for device', {
              deviceId: device.id,
              deviceName: device.name,
              endpointOrigin: redactPushEndpoint(device.endpoint),
              error: safeErr,
            })
          }
        }),
      )

      if (listChanged) {
        emitDevicesChanged(true)
      }

      return {
        attempted: activeRows.length,
        delivered,
        failed,
        removed,
      }
    } catch (error) {
      log.warn('Web Push dispatch encountered unexpected error', { error: sanitizePushErrorMessage(error) })
      return { attempted: 0, delivered: 0, failed: 1, removed: 0 }
    }
  }

  const getVapidSubject = (): string => subject

  const applySettings = (nextSettings: Pick<RemoteWebSettings, 'vapidSubject'>): void => {
    settingsSubject = normalizeOptionalSettingSubject(nextSettings.vapidSubject)
    subject = resolveEffectiveSubject()
  }

  return {
    getVapidSubject,
    applySettings,
    getVapidPublicKey,
    isConfigured,
    rotateVapidKeys,
    countActiveDevices,
    listDevices,
    getDeviceForSession,
    touchSessionDevice,
    enrollDevice,
    renameSessionDevice,
    renameDeviceById,
    removeDevicesForSession,
    removeDeviceById,
    removeAllDevices,
    dispatchNotification: (input) => dispatchPayload(buildNotificationPushPayload(input)),
    dispatchTeamCardReminder: (input) => dispatchPayload(buildTeamCardReminderPushPayload(input)),
  }
}
