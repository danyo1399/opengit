import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { defaultBotSettings } from '@shared/bots'
import { AI_REASONING_EFFORTS } from '@shared/settings'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import {
  formatReasoningOptionLabel,
  isChatHeaderCollapsed,
  REMOTE_CHAT_MOBILE_BREAKPOINT_PX,
  REMOTE_CHAT_NARROW_CONTAINER_MAX_PX,
  resolveBotHeaderActivity,
} from '../src/remote-web/src/chatHeader'
import { BotOverflowSheet, type BotOverflowSheetProps } from '../src/remote-web/src/components/BotOverflowSheet'

function makeBot(overrides: Partial<RemoteWebBotSummary> = {}): RemoteWebBotSummary {
  return {
    id: 'bot-1',
    name: 'Open Git Product Owner',
    parentBotId: null,
    groupId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    about: 'Product owner assistant',
    model: null,
    resolvedModel: null,
    reasoningEffort: 'high',
    settings: defaultBotSettings(),
    mcpServers: [],
    hasSession: true,
    greeted: true,
    lastMessage: 'Roadmap updated',
    lastMessageAt: 1_700_000_000_000,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🧭',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    queuedCount: 0,
    team: {
      teamId: 'bot-1',
      memberCount: 2,
      activeMemberCount: 1,
      latestSeq: 5,
      latestEventAt: 1_700_000_000_000,
      latestEventType: null,
      latestEventPreview: null,
    },
    ...overrides,
  }
}

function makeSheetProps(overrides: Partial<BotOverflowSheetProps> = {}): BotOverflowSheetProps {
  const noop = () => {}
  return {
    bot: makeBot(),
    isSubBot: false,
    isCliBot: false,
    degraded: false,
    activeSubView: 'chat',
    teamMemberCount: 2,
    teamActiveMemberCount: 1,
    hasTeamActivity: true,
    activeTasksCount: 2,
    storedAttachmentCount: 3,
    storedKnowledgeCount: 4,
    storedRoutinesCount: 1,
    storedWorkflowsCount: 2,
    pinnedCount: 5,
    showThinkingAndTools: false,
    hiddenCount: 3,
    canCompact: true,
    canStartNewConversation: true,
    pushDeviceActive: true,
    effectiveTheme: 'dark',
    canInstall: true,
    onSelectSubView: noop,
    onOpenPinnedMessages: noop,
    onToggleTraces: noop,
    onMarkRead: noop,
    onTogglePin: noop,
    onMoveToSection: noop,
    onCompact: noop,
    onEdit: noop,
    onNewConversation: noop,
    onDelete: noop,
    onOpenPush: noop,
    onToggleTheme: noop,
    onInstall: noop,
    onLogout: noop,
    onClose: noop,
    ...overrides,
  }
}

describe('remote-web open-bot header collapse rules', () => {
  it('collapses below 768px viewport regardless of pane width', () => {
    expect(isChatHeaderCollapsed(390, 390)).toBe(true)
    expect(isChatHeaderCollapsed(REMOTE_CHAT_MOBILE_BREAKPOINT_PX - 1, 767)).toBe(true)
    expect(isChatHeaderCollapsed(700, 875)).toBe(true)
    expect(isChatHeaderCollapsed(390, null)).toBe(true)
  })

  it('collapses on desktop/tablet viewports when chat pane container width is <= 560px', () => {
    expect(isChatHeaderCollapsed(REMOTE_CHAT_MOBILE_BREAKPOINT_PX, 448)).toBe(true)
    expect(isChatHeaderCollapsed(1280, REMOTE_CHAT_NARROW_CONTAINER_MAX_PX)).toBe(true)
    expect(isChatHeaderCollapsed(1280, 533)).toBe(true)
  })

  it('keeps inline sub-view icons visible on wide desktop panes (> 560px)', () => {
    expect(isChatHeaderCollapsed(1280, REMOTE_CHAT_NARROW_CONTAINER_MAX_PX + 1)).toBe(false)
    expect(isChatHeaderCollapsed(1280, 960)).toBe(false)
    expect(isChatHeaderCollapsed(1280, null)).toBe(false)
    expect(isChatHeaderCollapsed(1280, 0)).toBe(false)
  })
})

describe('remote-web composite bot-menu activity indicator', () => {
  it('prioritizes amber active tasks over blue team activity when collapsed in chat view', () => {
    const both = resolveBotHeaderActivity({
      activeSubView: 'chat',
      activeTasksCount: 2,
      hasTeamActivity: true,
      headerCollapsed: true,
    })
    expect(both.tone).toBe('amber')
    expect(both.ariaLabel).toBe('Bot menu (2 active tasks, team activity)')

    const singleTask = resolveBotHeaderActivity({
      activeSubView: 'chat',
      activeTasksCount: 1,
      hasTeamActivity: false,
      headerCollapsed: true,
    })
    expect(singleTask.tone).toBe('amber')
    expect(singleTask.ariaLabel).toBe('Bot menu (1 active task)')
  })

  it('shows blue team activity when no active tasks exist and header is collapsed in chat view', () => {
    const teamOnly = resolveBotHeaderActivity({
      activeSubView: 'chat',
      activeTasksCount: 0,
      hasTeamActivity: true,
      headerCollapsed: true,
    })
    expect(teamOnly.tone).toBe('blue')
    expect(teamOnly.ariaLabel).toBe('Bot menu (team activity)')
  })

  it('hides indicator when wide desktop, non-chat sub-view, or no activity', () => {
    expect(
      resolveBotHeaderActivity({
        activeSubView: 'chat',
        activeTasksCount: 2,
        hasTeamActivity: true,
        headerCollapsed: false,
      }),
    ).toMatchObject({ tone: null, ariaLabel: 'Bot menu' })

    expect(
      resolveBotHeaderActivity({
        activeSubView: 'tasks',
        activeTasksCount: 2,
        hasTeamActivity: true,
        headerCollapsed: true,
      }),
    ).toMatchObject({ tone: null, ariaLabel: 'Bot menu' })

    expect(
      resolveBotHeaderActivity({
        activeSubView: 'members',
        activeTasksCount: 2,
        hasTeamActivity: true,
        headerCollapsed: true,
      }),
    ).toMatchObject({ tone: null, ariaLabel: 'Bot menu' })

    expect(
      resolveBotHeaderActivity({
        activeSubView: 'chat',
        activeTasksCount: 0,
        hasTeamActivity: false,
        headerCollapsed: true,
      }),
    ).toMatchObject({ tone: null, ariaLabel: 'Bot menu' })
  })
})

describe('remote-web compact reasoning effort labels', () => {
  it('uses concise effort labels on mobile/narrow widths and full labels on wide desktop', () => {
    expect(formatReasoningOptionLabel('off', true)).toBe('Effort: Off')
    expect(formatReasoningOptionLabel('minimal', true)).toBe('Effort: Min')
    expect(formatReasoningOptionLabel('low', true)).toBe('Effort: Low')
    expect(formatReasoningOptionLabel('medium', true)).toBe('Effort: Med')
    expect(formatReasoningOptionLabel('high', true)).toBe('Effort: High')
    expect(formatReasoningOptionLabel('xhigh', true)).toBe('Effort: X-High')
    expect(formatReasoningOptionLabel('max', true)).toBe('Effort: Max')

    expect(formatReasoningOptionLabel('medium', false)).toBe('Reasoning: Medium')
    expect(formatReasoningOptionLabel('xhigh', false)).toBe('Reasoning: Extra high')

    for (const effort of AI_REASONING_EFFORTS) {
      expect(formatReasoningOptionLabel(effort, true).length).toBeLessThan(
        formatReasoningOptionLabel(effort, false).length,
      )
    }
  })
})

describe('remote-web BotOverflowSheet SSR markup, grouping & guards', () => {
  it('renders Views grid, Chat & Bot, and Device & App groups in order with live indicators and zero inline styles', () => {
    const html = renderToStaticMarkup(
      createElement(
        BotOverflowSheet,
        makeSheetProps({
          bot: makeBot({ unread: 4, pinned: false }),
          activeSubView: 'knowledge',
        }),
      ),
    )

    expect(html).toContain('data-testid="bot-overflow-sheet"')
    expect(html).toContain('data-testid="bot-overflow-group-views"')
    expect(html).toContain('data-testid="bot-overflow-views-grid"')
    expect(html).toContain('data-testid="bot-overflow-group-chat"')
    expect(html).toContain('data-testid="bot-overflow-group-device"')

    // Group order: Views -> Chat & Bot -> Device & App
    const viewsIdx = html.indexOf('bot-overflow-group-views')
    const chatIdx = html.indexOf('bot-overflow-group-chat')
    const deviceIdx = html.indexOf('bot-overflow-group-device')
    expect(viewsIdx).toBeGreaterThan(-1)
    expect(chatIdx).toBeGreaterThan(viewsIdx)
    expect(deviceIdx).toBeGreaterThan(chatIdx)

    // Views tiles, counts, active state, live indicators
    expect(html).toContain('data-testid="bot-menu-team"')
    expect(html).toContain('data-testid="bot-menu-team-activity-dot"')
    expect(html).toContain('data-testid="bot-menu-members"')
    expect(html).toContain('data-testid="bot-menu-tasks"')
    expect(html).toContain('data-testid="bot-menu-tasks-active-pill"')
    expect(html).toContain('2 active')
    expect(html).toContain('data-testid="bot-menu-attachments"')
    expect(html).toContain('data-testid="bot-menu-knowledge"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('data-testid="bot-menu-routines"')
    expect(html).toContain('data-testid="bot-menu-workflows"')
    expect(html).toContain('data-testid="bot-menu-pins"')

    // Chat & Bot order: traces -> mark read -> pin -> move -> compact -> edit -> divider -> new conv -> delete
    const tracesIdx = html.indexOf('data-testid="bot-toggle-traces"')
    const markReadIdx = html.indexOf('data-testid="bot-menu-mark-read"')
    const pinIdx = html.indexOf('data-testid="bot-menu-pin"')
    const moveIdx = html.indexOf('data-testid="bot-menu-move-section"')
    const compactIdx = html.indexOf('data-testid="bot-menu-compact"')
    const editIdx = html.indexOf('data-testid="bot-edit"')
    const newConvIdx = html.indexOf('data-testid="bot-menu-new-conversation"')
    const deleteIdx = html.indexOf('data-testid="bot-delete"')
    expect(tracesIdx).toBeLessThan(markReadIdx)
    expect(markReadIdx).toBeLessThan(pinIdx)
    expect(pinIdx).toBeLessThan(moveIdx)
    expect(moveIdx).toBeLessThan(compactIdx)
    expect(compactIdx).toBeLessThan(editIdx)
    expect(editIdx).toBeLessThan(newConvIdx)
    expect(newConvIdx).toBeLessThan(deleteIdx)
    expect(html).toContain('Show thinking &amp; tool calls (3)')

    // Device & App controls & parity (Zoom, Notifications On/Off, Theme, Install, Sign out)
    expect(html).toContain('data-testid="remote-zoom-control"')
    expect(html).toContain('data-testid="bot-menu-push"')
    expect(html).toContain('data-push-enabled="true"')
    expect(html).toContain('data-testid="bot-menu-push-status"')
    expect(html).toContain('>On<')
    expect(html).toContain('data-testid="bot-menu-theme"')
    expect(html).toContain('data-testid="bot-menu-theme-state"')
    expect(html).toContain('>Dark<')
    expect(html).toContain('data-testid="bot-menu-install"')
    expect(html).toContain('data-testid="bot-menu-logout"')
    expect(html).toContain('Sign out')

    // Strict CSP: zero inline styles
    expect(html).not.toMatch(/\sstyle="/)
  })

  it('enforces sub-bot exclusions, unread=0 hiding, CLI compact copy, and degraded-DB guards', () => {
    const subHtml = renderToStaticMarkup(
      createElement(
        BotOverflowSheet,
        makeSheetProps({
          bot: makeBot({ id: 'bot-sub', name: 'Worker Sub', parentBotId: 'bot-1', unread: 0 }),
          isSubBot: true,
          isCliBot: true,
          degraded: false,
          activeTasksCount: 0,
          hasTeamActivity: false,
          pushDeviceActive: false,
          effectiveTheme: 'light',
          canInstall: false,
          showThinkingAndTools: true,
        }),
      ),
    )

    expect(subHtml).not.toContain('data-testid="bot-menu-team"')
    expect(subHtml).not.toContain('data-testid="bot-menu-members"')
    expect(subHtml).not.toContain('data-testid="bot-menu-pin"')
    expect(subHtml).not.toContain('data-testid="bot-menu-move-section"')
    expect(subHtml).not.toContain('data-testid="bot-menu-mark-read"')
    expect(subHtml).not.toContain('data-testid="bot-menu-install"')
    expect(subHtml).not.toContain('data-testid="bot-menu-tasks-active-pill"')
    expect(subHtml).toContain('Hide thinking &amp; tool calls')
    expect(subHtml).toContain('Compact conversation<')
    expect(subHtml).toContain('Edit team member…')
    expect(subHtml).toContain('Delete team member…')
    expect(subHtml).toContain('data-push-enabled="false"')
    expect(subHtml).toContain('>Off<')
    expect(subHtml).toContain('>Light<')
    expect(subHtml).not.toMatch(/\sstyle="/)

    const degradedHtml = renderToStaticMarkup(
      createElement(
        BotOverflowSheet,
        makeSheetProps({
          bot: makeBot({ unread: 2 }),
          degraded: true,
          canCompact: true,
          canStartNewConversation: true,
        }),
      ),
    )

    for (const id of [
      'bot-menu-mark-read',
      'bot-menu-pin',
      'bot-menu-move-section',
      'bot-menu-compact',
      'bot-edit',
      'bot-menu-new-conversation',
      'bot-delete',
    ]) {
      expect(degradedHtml, `${id} disabled in degraded mode`).toMatch(
        new RegExp(`disabled=""[^>]*data-testid="${id}"|data-testid="${id}"[^>]*disabled=""`),
      )
    }
  })
})
