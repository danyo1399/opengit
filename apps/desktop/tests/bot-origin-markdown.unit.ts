import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { formatBackgroundJobWakeMessage } from '../src/main/botBackgroundJobs'
import { formatCliAgentWatchWakeMessage, type CliAgentWatchWakeItem } from '../src/shared/cliAgentWatches'
import type { BotMessagePin } from '../src/shared/bots'

const { openExternalMock, openPathMock, showItemInFolderMock, readImageMock, writeClipboardTextMock, toastMock } =
  vi.hoisted(() => ({
    openExternalMock: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
    openPathMock: vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined),
    showItemInFolderMock: vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined),
    readImageMock: vi.fn<(path: string) => Promise<string | null>>().mockResolvedValue(null),
    writeClipboardTextMock: vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined),
    toastMock: vi.fn(),
  }))

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: {},
    app: {
      openExternal: openExternalMock,
      openPath: openPathMock,
      showItemInFolder: showItemInFolderMock,
      readImage: readImageMock,
      writeClipboardText: writeClipboardTextMock,
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: toastMock,
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
  openDropup: vi.fn(),
}))

const { BotTranscriptItem } = await import('../src/renderer/src/components/bots/BotTranscriptItem')
const { TranscriptBubble } = await import('../src/remote-web/src/components/TranscriptView')
const { openMarkdownLink, resolveMarkdownLink } = await import('../src/renderer/src/util/markdownLinks')

const desktopBaseProps = {
  showThinking: false,
  botId: 'bot-main-1',
  botName: 'Coordinator',
  botHomeDir: '/tmp/profile/bots/bot-main-1',
  onTogglePin: vi.fn(),
  onQuote: vi.fn(),
  onJumpToMessage: vi.fn(),
  onAnswerApproval: vi.fn().mockResolvedValue(undefined),
  onPreviewImage: vi.fn(),
  onOpenFile: vi.fn(),
  onOpenFilePath: vi.fn(),
  onInspectAttachment: vi.fn(),
  onLoadToolOutput: vi.fn().mockResolvedValue(null),
}

const remoteBaseProps = {
  showThinking: false,
  botId: 'bot-main-1',
  botName: 'Coordinator',
  highlighted: false,
  onTogglePin: vi.fn(),
  onQuote: vi.fn(),
  onJumpToMessage: vi.fn(),
  onAnswerApproval: vi.fn().mockResolvedValue(undefined),
  onPreviewImage: vi.fn(),
  onInspectAttachment: vi.fn(),
}

function sampleWatchWakeItem(overrides: Partial<CliAgentWatchWakeItem> = {}): CliAgentWatchWakeItem {
  return {
    watchId: 'watch-106',
    botId: 'bot-main-1',
    cliAgentId: 'cli-106',
    harnessId: 'antigravity',
    agentName: 'Antigravity',
    sessionName: 'issue-106-refinement',
    taskPreview: 'Refine issue #106 scope',
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/repo.worktrees/issue-106-refinement',
    branch: 'issue-106-refinement',
    cwd: '/tmp/repo.worktrees/issue-106-refinement',
    until: 'attention',
    outcome: 'completed',
    triggerReason: 'Turn completed',
    timedOut: false,
    timeoutSeconds: 3600,
    status: 'idle',
    lifecycle: 'idle',
    liveActivity: 'done',
    resumable: true,
    exitCode: null,
    exitReason: null,
    durationMs: 12_500,
    firedAt: 1_700_000_000_000,
    recordingEnabled: true,
    messageCount: 4,
    latestTurnCompletion: null,
    finalAssistantMessage: {
      messageId: 42,
      text: [
        '### What Changed',
        '',
        '**Updated scope & metrics:** refined *acceptance criteria* in [#106](https://github.com/danyo/opengit/issues/106).',
        '',
        '> Verified locally against [report](file:///tmp/report.md#L12) and [notes](notes.md).',
        '',
        '- Checked `pnpm -r typecheck`',
        '- Verified clean build',
        '',
        '```ts',
        'export const status = "ready"',
        '```',
      ].join('\n'),
      truncated: false,
      at: 1_700_000_000_000,
    },
    ...overrides,
  }
}

describe('System-origin and bot-origin Markdown rendering (Issue #181)', () => {
  it('renders CLI agent watch wakes (single & coalesced), background-job wakes, and generic system-origin messages as Markdown on Desktop and Remote Web', () => {
    const singleWatchText = formatCliAgentWatchWakeMessage([sampleWatchWakeItem()])
    const coalescedWatchText = formatCliAgentWatchWakeMessage([
      sampleWatchWakeItem({ watchId: 'w-1', cliAgentId: 'cli-1', sessionName: 'alpha' }),
      sampleWatchWakeItem({ watchId: 'w-2', cliAgentId: 'cli-2', sessionName: 'beta' }),
    ])
    const bgWakeText = formatBackgroundJobWakeMessage([
      {
        jobId: 'job-99',
        botId: 'bot-main-1',
        botName: 'Coordinator',
        command: 'pnpm test',
        cwd: '/tmp/repo',
        state: 'done',
        exitCode: 0,
        signal: null,
        timedOut: false,
        durationMs: 1400,
        finishedAt: 1_700_000_002_000,
        outputPreview: 'ALL_TESTS_PASSED',
        outputBytes: 16,
        truncated: false,
        outputPath: null,
        error: null,
        cancelReason: null,
      },
    ])

    // Desktop: single CLI watch wake (normal + readOnly channel drawer)
    for (const readOnly of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(BotTranscriptItem, {
          ...desktopBaseProps,
          readOnly,
          item: {
            kind: 'user',
            id: '101',
            text: singleWatchText,
            origin: {
              kind: 'system',
              source: 'cli-agent-watch',
              label: 'CLI agent: issue-106-refinement',
            },
            at: 1_700_000_000_000,
          },
        }),
      )
      expect(html).toContain('data-testid="bot-message-system"')
      expect(html).toContain('og-bots__bubble--origin-system')
      expect(html).toContain('System · CLI agent: issue-106-refinement')
      expect(html).toContain('data-testid="markdown-view"')
      expect(html).not.toContain('og-bots__bubble-text')
      expect(html).toContain('<h3>What Changed</h3>')
      expect(html).toContain('<strong>Updated scope &amp; metrics:</strong>')
      expect(html).toContain('<em>acceptance criteria</em>')
      expect(html).toContain('<blockquote>')
      expect(html).toContain('<ul>')
      expect(html).toContain('href="https://github.com/danyo/opengit/issues/106"')
      expect(html).toContain('href="file:///tmp/report.md#L12"')
      expect(html).toContain('href="#notes.md"')
      expect(html).toContain('data-testid="markdown-code-block"')
      expect(html).toContain('data-testid="markdown-code-copy"')
      expect(html).toContain('data-testid="bot-copy-btn"')
      expect(html).not.toContain('### What Changed')
      expect(html).not.toContain('**Updated scope')
    }

    // Desktop: coalesced watch wake + background job wake + generic system-origin
    const coalescedHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: {
          kind: 'user',
          id: '102',
          text: coalescedWatchText,
          origin: { kind: 'system', source: 'cli-agent-watch', label: '2 CLI agent watches' },
          at: 1_700_000_001_000,
        },
      }),
    )
    expect(coalescedHtml).toContain('<h3>1. CLI agent')
    expect(coalescedHtml).toContain('<h3>2. CLI agent')

    const bgHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: {
          kind: 'user',
          id: '103',
          text: bgWakeText,
          origin: { kind: 'system', source: 'background-job', label: 'Background job' },
          at: 1_700_000_002_000,
        },
      }),
    )
    expect(bgHtml).toContain('data-testid="markdown-view"')
    expect(bgHtml).toContain('<code class="og-markdown__inline">job-99</code>')
    expect(bgHtml).toContain('ALL_TESTS_PASSED')
    expect(bgHtml).toContain('data-testid="markdown-code-copy"')

    const genericSystemHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: {
          kind: 'user',
          id: '104',
          text: 'See **details** in `README.md`.',
          origin: { kind: 'system' },
          at: 1_700_000_003_000,
        },
      }),
    )
    expect(genericSystemHtml).toContain('<span>System</span>')
    expect(genericSystemHtml).toContain('<strong>details</strong>')
    expect(genericSystemHtml).toContain('<code class="og-markdown__inline">README.md</code>')

    // Remote Web: single CLI watch wake + background job wake
    const rwWatchHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...remoteBaseProps,
        item: {
          kind: 'user',
          id: '101',
          text: singleWatchText,
          origin: {
            kind: 'system',
            source: 'cli-agent-watch',
            label: 'CLI agent: issue-106-refinement',
          },
          at: 1_700_000_000_000,
        },
      }),
    )
    expect(rwWatchHtml).toContain('data-testid="bot-message-system"')
    expect(rwWatchHtml).toContain('data-origin="system"')
    expect(rwWatchHtml).toContain('rw-bubble--system')
    expect(rwWatchHtml).toContain('System · CLI agent: issue-106-refinement')
    expect(rwWatchHtml).toContain('data-testid="markdown-view"')
    expect(rwWatchHtml).not.toContain('rw-bubble__text')
    expect(rwWatchHtml).toContain('<h3>What Changed</h3>')
    expect(rwWatchHtml).toContain('<strong>Updated scope &amp; metrics:</strong>')
    expect(rwWatchHtml).toContain(
      '<a href="https://github.com/danyo/opengit/issues/106" target="_blank" rel="noopener noreferrer">#106</a>',
    )
    // Remote Web sanitizes file:// and relative links into safe plain spans
    expect(rwWatchHtml).toContain('<span class="rw-md__plain-link">report</span>')
    expect(rwWatchHtml).toContain('<span class="rw-md__plain-link">notes</span>')
    expect(rwWatchHtml).not.toContain('href="file://')
    expect(rwWatchHtml).toContain('data-testid="markdown-code-copy"')
    expect(rwWatchHtml).toContain('data-testid="bot-copy-btn"')

    const rwBgHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...remoteBaseProps,
        item: {
          kind: 'user',
          id: '103',
          text: bgWakeText,
          origin: { kind: 'system', source: 'background-job', label: 'Background job' },
          at: 1_700_000_002_000,
        },
      }),
    )
    expect(rwBgHtml).toContain('data-testid="markdown-view"')
    expect(rwBgHtml).toContain('<code>job-99</code>')
    expect(rwBgHtml).toContain('ALL_TESTS_PASSED')
    expect(rwBgHtml).toContain('data-testid="bot-copy-btn"')
  })

  it('renders bot-origin incoming messages (direct & channel) as Markdown while preserving avatar, origin header, hop, quote, attachments, pin, and actions on Desktop and Remote Web', () => {
    const pin: BotMessagePin = {
      messageId: 201,
      botId: 'bot-main-1',
      role: 'user',
      kind: 'text',
      at: 1_700_000_010_000,
      pinnedAt: 1_700_000_020_000,
      pinnedBy: { kind: 'user' },
      excerpt: 'Bot-origin reply',
    }
    const mdText = [
      '### Verification Summary',
      '',
      'All **integration checks** passed with `pnpm test`.',
      '',
      'See [PR #181](https://github.com/danyo/opengit/pull/181) and [local log](logs/run.txt).',
      '',
      '```bash',
      'pnpm -r typecheck',
      '```',
    ].join('\n')

    const botOriginItem = {
      kind: 'user' as const,
      id: '201',
      text: mdText,
      origin: { kind: 'bot' as const, botId: 'bot-sub-1', botName: 'Verifier' },
      chain: { chainId: 'chain-1', hops: 2, path: ['bot-sub-1', 'bot-main-1'] },
      quote: {
        messageId: '90',
        author: 'bot' as const,
        authorBotId: 'bot-main-1',
        authorBotName: 'Coordinator',
        sourceBotId: 'bot-sub-1',
        excerpt: 'Please verify release build',
      },
      attachments: [{ name: 'trace.txt', attachmentId: 'att-1', attachmentKind: 'text' as const }],
      at: 1_700_000_010_000,
    }

    const desktopHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        readOnly: false,
        originBotName: 'Verifier',
        originBotAvatar: {
          id: 'bot-sub-1',
          name: 'Verifier',
          avatarKind: 'emoji',
          avatarColor: 'teal',
          avatarEmoji: '🧪',
          avatarImageVersion: null,
        },
        pin,
        liveAttachmentIds: new Set(['att-1']),
        item: botOriginItem,
      }),
    )
    expect(desktopHtml).toContain('data-testid="bot-message-user"')
    expect(desktopHtml).toContain('data-origin="bot"')
    expect(desktopHtml).toContain('og-bots__bubble--origin-bot')
    expect(desktopHtml).toContain('data-testid="bot-origin-avatar"')
    expect(desktopHtml).toContain('from Verifier')
    expect(desktopHtml).toContain('hop 2')
    expect(desktopHtml).toContain('data-testid="bot-message-quote"')
    expect(desktopHtml).toContain('Please verify release build')
    expect(desktopHtml).toContain('data-testid="chat-attachment-chip"')
    expect(desktopHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(desktopHtml).toContain('data-testid="bot-pin-btn"')
    expect(desktopHtml).toContain('data-testid="bot-quote-btn"')
    expect(desktopHtml).toContain('data-testid="bot-copy-btn"')
    expect(desktopHtml).toContain('data-testid="markdown-view"')
    expect(desktopHtml).not.toContain('og-bots__bubble-text')
    expect(desktopHtml).toContain('<h3>Verification Summary</h3>')
    expect(desktopHtml).toContain('<strong>integration checks</strong>')
    expect(desktopHtml).toContain('href="https://github.com/danyo/opengit/pull/181"')
    expect(desktopHtml).toContain('href="#logs/run.txt"')
    expect(desktopHtml).toContain('data-testid="markdown-code-copy"')

    // Channel drawer readOnly mode keeps Markdown & Copy while suppressing pin/quote controls
    const drawerHtml = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        readOnly: true,
        originBotName: 'Verifier',
        pin,
        item: {
          ...botOriginItem,
          origin: { kind: 'bot', botId: 'bot-sub-1', botName: 'Verifier', channelId: 'bot-main-1', channelSeq: 7 },
        },
      }),
    )
    expect(drawerHtml).toContain('<h3>Verification Summary</h3>')
    expect(drawerHtml).toContain('<strong>integration checks</strong>')
    expect(drawerHtml).toContain('data-testid="bot-copy-btn"')
    expect(drawerHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(drawerHtml).not.toContain('data-testid="bot-pin-btn"')
    expect(drawerHtml).not.toContain('data-testid="bot-quote-btn"')

    // Remote Web bot-origin row
    const rwHtml = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...remoteBaseProps,
        originBotName: 'Verifier',
        originBotAvatar: {
          id: 'bot-sub-1',
          name: 'Verifier',
          avatarKind: 'emoji',
          avatarColor: 'teal',
          avatarEmoji: '🧪',
          avatarImageVersion: null,
        },
        pin,
        liveAttachmentIds: new Set(['att-1']),
        item: botOriginItem,
      }),
    )
    expect(rwHtml).toContain('data-testid="bot-message-user"')
    expect(rwHtml).toContain('data-origin="bot"')
    expect(rwHtml).toContain('rw-bubble--bot-origin')
    expect(rwHtml).toContain('data-testid="bot-origin-avatar"')
    expect(rwHtml).toContain('from Verifier')
    expect(rwHtml).toContain('hop 2')
    expect(rwHtml).toContain('data-testid="bot-message-quote"')
    expect(rwHtml).toContain('data-testid="chat-attachment-chip"')
    expect(rwHtml).toContain('data-testid="bot-message-pinned-indicator"')
    expect(rwHtml).toContain('data-testid="bot-pin-btn"')
    expect(rwHtml).toContain('data-testid="bot-quote-btn"')
    expect(rwHtml).toContain('data-testid="bot-copy-btn"')
    expect(rwHtml).toContain('data-testid="markdown-view"')
    expect(rwHtml).not.toContain('rw-bubble__text')
    expect(rwHtml).toContain('<h3>Verification Summary</h3>')
    expect(rwHtml).toContain('<strong>integration checks</strong>')
    expect(rwHtml).toContain(
      '<a href="https://github.com/danyo/opengit/pull/181" target="_blank" rel="noopener noreferrer">PR #181</a>',
    )
    expect(rwHtml).toContain('<span class="rw-md__plain-link">local log</span>')
    expect(rwHtml).toContain('data-testid="markdown-code-copy"')
  })

  it('keeps human user messages, routine triggers, and notices as plain text while leaving assistant and notification Markdown intact (FR-6)', () => {
    const markdownLike = '### Heading\n\n**bold** and [link](https://example.com) and `code`'

    // Human user message
    const desktopUser = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: { kind: 'user', id: '301', text: markdownLike, origin: { kind: 'user' }, at: 1000 },
      }),
    )
    expect(desktopUser).toContain('og-bots__bubble-text')
    expect(desktopUser).not.toContain('data-testid="markdown-view"')
    expect(desktopUser).not.toContain('<h3>')
    expect(desktopUser).not.toContain('<strong>')
    expect(desktopUser).not.toContain('<a ')

    const rwUser = renderToStaticMarkup(
      createElement(TranscriptBubble, {
        ...remoteBaseProps,
        item: { kind: 'user', id: '301', text: markdownLike, origin: { kind: 'user' }, at: 1000 },
      }),
    )
    expect(rwUser).toContain('rw-bubble__text')
    expect(rwUser).not.toContain('data-testid="markdown-view"')
    expect(rwUser).not.toContain('<h3>')
    expect(rwUser).not.toContain('<strong>')
    expect(rwUser).not.toContain('<a ')

    // Routine trigger body
    const routineItem = {
      kind: 'user' as const,
      id: '302',
      text: markdownLike,
      origin: {
        kind: 'system' as const,
        source: 'routine' as const,
        routineId: 'rt-1',
        routineName: 'Daily Check',
        triggerKind: 'scheduled' as const,
      },
      at: 1000,
    }
    const desktopRoutine = renderToStaticMarkup(
      createElement(BotTranscriptItem, { ...desktopBaseProps, item: routineItem }),
    )
    expect(desktopRoutine).toContain('og-bots__routine-trigger-text')
    expect(desktopRoutine).not.toContain('data-testid="markdown-view"')
    expect(desktopRoutine).not.toContain('<h3>')
    expect(desktopRoutine).not.toContain('<strong>')

    const rwRoutine = renderToStaticMarkup(
      createElement(TranscriptBubble, { ...remoteBaseProps, item: routineItem }),
    )
    expect(rwRoutine).toContain('rw-routine-trigger__text')
    expect(rwRoutine).not.toContain('data-testid="markdown-view"')
    expect(rwRoutine).not.toContain('<h3>')
    expect(rwRoutine).not.toContain('<strong>')

    // Notice item
    const noticeItem = { kind: 'notice' as const, tone: 'info' as const, text: markdownLike }
    const desktopNotice = renderToStaticMarkup(
      createElement(BotTranscriptItem, { ...desktopBaseProps, item: noticeItem }),
    )
    expect(desktopNotice).toContain('data-testid="bot-notice"')
    expect(desktopNotice).not.toContain('data-testid="markdown-view"')
    expect(desktopNotice).not.toContain('<strong>')

    const rwNotice = renderToStaticMarkup(
      createElement(TranscriptBubble, { ...remoteBaseProps, item: noticeItem }),
    )
    expect(rwNotice).toContain('data-testid="bot-notice"')
    expect(rwNotice).not.toContain('data-testid="markdown-view"')
    expect(rwNotice).not.toContain('<strong>')

    // Assistant and notification continue using Markdown unchanged
    const desktopAssistant = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: { kind: 'assistant', id: '303', text: '**ok**', thinking: '', streaming: false, at: 1000 },
      }),
    )
    expect(desktopAssistant).toContain('data-testid="markdown-view"')
    expect(desktopAssistant).toContain('<strong>ok</strong>')

    const desktopNotif = renderToStaticMarkup(
      createElement(BotTranscriptItem, {
        ...desktopBaseProps,
        item: {
          kind: 'notification',
          id: '304',
          notificationId: 'n-1',
          botId: 'bot-main-1',
          botName: 'Coordinator',
          title: 'Update',
          message: '**done**',
          at: 1000,
        },
      }),
    )
    expect(desktopNotif).toContain('data-testid="markdown-view"')
    expect(desktopNotif).toContain('<strong>done</strong>')
  })

  it('sanitizes unsafe HTML and unsafe link schemes while preserving plain multi-line messages (FR-3, FR-7, TR-3)', async () => {
    const unsafePayload = [
      'Literal <script>alert(1)</script> and <img src="x" onerror="alert(2)">',
      '',
      'Bad links: [js](javascript:alert(1)) and [data](data:text/html,hi)',
      '',
      'Plain line 1\nPlain line 2\nPlain line 3',
    ].join('\n')

    for (const origin of [
      { kind: 'system' as const, source: 'cli-agent-watch', label: 'Watch' },
      { kind: 'bot' as const, botId: 'bot-sub-2', botName: 'Helper' },
    ]) {
      const desktopHtml = renderToStaticMarkup(
        createElement(BotTranscriptItem, {
          ...desktopBaseProps,
          item: { kind: 'user', id: '401', text: unsafePayload, origin, at: 1000 },
        }),
      )
      expect(desktopHtml).not.toContain('<script>')
      expect(desktopHtml).not.toMatch(/<img\b[^>]*onerror/i)
      expect(desktopHtml).not.toContain('javascript:')
      expect(desktopHtml).not.toContain('data:text/html')
      expect(desktopHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(desktopHtml).toContain('Plain line 1\nPlain line 2\nPlain line 3')

      const rwHtml = renderToStaticMarkup(
        createElement(TranscriptBubble, {
          ...remoteBaseProps,
          item: { kind: 'user', id: '401', text: unsafePayload, origin, at: 1000 },
        }),
      )
      expect(rwHtml).not.toContain('<script>')
      expect(rwHtml).not.toContain('<img')
      expect(rwHtml).toContain('&lt;img src=&quot;x&quot; onerror=&quot;alert(2)&quot;&gt;')
      expect(rwHtml).not.toContain('javascript:')
      expect(rwHtml).not.toContain('data:text/html')
      expect(rwHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(rwHtml).toContain('<span class="rw-md__plain-link">js</span>')
      expect(rwHtml).toContain('<span class="rw-md__plain-link">data</span>')
      expect(rwHtml).toContain('Plain line 1\nPlain line 2\nPlain line 3')
    }

    // Verify relative/file/external link target resolution against bot home folder (FR-3)
    const onOpenFile = vi.fn()
    const handlers = {
      openExternal: openExternalMock,
      openPath: openPathMock,
      onOpenFile,
      onError: vi.fn(),
    }
    const relTarget = resolveMarkdownLink('notes/summary.md', '', '/tmp/profile/bots/bot-main-1')
    expect(relTarget).toEqual({
      kind: 'repo-file',
      file: 'notes/summary.md',
      absolutePath: '/tmp/profile/bots/bot-main-1/notes/summary.md',
    })
    await openMarkdownLink(relTarget!, handlers)
    expect(onOpenFile).toHaveBeenCalledWith('notes/summary.md')

    const fileTarget = resolveMarkdownLink('file:///tmp/report.md#L12', '', '/tmp/profile/bots/bot-main-1')
    expect(fileTarget).toEqual({
      kind: 'file-url',
      url: 'file:///tmp/report.md#L12',
      localPath: '/tmp/report.md',
    })
    await openMarkdownLink(fileTarget!, handlers)
    expect(openPathMock).toHaveBeenCalledWith('/tmp/report.md')

    const extTarget = resolveMarkdownLink('https://github.com/danyo/opengit/issues/181', '', '/tmp/profile/bots/bot-main-1')
    expect(extTarget).toEqual({
      kind: 'external',
      url: 'https://github.com/danyo/opengit/issues/181',
    })
    await openMarkdownLink(extTarget!, handlers)
    expect(openExternalMock).toHaveBeenCalledWith('https://github.com/danyo/opengit/issues/181')
  })

  it('includes scoped Desktop and Remote Web CSS rules for system and bot-origin Markdown without changing assistant or notification styles (TR-2, FR-7)', () => {
    const botsCss = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'bots.css'),
      'utf8',
    )
    expect(botsCss).toContain('.og-bots__bubble--origin-system .og-markdown,')
    expect(botsCss).toContain('.og-bots__bubble--origin-bot .og-markdown {')
    expect(botsCss).toContain('color: inherit;')
    expect(botsCss).toContain('.og-bots__bubble--origin-system .og-markdown p,')
    expect(botsCss).toContain('.og-bots__bubble--origin-bot .og-markdown p {')
    expect(botsCss).toContain('white-space: pre-line;')
    expect(botsCss).toContain('.og-bots__bubble--origin-system .og-markdown a[href],')
    expect(botsCss).toContain('.og-bots__bubble--origin-system .og-markdown pre,')

    const remoteCss = readFileSync(
      join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'styles.css'),
      'utf8',
    )
    expect(remoteCss).toContain('.rw-bubble--system .rw-md,')
    expect(remoteCss).toContain('.rw-bubble--bot-origin .rw-md {')
    expect(remoteCss).toContain('.rw-bubble--system .rw-md p,')
    expect(remoteCss).toContain('.rw-bubble--bot-origin .rw-md p {')
    expect(remoteCss).toContain('white-space: pre-line;')
    expect(remoteCss).toContain('.rw-bubble--system .rw-md a[href],')
    expect(remoteCss).toContain('.rw-bubble--system .rw-md pre,')
  })
})
