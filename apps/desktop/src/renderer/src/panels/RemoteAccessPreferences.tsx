/**
 * Preferences › Remote Access section: controls the built-in loopback-only
 * remote web server for the AI Bots panel, single revocable profile API key
 * (show-once), active session revocation, and Cloudflare Tunnel guidance.
 */
import { useEffect, useState } from 'react'
import { Copy, KeyRound, LogOut, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react'
import {
  REMOTE_WEB_DEFAULT_PORT,
  REMOTE_WEB_HOST,
  normalizeRemoteWebPort,
  remoteWebPortError,
  type RemoteWebStatus,
} from '@shared/remoteWeb'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { copyText } from '@renderer/state/actions/repository'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { Toggle } from '@renderer/ui/Field'
import { Banner } from '@renderer/ui/Misc'
import { confirm } from '@renderer/ui/confirm'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'

export function RemoteAccessPreferences() {
  const settings = useApp((state) => state.settings)
  const updateSettings = useApp((state) => state.updateSettings)
  const showPreferences = useApp((state) => state.showPreferences)

  const [status, setStatus] = useState<RemoteWebStatus | null>(null)
  const [portInput, setPortInput] = useState(() => String(settings.remoteWeb?.port ?? REMOTE_WEB_DEFAULT_PORT))
  const [portError, setPortError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [revealedKey, setRevealedKey] = useState<string | null>(null)

  useEffect(() => {
    setPortInput(String(settings.remoteWeb?.port ?? REMOTE_WEB_DEFAULT_PORT))
  }, [settings.remoteWeb?.port])

  useEffect(() => {
    let active = true
    void api.remoteWeb
      .status()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch((cause) => {
        if (active) toast('error', 'Could not load Remote Access status', errorMessage(cause))
      })
    return () => {
      active = false
    }
  }, [])

  useAppEvent('remoteWeb:status', (next) => {
    setStatus(next)
  })

  const enabled = settings.remoteWeb?.enabled ?? false
  const configuredPort = settings.remoteWeb?.port ?? REMOTE_WEB_DEFAULT_PORT
  const displayPort = status?.port ?? configuredPort
  const localUrl = status?.url ?? `http://${REMOTE_WEB_HOST}:${displayPort}`
  const tunnelCommand = `cloudflared tunnel --url http://${REMOTE_WEB_HOST}:${displayPort}`

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setBusy(true)
    try {
      await updateSettings({ remoteWeb: { enabled: nextEnabled, port: configuredPort } })
      const fresh = await api.remoteWeb.status()
      setStatus(fresh)
    } catch (cause) {
      toast('error', 'Could not update Remote Access', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleApplyPort = async () => {
    const err = remoteWebPortError(portInput)
    if (err) {
      setPortError(err)
      return
    }
    const nextPort = normalizeRemoteWebPort(portInput, configuredPort)
    setPortError(null)
    if (nextPort === configuredPort && !status?.error) return
    setBusy(true)
    try {
      await updateSettings({ remoteWeb: { enabled, port: nextPort } })
      const fresh = await api.remoteWeb.status()
      setStatus(fresh)
      toast('info', `Remote Access port set to ${nextPort}`)
    } catch (cause) {
      toast('error', 'Could not update port', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleGenerateKey = async () => {
    if (status?.hasApiKey) {
      const ok = await confirm({
        title: 'Regenerate API key?',
        description:
          'Generating a new API key immediately invalidates the current key and signs out all connected remote devices.',
        confirmLabel: 'Regenerate key',
        danger: true,
      })
      if (!ok) return
    }
    setBusy(true)
    try {
      const result = await api.remoteWeb.generateApiKey()
      setStatus(result.status)
      setRevealedKey(result.apiKey)
      toast('info', status?.hasApiKey ? 'New API key generated' : 'API key generated')
    } catch (cause) {
      toast('error', 'Could not generate API key', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleRevokeKey = async () => {
    const ok = await confirm({
      title: 'Revoke API key?',
      description:
        'Remote clients will no longer be able to sign in and all currently signed-in devices will be disconnected immediately.',
      confirmLabel: 'Revoke key',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      const next = await api.remoteWeb.revokeApiKey()
      setStatus(next)
      setRevealedKey(null)
      toast('info', 'API key revoked and all remote sessions ended')
    } catch (cause) {
      toast('error', 'Could not revoke API key', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const handleSignOutAll = async () => {
    const ok = await confirm({
      title: 'Sign out all remote devices?',
      description:
        'All active remote web sessions will be terminated immediately. Your existing API key remains valid for signing back in.',
      confirmLabel: 'Sign out all devices',
      danger: true,
    })
    if (!ok) return
    setBusy(true)
    try {
      const next = await api.remoteWeb.signOutAll()
      setStatus(next)
      toast('info', 'Signed out all remote devices')
    } catch (cause) {
      toast('error', 'Could not sign out remote devices', errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const statusTone = status?.error ? 'error' : status?.running ? 'running' : 'stopped'
  const statusText = status?.error ? 'Error' : status?.running ? 'Running' : 'Stopped'
  const activeSessionCount = status?.activeSessionCount ?? 0

  return (
    <div className="og-pref__page" data-testid="preferences-remote-access">
      <h1>Remote Access</h1>
      <p>
        Serve a mobile-friendly web interface for the active profile&apos;s Bots panel on loopback (
        <code>127.0.0.1</code>). Expose it remotely over HTTPS using Cloudflare Tunnel or another reverse proxy.
      </p>

      <Banner tone="warning" icon={ShieldAlert} testId="remote-web-security-warning" className="og-remote-access__warning">
        <strong>Remote clients can control bots with local tool access.</strong> Only expose this server through an
        authenticated HTTPS tunnel (such as Cloudflare Tunnel + Cloudflare Access). Never forward this port directly to
        the internet or serve it over unencrypted HTTP.
      </Banner>

      <section className="og-pref__group">
        <h2>Web server</h2>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Enable remote web server</div>
            <div className="og-hint">
              Listens only on <code>{REMOTE_WEB_HOST}</code> while this OpenGit profile is running. Off by default.
            </div>
          </div>
          <div className="og-pref__control">
            <Toggle
              checked={enabled}
              disabled={busy}
              label="Enable remote web server"
              testId="remote-web-enabled"
              onChange={(checked) => void handleToggleEnabled(checked)}
            />
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Port</div>
            <div className="og-hint">Loopback TCP port (default {REMOTE_WEB_DEFAULT_PORT}).</div>
            {portError && (
              <div className="og-remote-access__field-error" role="alert" data-testid="remote-web-port-error">
                {portError}
              </div>
            )}
          </div>
          <div className="og-pref__control">
            <div className="og-pref__inline">
              <input
                type="number"
                min={1}
                max={65535}
                className="og-input og-remote-access__port-input"
                aria-label="Remote web server port"
                data-testid="remote-web-port"
                value={portInput}
                disabled={busy}
                onChange={(event) => {
                  setPortInput(event.target.value)
                  if (portError) setPortError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void handleApplyPort()
                }}
              />
              <Button
                size="sm"
                disabled={busy || (portInput.trim() === String(configuredPort) && !status?.error)}
                data-testid="remote-web-port-apply"
                onClick={() => void handleApplyPort()}
              >
                Apply
              </Button>
            </div>
          </div>
        </div>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Status</div>
            {status?.error ? (
              <div className="og-remote-access__field-error" role="alert" data-testid="remote-web-error">
                {status.error}
              </div>
            ) : status?.running ? (
              <div className="og-hint">
                Listening on <code>{localUrl}</code>
              </div>
            ) : (
              <div className="og-hint">Server is stopped.</div>
            )}
          </div>
          <div className="og-pref__control">
            <div className="og-pref__inline">
              <span
                className={cx('og-remote-access__badge', `og-remote-access__badge--${statusTone}`)}
                data-testid="remote-web-status"
                data-status={statusTone}
              >
                {statusText}
              </span>
              {status?.running && (
                <Button
                  size="sm"
                  icon={Copy}
                  data-testid="remote-web-copy-url"
                  onClick={() => void copyText(localUrl, `Copied ${localUrl}`)}
                >
                  Copy URL
                </Button>
              )}
            </div>
          </div>
        </div>

        <div className="og-pref__row og-pref__row--stack">
          <div className="og-pref__label">
            <div>Cloudflare Tunnel setup</div>
            <div className="og-hint">
              Point a Cloudflare Tunnel (or reverse proxy with HTTPS) at <code>{localUrl}</code>. Add a Cloudflare
              Access policy in front of the hostname for defense in depth.
            </div>
          </div>
          <div className="og-remote-access__code-row">
            <code className="og-remote-access__code selectable" data-testid="remote-web-tunnel-hint">
              {tunnelCommand}
            </code>
            <IconButton
              icon={Copy}
              label="Copy tunnel command"
              tip="Copy command"
              size="sm"
              onClick={() => void copyText(tunnelCommand, 'Copied Cloudflare Tunnel command')}
            />
          </div>
        </div>

        <div className="og-pref__row og-pref__row--stack" data-testid="remote-web-pwa-guidance">
          <div className="og-pref__label">
            <div>Install as an app (PWA)</div>
            <div className="og-hint">
              Open your HTTPS tunnel URL in a supported browser to install OpenGit Bots as a standalone app (Chrome or
              Edge install prompt, macOS Safari <strong>Add to Dock</strong>, or iOS Safari{' '}
              <strong>Share › Add to Home Screen</strong>). Service worker installation requires HTTPS (or{' '}
              <code>localhost</code> / <code>127.0.0.1</code>) and caches only the static UI shell — API keys, session
              cookies, transcripts, and attachments are never cached, and OpenGit desktop must remain running.
            </div>
          </div>
        </div>
      </section>

      <section className="og-pref__group">
        <h2>API key &amp; sessions</h2>

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>API key</div>
            <div className="og-hint" data-testid="remote-web-key-status">
              {status?.hasApiKey
                ? status.apiKeyCreatedAt
                  ? `Configured · created ${relativeTime(status.apiKeyCreatedAt)} (${fullDateTime(status.apiKeyCreatedAt)}). Stored only as a salted hash.`
                  : 'Configured · stored only as a salted hash.'
                : 'No API key configured. Generate one before signing in from the web interface.'}
            </div>
          </div>
          <div className="og-pref__control">
            <div className="og-pref__inline">
              {status?.hasApiKey ? (
                <>
                  <Button
                    size="sm"
                    icon={RefreshCw}
                    disabled={busy}
                    data-testid="remote-web-regenerate-key"
                    onClick={() => void handleGenerateKey()}
                  >
                    Regenerate
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon={Trash2}
                    disabled={busy}
                    data-testid="remote-web-revoke-key"
                    onClick={() => void handleRevokeKey()}
                  >
                    Revoke
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  icon={KeyRound}
                  disabled={busy}
                  data-testid="remote-web-generate-key"
                  onClick={() => void handleGenerateKey()}
                >
                  Generate API key
                </Button>
              )}
            </div>
          </div>
        </div>

        {revealedKey && (
          <div className="og-remote-access__key-box" data-testid="remote-web-key-reveal">
            <div className="og-remote-access__key-box-head">
              <strong>Copy your new API key now</strong>
              <span className="og-hint">This key is shown once and cannot be viewed again after you dismiss it.</span>
            </div>
            <div className="og-remote-access__code-row">
              <code className="og-remote-access__code selectable" data-testid="remote-web-key-value">
                {revealedKey}
              </code>
              <Button
                size="sm"
                variant="primary"
                icon={Copy}
                data-testid="remote-web-key-copy"
                onClick={() => void copyText(revealedKey, 'Copied API key')}
              >
                Copy key
              </Button>
              <Button
                size="sm"
                data-testid="remote-web-key-dismiss"
                onClick={() => setRevealedKey(null)}
              >
                Done
              </Button>
            </div>
          </div>
        )}

        <div className="og-pref__row">
          <div className="og-pref__label">
            <div>Active remote sessions</div>
            <div className="og-hint" data-testid="remote-web-sessions-count">
              {activeSessionCount === 0
                ? 'No devices currently signed in.'
                : `${activeSessionCount} active ${activeSessionCount === 1 ? 'session' : 'sessions'} (30-day sliding expiry).`}
            </div>
          </div>
          <div className="og-pref__control">
            <Button
              size="sm"
              variant="danger"
              icon={LogOut}
              disabled={busy || activeSessionCount === 0}
              data-testid="remote-web-sign-out-all"
              onClick={() => void handleSignOutAll()}
            >
              Sign out all devices
            </Button>
          </div>
        </div>
      </section>

      <div className="og-remote-access__notifications-hint" data-testid="remote-web-notifications-hint">
        <span>
          Looking for Web Push delivery, VAPID contact settings, or enlisted notification devices? Manage them in{' '}
          <button
            type="button"
            className="og-pref__link"
            data-testid="remote-web-notifications-link"
            onClick={() => showPreferences('notifications')}
          >
            Preferences › Notifications
          </button>
          .
        </span>
      </div>
    </div>
  )
}
