import { useCallback, useEffect, useRef, useState } from 'react'
import { Copy, ExternalLink, Globe, Radio, RefreshCw } from 'lucide-react'
import type { LiveServerInfo } from '@shared/types'
import { api, errorMessage } from '@renderer/api/client'
import { copyText } from '@renderer/state/actions/repository'
import { liveServerForInstance, openPathInDefaultApp, startLiveServer, stopLiveServer } from '@renderer/state/actions/liveServer'
import { useApp } from '@renderer/state/appStore'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { shortSha } from '@renderer/util/format'
import { joinPath } from '@renderer/util/paths'
import { buildPreviewUrl, HTML_IFRAME_SANDBOX } from './htmlUtils'
import './HtmlView.css'

interface HtmlViewProps {
  repoPath: string
  path: string
  rev?: string
  source: string
  /** Incremented when the working tree changes on disk, so preview-only mode refreshes after saves. */
  revision?: number
}

/** Browser-style sandboxed HTML preview inside `FileView`. */
export function HtmlView({ repoPath, path, rev, source, revision = 0 }: HtmlViewProps) {
  const isSnapshot = Boolean(rev)
  const liveServer = useApp((state) => (isSnapshot ? undefined : liveServerForInstance(state.liveServers, repoPath, '')))

  const [previewServer, setPreviewServer] = useState<LiveServerInfo | null>(null)
  const [serverError, setServerError] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)

  const acquiredRef = useRef(false)
  const prevLiveUrlRef = useRef<string | undefined>(undefined)
  const prevRevisionRef = useRef(revision)

  const acquire = useCallback(
    (isCancelled: () => boolean) => {
      setServerError('')
      void api.liveServer
        .acquirePreview(repoPath)
        .then((info) => {
          if (isCancelled()) {
            void api.liveServer.releasePreview(repoPath).catch(() => undefined)
            return
          }
          acquiredRef.current = true
          setPreviewServer(info)
        })
        .catch((error: unknown) => {
          if (!isCancelled()) setServerError(errorMessage(error))
        })
    },
    [repoPath],
  )

  useEffect(() => {
    if (isSnapshot) {
      setPreviewServer(null)
      setServerError('')
      return
    }
    let cancelled = false
    acquiredRef.current = false
    setPreviewServer(null)
    acquire(() => cancelled)
    return () => {
      cancelled = true
      if (acquiredRef.current) {
        acquiredRef.current = false
        void api.liveServer.releasePreview(repoPath).catch(() => undefined)
      }
    }
  }, [repoPath, isSnapshot, acquire])

  // Reload the iframe when Live Server starts/upgrades (to attach SSE reload) and re-acquire preview if stopped.
  useEffect(() => {
    if (isSnapshot) return
    const currentUrl = liveServer?.url
    const previousUrl = prevLiveUrlRef.current
    prevLiveUrlRef.current = currentUrl

    if (currentUrl && currentUrl !== previousUrl) {
      setReloadNonce((n) => n + 1)
      return
    }
    if (!currentUrl && previousUrl) {
      // Live Server was stopped while HtmlView is still open; re-acquire preview-only serving.
      let cancelled = false
      acquiredRef.current = false
      setPreviewServer(null)
      acquire(() => cancelled)
      return () => {
        cancelled = true
      }
    }
  }, [liveServer?.url, isSnapshot, acquire])

  // Refresh preview-only frames after working-tree edits are saved on disk.
  useEffect(() => {
    if (isSnapshot) return
    if (prevRevisionRef.current === revision) return
    prevRevisionRef.current = revision
    if (!liveServer) {
      setReloadNonce((n) => n + 1)
    }
  }, [revision, isSnapshot, liveServer])

  const activeServer = liveServer ?? previewServer
  const previewUrl = !isSnapshot && activeServer ? buildPreviewUrl(activeServer.url, path) : ''

  const handleReload = () => {
    if (!isSnapshot && !activeServer) {
      let cancelled = false
      acquire(() => cancelled)
      return
    }
    setReloadNonce((n) => n + 1)
  }

  const handleOpenInBrowser = () => {
    if (liveServer) {
      const targetUrl = buildPreviewUrl(liveServer.url, path)
      void api.app.openExternal(targetUrl).catch((error: unknown) => {
        toast('error', 'Could not open in browser', errorMessage(error))
      })
      return
    }
    void openPathInDefaultApp(joinPath(repoPath, path))
  }

  return (
    <div className="og-htmlview" data-testid="html-view">
      {isSnapshot && rev && (
        <div className="og-hint og-htmlview__banner" data-testid="html-preview-snapshot-banner">
          Viewing commit snapshot ({shortSha(rev)}). Relative local CSS, scripts, and images are not resolved.
        </div>
      )}

      <div className="og-htmlview__stage">
        {isSnapshot ? (
          <iframe
            key={`snapshot:${rev}:${path}:${reloadNonce}`}
            className="og-htmlview__frame"
            sandbox={HTML_IFRAME_SANDBOX}
            srcDoc={source}
            title={path}
            data-testid="html-preview-iframe"
          />
        ) : serverError ? (
          <EmptyState
            icon={Globe}
            title="Could not start HTML preview server"
            actions={
              <Button size="sm" icon={RefreshCw} onClick={handleReload}>
                Retry
              </Button>
            }
          >
            {serverError}
          </EmptyState>
        ) : !previewUrl ? (
          <EmptyState icon={Globe} title="Starting preview server…" />
        ) : (
          <iframe
            key={`${previewUrl}#${reloadNonce}`}
            className="og-htmlview__frame"
            sandbox={HTML_IFRAME_SANDBOX}
            src={previewUrl}
            title={path}
            data-testid="html-preview-iframe"
          />
        )}
      </div>

      <div className="og-htmlview__bar" data-testid="html-view-bar">
        <div className="og-htmlview__meta">
          <span className="og-htmlview__format">HTML</span>
          <span className="og-htmlview__url" data-testid="html-preview-url" title={isSnapshot && rev ? `${path} @ ${shortSha(rev)}` : previewUrl}>
            {isSnapshot && rev ? `${path} @ ${shortSha(rev)}` : previewUrl || path}
          </span>
          {!isSnapshot && previewUrl && (
            <IconButton
              icon={Copy}
              label="Copy preview URL"
              tip="Copy preview URL"
              size="sm"
              data-testid="html-preview-copy-url"
              onClick={() => void copyText(previewUrl, 'URL')}
            />
          )}
        </div>

        <div className="og-htmlview__controls">
          <IconButton
            icon={RefreshCw}
            label="Reload preview"
            tip="Reload preview"
            size="sm"
            data-testid="html-preview-reload"
            onClick={handleReload}
          />
          {!isSnapshot && (
            <>
              <Button
                size="sm"
                variant="ghost"
                icon={Radio}
                className={cx(liveServer && 'og-htmlview__live--active')}
                aria-pressed={Boolean(liveServer)}
                data-testid="html-preview-live-toggle"
                data-tip={liveServer ? `Stop Live Server (${liveServer.url})` : 'Start Live Server with automatic reload'}
                onClick={() => {
                  if (liveServer) void stopLiveServer(repoPath, '')
                  else void startLiveServer(repoPath)
                }}
              >
                {liveServer ? `Live :${liveServer.port}` : 'Go Live'}
              </Button>
              <IconButton
                icon={ExternalLink}
                label="Open in browser"
                tip={liveServer ? 'Open Live Server URL in browser' : 'Open file in default browser'}
                size="sm"
                data-testid="html-preview-open-browser"
                onClick={handleOpenInBrowser}
              />
            </>
          )}
        </div>
      </div>
    </div>
  )
}
