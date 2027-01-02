import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_AGENT_STREAM_KIND } from '../src/shared/cliAgents'
import {
  MAX_NOTIFICATIONS,
  NOTIFICATION_BODY_MAX_CHARS,
  NOTIFICATION_CONTEXT_MAX_CHARS,
  NOTIFICATION_TITLE_MAX_CHARS,
  isValidNotificationId,
  type AppNotification,
  type NotificationsChangedEvent,
} from '../src/shared/notifications'
import {
  REMOTE_WEB_CSRF_HEADER,
  sanitizeNotificationForRemoteWeb,
  sanitizeNotificationsChangedForRemoteWeb,
} from '../src/shared/remoteWeb'
import {
  createAppNotificationsService,
  createDatabaseAlertNotificationHandler,
} from '../src/main/appNotifications'
import { createBotNotificationService } from '../src/main/botNotifications'
import { migrateDatabase } from '../src/main/db/migrator'
import {
  OPENGIT_MIGRATIONS,
  OPENGIT_SCHEMA_VERSION,
  createSharedOpengitDb,
  openOpengitDb,
} from '../src/main/db/opengitDb'
import { configureSqliteConnection, openSqliteConnection } from '../src/main/db/sqlite'
import { createEventBus } from '../src/main/events'
import { createRemoteWebServer } from '../src/main/remoteWebServer'
import {
  buildNotificationPushPayload,
  buildTeamCardReminderPushPayload,
} from '../src/main/webPush'
import {
  SW_SHELL_CACHE_KEY,
  cacheKeyForRequest,
  classifyFetchRequest,
} from '../src/remote-web/src/swPolicy'
import {
  SW_OPEN_BOT_CHAT_MESSAGE,
  SW_OPEN_NOTIFICATION_MESSAGE,
  handleNotificationClick,
  handlePushNotification,
  isFocusedOnTargetChat,
  normalizeNotificationTargetUrl,
  parsePushEventPayload,
  type SwPushScopeLike,
  type SwWindowClientLike,
} from '../src/remote-web/src/swPush'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined)
  }
})

async function makeTempDir(prefix = 'opengit-app-notifs-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe('opengit.sqlite v15 app_notifications migration, retention, degraded fallback & dedupe', () => {
  it('migrates v14 opengit.sqlite forward-only to v15 preserving prior tables and creating app_notifications + indexes', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const raw = openSqliteConnection(dbPath)
    configureSqliteConnection(raw)
    migrateDatabase(raw, {
      name: 'opengit',
      filePath: dbPath,
      migrations: OPENGIT_MIGRATIONS.filter((m) => m.version <= 14),
      maxKnownVersion: 14,
    })
    raw
      .prepare('INSERT INTO event_streams (stream_id, kind, created_at) VALUES (?, ?, ?)')
      .run('legacy-v14-stream', CLI_AGENT_STREAM_KIND, 1_700_000_000_000)
    raw.close()

    const upgraded = openOpengitDb(dbPath)
    cleanups.push(() => upgraded.close())
    expect(OPENGIT_SCHEMA_VERSION).toBe(15)
    expect(upgraded.getSchemaVersion()).toBe(15)
    expect(
      upgraded.rawDb
        .prepare('SELECT stream_id FROM event_streams WHERE stream_id = ?')
        .get('legacy-v14-stream')?.stream_id,
    ).toBe('legacy-v14-stream')

    const indexes = upgraded.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'app_notifications' ORDER BY name ASC")
      .all()
      .map((r) => String(r.name))
    expect(indexes).toContain('idx_app_notifications_created')
    expect(indexes).toContain('idx_app_notifications_read_created')

    // CHECK constraint rejects unsupported kind and invalid read flags.
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO app_notifications (id, kind, category, title, body, context, source_json, created_at, read)
           VALUES ('bad-1', 'unknown-kind', 'user-initiated', 'T', 'B', NULL, '{}', 100, 0)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i)
    expect(() =>
      upgraded.rawDb
        .prepare(
          `INSERT INTO app_notifications (id, kind, category, title, body, context, source_json, created_at, read)
           VALUES ('bad-2', 'database', 'system-warning-error', 'T', 'B', NULL, '{}', 100, 2)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/i)
  })

  it('persists all 6 notification kinds across restart, prunes deterministically to newest 200, bounds/sanitizes fields, and deduplicates by canonical ID', async () => {
    const dir = await makeTempDir()
    const dbPath = path.join(dir, 'opengit.sqlite')
    const shared1 = createSharedOpengitDb({ filePath: () => dbPath })
    shared1.open()
    const changes: NotificationsChangedEvent[] = []
    const svc1 = createAppNotificationsService({
      sharedDb: shared1,
      onChanged: (ev) => changes.push(ev),
    })

    expect(MAX_NOTIFICATIONS).toBe(200)
    expect(svc1.isDegraded()).toBe(false)

    // Persist all 6 kinds with canonical IDs and extra secret fields stripped.
    const samples = [
      svc1.record({
        id: 'notif_abc1234567890',
        kind: 'bot-notification',
        category: 'bot-notification',
        title: 'T'.repeat(NOTIFICATION_TITLE_MAX_CHARS + 40),
        body: 'B'.repeat(NOTIFICATION_BODY_MAX_CHARS + 100),
        context: 'C'.repeat(NOTIFICATION_CONTEXT_MAX_CHARS + 40),
        source: {
          kind: 'bot',
          botId: 'bot-1',
          notificationId: 'notif_abc1234567890',
          // Extra keys must be stripped.
          ...({ apiKey: 'secret-token' } as Record<string, unknown>),
        } as AppNotification['source'],
        createdAt: 10_001,
      }),
      svc1.record({
        id: 'bot-msg-1',
        kind: 'bot-message',
        category: 'user-initiated',
        title: 'Bot replied',
        body: 'Done!',
        context: 'Bot',
        source: { kind: 'bot', botId: 'bot-1', messageId: '42' },
        createdAt: 10_002,
      }),
      svc1.record({
        id: 'card-rem:crd-1:1700000000000:15',
        kind: 'team-card-reminder',
        category: 'team-card-reminder',
        title: 'Ship release',
        body: 'Reminder (15 min before)',
        context: 'Team · Board › Todo',
        source: { kind: 'team-card', teamId: 'team-1', boardId: 'brd-1', cardId: 'crd-1' },
        createdAt: 10_003,
      }),
      svc1.record({
        id: 'agent-term-1',
        kind: 'agent-complete',
        category: 'user-initiated',
        title: 'Claude Code completed',
        body: 'Finished',
        context: 'demo',
        source: {
          kind: 'agent-terminal',
          repoPath: '/Users/alice/src/demo',
          terminalId: 'term-1',
          cwd: '/Users/alice/src/demo',
          agentName: 'Claude Code',
        },
        createdAt: 10_004,
      }),
      svc1.record({
        id: 'agent-chat-1',
        kind: 'agent-chat-complete',
        category: 'user-initiated',
        title: 'Agent chat completed',
        body: 'Answer ready',
        context: 'demo',
        source: { kind: 'agent-chat', repoPath: '/Users/alice/src/demo', sessionId: 'sess-1' },
        createdAt: 10_005,
      }),
      svc1.record({
        id: 'db-alert-1',
        kind: 'database',
        category: 'system-warning-error',
        title: 'Bots database degraded',
        body: 'Quarantined at /Users/alice/.opengit/bots.sqlite.corrupt',
        context: 'Database · bots',
        source: { kind: 'database', database: 'bots' },
        createdAt: 10_006,
      }),
    ]
    expect(samples.every((s) => s.created)).toBe(true)
    expect(samples[0]!.notification.title.length).toBeLessThanOrEqual(NOTIFICATION_TITLE_MAX_CHARS)
    expect(samples[0]!.notification.body.length).toBeLessThanOrEqual(NOTIFICATION_BODY_MAX_CHARS)
    expect(samples[0]!.notification.context!.length).toBeLessThanOrEqual(NOTIFICATION_CONTEXT_MAX_CHARS)
    expect('apiKey' in (samples[0]!.notification.source as Record<string, unknown>)).toBe(false)

    // Duplicate record with same canonical ID does NOT create duplicate row or duplicate broadcast,
    // while enriching newly available messageId on bot source.
    const countBefore = changes.length
    const enriched = svc1.record({
      id: 'notif_abc1234567890',
      kind: 'bot-notification',
      category: 'bot-notification',
      title: 'Ignored duplicate title',
      body: 'Ignored duplicate body',
      source: { kind: 'bot', botId: 'bot-1', messageId: '99', notificationId: 'notif_abc1234567890' },
      createdAt: 10_001,
    })
    expect(enriched.created).toBe(false)
    expect(enriched.updated).toBe(true)
    expect(enriched.notification.source).toEqual({
      kind: 'bot',
      botId: 'bot-1',
      messageId: '99',
      notificationId: 'notif_abc1234567890',
    })
    expect(changes.length).toBe(countBefore + 1)

    // Exact duplicate after enrichment emits zero broadcasts.
    const noop = svc1.record({
      id: 'notif_abc1234567890',
      kind: 'bot-notification',
      category: 'bot-notification',
      title: 'Ignored duplicate title',
      body: 'Ignored duplicate body',
      source: { kind: 'bot', botId: 'bot-1', messageId: '99', notificationId: 'notif_abc1234567890' },
      createdAt: 10_001,
    })
    expect(noop.created).toBe(false)
    expect(noop.updated).toBe(false)
    expect(changes.length).toBe(countBefore + 1)

    // Mark one read and reopen DB (simulated restart).
    expect(svc1.markRead('card-rem:crd-1:1700000000000:15')).toBe(true)
    expect(svc1.markRead('card-rem:crd-1:1700000000000:15')).toBe(false)
    shared1.close()

    const shared2 = createSharedOpengitDb({ filePath: () => dbPath })
    cleanups.push(() => shared2.close())
    shared2.open()
    const svc2 = createAppNotificationsService({ sharedDb: shared2 })

    const afterRestart = svc2.list()
    expect(afterRestart).toHaveLength(6)
    expect(afterRestart.map((n) => n.id)).toEqual([
      'db-alert-1',
      'agent-chat-1',
      'agent-term-1',
      'card-rem:crd-1:1700000000000:15',
      'bot-msg-1',
      'notif_abc1234567890',
    ])
    expect(svc2.get('card-rem:crd-1:1700000000000:15')?.read).toBe(true)
    expect(svc2.get('notif_abc1234567890')?.source).toEqual({
      kind: 'bot',
      botId: 'bot-1',
      messageId: '99',
      notificationId: 'notif_abc1234567890',
    })

    // Deterministic newest-200 retention pruning: insert 210 items with monotonic createdAt (and tie-break on id DESC).
    for (let i = 1; i <= 210; i++) {
      svc2.record({
        id: `prune-${String(i).padStart(3, '0')}`,
        kind: 'bot-message',
        title: `Msg ${i}`,
        body: `Body ${i}`,
        source: { kind: 'bot', botId: 'bot-1' },
        createdAt: 20_000 + i,
      })
    }
    const pruned = svc2.list()
    expect(pruned).toHaveLength(200)
    expect(pruned[0]!.id).toBe('prune-210')
    expect(pruned.at(-1)!.id).toBe('prune-011')
    expect(svc2.get('prune-010')).toBeNull()
    expect(svc2.get('db-alert-1')).toBeNull()
  })

  it('degrades gracefully to in-memory storage when opengit.sqlite is unavailable without throwing', () => {
    const svc = createAppNotificationsService({
      sharedDb: {
        open: () => null,
        get: () => null,
        getRawDb: () => null,
        getDegraded: () => ({
          status: 'degraded',
          reason: 'open-failed',
          message: 'Corrupt',
          alert: {
            id: 'degraded-test-1',
            database: 'opengit',
            severity: 'error',
            kind: 'degraded',
            title: 'Database degraded',
            body: 'Corrupt',
            at: Date.now(),
          },
        }),
        isClosed: () => false,
        close: () => undefined,
      },
      maxNotifications: 5,
    })

    expect(svc.isDegraded()).toBe(true)
    for (let i = 1; i <= 7; i++) {
      const res = svc.record({
        id: `mem-${i}`,
        kind: 'database',
        title: `Alert ${i}`,
        body: 'In-memory fallback works',
        source: { kind: 'database', database: 'opengit' },
        createdAt: 1000 + i,
      })
      expect(res.created).toBe(true)
    }
    expect(svc.list().map((n) => n.id)).toEqual(['mem-7', 'mem-6', 'mem-5', 'mem-4', 'mem-3'])
    expect(svc.markRead('mem-7')).toBe(true)
    expect(svc.get('mem-7')?.read).toBe(true)
    expect(svc.remove('mem-6')).toBe(true)
    expect(svc.markAllRead()).toBe(3)
    expect(svc.clear()).toBe(4)
    expect(svc.list()).toEqual([])
  })
})

describe('botNotifications canonical ID preservation & persistence under OS suppression', () => {
  it('preserves canonical notificationId and source messageId/notificationId, persisting even when OS notifications are suppressed', async () => {
    const persisted: AppNotification[] = []
    const bellItems: AppNotification[] = []
    const osShown: unknown[] = []

    const svc = createBotNotificationService({
      getBotsPresence: () => ({
        open: true,
        focused: true,
        activeBotId: 'bot-1',
        subView: 'chat',
        skillLibraryOpen: false,
      }),
      resolveBotName: () => 'Release Bot',
      isSystemNotificationsEnabled: async () => false,
      showSystemNotification: async (input) => {
        osShown.push(input)
      },
      deliverToPrimaryBell: (notif) => {
        bellItems.push(notif)
        return true
      },
      persistNotification: (notif) => {
        persisted.push(notif)
      },
      randomId: () => 'should-not-be-used-for-canonical',
    })

    // notify_user preserves canonical event.notificationId, full body, and source.messageId/notificationId
    // even while bot is actively visible AND systemNotifications is off.
    svc.handleBotEvent('bot-1', {
      type: 'notification',
      notificationId: 'notif_deadbeef12345678',
      botId: 'bot-1',
      botName: 'Release Bot',
      title: 'Deploy complete',
      message: 'Line 1\nLine 2 full body preserved',
      messageId: '777',
      at: 50_000,
    })

    // team-card-reminder preserves canonical colon-delimited card-rem:... ID.
    svc.handleTeamCardReminder({
      notificationId: 'card-rem:crd-42:1700000000000:10',
      teamId: 'team-1',
      teamName: 'Core Team',
      boardId: 'brd-1',
      boardName: 'Sprint',
      columnId: 'col-1',
      columnName: 'Doing',
      cardId: 'crd-42',
      cardTitle: 'Cut release',
      occurrenceDueAt: 1_700_000_000_000,
      dueFormatted: '2027-01-02 10:00 UTC',
      timezone: 'UTC',
      offsetMinutes: 10,
      fireAt: 49_000,
      firedAt: 50_001,
      missed: false,
      recurrence: null,
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(osShown).toHaveLength(0)
    expect(persisted).toHaveLength(2)
    expect(persisted[0]).toMatchObject({
      id: 'notif_deadbeef12345678',
      kind: 'bot-notification',
      body: 'Line 1\nLine 2 full body preserved',
      source: {
        kind: 'bot',
        botId: 'bot-1',
        messageId: '777',
        notificationId: 'notif_deadbeef12345678',
      },
    })
    expect(persisted[1]).toMatchObject({
      id: 'card-rem:crd-42:1700000000000:10',
      kind: 'team-card-reminder',
      source: {
        kind: 'team-card',
        teamId: 'team-1',
        boardId: 'brd-1',
        cardId: 'crd-42',
      },
    })
  })
})

describe('Remote Web notifications REST, CSRF, SSE, local-path stripping & SW deep-link routing', () => {
  it('strips local paths from Remote Web notification DTOs and SSE events and serves CSRF-protected REST endpoints', async () => {
    const dir = await makeTempDir('opengit-rw-notifs-')
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath })
    cleanups.push(() => sharedDb.close())
    sharedDb.open()

    const bus = createEventBus({ sharedDb })
    cleanups.push(() => bus.dispose())
    const notifService = createAppNotificationsService({ sharedDb, eventBus: bus })

    notifService.record({
      id: 'agent-local-1',
      kind: 'agent-complete',
      title: 'Finished in /Users/alice/secret/repo',
      body: 'Check /Users/alice/secret/repo/out.log and C:\\Users\\alice\\work\\file.ts',
      context: '/Users/alice/secret/repo',
      source: {
        kind: 'agent-terminal',
        repoPath: '/Users/alice/secret/repo',
        terminalId: 'term-9',
        cwd: '/Users/alice/secret/repo/worktree',
        agentName: 'Claude Code',
      },
      createdAt: 100,
    })
    notifService.record({
      id: 'card-rem:crd-9:1700000000000:30',
      kind: 'team-card-reminder',
      title: 'Review PR',
      body: 'Due soon',
      context: 'Team · Board › Ready',
      source: { kind: 'team-card', teamId: 'team-9', boardId: 'brd-9', cardId: 'crd-9' },
      createdAt: 200,
    })

    // Pure DTO sanitizer verification
    const dto = sanitizeNotificationForRemoteWeb(notifService.get('agent-local-1')!)
    expect(JSON.stringify(dto)).not.toContain('/Users/alice')
    expect(JSON.stringify(dto)).not.toContain('C:\\\\Users\\\\alice')
    expect(dto.source).toEqual({ kind: 'agent-terminal', terminalId: 'term-9', agentName: 'Claude Code' })
    const sseDto = sanitizeNotificationsChangedForRemoteWeb({
      action: 'upsert',
      notification: notifService.get('agent-local-1')!,
    })
    expect(JSON.stringify(sseDto)).not.toContain('/Users/alice')

    // Real loopback HTTP server with CSRF + auth
    const server = createRemoteWebServer({
      dataDir: () => dir,
      bots: {
        list: async () => ({
          bots: [],
          groups: [],
          builtinGroupCollapsed: { pinned: false, ungrouped: false },
          models: [],
          defaultModel: null,
          defaultReasoningEffort: 'off',
          cliHarnesses: [],
        }),
      } as never,
      eventBus: bus,
      notifications: notifService,
      allowEphemeralPort: true,
    })
    cleanups.push(() => server.shutdown())

    const { apiKey } = await server.api.generateApiKey()
    const status = await server.applySettings({ enabled: true, port: 0 })
    expect(status.running).toBe(true)
    const baseUrl = status.url!

    // Unauthenticated GET -> 401
    const unauth = await fetch(`${baseUrl}/api/notifications`)
    expect(unauth.status).toBe(401)

    // Login
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [REMOTE_WEB_CSRF_HEADER]: '1' },
      body: JSON.stringify({ apiKey }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!

    // GET /api/notifications returns sanitized DTOs with zero local paths
    const listRes = await fetch(`${baseUrl}/api/notifications`, { headers: { Cookie: cookie } })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as { notifications: Array<Record<string, unknown>>; unreadCount: number }
    expect(listJson.unreadCount).toBe(2)
    expect(listJson.notifications).toHaveLength(2)
    expect(JSON.stringify(listJson)).not.toContain('/Users/alice')
    expect(JSON.stringify(listJson)).not.toContain('repoPath')
    expect(JSON.stringify(listJson)).not.toContain('"cwd"')

    // Missing CSRF header on mutation -> 403
    const noCsrf = await fetch(`${baseUrl}/api/notifications/read-all`, {
      method: 'POST',
      headers: { Cookie: cookie },
    })
    expect(noCsrf.status).toBe(403)

    // Colon-safe card-rem ID markRead succeeds with CSRF header
    const cardIdEncoded = encodeURIComponent('card-rem:crd-9:1700000000000:30')
    const markRes = await fetch(`${baseUrl}/api/notifications/${cardIdEncoded}/read`, {
      method: 'POST',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(markRes.status).toBe(200)
    expect(await markRes.json()).toEqual({
      ok: true,
      id: 'card-rem:crd-9:1700000000000:30',
      changed: true,
    })
    expect(notifService.get('card-rem:crd-9:1700000000000:30')?.read).toBe(true)

    // Invalid dot-extension ID -> 400
    const badId = await fetch(`${baseUrl}/api/notifications/bad.js/read`, {
      method: 'POST',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(badId.status).toBe(400)

    // Mark all read, delete single, clear all
    const readAllRes = await fetch(`${baseUrl}/api/notifications/read-all`, {
      method: 'POST',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(await readAllRes.json()).toEqual({ ok: true, count: 1 })
    expect(notifService.get('agent-local-1')?.read).toBe(true)

    const delOneRes = await fetch(`${baseUrl}/api/notifications/${cardIdEncoded}`, {
      method: 'DELETE',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(await delOneRes.json()).toEqual({
      ok: true,
      id: 'card-rem:crd-9:1700000000000:30',
      removed: true,
    })

    const clearRes = await fetch(`${baseUrl}/api/notifications`, {
      method: 'DELETE',
      headers: { Cookie: cookie, [REMOTE_WEB_CSRF_HEADER]: '1' },
    })
    expect(await clearRes.json()).toEqual({ ok: true, count: 1 })
    expect(notifService.list()).toEqual([])
  })

  it('validates notification IDs, Web Push payloads, focused-chat suppression via botId, OPEN_NOTIFICATION + legacy fallback, and SW cache keys', async () => {
    const origin = 'https://bots.example.test'

    // Colon-safe ID validation
    expect(isValidNotificationId('notif_abcdef0123456789')).toBe(true)
    expect(isValidNotificationId('card-rem:crd-1:1700000000000:15')).toBe(true)
    expect(isValidNotificationId('bad.js')).toBe(false)
    expect(isValidNotificationId('../etc/passwd')).toBe(false)
    expect(isValidNotificationId('a/b')).toBe(false)
    expect(isValidNotificationId('')).toBe(false)

    // URL normalization: accepts /notifications/<colon-safe>, legacy /b/<botId>, rejects external/traversal/dot-extension
    expect(
      normalizeNotificationTargetUrl('/notifications/card-rem%3Acrd-1%3A1700%3A15', 'team-1', origin),
    ).toBe('/notifications/card-rem%3Acrd-1%3A1700%3A15')
    expect(normalizeNotificationTargetUrl('/notifications/notif_123', 'bot-1', origin)).toBe(
      '/notifications/notif_123',
    )
    expect(normalizeNotificationTargetUrl('/b/bot-legacy', 'bot-legacy', origin)).toBe('/b/bot-legacy')
    expect(normalizeNotificationTargetUrl('https://evil.example/steal', null, origin, 'notif_safe')).toBe(
      '/notifications/notif_safe',
    )
    expect(normalizeNotificationTargetUrl('javascript:alert(1)', null, origin)).toBe('/')
    expect(normalizeNotificationTargetUrl('/notifications/../../secret', null, origin)).toBe('/')
    expect(normalizeNotificationTargetUrl('/notifications/app.js', null, origin)).toBe('/')

    // swPolicy caches /notifications and /notifications/<colon-safe-id> strictly under /index.html
    expect(
      classifyFetchRequest({
        url: `${origin}/notifications`,
        method: 'GET',
        origin,
        mode: 'navigate',
      }),
    ).toBe('navigation-shell')
    expect(
      classifyFetchRequest({
        url: `${origin}/notifications/card-rem%3Acrd-1%3A1700%3A15`,
        method: 'GET',
        origin,
        mode: 'navigate',
      }),
    ).toBe('navigation-shell')
    expect(
      cacheKeyForRequest(`${origin}/notifications/card-rem%3Acrd-1%3A1700%3A15`, 'navigation-shell'),
    ).toBe(SW_SHELL_CACHE_KEY)

    // Push payloads emit /notifications/<id> while keeping botId/teamId/boardId/cardId
    const botPush = buildNotificationPushPayload({
      notificationId: 'notif_xyz99',
      botId: 'bot-1',
      botName: 'Ops Bot',
      title: 'Alert',
      message: 'Check logs',
      at: 1000,
    })
    expect(botPush.url).toBe('/notifications/notif_xyz99')
    expect(botPush.botId).toBe('bot-1')

    const cardPush = buildTeamCardReminderPushPayload({
      notificationId: 'card-rem:crd-5:1700:15',
      teamId: 'team-1',
      teamName: 'Core',
      boardId: 'brd-1',
      boardName: 'Board',
      columnId: 'col-1',
      columnName: 'Doing',
      cardId: 'crd-5',
      cardTitle: 'Ship',
      occurrenceDueAt: 1700,
      dueFormatted: 'Tomorrow',
      timezone: 'UTC',
      offsetMinutes: 15,
      fireAt: 1550,
      firedAt: 1600,
      missed: false,
      recurrence: null,
    })
    expect(cardPush.url).toBe('/notifications/card-rem%3Acrd-5%3A1700%3A15')
    expect(cardPush.botId).toBe('team-1')
    expect(cardPush.cardId).toBe('crd-5')

    // Focused-chat suppression STILL suppresses bot_notification via botId even when url is /notifications/<id>!
    const focusedClient: SwWindowClientLike = {
      url: `${origin}/b/bot-1`,
      focused: true,
      visibilityState: 'visible',
      focus: async () => undefined,
    }
    expect(isFocusedOnTargetChat([focusedClient], 'bot-1', origin)).toBe(true)
    const shown: Array<{ title: string; options?: Record<string, unknown> }> = []
    const scopeFocused: SwPushScopeLike = {
      location: { origin },
      registration: {
        async showNotification(title, options) {
          shown.push({ title, options })
        },
      },
      clients: {
        async matchAll() {
          return [focusedClient]
        },
        async openWindow() {
          return null
        },
      },
    }
    const suppressedRes = await handlePushNotification(scopeFocused, JSON.stringify(botPush))
    expect(suppressedRes.shown).toBe(false)
    expect(suppressedRes.suppressedReason).toBe('focused-same-chat')
    expect(shown).toHaveLength(0)

    // SW notificationclick posts SW_OPEN_NOTIFICATION_MESSAGE to open client for /notifications/<id>
    const posted: unknown[] = []
    const navigated: string[] = []
    const openClient: SwWindowClientLike = {
      url: `${origin}/`,
      focused: false,
      focus: async () => undefined,
      navigate: async (url) => {
        navigated.push(url)
      },
      postMessage: (msg) => posted.push(msg),
    }
    const clickScope: SwPushScopeLike = {
      location: { origin },
      registration: { async showNotification() {} },
      clients: {
        async matchAll() {
          return [openClient]
        },
        async openWindow() {
          return null
        },
      },
    }
    const parsedCard = parsePushEventPayload(JSON.stringify(cardPush), origin)
    const cardClick = await handleNotificationClick(clickScope, {
      data: {
        url: parsedCard.url,
        notificationId: parsedCard.notificationId,
        botId: parsedCard.botId,
        type: parsedCard.type,
        teamId: parsedCard.teamId,
        boardId: parsedCard.boardId,
        cardId: parsedCard.cardId,
      },
      close: vi.fn(),
    })
    expect(cardClick).toEqual({
      action: 'focused',
      targetUrl: `${origin}/notifications/card-rem%3Acrd-5%3A1700%3A15`,
    })
    expect(posted[0]).toEqual({
      type: SW_OPEN_NOTIFICATION_MESSAGE,
      notificationId: 'card-rem:crd-5:1700:15',
      url: '/notifications/card-rem%3Acrd-5%3A1700%3A15',
      botId: 'team-1',
      notificationType: 'team_card_reminder',
      teamId: 'team-1',
      boardId: 'brd-1',
      cardId: 'crd-5',
    })

    // Cold start with zero open clients calls clients.openWindow with /notifications/<id>
    const openedUrls: string[] = []
    const coldScope: SwPushScopeLike = {
      location: { origin },
      registration: { async showNotification() {} },
      clients: {
        async matchAll() {
          return []
        },
        async openWindow(url) {
          openedUrls.push(url)
          return null
        },
      },
    }
    const coldClick = await handleNotificationClick(coldScope, {
      data: { url: botPush.url, notificationId: botPush.notificationId, botId: botPush.botId },
      close: vi.fn(),
    })
    expect(coldClick).toEqual({ action: 'opened', targetUrl: `${origin}/notifications/notif_xyz99` })
    expect(openedUrls).toEqual([`${origin}/notifications/notif_xyz99`])

    // Legacy /b/<botId> payload without notificationId retains SW_OPEN_BOT_CHAT_MESSAGE fallback!
    posted.length = 0
    const legacyClick = await handleNotificationClick(clickScope, {
      data: { url: '/b/bot-legacy', botId: 'bot-legacy' },
      close: vi.fn(),
    })
    expect(legacyClick).toEqual({ action: 'focused', targetUrl: `${origin}/b/bot-legacy` })
    expect(posted[0]).toEqual({
      type: SW_OPEN_BOT_CHAT_MESSAGE,
      botId: 'bot-legacy',
      url: '/b/bot-legacy',
    })
  })
})

describe('BF-1 & BF-2 regression tests: database alert OS dispatch and authoritative pending flush', () => {
  it('emits OS notifications for newly created database alerts when systemNotifications is enabled, skips duplicates/replays and systemNotifications=false, and works in degraded DB mode', async () => {
    const dir = await makeTempDir('opengit-db-alert-os-')
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath })
    cleanups.push(() => sharedDb.close())
    sharedDb.open()

    const notifSvc = createAppNotificationsService({ sharedDb })
    let systemEnabled = true
    const osShown: Array<{ id: string; title: string; body: string; source?: unknown }> = []

    const handleDbAlert = createDatabaseAlertNotificationHandler({
      recordNotification: (input) => notifSvc.record(input),
      isSystemNotificationsEnabled: async () => systemEnabled,
      showSystemNotification: async (input) => {
        osShown.push(input)
      },
    })

    // 1. Newly created database alert persists AND emits OS notification when enabled.
    handleDbAlert({
      id: 'db-corrupt-bots-1',
      database: 'bots',
      severity: 'error',
      kind: 'degraded',
      title: 'bots database unavailable',
      body: 'Corrupt database quarantined',
      at: 1_700_000_000_000,
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(notifSvc.get('db-corrupt-bots-1')).toMatchObject({
      id: 'db-corrupt-bots-1',
      kind: 'database',
      category: 'system-warning-error',
      title: 'bots database unavailable',
      source: { kind: 'database', database: 'bots' },
    })
    expect(osShown).toHaveLength(1)
    expect(osShown[0]).toMatchObject({
      id: 'db-corrupt-bots-1',
      title: 'bots database unavailable',
      source: { kind: 'database', database: 'bots' },
    })
    expect(osShown[0]!.body).toContain('Database · bots')

    // 2. Replaying the same alert ID (e.g. startup listDatabaseAlerts replay or restart) never emits a duplicate OS notification.
    handleDbAlert({
      id: 'db-corrupt-bots-1',
      database: 'bots',
      severity: 'error',
      kind: 'degraded',
      title: 'bots database unavailable',
      body: 'Corrupt database quarantined',
      at: 1_700_000_000_000,
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(osShown).toHaveLength(1)

    // 3. When systemNotifications is false, database alert still persists durably but emits no OS notification.
    systemEnabled = false
    handleDbAlert({
      id: 'db-newer-bots-2',
      database: 'bots',
      severity: 'warning',
      kind: 'newer-version',
      title: 'bots database requires a newer version',
      body: 'Upgrade opengit',
      at: 1_700_000_001_000,
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(notifSvc.get('db-newer-bots-2')).not.toBeNull()
    expect(osShown).toHaveLength(1)

    // 4. Degraded opengit.sqlite fallback still records in memory and emits OS notification when enabled.
    const degradedSvc = createAppNotificationsService({
      sharedDb: {
        open: () => null,
        get: () => null,
        getRawDb: () => null,
        getDegraded: () => ({
          status: 'degraded',
          reason: 'open-failed',
          message: 'Corrupt opengit.sqlite',
          alert: {
            id: 'db-degraded-opengit-1',
            database: 'opengit',
            severity: 'error',
            kind: 'degraded',
            title: 'opengit database unavailable',
            body: 'Running in degraded mode',
            at: 1_700_000_002_000,
          },
        }),
        isClosed: () => false,
        close: () => undefined,
      },
    })
    systemEnabled = true
    const handleDegradedAlert = createDatabaseAlertNotificationHandler({
      recordNotification: (input) => degradedSvc.record(input),
      isSystemNotificationsEnabled: async () => systemEnabled,
      showSystemNotification: async (input) => {
        osShown.push(input)
      },
    })
    handleDegradedAlert({
      id: 'db-degraded-opengit-1',
      database: 'opengit',
      severity: 'error',
      kind: 'degraded',
      title: 'opengit database unavailable',
      body: 'Running in degraded mode',
      at: 1_700_000_002_000,
    })
    await new Promise((r) => setTimeout(r, 15))
    expect(degradedSvc.get('db-degraded-opengit-1')).not.toBeNull()
    expect(osShown).toHaveLength(2)
    expect(osShown[1]!.id).toBe('db-degraded-opengit-1')
  })

  it('flushPendingToPrimary reconciles against authoritative durable storage: preserves read=true and skips deleted/cleared items', async () => {
    const dir = await makeTempDir('opengit-pending-flush-')
    const dbPath = path.join(dir, 'opengit.sqlite')
    const sharedDb = createSharedOpengitDb({ filePath: () => dbPath })
    cleanups.push(() => sharedDb.close())
    sharedDb.open()

    const notifSvc = createAppNotificationsService({ sharedDb })
    let primaryReady = false
    const deliveredToPrimary: AppNotification[] = []

    const botNotifSvc = createBotNotificationService({
      getBotsPresence: () => ({
        open: false,
        focused: false,
        activeBotId: null,
        subView: null,
        skillLibraryOpen: false,
      }),
      resolveBotName: () => 'Ops Bot',
      isSystemNotificationsEnabled: async () => false,
      showSystemNotification: async () => undefined,
      deliverToPrimaryBell: (notif) => {
        if (!primaryReady) return false
        deliveredToPrimary.push(notif)
        return true
      },
      persistNotification: (notif) => {
        notifSvc.record(notif)
      },
      getPersistedNotification: (id) => notifSvc.get(id),
    })

    // Emit 3 notifications while primary window is closed (all queued in pendingForPrimary).
    botNotifSvc.handleBotEvent('bot-1', {
      type: 'notification',
      notificationId: 'notif_marked_read_remote',
      botId: 'bot-1',
      botName: 'Ops Bot',
      title: 'Read on phone',
      message: 'Marked read via Remote Web',
      at: 10_000,
    })
    botNotifSvc.handleBotEvent('bot-1', {
      type: 'notification',
      notificationId: 'notif_deleted_remote',
      botId: 'bot-1',
      botName: 'Ops Bot',
      title: 'Deleted on phone',
      message: 'Removed via Remote Web',
      at: 10_001,
    })
    botNotifSvc.handleBotEvent('bot-1', {
      type: 'notification',
      notificationId: 'notif_still_unread',
      botId: 'bot-1',
      botName: 'Ops Bot',
      title: 'Still unread',
      message: 'Remains unread',
      at: 10_002,
    })

    // User marks first read and deletes second via Remote Web before reopening Desktop primary.
    expect(notifSvc.markRead('notif_marked_read_remote')).toBe(true)
    expect(notifSvc.remove('notif_deleted_remote')).toBe(true)

    // Primary window becomes ready and flushes pending items.
    primaryReady = true
    botNotifSvc.flushPendingToPrimary()

    // Deleted notification is NOT resurrected; read notification carries authoritative read=true!
    expect(deliveredToPrimary.map((n) => ({ id: n.id, read: n.read }))).toEqual([
      { id: 'notif_marked_read_remote', read: true },
      { id: 'notif_still_unread', read: false },
    ])
  })
})
