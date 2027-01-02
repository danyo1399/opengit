import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { DEFAULT_VAPID_SUBJECT, VAPID_SUBJECT_ENV_VAR } from '@shared/remoteWeb'
import type { AppSettings, UpdateState } from '@shared/types'

const updateSettingsMock = vi.fn(async (patch: Partial<AppSettings>) => {
  appStore.setState((state) => ({
    settings: { ...state.settings, ...patch },
  }))
})

const showPreferencesMock = vi.fn((section = 'general', repoPath?: string, subTab?: string | null) => {
  appStore.setState({
    preferencesSection: section,
    preferencesRepoPath: repoPath ?? null,
    preferencesSubTab: subTab ?? null,
  })
})

const appStore = createStore<{
  tabs: unknown[]
  activeTabId: string | null
  preferencesSection: string
  preferencesRepoPath: string | null
  preferencesSubTab: string | null
  settings: AppSettings
  updateState: UpdateState
  info: { version: string; platform: string }
  showPreferences: typeof showPreferencesMock
  updateSettings: typeof updateSettingsMock
}>()(() => ({
  tabs: [],
  activeTabId: null,
  preferencesSection: 'general',
  preferencesRepoPath: null,
  preferencesSubTab: null,
  settings: structuredClone(DEFAULT_SETTINGS),
  updateState: {
    status: 'idle',
    autoUpdate: true,
    receiveReleaseCandidates: false,
  },
  info: { version: '0.0.0-test', platform: 'darwin' },
  showPreferences: showPreferencesMock,
  updateSettings: updateSettingsMock,
}))

vi.mock('@renderer/api/client', () => ({
  api: {
    remoteWeb: {
      status: vi.fn(async () => ({
        enabled: false,
        running: false,
        port: 8787,
        url: 'http://127.0.0.1:8787',
        hasApiKey: false,
        activeSessionCount: 0,
      })),
      listPushDevices: vi.fn(async () => ({ configured: true, devices: [] })),
      renamePushDevice: vi.fn(),
      removePushDevice: vi.fn(),
      generateApiKey: vi.fn(),
      revokeApiKey: vi.fn(),
      signOutAll: vi.fn(),
    },
  },
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  useAppEvent: vi.fn(),
}))

const useAppMock = Object.assign(
  <T,>(selector: (state: ReturnType<typeof appStore.getState>) => T): T => selector(appStore.getState()),
  appStore,
)

vi.mock('@renderer/state/appStore', () => ({
  useApp: useAppMock,
}))

vi.mock('@renderer/state/uiStore', () => ({
  toast: vi.fn(),
}))

vi.mock('@renderer/state/actions/repository', () => ({
  copyText: vi.fn(),
}))

vi.mock('@renderer/state/actions/profiles', () => ({
  editProfile: vi.fn(),
  newProfile: vi.fn(),
  openProfileWindow: vi.fn(),
  removeProfile: vi.fn(),
  switchProfile: vi.fn(),
}))

vi.mock('@renderer/state/actions/updater', () => ({
  checkForUpdatesNow: vi.fn(),
  latestReleaseUrl: vi.fn(() => 'https://github.com/danyo1399/opengit/releases/latest'),
  openLatestRelease: vi.fn(),
  promptUpdateAction: vi.fn(),
  setAutoUpdateEnabled: vi.fn(),
  setReceiveReleaseCandidatesEnabled: vi.fn(),
}))

const { PREFERENCES_NAV, PreferencesView } = await import('@renderer/views/PreferencesView')
const { NotificationPreferences } = await import('@renderer/panels/NotificationPreferences')
const { RemoteAccessPreferences } = await import('@renderer/panels/RemoteAccessPreferences')

beforeEach(() => {
  updateSettingsMock.mockClear()
  showPreferencesMock.mockClear()
  appStore.setState({
    preferencesSection: 'general',
    preferencesRepoPath: null,
    preferencesSubTab: null,
    settings: structuredClone(DEFAULT_SETTINGS),
  })
})

describe('Preferences › Notifications architecture', () => {
  it('places Notifications directly after Bots and before Remote Access in navigation', () => {
    const ids = PREFERENCES_NAV.map((item) => item.id)
    const botsIdx = ids.indexOf('bots')
    const notificationsIdx = ids.indexOf('notifications')
    const remoteAccessIdx = ids.indexOf('remote-access')

    expect(botsIdx).toBeGreaterThan(-1)
    expect(notificationsIdx).toBe(botsIdx + 1)
    expect(remoteAccessIdx).toBe(notificationsIdx + 1)
    expect(PREFERENCES_NAV[notificationsIdx]).toEqual({ id: 'notifications', label: 'Notifications' })
  })

  it('removes System notifications from Preferences › General while keeping existing General groups', () => {
    appStore.setState({ preferencesSection: 'general' })
    const html = renderToStaticMarkup(createElement(PreferencesView))

    expect(html).toContain('data-testid="preferences-general"')
    expect(html).toContain('Startup')
    expect(html).toContain('Confirmations')
    expect(html).toContain('Live Server')
    expect(html).toContain('Updates')
    expect(html).not.toContain('System notifications')
    expect(html).not.toContain('<h2>Notifications</h2>')
    expect(html).not.toContain('preferences-system-notifications')
  })

  it('renders Preferences › Notifications with System notifications, Notification categories, Web Push readiness, VAPID subject, and enlisted devices', () => {
    appStore.setState({
      preferencesSection: 'notifications',
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        systemNotifications: true,
        notificationCategories: {
          userInitiated: false,
          botNotifications: true,
          cardReminders: true,
          routineSuccess: true,
          automatedCompletions: false,
        },
        remoteWeb: {
          ...DEFAULT_SETTINGS.remoteWeb,
          vapidSubject: 'mailto:alerts@example.com',
        },
      },
    })
    const html = renderToStaticMarkup(createElement(PreferencesView))

    expect(html).toContain('data-testid="preferences-notifications"')
    expect(html).toContain('data-testid="preferences-system-notifications"')
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('Send operating system notifications when an AI agent or agent chat completes.')
    expect(html).toContain('data-testid="notifications-categories-section"')
    expect(html).toContain('Notification categories')
    expect(html).toContain('User-initiated replies &amp; completions')
    expect(html).toContain('Explicit bot notifications')
    expect(html).toContain('Successful routine completions')
    expect(html).toContain('Successful bot-to-bot &amp; automated completions')
    expect(html).toContain('System warnings &amp; errors')
    expect(html).toContain('Always on')
    expect(html).toContain('data-testid="preferences-notif-category-user-initiated"')
    expect(html).toContain('data-testid="preferences-notif-category-bot-notifications"')
    expect(html).toContain('data-testid="preferences-notif-category-routine-success"')
    expect(html).toContain('data-testid="preferences-notif-category-automated-completions"')
    expect(html).toContain('data-testid="preferences-notif-category-warnings-errors"')
    // Warnings & errors row has no toggle switch; no internal identifiers leak into UI copy.
    expect(html).not.toContain('bot-message')
    expect(html).not.toContain('cli-agent-watch')
    expect(html).not.toContain('channel-settle')
    expect(html).not.toContain('agent-chat-complete')

    expect(html).toContain('data-testid="remote-web-push-devices-section"')
    expect(html).toContain('data-testid="remote-web-push-configured"')
    expect(html).toContain('data-testid="remote-web-vapid-subject"')
    expect(html).toContain('mailto:alerts@example.com')
    expect(html).toContain(DEFAULT_VAPID_SUBJECT)
    expect(html).toContain(VAPID_SUBJECT_ENV_VAR)
    expect(html).toContain('data-testid="remote-web-vapid-subject-apply"')
    expect(html).toContain('data-testid="remote-web-push-devices-loading"')

    // Standalone reusable panel renders default-off systemNotifications and default category toggle states.
    appStore.setState({ settings: structuredClone(DEFAULT_SETTINGS) })
    const panelHtml = renderToStaticMarkup(createElement(NotificationPreferences))
    expect(panelHtml).toContain('data-testid="preferences-notifications"')
    expect(panelHtml).toMatch(/aria-checked="false"[^>]*data-testid="preferences-system-notifications"|data-testid="preferences-system-notifications"[^>]*aria-checked="false"/)
    expect(panelHtml).toMatch(/aria-checked="true"[^>]*data-testid="preferences-notif-category-user-initiated"|data-testid="preferences-notif-category-user-initiated"[^>]*aria-checked="true"/)
    expect(panelHtml).toMatch(/aria-checked="true"[^>]*data-testid="preferences-notif-category-bot-notifications"|data-testid="preferences-notif-category-bot-notifications"[^>]*aria-checked="true"/)
    expect(panelHtml).toMatch(/aria-checked="false"[^>]*data-testid="preferences-notif-category-routine-success"|data-testid="preferences-notif-category-routine-success"[^>]*aria-checked="false"/)
    expect(panelHtml).toMatch(/aria-checked="false"[^>]*data-testid="preferences-notif-category-automated-completions"|data-testid="preferences-notif-category-automated-completions"[^>]*aria-checked="false"/)
    // Warnings & errors row renders the Always on badge without any switch control.
    const warningsSection = panelHtml.slice(panelHtml.indexOf('data-testid="preferences-notif-category-warnings-errors"'))
    const warningsRow = warningsSection.slice(0, warningsSection.indexOf('</section>'))
    expect(warningsRow).toContain('Always on')
    expect(warningsRow).not.toContain('role="switch"')
  })

  it('removes Notification devices and VAPID controls from Remote Access and renders a cross-link to Notifications', () => {
    appStore.setState({ preferencesSection: 'remote-access' })
    const html = renderToStaticMarkup(createElement(RemoteAccessPreferences))

    expect(html).toContain('data-testid="preferences-remote-access"')
    expect(html).toContain('data-testid="remote-web-security-warning"')
    expect(html).toContain('data-testid="remote-web-enabled"')
    expect(html).toContain('data-testid="remote-web-port"')
    expect(html).toContain('data-testid="remote-web-tunnel-hint"')
    expect(html).toContain('data-testid="remote-web-pwa-guidance"')
    expect(html).toContain('data-testid="remote-web-generate-key"')
    expect(html).toContain('data-testid="remote-web-sign-out-all"')

    expect(html).not.toContain('remote-web-push-devices-section')
    expect(html).not.toContain('remote-web-push-configured')
    expect(html).not.toContain('remote-web-vapid-subject')
    expect(html).not.toContain('<h2>Notification devices</h2>')

    expect(html).toContain('data-testid="remote-web-notifications-hint"')
    expect(html).toContain('data-testid="remote-web-notifications-link"')
    expect(html).toContain('Preferences › Notifications')
  })

  it('activates the Notifications section via showPreferences("notifications")', () => {
    appStore.getState().showPreferences('notifications')
    expect(appStore.getState().preferencesSection).toBe('notifications')

    const html = renderToStaticMarkup(createElement(PreferencesView))
    expect(html).toContain('data-testid="preferences-notifications"')
    expect(html).toMatch(/class="og-pref__navitem og-pref__navitem--active">Notifications<\/button>/)
  })
})
