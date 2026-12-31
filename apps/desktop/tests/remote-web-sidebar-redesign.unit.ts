import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { defaultBotSettings } from '@shared/bots'
import type { RemoteWebBotSummary } from '@shared/remoteWeb'
import { formatBotRowFullTimestamp, formatCompactRelativeTime } from '../src/remote-web/src/sidebarTime'
import { BotRowActionMenu } from '../src/remote-web/src/components/BotRowActionMenu'
import { WorkspaceAppMenu } from '../src/remote-web/src/components/WorkspaceAppMenu'

function makeBot(overrides: Partial<RemoteWebBotSummary> = {}): RemoteWebBotSummary {
  return {
    id: 'bot-1',
    name: 'Release Assistant',
    parentBotId: null,
    groupId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    about: 'Helps ship releases',
    model: null,
    resolvedModel: null,
    reasoningEffort: 'medium',
    settings: defaultBotSettings(),
    mcpServers: [],
    hasSession: false,
    greeted: true,
    lastMessage: 'All checks passed',
    lastMessageAt: 1_700_000_000_000,
    unread: 0,
    pinned: false,
    avatarKind: 'emoji',
    avatarColor: 'blue',
    avatarEmoji: '🤖',
    avatarImageVersion: null,
    busy: false,
    compacting: false,
    waitingApproval: false,
    queuedCount: 0,
    team: {
      teamId: 'bot-1',
      memberCount: 0,
      activeMemberCount: 0,
      latestSeq: 0,
      latestEventAt: null,
      latestEventType: null,
      latestEventPreview: null,
    },
    ...overrides,
  }
}

describe('remote-web compact relative timestamp formatting', () => {
  const now = 1_750_000_000_000
  const MIN = 60_000
  const HR = 60 * MIN
  const DAY = 24 * HR

  it('formats compact units across seconds, minutes, hours, days, months, and years', () => {
    expect(formatCompactRelativeTime(now, now)).toBe('now')
    expect(formatCompactRelativeTime(now - 30_000, now)).toBe('now')
    expect(formatCompactRelativeTime(now - 59_999, now)).toBe('now')
    expect(formatCompactRelativeTime(now + 10_000, now)).toBe('now')

    expect(formatCompactRelativeTime(now - MIN, now)).toBe('1m')
    expect(formatCompactRelativeTime(now - 19 * MIN, now)).toBe('19m')
    expect(formatCompactRelativeTime(now - (59 * MIN + 50_000), now)).toBe('59m')

    expect(formatCompactRelativeTime(now - HR, now)).toBe('1h')
    expect(formatCompactRelativeTime(now - 22 * HR, now)).toBe('22h')
    expect(formatCompactRelativeTime(now - (23 * HR + 59 * MIN), now)).toBe('23h')

    expect(formatCompactRelativeTime(now - DAY, now)).toBe('1d')
    expect(formatCompactRelativeTime(now - 7 * DAY, now)).toBe('7d')
    expect(formatCompactRelativeTime(now - 29 * DAY, now)).toBe('29d')

    expect(formatCompactRelativeTime(now - 30 * DAY, now)).toBe('1mo')
    expect(formatCompactRelativeTime(now - 95 * DAY, now)).toBe('3mo')

    expect(formatCompactRelativeTime(now - 365 * DAY, now)).toBe('1y')
    expect(formatCompactRelativeTime(now - 800 * DAY, now)).toBe('2y')
  })

  it('returns empty string for invalid timestamps and formats full tooltip timestamps', () => {
    expect(formatCompactRelativeTime(Number.NaN, now)).toBe('')
    expect(formatCompactRelativeTime(Number.POSITIVE_INFINITY, now)).toBe('')
    expect(formatBotRowFullTimestamp(Number.NaN)).toBe('')

    const full = formatBotRowFullTimestamp(Date.UTC(2026, 5, 15, 14, 30))
    expect(full).toContain('2026')
    expect(full.length).toBeGreaterThan(6)
  })
})

describe('remote-web WorkspaceAppMenu SSR markup & guards', () => {
  const noop = () => {}

  it('renders grouped Workspace, Device & Display, and Session controls with active states and zero inline styles', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceAppMenu, {
        profileName: 'Work Profile',
        skillLibraryOpen: true,
        degraded: false,
        pushDeviceActive: true,
        effectiveTheme: 'dark',
        canInstall: true,
        onOpenSkillLibrary: noop,
        onCreateSection: noop,
        onOpenPush: noop,
        onToggleTheme: noop,
        onInstall: noop,
        onLogout: noop,
        onClose: noop,
      }),
    )

    expect(html).toContain('data-testid="remote-workspace-menu"')
    expect(html).toContain('data-testid="remote-profile-name"')
    expect(html).toContain('Work Profile')
    expect(html).toContain('Workspace')
    expect(html).toContain('Device &amp; Display')
    expect(html).toContain('data-testid="bots-open-skill-library"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('data-testid="bot-new-section"')
    expect(html).toContain('data-testid="remote-zoom-control"')
    expect(html).toContain('data-testid="remote-push-toggle"')
    expect(html).toContain('data-push-enabled="true"')
    expect(html).toContain('>On<')
    expect(html).toContain('data-testid="remote-theme-toggle"')
    expect(html).toContain('>Dark<')
    expect(html).toContain('data-testid="remote-install-btn"')
    expect(html).toContain('data-testid="remote-logout"')
    expect(html).not.toMatch(/\sstyle="/)
  })

  it('disables New section in degraded mode, shows Off notifications state, and hides Install app when unavailable', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceAppMenu, {
        profileName: 'Default',
        skillLibraryOpen: false,
        degraded: true,
        pushDeviceActive: false,
        effectiveTheme: 'light',
        canInstall: false,
        onOpenSkillLibrary: noop,
        onCreateSection: noop,
        onOpenPush: noop,
        onToggleTheme: noop,
        onInstall: noop,
        onLogout: noop,
        onClose: noop,
      }),
    )

    expect(html).toMatch(/disabled=""[^>]*data-testid="bot-new-section"|data-testid="bot-new-section"[^>]*disabled=""/)
    expect(html).toContain('data-push-enabled="false"')
    expect(html).toContain('>Off<')
    expect(html).toContain('>Light<')
    expect(html).not.toContain('data-testid="remote-install-btn"')
    expect(html).not.toMatch(/\sstyle="/)
  })
})

describe('remote-web BotRowActionMenu SSR markup & guards', () => {
  const noop = () => {}

  it('renders full labeled actions for top-level unread bot with team count and zero inline styles', () => {
    const bot = makeBot({
      unread: 3,
      pinned: false,
      team: {
        teamId: 'bot-1',
        memberCount: 2,
        activeMemberCount: 1,
        latestSeq: 4,
        latestEventAt: 1_700_000_000_000,
        latestEventType: null,
        latestEventPreview: null,
      },
    })
    const html = renderToStaticMarkup(
      createElement(BotRowActionMenu, {
        bot,
        degraded: false,
        onOpenChat: noop,
        onOpenTeam: noop,
        onOpenMembers: noop,
        onMarkRead: noop,
        onTogglePin: noop,
        onMoveToSection: noop,
        onEdit: noop,
        onNewConversation: noop,
        onDelete: noop,
        onClose: noop,
      }),
    )

    expect(html).toContain('data-testid="bot-row-context-menu"')
    expect(html).toContain('data-testid="bot-context-open"')
    expect(html).toContain('Team (2)')
    expect(html).toContain('data-testid="bot-context-members"')
    expect(html).toContain('Members (2)')
    expect(html).toContain('data-testid="bot-context-mark-read"')
    expect(html).toContain('Pin to top')
    expect(html).toContain('Move to section…')
    expect(html).toContain('Edit bot…')
    expect(html).toContain('New conversation…')
    expect(html).toContain('Delete bot…')
    // Destructive actions appear after the menu separator
    const sepIdx = html.indexOf('rw-menu-sep')
    expect(sepIdx).toBeGreaterThan(-1)
    expect(html.indexOf('bot-context-edit')).toBeLessThan(sepIdx)
    expect(html.indexOf('bot-context-new-conversation')).toBeGreaterThan(sepIdx)
    expect(html.indexOf('bot-context-delete')).toBeGreaterThan(sepIdx)
    expect(html).not.toMatch(/\sstyle="/)
  })

  it('enforces sub-bot, busy, unread=0, and degraded DB guards consistently', () => {
    const subBot = makeBot({
      id: 'bot-sub',
      name: 'Helper Sub',
      parentBotId: 'bot-parent',
      unread: 0,
      busy: true,
    })
    const subHtml = renderToStaticMarkup(
      createElement(BotRowActionMenu, {
        bot: subBot,
        degraded: false,
        onOpenChat: noop,
        onOpenTeam: noop,
        onOpenMembers: noop,
        onMarkRead: noop,
        onTogglePin: noop,
        onMoveToSection: noop,
        onEdit: noop,
        onNewConversation: noop,
        onDelete: noop,
        onClose: noop,
      }),
    )

    expect(subHtml).not.toContain('data-testid="bot-context-team"')
    expect(subHtml).not.toContain('data-testid="bot-context-members"')
    expect(subHtml).not.toContain('data-testid="bot-context-mark-read"')
    expect(subHtml).not.toContain('data-testid="bot-context-pin"')
    expect(subHtml).not.toContain('data-testid="bot-context-move-section"')
    expect(subHtml).toContain('Edit team member…')
    expect(subHtml).toContain('Delete team member…')
    expect(subHtml).toMatch(
      /disabled=""[^>]*data-testid="bot-context-new-conversation"|data-testid="bot-context-new-conversation"[^>]*disabled=""/,
    )

    const degradedHtml = renderToStaticMarkup(
      createElement(BotRowActionMenu, {
        bot: makeBot({ unread: 2 }),
        degraded: true,
        onOpenChat: noop,
        onOpenTeam: noop,
        onOpenMembers: noop,
        onMarkRead: noop,
        onTogglePin: noop,
        onMoveToSection: noop,
        onEdit: noop,
        onNewConversation: noop,
        onDelete: noop,
        onClose: noop,
      }),
    )
    for (const id of [
      'bot-context-mark-read',
      'bot-context-pin',
      'bot-context-move-section',
      'bot-context-edit',
      'bot-context-new-conversation',
      'bot-context-delete',
    ]) {
      expect(degradedHtml, `${id} disabled in degraded mode`).toMatch(
        new RegExp(`disabled=""[^>]*data-testid="${id}"|data-testid="${id}"[^>]*disabled=""`),
      )
    }
  })
})
