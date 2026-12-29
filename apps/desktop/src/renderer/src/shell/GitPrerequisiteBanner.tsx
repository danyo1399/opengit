import { useState } from 'react'
import { AlertTriangle, Copy, ExternalLink, RefreshCw } from 'lucide-react'
import { describeGitStatus, gitInstallGuidance } from '@shared/gitStatus'
import { errorMessage } from '@renderer/api/client'
import { useApp } from '@renderer/state/appStore'
import { copyText } from '@renderer/state/actions/repository'
import { toast } from '@renderer/state/uiStore'
import { Button, IconButton } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import { openExternalUrl } from '@renderer/util/externalLinks'

/**
 * Persistent, non-dismissible banner shown below the tab bar whenever Git is
 * missing, invalid, unsupported, or fails to run.
 */
export function GitPrerequisiteBanner() {
  const info = useApp((state) => state.info)
  const [rechecking, setRechecking] = useState(false)
  if (!info || info.gitStatus.status === 'ok') return null

  const { gitStatus } = info
  const { headline, detail, tone } = describeGitStatus(gitStatus)
  const guidance = gitInstallGuidance(info.platform)
  const showInstallGuidance = gitStatus.status === 'missing' || gitStatus.status === 'unsupported-version'

  const handleRecheck = async () => {
    if (rechecking) return
    setRechecking(true)
    try {
      const next = await useApp.getState().recheckGit()
      if (next.status === 'ok') {
        toast('success', 'Git detected', `${next.version} at ${next.path}`)
      }
    } catch (error) {
      toast('error', 'Could not check Git', errorMessage(error))
    } finally {
      setRechecking(false)
    }
  }

  return (
    <div
      className={cx('og-git-banner', tone === 'warning' ? 'og-git-banner--warning' : 'og-git-banner--error')}
      role="alert"
      data-testid="git-prerequisite-banner"
      data-git-status={gitStatus.status}
    >
      <div className="og-git-banner__main">
        <AlertTriangle className="og-git-banner__icon" aria-hidden />
        <div className="og-git-banner__text">
          <div className="og-git-banner__title">{headline}</div>
          <div className="og-git-banner__detail">
            {detail}
            {showInstallGuidance && guidance.hint ? ` ${guidance.hint}` : ''}
          </div>
          {showInstallGuidance && (
            <div className="og-git-banner__guidance">
              <button
                type="button"
                className="og-link og-git-banner__download"
                data-testid="git-banner-download"
                onClick={() => void openExternalUrl(guidance.downloadUrl, 'Could not open download page')}
              >
                <ExternalLink className="og-btn__icon" aria-hidden />
                Download Git
              </button>
              <span className="og-git-banner__cmd">
                <code className="mono selectable">{guidance.command}</code>
                <IconButton
                  icon={Copy}
                  label="Copy install command"
                  size="sm"
                  data-testid="git-banner-copy-cmd"
                  onClick={() => void copyText(guidance.command, 'Install command')}
                />
              </span>
            </div>
          )}
        </div>
      </div>
      <div className="og-git-banner__actions">
        {gitStatus.status === 'invalid-custom-path' && (
          <Button
            size="sm"
            data-testid="git-banner-clear-path"
            onClick={() => void useApp.getState().updateSettings({ gitPath: '' })}
          >
            Use system Git
          </Button>
        )}
        <Button
          size="sm"
          data-testid="git-banner-choose"
          onClick={() => useApp.getState().showPreferences('git')}
        >
          Choose Git executable…
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon={RefreshCw}
          disabled={rechecking}
          data-testid="git-banner-recheck"
          onClick={() => void handleRecheck()}
        >
          {rechecking ? 'Checking…' : 'Re-check'}
        </Button>
      </div>
    </div>
  )
}
