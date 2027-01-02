/**
 * Preferences › Notifications section: controls desktop OS notifications,
 * Web Push delivery readiness, optional VAPID contact subject override,
 * and enlisted Remote Web push notification devices for the active profile.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Bell, Check, Pencil, Smartphone, Trash2, X } from 'lucide-react'
import { normalizeNotificationCategorySettings } from '@shared/notifications'
import {
  DEFAULT_VAPID_SUBJECT,
  PUSH_DEVICE_NAME_MAX_CHARS,
  VAPID_SUBJECT_ENV_VAR,
  VAPID_SUBJECT_MAX_CHARS,
  validatePushDeviceName,
  validateVapidSubject,
  vapidSubjectError,
  type RemoteWebPushDeviceSummary,
} from '@shared/remoteWeb'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { Button } from '@renderer/ui/Button'
import { Toggle } from '@renderer/ui/Field'
import { confirm } from '@renderer/ui/confirm'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'

export function NotificationPreferences() {
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)

  const [vapidSubjectInput, setVapidSubjectInput] = useState(() => settings.remoteWeb?.vapidSubject ?? '')
  const [vapidSubjectFieldError, setVapidSubjectFieldError] = useState<string | null>(null)
  const [vapidBusy, setVapidBusy] = useState(false)
  const [pushConfigured, setPushConfigured] = useState<boolean | null>(null)
  const [pushDevices, setPushDevices] = useState<RemoteWebPushDeviceSummary[]>([])
  const [pushLoading, setPushLoading] = useState(true)
  const [pushError, setPushError] = useState<string | null>(null)
  const [pushActionBusyId, setPushActionBusyId] = useState<string | null>(null)
  const [renamingDeviceId, setRenamingDeviceId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)

  const loadPushDevices = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setPushLoading(true)
    setPushError(null)
    try {
      const result = await api.remoteWeb.listPushDevices()
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setPushConfigured(result.configured)
      setPushDevices(result.devices)
    } catch (cause) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return
      setPushError(errorMessage(cause))
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setPushLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    setVapidSubjectInput(settings.remoteWeb?.vapidSubject ?? '')
  }, [settings.remoteWeb?.vapidSubject])

  useEffect(() => {
    mountedRef.current = true
    void loadPushDevices()
    return () => {
      mountedRef.current = false
    }
  }, [loadPushDevices])

  useAppEvent('remoteWeb:pushDevices', (next) => {
    loadSeqRef.current += 1
    setPushConfigured(next.configured)
    setPushDevices(next.devices)
    setPushLoading(false)
    setPushError(null)
    if (renamingDeviceId && !next.devices.some((d) => d.id === renamingDeviceId)) {
      setRenamingDeviceId(null)
      setRenameDraft('')
      setRenameError(null)
    }
  })

  const configuredVapidSubject = settings.remoteWeb?.vapidSubject ?? ''
  const categories = normalizeNotificationCategorySettings(settings.notificationCategories)

  const handleApplyVapidSubject = async () => {
    const trimmed = vapidSubjectInput.trim()
    const err = vapidSubjectError(trimmed)
    if (err) {
      setVapidSubjectFieldError(err)
      return
    }
    const normalized = trimmed ? (validateVapidSubject(trimmed) as { ok: true; subject: string }).subject : ''
    setVapidSubjectFieldError(null)
    if (normalized === configuredVapidSubject) return
    setVapidBusy(true)
    try {
      await updateSettings({ remoteWeb: { vapidSubject: normalized } })
      toast(
        'info',
        normalized ? 'Updated Web Push VAPID contact subject' : 'Reset Web Push VAPID contact subject to default',
      )
    } catch (cause) {
      toast('error', 'Could not update VAPID contact subject', errorMessage(cause))
    } finally {
      if (mountedRef.current) setVapidBusy(false)
    }
  }

  const handleStartRenameDevice = (device: RemoteWebPushDeviceSummary) => {
    setRenamingDeviceId(device.id)
    setRenameDraft(device.name)
    setRenameError(null)
  }

  const handleCancelRenameDevice = () => {
    setRenamingDeviceId(null)
    setRenameDraft('')
    setRenameError(null)
  }

  const handleCommitRenameDevice = async (deviceId: string) => {
    const check = validatePushDeviceName(renameDraft)
    if (!check.ok) {
      setRenameError(check.error)
      return
    }
    setPushActionBusyId(deviceId)
    setRenameError(null)
    try {
      const updated = await api.remoteWeb.renamePushDevice(deviceId, check.name)
      if (!mountedRef.current) return
      setPushDevices((prev) => prev.map((item) => (item.id === updated.id ? updated : item)))
      setRenamingDeviceId(null)
      setRenameDraft('')
      toast('info', `Renamed device to "${updated.name}"`)
    } catch (cause) {
      if (mountedRef.current) setRenameError(errorMessage(cause))
    } finally {
      if (mountedRef.current) setPushActionBusyId(null)
    }
  }

  const handleRemoveDevice = async (device: RemoteWebPushDeviceSummary) => {
    const ok = await confirm({
      title: `Unsubscribe "${device.name}"?`,
      description:
        'This device will stop receiving Web Push notifications from bots. You can re-enable notifications from Remote Web on that device later.',
      confirmLabel: 'Unsubscribe device',
      danger: true,
    })
    if (!ok || !mountedRef.current) return
    setPushActionBusyId(device.id)
    try {
      const next = await api.remoteWeb.removePushDevice(device.id)
      if (!mountedRef.current) return
      setPushConfigured(next.configured)
      setPushDevices(next.devices)
      toast('info', `Unsubscribed "${device.name}"`)
    } catch (cause) {
      toast('error', 'Could not unsubscribe device', errorMessage(cause))
    } finally {
      if (mountedRef.current) setPushActionBusyId(null)
    }
  }

  return (
    <div className="og-pref__page" data-testid="preferences-notifications">
      <h1>Notifications</h1>
      <p>
        Configure desktop operating system alerts and Remote Web push notification delivery for the active profile.
      </p>

      <section className="og-pref__group" data-testid="notifications-system-section">
        <h2>Desktop notifications</h2>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>System notifications</div>
            <div className="og-hint">
              Send operating system notifications when an AI agent or agent chat completes.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={settings.systemNotifications}
              label="System notifications"
              testId="preferences-system-notifications"
              onChange={(systemNotifications) => void updateSettings({ systemNotifications })}
            />
          </div>
        </div>
      </section>

      <section className="og-pref__group" data-testid="notifications-categories-section">
        <h2>Notification categories</h2>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>User-initiated replies &amp; completions</div>
            <div className="og-hint">
              Replies to your bot messages, manual routine runs, Agent Chat sessions, and CLI agents you started.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={categories.userInitiated}
              label="User-initiated replies and completions"
              testId="preferences-notif-category-user-initiated"
              onChange={(userInitiated) => void updateSettings({ notificationCategories: { userInitiated } })}
            />
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Explicit bot notifications</div>
            <div className="og-hint">
              Alerts a bot explicitly sends to you. Also controls Remote Web push delivery for those alerts; in-chat
              notification cards remain in the bot transcript.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={categories.botNotifications}
              label="Explicit bot notifications"
              testId="preferences-notif-category-bot-notifications"
              onChange={(botNotifications) => void updateSettings({ notificationCategories: { botNotifications } })}
            />
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Card due reminders</div>
            <div className="og-hint">
              Due-date reminders on team cards. Controls Notification Center entries, desktop notifications, and Remote
              Web push alerts.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={categories.cardReminders}
              label="Card due reminders"
              testId="preferences-notif-category-card-reminders"
              onChange={(cardReminders) => void updateSettings({ notificationCategories: { cardReminders } })}
            />
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Successful routine completions</div>
            <div className="og-hint">
              Completed scheduled routine runs. Off by default while routine history and bot transcripts remain
              available.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={categories.routineSuccess}
              label="Successful routine completions"
              testId="preferences-notif-category-routine-success"
              onChange={(routineSuccess) => void updateSettings({ notificationCategories: { routineSuccess } })}
            />
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Successful bot-to-bot &amp; automated completions</div>
            <div className="og-hint">
              Completed bot-to-bot or team replies, background-job or watch wakes, and bot-launched CLI agents. Off
              by default while transcripts and activity remain available.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={categories.automatedCompletions}
              label="Successful bot-to-bot and automated completions"
              testId="preferences-notif-category-automated-completions"
              onChange={(automatedCompletions) =>
                void updateSettings({ notificationCategories: { automatedCompletions } })
              }
            />
          </div>
        </div>

        <div className="og-pref__row" data-testid="preferences-notif-category-warnings-errors">
          <div className="og-pref__label">
            <div>System warnings &amp; errors</div>
            <div className="og-hint">
              Failed agent or bot runs, final routine failures, and database recovery or degraded-mode alerts are
              always recorded for safety.
            </div>
          </div>
          <div className="og-pref__control">
            <span
              className="og-pref__badge og-pref__badge--always-on"
              data-testid="preferences-notif-category-warnings-errors-badge"
            >
              Always on
            </span>
          </div>
        </div>
      </section>

      <section className="og-pref__group" data-testid="remote-web-push-devices-section">
        <h2>Web Push &amp; notification devices</h2>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Web Push delivery</div>
            <div className="og-hint" data-testid="remote-web-push-status-hint">
              {pushConfigured === false
                ? 'Web Push keys are unavailable while the profile database is degraded.'
                : 'VAPID keys are managed automatically per profile. Background browser push requires opening Remote Web over HTTPS (or localhost); on iOS, install Remote Web to the Home Screen first, then enable Notifications on this device in Remote Web.'}
            </div>
          </div>
          <div className="og-pref__control">
            <span
              className={cx(
                'og-remote-access__badge',
                pushConfigured === false
                  ? 'og-remote-access__badge--error'
                  : 'og-remote-access__badge--running',
              )}
              data-testid="remote-web-push-configured"
            >
              {pushConfigured === false ? 'Unavailable' : 'Ready'}
            </span>
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>VAPID contact subject</div>
            <div className="og-hint">
              Optional RFC 8292 contact URI (<code>mailto:</code> or <code>https:</code>) sent in Web Push JWTs. Leave
              blank to use <code>{DEFAULT_VAPID_SUBJECT}</code> (or set <code>{VAPID_SUBJECT_ENV_VAR}</code>).
            </div>
            {vapidSubjectFieldError && (
              <div
                className="og-remote-access__field-error"
                role="alert"
                data-testid="remote-web-vapid-subject-error"
              >
                {vapidSubjectFieldError}
              </div>
            )}
          </div>
          <div className="og-pref__control">
            <div className="og-pref__inline">
              <input
                type="text"
                className="og-input og-remote-access__vapid-subject-input"
                aria-label="VAPID contact subject"
                placeholder={DEFAULT_VAPID_SUBJECT}
                maxLength={VAPID_SUBJECT_MAX_CHARS}
                data-testid="remote-web-vapid-subject"
                value={vapidSubjectInput}
                disabled={vapidBusy}
                onChange={(event) => {
                  setVapidSubjectInput(event.target.value)
                  if (vapidSubjectFieldError) setVapidSubjectFieldError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void handleApplyVapidSubject()
                }}
              />
              <Button
                size="sm"
                disabled={vapidBusy || vapidSubjectInput.trim() === configuredVapidSubject}
                data-testid="remote-web-vapid-subject-apply"
                onClick={() => void handleApplyVapidSubject()}
              >
                Apply
              </Button>
            </div>
          </div>
        </div>

        <div className="og-pref__row og-pref__row--stack">
          <div className="og-pref__label">
            <div>Enlisted devices</div>
            <div className="og-hint">
              Devices subscribed to receive <code>notify_user</code> alerts from bots. Signing out a device or signing
              out all devices removes its push subscription.
            </div>
          </div>

          {pushLoading ? (
            <div className="og-remote-access__devices-state" data-testid="remote-web-push-devices-loading">
              Loading notification devices…
            </div>
          ) : pushError ? (
            <div className="og-remote-access__devices-error" role="alert" data-testid="remote-web-push-devices-error">
              <AlertTriangle size={14} aria-hidden />
              <span>{pushError}</span>
              <Button size="sm" onClick={() => void loadPushDevices()} data-testid="remote-web-push-devices-retry">
                Retry
              </Button>
            </div>
          ) : pushDevices.length === 0 ? (
            <div className="og-remote-access__devices-empty" data-testid="remote-web-push-devices-empty">
              <Bell size={15} aria-hidden />
              <span>
                No notification devices enlisted yet. Open Remote Web on a device and click the bell button (
                <strong>Notifications on this device</strong>) to subscribe.
              </span>
            </div>
          ) : (
            <ul className="og-remote-access__devices" data-testid="remote-web-push-devices-list">
              {pushDevices.map((device) => {
                const isRenaming = renamingDeviceId === device.id
                const isBusy = pushActionBusyId === device.id
                const platformBits = [device.browser, device.os, device.standalone ? 'Installed App' : 'Browser'].filter(
                  Boolean,
                )
                return (
                  <li
                    key={device.id}
                    className="og-remote-access__device-row"
                    data-testid="remote-web-push-device"
                    data-device-id={device.id}
                  >
                    <div className="og-remote-access__device-main">
                      {isRenaming ? (
                        <div className="og-remote-access__device-rename">
                          <input
                            type="text"
                            className="og-input og-remote-access__device-rename-input"
                            aria-label="Device name"
                            value={renameDraft}
                            maxLength={PUSH_DEVICE_NAME_MAX_CHARS}
                            disabled={isBusy}
                            autoFocus
                            data-testid="remote-web-push-device-rename-input"
                            onChange={(e) => {
                              setRenameDraft(e.target.value)
                              if (renameError) setRenameError(null)
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                void handleCommitRenameDevice(device.id)
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                handleCancelRenameDevice()
                              }
                            }}
                          />
                          <Button
                            size="sm"
                            variant="primary"
                            icon={Check}
                            disabled={isBusy}
                            data-testid="remote-web-push-device-rename-save"
                            onClick={() => void handleCommitRenameDevice(device.id)}
                          >
                            Save
                          </Button>
                          <Button
                            size="sm"
                            icon={X}
                            disabled={isBusy}
                            data-testid="remote-web-push-device-rename-cancel"
                            onClick={handleCancelRenameDevice}
                          >
                            Cancel
                          </Button>
                          {renameError && (
                            <div
                              className="og-remote-access__field-error"
                              role="alert"
                              data-testid="remote-web-push-device-rename-error"
                            >
                              {renameError}
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div className="og-remote-access__device-head">
                            {device.standalone ? (
                              <Smartphone size={14} className="og-remote-access__device-icon" aria-hidden />
                            ) : (
                              <Bell size={14} className="og-remote-access__device-icon" aria-hidden />
                            )}
                            <strong className="og-remote-access__device-name" data-testid="remote-web-push-device-name">
                              {device.name}
                            </strong>
                            <span
                              className={cx(
                                'og-remote-access__badge',
                                device.enabled
                                  ? 'og-remote-access__badge--running'
                                  : 'og-remote-access__badge--stopped',
                              )}
                              data-testid="remote-web-push-device-status"
                            >
                              {device.enabled ? 'Enabled' : 'Disabled'}
                            </span>
                          </div>
                          <div className="og-remote-access__device-meta">
                            {platformBits.length > 0 && <span>{platformBits.join(' · ')}</span>}
                            <span title={fullDateTime(device.createdAt)}>
                              Added {relativeTime(device.createdAt)}
                            </span>
                            <span title={fullDateTime(device.lastSeenAt)}>
                              Seen {relativeTime(device.lastSeenAt)}
                            </span>
                            {device.lastPushedAt ? (
                              <span title={fullDateTime(device.lastPushedAt)}>
                                Last push {relativeTime(device.lastPushedAt)}
                              </span>
                            ) : (
                              <span>No pushes yet</span>
                            )}
                          </div>
                          {device.lastError && (
                            <div
                              className="og-remote-access__device-warning"
                              data-testid="remote-web-push-device-error"
                            >
                              <AlertTriangle size={12} aria-hidden />
                              <span>Last delivery issue: {device.lastError}</span>
                            </div>
                          )}
                        </>
                      )}
                    </div>

                    {!isRenaming && (
                      <div className="og-remote-access__device-actions">
                        <Button
                          size="sm"
                          icon={Pencil}
                          disabled={isBusy}
                          data-testid="remote-web-push-device-rename"
                          onClick={() => handleStartRenameDevice(device)}
                        >
                          Rename
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Trash2}
                          disabled={isBusy}
                          data-testid="remote-web-push-device-remove"
                          onClick={() => void handleRemoveDevice(device)}
                        >
                          Unsubscribe
                        </Button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>
    </div>
  )
}
