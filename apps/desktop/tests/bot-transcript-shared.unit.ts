import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentModelInfo } from '@shared/agentChat'
import {
  botAttachmentThumbnailUrl,
  defaultBotBuiltinGroupCollapseState,
  defaultBotSettings,
  type BotAttachmentRecord,
  type BotDetail,
  type BotMessagePin,
  type BotSummary,
  type BotTranscriptPageResult,
} from '@shared/bots'

const botsApiMock = {
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  setAvatarImage: vi.fn(),
  removeAvatarImage: vi.fn(),
  setPinned: vi.fn(),
  createGroup: vi.fn(),
  renameGroup: vi.fn(),
  deleteGroup: vi.fn(),
  reorderGroups: vi.fn(),
  setGroupCollapsed: vi.fn(),
  setBotGroup: vi.fn(),
  delete: vi.fn(),
  open: vi.fn<(botId: string) => Promise<BotDetail>>(),
  listMessagesPage: vi.fn<(botId: string, opts?: { beforeMessageId?: number; limit?: number }) => Promise<BotTranscriptPageResult>>(),
  getMessagesAround: vi.fn(),
  getToolOutput: vi.fn(),
  prompt: vi.fn(),
  steerQueued: vi.fn(),
  removeQueued: vi.fn(),
  abort: vi.fn(),
  compact: vi.fn(),
  newConversation: vi.fn(),
  setModel: vi.fn(),
  setReasoningEffort: vi.fn(),
  answer: vi.fn(),
  markRead: vi.fn<() => Promise<void>>(),
  listAttachments: vi.fn(),
  getAttachment: vi.fn(),
  getAttachmentMediaUrl: vi.fn(),
  deleteAttachment: vi.fn(),
  listKnowledge: vi.fn(),
  saveSkill: vi.fn(),
  deleteKnowledge: vi.fn(),
  listRules: vi.fn(),
  deleteRule: vi.fn(),
  listPinnedMessages: vi.fn(),
  setMessagePinned: vi.fn(),
  searchMessages: vi.fn(),
  getTeam: vi.fn(),
}

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: botsApiMock,
    app: {
      openPath: vi.fn().mockResolvedValue(undefined),
      showItemInFolder: vi.fn().mockResolvedValue(undefined),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

const toastMock = vi.fn()
vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
}))

const { useBots } = await import('@renderer/state/botStore')
const {
  BotTranscriptItem,
  BotBubbleItem,
  buildBotOriginDirectory,
  deriveBotTranscriptAttachments,
  deriveBotTranscriptPinMap,
  parseNumericMessageId,
} = await import('@renderer/components/bots/BotTranscriptItem')

const MODEL: AgentModelInfo = {
  provider: 'standin',
  providerName: 'Stand-in',
  id: 'stand-in',
  name: 'Stand-in',
  images: true,
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: 'bot-root-1',
    name: 'Root Bot',
    parentBotId: null,
    groupId: null,
    about: 'Root assistant.',
    createdAt: 1000,
    updatedAt: 1000,
    model: null,
    resolvedModel: MODEL,
    reasoningEffort: null,
    settings: defaultBotSettings(),
    mcpServers: [],
    homeDir: '/tmp/profile/bots/bot-root-1',
    piSessionFile: null,
    greeted: false,
    lastMessage: null,
    lastMessageAt: null,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    ...overrides,
  }
}

function makeAttachment(overrides: Partial<BotAttachmentRecord> = {}): BotAttachmentRecord {
  return {
    id: 'att-1',
    botId: 'bot-sub-1',
    messageId: 10,
    storedName: '0001-aa-diagram.png',
    storedPath: '/tmp/profile/bots/bot-sub-1/attachments/0001-aa-diagram.png',
    originalPath: '/tmp/diagram.png',
    originalName: 'diagram.png',
    mimeType: 'image/png',
    sizeBytes: 2048,
    kind: 'image',
    extractionStatus: 'done',
    extractionError: null,
    extractedText: '',
    imageDescription: 'Architecture diagram',
    thumbnailPath: '/tmp/profile/bots/bot-sub-1/thumbnails/att-1.webp',
    createdAt: 2000,
    ...overrides,
  }
}

describe('Shared BotTranscriptItem & readOnly mode (Issue #179)', () => {
  const baseProps = {
    showThinking: true,
    botId: 'bot-sub-1',
    botName: 'Analyst',
    botHomeDir: '/tmp/bots/bot-sub-1',
    onPreviewImage: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenFilePath: vi.fn(),
    onInspectAttachment: vi.fn(),
    onLoadToolOutput: vi.fn().mockResolvedValue(null),
  }

  const samplePin: BotMessagePin = {
    messageId: 12,
    botId: 'bot-sub-1',
    role: 'assistant',
    kind: 'text',
    at: 1000,
    pinnedAt: 2000,
    pinnedBy: { kind: 'user' },
    excerpt: 'Pinned reply',
  }

  it('exports BotBubbleItem as the exact same memo component as BotTranscriptItem', () => {
    expect(BotBubbleItem).toBe(BotTranscriptItem)
  })

  it('suppresses pin, quote, and approval action buttons in readOnly mode while retaining read-only indicators, Markdown, copy, attachments, and tool cards', () => {
    const onTogglePin = vi.fn()
    const onQuote = vi.fn()
    const onAnswerApproval = vi.fn().mockResolvedValue(undefined)
    const liveIds = new Set(['att-img-1', 'att-doc-1'])
    const deletedIds = new Set(['att-del-1'])

    // 1. User message (pinned, with quote and attachments)
    const userHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        onTogglePin,
        onQuote,
        pin: { ...samplePin, messageId: 10, role: 'user' },
        liveAttachmentIds: liveIds,
        deletedAttachmentIds: deletedIds,
        item: {
          kind: 'user',
          id: '10',
          text: 'Check this artifact',
          at: 1000,
          quote: { messageId: '5', author: 'bot', excerpt: 'Earlier summary' },
          attachments: [
            {
              name: 'diagram.png',
              attachmentId: 'att-img-1',
              attachmentKind: 'image',
              thumbnailUrl: botAttachmentThumbnailUrl('bot-sub-1', 'att-img-1'),
            },
            {
              name: 'notes.pdf',
              attachmentId: 'att-doc-1',
              attachmentKind: 'document',
            },
            {
              name: 'gone.txt',
              attachmentId: 'att-del-1',
              attachmentKind: 'text',
            },
          ],
        },
      }),
    )
    expect(userHtml).toContain('data-testid="bot-message-user"')
    expect(userHtml).toContain('data-testid="bot-copy-btn"')
    expect(userHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(userHtml).toContain('og-bots__bubble--pinned')
    expect(userHtml).toContain('data-testid="chat-message-image-preview"')
    expect(userHtml).toContain('data-testid="chat-attachment-chip"')
    expect(userHtml).toContain('data-testid="chat-attachment-deleted"')
    expect(userHtml).toContain('data-quote-jumpable="false"')
    expect(userHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(userHtml).not.toContain('data-testid="bot-quote-btn"')

    // 2. Origin-bot message (pinned, with hop & sender avatar)
    const originBotHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        onTogglePin,
        onQuote,
        originBotName: 'John Keating',
        originBotAvatar: {
          id: 'bot-root-1',
          name: 'John Keating',
          avatarKind: 'emoji',
          avatarColor: 'green',
          avatarEmoji: '🎓',
          avatarImageVersion: null,
        },
        pin: { ...samplePin, messageId: 11, role: 'user' },
        item: {
          kind: 'user',
          id: '11',
          text: 'Please verify release checklist',
          origin: { kind: 'bot', botId: 'bot-root-1', botName: 'John Keating' },
          chain: { chainId: 'c-1', hops: 2, path: ['bot-root-1', 'bot-sub-1'] },
          at: 1100,
        },
      }),
    )
    expect(originBotHtml).toContain('data-testid="bot-message-user"')
    expect(originBotHtml).toContain('data-origin="bot"')
    expect(originBotHtml).toContain('data-testid="bot-origin-avatar"')
    expect(originBotHtml).toContain('from John Keating')
    expect(originBotHtml).toContain('hop 2')
    expect(originBotHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(originBotHtml).toContain('data-testid="bot-copy-btn"')
    expect(originBotHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(originBotHtml).not.toContain('data-testid="bot-quote-btn"')

    // 3. Assistant message with Markdown, thinking block, pin indicator, copy button
    const assistantHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        onTogglePin,
        onQuote,
        pin: samplePin,
        item: {
          kind: 'assistant',
          id: '12',
          text: 'Verified **all checks** with `pnpm test`.',
          thinking: 'Let me double-check every artifact.',
          streaming: false,
          at: 1200,
        },
      }),
    )
    expect(assistantHtml).toContain('data-testid="bot-message-assistant"')
    expect(assistantHtml).toContain('data-testid="bot-thinking"')
    expect(assistantHtml).toContain('Let me double-check every artifact.')
    expect(assistantHtml).toContain('<strong>all checks</strong>')
    expect(assistantHtml).toContain('pnpm test')
    expect(assistantHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(assistantHtml).toContain('data-testid="bot-copy-btn"')
    expect(assistantHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(assistantHtml).not.toContain('data-testid="bot-quote-btn"')

    // 4. Tool item with pending approval: shows read-only status badge, suppresses Allow / Always allow / Deny
    const pendingToolHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        onAnswerApproval,
        item: {
          kind: 'tool',
          id: 'tc-1',
          messageId: '13',
          name: 'bash',
          summary: 'ls -la',
          input: 'ls -la',
          output: '',
          status: 'running',
          approval: { requestId: 'req-1', allowAlways: true, answer: 'pending' },
        },
      }),
    )
    expect(pendingToolHtml).toContain('data-testid="bot-tool"')
    expect(pendingToolHtml).toContain('data-testid="bot-approval-status"')
    expect(pendingToolHtml).toContain('awaiting approval')
    expect(pendingToolHtml).not.toContain('data-testid="bot-approval"')
    expect(pendingToolHtml).not.toContain('data-testid="bot-allow"')
    expect(pendingToolHtml).not.toContain('data-testid="bot-allow-always"')
    expect(pendingToolHtml).not.toContain('data-testid="bot-deny"')

    // 5. Standalone approval item (pending): shows read-only status badge, suppresses buttons
    const pendingApprovalHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        onAnswerApproval,
        item: {
          kind: 'approval',
          requestId: 'req-2',
          tool: 'delete_issue',
          summary: 'Delete #42',
          allowAlways: false,
          answer: 'pending',
        },
      }),
    )
    expect(pendingApprovalHtml).toContain('data-testid="bot-tool"')
    expect(pendingApprovalHtml).toContain('data-testid="bot-approval-status"')
    expect(pendingApprovalHtml).toContain('awaiting approval')
    expect(pendingApprovalHtml).not.toContain('data-testid="bot-approval"')
    expect(pendingApprovalHtml).not.toContain('data-testid="bot-allow"')
    expect(pendingApprovalHtml).not.toContain('data-testid="bot-deny"')

    // 6. System-origin, routine-trigger, notice, and notification rows
    const systemHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '14',
          text: 'Team settled',
          origin: { kind: 'system', source: 'team-settle', label: 'Team' },
          at: 1400,
        },
      }),
    )
    expect(systemHtml).toContain('data-testid="bot-message-system"')
    expect(systemHtml).toContain('System · Team')
    expect(systemHtml).toContain('data-testid="bot-copy-btn"')

    const routineHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '15',
          text: 'Run nightly audit',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-1',
            routineName: 'Nightly Audit',
            triggerKind: 'manual',
          },
          at: 1500,
        },
      }),
    )
    expect(routineHtml).toContain('data-testid="bot-routine-trigger"')
    expect(routineHtml).toContain('Routine · Nightly Audit')
    expect(routineHtml).toContain('Manual')
    // Legacy routine origins lacking execution-time metadata omit the new rows cleanly.
    expect(routineHtml).not.toContain('data-testid="bot-routine-trigger-current-time"')
    expect(routineHtml).not.toContain('data-testid="bot-routine-trigger-cron"')
    expect(routineHtml).not.toContain('data-testid="bot-routine-trigger-next-run"')
    expect(routineHtml).not.toContain('style=')

    // New cron routine trigger renders Current time, Cron, and provisional Next scheduled run in routine timezone.
    const cronRoutineHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '15b',
          text: 'Routine: Daily Brief (id: rt-cron)\nRun: run-cron (attempt 1 of 3)',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-cron',
            routineName: 'Daily Brief',
            runId: 'run-cron',
            attempt: 1,
            maxAttempts: 3,
            scheduleLabel: 'Every day at 09:00 (Europe/London)',
            scheduledFor: Date.UTC(2026, 11, 26, 9, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 9, 0, 15),
            nextScheduledFor: Date.UTC(2026, 11, 27, 9, 0, 0),
            cronExpression: '0 9 * * *',
            timezone: 'Europe/London',
            triggerKind: 'scheduled',
          },
          at: Date.UTC(2026, 11, 26, 9, 0, 15),
        },
      }),
    )
    expect(cronRoutineHtml).toContain('data-testid="bot-routine-trigger-current-time"')
    expect(cronRoutineHtml).toContain('26 Dec 2026, 09:00:15 (Europe/London)')
    expect(cronRoutineHtml).toContain('data-testid="bot-routine-trigger-cron"')
    expect(cronRoutineHtml).toContain('0 9 * * *')
    expect(cronRoutineHtml).toContain('data-testid="bot-routine-trigger-next-run"')
    expect(cronRoutineHtml).toContain('27 Dec 2026, 09:00 (Europe/London) (provisional)')
    expect(cronRoutineHtml).not.toContain('style=')

    // One-off routine trigger with nextScheduledFor: null renders None (one-off) and omits Cron.
    const onceRoutineHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '15c',
          text: 'Routine: One-off Ping (id: rt-once)\nRun: run-once (attempt 1 of 3)',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-once',
            routineName: 'One-off Ping',
            runId: 'run-once',
            attempt: 1,
            maxAttempts: 3,
            scheduleLabel: 'Once on 26 Dec 2026, 14:00 (UTC)',
            scheduledFor: Date.UTC(2026, 11, 26, 14, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 14, 0, 0),
            nextScheduledFor: null,
            timezone: 'UTC',
            triggerKind: 'scheduled',
          },
          at: Date.UTC(2026, 11, 26, 14, 0, 0),
        },
      }),
    )
    expect(onceRoutineHtml).toContain('data-testid="bot-routine-trigger-current-time"')
    expect(onceRoutineHtml).not.toContain('data-testid="bot-routine-trigger-cron"')
    expect(onceRoutineHtml).toContain('data-testid="bot-routine-trigger-next-run"')
    expect(onceRoutineHtml).toContain('None (one-off)')
    expect(onceRoutineHtml).not.toContain('style=')

    // Paused cron manual trigger renders None (paused) alongside Cron.
    const pausedCronHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '15d',
          text: 'Routine: Paused Sync (id: rt-paused)\nRun: run-paused (attempt 1 of 1)\nNext scheduled run: none (paused)',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-paused',
            routineName: 'Paused Sync',
            runId: 'run-paused',
            attempt: 1,
            maxAttempts: 1,
            scheduleLabel: 'Every hour (UTC)',
            scheduledFor: Date.UTC(2026, 11, 26, 14, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 14, 0, 0),
            nextScheduledFor: null,
            cronExpression: '0 * * * *',
            timezone: 'UTC',
            triggerKind: 'manual',
          },
          at: Date.UTC(2026, 11, 26, 14, 0, 0),
        },
      }),
    )
    expect(pausedCronHtml).toContain('data-testid="bot-routine-trigger-cron"')
    expect(pausedCronHtml).toContain('0 * * * *')
    expect(pausedCronHtml).toContain('None (paused)')
    expect(pausedCronHtml).not.toContain('style=')

    // Manual (on-demand) routine trigger renders Manual (run on demand) and None (manual) without Cron.
    const manualRoutineHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'user',
          id: '15e',
          text: 'Routine: Release checklist (id: rt-manual)\nRun: run-manual (attempt 1 of 1)\nSchedule: Manual (run on demand)\nNext scheduled run: none (manual)',
          origin: {
            kind: 'system',
            source: 'routine',
            routineId: 'rt-manual',
            routineName: 'Release checklist',
            runId: 'run-manual',
            attempt: 1,
            maxAttempts: 1,
            scheduleLabel: 'Manual (run on demand)',
            scheduledFor: Date.UTC(2026, 11, 26, 15, 0, 0),
            triggeredAt: Date.UTC(2026, 11, 26, 15, 0, 0),
            nextScheduledFor: null,
            timezone: 'UTC',
            triggerKind: 'manual',
          },
          at: Date.UTC(2026, 11, 26, 15, 0, 0),
        },
      }),
    )
    expect(manualRoutineHtml).toContain('Manual (run on demand)')
    expect(manualRoutineHtml).not.toContain('data-testid="bot-routine-trigger-cron"')
    expect(manualRoutineHtml).toContain('None (manual)')
    expect(manualRoutineHtml).not.toContain('None (one-off)')
    expect(manualRoutineHtml).not.toContain('style=')

    const noticeHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: { kind: 'notice', tone: 'info', text: 'Compacted conversation.' },
      }),
    )
    expect(noticeHtml).toContain('data-testid="bot-notice"')
    expect(noticeHtml).toContain('Compacted conversation.')

    const notificationHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: true,
        item: {
          kind: 'notification',
          id: '16',
          notificationId: 'notif-1',
          botId: 'bot-sub-1',
          botName: 'Analyst',
          title: 'Release Alert',
          message: 'All **green**!',
          at: 1600,
        },
      }),
    )
    expect(notificationHtml).toContain('data-testid="bot-message-notification"')
    expect(notificationHtml).toContain('Release Alert')
    expect(notificationHtml).toContain('<strong>green</strong>')
    expect(notificationHtml).toContain('data-testid="bot-copy-btn"')
  })

  it('preserves full interactive pin, quote, and approval controls when readOnly is false (no Bot chat regression)', () => {
    const onTogglePin = vi.fn()
    const onQuote = vi.fn()
    const onJumpToMessage = vi.fn()
    const onAnswerApproval = vi.fn().mockResolvedValue(undefined)

    const assistantHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: false,
        onTogglePin,
        onQuote,
        onJumpToMessage,
        onAnswerApproval,
        pin: samplePin,
        item: {
          kind: 'assistant',
          id: '12',
          text: 'Interactive reply',
          thinking: '',
          streaming: false,
          at: 1200,
        },
      }),
    )
    expect(assistantHtml).toContain('data-testid="bot-pin-btn"')
    expect(assistantHtml).toContain('data-testid="bot-quote-btn"')
    expect(assistantHtml).toContain('data-testid="bot-copy-btn"')
    expect(assistantHtml).toContain('data-testid="bot-message-pinned-indicator"')

    const approvalHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...baseProps,
        readOnly: false,
        onAnswerApproval,
        item: {
          kind: 'approval',
          requestId: 'req-3',
          tool: 'delete_issue',
          summary: 'Delete #99',
          allowAlways: true,
          answer: 'pending',
        },
      }),
    )
    expect(approvalHtml).toContain('data-testid="bot-approval"')
    expect(approvalHtml).toContain('data-testid="bot-allow"')
    expect(approvalHtml).toContain('data-testid="bot-allow-always"')
    expect(approvalHtml).toContain('data-testid="bot-deny"')
    expect(approvalHtml).not.toContain('data-testid="bot-approval-status"')
  })

  it('derives attachment, pin, numeric ID, and origin-bot directory helpers consistently', () => {
    expect(parseNumericMessageId('42')).toBe(42)
    expect(parseNumericMessageId('0')).toBeNull()
    expect(parseNumericMessageId('abc')).toBeNull()
    expect(parseNumericMessageId(undefined)).toBeNull()

    const att = makeAttachment({ id: 'att-live' })
    const fromRefs = deriveBotTranscriptAttachments({
      attachmentsLoaded: false,
      referencedAttachments: { 'att-live': att, 'att-gone': null },
    })
    expect(fromRefs.liveAttachmentIds).toBeUndefined()
    expect(fromRefs.deletedAttachmentIds?.has('att-gone')).toBe(true)
    expect(fromRefs.attachmentRecordsById?.get('att-live')).toEqual(att)

    const fromLoaded = deriveBotTranscriptAttachments({
      attachmentsLoaded: true,
      storedAttachments: [att],
      referencedAttachments: { 'att-gone': null },
    })
    expect(fromLoaded.liveAttachmentIds?.has('att-live')).toBe(true)
    expect(fromLoaded.deletedAttachmentIds).toBeUndefined()
    expect(fromLoaded.attachmentRecordsById?.get('att-live')).toEqual(att)

    const pinMap = deriveBotTranscriptPinMap({
      pinsLoaded: false,
      referencedPins: { 12: samplePin },
    })
    expect(pinMap.get(12)).toEqual(samplePin)

    const rootBot = makeBot({ id: 'bot-a', name: 'Alpha', avatarEmoji: '🚀' })
    const first = buildBotOriginDirectory([rootBot])
    const second = buildBotOriginDirectory([rootBot], first.originBotAvatarById)
    expect(first.botNameById.get('bot-a')).toBe('Alpha')
    // Reuses identical avatar subject reference when metadata is unchanged.
    expect(second.originBotAvatarById.get('bot-a')).toBe(first.originBotAvatarById.get('bot-a'))
  })
})

describe('botStore transcript pipeline for Channel participant drawer (Issue #179)', () => {
  beforeEach(() => {
    useBots.getState().reset()
    vi.clearAllMocks()
    botsApiMock.markRead.mockResolvedValue(undefined)
  })

  it('hydrates sub-bot latest page, paginates older messages, and applies live events/pins/attachments without clobbering open root bot state', async () => {
    const rootBot = makeBot({ id: 'bot-root', name: 'Owner' })
    const subBot = makeBot({ id: 'bot-sub', name: 'Worker', parentBotId: 'bot-root' })
    useBots.getState().syncBots({
      bots: [rootBot, subBot],
      groups: [],
      builtinGroupCollapsed: defaultBotBuiltinGroupCollapseState(),
      models: [MODEL],
      defaultModel: MODEL,
      defaultReasoningEffort: 'medium',
    })

    // Open root bot chat first.
    botsApiMock.open.mockResolvedValueOnce({
      bot: rootBot,
      models: [MODEL],
      model: MODEL,
      reasoningEffort: 'medium',
      transcript: {
        items: [{ kind: 'user', id: '1', text: 'Root user prompt', at: 1000 }],
        busy: false,
      },
      transcriptPage: {
        hasMore: false,
        hasNewer: false,
        oldestMessageId: 1,
        newestMessageId: 1,
        loadedCount: 1,
      },
    })
    await useBots.getState().openBot(rootBot.id)

    // Drawer opens for sub-bot via loadLatestMessages(subBot.id, { silent: true }).
    const subAtt = makeAttachment({ id: 'att-sub-1', botId: subBot.id, messageId: 102 })
    const subPin: BotMessagePin = {
      messageId: 102,
      botId: subBot.id,
      role: 'assistant',
      kind: 'text',
      at: 2100,
      pinnedAt: 2200,
      pinnedBy: { kind: 'user' },
      excerpt: 'Latest sub reply',
    }
    botsApiMock.listMessagesPage.mockResolvedValueOnce({
      items: [
        {
          kind: 'user',
          id: '101',
          text: 'Check logs',
          origin: { kind: 'bot', botId: rootBot.id, botName: rootBot.name },
          at: 2000,
        },
        {
          kind: 'assistant',
          id: '102',
          text: 'Latest sub reply',
          thinking: '',
          streaming: false,
          at: 2100,
          attachments: [{ name: 'diagram.png', attachmentId: 'att-sub-1', attachmentKind: 'image' }],
        },
      ],
      page: {
        hasMore: true,
        hasNewer: false,
        oldestMessageId: 101,
        newestMessageId: 102,
        loadedCount: 2,
      },
      busy: false,
      referencedAttachments: [subAtt],
      referencedPins: [subPin],
    })

    expect(await useBots.getState().loadLatestMessages(subBot.id, { silent: true })).toBe(true)

    // Root bot chat state is completely untouched.
    expect(useBots.getState().activeBotId).toBe(rootBot.id)
    expect(useBots.getState().transcripts[rootBot.id].items).toHaveLength(1)
    expect(useBots.getState().transcripts[rootBot.id].items[0]).toMatchObject({ id: '1', text: 'Root user prompt' })

    // Sub-bot transcript + referenced attachments/pins + pagination are populated.
    expect(useBots.getState().transcripts[subBot.id].items).toHaveLength(2)
    expect(useBots.getState().transcriptPagination[subBot.id].hasMore).toBe(true)
    expect(useBots.getState().referencedAttachmentsByBot[subBot.id]?.['att-sub-1']).toEqual(subAtt)
    expect(useBots.getState().referencedPinsByBot[subBot.id]?.[102]).toEqual(subPin)

    // Load older messages for sub-bot (including overlap id 101 to verify deduplication).
    const olderPin: BotMessagePin = {
      messageId: 99,
      botId: subBot.id,
      role: 'assistant',
      kind: 'text',
      at: 1500,
      pinnedAt: 1600,
      pinnedBy: { kind: 'bot', botId: subBot.id, name: 'Worker' },
      excerpt: 'Older pinned item',
    }
    botsApiMock.listMessagesPage.mockResolvedValueOnce({
      items: [
        { kind: 'user', id: '98', text: 'Earlier task', at: 1400 },
        { kind: 'assistant', id: '99', text: 'Older pinned item', thinking: '', streaming: false, at: 1500 },
        { kind: 'user', id: '101', text: 'Check logs', at: 2000 },
      ],
      page: {
        hasMore: false,
        hasNewer: false,
        oldestMessageId: 98,
        newestMessageId: 101,
        loadedCount: 3,
      },
      referencedPins: [olderPin],
    })
    expect(await useBots.getState().loadOlderMessages(subBot.id)).toBe(true)
    expect(useBots.getState().transcripts[subBot.id].items.map((i) => ('id' in i ? i.id : ''))).toEqual([
      '98',
      '99',
      '101',
      '102',
    ])
    expect(useBots.getState().transcriptPagination[subBot.id].hasMore).toBe(false)
    expect(useBots.getState().referencedPinsByBot[subBot.id]?.[99]).toEqual(olderPin)

    // Live events while drawer is open update tool status + streaming assistant text without manual Refresh.
    useBots.getState().observeEvent(subBot.id, {
      type: 'tool_start',
      id: 'tool-live-1',
      name: 'bash',
      summary: 'echo ok',
    })
    useBots.getState().observeEvent(subBot.id, {
      type: 'tool_end',
      id: 'tool-live-1',
      output: 'ok\n',
      isError: false,
      durationMs: 12,
    })
    useBots.getState().observeEvent(subBot.id, { type: 'text', delta: 'Live drawer answer' })
    useBots.getState().observeEvent(subBot.id, { type: 'message_end', messageId: '103', timestamp: 3000 })
    useBots.getState().observeEvent(subBot.id, { type: 'settled', aborted: false })

    const subItems = useBots.getState().transcripts[subBot.id].items
    expect(subItems.some((item) => item.kind === 'tool' && item.id === 'tool-live-1' && item.status === 'done')).toBe(true)
    expect(subItems.some((item) => item.kind === 'assistant' && item.id === '103' && item.text === 'Live drawer answer')).toBe(true)
    // Sub-bot settle did NOT call markRead because activeBotId is rootBot.id.
    expect(botsApiMock.markRead).not.toHaveBeenCalledWith(subBot.id)

    // Live pin and conversation-cleared broadcasts stay scoped to sub-bot and leave root intact.
    useBots.getState().observeConversationCleared({
      botId: subBot.id,
      clearedAt: 5000,
      deletedMessages: 6,
      deletedPins: 2,
      deletedAttachments: 1,
      purgedQueued: 0,
    })
    expect(useBots.getState().transcripts[subBot.id].items).toEqual([])
    expect(useBots.getState().conversationClearedAtByBot[subBot.id]).toBe(5000)
    expect(useBots.getState().transcripts[rootBot.id].items).toHaveLength(1)

    // Subsequent live event after clear resets cleared marker and appends live.
    useBots.getState().observeEvent(subBot.id, { type: 'user', id: '200', text: 'After clear', timestamp: 5100 } as unknown as Parameters<ReturnType<typeof useBots.getState>['observeEvent']>[1])
    expect(useBots.getState().conversationClearedAtByBot[subBot.id]).toBeUndefined()
    expect(useBots.getState().transcripts[subBot.id].items).toHaveLength(1)
  })

  it('guards against stale loadLatestMessages responses on rapid refresh and cleans up removed participants', async () => {
    const rootBot = makeBot({ id: 'bot-root', name: 'Owner' })
    const subA = makeBot({ id: 'bot-sub-a', name: 'Sub A', parentBotId: 'bot-root' })
    const subB = makeBot({ id: 'bot-sub-b', name: 'Sub B', parentBotId: 'bot-root' })
    useBots.getState().syncBots({ bots: [rootBot, subA, subB], models: [MODEL], defaultModel: MODEL })

    let resolveFirst!: (val: BotTranscriptPageResult) => void
    let resolveSecond!: (val: BotTranscriptPageResult) => void
    botsApiMock.listMessagesPage
      .mockImplementationOnce(() => new Promise<BotTranscriptPageResult>((res) => { resolveFirst = res }))
      .mockImplementationOnce(() => new Promise<BotTranscriptPageResult>((res) => { resolveSecond = res }))

    const firstPromise = useBots.getState().loadLatestMessages(subA.id, { silent: true })
    const secondPromise = useBots.getState().loadLatestMessages(subA.id, { silent: true })

    // Second (newer) request finishes first.
    resolveSecond({
      items: [{ kind: 'assistant', id: '20', text: 'Fresh response', thinking: '', streaming: false, at: 2000 }],
      page: { hasMore: false, hasNewer: false, oldestMessageId: 20, newestMessageId: 20, loadedCount: 1 },
      busy: false,
    })
    expect(await secondPromise).toBe(true)

    // First (stale) request finishes late -> ignored by generation guard!
    resolveFirst({
      items: [{ kind: 'assistant', id: '10', text: 'Stale response', thinking: '', streaming: false, at: 1000 }],
      page: { hasMore: false, hasNewer: false, oldestMessageId: 10, newestMessageId: 10, loadedCount: 1 },
      busy: false,
    })
    expect(await firstPromise).toBe(false)
    expect(useBots.getState().transcripts[subA.id].items).toEqual([
      expect.objectContaining({ id: '20', text: 'Fresh response' }),
    ])

    // Silent error sets inline pagination error without firing a redundant toast.
    botsApiMock.listMessagesPage.mockRejectedValueOnce(new Error('Database busy'))
    expect(await useBots.getState().loadLatestMessages(subB.id, { silent: true })).toBe(false)
    expect(useBots.getState().transcriptPagination[subB.id]?.error).toBe('Database busy')
    expect(toastMock).not.toHaveBeenCalled()

    // External sub-bot removal via syncBots cleans up its transcript state and invalidates in-flight loads.
    let resolveDeleted!: (val: BotTranscriptPageResult) => void
    botsApiMock.listMessagesPage.mockImplementationOnce(
      () => new Promise<BotTranscriptPageResult>((res) => { resolveDeleted = res }),
    )
    const deletedLoad = useBots.getState().loadLatestMessages(subB.id, { silent: true })
    useBots.getState().syncBots({ bots: [rootBot, subA] })
    expect(useBots.getState().transcripts[subB.id]).toBeUndefined()
    expect(useBots.getState().transcriptPagination[subB.id]).toBeUndefined()

    resolveDeleted({
      items: [{ kind: 'assistant', id: '99', text: 'Ghost', thinking: '', streaming: false, at: 9000 }],
      page: { hasMore: false, hasNewer: false, oldestMessageId: 99, newestMessageId: 99, loadedCount: 1 },
      busy: false,
    })
    expect(await deletedLoad).toBe(false)
    expect(useBots.getState().transcripts[subB.id]).toBeUndefined()

    // Cascading root delete cleans up both root and direct sub-bot transcript state.
    botsApiMock.delete.mockResolvedValueOnce(undefined)
    await useBots.getState().deleteBot(rootBot.id)
    expect(useBots.getState().transcripts[subA.id]).toBeUndefined()
    expect(useBots.getState().transcriptPagination[subA.id]).toBeUndefined()
  })
})
