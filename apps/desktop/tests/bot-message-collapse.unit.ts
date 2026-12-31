import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  buildMessageCollapseResetKey,
  computeMessageCollapseThresholdPx,
  createInitialMessageCollapseState,
  doesMessageBodyOverflow,
  isElementClippedByViewport,
  MESSAGE_COLLAPSE_MAX_LINES,
  parseComputedLineHeightPx,
  reconcileMessageCollapseState,
  shouldMessageBodyBeCollapsed,
  shouldShowMessageCollapseToggle,
  toggleMessageCollapseState,
} from '../src/shared/messageCollapse'

vi.mock('@renderer/api/client', () => ({
  api: {
    bots: {},
    app: {
      openExternal: vi.fn().mockResolvedValue(undefined),
      openPath: vi.fn().mockResolvedValue(undefined),
      showItemInFolder: vi.fn().mockResolvedValue(undefined),
      readImage: vi.fn().mockResolvedValue(null),
      writeClipboardText: vi.fn().mockResolvedValue(undefined),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
  openContextMenu: vi.fn(),
  openDropdown: vi.fn(),
  openDropup: vi.fn(),
}))

const { BotTranscriptItem } = await import('../src/renderer/src/components/bots/BotTranscriptItem')
const { TranscriptBubble, TranscriptActivityRow } = await import(
  '../src/remote-web/src/components/TranscriptView'
)

const desktopBaseProps = {
  showThinking: true,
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
  showThinking: true,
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

describe('Message body collapse pure threshold & geometry helpers (Issue #195)', () => {
  it('computes effective line-height and 15-line overflow threshold accurately including sub-pixel rounding', () => {
    expect(MESSAGE_COLLAPSE_MAX_LINES).toBe(15)
    expect(parseComputedLineHeightPx('20.8px', '13px')).toBeCloseTo(20.8, 4)
    expect(parseComputedLineHeightPx('normal', '13px')).toBeCloseTo(18.85, 4)
    expect(parseComputedLineHeightPx(undefined, undefined)).toBeCloseTo(18.85, 4)

    // Desktop plain text: 13px * 1.45 = 18.85px -> 15 lines = 282.75px (rounded scrollHeight = 283)
    const plainLh = 18.85
    expect(computeMessageCollapseThresholdPx(plainLh)).toBeCloseTo(282.75, 4)
    expect(doesMessageBodyOverflow(14 * plainLh, plainLh)).toBe(false)
    expect(doesMessageBodyOverflow(15 * plainLh, plainLh)).toBe(false)
    expect(doesMessageBodyOverflow(Math.round(15 * plainLh), plainLh)).toBe(false)
    expect(doesMessageBodyOverflow(16 * plainLh, plainLh)).toBe(true)

    // Desktop Markdown: 13px * 1.6 = 20.8px -> 15 lines = 312px
    const mdLh = 20.8
    expect(doesMessageBodyOverflow(312, mdLh)).toBe(false)
    expect(doesMessageBodyOverflow(314, mdLh)).toBe(false)
    expect(doesMessageBodyOverflow(315, mdLh)).toBe(true)
    expect(doesMessageBodyOverflow(16 * mdLh, mdLh)).toBe(true)

    // Remote Web system bubble: 11.5px * 1.5 = 17.25px -> 15 lines = 258.75px
    const sysLh = 17.25
    expect(doesMessageBodyOverflow(259, sysLh)).toBe(false)
    expect(doesMessageBodyOverflow(16 * sysLh, sysLh)).toBe(true)

    // Invalid/non-positive inputs never falsely overflow
    expect(doesMessageBodyOverflow(0, mdLh)).toBe(false)
    expect(doesMessageBodyOverflow(-10, mdLh)).toBe(false)
    expect(doesMessageBodyOverflow(500, 0)).toBe(false)
    expect(doesMessageBodyOverflow(Number.NaN, mdLh)).toBe(false)
  })

  it('classifies visible vs clipped focusable descendants relative to the collapsed viewport', () => {
    const viewport = { top: 100, bottom: 400, height: 300 }
    // Fully visible near top
    expect(isElementClippedByViewport({ top: 112, bottom: 132, height: 20 }, viewport)).toBe(false)
    // Fully visible on line 15 (within 2px tolerance)
    expect(isElementClippedByViewport({ top: 380, bottom: 401, height: 21 }, viewport)).toBe(false)
    // Partially clipped across the bottom cutoff
    expect(isElementClippedByViewport({ top: 390, bottom: 414, height: 24 }, viewport)).toBe(true)
    // Completely below the collapsed cutoff
    expect(isElementClippedByViewport({ top: 450, bottom: 470, height: 20 }, viewport)).toBe(true)
    // Hidden above top edge or zero height
    expect(isElementClippedByViewport({ top: 60, bottom: 80, height: 20 }, viewport)).toBe(true)
    expect(isElementClippedByViewport({ top: 150, bottom: 150, height: 0 }, viewport)).toBe(true)
    // Unmeasured viewport (height 0) fails closed
    expect(
      isElementClippedByViewport({ top: 0, bottom: 20, height: 20 }, { top: 0, bottom: 0, height: 0 }),
    ).toBe(true)
  })

  it('manages collapse state across streaming, toggle, background refresh, highlight/jump, bot switch, New conversation, and Remote Web reconnect', () => {
    const keyA1 = buildMessageCollapseResetKey('bot-a', '10', '0:0')

    // Default collapsed for overflowing settled messages; never clamped while streaming
    let state = createInitialMessageCollapseState(keyA1, false)
    expect(state.expanded).toBe(false)
    expect(shouldMessageBodyBeCollapsed({ overflows: true, expanded: state.expanded, streaming: true })).toBe(false)
    expect(shouldShowMessageCollapseToggle({ overflows: true, streaming: true })).toBe(false)
    // Streaming completes -> collapses by default
    expect(shouldMessageBodyBeCollapsed({ overflows: true, expanded: state.expanded, streaming: false })).toBe(true)
    expect(shouldShowMessageCollapseToggle({ overflows: true, streaming: false })).toBe(true)
    // Short messages (overflows=false) never collapse or show toggle
    expect(shouldMessageBodyBeCollapsed({ overflows: false, expanded: state.expanded, streaming: false })).toBe(false)
    expect(shouldShowMessageCollapseToggle({ overflows: false, streaming: false })).toBe(false)

    // User clicks Show more -> expanded; background refresh (same resetKey) preserves expansion
    state = toggleMessageCollapseState(state)
    expect(state.expanded).toBe(true)
    expect(shouldMessageBodyBeCollapsed({ overflows: true, expanded: state.expanded, streaming: false })).toBe(false)
    const afterRefresh = reconcileMessageCollapseState(state, {
      resetKey: keyA1,
      autoExpand: false,
      autoExpandSeq: undefined,
    })
    expect(afterRefresh).toBe(state)
    expect(afterRefresh.expanded).toBe(true)

    // Even if streaming flickers on an already-explicitly-expanded message, expansion is kept
    expect(shouldMessageBodyBeCollapsed({ overflows: true, expanded: afterRefresh.expanded, streaming: true })).toBe(false)
    expect(shouldMessageBodyBeCollapsed({ overflows: true, expanded: afterRefresh.expanded, streaming: false })).toBe(false)

    // User clicks Show less -> collapsed again
    state = toggleMessageCollapseState(afterRefresh)
    expect(state.expanded).toBe(false)

    // Search or quote jump highlights the message -> auto-expands
    state = reconcileMessageCollapseState(state, { resetKey: keyA1, autoExpand: true, autoExpandSeq: 1 })
    expect(state.expanded).toBe(true)
    // Highlight timer expires (autoExpand -> false) -> stays expanded so user can keep reading
    state = reconcileMessageCollapseState(state, { resetKey: keyA1, autoExpand: false, autoExpandSeq: undefined })
    expect(state.expanded).toBe(true)
    // User collapses it manually, then jumps again -> re-expands
    state = toggleMessageCollapseState(state)
    expect(state.expanded).toBe(false)
    state = reconcileMessageCollapseState(state, { resetKey: keyA1, autoExpand: true, autoExpandSeq: 2 })
    expect(state.expanded).toBe(true)
    // User collapses within the active highlight window, then triggers another jump with bumped seq -> re-expands
    state = toggleMessageCollapseState(state)
    expect(state.expanded).toBe(false)
    state = reconcileMessageCollapseState(state, { resetKey: keyA1, autoExpand: true, autoExpandSeq: 3 })
    expect(state.expanded).toBe(true)

    // Bot switch resets to collapsed default
    const keyB1 = buildMessageCollapseResetKey('bot-b', '10', '0:0')
    const afterBotSwitch = reconcileMessageCollapseState(state, { resetKey: keyB1, autoExpand: false })
    expect(afterBotSwitch.expanded).toBe(false)

    // New conversation resets to collapsed default
    const keyCleared = buildMessageCollapseResetKey('bot-a', '10', '1700005000:0')
    const afterNewConv = reconcileMessageCollapseState(state, { resetKey: keyCleared, autoExpand: false })
    expect(afterNewConv.expanded).toBe(false)

    // Remote Web SSE reconnect resets to collapsed default
    const keyReconnected = buildMessageCollapseResetKey('bot-a', '10', '0:1')
    const afterReconnect = reconcileMessageCollapseState(state, { resetKey: keyReconnected, autoExpand: false })
    expect(afterReconnect.expanded).toBe(false)

    // Mounting directly with autoExpand=true (e.g. jump to unloaded around-window) starts expanded
    const mountedHighlighted = createInitialMessageCollapseState(keyB1, true, 4)
    expect(mountedHighlighted.expanded).toBe(true)
  })
})

describe('Desktop BotTranscriptItem and Remote Web TranscriptBubble coverage (Issue #195)', () => {
  const longLines = Array.from({ length: 24 }, (_, idx) => `Line ${idx + 1}: **detail** item`).join('\n')

  it('wraps all 6 eligible message kinds in CollapsibleMessageBody on Desktop (normal + readOnly drawer) and Remote Web while keeping headers, quotes, and full content intact', () => {
    const cases = [
      {
        label: 'assistant',
        item: {
          kind: 'assistant' as const,
          id: '101',
          text: longLines,
          thinking: 'Long thinking trace\n'.repeat(20),
          streaming: false,
          at: 1000,
        },
        expectVariant: 'og-msg-collapse__viewport--markdown',
      },
      {
        label: 'incoming bot-origin',
        item: {
          kind: 'user' as const,
          id: '102',
          text: longLines,
          origin: { kind: 'bot' as const, botId: 'bot-peer', botName: 'Reviewer' },
          quote: { messageId: '50', author: 'bot' as const, excerpt: 'Quoted summary excerpt' },
          at: 1001,
        },
        expectVariant: 'og-msg-collapse__viewport--markdown',
      },
      {
        label: 'outgoing direct bot message',
        item: {
          kind: 'outgoing_bot_message' as const,
          id: '103',
          toolCallId: 'tc-1',
          toolName: 'message_bot' as const,
          targetBotId: 'bot-sub',
          targetBotName: 'Worker',
          targetRole: 'sub-bot' as const,
          deliveryStatus: 'delivered' as const,
          text: longLines,
          quote: { messageId: '51', author: 'user' as const, excerpt: 'Earlier user note' },
          at: 1002,
        },
        expectVariant: 'og-msg-collapse__viewport--markdown',
      },
      {
        label: 'human user message',
        item: {
          kind: 'user' as const,
          id: '104',
          text: longLines,
          origin: { kind: 'user' as const },
          quote: { messageId: '52', author: 'bot' as const, excerpt: 'Earlier bot reply' },
          at: 1003,
        },
        expectVariant: 'og-msg-collapse__viewport--plain',
      },
      {
        label: 'non-routine system-origin message',
        item: {
          kind: 'user' as const,
          id: '105',
          text: longLines,
          origin: { kind: 'system' as const, source: 'cli-agent-watch', label: 'CLI agent: task-1' },
          at: 1004,
        },
        expectVariant: 'og-msg-collapse__viewport--markdown',
      },
      {
        label: 'notification card',
        item: {
          kind: 'notification' as const,
          id: '106',
          notificationId: 'notif-106',
          botId: 'bot-main-1',
          botName: 'Coordinator',
          title: 'Build Finished',
          message: longLines,
          at: 1005,
        },
        expectVariant: 'og-msg-collapse__viewport--markdown',
      },
    ]

    for (const c of cases) {
      // Desktop normal + read-only channel drawer
      for (const readOnly of [false, true]) {
        const desktopHtml = renderToStaticMarkup(
          createElement(BotTranscriptItem, { ...desktopBaseProps, readOnly, item: c.item }),
        )
        expect(desktopHtml, `Desktop (${readOnly ? 'drawer' : 'chat'}) ${c.label}`).toContain(
          'data-collapsible="true"',
        )
        expect(desktopHtml, `Desktop (${readOnly ? 'drawer' : 'chat'}) ${c.label}`).toContain(c.expectVariant)
        // Full text remains in DOM
        expect(desktopHtml).toContain('Line 1:')
        expect(desktopHtml).toContain('Line 24:')
        // Quote block and thinking block stay OUTSIDE the collapsible body
        const collapseIdx = desktopHtml.indexOf('data-collapsible="true"')
        if ('quote' in c.item && c.item.quote) {
          const quoteIdx = desktopHtml.indexOf('data-testid="bot-message-quote"')
          expect(quoteIdx).toBeGreaterThan(-1)
          expect(quoteIdx).toBeLessThan(collapseIdx)
        }
        if (c.item.kind === 'assistant') {
          const thinkingIdx = desktopHtml.indexOf('data-testid="bot-thinking"')
          expect(thinkingIdx).toBeGreaterThan(-1)
          expect(thinkingIdx).toBeLessThan(collapseIdx)
        }
        // Copy action still present
        expect(desktopHtml).toContain('data-testid="bot-copy-btn"')
        // Zero inline styles
        expect(desktopHtml).not.toContain(' style="')
      }

      // Remote Web
      const rwHtml = renderToStaticMarkup(
        createElement(TranscriptBubble, { ...remoteBaseProps, item: c.item }),
      )
      expect(rwHtml, `Remote Web ${c.label}`).toContain('data-collapsible="true"')
      expect(rwHtml, `Remote Web ${c.label}`).toContain(c.expectVariant)
      expect(rwHtml).toContain('Line 1:')
      expect(rwHtml).toContain('Line 24:')
      const rwCollapseIdx = rwHtml.indexOf('data-collapsible="true"')
      if ('quote' in c.item && c.item.quote) {
        const quoteIdx = rwHtml.indexOf('data-testid="bot-message-quote"')
        expect(quoteIdx).toBeGreaterThan(-1)
        expect(quoteIdx).toBeLessThan(rwCollapseIdx)
      }
      if (c.item.kind === 'assistant') {
        const thinkingIdx = rwHtml.indexOf('data-testid="bot-thinking"')
        expect(thinkingIdx).toBeGreaterThan(-1)
        expect(thinkingIdx).toBeLessThan(rwCollapseIdx)
      }
      expect(rwHtml).toContain('data-testid="bot-copy-btn"')
      expect(rwHtml).not.toContain(' style="')
    }
  })

  it('does NOT clamp tool items, approval cards, routine triggers, notices, or activity rows on Desktop and Remote Web', () => {
    const excludedItems = [
      {
        label: 'tool item',
        item: {
          kind: 'tool' as const,
          id: 'tc-99',
          messageId: '201',
          name: 'bash',
          summary: 'cat report.txt',
          input: 'cat report.txt',
          output: longLines,
          status: 'done' as const,
        },
      },
      {
        label: 'approval item',
        item: {
          kind: 'approval' as const,
          requestId: 'req-99',
          tool: 'delete_issue',
          summary: longLines,
          allowAlways: true,
          answer: 'pending' as const,
        },
      },
      {
        label: 'routine trigger',
        item: {
          kind: 'user' as const,
          id: '202',
          text: longLines,
          origin: {
            kind: 'system' as const,
            source: 'routine' as const,
            routineId: 'rt-1',
            routineName: 'Daily Audit',
            triggerKind: 'scheduled' as const,
          },
          at: 2000,
        },
      },
      {
        label: 'notice',
        item: {
          kind: 'notice' as const,
          tone: 'info' as const,
          text: longLines,
        },
      },
    ]

    for (const c of excludedItems) {
      const desktopHtml = renderToStaticMarkup(
        createElement(BotTranscriptItem, { ...desktopBaseProps, item: c.item }),
      )
      expect(desktopHtml, `Desktop ${c.label}`).not.toContain('data-collapsible="true"')
      expect(desktopHtml, `Desktop ${c.label}`).not.toContain('data-testid="bot-message-collapse-toggle"')

      const rwHtml = renderToStaticMarkup(
        createElement(TranscriptBubble, { ...remoteBaseProps, item: c.item }),
      )
      expect(rwHtml, `Remote Web ${c.label}`).not.toContain('data-collapsible="true"')
      expect(rwHtml, `Remote Web ${c.label}`).not.toContain('data-testid="bot-message-collapse-toggle"')
    }

    const rwActivity = renderToStaticMarkup(
      createElement(TranscriptActivityRow, { label: 'Working…' }),
    )
    expect(rwActivity).not.toContain('data-collapsible="true"')
  })

  it('uses CSP-safe CSS rules with 15lh cap, fade mask, focus-visible styling, and zero inline styles', () => {
    const botsCss = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'styles', 'bots.css'),
      'utf8',
    )
    const remoteCss = readFileSync(
      join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'styles.css'),
      'utf8',
    )
    const componentSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'chat', 'CollapsibleMessageBody.tsx'),
      'utf8',
    )

    for (const [label, css] of [
      ['Desktop bots.css', botsCss],
      ['Remote Web styles.css', remoteCss],
    ] as const) {
      expect(css, label).toContain('.og-msg-collapse__viewport--collapsed')
      expect(css, label).toContain('max-height: 15lh;')
      expect(css, label).toContain('mask-image:')
      expect(css, label).toContain('.og-msg-collapse__toggle:focus-visible')
    }

    expect(componentSource).not.toContain('style=')
    expect(componentSource).not.toContain('.style.')
  })

  it('signals user-initiated toggles with preserveScroll and wires preserveScrollAfterLayout across all three Bot transcript consumers (Issue #229)', () => {
    const componentSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'chat', 'CollapsibleMessageBody.tsx'),
      'utf8',
    )
    const virtualizerSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'chat', 'useTranscriptVirtualizer.ts'),
      'utf8',
    )
    const botsPaneSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'bots', 'BotsPane.tsx'),
      'utf8',
    )
    const membersViewSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'renderer', 'src', 'components', 'bots', 'BotMembersView.tsx'),
      'utf8',
    )
    const remoteAppSource = readFileSync(
      join(import.meta.dirname, '..', 'src', 'remote-web', 'src', 'App.tsx'),
      'utf8',
    )

    // CollapsibleMessageBody records user-initiated toggles in onClick and passes { preserveScroll: true }
    expect(componentSource).toContain('pendingUserToggleRef')
    expect(componentSource).toContain('{ preserveScroll: true }')
    // Virtualizer keeps preserveScrollAfterLayout optional (AgentChatView compatibility) and suppresses bottom-follow on preserveScroll
    expect(virtualizerSource).toContain('preserveScrollAfterLayout?: () => void')
    expect(virtualizerSource).toContain('preserveScrollAfterLayoutRef.current?.()')
    // All three Bot transcript consumers wire preserveScrollAfterLayout from useTranscriptAutoScroll into useTranscriptVirtualizer
    for (const [label, src] of [
      ['BotsPane.tsx', botsPaneSource],
      ['BotMembersView.tsx', membersViewSource],
      ['Remote Web App.tsx', remoteAppSource],
    ] as const) {
      const matches = src.match(/\bpreserveScrollAfterLayout\b/g) ?? []
      expect(matches.length, `${label} should destructure and pass preserveScrollAfterLayout`).toBeGreaterThanOrEqual(2)
    }
  })
})
