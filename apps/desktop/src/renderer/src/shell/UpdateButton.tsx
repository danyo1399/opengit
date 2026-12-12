import { ArrowUpCircle, ExternalLink } from 'lucide-react'
import { useApp } from '@renderer/state/appStore'
import { latestReleaseUrl, openLatestRelease, promptUpdateAction } from '@renderer/state/actions/updater'
import { cx } from '@renderer/util/cx'

/**
 * Top-bar update indicator: when "One-click updates" is off (the default), shows a subtle
 * link to the latest GitHub release once an update is detected; when enabled, shows the
 * interactive update pill for downloading/restarting in-app.
 */
export function UpdateButton() {
  const updateState = useApp((state) => state.updateState)
  const oneClickUpdates = useApp((state) => state.settings.previewFeatures.oneClickUpdates)

  if (!oneClickUpdates) {
    if (updateState.status !== 'available') return null
    const versionTag = updateState.version ? `v${updateState.version.replace(/^[vV]/, '')}` : null
    const label = versionTag ? `${versionTag} available` : 'New release available'
    const tip = `${versionTag ? `opengit ${versionTag}` : 'A new release'} is available — open latest release on GitHub`
    const href = latestReleaseUrl(updateState)

    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        draggable={false}
        className="og-update-link"
        aria-label={tip}
        data-tip={tip}
        data-testid="update-release-link"
        data-status={updateState.status}
        onClick={(event) => {
          event.preventDefault()
          void openLatestRelease()
        }}
      >
        <span className="og-update-link__dot" aria-hidden />
        <span>{label}</span>
        <ExternalLink className="og-update-link__icon" aria-hidden />
      </a>
    )
  }

  const ready = updateState.status === 'downloaded'
  const available = updateState.status === 'available' && (!updateState.autoUpdate || Boolean(updateState.manualOnly))

  if (!ready && !available) return null

  const versionLabel = updateState.version ? `opengit ${updateState.version}` : 'An update'
  const label = ready ? 'Update ready' : 'Update available'
  const tip = ready
    ? `${versionLabel} is ready to install — click to review and restart`
    : updateState.manualOnly
      ? `${versionLabel} is available — click to open releases page`
      : `${versionLabel} is available — click to update`

  return (
    <button
      type="button"
      className={cx('og-update-btn', ready ? 'og-update-btn--ready' : 'og-update-btn--available')}
      aria-label={tip}
      data-tip={tip}
      data-testid="update-button"
      data-status={updateState.status}
      onClick={() => void promptUpdateAction()}
    >
      <ArrowUpCircle className="og-update-btn__icon" aria-hidden />
      <span>{label}</span>
    </button>
  )
}
