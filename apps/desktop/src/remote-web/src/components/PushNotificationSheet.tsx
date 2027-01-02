/**
 * Remote Web "Notifications on this device" management sheet/modal.
 * Allows enabling push notifications via explicit user gesture, renaming the
 * current device, unsubscribing/re-enabling, and displays explicit guidance
 * when HTTPS, iOS Home Screen installation, browser support, or permission
 * is missing. Strictly CSP-safe (zero inline styles).
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { AlertTriangle, Bell, BellOff, BellRing, Check, LoaderCircle, Pencil, RefreshCw, Smartphone, Trash2, X } from 'lucide-react'
import { formatSessionRelativeTime } from '@shared/agentChat'
import {
  PUSH_DEVICE_NAME_MAX_CHARS,
  validatePushDeviceName,
  type RemoteWebPushDeviceSummary,
} from '@shared/remoteWeb'
import { remoteApi, remoteErrorMessage } from '../api'
import {
  detectPushCapabilities,
  enrollCurrentDevicePush,
  getBrowserPushSubscription,
  suggestCurrentDeviceName,
  unsubscribeCurrentDevicePush,
  type PushCapabilityStatus,
} from '../pushNotifications'
import { useRemoteBots } from '../store'

export function PushNotificationSheet({
  onClose,
  onDeviceChange,
}: {
  onClose: () => void
  onDeviceChange?: (device: RemoteWebPushDeviceSummary | null) => void
}) {
  const pushToast = useRemoteBots((state) => state.pushToast)

  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [supportedOnServer, setSupportedOnServer] = useState(false)
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null)
  const [device, setDevice] = useState<RemoteWebPushDeviceSummary | null>(null)
  const [cardRemindersEnabled, setCardRemindersEnabled] = useState(true)
  const [prefBusy, setPrefBusy] = useState(false)
  const [browserHasSub, setBrowserHasSub] = useState(false)
  const [capability, setCapability] = useState<PushCapabilityStatus>(() => detectPushCapabilities())

  const [deviceNameInput, setDeviceNameInput] = useState(() => suggestCurrentDeviceName())
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)

  const refreshState = useCallback(async () => {
    setLoading(true)
    setError(null)
    const cap = detectPushCapabilities()
    setCapability(cap)
    try {
      const [serverState, browserSub] = await Promise.all([
        remoteApi.getPushDeviceState(),
        cap.kind === 'available' ? getBrowserPushSubscription() : Promise.resolve(null),
      ])
      setSupportedOnServer(serverState.supported)
      setVapidPublicKey(serverState.vapidPublicKey)
      setDevice(serverState.device)
      if (typeof serverState.cardReminders === 'boolean') {
        setCardRemindersEnabled(serverState.cardReminders)
      } else {
        try {
          const prefs = await remoteApi.getPushPreferences()
          setCardRemindersEnabled(prefs.cardReminders)
        } catch {
          // Keep current default when server doesn't expose preferences.
        }
      }
      setBrowserHasSub(Boolean(browserSub))
      onDeviceChange?.(serverState.device)
      if (serverState.device) {
        setRenameDraft(serverState.device.name)
      } else {
        setDeviceNameInput((prev) => prev || suggestCurrentDeviceName())
      }
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [onDeviceChange])

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const handleEnable = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!vapidPublicKey) {
      setError('Push notifications are not configured on the desktop server.')
      return
    }
    const candidateName = deviceNameInput.trim()
    if (candidateName) {
      const check = validatePushDeviceName(candidateName)
      if (!check.ok) {
        setError(check.error)
        return
      }
    }
    setBusy(true)
    setError(null)
    try {
      const enrolled = await enrollCurrentDevicePush({
        vapidPublicKey,
        ...(candidateName ? { name: candidateName } : {}),
      })
      setDevice(enrolled)
      setBrowserHasSub(true)
      setCapability(detectPushCapabilities())
      setRenameDraft(enrolled.name)
      onDeviceChange?.(enrolled)
      pushToast('info', 'Push notifications enabled', enrolled.name)
    } catch (cause) {
      setCapability(detectPushCapabilities())
      setError(remoteErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRenameSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const check = validatePushDeviceName(renameDraft)
    if (!check.ok) {
      setRenameError(check.error)
      return
    }
    setBusy(true)
    setRenameError(null)
    try {
      const { device: updated } = await remoteApi.renamePushDevice(check.name)
      setDevice(updated)
      setRenameDraft(updated.name)
      setRenaming(false)
      onDeviceChange?.(updated)
      pushToast('info', 'Device renamed', updated.name)
    } catch (cause) {
      setRenameError(remoteErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleUnsubscribe = async () => {
    setBusy(true)
    setError(null)
    try {
      await unsubscribeCurrentDevicePush()
      setDevice(null)
      setBrowserHasSub(false)
      setRenaming(false)
      onDeviceChange?.(null)
      pushToast('info', 'Notifications disabled on this device')
    } catch (cause) {
      setError(remoteErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleToggleCardReminders = async (next: boolean) => {
    const prev = cardRemindersEnabled
    setCardRemindersEnabled(next)
    setPrefBusy(true)
    setError(null)
    try {
      const updated = await remoteApi.updatePushPreferences({ cardReminders: next })
      setCardRemindersEnabled(updated.cardReminders)
      pushToast(
        'info',
        updated.cardReminders ? 'Card due reminders enabled' : 'Card due reminders muted',
      )
    } catch (cause) {
      setCardRemindersEnabled(prev)
      setError(remoteErrorMessage(cause))
    } finally {
      setPrefBusy(false)
    }
  }

  const needsBrowserResync = Boolean(device && capability.kind === 'available' && !browserHasSub)
  const deviceMetaParts = device
    ? [device.browser, device.os, device.standalone ? 'Installed App' : 'Browser'].filter(Boolean)
    : []

  return (
    <div
      className="rw-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Notifications on this device"
      data-testid="remote-push-sheet"
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div className="rw-sheet rw-sheet--sm" onClick={(e) => e.stopPropagation()}>
        <div className="rw-sheet__head">
          <h2>Notifications on this device</h2>
          <button
            type="button"
            className="rw-icon-btn"
            aria-label="Close device notifications"
            disabled={busy}
            data-testid="remote-push-close"
            onClick={onClose}
          >
            <X className="rw-icon" aria-hidden />
          </button>
        </div>

        <div className="rw-sheet__body rw-push-sheet">
          {loading ? (
            <div className="rw-push-sheet__loading" data-testid="remote-push-loading">
              <LoaderCircle className="rw-icon rw-spin" aria-hidden />
              <span>Checking notification status…</span>
            </div>
          ) : (
            <>
              {error && (
                <div className="rw-banner rw-banner--danger" role="alert" data-testid="remote-push-error">
                  <AlertTriangle className="rw-icon" aria-hidden />
                  <span>{error}</span>
                </div>
              )}

              {capability.kind !== 'available' ? (
                <div
                  className="rw-push-unavailable"
                  data-testid="remote-push-unavailable"
                  data-reason={capability.kind}
                >
                  <div className="rw-push-unavailable__head">
                    {capability.kind === 'ios-install-required' ? (
                      <Smartphone className="rw-icon" aria-hidden />
                    ) : (
                      <BellOff className="rw-icon" aria-hidden />
                    )}
                    <strong>{capability.title}</strong>
                  </div>
                  <p className="rw-push-unavailable__copy">{capability.message}</p>
                  {device && (
                    <div className="rw-push-sheet__actions">
                      <button
                        type="button"
                        className="rw-btn rw-btn--danger rw-btn--sm"
                        disabled={busy}
                        data-testid="remote-push-unsubscribe"
                        onClick={() => void handleUnsubscribe()}
                      >
                        <Trash2 className="rw-icon-xs" aria-hidden />
                        <span>Remove server subscription</span>
                      </button>
                    </div>
                  )}
                </div>
              ) : !supportedOnServer || !vapidPublicKey ? (
                <div
                  className="rw-push-unavailable"
                  data-testid="remote-push-unavailable"
                  data-reason="server-unconfigured"
                >
                  <div className="rw-push-unavailable__head">
                    <BellOff className="rw-icon" aria-hidden />
                    <strong>Push notifications unavailable on desktop</strong>
                  </div>
                  <p className="rw-push-unavailable__copy">
                    The OpenGit desktop app could not initialize push notification keys. Check OpenGit desktop status
                    and try again.
                  </p>
                </div>
              ) : device ? (
                <div className="rw-push-enrolled" data-testid="remote-push-enrolled">
                  <div className="rw-push-enrolled__status">
                    <span
                      className={
                        needsBrowserResync
                          ? 'rw-push-badge rw-push-badge--warn'
                          : 'rw-push-badge rw-push-badge--enabled'
                      }
                      data-testid="remote-push-status-badge"
                    >
                      {needsBrowserResync ? (
                        <>
                          <AlertTriangle className="rw-icon-xs" aria-hidden />
                          <span>Needs re-sync</span>
                        </>
                      ) : (
                        <>
                          <BellRing className="rw-icon-xs" aria-hidden />
                          <span>Enabled</span>
                        </>
                      )}
                    </span>
                    {device.lastPushedAt && (
                      <span className="rw-push-enrolled__meta">
                        Last alert {formatSessionRelativeTime(device.lastPushedAt)}
                      </span>
                    )}
                  </div>

                  {needsBrowserResync && (
                    <div className="rw-banner rw-banner--warn" role="status" data-testid="remote-push-resync-notice">
                      <AlertTriangle className="rw-icon" aria-hidden />
                      <span>
                        This browser&apos;s push subscription expired or was cleared. Re-enable to keep receiving
                        background notifications.
                      </span>
                    </div>
                  )}

                  {renaming ? (
                    <form className="rw-push-rename-form" onSubmit={(e) => void handleRenameSubmit(e)}>
                      <label className="rw-field">
                        <span className="rw-field__label">Device name</span>
                        <input
                          type="text"
                          className="rw-input"
                          value={renameDraft}
                          maxLength={PUSH_DEVICE_NAME_MAX_CHARS}
                          disabled={busy}
                          autoFocus
                          data-testid="remote-push-rename-input"
                          onChange={(e) => {
                            setRenameDraft(e.target.value)
                            if (renameError) setRenameError(null)
                          }}
                        />
                      </label>
                      {renameError && (
                        <div className="rw-form-error" role="alert" data-testid="remote-push-rename-error">
                          {renameError}
                        </div>
                      )}
                      <div className="rw-push-sheet__actions">
                        <button
                          type="submit"
                          className="rw-btn rw-btn--primary rw-btn--sm"
                          disabled={busy}
                          data-testid="remote-push-rename-save"
                        >
                          <Check className="rw-icon-xs" aria-hidden />
                          <span>Save name</span>
                        </button>
                        <button
                          type="button"
                          className="rw-btn rw-btn--sm"
                          disabled={busy}
                          data-testid="remote-push-rename-cancel"
                          onClick={() => {
                            setRenaming(false)
                            setRenameDraft(device.name)
                            setRenameError(null)
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <div className="rw-push-device-card">
                      <div className="rw-push-device-card__info">
                        <strong className="rw-push-device-card__name" data-testid="remote-push-device-name">
                          {device.name}
                        </strong>
                        {deviceMetaParts.length > 0 && (
                          <span className="rw-push-device-card__meta">{deviceMetaParts.join(' · ')}</span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="rw-btn rw-btn--sm"
                        disabled={busy}
                        data-testid="remote-push-rename-btn"
                        onClick={() => {
                          setRenameDraft(device.name)
                          setRenameError(null)
                          setRenaming(true)
                        }}
                      >
                        <Pencil className="rw-icon-xs" aria-hidden />
                        <span>Rename</span>
                      </button>
                    </div>
                  )}

                  <p className="rw-push-sheet__hint">
                    Bot alerts sent with <code>notify_user</code> will push to this device even when the app is in the
                    background. Signing out automatically removes this device&apos;s subscription.
                  </p>

                  <div className="rw-push-sheet__actions">
                    {needsBrowserResync && (
                      <button
                        type="button"
                        className="rw-btn rw-btn--primary rw-btn--sm"
                        disabled={busy}
                        data-testid="remote-push-reenable"
                        onClick={() => void handleEnable()}
                      >
                        <RefreshCw className="rw-icon-xs" aria-hidden />
                        <span>Re-enable notifications</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="rw-btn rw-btn--danger rw-btn--sm"
                      disabled={busy}
                      data-testid="remote-push-unsubscribe"
                      onClick={() => void handleUnsubscribe()}
                    >
                      <BellOff className="rw-icon-xs" aria-hidden />
                      <span>Unsubscribe this device</span>
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  className="rw-push-enroll-form"
                  data-testid="remote-push-disabled"
                  onSubmit={(e) => void handleEnable(e)}
                >
                  <p className="rw-push-sheet__hint">
                    Receive browser push notifications on this device when bots send you alerts via{' '}
                    <code>notify_user</code> — even when Remote Web is closed or in the background.
                  </p>
                  <label className="rw-field">
                    <span className="rw-field__label">Device name</span>
                    <input
                      type="text"
                      className="rw-input"
                      value={deviceNameInput}
                      maxLength={PUSH_DEVICE_NAME_MAX_CHARS}
                      placeholder="e.g. Safari on iPhone"
                      disabled={busy}
                      data-testid="remote-push-name-input"
                      onChange={(e) => setDeviceNameInput(e.target.value)}
                    />
                  </label>
                  <button
                    type="submit"
                    className="rw-btn rw-btn--primary rw-btn--full"
                    disabled={busy}
                    data-testid="remote-push-enable"
                  >
                    {busy ? (
                      <>
                        <LoaderCircle className="rw-icon rw-spin" aria-hidden />
                        <span>Enabling notifications…</span>
                      </>
                    ) : (
                      <>
                        <Bell className="rw-icon" aria-hidden />
                        <span>Enable notifications on this device</span>
                      </>
                    )}
                  </button>
                </form>
              )}

              <div className="rw-push-prefs" data-testid="remote-push-preferences">
                <label className="rw-push-pref-row">
                  <span className="rw-push-pref-row__copy">
                    <strong>Card due reminders</strong>
                    <span className="rw-push-sheet__hint">
                      Receive reminders for upcoming or overdue team cards across Desktop and Remote Web push.
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={cardRemindersEnabled}
                    disabled={prefBusy}
                    data-testid="remote-push-card-reminders-toggle"
                    onChange={(e) => void handleToggleCardReminders(e.target.checked)}
                  />
                </label>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
